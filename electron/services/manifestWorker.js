'use strict'

// Reduces the Ludusavi manifest (a YAML file of about 18 MB and 53,000 games) a game at a time.
// Read and parsed in one go it took KoZo from 310 to 654 MB for some 15 seconds, 46 s after the
// very first start and again every week: a player's friend installed KoZo and saw 500 MB.
// Runs in a worker, started by reduceInWorker() below.

const fs = require('fs')
const readline = require('readline')
const { parentPort, workerData, isMainThread } = require('worker_threads')

// The parsed YAML → only what Windows save backups need. Pure.
function compactManifest(parsed) {
  const games = []
  for (const [name, g] of Object.entries(parsed || {})) {
    if (!g || typeof g !== 'object' || !g.files) continue
    const files = []
    for (const [pattern, info] of Object.entries(g.files)) {
      const tags = info?.tags || []
      if (!tags.includes('save')) continue
      const when = info?.when
      // Windows (or no OS given); skip Linux/Mac-only paths.
      if (Array.isArray(when) && when.length && !when.some(w => !w.os || w.os === 'windows')) continue
      if (/<xdg|<home>\/\.|<home>\/Library/.test(pattern)) continue
      files.push(pattern)
    }
    if (!files.length) continue
    const steam = [g.steam?.id, ...(g.id?.steamExtra || [])].filter(Boolean).map(Number)
    games.push({ n: name, s: steam, i: Object.keys(g.installDir || {}), f: files })
  }
  return games
}

// Each game is a block: its name at the start of a line, everything else indented. Only a game
// with files is parsed, since the rest have no saves listed.
async function reduceFile(file) {
  const yaml = require('js-yaml')
  const games = []
  let block = [], hasFiles = false, skipped = 0
  const flush = () => {
    if (block.length && hasFiles) {
      try { games.push(...compactManifest(yaml.load(block.join('\n')))) } catch { skipped++ }
    }
    block = []; hasFiles = false
  }
  const lines = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of lines) {
    if (line === '---' || line === '...') continue
    if (/^[^\s#]/.test(line)) flush()
    if (/^\s+files:/.test(line)) hasFiles = true
    block.push(line)
  }
  flush()
  return { games, skipped }
}

if (!isMainThread && parentPort && workerData?.manifest) {
  reduceFile(workerData.manifest).then(
    (r) => parentPort.postMessage({ ok: true, ...r }),
    (e) => parentPort.postMessage({ ok: false, error: e.message }),
  )
}

// Resolves to { games, skipped }. In this process when a worker can't start.
function reduceInWorker(file) {
  return new Promise((resolve, reject) => {
    const { Worker } = require('worker_threads')
    const w = new Worker(__filename, { workerData: { manifest: file } })
    w.once('message', (m) => { if (m.ok) resolve(m); else reject(new Error(m.error)) })
    w.once('error', reject)
    w.once('exit', (code) => reject(new Error(`worker stopped (${code})`)))   // after a message this changes nothing
  }).catch((e) => {
    require('../logger').warn('saveManifest: worker failed, reading here', { message: e.message })
    return reduceFile(file)
  })
}

module.exports = { compactManifest, reduceFile, reduceInWorker }
