'use strict'

// Work that a restart would cut in half: the save download from Google Drive, moving the
// backups to another folder, restoring a save, a KoZo file being written or read. An update
// waits for it (services/appUpdater.js), and its bar says what it waits for. The maker: "if
// the update installs while the backup is downloading it will stop it".
//
// `start(label)` returns the function that ends it. `whenFree(fn)` runs fn once nothing is
// left (at once when nothing runs).

const jobs = new Map()
const waiters = []
let seq = 0

function start(label) {
  const id = ++seq
  jobs.set(id, String(label || 'working'))
  return function end() {
    if (!jobs.delete(id) || jobs.size) return
    for (const fn of waiters.splice(0)) { try { fn() } catch {} }
  }
}

function current() {
  return jobs.size ? [...jobs.values()][0] : null
}

function whenFree(fn) {
  if (!jobs.size) { fn(); return }
  waiters.push(fn)
}

async function around(label, fn) {
  const end = start(label)
  try { return await fn() } finally { end() }
}

module.exports = { start, current, whenFree, around }
