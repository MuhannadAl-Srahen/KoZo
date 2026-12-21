'use strict'

// Per-game save backup/restore. Backups are plain recursive folder copies (no
// zip dependency, fs.cpSync) stored in a discoverable "KoZo Saves" folder under
// the user's Documents, organised by game NAME so they're easy to browse:
//   Documents/KoZo Saves/<Game Name>/<timestamp>/data/...
// Each backup keeps a meta.json (original source path, counts). restoreBackup
// auto-snapshots the current state first so a restore is always reversible.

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
// would mix their snapshot lists and make them fight over the single rolling
// `auto-latest` slot. A folder therefore belongs to the first game that wrote a
// snapshot into it and any other game falls through to "<name> (2)". Existing
// folders are never renamed.
// A folder records the id of the game that owns it (meta.json gameId), so a
// renamed game can find its history again instead of starting a brand new
// folder. Without this, renaming a game orphaned every snapshot taken under the
// old title AND silently restarted the two-slot rolling protection from zero —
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

// backupId comes from the renderer and the main process is the only place it is
// checked: a "..", a separator or a drive letter would resolve outside the game's
// folder and hand rmSync/cpSync a directory that isn't a backup at all.
function backupDir(gameName, backupId) {
  const id = String(backupId ?? '')
  if (!id.trim() || id === '.' || id === '..' || /[\\/:]/.test(id) || path.basename(id) !== id) {
    throw new Error('Invalid backup id')
  }
  const base = gameDir(gameName)
  const dir  = path.join(base, id)
  if (!path.resolve(dir).startsWith(path.resolve(base) + path.sep)) throw new Error('Invalid backup path')
  return dir
}

function measure(dir) {
  let files = 0, bytes = 0, newest = 0
  function walk(d) {
    if (files > 100000) return
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = path.join(d, e.name)
      if (e.isFile()) {
        files++
        // newest mtime as well as size: most games rewrite a fixed-length save
        // slot in place, so file count and total bytes are IDENTICAL after
        // every play session. Comparing only those two made the rolling auto
        // backup skip as "unchanged" forever after the first snapshot — the
        // saves it was protecting were the one thing it never captured again.
        try { const st = fs.statSync(p); bytes += st.size; if (st.mtimeMs > newest) newest = st.mtimeMs } catch {}
      }
      else if (e.isDirectory()) walk(p)
    }
  }
  walk(dir)
  return { files, bytes, newest }
}

function readMeta(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) } catch { return {} }
}

