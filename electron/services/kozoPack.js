'use strict'
// One file with everything (Backups → "Save everything to one file"): the
// library data plus every game's save history, for a new PC or a friend's.
// Format (no dependencies): "KOZOPACK1\n", a 4-byte big-endian index length,
// the JSON index { v, created, files: [{ p, n }] }, then each file's bytes in
// index order. Files are streamed in and out, so a large vault never sits in
// memory. The vault's blobs are already gzipped, so nothing is compressed here.

const fs = require('fs')
const path = require('path')

const MAGIC = Buffer.from('KOZOPACK1\n')

// Every file under `dir`, as forward-slash paths relative to it.
function listFiles(dir, prefix = '') {
  const out = []
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...listFiles(full, rel))
    else if (e.isFile()) out.push(rel)
  }
  return out
}

function writeChunk(stream, buf) {
  return new Promise((resolve, reject) => {
    stream.write(buf, (err) => (err ? reject(err) : resolve()))
  })
}

// entries: [{ p: 'Saves/x/y', from: absolute path } | { p, data: Buffer }]
async function writePack(outPath, entries, onProgress) {
  const files = entries.map(e => ({ p: e.p, n: e.data ? e.data.length : fs.statSync(e.from).size }))
  const index = Buffer.from(JSON.stringify({ v: 1, created: new Date().toISOString(), files }))
  const len = Buffer.alloc(4); len.writeUInt32BE(index.length)
  const tmp = outPath + '.part'
  const out = fs.createWriteStream(tmp)
  try {
    await writeChunk(out, MAGIC)
    await writeChunk(out, len)
    await writeChunk(out, index)
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]
      if (e.data) await writeChunk(out, e.data)
      else {
        await new Promise((resolve, reject) => {
          const rs = fs.createReadStream(e.from)
          rs.on('error', reject)
          rs.on('end', resolve)
          rs.pipe(out, { end: false })
        })
      }
      onProgress?.(i + 1, entries.length)
    }
    await new Promise((resolve, reject) => out.end(err => (err ? reject(err) : resolve())))
  } catch (e) {
    out.destroy()
    try { fs.rmSync(tmp, { force: true }) } catch {}
    throw e
  }
  fs.renameSync(tmp, outPath)
  return { files: files.length, bytes: fs.statSync(outPath).size }
}

const CUT_SHORT = 'The KoZo file is cut short'
const MAX_INDEX = 64 * 1024 * 1024
const MAX_DATA = 512 * 1024 * 1024

// Fills `buf` from `at`, or says the file is cut short.
async function readFull(fh, buf, at) {
  let done = 0
  while (done < buf.length) {
    const { bytesRead } = await fh.read(buf, done, buf.length - done, at + done)
    if (bytesRead <= 0) throw new Error(CUT_SHORT)
    done += bytesRead
  }
  return buf
}

// The list of files, checked against the file's real size before anything is written: a
// download that stopped early used to be unpacked up to the point where it broke off.
async function readIndex(fh) {
  const size = (await fh.stat()).size
  const headLen = MAGIC.length + 4
  if (size < headLen) throw new Error('This is not a KoZo backup file')
  const head = await readFull(fh, Buffer.alloc(headLen), 0)
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('This is not a KoZo backup file')
  const len = head.readUInt32BE(MAGIC.length)
  if (len > size - headLen) throw new Error(CUT_SHORT)
  if (len > MAX_INDEX) throw new Error('This KoZo file is damaged')
  let index = null
  try { index = JSON.parse((await readFull(fh, Buffer.alloc(len), headLen)).toString('utf8')) } catch (e) {
    if (e.message === CUT_SHORT) throw e
  }
  const start = headLen + len
  if (!Array.isArray(index?.files) || !index.files.every(f => typeof f?.p === 'string' && Number.isSafeInteger(f.n) && f.n >= 0)) {
    throw new Error('This KoZo file is damaged')
  }
  if (start + index.files.reduce((sum, f) => sum + f.n, 0) > size) throw new Error(CUT_SHORT)
  return { index, start }
}

