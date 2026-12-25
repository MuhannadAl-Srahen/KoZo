'use strict'

// Where each game's save backups live: one folder per game, named after it, with a meta.json
// saying which game owns it. Taking and restoring backups is saveVault.js; the plain folder
// copies KoZo made before it are turned into restore points there (migrateLegacy).

const fs   = require('fs')
const path = require('path')
const { app } = require('electron')
const logger = require('../logger')

// Where game-save backups live. Defaults to Documents/KoZo Saves, but the user
// can pick any folder in Settings → Backups (persisted as `saves_backup_dir`).
function rootDir() {
  let dir
  try {
    const custom = require('../db/queries/settings').getSetting('saves_backup_dir')
    if (custom && String(custom).trim()) dir = String(custom).trim()
  } catch {}
  if (!dir) dir = path.join(app.getPath('documents'), 'KoZo Saves')
  // Made at most once every few seconds: every look at any game's backups made it again,
  // 500 times for 500 games, about 0.2 s of the main process when Backups opened.
  const now = Date.now()
  if (madeRoot.dir !== dir || now - madeRoot.at > 5000) {
    fs.mkdirSync(dir, { recursive: true })
    madeRoot.dir = dir; madeRoot.at = now
  }
  return dir
}
const madeRoot = { dir: null, at: 0 }

// Names Windows refuses as a folder, whatever the extension.
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

// Windows-safe folder name from a game title.
function sanitize(name) {
  let s = (name || 'Game').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  // Trailing dots/spaces make a folder Explorer struggles to delete, and
  // "." / ".." would walk out of the backups root entirely.
  s = s.replace(/[. ]+$/, '')
  if (!s || /^\.+$/.test(s)) return 'Game'
  return RESERVED_NAMES.test(s) ? `${s} (game)` : s
}

// sanitize() as it was before trailing dots were stripped — folders created by
// older builds still carry that spelling ("F.E.A.R."), so they must be adopted
// rather than abandoned. null when the old spelling is unusable (".", "..").
function legacySanitize(name) {
  const s = (name || 'Game').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  if (!s || /^\.+$/.test(s)) return null
  return s
}

// Which game a folder already holds snapshots for — `{ gameId, gameName }`, or
// null when it's empty (claimable by anyone). gameId is the immutable games.id;
// snapshots written before it was recorded carry a name only.
function folderOwner(dir) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return null }
  let byName = null
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const meta = readMeta(path.join(dir, e.name))
    // An id settles it outright, whatever older snapshots in the folder say.
    if (meta.gameId != null) return { gameId: String(meta.gameId), gameName: String(meta.gameName || '') }
    if (!byName && meta.gameName) byName = { gameId: null, gameName: String(meta.gameName) }
  }
  return byName
}

// sanitize() decides which folder a title lands in, so it is also what makes two
// titles the same folder.
function nameKey(name) { return sanitize(name).toLowerCase() }

// Does an existing folder belong to the game we're working with? Keyed on the
// immutable games.id, because the title is both mutable and lossy: comparing raw
// names made a rename that sanitize() normalises away (a doubled space, a stripped
// ":", anything past the 80-char cut) look like a different game, which hid that
// game's whole backup history behind a fresh "<name> (2)" folder. Snapshots taken
// before meta.gameId existed have no id and fall back to the name comparison —
// exactly the behaviour those folders already had.
// A folder made by a game that is no longer in KoZo here (deleted from KoZo, or the folder came
// from another PC's .kozo file onto a new PC, where ids start again) goes to the game of the same
// title: a player deleted a game, added it again or moved to another PC, and its restore points
// were nowhere (smoke part movepc, 2026-12-15). claimFolder then writes the new id into it.
function gameIsHere(id) {
  try { return !!require('../db/database').getDb().prepare('SELECT 1 FROM games WHERE id = ?').get(Number(id)) } catch { return true }
}
function ownedBy(owner, gameName, gameId) {
  if (!owner) return true
  if (owner.gameId != null && gameId != null) {
    if (owner.gameId === String(gameId)) return true
    return !gameIsHere(owner.gameId) && nameKey(owner.gameName) === nameKey(gameName)
  }
  return nameKey(owner.gameName) === nameKey(gameName)
}
// The folder's owner files now name `gameId` (see ownedBy).
function claimFolder(dir, gameId) {
  if (gameId == null) return
  const owner = folderOwner(dir)
  if (!owner || owner.gameId == null || owner.gameId === String(gameId)) return
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const file = path.join(dir, e.name, 'meta.json')
    if (!fs.existsSync(file)) continue
    try { fs.writeFileSync(file, JSON.stringify({ ...readMeta(path.join(dir, e.name)), gameId: Number(gameId) }, null, 2)) } catch {}
  }
  ownerIndex.at = 0
  ownedDirCache.clear()
  try { require('../logger').info('saveBackup: restore points of an earlier copy of this game taken over', { folder: path.basename(dir), gameId }) } catch {}
}

