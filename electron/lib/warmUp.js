'use strict'

// The first request loads axios, and that was paid by the first job that goes online, while
// Windows is still starting things (`idle job: upcomingWarm` up to 4.7 s in the maker's logs).
// Loaded here beforehand instead, with http2 (Node's own) as a step of its own. axios is one file
// in a build (lib/axios.js); it used to be warmed up a package at a time, and on a busy disk
// single packages still took up to 0.9 s.
const STEP_MS = 40

let started = false
function start({ stepMs = STEP_MS } = {}) {
  if (started) return Promise.resolve()
  started = true
  const steps = [['http2', () => require('http2')], ['axios', () => require('./axios')]]
  const slowJob = require('./slowJob')
  return new Promise(resolve => {
    let i = 0
    const next = () => {
      if (i >= steps.length) return resolve()
      const [name, step] = steps[i++]
      try { slowJob.time(`warm up: ${name}`, step) } catch {}
      setTimeout(next, stepMs)
    }
    next()
  })
}

module.exports = { start }