// Pure: where a file of the pack goes inside `root`, or null when its name could lead anywhere
// else. A name is only ever plain parts between forward slashes: no "..", no backslash, no
// drive letter or stream (":"). A .kozo can come from someone else, and "x\\..\\..\\y" passed
// the old check, which only looked for ".." between forward slashes.
function destInside(root, rel) {
  if (!root || !require('./saveVault').safeRelPath(rel)) return null
  const base = path.resolve(root), dest = path.resolve(base, ...rel.split('/'))
  return dest.startsWith(base.endsWith(path.sep) ? base : base + path.sep) ? dest : null
}

// Unpacks into `destFor(p)` (return null to skip a file). `keep(p, dest, size)` says when the
// file already there stays. Each file is written beside its place and renamed once it is whole,
// so nothing half-written ever carries the real name. fs.promises: a pack can hold gigabytes.
async function readPack(packPath, { destFor, keep = async () => false, onProgress } = {}) {
  const fsp = fs.promises
  const fh = await fsp.open(packPath, 'r')
  try {
    const { index, start } = await readIndex(fh)
    let pos = start
    const out = { files: 0, skipped: 0, data: null }
    const chunk = Buffer.alloc(1 << 20)
    for (let i = 0; i < index.files.length; i++) {
      const f = index.files[i], at = pos
      pos += f.n
      if (f.p === 'data.json') {
        if (f.n > MAX_DATA) throw new Error('This KoZo file is damaged')
        out.data = await readFull(fh, Buffer.alloc(f.n), at)
        continue
      }
      const dest = destFor(f.p)
      if (!dest || await keep(f.p, dest, f.n)) { out.skipped++; continue }
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      const tmp = `${dest}.kozo-part`
      const wfh = await fsp.open(tmp, 'w')
      try {
        for (let off = 0; off < f.n;) {
          const part = chunk.subarray(0, Math.min(chunk.length, f.n - off))
          await readFull(fh, part, at + off)
          await wfh.writeFile(part)
          off += part.length
        }
        await wfh.close()
        await fsp.rename(tmp, dest)
      } catch (e) {
        await wfh.close().catch(() => {})
        await fsp.rm(tmp, { force: true }).catch(() => {})
        throw e
      }
      out.files++
      onProgress?.(i + 1, index.files.length)
    }
    return out
  } finally { await fh.close() }
}

// The app's own pack: data.json (autoBackup's payload, no secrets or
// per-machine settings) and Saves/** from the save vault folder.
async function exportAll(outPath, onProgress) {
  const payload = require('./autoBackup').buildPayload()
  payload.auto = false
  const entries = [{ p: 'data.json', data: Buffer.from(JSON.stringify(payload)) }]
  const saves = require('./saveBackup').rootPath()
  if (saves && fs.existsSync(saves)) {
    for (const rel of listFiles(saves)) entries.push({ p: `Saves/${rel}`, from: path.join(saves, rel) })
  }
  const r = await require('../lib/busyWork').around('saving everything to a file', () => writePack(outPath, entries, onProgress))
  return { ...r, games: (payload.games || []).length }
}

// Pure-ish: does the file already here stay? A folder's meta.json says which game here owns it,
// so another PC's never replaces it. A blob is named by its content: the same name at the same
// size is the same file, while a shorter one was cut off by an earlier import and is replaced.
async function keepExisting(p, dest, size) {
  const isBlob = /\/blobs\//.test(p)
  if (!isBlob && !/\/meta\.json$/.test(p)) return false
  try {
    const st = await fs.promises.stat(dest)
    return !isBlob || st.size === size
  } catch { return false }
}

// Saves go into this PC's vault folder (blobs already there are kept); the
// data is written to a temp file for ipc's importBackupFile.
async function importAll(packPath, onProgress) {
  const saves = require('./saveBackup').rootPath()
  const r = await require('../lib/busyWork').around('opening a KoZo file', () => readPack(packPath, {
    destFor: (p) => (p.startsWith('Saves/') ? destInside(saves, p.slice(6)) : null),
    keep: keepExisting,
    onProgress,
  }))
  let dataPath = null
  if (r.data) {
    dataPath = path.join(require('os').tmpdir(), `kozo-pack-${Date.now()}.json`)
    await fs.promises.writeFile(dataPath, r.data)
  }
  return { files: r.files, skipped: r.skipped, dataPath }
}

module.exports = { writePack, readPack, destInside, keepExisting, listFiles, exportAll, importAll }
