'use strict'

// KoZo draws with the graphics card, and stops by itself on a PC whose graphics driver can't take
// it (seen with some AMD cards and KoZo's overlay over a full-screen game). It was a switch in
// Settings that nobody could be expected to find. Not off for every AMD card: drawn without the
// card, the Library scrolls at 37 frames a second instead of 180 (the maker's RX 7700 XT).
//
// The first time the graphics process ends on its own, that is written to gpu.json with the
// driver's version, and from the next start KoZo leaves the card alone. A new driver gets one new
// try. A switch turned off before 2.0.1 stays off the same way.
//
// It has to be known before the app is ready, so it lives in a small file, not in the database.

const fs = require('fs')
const path = require('path')
const { execFile, execFileSync } = require('child_process')
const logger = require('../logger')

const CLASS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}'
// What a graphics process that broke says; KoZo's own trim (services/gpuTrim.js) is told apart by `ours`.
const BROKE = new Set(['crashed', 'abnormal-exit', 'launch-failed', 'integrity-failure'])
let ours = 0
let startedOn = ''   // the driver KoZo started with

const fileOf = () => path.join(require('electron').app.getPath('userData'), 'gpu.json')
const save = (data) => { try { fs.writeFileSync(fileOf(), JSON.stringify(data)) } catch {} }

// The versions of the installed graphics drivers, as one text; '' when Windows won't say.
const QUERY = ['query', CLASS_KEY, '/s', '/v', 'DriverVersion']
function driverNow() {
  try {
    return versionsIn(execFileSync('reg', QUERY, { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }))
  } catch (e) { return versionsIn(e.stdout) }   // reg says 1 when a part of the key is closed to it
}
// Pure: the versions in reg's answer.
function versionsIn(text) {
  return [...String(text || '').matchAll(/DriverVersion\s+REG_SZ\s+(\S+)/g)].map(m => m[1]).sort().join(' ')
}

// Pure: { off, write } from what is saved. `driver` is asked only when the file says off.
function decide(saved, driver) {
  if (saved?.acceleration !== false) return { off: false }
  const now = driver()
  if (!saved.driver) return { off: true, write: now ? { ...saved, driver: now } : null }
  if (now && now !== saved.driver) return { off: false, write: { acceleration: true } }
  return { off: true }
}

// Before the app is ready (main.js).
function isOff() {
  let saved = null
  try { saved = JSON.parse(fs.readFileSync(fileOf(), 'utf8')) } catch { return false }
  const r = decide(saved, driverNow)
  if (r.write) save(r.write)
  return r.off
}

// KoZo is about to end the graphics process itself.
function endingIt() { ours = Date.now() }

// Pure: did the graphics process end because something is wrong with it?
function isBroken(d, { oursAt = 0, now = Date.now(), quitting = false } = {}) {
  return d?.type === 'GPU' && !quitting && BROKE.has(d.reason) && now - oursAt > 5000
}

function watch() {
  const { app } = require('electron')
  setTimeout(() => execFile('reg', QUERY, { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (_e, out) => { startedOn = versionsIn(out) }), 20000).unref?.()
  app.on('child-process-gone', (_e, d) => {
    const broken = isBroken(d, { oursAt: ours, quitting: app.isQuitting })
    if (d?.type === 'GPU') ours = 0
    if (!broken || !String(app.getGPUFeatureStatus()?.gpu_compositing || '').startsWith('enabled')) return
    // The driver it started with, not the one there now: installing a new driver ends the graphics
    // process too, and then the next start finds another version and turns the card on again.
    save({ acceleration: false, driver: startedOn || driverNow(), at: new Date().toISOString(), reason: d.reason, code: d.exitCode })
    logger.warn('graphics: the graphics process ended on its own, KoZo leaves the graphics card alone from the next start', { reason: d.reason, code: d.exitCode })
  })
}

module.exports = { isOff, endingIt, watch, decide, isBroken, versionsIn }
