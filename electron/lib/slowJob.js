'use strict'

// Work on the main process that held it up. That process also runs the window's drawing
// and input, so anything slow here freezes KoZo for that long (a player: "120fps drops
// suddenly to 2fps"). Jobs over 50 ms are kept so the freeze watchdog (ipc.js) can name
// them; over 100 ms they are logged as `slow job: <name> N ms`.
const { performance } = require('perf_hooks')

const KEEP_MS = 50
const LOG_MS = 100
const recent = []

function note(name, ms) {
  if (!(ms >= KEEP_MS)) return
  recent.push({ name, ms: Math.round(ms), at: Date.now() })
  if (recent.length > 80) recent.shift()
  if (ms >= LOG_MS) { try { require('../logger').info(`slow job: ${name} ${Math.round(ms)} ms`) } catch {} }
}

// Times a synchronous piece of work and passes its result (or error) through.
function time(name, fn) {
  const t = performance.now()
  try { return fn() } finally { note(name, performance.now() - t) }
}

// The jobs that ran in the last `ms` milliseconds.
function since(ms) {
  const from = Date.now() - ms
  return recent.filter(r => r.at >= from)
}

module.exports = { time, note, since, KEEP_MS, LOG_MS }
