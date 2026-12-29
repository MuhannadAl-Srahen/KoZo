const { app, BrowserWindow, Menu, shell, protocol, globalShortcut, dialog } = require('electron')
const path = require('path')
const fs = require('fs')
const { setupTray } = require('./tray')

// Register a private "kozo://" scheme for serving local cached images (banners,
// hero art). This lets us keep webSecurity ON in dev and production — the old
// approach disabled webSecurity to load file:// images, which Electron flags as
// a serious security risk. Must run before app is ready. corsEnabled lets the
// dev renderer (http://localhost) load these images cross-scheme.
protocol.registerSchemesAsPrivileged([
  { scheme: 'kozo', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
])

// Identify the app as "KoZo" everywhere Windows/Electron surfaces a name —
// taskbar grouping, notifications, the main process title in Task Manager.
// (In a packaged build the .exe is KoZo.exe so child processes also read "KoZo";
// in `npm run dev` the binary is electron.exe so children still show "Electron".)
app.setName('KoZo')
// A development run gets its own id. Sharing the installed app's made Windows file
// KoZo's notifications under "Electron" with Electron's icon: a dev run left an
// Electron.lnk in the Start Menu carrying com.kozo.gametracker (the maker's 1.14.0).
app.setAppUserModelId(app.isPackaged ? 'com.kozo.gametracker' : 'com.kozo.gametracker.dev')
try { process.title = 'KoZo' } catch {}

// Single-instance lock — prevents a second launch (e.g. autostart + manual open)
// from spawning a whole duplicate process tree. The second instance just focuses
// the existing window and exits.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
  process.exit(0)
}

// Off by itself on a PC whose graphics driver breaks with KoZo open (lib/gpuGuard.js).
if (require('./lib/gpuGuard').isOff()) app.disableHardwareAcceleration()

// Suppress Chrome DevTools Autofill warnings (not implemented in Electron)
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication')
// Pictures and trailers from the web: Chromium's own limit let this grow to 426 MB on the
// maker's PC (services/housekeeping.js empties one that is far over it).
app.commandLine.appendSwitch('disk-cache-size', String(require('./services/housekeeping').HTTP_CACHE_MB * 1024 * 1024))

let mainWindow = null

// How long the main window can sit hidden in the tray before its whole
// renderer (React tree + every decoded banner bitmap) is unloaded. This is
// the bulk of KoZo's idle RAM — the window is only ~1s to recreate, and
// tracking/achievements/overlay toasts/Alt+K all run from the main process
// regardless of whether this window currently exists.
// It was 60 s, and the graphics process waited 30 s more: KoZo closed to the tray showed 175 to
// 240 MB for a minute and a half. Opened again soon after, it is back on the page it was on.
const UNLOAD_AFTER_HIDDEN_MS = 8 * 1000
let destroyTimer = null
function clearDestroyTimer() {
  if (destroyTimer) { clearTimeout(destroyTimer); destroyTimer = null }
}
function armDestroyTimer() {
  clearDestroyTimer()
  destroyTimer = setTimeout(() => {
    destroyTimer = null
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      rememberPage(mainWindow)
      mainWindow.destroy()
      // And the caches only its pages use (lib/trayMemory.js). During a game too: it waited for
      // the game to end, so they stayed exactly while memory was wanted most.
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) return
        try { require('./lib/trayMemory').release() } catch {}
      }, 1000)
    }
  }, UNLOAD_AFTER_HIDDEN_MS)
}

