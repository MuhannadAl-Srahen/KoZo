'use strict'

// KoZo's memory, written to the log every 30 minutes and 3 minutes after a game starts: each
// kind of process's working set (a little above Task Manager's Memory column, which leaves out
// what is shared; Electron gives no private working set, and asking Windows means a process).
// The installed app showed 125 MB in its background process during a game (2026-12-15) where a test copy shows 45 to 60,
// and nothing said why: the log now does, for the maker's and players' reports.

const logger = require('../logger')

let timer = null

function snapshot() {
  const { app } = require('electron')
  const parts = {}
  for (const m of app.getAppMetrics()) {
    const kind = m.type === 'Browser' ? 'main' : m.type === 'GPU' ? 'graphics' : m.type === 'Tab' ? 'pages' : m.serviceName ? 'helpers' : m.type.toLowerCase()
    parts[kind] = (parts[kind] || 0) + Math.round((m.memory?.workingSetSize ?? 0) / 1024)   // KB
  }
  const mu = process.memoryUsage()
  const total = Object.values(parts).reduce((a, b) => a + b, 0)
  let session = false
  try { session = require('../services/processWatcher').isSessionActive() } catch {}
  return {
    totalMb: total, ...Object.fromEntries(Object.entries(parts).map(([k, v]) => [`${k}Mb`, v])),
    heapMb: Math.round(mu.heapUsed / 1048576), outsideHeapMb: Math.round((mu.external + mu.arrayBuffers) / 1048576),
    window: (() => { try { const w = require('../main').getMainWindow(); return !w || w.isDestroyed() ? 'unloaded' : w.isVisible() ? (w.isMinimized() ? 'minimized' : 'shown') : 'hidden' } catch { return '?' } })(),
    playing: session,
    uptimeMin: Math.round(process.uptime() / 60),
  }
}

function write(reason) {
  try { logger.info(`memory (${reason})`, snapshot()) } catch {}
}

function start() {
  if (timer) return
  timer = setInterval(() => write('every 30 min'), 30 * 60000)
  timer.unref?.()
}

// 3 minutes into a game: what KoZo holds while it plays.
function afterGameStart() {
  setTimeout(() => write('3 min into a game'), 3 * 60000).unref?.()
}

module.exports = { start, snapshot, write, afterGameStart }
