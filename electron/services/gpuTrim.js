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
// Chromium counts a graphics process that ends as a crash, and after a few
// close together it stops using the graphics card. So this runs at most once
// every 2 hours (Chromium forgives one per hour), never with a window on
// screen, never during a game or its launch (the overlay is up then), and only
// when the process holds enough to be worth it.

const { app, BrowserWindow } = require('electron')
const logger = require('../logger')

const WAIT_MS = 30 * 1000                  // after the last window went away
const MIN_GAP_MS = 2 * 60 * 60 * 1000      // between two restarts
// Below this, leave it alone (a fresh one holds about 20 to 30). It was 150, and a first evening's
// use ends just under that: 141 MB stayed for as long as KoZo sat in the tray. Then 90, and a
// copy of the maker's library after six pages left 77 MB there (2026-12-15), against 21 MB in
// a run where it was ended: the tray at 143 MB instead of 85.
const MIN_MB = 50

let timer = null
let lastAt = 0

// Pure: should the graphics process be restarted now?
// `starting`: a game was seen this instant and the overlay isn't up yet (forGame below).
function shouldTrim({ now, lastAt, windowShown, sessionActive, starting, compositing, mb }) {
  if (now - lastAt < MIN_GAP_MS) return false
  if (windowShown || (sessionActive && !starting)) return false
  if (!String(compositing || '').startsWith('enabled')) return false   // software drawing: nothing to free
  return mb >= MIN_MB
}

// Pure: how long until the 2 hours are over, when they are all that holds a trim back; else 0.
function retryIn(state) {
  if (shouldTrim(state) || !shouldTrim({ ...state, lastAt: -Infinity })) return 0
  return Math.max(0, state.lastAt + MIN_GAP_MS - state.now)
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
      lastAt,
      windowShown: BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.isVisible()),
      sessionActive,
      starting,
      compositing: app.getGPUFeatureStatus()?.gpu_compositing,
      mb,
    }
    if (!shouldTrim(state)) {
      // Closed a second time within the 2 hours, KoZo kept what it had drawn until the next time
      // a window closed: overnight, in the tray. It looks once more when they are over.
      const wait = retryIn(state)
      if (wait) arm(wait + 1000)
      return false
    }
    lastAt = Date.now()
    process.kill(gpu.pid)
    logger.info(`gpuTrim: restarted the graphics process to free ${mb} MB`)
    return true
  } catch (e) {
    logger.debug('gpuTrim: skipped', { message: e.message })
    return false
  }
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

module.exports = { schedule, forGame, shouldTrim, retryIn, MIN_GAP_MS, MIN_MB }