// Callers identify a game by NAME (ipc's gameNameOf, autoSaveBackup), so the id
// is resolved here. An ambiguous name (two library rows share it) or a game no
// longer in the library resolves to null, and ownership falls back to names.
function resolveGameId(gameName) {
  const name = String(gameName || '').trim()
  if (!name) return null
  try {
    const rows = require('../db/database').getDb()
      .prepare('SELECT id FROM games WHERE name = ? COLLATE NOCASE').all(name)
    return rows.length === 1 ? String(rows[0].id) : null
  } catch { return null }
}

// sanitize() is lossy (punctuation stripped, 80-char cut) and Windows folders are
// case-insensitive, so two DIFFERENT games can land on the same folder — which
// would mix their backups. A folder therefore belongs to the first game that wrote a
// snapshot into it and any other game falls through to "<name> (2)". Existing
// folders are never renamed.
// A folder records the id of the game that owns it (meta.json gameId), so a
// renamed game can find its history again instead of starting a brand new
// folder. Without this, renaming a game orphaned every snapshot taken under the
// old title —
// the user keeps playing believing they're covered. Cached per process; the
// miss path is one readdir of the backups root.
const ownedDirCache = new Map()   // gameId -> absolute dir

function findDirOwnedBy(root, gameId) {
  if (gameId == null) return null
  const key = String(gameId)
  const cached = ownedDirCache.get(key)
  if (cached && fs.existsSync(cached)) return cached
  ownedDirCache.delete(key)
  // One look at the backups folder serves every game for a few seconds: a miss used to read
  // the whole folder again, once per game without backups (500 reads when Backups opened).
  const now = Date.now()
  if (ownerIndex.root !== root || now - ownerIndex.at > 5000) {
    const map = new Map()
    let entries = []
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return null }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === AUTO_TMP_ID) continue
      const dir = path.join(root, e.name)
      const owner = folderOwner(dir)
      if (owner && owner.gameId != null && !map.has(String(owner.gameId))) map.set(String(owner.gameId), dir)
    }
    ownerIndex.root = root; ownerIndex.at = now; ownerIndex.map = map
  }
  const dir = ownerIndex.map.get(key)
  if (dir && fs.existsSync(dir)) { ownedDirCache.set(key, dir); return dir }
  return null
}
const ownerIndex = { root: null, at: 0, map: new Map() }

function gameDir(gameName, gameId = resolveGameId(gameName)) {
  const root = rootDir()
  // Adopt this game's existing folder before deriving one from the (possibly
  // new) title. Only an id match counts — a name match is what the collision
  // logic below already handles.
  const owned = findDirOwnedBy(root, gameId)
  if (owned) return owned
  let base = sanitize(gameName)
  const legacy = legacySanitize(gameName)
  if (legacy && legacy !== base && !fs.existsSync(path.join(root, base)) && fs.existsSync(path.join(root, legacy))) {
    base = legacy
  }
  let dir = path.join(root, base)
  for (let i = 2; i <= 20 && fs.existsSync(dir); i++) {
    if (ownedBy(folderOwner(dir), gameName, gameId)) break
    dir = path.join(root, `${base} (${i})`)
  }
  fs.mkdirSync(dir, { recursive: true })
  claimFolder(dir, gameId)
  ownerIndex.at = 0   // a new folder: the next look reads the backups folder again
  return dir
}

