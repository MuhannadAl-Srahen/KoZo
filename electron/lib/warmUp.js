'use strict'

// The first `require('axios')` loads 68 files from 27 packages in one go: about 70 ms on a quiet
// PC and about 600 ms while Windows is still starting things (KoZo starts with Windows), which is
// when the first job that goes online paid it (`idle job: upcomingWarm` up to 4.7 s and
// `genreBackfill` 0.9 s in the maker's logs). Loaded here a package at a time, the ones it needs
// first, with a pause between them, so the window never waits more than a few milliseconds and the
// first request finds everything loaded. A package that isn't there is skipped; nothing else
// changes (a later require gets the same loaded copy).
const Module = require('module')

// What axios loads, the packages it needs first (measured with a require hook, axios 1.13).
// math-intrinsics and dunder-proto come in with get-intrinsic: they have no main file to load.
// The last step, axios's own file, is the biggest: about 25 ms on a quiet PC, against 75 ms for
// all of it in one go.
const AXIOS_DEPS = [
  'delayed-stream', 'combined-stream', 'mime-db', 'mime-types', 'asynckit',
  'es-object-atoms', 'es-errors', 'gopd', 'es-define-property', 'has-symbols',
  'get-proto', 'function-bind', 'call-bind-apply-helpers', 'hasown', 'get-intrinsic',
  'has-tostringtag', 'es-set-tostringtag', 'form-data',
  'ms', 'supports-color', 'debug', 'agent-base', 'https-proxy-agent', 'follow-redirects',
]
const STEP_MS = 40

let started = false
function start({ stepMs = STEP_MS } = {}) {
  if (started) return Promise.resolve()
  started = true
  let req
  try { req = Module.createRequire(require.resolve('axios')) } catch { return Promise.resolve() }
  const steps = [...AXIOS_DEPS.map(name => () => req(name)), () => require('http2'), () => require('axios')]
  const names = [...AXIOS_DEPS, 'http2', 'axios']
  const slowJob = require('./slowJob')
  return new Promise(resolve => {
    let i = 0
    const next = () => {
      if (i >= steps.length) return resolve()
      const step = steps[i++]
      try { slowJob.time(`warm up: ${names[i - 1]}`, step) } catch {}
      setTimeout(next, stepMs)
    }
    next()
  })
}

module.exports = { start, AXIOS_DEPS }
