const { app, Tray, Menu } = require('electron')
const logger = require('./logger')
const { getTrayImage } = require('./appIcon')

let tray = null

// The honeycomb icon generator lives in ./appIcon.js so the window/taskbar icon
// and the tray icon share one source of truth, drawn in the player's accent color.
function getTrayIcon() {
  return getTrayImage()
}

function fmtDur(sec) {
  sec = Math.max(0, Math.floor(sec))
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m`
  return '<1m'
}

// ── Tray setup ───────────────────────────────────────────────────────────────

function setupTray(processWatcher) {
  if (tray) return

  try {
    lastImage = getTrayIcon()
    tray = new Tray(lastImage)
  } catch (e) {
    logger.warn('Tray creation failed', { message: e.message })
    return
  }

  // Lazy require — main.js requires tray.js at module-load time (before
  // getOrCreateMainWindow exists), but every use here happens later, from a
  // click handler, by which point main.js has finished loading (§ services
  // require up a level / gotcha pattern used elsewhere for the same reason).
  // getOrCreateMainWindow recreates the window if it was unloaded while
  // hidden in the tray (see main.js armDestroyTimer) — it may not be
  // instantly ready, hence the callback for anything past show/focus.
  function show(afterShow) { require('./main').getOrCreateMainWindow(afterShow) }

  // Reveal the window AND route it to a page (HashRouter → set location.hash).
  function openAt(hash) {
    show((win) => {
      try {
        win.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify('#' + hash)}`).catch(() => {})
      } catch {}
    })
  }

  // Real played time for a live session = wall time minus accumulated AFK idle.
  function liveElapsed(sess) {
    return Math.max(0, Math.floor((Date.now() - new Date(sess.started_at)) / 1000) - (sess.idle_seconds || 0))
  }

  // Today's total = finished sessions started today + any live sessions' elapsed.
  function todayPlaytimeSec(sessions) {
    let sec = 0
    try {
      sec = require('./db/database').getDb().prepare(`
        SELECT COALESCE(SUM(duration_seconds), 0) AS s FROM sessions
        WHERE ended_at IS NOT NULL AND DATE(started_at, 'localtime') = DATE('now', 'localtime')
      `).get().s || 0
    } catch {}
    sessions.forEach(sess => { sec += liveElapsed(sess) })
    return sec
  }

  function buildMenu() {
    const sessions = processWatcher.getActiveSessions()
    const paused   = processWatcher.isPaused?.() ?? false
    const gamesQ   = require('./db/queries/games')

    const items = []

    // ── What's happening right now ──
    if (sessions.size > 0) {
      // Each running game is clickable → jumps straight to its page, and the
      // label doubles as a mini HUD: elapsed time + achievement progress.
      sessions.forEach((sess, gameId) => {
        const name = sess.game_name || gamesQ.getGame(gameId)?.name || 'Game'
        const dur  = fmtDur(liveElapsed(sess))
        const tag  = sess.idle ? '  ·  away' : ''
        let ach = ''
        try {
          const list = require('./db/queries/achievements').listAchievementsForGame(gameId)
          if (list.length > 0) {
            const un = list.filter(a => a.unlock_id != null).length
            ach = `  ·  ${un}/${list.length}`
          }
        } catch {}
        items.push({ label: `▶  ${name}   ${dur}${ach}${tag}`, click: () => openAt(`/game/${gameId}`) })
      })
    } else {
      items.push({ label: paused ? 'Tracking paused' : 'No game running', enabled: false })
    }

    // ── Glanceable stats. Today's time only once there is some (the maker didn't want
    // "Nothing played today"). ──
    const today = todayPlaytimeSec(sessions)
    if (today > 0) items.push({ label: `Played today: ${fmtDur(today)}`, enabled: false })
    try {
      const xp = require('./services/xp').computeXp()
      if (xp?.level != null) items.push({ label: `Level ${xp.level}${xp.tier ? ` · ${xp.tier}` : ''}`, enabled: false })
    } catch {}

    // Jump back in and Pause tracking were here; the maker took them out.
    // ── Quick destinations ──
    items.push({ type: 'separator' })
    items.push({ label: 'Open KoZo', click: () => show() })
    items.push({ label: 'Big Picture', click: () => openAt('/big') })
    items.push({ label: 'Statistics', click: () => openAt('/statistics') })
    items.push({ type: 'separator' })
    items.push({ label: 'Quit KoZo', click: () => { app.isQuitting = true; app.quit() } })

    return Menu.buildFromTemplate(items)
  }

  _buildMenu = buildMenu

  // Tooltip reflects what's happening so hovering the icon is informative too.
  function updateTooltip() {
    try {
      const sessions = processWatcher.getActiveSessions()
      const paused   = processWatcher.isPaused?.() ?? false
      if (sessions.size > 0) {
        const first = sessions.values().next().value
        tray.setToolTip(`KoZo: playing ${first?.game_name || 'a game'}`)
      } else {
        tray.setToolTip(paused ? 'KoZo: tracking paused' : 'KoZo Game Tracker')
      }
    } catch { tray.setToolTip('KoZo Game Tracker') }
  }

  // Right-click shows Windows' own menu, built fresh each time so it's never stale.
  // It replaced a KoZo-styled popup window (the maker's call): that loaded the whole
  // app on every open, so it was slow to appear and cost a page's worth of memory.
  function refreshMenu() {
    if (tray && !tray.isDestroyed()) updateTooltip()
  }

  refreshMenu()
  // Wrapped (not passed directly) — Tray's 'click'/'double-click' events pass
  // (event, bounds) to the listener, which would otherwise land in show()'s
  // `afterShow` parameter and get called as a function.
  tray.on('click',        () => show())
  tray.on('double-click', () => show())
  tray.on('right-click', () => {
    try { tray.popUpContextMenu(buildMenu()) } catch (e) { logger.warn('tray menu failed', { message: e.message }) }
  })

  logger.info('System tray initialized')
  return { refreshMenu }
}

// The menu as it would show now (scripts/smoke-test.js reads it).
let _buildMenu = null
function currentMenu() { return _buildMenu ? _buildMenu() : null }

// A new accent color (appIcon.applyAccentIcon).
let lastImage = null
function setIcon(img) {
  if (tray && !tray.isDestroyed()) { tray.setImage(img); lastImage = img }
}
// The image the tray shows (scripts/smoke-test.js reads its pixels).
function currentImage() { return lastImage }

module.exports = { setupTray, currentMenu, setIcon, currentImage }
