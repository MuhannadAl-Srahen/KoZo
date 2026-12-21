'use strict'

// Runs one folder scan off the main thread. pcScanner is all synchronous disk
// walking (a whole drive can take a while), and on the main process that froze
// every window until it finished. Spawned by scanInWorker() below.

const { parentPort, workerData, isMainThread } = require('worker_threads')

if (!isMainThread && parentPort) {
  try {
    const { scanFolder } = require('./pcScanner')
    parentPort.postMessage({ ok: true, results: scanFolder(workerData.folder) })
  } catch (e) {
    parentPort.postMessage({ ok: false, error: e.message })
  }
}

// Main-thread helper: scan `folder` in a worker; if a worker can't start (it
// should always be able to), scan in-process instead so a scan never fails.
// A folder still being walked after 5 minutes (a whole drive, a network share that stopped
// answering) is given up, so Scan PC always ends: it looked like it scanned forever.
const FOLDER_LIMIT_MS = 5 * 60 * 1000
function scanInWorker(folder) {
  return new Promise((resolve) => {
    const fallback = () => {
      try { resolve(require('./pcScanner').scanFolder(folder)) } catch { resolve([]) }
    }
    let worker
    try {
      const { Worker } = require('worker_threads')
      worker = new Worker(__filename, { workerData: { folder } })
    } catch { fallback(); return }
    let done = false
    const limit = setTimeout(() => {
      if (done) return
      done = true
      require('../logger').warn('scanner: a folder took too long and was skipped', { folder })
      worker.terminate().catch(() => {})
      resolve([])
    }, FOLDER_LIMIT_MS)
    limit.unref?.()
    worker.once('message', (m) => {
      if (done) return
      clearTimeout(limit)
      done = true
      if (m?.ok) resolve(m.results || [])
      else fallback()
      worker.terminate().catch(() => {})
    })
    worker.once('error', () => { if (!done) { done = true; clearTimeout(limit); fallback() } })
    worker.once('exit', () => { if (!done) { done = true; clearTimeout(limit); fallback() } })
  })
}

module.exports = { scanInWorker }
