'use strict'

// Names the freezes nothing else names. Most of a player's freeze lines were "unnamed" (issue
// #55): the watchdog in ipc.js can only list work that was wrapped by hand (lib/slowJob.js).
//
// A worker thread watches a counter the main process adds 1 to every 100 ms. When it hasn't
// moved for 0.3 s (it was 0.7, and most of the maker's freezes were shorter, so they stayed unnamed), the worker asks the main thread to pause through Node's inspector (the
// main thread answers between two steps of JavaScript, even inside a long gzip or file read),
// reads where it was and lets it go at once. Once per freeze, at most every 10 s (the watchdog
// writes no more lines than that); nothing at all while KoZo runs
// smoothly. The watchdog adds it to its line as "where": file names, lines and functions only,
// never a folder. If any of it isn't available, it stays off and nothing else changes.

const path = require('path')
const { isMainThread, parentPort, workerData } = require('worker_threads')

const STUCK_MS = 300
const CATCH_GAP_MS = 10 * 1000

// ── The worker ──────────────────────────────────────────────────────────────
if (!isMainThread && parentPort && workerData?.stallCatcher) {
  const inspector = require('inspector')
  const beat = new Int32Array(workerData.stallCatcher)
  let last = Atomics.load(beat, 0), moved = Date.now(), caught = false, caughtAt = 0
  let iv = null
  const catchNow = () => {
    let session = null
    const done = () => {
      try { session.post('Debugger.disable') } catch {}
      // Left connected, Node would wait for it when KoZo quits.
      try { session.disconnect() } catch {}
    }
    try {
      session = new inspector.Session()
      session.connectToMainThread()
      // A paused frame names its script only by id: the file comes from the list the debugger
      // sends as it is switched on.
      const urls = new Map()
      session.on('Debugger.scriptParsed', ({ params }) => { if (params?.url) urls.set(params.scriptId, params.url) })
      session.once('Debugger.paused', ({ params }) => {
        const frames = (params?.callFrames || []).slice(0, 14).map(f => ({ fn: f.functionName || '', url: f.url || urls.get(f.location?.scriptId) || '', line: (f.location?.lineNumber ?? -1) + 1 }))
        // The counter moved before the pause landed: the freeze was over, the place is not its.
        const over = Atomics.load(beat, 0) !== last
        try { session.post('Debugger.resume', done) } catch { done() }
        if (!over) parentPort.postMessage({ frames, stuckMs: Date.now() - moved })
      })
      session.post('Debugger.enable')
      session.post('Debugger.pause')
    } catch (e) {
      try { done() } catch {}
      clearInterval(iv)
      parentPort.postMessage({ off: e.message })
    }
  }
  iv = setInterval(() => {
    const v = Atomics.load(beat, 0)
    if (v !== last) { last = v; moved = Date.now(); caught = false; return }
    const now = Date.now()
    if (!caught && now - moved > STUCK_MS && now - caughtAt > CATCH_GAP_MS) { caught = true; caughtAt = now; catchNow() }
  }, 50)
}

// ── The main process ────────────────────────────────────────────────────────
let started = false
let latest = null   // { at, where }

// Pure: the frames worth naming. KoZo's own files first (not Node's or a package's); when the
// freeze was in none of them, the first frames that have a file.
function describe(frames) {
  const file = (url) => {
    const u = String(url || '')
    if (/^node:/.test(u)) return u
    try { return path.basename(decodeURIComponent(u.replace(/^file:\/\/\/?/, ''))) } catch { return path.basename(u) }
  }
  const named = (frames || []).filter(f => f && f.url)
  const own = named.filter(f => /[\\/]electron[\\/]/.test(f.url) && !/node_modules/.test(f.url))
  return (own.length ? own : named).slice(0, 4).map(f => `${file(f.url)}:${f.line}${f.fn ? ` ${f.fn}` : ''}`)
}

function start() {
  if (started) return
  started = true
  try {
    const { Worker } = require('worker_threads')
    const shared = new SharedArrayBuffer(4)
    const beat = new Int32Array(shared)
    setInterval(() => Atomics.add(beat, 0, 1), 100).unref()
    // Kept small: it only ever holds a few frames.
    const w = new Worker(__filename, { workerData: { stallCatcher: shared }, resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4 } })
    w.unref()
    w.on('message', (m) => {
      if (m?.frames) latest = { at: Date.now(), where: describe(m.frames) }
      else if (m?.off) { try { require('../logger').debug('stallCatcher: off', { message: m.off }) } catch {} }
    })
    w.on('error', (e) => { try { require('../logger').debug('stallCatcher: off', { message: e.message }) } catch {} })
  } catch (e) {
    try { require('../logger').debug('stallCatcher: off', { message: e.message }) } catch {}
  }
}

// Where the main thread was during a freeze of `ms` that ended at `endedAt`, or null.
function whereFor(endedAt, ms) {
  if (!latest || latest.at < endedAt - ms - 250 || latest.at > endedAt + 1000) return null
  return latest.where.length ? latest.where : null
}

module.exports = { start, whereFor, describe, STUCK_MS }
