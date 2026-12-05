'use strict'

const { BrowserWindow, screen, app } = require('electron')
const path   = require('path')
const logger = require('./logger')

let _win     = null
let _ready    = false   // true once the overlay renderer has registered its listeners
let _pending  = []      // messages waiting for the renderer to be ready
let _fallback = null    // safety-net timer that force-flushes if `ready` never arrives
let _showWhenReady = false   // warm({ show: true }) arrived before the page finished loading

// Creates (or returns) the transparent overlay window. Starts hidden; the first
// sendX() loads it and queues the message until the renderer signals ready.
function getOrCreate() {
  if (_win && !_win.isDestroyed()) return _win

  _ready = false
  const { width, height } = screen.getPrimaryDisplay().workAreaSize
  const W = 380, H = 520

  _win = new BrowserWindow({
    width: W, height: H,
    x: width  - W - 16,
    y: height - H - 12,
    show: false,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    focusable: false,
    fullScreenable: false,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,              // as in the main window — never disable
      allowRunningInsecureContent: false,
    },
  })

  // Like the main window (main.js): no new windows, and never navigated away from its own page,
  // since a page loaded here would get the whole preload API (security review, 2026-12-05).
  _win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  _win.webContents.on('will-navigate', (e) => e.preventDefault())

  // 'screen-saver' level stays above fullscreen game windows on Windows
  _win.setAlwaysOnTop(true, 'screen-saver')
  // Click-through: mouse events pass to the game below
  _win.setIgnoreMouseEvents(true, { forward: true })

  // loadFile (not a hand-built file:// string) because path.join returns
  // backslashes and no percent-encoding: an all-users install to
  // "C:\Program Files\KoZo" produced a malformed URL, the overlay never loaded,
  // and every toast and Alt+K silently did nothing. The main window has
  // always used loadFile — this keeps the two consistent.
  // overlay.html is its own small page: this window starts while a game loads.
  if (app.isPackaged || process.env.KOZO_RENDERER === 'dist') {
    _win.loadFile(path.join(__dirname, '../renderer-dist/overlay.html'))
  } else {
    _win.loadURL('http://localhost:5173/overlay.html')
  }

  // Safety net: the overlay normally flushes when its renderer calls overlay.ready()
  // (the handshake). If that IPC is ever lost/delayed (a renderer error before the
  // listeners attach, a slow first paint, etc.) the queued toast would otherwise
  // hang forever and NOTHING would ever show. Once the page has loaded, give the
  // handshake a short grace period, then force-flush so a toast always appears.
  _win.webContents.on('did-finish-load', () => {
    clearTimeout(_fallback)
    _fallback = setTimeout(() => { if (!_ready) markReady() }, 1500)
  })

  // The overlay sits transparent/always-on-top over the game, which can crash
  // or silently reload its renderer (GPU driver quirks, especially over
  // exclusive fullscreen). The window itself survives that, so `closed` never
  // fires and `_ready` would otherwise stay stale-true — new sends would then
  // go into a renderer with no listeners yet and be silently dropped, only
  // surfacing as a batch the next time an achievement sync runs. Reset `_ready`
  // and reload so the readiness handshake runs again.
  _win.webContents.on('render-process-gone', (_e, details) => {
    logger.warn(`Overlay renderer gone: ${details.reason}`)
    _ready = false
    clearTimeout(_fallback); _fallback = null
    // Click capture is WINDOW state, not renderer state — it survives the
    // reload. A crash while the cursor sat on a toast would otherwise leave an
    // invisible, always-on-top, NON-click-through window swallowing every click
    // in that corner of the game, with no toast left to ever turn it back off.
    try { _win.setIgnoreMouseEvents(true, { forward: true }) } catch {}
    // The reloaded renderer starts with zero toasts, so nothing in it will ever
    // ask for the hide. hideOverlay does that and re-arms the idle teardown.
    hideOverlay()
    if (_win && !_win.isDestroyed()) _win.webContents.reload()
  })
  _win.webContents.on('did-fail-load', (_e, errorCode, errorDesc) => {
    if (errorCode === -3) return // aborted load, not a real failure
    logger.warn(`Overlay failed to load: ${errorDesc}`)
    _ready = false
  })

  _win.on('closed', () => {
    _win = null; _ready = false; _pending = []; _showWhenReady = false
    clearTimeout(_fallback); _fallback = null
  })

  return _win
}