// A game started with KoZo in the tray: its window goes now, not 60 s into the game, with what
// it left in the graphics process (gpuTrim.forGame). Says whether the graphics process
// was restarted, so the overlay can wait for the new one.
function unloadForGame() {
  const w = mainWindow
  if (!w || w.isDestroyed() || w.isVisible() || w.isMinimized()) return false
  clearDestroyTimer()
  rememberPage(w)
  w.destroy()
  try { require('./lib/trayMemory').release() } catch {}
  try { return require('./services/gpuTrim').forGame() } catch { return false }
}
// Opened again within two minutes, the window comes back to the page it was on.
let leftFor = null
function rememberPage(w) {
  try { leftFor = { hash: new URL(w.webContents.getURL()).hash.replace(/^#/, ''), at: Date.now() } } catch { leftFor = null }
}
function takeLeftPage() {
  const p = leftFor
  leftFor = null
  return p && p.hash && Date.now() - p.at < 2 * 60 * 1000 ? p.hash : ''
}

Menu.setApplicationMenu(null)

// Started by Windows (the startup entries pass --startup), KoZo stays in the tray. Opening it
// yourself always shows the window. It was a switch in Settings until 2.0.1.
const shouldStartMinimized = () => process.argv.includes('--startup')

// Is each game still on this PC? At most every 15 s, and a call that comes too early runs when
// the 15 s are over instead of being dropped (the focus that would have caught a finished
// uninstall used to be lost). While a game runs it waits for the game to end.
let lastInstallCheck = 0
let installCheckLater = null
function checkInstalled() {
  try {
    const ic = require('./services/installCheck')
    const wait = ic.throttleDelay(lastInstallCheck, Date.now(), 15000)
    if (wait > 0) {
      if (!installCheckLater) installCheckLater = setTimeout(() => { installCheckLater = null; checkInstalled() }, wait)
      return
    }
    lastInstallCheck = Date.now()
    // Its own key: 'installCheck' is the full round queued at start, the only one that hunts
    // for moved games, and a job with the same key would replace it.
    require('./services/processWatcher').runWhenIdle('installCheckQuick', () => {
      ic.reconcile({ quick: true }).catch(() => {})
    })
  } catch {}
}

// A game installed again must show within seconds, not minutes: while the window is on screen
// the games flagged "not installed" are looked at every 5 s (installCheck.recheckMissing: a
// couple of file checks each, nothing during a game), and at once when the window comes back.
let fastInstallTimer = null
function armFastInstallCheck({ now = false, steam } = {}) {
  clearTimeout(fastInstallTimer); fastInstallTimer = null
  try {
    const ic = require('./services/installCheck')
    const w = mainWindow, live = !!w && !w.isDestroyed()
    const delay = ic.fastDelay({
      visible: live && w.isVisible(), minimized: live && w.isMinimized(),
      sessionActive: require('./services/processWatcher').isSessionActive(),
    })
    if (delay == null) return
    fastInstallTimer = setTimeout(() => {
      fastInstallTimer = null
      require('./lib/slowJob').track('install recheck', ic.recheckMissing({ reason: now ? 'focus' : 'visible', steam }).catch(() => {}).finally(() => armFastInstallCheck()))
    }, now ? 0 : delay)
  } catch {}
}
function stopFastInstallCheck() { clearTimeout(fastInstallTimer); fastInstallTimer = null }

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#10101a',
    show: false,
    autoHideMenuBar: true,
    icon: require('./appIcon').getWindowImage(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true,              // always on — local images go through kozo://
      allowRunningInsecureContent: false,
    },
  })

  // Silence noisy CDP warnings that DevTools emits for unimplemented Electron features
  // Renderer errors otherwise never reach the log file — a crash during render
  // would only ever show up as an empty window.
  mainWindow.webContents.on('console-message', (event) => {
    const message = event.message ?? ''
    if (message.includes('Autofill.enable') || message.includes('Autofill.setAddresses')) return
    if (event.level === 'error') {
      try { require('./logger').error(`renderer: ${message}`, { source: event.sourceId, line: event.lineNumber }) } catch {}
    }
  })
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    try { require('./logger').error('renderer process gone', details) } catch {}
  })

  // Resolve "start minimized to tray" BEFORE loading so we can also skip opening
  // DevTools in dev — openDevTools() force-shows the (otherwise hidden) window,
  // which is exactly why start-minimized appeared not to work during development.
  const startMin = shouldStartMinimized()
  const page = takeLeftPage()

  // scripts/smoke-test.js runs the built renderer without packaging.
  if (!app.isPackaged && process.env.KOZO_RENDERER !== 'dist') {
    mainWindow.loadURL(`http://localhost:5173${page ? `/#${page}` : ''}`)
    if (!startMin) mainWindow.webContents.openDevTools()
  } else {
    // Vite outputs to renderer-dist (NOT dist) — a wrong path here is a silent
    // black window in every packaged build.
    mainWindow.loadFile(path.join(__dirname, '../renderer-dist/index.html'), page ? { hash: page } : undefined)
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
      try { require('./logger').error(`main window failed to load renderer: ${desc} (${code}) ${url}`) } catch {}
    })
  }

  mainWindow.once('ready-to-show', () => {
    // When startMin is true the window stays hidden — only the tray icon is visible.
    if (!startMin) mainWindow.show()
    else armDestroyTimer()   // never shown at all — still eligible to unload
  })

  // Minimize to tray instead of quitting (wired up fully in tray step)
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault()
      mainWindow.hide()
    }
  })
  mainWindow.on('hide', () => {
    stopFastInstallCheck()
    if (app.isQuitting) return
    armDestroyTimer()
    try { require('./lib/memoryLog').windowClosed() } catch {}
  })
  mainWindow.on('minimize', stopFastInstallCheck)
  mainWindow.on('restore', () => { checkInstalled(); armFastInstallCheck({ now: true, steam: 'force' }) })
  mainWindow.on('show', () => {
    clearDestroyTimer()
    try { require('./lib/memoryLog').windowOpened() } catch {}
    // Cheap DB-only pass, so a release that passed while KoZo sat in the tray
    // shows up the moment the window opens.
    try { require('./services/releaseWatch').check() } catch {}
    // A new KoZo released while it sat in the tray is found when the window opens, not only from
    // Settings (appUpdater, at most every 20 minutes).
    try { require('./services/appUpdater').checkOnShow() } catch {}
    // Changes made on the phone show up when the window opens (services/cloudSync.js).
    try { require('./services/cloudSync').onShow() } catch {}
    checkInstalled()
    armFastInstallCheck({ now: true, steam: 'force' })
  })
  // Back from uninstalling or installing something: the card says so at once.
  mainWindow.on('focus', () => {
    checkInstalled(); armFastInstallCheck({ now: true, steam: 'force' })
    try { require('./services/appUpdater').checkOnShow() } catch {}
  })
  // destroy() (the unload-in-tray path below) skips 'close' but still fires
  // 'closed' — clear the module ref so getOrCreateMainWindow knows to recreate.
  // The graphics process keeps what this window drew; services/gpuTrim.js frees it.
  mainWindow.on('closed', () => {
    mainWindow = null
    stopFastInstallCheck()
    if (!app.isQuitting) { try { require('./services/gpuTrim').schedule() } catch {} }
  })

  // Open external links in the OS browser, not in the app
  // (http/https only — same rule as the shell:openExternal IPC).
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  // Never navigate the window itself away from the app bundle — a remote page
  // there would get the full preload API.
  mainWindow.webContents.on('will-navigate', (e, url) => {
    const isApp = (app.isPackaged || process.env.KOZO_RENDERER === 'dist') ? url.startsWith('file://') : url.startsWith('http://localhost:5173')
    if (!isApp) e.preventDefault()
  })
  // Windows shutdown / logoff skips before-quit + will-quit entirely.
  mainWindow.on('session-end', flushOnExit)
}

