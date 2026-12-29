'use strict'

// Release, price and sale news (releaseWatch.js, deals.js) comes as KoZo's own toast, always
// (the maker: "we will just use the application notification"). Windows notifications were a
// switch in Settings until 2.0.1. Outside a game the toast waits until someone is at the PC (the
// mouse or keyboard was used in the last minute), so it isn't missed the way the old 10-second
// toast was, stays 20 s, and a click opens the page it's about.

const logger = require('../logger')

function sessionActive() {
  try { return require('./processWatcher').isSessionActive() } catch { return false }
}

// Bring KoZo up on a page (a hash route such as '/upcoming?view=tracked').
function openInApp(where) {
  const go = (win) => {
    if (!where) return
    try { win.webContents.executeJavaScript(`window.location.hash = ${JSON.stringify('#' + where)}`).catch(() => {}) } catch {}
  }
  try {
    const main = require('../main')
    if (main.showFromAnywhere) main.showFromAnywhere({ afterShow: go })
    else main.getOrCreateMainWindow(go)
  } catch (e) { logger.warn('notifications: open failed', { message: e.message }) }
}

// One piece of news. `overlay` sends the toast (a function), `open` is the page a click opens,
// `title` is for the log.
async function notify({ kind, title, open = null, overlay }) {
  const away = !sessionActive()
  const show = () => {
    try { overlay?.({ open, away }) } catch (e) { logger.warn('notifications: overlay toast failed', { message: e.message }) }
    logger.info('notifications: KoZo toast', { kind, title, away })
  }
  if (away) whenPresent(show)
  else show()
}

// Outside a game the toast waits for someone at the PC: KoZo in the tray with nobody there
// was why the old toast was never seen. Checked every 10 s, for at most a day; a game
// starting meanwhile shows it at once (over the game, as before).
const waiting = []
let presenceTimer = null
const PRESENT_SEC = 60
function idleSeconds() {
  try { return require('electron').powerMonitor.getSystemIdleTime() } catch { return 0 }
}
function whenPresent(fn) {
  if (idleSeconds() < PRESENT_SEC) { fn(); return }
  waiting.push({ fn, until: Date.now() + 24 * 3600 * 1000 })
  if (presenceTimer) return
  presenceTimer = setInterval(() => {
    const now = Date.now()
    for (let i = waiting.length - 1; i >= 0; i--) if (waiting[i].until < now) waiting.splice(i, 1)
    if (waiting.length && (idleSeconds() < 5 || sessionActive())) {
      for (const w of waiting.splice(0)) { try { w.fn() } catch {} }
    }
    if (!waiting.length) { clearInterval(presenceTimer); presenceTimer = null }
  }, 10 * 1000)
  presenceTimer.unref?.()
}

// The generic toast (OverlayApp NoticeToast) for news without a toast of its own. `extra`
// carries where a click goes and whether a game is running (notify).
function overlayNotice(payload) {
  return (extra = {}) => require('../overlayWindow').sendNotice({ ...payload, ...extra })
}

module.exports = { notify, overlayNotice, openInApp }