// Deliver any queued messages — only once the renderer has confirmed its
// listeners are attached, so a message can never be sent into the void.
function flush() {
  if (!_win || _win.isDestroyed() || !_ready || _pending.length === 0) return
  raise()
  for (const { channel, data } of _pending) {
    try { _win.webContents.send(channel, data) } catch {}
  }
  _pending = []
  // Fullscreen games re-assert topmost aggressively; re-raising once shortly
  // after the show wins the z-order race so toasts actually appear over them.
  setTimeout(() => { if (_win && !_win.isDestroyed() && _win.isVisible()) raise() }, 1000)
}

// Show + force the overlay above whatever currently owns the top of the
// z-order (borderless-fullscreen games). The full show + topmost re-assert
// runs ONLY when the window isn't visible yet: each setAlwaysOnTop/showInactive
// is a SetWindowPos that forces DWM to re-evaluate composition over the game —
// doing all three on every toast was a visible frame hitch. An already-visible
// window just needs moveTop to re-win the z-order race within the topmost band.
function raise() {
  if (!_win || _win.isDestroyed()) return
  try {
    if (!_win.isVisible()) {
      _win.setAlwaysOnTop(true, 'screen-saver')
      _win.showInactive()
    }
    _win.moveTop()
  } catch {}
}

function _send(channel, data) {
  try {
    if (channel !== 'status:overlay') logger.info(`overlay: ${channel.split(':')[0]} toast${_win && !_win.isDestroyed() ? '' : ' (overlay window starting)'}`)
    clearTimeout(_idleTimer)   // activity — cancel any pending idle teardown
    getOrCreate()
    _pending.push({ channel, data })
    flush()   // delivers immediately if the renderer already signalled ready
  } catch (e) {
    logger.warn(`overlayWindow.${channel}: ${e.message}`)
  }
}

// ── Idle teardown ─────────────────────────────────────────────────────────────
// A hidden transparent always-on-top window still costs a renderer process and
// GPU compositing. Once the toast queue empties AND no game session is running,
// destroy it after a few idle minutes — it's recreated lazily on the next toast
// (and a session's start toast pre-warms it, so in-game unlocks stay instant).
// Keeping it loaded between games was measured: about 37 MB more, and no fewer
// frames lost when a game starts.
const IDLE_DESTROY_MS = 3 * 60 * 1000
let _idleTimer = null

function scheduleIdleDestroy() {
  clearTimeout(_idleTimer)
  _idleTimer = setTimeout(() => {
    // isSessionActive() also counts games mid-DETECTION (exe seen, no DB row
    // yet) — the plain DB read destroyed a just-pre-warmed overlay while the
    // next game sat in its sensitivity window, recreating the toast-time
    // renderer-spawn hitch the pre-warm exists to prevent.
    let active = false
    try { active = require('./services/processWatcher').isSessionActive() } catch {
      try { active = require('./db/queries/sessions').getActiveSessions().length > 0 } catch {}
    }
    if (active) { scheduleIdleDestroy(); return }   // in-game or launching: stay warm
    if (_win && !_win.isDestroyed() && _win.isVisible()) {
      // No session and 3 idle minutes since the last toast — this is an empty
      // overlay the in-session no-hide rule left composited (e.g. the session
      // ended without its end-toast being dismissed). Every _send resets this
      // timer, so nothing can still be on screen: hide now, destroy next cycle.
      _win.hide()
      scheduleIdleDestroy()
      return
    }
    if (_win && !_win.isDestroyed() && !_win.isVisible()) {
      logger.info('overlayWindow: tearing down idle overlay to free memory')
      _win.destroy()   // the closed handler resets state; next toast recreates
      try { require('./services/gpuTrim').schedule() } catch {}
    }
  }, IDLE_DESTROY_MS)
}

// Called via the `overlay:ready` IPC once the overlay React app has registered
// its event listeners. Flushes anything that arrived during load.
function markReady() {
  clearTimeout(_fallback); _fallback = null
  _ready = true
  // Belt-and-braces accent sync: the overlay renderer reads accent_color itself
  // on mount, but if that read ever races or fails the toasts would silently
  // fall back to the default purple — push the saved accent so the overlay
  // always matches the app theme.
  try {
    const hex = require('./db/queries/settings').getSetting('accent_color')
    if (hex) applyAccent(hex)
  } catch {}
  if (_showWhenReady) { _showWhenReady = false; raise() }
  // The page loads after the game was detected, so it missed that event: tell it
  // now, so its audio opens while the game loads (lib/sounds.js holdAudio).
  try {
    if (require('./services/processWatcher').isSessionActive()) _win.webContents.send('session:detected', {})
  } catch {}
  flush()
}