// The game's folder if it already exists, else null. Never creates anything
// (listing backups must not leave an empty folder per game behind).
function existingGameDir(gameName, gameId = resolveGameId(gameName)) {
  const root = rootDir()
  const owned = findDirOwnedBy(root, gameId)
  if (owned) return owned
  for (const base of [sanitize(gameName), legacySanitize(gameName)].filter(Boolean)) {
    for (let i = 1; i <= 20; i++) {
      const dir = path.join(root, i === 1 ? base : `${base} (${i})`)
      if (!fs.existsSync(dir)) break
      if (ownedBy(folderOwner(dir), gameName, gameId)) { claimFolder(dir, gameId); return dir }
    }
  }
  return null
}

function readMeta(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) } catch { return {} }
}

// A folder an older KoZo could leave behind half written; never a game's backup.
const AUTO_TMP_ID  = '.auto-staging'

function rootPath() { return rootDir() }

// When the user changes the backup folder (or sets up a sync folder), existing
// backups must FOLLOW them — otherwise everything backed up so far silently
// vanishes from every game's Save Manager (it still lives in the old folder,
// but nothing reads it anymore). Moves each game folder; merges when the
// destination already has the game (only non-colliding snapshot subfolders move).
function migrateRoot(oldDir, newDir) {
  try {
    if (!oldDir || !newDir) return { moved: 0 }
    const from = path.resolve(oldDir)
    const to   = path.resolve(newDir)
    if (from.toLowerCase() === to.toLowerCase()) return { moved: 0 }
    if (!fs.existsSync(from)) return { moved: 0 }

    fs.mkdirSync(to, { recursive: true })
    let moved = 0
    const moveEntry = (src, dest) => {
      try {
        fs.renameSync(src, dest)
      } catch {
        // Cross-drive or locked — copy then delete.
        fs.cpSync(src, dest, { recursive: true })
        fs.rmSync(src, { recursive: true, force: true })
      }
    }

    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const srcGame  = path.join(from, entry.name)
      const destGame = path.join(to, entry.name)
      if (!fs.existsSync(destGame)) {
        moveEntry(srcGame, destGame)
        moved++
        continue
      }
      // Game exists in both roots: merge everything that isn't there yet (the
      // vault's blobs and snapshots included), keeping what's already there.
      const merge = (src, dest) => {
        for (const e of fs.readdirSync(src, { withFileTypes: true })) {
          const a = path.join(src, e.name), b = path.join(dest, e.name)
          if (!fs.existsSync(b)) { fs.mkdirSync(dest, { recursive: true }); moveEntry(a, b); moved++ }
          else if (e.isDirectory()) merge(a, b)
        }
        try { fs.rmSync(src, { recursive: true, force: true }) } catch {}
      }
      merge(srcGame, destGame)
    }
    if (moved > 0) logger.info(`saveBackup: migrated ${moved} backup folder(s) from "${from}" to "${to}"`)
    return { moved }
  } catch (e) {
    logger.warn('saveBackup: migrateRoot failed', { message: e.message })
    return { moved: 0, error: e.message }
  }
}

// The same move, without freezing KoZo. migrateRoot copies between drives in one blocking call
// (fs.cpSync), so moving the maker's 1.5 GB from C: to D: left the window "Not Responding" until
// it was done, and a KoZo closed in the middle could keep a half-copied file. Here each game is
// copied file by file with fs.promises into "<game>.kozo-moving", renamed to its real name only
// once every file is there with its size, and only then is the old copy removed. An interrupted
// move leaves the old copy whole; the next move starts that game over. While it runs no backup
// is taken (isMoving), so nothing is written into a folder on its way out.
let moving = false
function isMoving() { return moving }

