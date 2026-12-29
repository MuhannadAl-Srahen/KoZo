'use strict'

// Gives back the memory Chromium's graphics process keeps after KoZo's windows
// are gone. It holds what it drew (covers, trailers, page layers) and Electron
// has no call to release it: measured with the window closed, 74 MB after the
// Library and 295 MB after Upcoming. On graphics built into the processor that
// is ordinary RAM, and it is most of what Task Manager shows for KoZo in the tray.
// Ending the process frees it; Chromium starts a fresh one (about 30 MB) the
// next time something is drawn. Measured: the reopened window drew normally,
// with graphics acceleration still on.
//
// Chromium counts a graphics process that ends as a crash, and at the third close together
// it stops using the graphics card (KoZo's own Electron, 2026-12-27). It forgives one for
// every 5 minutes since the last. So KoZo keeps the same count, real crashes included, and
// never makes the third itself: two in a row are fine, then it waits until one is forgiven.
// Never with a window on screen, never during a game (the overlay is up then), and only when
// the process holds enough to be worth it. As a game starts it leaves two spare, because that
// is when a graphics driver is most likely to end the process on its own.
// It was once every 2 hours: KoZo opened and closed again kept 116 MB in the tray until then.
// Telling Chromium that memory is short instead freed almost nothing (125 to 115 MB).

const { app, BrowserWindow } = require('electron')
const logger = require('../logger')

const WAIT_MS = 3 * 1000                   // after the last window went away
const FORGIVE_MS = 5 * 60 * 1000 + 10 * 1000   // Chromium's 5 minutes, and a little more
const MAX_COUNT = 1                        // ends it may still hold against us before one more
// Below this, leave it alone (a fresh one holds about 20 to 30). It was 150, and a first evening's
// use ends just under that: 141 MB stayed for as long as KoZo sat in the tray. Then 90, and a
// copy of the maker's library after six pages left 77 MB there (2026-12-15), against 21 MB in
// a run where it was ended: the tray at 143 MB instead of 85.
const MIN_MB = 50

let timer = null
let ends = { count: 0, at: 0 }             // Chromium's count, as it stood at the last end

// Pure: how many ends Chromium still holds against the graphics process.
function held({ count, at }, now) {
  return Math.max(0, count - Math.floor((now - at) / FORGIVE_MS))
}
// Pure: the count after one more end.
function ended(e, now) { return { count: held(e, now) + 1, at: now } }

// Pure: should the graphics process be restarted now?
// `starting`: a game was seen this instant and the overlay isn't up yet (forGame below).
function shouldTrim({ now, ends, windowShown, sessionActive, starting, compositing, mb }) {
  if (held(ends, now) > (starting ? 0 : MAX_COUNT)) return false
  if (windowShown || (sessionActive && !starting)) return false
  if (!String(compositing || '').startsWith('enabled')) return false   // software drawing: nothing to free
  return mb >= MIN_MB
}

// Pure: how long until one end is forgiven, when the count is all that holds a trim back; else 0.
function retryIn(state) {
  if (shouldTrim(state) || !shouldTrim({ ...state, ends: { count: 0, at: 0 } })) return 0
  const since = state.now - state.ends.at
  return FORGIVE_MS - (since % FORGIVE_MS)
}

function run({ starting = false } = {}) {
  clearTimeout(timer); timer = null
  try {
    const gpu = app.getAppMetrics().find(m => m.type === 'GPU')
    if (!gpu) return false
    const kb = gpu.memory?.privateBytes ?? gpu.memory?.workingSetSize ?? 0
    const mb = Math.round(kb / 1024)
    let sessionActive = false
    try { sessionActive = require('./processWatcher').isSessionActive() } catch {}
    const state = {
      now: Date.now(),
      ends,
      windowShown: BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.isVisible()),
      sessionActive,
      starting,
      compositing: app.getGPUFeatureStatus()?.gpu_compositing,
      mb,
    }
    if (!shouldTrim(state)) {
      // Closed a third time in a few minutes, KoZo would keep what it had drawn until the next
      // time a window closed: overnight, in the tray. It looks again when one is forgiven.
      const wait = retryIn(state)
      if (wait) arm(wait + 1000)
      return false
    }
    require('../lib/gpuGuard').endingIt()
    process.kill(gpu.pid)
    logger.info(`gpuTrim: restarted the graphics process to free ${mb} MB`)
    return true
  } catch (e) {
    logger.debug('gpuTrim: skipped', { message: e.message })
    return false
  }
}

// Every end counts, ours and a driver's (main.js, once at the start).
function countEnds() {
  app.on('child-process-gone', (_e, d) => {
    if (d?.type === 'GPU' && d.reason !== 'clean-exit') ends = ended(ends, Date.now())
  })
}

// A game is starting and KoZo's window has just gone to the tray for it: what the window drew
// (99 MB on a copy of the maker's library after five pages) stayed for the whole game, because
// nothing is freed once one runs. This is the one safe moment: the game is on its loading
// screens and the overlay isn't on screen yet.
function forGame() { return run({ starting: true }) }

// Called when the main window unloads and when the overlay is torn down.
function schedule() { arm(WAIT_MS) }
function arm(ms) {
  clearTimeout(timer)
  timer = setTimeout(() => run(), ms)
  if (timer.unref) timer.unref()
}

module.exports = { schedule, forGame, countEnds, shouldTrim, retryIn, held, ended, FORGIVE_MS, MIN_MB }
