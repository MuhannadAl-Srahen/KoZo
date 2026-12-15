'use strict'

// Does fs.watch see a file written in a folder, the way steamStatsWatcher watches Steam's stats
// folder? 1.17.3's release build (Electron 41.10.7) saw no change there on GitHub's machine,
// while 1.17.2 (41.7.1) did and this PC does. Prints what each way of watching saw; fails nothing.
//   electron scripts/fswatch-check.js      (the main process, as KoZo runs it)
//   node scripts/fswatch-check.js           (plain Node, for comparison)

const fs = require('fs')
const os = require('os')
const path = require('path')

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function trial(label, { persistent = false, rewatch = false, recursive = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kozo-fswatch-'))
  const file = path.join(dir, 'UserGameStats_1_2.bin')
  fs.writeFileSync(file, 'one')
  const seen = []
  const watchIt = () => fs.watch(dir, { persistent, recursive }, (event, name) => seen.push(`${event}:${name}`))
  let w = watchIt()
  if (rewatch) { w.close(); w = watchIt() }
  await sleep(400)
  fs.writeFileSync(file, 'two, longer')
  await sleep(3000)
  w.close()
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  console.log(`  ${label}: ${seen.length ? `saw ${seen.join(', ')}` : 'SAW NOTHING'}`)
}

async function main() {
  console.log(`fs.watch check: ${process.versions.electron ? `Electron ${process.versions.electron}, ` : ''}Node ${process.version}, temp ${os.tmpdir()}`)
  await trial('watch, persistent false (KoZo)')
  await trial('watch, closed and watched again (startBackground)', { rewatch: true })
  await trial('watch, persistent true', { persistent: true })
  await trial('watch, recursive', { recursive: true })
}

let electronApp = null
try { if (process.versions.electron && !process.env.ELECTRON_RUN_AS_NODE) electronApp = require('electron').app } catch {}
if (electronApp) electronApp.whenReady().then(main).finally(() => electronApp.exit(0))
else main()