async function migrateRootAsync(oldDir, newDir, onProgress = () => {}) {
  if (!oldDir || !newDir) return { moved: 0 }
  const from = path.resolve(oldDir)
  const to = path.resolve(newDir)
  if (from.toLowerCase() === to.toLowerCase() || !fs.existsSync(from)) return { moved: 0 }
  const fsp = fs.promises
  moving = true
  const endBusy = require('../lib/busyWork').start('moving your backups')
  try {
    await fsp.mkdir(to, { recursive: true })
    // Everything to copy, for the progress.
    const walk = async (dir, out = []) => {
      for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) await walk(p, out)
        else if (e.isFile()) { try { out.push({ p, size: (await fsp.stat(p)).size }) } catch {} }
      }
      return out
    }
    const games = (await fsp.readdir(from, { withFileTypes: true })).filter(e => e.isDirectory() && !e.name.endsWith('.kozo-moving'))
    const plan = []
    for (const g of games) plan.push({ name: g.name, files: await walk(path.join(from, g.name)) })
    const total = plan.reduce((a, g) => a + g.files.reduce((x, f) => x + f.size, 0), 0)
    let done = 0
    let moved = 0
    onProgress({ done, total })
    for (const g of plan) {
      const src = path.join(from, g.name)
      const dest = path.join(to, g.name)
      const size = g.files.reduce((x, f) => x + f.size, 0)
      // Same drive: a rename, nothing to copy.
      if (!fs.existsSync(dest)) {
        try { await fsp.rename(src, dest); moved++; done += size; onProgress({ done, total }); continue } catch {}
      }
      const stage = dest + '.kozo-moving'
      await fsp.rm(stage, { recursive: true, force: true })   // a move stopped halfway before
      for (const f of g.files) {
        const out = path.join(stage, path.relative(src, f.p))
        await fsp.mkdir(path.dirname(out), { recursive: true })
        await fsp.copyFile(f.p, out)
        if ((await fsp.stat(out)).size !== f.size) throw new Error(`${f.p} did not copy whole`)
        done += f.size
        onProgress({ done, total })
      }
      if (!fs.existsSync(dest)) await fsp.rename(stage, dest)
      else {
        // The game is there already: add what it lacks, keep what it has.
        const merge = async (a, b) => {
          for (const e of await fsp.readdir(a, { withFileTypes: true })) {
            const x = path.join(a, e.name), y = path.join(b, e.name)
            if (!fs.existsSync(y)) { await fsp.mkdir(b, { recursive: true }); await fsp.rename(x, y) }
            else if (e.isDirectory()) await merge(x, y)
          }
        }
        await merge(stage, dest)
        await fsp.rm(stage, { recursive: true, force: true })
      }
      await fsp.rm(src, { recursive: true, force: true })
      moved++
    }
    if (moved > 0) logger.info(`saveBackup: moved ${moved} backup folder(s) from "${from}" to "${to}" (${Math.round(total / 1048576)} MB) without blocking`)
    return { moved, bytes: total }
  } finally {
    moving = false
    endBusy()
  }
}

// The folders under the backups, by name.
function folderNames() {
  try { return fs.readdirSync(rootPath(), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) } catch { return [] }
}

// Folders that came from another PC carry that PC's game ids, and here that id may be
// another game or nothing. Point each at this PC's game, by what `resolve` finds for its
// name, or at no id, so ownership falls back to the name.
function adoptFolders(names, resolve) {
  const root = rootPath()
  for (const name of names || []) {
    let entries = []
    try { entries = fs.readdirSync(path.join(root, name), { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const file = path.join(root, name, e.name, 'meta.json')
      if (!fs.existsSync(file)) continue
      const meta = readMeta(path.dirname(file))
      const id = resolve(meta.gameName || name)
      if (String(meta.gameId ?? '') === String(id ?? '')) continue
      try { fs.writeFileSync(file, JSON.stringify({ ...meta, gameId: id }, null, 2)) } catch {}
    }
  }
  ownedDirCache.clear()
}

module.exports = { rootPath, migrateRoot, migrateRootAsync, isMoving, gameDir, existingGameDir, folderNames, adoptFolders }
