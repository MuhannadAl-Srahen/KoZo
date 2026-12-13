'use strict'

// Auto-update via electron-updater + GitHub Releases. Fully silent when the
// publish repo isn't configured yet (package.json build.publish owner is
// REPLACE_ME) or when running unpackaged — the Settings button reports a
// friendly "not configured" instead of an error.

const logger = require('../logger')

let _wired = false

// Last known update state, pushed to every window as `app:update` and readable
// on demand (app:updateState) so a window opened later still shows the banner.
// state: idle | downloading | ready | failed. wanted = Update was pressed (install the
// moment the download is done), afterGame = waiting for the running game to close,
// installing = KoZo is quitting to install. The sidebar's Update button shows all of it.
let _state = { state: 'idle' }
function setState(patch) {
  _state = { ..._state, ...patch }
  try {
    const { BrowserWindow } = require('electron')
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send('app:update', _state)
    }
  } catch {}
}
function getState() { return _state }

// GitHub release notes arrive as HTML (or an array of per-version notes).
function notesText(notes) {
  const raw = Array.isArray(notes) ? notes.map(n => n?.note || '').join('\n\n') : (notes || '')
  return String(raw)
    .replace(/<\/(p|li|h\d)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n').replace(/<li>/gi, '• ')
    .replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n').trim()
}

function getAutoUpdater() {
  const { autoUpdater } = require('electron-updater')
  if (!_wired) {
    _wired = true
    autoUpdater.autoDownload = true
    autoUpdater.autoInstallOnAppQuit = true
    autoUpdater.on('error', (e) => {
      logger.warn('appUpdater:', { message: e?.message })
      // A download that broke off: the button says so and tries again on a click.
      if (_state.state === 'downloading') setState({ state: 'failed', wanted: false, afterGame: false })
    })
    autoUpdater.on('update-available', (info) => {
      setState({ state: 'downloading', version: info?.version || null, notes: notesText(info?.releaseNotes), percent: 0 })
    })
    let lastPct = -1
    autoUpdater.on('download-progress', (p) => {
      const percent = Math.floor(p?.percent || 0)
      if (percent === lastPct) return
      lastPct = percent
      setState({ state: 'downloading', percent })
    })
    autoUpdater.on('update-downloaded', (info) => {
      setState({ state: 'ready', version: info?.version || _state.version, notes: notesText(info?.releaseNotes) || _state.notes, percent: 100 })
      // Update was pressed while it downloaded: install now (after the game, if one runs).
      if (_state.wanted) { installNow(); return }
      // Never over a game: the download can finish mid-game (KoZo starts with Windows, a game
      // starts right after), and a box popping up can pull a full-screen game out of focus. The
      // in-app bar says it's ready meanwhile; the question waits until no game is running.
      require('./processWatcher').runWhenIdle('updateReady', () => { askToRestart(info) })
    })
  }
  return autoUpdater
}

async function askToRestart(info) {
  try {
    const { dialog } = require('electron')
    const r = await dialog.showMessageBox({
      type: 'info',
      title: 'KoZo update ready',
      message: `KoZo ${info?.version || ''} has been downloaded.`,
      detail: 'Restart now to apply the update, or it installs automatically the next time you quit.',
      buttons: ['Restart now', 'Later'],
      defaultId: 0,
      cancelId: 1,
    })
    if (r.response === 0) getAutoUpdater().quitAndInstall()
  } catch (e) {
    logger.warn('appUpdater: update-downloaded dialog failed', { message: e.message })
  }
}

// When KoZo looks for a new version by itself. It used to look 15 s after start and then every
// 4 hours, skipping any look that fell during a game, and a look that failed (KoZo starts with
// Windows, often before the network is up) waited the whole 4 hours. A release that came out while
// KoZo sat in the tray was only found from Settings (the maker: "it's need to go to settings to
// check for update, not the application will found it"). Now it looks 15 s after start, again 1, 5
// and then every 15 minutes while looking fails, every hour, and each time the window is opened or
// comes to the front (at most every 20 minutes); a look that falls in a game waits for it to close.
// checkForUpdates, not checkForUpdatesAndNotify: that one shows Windows' own toast.
const HOURLY_MS = 60 * 60 * 1000
const ON_SHOW_GAP_MS = 20 * 60 * 1000
const RETRY_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000]
// Pure: look now? Not while a look runs, not once a new version is downloading or downloaded (a
// download that failed is looked for again), and not sooner than `gap` after the last look.
function shouldCheck({ now, lastAt, state, checking, gap = 0 }) {
  if (checking) return false
  if (state === 'downloading' || state === 'ready') return false
  return !lastAt || now - lastAt >= gap
}
// Pure: how long after the Nth failed look in a row to look again.
function retryDelay(fails) {
  return RETRY_MS[Math.min(Math.max(1, fails), RETRY_MS.length) - 1]
}