function sendAchievements(data)   { _send('achievement:overlay',     data) }
function sendSessionStarted(data) { _send('session:overlay',         data) }
function sendStatusFlash(data)    { _send('status:overlay',          data) }
function sendLevelUp(data)        { _send('xp:overlay',              data) }
function sendSessionEnded(data)   { _send('sessionEnd:overlay',      data) }
function sendUnknownGame(data)    { _send('unknownGame:overlay',      data) }
// Play was pressed, the watched file never started, and another window is in front.
function sendLaunchMiss(data)     { _send('launchMiss:overlay',       data) }
// "It's out now" for a tracked upcoming game. With no game running this goes out as a
// Windows notification instead (services/notifications.js decides, never both).
function sendReleaseFlash(data)   { _send('release:overlay',          data) }
// Other news during a game (a release reminder, a new date, a sale): { kind, header, title,
// body, artPath, artUrl }, drawn by OverlayApp's NoticeToast.
function sendNotice(data)         { _send('notice:overlay',           data) }
// A game reached the price the user set (services/deals.js).
function sendPriceFlash(data)     { _send('price:overlay',            data) }
// Settings > Tracking > Break reminder.
function sendBreakReminder(data)  { _send('break:overlay',            data) }
function sendBadge(data)          { _send('badge:overlay',            data) }

// Toggle whether the overlay captures mouse clicks. The window is click-through
// by default (events pass to the game). When the cursor is over a toast the
// renderer flips this on so the toast/close button is clickable, then back off
// on mouse-leave. `forward: true` keeps mouse-move events flowing to the
// renderer even while click-through, which is what lets it detect the hover.
function setInteractive(interactive) {
  if (!_win || _win.isDestroyed()) return
  _win.setIgnoreMouseEvents(!interactive, { forward: true })
}

// Pre-warm entry point for game-launch paths (processWatcher detection,
// games:launch). Distinct from bare getOrCreate() because a pre-warm must ALSO
// arm the idle teardown: a launch that never becomes a session (launcher stub
// dies, Steam dialog dismissed, stale path) sends no toast and therefore never
// reaches hideOverlay — without the timer the renderer would leak until quit.
// If a session does start, the timer's isSessionActive() check re-arms instead
// of destroying, and every _send still cancels it while toasts are live.
//
// `show` also puts the (still empty, fully transparent) window on screen now. The
// window stays up for the whole session anyway, and its first appearance is the
// expensive moment: over a loading screen nobody sees it, while waiting for the
// session-start toast dropped frames with the game already on screen.
function warm({ show = false } = {}) {
  getOrCreate()
  if (show) {
    if (_ready) raise()
    else _showWhenReady = true
  }
  scheduleIdleDestroy()
}

function hideOverlay() {
  // ALWAYS restore click-through first: the last toast can be dismissed while
  // re-hovered during its 300ms slide-out (its mouseenter re-asserts
  // interactive after close() cleared it), and the in-session no-hide below
  // would then leave an invisible click-swallowing rectangle over the game.
  // hideOverlay only runs when no toast remains, so click-through is always
  // the correct state here — a genuine hover re-asserts on the next enter.
  try { if (_win && !_win.isDestroyed()) _win.setIgnoreMouseEvents(true, { forward: true }) } catch {}
  // While a game session is running, DON'T actually hide the window: an empty
  // overlay is fully transparent and click-through (invisible in practice),
  // but every hide()/show() pair flips DWM's composition mode over the
  // fullscreen game — the user saw that as a lag spike on every toast. Keeping
  // it composited for the session means one transition as the game starts and
  // one at the end, none per toast. The real hide happens on the first
  // hideOverlay after the last session ends (the session-end toast's own
  // dismissal), and the idle teardown then reclaims the renderer as before.
  let inSession = false
  try { inSession = require('./services/processWatcher').isSessionActive() } catch {}
  if (!inSession && _win && !_win.isDestroyed()) _win.hide()
  scheduleIdleDestroy()
}

// Push a live accent change to the overlay window (its own BrowserWindow, so it
// doesn't inherit the main app's CSS vars). No-op if the overlay isn't created
// yet — it reads accent_color from settings on first load anyway. Does NOT show
// the window.
function applyAccent(hex) {
  if (_win && !_win.isDestroyed()) {
    try { _win.webContents.send('accent:changed', hex) } catch {}
  }
}

// getWindow lets ipc.js tell the overlay apart from the main window (e.g. to
// focus the main window when an overlay notification is clicked).
module.exports = { getOrCreate, warm, getWindow: () => _win, sendAchievements, sendSessionStarted, sendStatusFlash, sendLevelUp, sendSessionEnded, sendUnknownGame, sendLaunchMiss, sendReleaseFlash, sendPriceFlash, sendNotice, sendBreakReminder, sendBadge, hideOverlay, markReady, setInteractive, applyAccent }
