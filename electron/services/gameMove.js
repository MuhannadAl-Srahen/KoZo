'use strict'

// A game that keeps its saves in its own folder (Celeste, People Playground, Phantom Blade Zero)
// and is moved to another drive or folder: its save folder is followed there. The confirmed save
// folders and the restore points named the old place, so the next backup before playing found
// nothing, and a restore put the save back where the game no longer looks.
//
// The old install folders are in games.moved_from (a JSON list), written by a trigger in
// db/database.js, so every way a game's folder changes is caught: the scan, the check for moved
// games, Steam, and the player's own edit.

const fs = require('fs')
const path = require('path')
const w = path.win32
const low = (p) => String(p).toLowerCase()
const parts = (p) => w.resolve(String(p)).split('\\').filter(Boolean)
const inside = (p, dir) => { const a = low(w.resolve(String(p))), b = low(dir); return a === b || a.startsWith(b + '\\') }

// Pure: { from, to, game } when `to` is where the game in `from` was moved. What the two paths
// end with alike is the same game (C:\Steam\common\PBZ\steam, D:\Games\PBZ\steam). null when
// one is inside the other: that is another file of the same game, not a move.
function moveOf(from, to) {
  if (!from || !to || inside(from, w.resolve(to)) || inside(to, w.resolve(from))) return null
  const top = (p) => require('./saveManifest').gameBases(p).pop()
  const a = parts(from), b = parts(to)
  let n = 0
  while (n < a.length - 1 && n < b.length - 1 && low(a[a.length - 1 - n]) === low(b[b.length - 1 - n])) n++
  const game = top(from)
  if (n > 0) return { from: a.slice(0, a.length - n).join('\\'), to: b.slice(0, b.length - n).join('\\'), game }
  return low(game) === low(top(to)) ? null : { from: game, to: top(to), game }
}

// Pure but for `exists`: where a folder is now. Only one inside the game's old folder moves, and
// one that is still there stays, unless the game's new folder has it too.
function follow(src, game, exists = fs.existsSync) {
  let old = []
  try { old = JSON.parse(game?.moved_from || '[]') } catch {}
  if (!Array.isArray(old) || !old.length || !game.install_path) return src
  for (const from of [...old].reverse()) {
    const m = moveOf(from, game.install_path)
    if (!m || !inside(src, m.game) || inside(src, w.resolve(game.install_path))) continue
    const now = m.to + w.resolve(String(src)).slice(m.from.length)
    if (exists(now) || !exists(src)) return now
  }
  return src
}

// A list of folders, each followed. One whose new place is already in the list stays as it is:
// two of them must never be written into the same folder.
function followAll(list, game, exists) {
  const all = [...(list || [])]
  if (!game?.moved_from) return all
  for (let i = 0; i < all.length; i++) {
    const now = follow(all[i], game, exists)
    if (!all.some(p => low(p) === low(now))) all[i] = now
  }
  return all
}

module.exports = { moveOf, follow, followAll }
