'use strict'

// The heavy part of a save backup, off the main process: read each changed file, hash it,
// gzip it, write it, read it back and check it. On the main process this froze KoZo for as
// long as it took (issue #55; the maker's logs: Path of Exile 2's 40 MB of saves held KoZo
// still 4.75 s after a session, and the before-play backup about 4 s as a game started).
// The main process (saveVault.snapshotAsync) decides which files need storing and writes
// the restore point itself; this only stores blobs. Spawned by storeInWorker() below.

const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const crypto = require('crypto')
const { parentPort, workerData, isMainThread } = require('worker_threads')

const blobPath = (vault, hash) => path.join(vault, 'blobs', `${hash}.gz`)

// One file into the vault (if its content is new), returns its hash. The blob is written to
// .tmp, read back and checked before it takes its real name. `fast` (right before a game
// starts): lighter compression. `mirrorBlobs`: the second copy's blobs folder, or null.
function storeOne(vault, abs, fast, mirrorBlobs) {
  const data = fs.readFileSync(abs)
  const hash = crypto.createHash('sha1').update(data).digest('hex')
  const dest = blobPath(vault, hash)
  if (fs.existsSync(dest)) {
    // Touched, so a clean-up running meanwhile (saveVault.gc) sees it as new and leaves it.
    try { const now = new Date(); fs.utimesSync(dest, now, now) } catch {}
    return { hash, mirrored: false }
  }
  const tmp = dest + '.tmp'
  fs.writeFileSync(tmp, zlib.gzipSync(data, { level: fast ? 5 : 9 }))
  const check = crypto.createHash('sha1').update(zlib.gunzipSync(fs.readFileSync(tmp))).digest('hex')
  if (check !== hash) { try { fs.rmSync(tmp, { force: true }) } catch {} ; throw new Error(`Backup copy of ${path.basename(abs)} did not verify`) }
  fs.renameSync(tmp, dest)
  let mirrored = false
  if (mirrorBlobs) {
    // Via a temp name: a half-copied file would otherwise look finished forever.
    try {
      const m = path.join(mirrorBlobs, `${hash}.gz`)
      fs.mkdirSync(mirrorBlobs, { recursive: true })
      fs.copyFileSync(dest, `${m}.tmp`)
      fs.renameSync(`${m}.tmp`, m)
      mirrored = true
    } catch {}
  }
  return { hash, mirrored }
}

// files: [{ i, abs }]. Gives up (cleanly: every blob written is whole) once `deadline` (ms
// since 1970) has passed, checked before each file.
function run({ vault, files, fast, deadline, mirrorBlobs }) {
  const hashes = {}, errors = {}
  let mirrored = 0
  for (const f of files) {
    if (deadline && Date.now() > deadline) return { tooSlow: true, hashes, errors, mirrored }
    try {
      const r = storeOne(vault, f.abs, fast, mirrorBlobs)
      hashes[f.i] = r.hash
      if (r.mirrored) mirrored++
    } catch (e) { errors[f.i] = e.message }
  }
  return { tooSlow: false, hashes, errors, mirrored }
}

if (!isMainThread && parentPort && workerData?.vaultJob) {
  let out
  try { out = { ok: true, ...run(workerData.vaultJob) } } catch (e) { out = { ok: false, error: e.message } }
  parentPort.postMessage(out)
}

// Main-process helper. If a worker can't start (it always should), the same work runs here,
// as it did before, so a backup never fails for it.
function storeInWorker(job) {
  return new Promise((resolve) => {
    const here = () => { try { resolve(run(job)) } catch (e) { resolve({ tooSlow: false, hashes: {}, errors: Object.fromEntries(job.files.map(f => [f.i, e.message])), mirrored: 0 }) } }
    let worker
    try {
      const { Worker } = require('worker_threads')
      worker = new Worker(__filename, { workerData: { vaultJob: job } })
    } catch { here(); return }
    let done = false
    worker.once('message', (m) => {
      done = true
      if (m?.ok) resolve(m)
      else here()
      worker.terminate().catch(() => {})
    })
    worker.once('error', () => { if (!done) { done = true; here() } })
    worker.once('exit', () => { if (!done) { done = true; here() } })
  })
}

module.exports = { storeInWorker, run, storeOne }