// Bring the main window to front, recreating it first if it was unloaded
// while hidden in the tray. `afterShow(win)` runs once the window is actually
// visible and (for a fresh recreate) finished loading — callers that need to
// touch webContents/navigate should do it there, not immediately after this
// call returns, since a recreate is asynchronous.
function getOrCreateMainWindow(afterShow) {
  clearDestroyTimer()
  if (mainWindow && !mainWindow.isDestroyed()) {
    const win = mainWindow   // the module ref can be nulled before the load ends
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    // An existing window can still be mid-load (a recreate triggered moments ago
    // by a caller that passed no callback) — a send into a loading renderer is
    // dropped on the floor, which is why the recreate path below waits too.
    if (afterShow) {
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', () => { if (!win.isDestroyed()) afterShow(win) })
      } else {
        afterShow(win)
      }
    }
    return win
  }
  createWindow()
  const win = mainWindow
  win.once('ready-to-show', () => {
    win.show()
    win.focus()
  })
  win.webContents.once('did-finish-load', () => { if (afterShow) afterShow(win) })
  return win
}

// Bring KoZo in front of whatever has focus (often a fullscreen game). Windows
// refuses a plain focus() from a background app, so the window is briefly
// made always-on-top and focus is taken explicitly. A controller wake also
// tells the renderer to start controller navigation right away.
//
// app.focus({ steal: true }) only works on macOS, and Windows often refuses focus() to an
// app that isn't in front, so the desktop probe (desktopProbe.js FOCUS) brings the window
// to the front the way Windows allows: by joining the input of the window in front.
function nativeHandle(win) {
  try {
    const h = win.getNativeWindowHandle()
    return h.length >= 8 ? h.readBigUInt64LE(0).toString() : String(h.readUInt32LE(0))
  } catch { return null }
}
function showFromAnywhere({ gamepad = false, afterShow = null } = {}) {
  // The page asks for this once it has loaded (a window made from scratch could miss the
  // event below), see controllerWake.takeWake.
  if (gamepad) { try { require('./services/controllerWake').setPendingWake({ bigPicture: true }) } catch {} }
  getOrCreateMainWindow((win) => {
    try {
      win.setAlwaysOnTop(true)
      win.focus()
      const hwnd = nativeHandle(win)
      if (hwnd) require('./services/desktopProbe').focusWindow(hwnd)
      setTimeout(() => { if (!win.isDestroyed()) win.setAlwaysOnTop(false) }, 600)
    } catch {}
    // A controller wake opens Big Picture (the renderer navigates there).
    if (gamepad) { try { win.webContents.send('gamepad:wake', { bigPicture: true }) } catch {} }
    if (afterShow) { try { afterShow(win) } catch {} }
  })
}

