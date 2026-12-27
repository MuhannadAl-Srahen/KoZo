'use strict'

// KoZo cleaning up after itself on this PC (the maker: "I see KoZo on the PC everywhere").
// Found there on 2026-12-27: 426 MB of web pictures and 285 MB of compiled page code in KoZo's
// own folder with nothing to stop them growing, the 126 MB installer of a version that was
// already installed, and a second "KoZo" in the Start menu. Once per start, while nothing is
// playing. Only things KoZo or Windows makes again by itself; never the library, covers,
// backups or logs.

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const MB = 1024 * 1024
const HTTP_CACHE_MB = 100   // main.js gives Chromium this as its limit
const CODE_CACHE_MB = 60    // one version's pages compile to a few MB

async function dirBytes(dir) {
  let bytes = 0
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) bytes += await dirBytes(p)
    else if (e.isFile()) bytes += await fs.promises.stat(p).then(s => s.size, () => 0)
  }
  return bytes
}

// Chromium only makes room when it writes, so a cache already far over the limit is emptied once.
async function trimCaches() {
  const { app, session } = require('electron')
  const base = app.getPath('userData')
  const ses = session.defaultSession
  const jobs = [
    { name: 'web pictures', dir: 'Cache', max: HTTP_CACHE_MB * 1.5, clear: () => ses.clearCache() },
    // Every version (and every edit in a dev run) leaves its own copies, and none is ever dropped.
    { name: 'page code', dir: 'Code Cache', max: CODE_CACHE_MB, clear: () => ses.clearCodeCaches({}) },
  ]
  const freed = {}
  for (const j of jobs) {
    const mb = Math.round(await dirBytes(path.join(base, j.dir)) / MB)
    if (mb <= j.max) continue
    await j.clear()
    freed[j.name] = mb
  }
  return freed
}

// Pure: is version a newer than b? ("1.20.0" against "1.19.0")
function isNewer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0)
  return false
}

// Pure: the downloaded-update folder is done with when every installer in it is for the version
// that runs now or an older one. An installer whose version can't be read keeps it.
function pendingIsDone(names, current) {
  const setups = (names || []).filter(n => /\.exe$/i.test(n))
  return setups.length > 0 && setups.every(n => {
    const v = (/(\d+\.\d+\.\d+)/.exec(n) || [])[1]
    return !!v && !isNewer(v, current)
  })
}

// electron-updater keeps the installer it ran. `installer.exe` beside this folder stays: the
// next update is downloaded as a difference from it.
async function dropOldInstaller() {
  const { app } = require('electron')
  if (!app.isPackaged || !process.env.LOCALAPPDATA) return false
  const dir = path.join(process.env.LOCALAPPDATA, 'kozo-updater', 'pending')
  const names = await fs.promises.readdir(dir).catch(() => [])
  if (!pendingIsDone(names, app.getVersion())) return false
  await fs.promises.rm(dir, { recursive: true, force: true })
  return true
}

const same = (a, b) => !!a && !!b && path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase()

// Pure: may this user's own Start menu entry go? Windows shows it beside the installer's, both
// called KoZo. It stays when the installer's isn't there, when either opens something else, and
// when Windows' notifications are used, which need it.
function isExtraShortcut({ mine, installers, exe, osNotifications }) {
  return !osNotifications && same(mine, exe) && same(installers, exe)
}

async function dropExtraShortcuts() {
  const { app, shell } = require('electron')
  if (process.platform !== 'win32' || !process.env.APPDATA) return []
  const programs = (base) => path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs')
  const target = (p) => { try { return fs.existsSync(p) ? shell.readShortcutLink(p).target : null } catch { return null } }
  const exe = process.execPath
  const mine = programs(process.env.APPDATA)
  const extra = []
  if (app.isPackaged) {
    const link = path.join(mine, 'KoZo.lnk')
    const osNotifications = require('../db/queries/settings').getSetting('os_notifications') === '1'
    if (process.env.ProgramData && isExtraShortcut({ mine: target(link), installers: target(path.join(programs(process.env.ProgramData), 'KoZo.lnk')), exe, osNotifications })) extra.push(link)
  } else {
    // A run from the source once left an "Electron" entry that opens its own electron.exe.
    const link = path.join(mine, 'Electron.lnk')
    if (same(target(link), exe)) extra.push(link)
  }
  for (const p of extra) await shell.trashItem(p)   // the Recycle Bin, never gone for good
  return extra.map(p => path.basename(p))
}

async function run() {
  const done = {}
  for (const [name, fn] of [['caches', trimCaches], ['installer', dropOldInstaller], ['shortcuts', dropExtraShortcuts]]) {
    try { done[name] = await fn() } catch (e) { logger.debug(`housekeeping: ${name} skipped`, { message: e.message }) }
  }
  if (Object.keys(done.caches || {}).length || done.installer || done.shortcuts?.length) logger.info('housekeeping: cleaned up', done)
  return done
}

module.exports = { run, trimCaches, dropOldInstaller, isNewer, pendingIsDone, isExtraShortcut, HTTP_CACHE_MB, CODE_CACHE_MB }