let lastCheckAt = 0
let checking = false
let fails = 0
let retryTimer = null
function autoCheck(reason, gap = 0) {
  const { app } = require('electron')
  if (!app.isPackaged) return false
  if (!shouldCheck({ now: Date.now(), lastAt: lastCheckAt, state: _state.state, checking, gap })) return false
  const watcher = require('./processWatcher')
  if (watcher.isSessionActive()) {
    watcher.runWhenIdle('updateCheck', () => autoCheck(`${reason}, after a game`, gap))
    return false
  }
  checking = true
  lastCheckAt = Date.now()
  clearTimeout(retryTimer)
  Promise.resolve()
    .then(() => getAutoUpdater().checkForUpdates())
    .then((r) => {
      fails = 0
      // A download that breaks off is reported by the 'error' event; nothing else waits on it.
      r?.downloadPromise?.catch?.(() => {})
      logger.info('appUpdater: looked for a new version', { reason, latest: r?.updateInfo?.version || null })
    })
    .catch((e) => {
      fails++
      const wait = retryDelay(fails)
      logger.warn('appUpdater: looking for a new version failed', { reason, message: e?.message, againInMin: Math.round(wait / 60000) })
      retryTimer = setTimeout(() => autoCheck('again after a failed look'), wait)
      retryTimer.unref?.()
    })
    .finally(() => { checking = false })
  return true
}

// main.js calls this when the window is shown or comes to the front.
function checkOnShow() { return autoCheck('window opened', ON_SHOW_GAP_MS) }

function setupAutoUpdate() {
  const { app } = require('electron')
  if (!app.isPackaged) return
  setTimeout(() => autoCheck('start'), 15000).unref?.()
  // A minute of slack, so a look the window just made doesn't make the hourly one wait an hour more.
  setInterval(() => autoCheck('hourly', HOURLY_MS - 60 * 1000), HOURLY_MS).unref?.()
}

// Plain GitHub Releases lookup — works in dev AND packaged, needs no
// electron-updater metadata, so "did I push a newer build to the repo?" can be
// answered even before the app is installed from a release.
function isNewer(latest, current) {
  const a = String(latest).split('.').map(n => parseInt(n, 10) || 0)
  const b = String(current).split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0)
  }
  return false
}

async function fetchLatestRelease() {
  const pkg = require('../../package.json')
  const pub = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish
  if (!pub?.owner || !pub?.repo || /replace_me/i.test(pub.owner)) return { notConfigured: true }
  const repo = `${pub.owner}/${pub.repo}`
  const axios = require('axios')
  const r = await axios.get(`https://api.github.com/repos/${repo}/releases/latest`, {
    timeout: 10_000,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'KoZo' },
    validateStatus: () => true,
  })
  if (r.status === 404) return { noReleases: true, repo }
  if (r.status !== 200) return { error: `GitHub responded ${r.status}`, repo }
  const latest = String(r.data?.tag_name || '').replace(/^v/i, '') || null
  return {
    latest,
    repo,
    releaseUrl: r.data?.html_url || `https://github.com/${repo}/releases`,
  }
}

// Manual check for the Settings button. Always resolves within 15s — a slow or
// unreachable update server must never leave the button spinning forever.
async function checkForUpdates() {
  const { app } = require('electron')
  if (!app.isPackaged) {
    // Dev build: electron-updater can't install anything, but the repo can
    // still be QUERIED — report whether a newer release exists up on GitHub.
    const rel = await fetchLatestRelease().catch(e => ({ error: e?.message || 'fetch failed' }))
    return {
      dev: true,
      current: app.getVersion(),
      ...rel,
      updateAvailable: !!(rel.latest && isNewer(rel.latest, app.getVersion())),
    }
  }
  lastCheckAt = Date.now()
  try {
    const result = await Promise.race([
      getAutoUpdater().checkForUpdates(),
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('timed_out')), 15000)
        t.unref?.()
      }),
    ])
    const latest = result?.updateInfo?.version || null
    return {
      current: app.getVersion(),
      latest,
      // isNewer, not `!==` — a string compare reports an "update" whenever the
      // installed build is AHEAD of the latest release (a local build, or right
      // after bumping the version), and that update can never download.
      // Matches the dev branch above.
      updateAvailable: !!(latest && isNewer(latest, app.getVersion())),
    }
  } catch (e) {
    const msg = e?.message || ''
    if (msg === 'timed_out') {
      return { current: app.getVersion(), error: 'timed_out' }
    }
    if (/404|ENOTFOUND|Unable to find|releases/i.test(msg)) {
      // electron-updater found no update metadata — check the repo directly so
      // "repo has no releases yet" and "misconfigured" get distinct answers.
      const rel = await fetchLatestRelease().catch(() => null)
      if (rel?.noReleases) return { current: app.getVersion(), noReleases: true, repo: rel.repo }
      if (rel?.latest) {
        return {
          current: app.getVersion(),
          latest: rel.latest,
          releaseUrl: rel.releaseUrl,
          repo: rel.repo,
          updateAvailable: isNewer(rel.latest, app.getVersion()),
          manualOnly: true,   // release exists but updater metadata (latest.yml) is missing
        }
      }
      return { current: app.getVersion(), notConfigured: true }
    }
    // Anything else (GitHub's download server answering with an error page, a dropped
    // connection) is logged in full and shown as a short sentence: the raw message, a
    // whole HTML page with signed links, filled the About tab (the maker pressed Check
    // for updates while 1.16.2's files were still being uploaded).
    try { require('../logger').warn('appUpdater: check failed', { message: msg.slice(0, 600) }) } catch {}
    const rel = await fetchLatestRelease().catch(() => null)
    if (rel?.latest && isNewer(rel.latest, app.getVersion())) {
      return { current: app.getVersion(), latest: rel.latest, error: 'publishing' }
    }
    return { current: app.getVersion(), error: 'unreachable' }
  }
}