function makeId() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function backupSave(gameName, sourcePath, label) {
  if (!sourcePath || !fs.existsSync(sourcePath)) throw new Error('Save folder no longer exists')
  const gameId = resolveGameId(gameName)
  const id   = makeId() + (label ? `_${label}` : '')
  const dest = path.join(gameDir(gameName, gameId), id)
  const dataDest = path.join(dest, 'data')
  fs.mkdirSync(dataDest, { recursive: true })

  let meta
  try {
    fs.cpSync(sourcePath, dataDest, { recursive: true })
    const { files, bytes } = measure(dataDest)
    meta = { id, gameId, gameName: gameName || '', source: sourcePath, createdAt: new Date().toISOString(), files, bytes, label: label || null }
    fs.writeFileSync(path.join(dest, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  } catch (e) {
    // A half-copied folder with no meta.json would list as a corrupt snapshot.
    try { fs.rmSync(dest, { recursive: true, force: true }) } catch {}
    throw e
  }
  logger.info(`saveBackup: backed up "${gameName}" (${meta.files} files) from ${sourcePath}`)
  return { ...meta, path: dataDest }
}

function listBackups(gameName) {
  const gameId = resolveGameId(gameName)
  const dir = gameDir(gameName, gameId)
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const out = []
  for (const e of entries) {
    if (!e.isDirectory()) continue
    // Half-written staging folder from an interrupted auto snapshot — not a
    // restore point, and offering it as one would restore a partial save.
    if (e.name === AUTO_TMP_ID) continue
    const meta = readMeta(path.join(dir, e.name))
    // A folder written before the ownership rule can hold two colliding games'
    // snapshots — never list (and so never restore/delete) another game's. Only
    // an id proves that: a differing NAME is far more often this same game,
    // renamed, and hiding its own history would be the worse mistake.
    if (gameId != null && meta.gameId != null && String(meta.gameId) !== gameId) continue
    out.push({
      id: e.name,
      gameName: meta.gameName || gameName,
      source: meta.source || null,
      createdAt: meta.createdAt || null,
      files: meta.files || 0,
      bytes: meta.bytes || 0,
      label: meta.label || null,
      path: path.join(dir, e.name, 'data'),   // for "open in Explorer"
    })
  }
  out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return out
}

function restoreBackup(gameName, backupId, targetOverride) {
  const dir     = backupDir(gameName, backupId)
  const meta    = readMeta(dir)
  const dataDir = path.join(dir, 'data')
  if (!fs.existsSync(dataDir)) throw new Error('Backup data missing or corrupted')
  const target = targetOverride || meta.source
  if (!target) throw new Error('No restore destination recorded for this backup')

  // Safety net: snapshot whatever is currently there before overwriting it. If
  // that snapshot can't be taken (full/locked backup drive) the restore would be
  // irreversible, so abort rather than overwrite the live save with no way back.
  let safety = null
  if (fs.existsSync(target)) {
    try {
      safety = backupSave(gameName, target, 'before-restore').id
    } catch (e) {
      logger.warn(`saveBackup: before-restore snapshot failed for "${gameName}"`, { message: e.message })
      throw new Error(`Could not snapshot the current save before restoring (${e.message}). Restore cancelled so nothing was overwritten`)
    }
  }

  fs.mkdirSync(target, { recursive: true })
  fs.cpSync(dataDir, target, { recursive: true })
  logger.info(`saveBackup: restored "${gameName}" → ${target}`)
  return { restoredTo: target, safetyBackupId: safety }
}

function deleteBackup(gameName, backupId) {
  const dir = backupDir(gameName, backupId)
  fs.rmSync(dir, { recursive: true, force: true })
  return true
}

// Automatic backup (called after a play session). To avoid a pile of one
// folder-per-session, the auto backup is a SINGLE rolling snapshot per game
// ("auto-latest") that is refreshed in place each time the save changes — so
// there's only ever one combined auto save per game, always the most recent.
//   • dedupe — if the rolling snapshot already matches the live save (same file
//     count + byte size), nothing changed, so skip.
//   • clean replace — the snapshot folder is wiped before copying so files the
//     game deleted don't linger.
// Manual backups (and before-restore safety copies) stay as their own separate
// timestamped snapshots — those are deliberate restore points and are untouched.
const AUTO_ID      = 'auto-latest'
const AUTO_PREV_ID = 'auto-prev'
// Staging folder for a new rolling snapshot; never a restore point, so it is
// filtered out of listBackups.
const AUTO_TMP_ID  = '.auto-staging'

// Remove legacy per-session auto snapshots (from before the two-slot model)
// and any stray auto folders other than the rolling slots.
function cleanupLegacyAutos(gameName) {
  for (const b of listBackups(gameName)) {
    if ((b.label === 'auto' || b.label === 'auto (previous)') && b.id !== AUTO_ID && b.id !== AUTO_PREV_ID) {
      try { deleteBackup(gameName, b.id) } catch {}
    }
  }
}

// Two rolling slots: `auto-latest` (this session) and `auto-prev` (the one
// before). On each changed save, latest rotates into prev — so the last TWO
// sessions' saves are always recoverable without snapshots piling up on disk.
function autoBackupGame(gameName, sourcePath) {
  if (!sourcePath || !fs.existsSync(sourcePath)) return { skipped: 'no_source' }
  const cur = measure(sourcePath)
  if (cur.files === 0) return { skipped: 'empty' }

  const gameId   = resolveGameId(gameName)
  const dir      = gameDir(gameName, gameId)
  const dest     = path.join(dir, AUTO_ID)
  const dataDest = path.join(dest, 'data')
  const prevDest = path.join(dir, AUTO_PREV_ID)

  // Dedupe against the existing rolling snapshot.
  if (fs.existsSync(dataDest)) {
    const prev = measure(dataDest)
    // The snapshot's own files carry the copy's mtimes, not the source's, so
    // the source mtime recorded at capture time is kept in meta.json and
    // compared against the source now. 2s of slack absorbs filesystem
    // timestamp granularity (FAT32/exFAT on an external drive).
    const prevMeta = readMeta(dest)
    const known = Number(prevMeta.sourceNewest) || 0
    const unchangedShape = prev.files === cur.files && prev.bytes === cur.bytes
    const unchangedTime  = known > 0 ? cur.newest <= known + 2000 : false
    if (unchangedShape && unchangedTime) {
      cleanupLegacyAutos(gameName)
      return { skipped: 'unchanged' }
    }
  }

  // Build the replacement in a staging folder BEFORE touching either rolling
  // slot. The rotation below deletes auto-prev and moves auto-latest onto it,
  // so copying in place meant that between the rotation and a successful
  // fs.cpSync the game had NO surviving snapshot — and cpSync is the step most
  // likely to fail here (the game may still hold its save file open, the drive
  // may be full, the source may have vanished). A failure then destroyed the
  // very saves this feature exists to protect. Staging first makes the swap the
  // only destructive step, and it only runs once the new copy is on disk.
  const stage     = path.join(dir, AUTO_TMP_ID)
  const stageData = path.join(stage, 'data')
  fs.rmSync(stage, { recursive: true, force: true })   // leftovers from a crash
  let files = 0, bytes = 0
  try {
    fs.mkdirSync(stageData, { recursive: true })
    fs.cpSync(sourcePath, stageData, { recursive: true })
    ;({ files, bytes } = measure(stageData))
  } catch (e) {
    fs.rmSync(stage, { recursive: true, force: true })
    logger.warn(`saveBackup: auto snapshot copy failed for "${gameName}" — existing snapshots left intact`, { message: e.message })
    return { skipped: 'copy-failed' }
  }
  // An empty copy would otherwise rotate a good snapshot out for nothing.
  if (!files) {
    fs.rmSync(stage, { recursive: true, force: true })
    return { skipped: 'empty' }
  }

  const meta = {
    id: AUTO_ID, gameId, gameName: gameName || '', source: sourcePath,
    createdAt: new Date().toISOString(), files, bytes, label: 'auto',
    // Newest mtime IN THE SOURCE at capture time — the dedupe check above
    // compares against this, since the copy's own mtimes are the copy's.
    sourceNewest: cur.newest || 0,
  }
  fs.writeFileSync(path.join(stage, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')

  // Rotate: current latest becomes the "previous session" slot.
  // The old auto-prev is only parked (renamed) until the rotation succeeds, so
  // a failed rename — common on Windows when OneDrive/AV holds a handle — puts
  // it back and keeps both existing snapshots instead of deleting them.
  if (fs.existsSync(dest)) {
    const parked = path.join(dir, AUTO_TMP_ID + '-old')
    try { fs.rmSync(parked, { recursive: true, force: true }) } catch {}
    let movedPrev = false
    try {
      if (fs.existsSync(prevDest)) { fs.renameSync(prevDest, parked); movedPrev = true }
      fs.renameSync(dest, prevDest)
    } catch (e) {
      if (movedPrev && !fs.existsSync(prevDest)) { try { fs.renameSync(parked, prevDest) } catch {} }
      try { fs.rmSync(stage, { recursive: true, force: true }) } catch {}
      logger.warn(`saveBackup: auto rotation failed for "${gameName}" — existing snapshots left intact`, { message: e.message })
      return { skipped: 'rotate-failed' }
    }
    try { fs.rmSync(parked, { recursive: true, force: true }) } catch {}
    const prevMetaPath = path.join(prevDest, 'meta.json')
    try {
      const prevMeta = JSON.parse(fs.readFileSync(prevMetaPath, 'utf8'))
      prevMeta.id = AUTO_PREV_ID
      prevMeta.label = 'auto (previous)'
      fs.writeFileSync(prevMetaPath, JSON.stringify(prevMeta, null, 2), 'utf8')
    } catch {}
  }

  // Swap the staged copy in. Same directory, so this is an atomic rename.
  fs.renameSync(stage, dest)

  cleanupLegacyAutos(gameName)
  logger.info(`saveBackup: refreshed rolling auto save for "${gameName}" (${files} files)`)
  return { ...meta, path: dataDest }
}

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

module.exports = { backupSave, listBackups, restoreBackup, deleteBackup, autoBackupGame, rootPath, migrateRoot, migrateRootAsync, isMoving, gameDir, existingGameDir, folderNames, adoptFolders }