// Focus the existing window if a second instance is launched (recreating it
// first if it was unloaded while sitting hidden in the tray).
// Not while KoZo is closing: its database is shut already (16 clicks on the icon during a slow
// quit each opened a window on it, the maker's log of 2026-12-27).
app.on('second-instance', () => { if (!app.isQuitting) getOrCreateMainWindow() })

app.whenReady().then(() => {
  require('./services/gpuTrim').countEnds()
  require('./lib/gpuGuard').watch()
  // Serve local cached images securely: kozo://local/<url-encoded absolute path>.
  // Reads the file directly and returns it (more reliable than net.fetch of a
  // file URL). Only allows files inside the app's own data dir OR image files
  // anywhere (a user-picked banner) — never arbitrary files.
  const MIME = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
    '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.ico': 'image/x-icon',
  }
  protocol.handle('kozo', async (request) => {
    try {
      const url = new URL(request.url)
      const filePath = path.resolve(decodeURIComponent(url.pathname.replace(/^\//, '')))
      const ext = path.extname(filePath).toLowerCase()
      // Never another computer's file (\\server\share\x.png): asking Windows for one signs in to that
      // server with this PC's account, and an address can come from a backup someone sent.
      if (/^[\\/]{2}/.test(filePath)) return new Response('Forbidden', { status: 403 })
      // The separator matters: a bare startsWith would also accept siblings that
      // merely share the prefix ("…\KoZo Saves", "…\KoZo-backup") and serve any
      // file type out of them.
      const base = app.getPath('userData').toLowerCase().replace(/[\\/]+$/, '')
      const fp = filePath.toLowerCase()
      const underData = fp === base || fp.startsWith(base + path.sep)
      if (!underData && !MIME[ext]) return new Response('Forbidden', { status: 403 })
      // A Library card's cover: a card-size copy once made (services/cardCovers.js). While
      // the copy is still being made the full cover is sent marked "don't keep", or the
      // window kept showing that full-size one for the rest of the run.
      const wantsCard = url.searchParams.get('card') === '1' && MIME[ext]
      const serve = wantsCard ? await require('./services/cardCovers').pick(filePath) : filePath
      const headers = { 'content-type': MIME[path.extname(serve).toLowerCase()] || 'application/octet-stream' }
      if (wantsCard && serve === filePath) headers['cache-control'] = 'no-store'
      const data = await fs.promises.readFile(serve)
      return new Response(data, { status: 200, headers })
    } catch {
      return new Response('Not found', { status: 404 })
    }
  })

  // A DB that can't open (locked by AV, permissions) used to reject this
  // callback silently: no window, no tray, but the single-instance lock held.
  try {
    require('./db/database').initDatabase()
  } catch (e) {
    try { require('./logger').error('initDatabase failed', { message: e.message }) } catch {}
    dialog.showErrorBox('KoZo could not start',
      `The database could not be opened:

${e.message}

Close any program that may be using it and start KoZo again.`)
    app.exit(1)
    return
  }

  // Steam's and the other keys were kept as plain text (db/queries/settings.js).
  try { require('./db/queries/settings').protectSecrets() } catch (e) { require('./logger').warn('settings: keys not protected', { message: e.message }) }

  // New XP rules (services/xp.js XP_RULES): move the level baseline once, quietly.
  try {
    const settingsQ = require('./db/queries/settings')
    const { XP_RULES } = require('./services/xp')
    if (settingsQ.getSetting('xp_rules') !== XP_RULES) {
      require('./services/xpTracker').rebase()
      settingsQ.setSetting('xp_rules', XP_RULES)
    }
  } catch {}

  // One-time: put every existing library game on the Game List (new adds are
  // synced as they happen — see addLibraryGame in ipc.js).
  try {
    const settingsQ = require('./db/queries/settings')
    if (settingsQ.getSetting('migrated_library_to_list') !== '1') {
      const n = require('./db/queries/gameList').syncLibraryToList()
      settingsQ.setSetting('migrated_library_to_list', '1')
      if (n) require('./logger').info(`Library → Game List: added ${n} game(s)`)
    }
  } catch (e) {
    try { require('./logger').warn('Library → Game List sync failed', { message: e.message }) } catch {}
  }

  // One-time: remove games a buggy Scan PC imported from temp/installer folders
  // ("Setup", hash-named folders under C:\Temp\…). Only rows with no playtime
  // and no sessions are touched; their Game List copies go with them.
  try {
    const settingsQ = require('./db/queries/settings')
    if (settingsQ.getSetting('purged_junk_scan_games') !== '1') {
      const { isJunkFolder } = require('./services/pcScanner')
      const db = require('./db/database').getDb()
      const junk = db.prepare(`
        SELECT g.id, g.name, g.install_path FROM games g
        WHERE COALESCE(g.total_playtime_seconds, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.game_id = g.id)
      `).all().filter(g => g.install_path && isJunkFolder(g.install_path))
      db.transaction(() => {
        for (const g of junk) {
          db.prepare('DELETE FROM game_list WHERE game_id = ?').run(g.id)
          db.prepare('DELETE FROM games WHERE id = ?').run(g.id)
        }
      })()
      settingsQ.setSetting('purged_junk_scan_games', '1')
      if (junk.length) require('./logger').info(`Removed ${junk.length} non-game scan import(s)`, { games: junk.map(g => g.name) })
    }
    // Blank Game List cards left behind by a deleted junk game ("Redist"): nothing to show,
    // nothing the user said about them, and a name no game has.
    if (settingsQ.getSetting('purged_junk_list_rows') !== '1') {
      const { isJunkFolder } = require('./services/pcScanner')
      const { isBlankRow } = require('./db/queries/gameList')
      const db = require('./db/database').getDb()
      const rows = db.prepare('SELECT * FROM game_list WHERE game_id IS NULL').all().filter(r => isBlankRow(r) && isJunkFolder(r.name))
      for (const r of rows) db.prepare('DELETE FROM game_list WHERE id = ?').run(r.id)
      settingsQ.setSetting('purged_junk_list_rows', '1')
      if (rows.length) require('./logger').info(`Removed ${rows.length} blank Game List row(s)`, { names: rows.map(r => r.name) })
    }
  } catch (e) {
    try { require('./logger').warn('junk scan cleanup failed', { message: e.message }) } catch {}
  }

  require('./ipc')

  // Started minimized: no window at all until you open one. Loading a hidden
  // page only to unload it 60 s later cost the most exactly when it hurts, with
  // Windows still starting up or a game already running. Tracking, toasts and
  // hotkeys all run from this process and never needed it.
  if (!shouldStartMinimized()) createWindow()

  const watcher = require('./services/processWatcher')

  // Warm the two memoized exec-based lookups (Steam path via reg query, the
  // Documents dir) BEFORE the watcher can need them: when KoZo starts while a
  // game is already running, resolveOrphanSessions/first tick would otherwise
  // pay their cold execSync reg-query spawns mid-gameplay — the one window the
  // perf invariant exists to protect. One spawn each at app boot is fine.
  // Asked without blocking now (the window loads meanwhile); the watcher starts once they're in.
  try { require('./services/crackWatcher').myDocsDir?.() } catch {}
  const steamPathReady = Promise.resolve().then(() => require('./services/steamStatsWatcher').warmSteamPath?.()).catch(() => null)

  steamPathReady.finally(() => {
    watcher.start()
    // Unlocks Steam writes while no game is running (an EA game's arrive late, Offline Mode's
    // once online): read when the file changes, not at the next start or session.
    try { require('./services/steamStatsWatcher').startBackground() } catch {}
  })
  // Discord Rich Presence (off unless enabled in Settings; idle costs nothing).
  try { require('./services/discordPresence').start() } catch {}

  // The overlay window is created lazily on the first session-start / achievement
  // (overlayWindow.sendX queues the message until it finishes loading), so there's
  // no persistent extra renderer process while the app sits idle in the tray.

  const crackWatcher = require('./services/crackWatcher')
  crackWatcher.startWatching()

  // Global hotkey: flash the current session time + achievement progress over the
  // game (works while a game has focus). Registration can fail if another app
  // already owns the combo — logged, non-fatal.
  try {
    const ok = globalShortcut.register('Alt+K', () => {
      try { require('./services/statusFlash').flash() } catch {}
    })
    if (!ok) require('./logger').warn('globalShortcut Alt+K registration failed (in use by another app)')
  } catch (e) {
    require('./logger').warn('globalShortcut Alt+K error: ' + e.message)
  }

  // Open KoZo from anywhere, even closed in the tray: Ctrl + Shift + K on the
  // keyboard, or a held controller combo (Settings > Shortcuts, Xbox button by default).
  try {
    const ok = globalShortcut.register('Control+Shift+K', () => showFromAnywhere())
    if (!ok) require('./logger').warn('globalShortcut Ctrl+Shift+K registration failed (in use by another app)')
  } catch (e) {
    require('./logger').warn('globalShortcut Ctrl+Shift+K error: ' + e.message)
  }
  require('./services/controllerWake').start(() => showFromAnywhere({ gamepad: true }))
  // Tell the main window when KoZo isn't the app in front, so nothing draws
  // behind a game. Its own focus events miss this when it opens during one.
  {
    let inFront = null
    require('./services/foregroundProbe').onChange((f) => {
      const now = f.pid === process.pid
      if (now === inFront) return
      inFront = now
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:inFront', now) } catch {}
    })
    // The controller is being used while KoZo is in front: start the page's controller
    // navigation now. Chromium only lists a pad after a button press while the window
    // has focus, so it used to need a first press that did nothing.
    let lastActiveSent = 0
    require('./services/controllerInput').onInput(() => {
      if (!inFront || Date.now() - lastActiveSent < 3000) return
      lastActiveSent = Date.now()
      try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('gamepad:active', {}) } catch {}
    })
  }

  // Periodic safety-net for automatic backup (no-op unless the user enabled it)
  require('./services/autoBackup').startPeriodic()
  // Memory in the log every 10 minutes (lib/memoryLog.js).
  try { require('./lib/memoryLog').start() } catch {}

  // The network library, loaded a package at a time before the first job goes online
  // (lib/warmUp.js): loaded by that job in one go, it froze KoZo for up to 0.6 s at each start.
  setTimeout(() => { watcher.runWhenIdle('warmUp', () => require('./lib/warmUp').start()) }, 3000)

  // Silently fill in any missing game genres in the background — no button,
  // no progress UI. Delayed AND idle-gated like every other background job:
  // its per-row store fetches + synchronous DB writes must not run while a
  // game is playing (KoZo is often autostarted alongside one).
  setTimeout(() => {
    watcher.runWhenIdle('genreBackfill', () => require('./services/steamApi').runGenreBackfill().catch(() => {}))
  }, 8000)
  // Steam's tags for a search by genre: a request per 50 games, only for those without any.
  setTimeout(() => {
    watcher.runWhenIdle('gameTags', () => require('./services/gameTags').start().catch(() => {}))
  }, 10000)

  // Automatic achievement catch-up on startup, so unlocks earned while KoZo was
  // closed appear on their own — no manual sync button needed, ever. Both
  // sweeps walk the disk, so both are deferred until nothing is playing (KoZo
  // is often launched *by* a game session, or starts minimized while one is
  // already running).
  // Tell the truth about what's actually installed. Cheap (one fs.access per
  // game), and the UI already renders is_installed=0 properly — it just was
  // never being updated after a drive change or reinstall.
  setTimeout(() => {
    watcher.runWhenIdle('installCheck', () => require('./services/installCheck').reconcile().catch(() => {}))
  }, 6000)
  setInterval(checkInstalled, 5 * 60 * 1000)
  // With KoZo in the tray the same recheck rides on the watcher's idle ticks (20 to 45 s), and
  // the on-screen loop starts again after a game ends.
  watcher.onIdleTick(() => {
    require('./lib/slowJob').track('install recheck', require('./services/installCheck').recheckMissing({ reason: 'tick' }).catch(() => {}))
    if (!fastInstallTimer) armFastInstallCheck()
  })

  // Re-test the Steam profile's readability once per launch. The private-profile
  // warning is persisted, and nothing else clears it — set Game details back to
  // Public and the banner would otherwise keep warning about a solved problem.
  // One request, and only when the flag is actually set.
  setTimeout(() => {
    try {
      const flag = require('./db/queries/settings').getSetting('steam_profile_private')
      if (!flag) return
      watcher.runWhenIdle('steamPrivacyRecheck', () => require('./services/achievementSync').revalidateProfilePrivacy().catch(() => {}))
    } catch {}
  }, 10000)

  // Each part starts on its own, a moment after the one before, and is named in the log: started
  // in the same instant they held KoZo still for 0.4 to 0.7 s on every start (the maker's logs,
  // 2026-12-01 to 12-05, `idle job: startupCatchUp`).
  const catchUp = [
    // Cracked games: emulator save files.
    ['emulator files', () => require('./services/crackWatcher').scanAllCrackedGames()],
    // Steam games: the Steam client's own local stats files. This needs no API key and, unlike
    // the Web API, works with a private profile, which is why it's the primary path.
    ['Steam stats files', () => require('./services/steamStatsWatcher').scanAllSteamGames()],
    // Unlocks filed under the wrong session (once), and ones other people earned on shared accounts.
    ['shared accounts', () => require('./services/steamAccounts').reviewStored()],
    // A Steam game still called by its folder ("Excalibur") takes Steam's name for it.
    ['Steam names', () => require('./services/installCheck').steamNamesFromManifests()],
    // Steam Web: new achievements in a game's list, and unlocks earned on another PC (the stats
    // files above only know this one).
    ['Steam Web', () => require('./services/achievementSync').sweepSteamGames()],
  ]
  catchUp.forEach(([name, fn], i) => setTimeout(() => {
    watcher.runWhenIdle(`startupCatchUp: ${name}`, () => fn().catch(() => {}))
  }, 20000 + i * 1500))

  // Game-save backups: refresh the list of known save locations (weekly), turn
  // old-style folder backups into versioned ones (once), and fill the second
  // copy if it was offline. All disk work, so only while no game is running.
  setTimeout(() => {
    watcher.runWhenIdle('saveVaultStartup', async () => {
      // Backups live somewhere safe (never Temp), automatic backups on once. The drive list
      // first, without blocking, so ensure() finds it ready instead of waiting on PowerShell.
      try { await require('./services/backupHome').fixedDrivesAsync() } catch {}
      // Each step timed by name (lib/slowJob.js): an unnamed 0.6 to 0.8 s freeze came about this
      // long after every start in the maker's logs.
      const step = (name, fn) => require('./lib/slowJob').time(`saveVaultStartup: ${name}`, fn)
      try { step('backup folder', () => require('./services/backupHome').ensure()) } catch (e) { require('./logger').warn('backupHome failed', { message: e.message }) }
      try { await step('save manifest', () => require('./services/saveManifest').refresh()) } catch (e) { require('./logger').warn('saveManifest refresh failed', { message: e.message }) }
      try { step('empty folders', () => require('./services/saveVault').cleanEmpty()) } catch {}
      // Every game's saves, found on their own (saveDetect).
      try { await require('./services/saveDetect').confirmAll({ onlyDue: true }) } catch {}
      try {
        const settingsQ = require('./db/queries/settings')
        if (settingsQ.getSetting('save_vault_migrated') !== '1') {
          const vault = require('./services/saveVault')
          const games = require('./db/database').getDb().prepare('SELECT id, name FROM games').all()
          let n = 0
          for (const g of games) n += vault.migrateLegacy(g)
          settingsQ.setSetting('save_vault_migrated', '1')
          if (n) require('./logger').info(`saveVault: imported ${n} older backup(s)`)
        }
        // Before the second copy and Google Drive look at them.
        const tidied = await require('./services/saveVault').tidyAll(require('./db/database').getDb().prepare('SELECT id, name FROM games').all())
        if (tidied?.points) require('./services/autoSaveBackup').tellChanged()
        await require('./services/autoSaveBackup').catchUp()
        step('second copy', () => require('./services/backupCopy').syncNow()).catch(e => require('./logger').warn('backupCopy: startup sync failed', { message: e.message }))
      } catch (e) { require('./logger').warn('saveVault startup failed', { message: e.message }) }
      try { require('./services/googleDrive').syncSoon(5000) } catch {}
    })
  }, 45000)

  // What the work above read again while KoZo sits in the tray (lib/trayMemory.js).
  require('./lib/trayMemory').watch(() => ({
    windowGone: !mainWindow || mainWindow.isDestroyed(),
    sessionActive: watcher.isSessionActive(),
  }))

  // Card-size cover copies whose cover is gone (services/cardCovers.js).
  setTimeout(() => { watcher.runWhenIdle('cardCoversCleanup', () => require('./services/cardCovers').cleanup()) }, 90000)

  // Caches grown too big, an old installer, a second Start menu entry (services/housekeeping.js).
  // Not in a test run: it looks outside its own profile.
  if (process.env.KOZO_SMOKE !== '1') {
    setTimeout(() => { watcher.runWhenIdle('housekeeping', () => require('./services/housekeeping').run()) }, 75000)
  }

  // KoZo's shortcuts in the accent color (services/shortcutIcon.js): an update reinstalls
  // them with the exe's purple icon, so they're repainted once a start (installed app only).
  setTimeout(() => {
    watcher.runWhenIdle('shortcutIcons', () => {
      let hex = null
      try { hex = require('./db/queries/settings').getSetting('accent_color') } catch {}
      return require('./services/shortcutIcon').update(hex).catch(e => require('./logger').debug('shortcut icons failed', { message: e.message }))
    })
  }, 60000)

  // Upcoming's data, ready before the first visit (network only, and nothing at
  // all while its cache is fresh).
  setTimeout(() => {
    watcher.runWhenIdle('upcomingWarm', () => require('./services/steamApi').warmUpcoming().catch(e => require('./logger').debug('warmUpcoming failed', { message: e.message })))
  }, 15000)

  // "It's out now!" — notify when a tracked upcoming game's release date passes.
  try { require('./services/releaseWatch').start() } catch {}
  try { require('./services/deals').start() } catch {}
  // KoZo on your phone: does nothing until signed in (Settings > Phone).
  try { require('./services/cloudSync').start() } catch {}
  // Smart suggestions: carry over last month's plan, games you stopped playing (once a day).
  try { require('./services/suggestions').start() } catch {}
  setTimeout(() => { watcher.runWhenIdle('suggestionsCheck', () => require('./services/suggestions').check()) }, 60000)

  // Auto-update from GitHub Releases (packaged builds only; silent when the
  // release repo isn't configured yet).
  try { require('./services/appUpdater').setupAutoUpdate() } catch {}

  // Zero-setup Steam: if no SteamID is saved yet, read the logged-in account
  // from the local Steam install so the user never has to type it.
  try {
    const settingsQ = require('./db/queries/settings')
    if (!settingsQ.getSetting('steam_user_id')) {
      // Only when Steam has exactly one account: with several, which one is the user's can't be
      // told (the last one signed in was once a shared account), so Settings asks.
      const d = require('./services/steamStatsWatcher').detectLoggedInUser()
      if (d?.steamId) {
        settingsQ.setSetting('steam_user_id', d.steamId)
        if (d.personaName) settingsQ.setSetting('steam_persona', d.personaName)
        require('./logger').info(`Auto-detected Steam account: ${d.personaName || d.steamId}`)
      }
    }
  } catch {}

  const trayHandle = setupTray(watcher)
  watcher.onChange(() => trayHandle?.refreshMenu())

  // "New game detected" is a notification now: it goes to the overlay window
  // (visible over any game or the desktop) instead of a card inside the app.
  // The overlay's "Add to library" button calls back via overlay:addUnknownGame,
  // which brings up the main window with the Add flow prefilled.
  watcher.onUnknownProcess((data) => {
    try { require('./overlayWindow').sendUnknownGame(data) } catch (e) {
      try { require('./logger').warn('unknown-game notify failed: ' + e.message) } catch {}
    }
  })
})

// Shared by will-quit and the window's session-end (Windows shutdown/logoff).
// Each step is isolated so one failure can't skip the flushes or the DB close.
let _exitFlushed = false
function flushOnExit() {
  if (_exitFlushed) return
  _exitFlushed = true
  try { require('./services/processWatcher').stop() } catch {}
  try { require('./services/crackWatcher').stopWatching() } catch {}
  try { require('./services/steamStatsWatcher').stopBackground() } catch {}
  try { require('./services/controllerWake').stop() } catch {}
  try { require('./services/discordPresence').stop() } catch {}
  try { require('./services/autoBackup').flush() } catch {}
  // Save snapshots deferred to idle would otherwise die with the process.
  try { require('./services/autoSaveBackup').flushPending() } catch {}
  try { globalShortcut.unregisterAll() } catch {}
  // Last: both flushes above read the DB, so the handle has to outlive them.
  try { require('./db/database').closeDatabase() } catch {}
}

app.on('will-quit', flushOnExit)

app.on('window-all-closed', () => {
  // The main window is deliberately destroyed while parked in the tray to
  // free RAM (see armDestroyTimer) — that leaves zero windows without
  // meaning to quit. Only actually quit if the user chose to (Quit from tray
  // / an OS quit sets isQuitting before any window closes).
  if (app.isQuitting) app.quit()
})

app.on('before-quit', () => {
  app.isQuitting = true
})

// `npm run dev` (scripts/dev-electron.js) asks for a clean quit when a file in
// electron/ changes, then starts a fresh process, so main-process edits apply.
if (!app.isPackaged && typeof process.send === 'function') {
  process.on('message', (m) => {
    if (m === 'kozo:dev-restart') { app.isQuitting = true; app.quit() }
  })
}

app.on('activate', () => { getOrCreateMainWindow() })

module.exports = { getMainWindow: () => mainWindow, getOrCreateMainWindow, showFromAnywhere, unloadForGame }