// Quit and install. Never while a game runs: the installer's window would pull a full-screen
// game out of focus and KoZo would stop counting the session, so it waits for the game.
function installNow() {
  if (require('./processWatcher').isSessionActive()) {
    setState({ afterGame: true })
    require('./processWatcher').runWhenIdle('updateInstall', () => installNow())
    return { afterGame: true }
  }
  setState({ installing: true, afterGame: false })
  const { app } = require('electron')
  if (app.isPackaged) setTimeout(() => getAutoUpdater().quitAndInstall(), 400)
  return { installing: true }
}

// The Update button (sidebar, the bar at the top, Settings > About): ready = restart into
// the new version now; still downloading = install the moment it's done; a download that
// failed = try again, then install.
function installUpdate() {
  const st = _state.state
  if (st === 'ready') return installNow()
  if (st === 'downloading') { setState({ wanted: true }); return { whenReady: true } }
  if (st === 'failed') {
    setState({ state: 'downloading', wanted: true, percent: 0 })
    getAutoUpdater().checkForUpdates().catch((e) => {
      logger.warn('appUpdater: retry failed', { message: e?.message })
      setState({ state: 'failed', wanted: false })
    })
    return { whenReady: true }
  }
  return false
}

// Notes for one released version — the "What's new" card after an update.
// The notes shipped inside this build (build/release-notes.md, in build.files), when they are
// this version's: What's new works with no internet, and the moment the update starts.
function localReleaseNotes(version) {
  try {
    // Beside electron/ in the app (inside app.asar when installed), also when a script starts it.
    const text = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'build', 'release-notes.md'), 'utf8')
    const first = text.replace(/\r/g, '').split('\n')[0].trim()
    if (first !== `KoZo ${version}`) return null
    return { version, notes: text.trim(), url: null }
  } catch { return null }
}

async function fetchReleaseNotes(version) {
  const pkg = require('../../package.json')
  const pub = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish
  if (!pub?.owner || !pub?.repo) return null
  const axios = require('axios')
  const r = await axios.get(`https://api.github.com/repos/${pub.owner}/${pub.repo}/releases/tags/v${version}`, {
    timeout: 10_000,
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'KoZo' },
    validateStatus: () => true,
  })
  if (r.status !== 200) return null
  return { version, notes: String(r.data?.body || '').trim(), url: r.data?.html_url || null }
}

// Pure: show "What's new" by itself, and write down this version as seen?
// Only after a real update, to a newer version. A copy run from the source never touches it: it
// shares the maker's profile, so it wrote 1.17.0 there, and the installed 1.16.4 took the change
// for an update and opened 1.16.4's notes just as 1.17.0 arrived. A fresh install only writes its
// version. With a newer KoZo on its way the bar already offers that one's notes, so the old ones
// stay out of the way (they are in Settings > About).
function whatsNewPlan({ seen, current, packaged, state }) {
  if (!packaged || seen === current) return { record: false, show: false }
  const updated = !!seen && isNewer(current, seen)
  return { record: true, show: updated && state !== 'downloading' && state !== 'ready' }
}

// This version's notes: the ones in the build, else the GitHub release's.
async function notesFor(version) {
  const local = localReleaseNotes(version)
  if (local) {
    const web = await fetchReleaseNotes(version).catch(() => null)
    return { ...local, url: web?.url || null }
  }
  return (await fetchReleaseNotes(version).catch(() => null)) || { version, notes: '' }
}

module.exports = { setupAutoUpdate, checkOnShow, shouldCheck, retryDelay, whatsNewPlan, checkForUpdates, fetchLatestRelease, isNewer, getState, setState, installUpdate, fetchReleaseNotes, localReleaseNotes, notesFor, getAutoUpdater }
