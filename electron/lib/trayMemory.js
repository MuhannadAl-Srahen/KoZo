'use strict'

// Less memory in the tray. Once the main window is unloaded (60 s after it is hidden, main.js),
// the caches that only its pages use are let go: Steam's calendar (a 6 MB file, parsed), the
// Upcoming and Discounts answers, the Ludusavi save list (12,800 games) and Steam's pages for
// Games like and the news. Each comes back from its file, or from Steam, the next time
// something asks. Measured on 2026-12-15 on a copy of the maker's library: KoZo used 89 to 92
// MB in the tray, 61 to 64 MB of it in this process.
//
// Nothing that tracking needs is here: sessions, achievements, the overlay and the backups
// read the database and the game and Steam files, never these caches. A module never loaded
// is skipped (loading it would only cost memory), and one that is in the middle of writing
// its file keeps its cache (dropMemory says false).

const path = require('path')
const logger = require('../logger')

const MODULES = ['steamCalendar', 'steamApi', 'deals', 'steamForYou', 'steamNews', 'saveManifest', 'priceHistory']

let gcFn = null
function collect() {
  try {
    if (!gcFn) {
      require('v8').setFlagsFromString('--expose-gc')
      gcFn = require('vm').runInNewContext('gc')
    }
    gcFn()
    return true
  } catch { return false }
}

function release() {
  const before = process.memoryUsage().heapUsed
  const dropped = []
  for (const name of MODULES) {
    const file = require.resolve(path.join(__dirname, '..', 'services', `${name}.js`))
    const mod = require.cache[file]
    if (!mod) continue
    try { if (mod.exports.dropMemory?.()) dropped.push(name) } catch {}
  }
  const collected = collect()
  const after = process.memoryUsage().heapUsed
  logger.info('tray: let go of what only the window uses', { dropped, heapMb: [Math.round(before / 1048576), Math.round(after / 1048576)], collected })
  return { dropped, before, after }
}

module.exports = { release, MODULES }
