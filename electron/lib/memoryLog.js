'use strict'

// KoZo's memory in the log: every 10 minutes, 3 minutes into a game, and shortly after the window
// opens and closes. The numbers are Task Manager's (each process's private working set), asked of
// Windows by the helper that already runs (desktopProbe.js), so it costs no new process. Until
// 2.0.1 it was Electron's working set, which counts what KoZo's processes share once for each of
// them: the log said 577 MB while Task Manager showed 146 (2026-12-27).
//
// totalMb is everything KoZo runs: background, window, overlay, graphics, services (Electron's
// small helpers) and helper (the PowerShell of desktopProbe.js, which Task Manager can list on its
// own). With the helper off or silent the old number is written instead, and says so.

const logger = require('../logger')

const EVERY_MS = 10 * 60000
let timer = null
let windowTimer = null

const pidOf = (get) => { try { const w = get(); return w && !w.isDestroyed() ? w.webContents.getOSProcessId() : 0 } catch { return 0 } }

// Pure: what a process is called in the log.
function kindOf(m, { windowPid, overlayPid }) {
  if (m.type === 'Browser') return 'background'
  if (m.type === 'GPU') return 'graphics'
  if (m.type === 'Tab') return m.pid === windowPid ? 'window' : m.pid === overlayPid ? 'overlay' : 'otherPages'
  return 'services'
}

// Pure: the log's numbers. `kb` (pid -> KB) is Windows' own answer, or null.
function summary(metrics, kb, { windowPid = 0, overlayPid = 0, helperPid = 0 } = {}) {
  const mb = {}
  let cpu = 0
  for (const m of metrics) {
    const n = kb ? kb.get(m.pid) || 0 : m.memory?.workingSetSize ?? 0
    const kind = kindOf(m, { windowPid, overlayPid })
    mb[kind] = (mb[kind] || 0) + n / 1024
    cpu += m.cpu?.percentCPUUsage || 0
  }
  if (kb && helperPid && kb.has(helperPid)) mb.helper = kb.get(helperPid) / 1024
  const total = Object.values(mb).reduce((a, b) => a + b, 0)
  return {
    totalMb: Math.round(total),
    ...Object.fromEntries(Object.entries(mb).map(([k, v]) => [`${k}Mb`, Math.round(v)])),
    cpuPercent: Math.round(cpu * 10) / 10,
    ...(kb ? {} : { note: 'shared memory counted more than once, higher than Task Manager' }),
  }
}

async function snapshot() {
  const { app } = require('electron')
  const probe = require('../services/desktopProbe')
  const metrics = app.getAppMetrics()
  const helperPid = probe.pid()
  const kb = await probe.memory([...metrics.map(m => m.pid), ...(helperPid ? [helperPid] : [])])
  const main = () => require('../main').getMainWindow()
  const mu = process.memoryUsage()
  let session = false
  try { session = require('../services/processWatcher').isSessionActive() } catch {}
  return {
    ...summary(metrics, kb, { windowPid: pidOf(main), overlayPid: pidOf(() => require('../overlayWindow').getWindow()), helperPid }),
    heapMb: Math.round(mu.heapUsed / 1048576), outsideHeapMb: Math.round((mu.external + mu.arrayBuffers) / 1048576),
    windowIs: (() => { try { const w = main(); return !w || w.isDestroyed() ? 'unloaded' : w.isVisible() ? (w.isMinimized() ? 'minimized' : 'shown') : 'hidden' } catch { return '?' } })(),
    playing: session,
    uptimeMin: Math.round(process.uptime() / 60),
  }
}

async function write(reason) {
  try { logger.info(`memory (${reason})`, await snapshot()) } catch {}
}

function start() {
  if (timer) return
  timer = setInterval(() => write('every 10 min'), EVERY_MS)
  timer.unref?.()
}

function later(ms, reason) {
  clearTimeout(windowTimer)
  windowTimer = setTimeout(() => write(reason), ms)
  windowTimer.unref?.()
}
const windowOpened = () => later(15000, 'window open for 15 s')
const windowClosed = () => later(20000, 'window closed 20 s ago')

// 3 minutes into a game: what KoZo holds while it plays.
function afterGameStart() {
  setTimeout(() => write('3 min into a game'), 3 * 60000).unref?.()
}

module.exports = { start, snapshot, summary, write, windowOpened, windowClosed, afterGameStart }
