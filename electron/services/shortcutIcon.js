'use strict'

// KoZo's own shortcuts take the accent color too (the maker chose "everywhere"): Windows
// draws a pinned taskbar button, the desktop shortcut and the Start menu entry from .lnk
// files, which point at the exe's purple icon. Only shortcuts whose target is KoZo's own
// exe are touched, and only by the installed app (dev and test runs never touch real
// shortcuts). Purple, the default, points them back at the exe's own icon.

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

// Pure: the folders that hold KoZo's shortcuts.
function shortcutDirs(env = process.env, desktop = null) {
  const dirs = []
  if (desktop) dirs.push(desktop)
  if (env.PUBLIC) dirs.push(path.join(env.PUBLIC, 'Desktop'))
  if (env.APPDATA) {
    dirs.push(path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
    dirs.push(path.join(env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'))
  }
  if (env.ProgramData) dirs.push(path.join(env.ProgramData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'))
  return dirs
}

const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

// Pure: does this shortcut open KoZo's own exe?
// Pure: a shortcut file whose name says KoZo ("KoZo.lnk", "KoZo - Game Tracker.lnk").
function mightBeOurs(file) {
  return /kozo/i.test(path.basename(String(file || '')))
}

function isOurs(link, exePath) {
  return !!link && !!exePath && norm(link.target) === norm(exePath)
}

// Pure: the icon a shortcut should have for this color ({icon, iconIndex}).
function wantIcon(isDefault, exePath, icoPath) {
  return isDefault || !icoPath ? { icon: exePath, iconIndex: 0 } : { icon: icoPath, iconIndex: 0 }
}

// Pure: does the shortcut already show it?
function hasIcon(link, want) {
  return norm(link.icon || link.target) === norm(want.icon) && (link.iconIndex || 0) === want.iconIndex
}

// The .lnk files in these folders and one level of sub-folders (Start menu groups).
async function findLinks(dirs) {
  const out = []
  for (const dir of dirs) {
    let entries
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const p = path.join(dir, e.name)
      if (e.isFile() && /\.lnk$/i.test(e.name)) out.push(p)
      else if (e.isDirectory()) {
        try {
          for (const f of await fs.promises.readdir(p)) if (/\.lnk$/i.test(f)) out.push(path.join(p, f))
        } catch {}
      }
    }
  }
  return out
}

// Repaints KoZo's shortcuts in `hex`. Returns the paths changed. `opts` is for the smoke
// test: other folders and another exe, and it runs outside the installed app.
async function update(hex, opts = {}) {
  const { app, shell } = require('electron')
  if (process.platform !== 'win32') return []
  if (!opts.dirs && !app.isPackaged) return []
  const exe = opts.exe || process.execPath
  const appIcon = require('../appIcon')
  const color = appIcon.iconColor(hex)
  const want = wantIcon(color.isDefault, exe, color.isDefault ? null : appIcon.icoFor(color.hex))
  let dirs = opts.dirs
  if (!dirs) {
    let desktop = null
    try { desktop = app.getPath('desktop') } catch {}
    dirs = shortcutDirs(process.env, desktop)
  }
  const changed = []
  // Only shortcuts named for KoZo are opened: each is read with a Windows call that holds the
  // main process, and the Start menu holds every program's (126 on the maker's PC: 1.04 s on the
  // first read after a start, every start and every accent change; issue #55). The installer
  // names them KoZo (package.json nsis.shortcutName).
  const breathe = require('../lib/yieldEvery').yieldEvery()
  for (const p of (await findLinks(dirs)).filter(mightBeOurs)) {
    await breathe()
    let link
    try { link = shell.readShortcutLink(p) } catch { continue }
    if (!isOurs(link, exe) || hasIcon(link, want)) continue
    try {
      if (shell.writeShortcutLink(p, 'update', want)) changed.push(p)
    } catch (e) { logger.debug('shortcut icon not changed', { path: p, message: e.message }) }
  }
  if (changed.length) logger.info('shortcut icons now in the accent color', { count: changed.length, color: color.hex })
  return changed
}

module.exports = { update, shortcutDirs, mightBeOurs, isOurs, wantIcon, hasIcon }
