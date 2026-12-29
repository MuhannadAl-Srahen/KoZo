'use strict'

// Finds a game's save folders on its own, so nobody has to pick one:
//   1. the Ludusavi manifest (saveManifest.js): where the game really saves
//   2. emulator folders keyed by the app id (Goldberg, GSE, CODEX, RUNE,
//      EMPRESS, OnlineFix ...), from crackWatcher's own list of locations
//   3. Steam Cloud: Steam\userdata\<user>\<appid>\remote
//   4. learning while playing: after a session, the folders under the usual
//      save roots whose files changed during that session (changedFolders)
// Whatever these find is CONFIRMED (games.save_paths) and backed up from then
// on. saveFinder's name guessing is only offered as a suggestion.

const fs   = require('fs')
const path = require('path')
const os   = require('os')
const logger = require('../logger')

function safeList(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }) } catch { return [] }
}
function isDir(p) { try { return fs.statSync(p).isDirectory() } catch { return false } }

// Files that are never worth keeping (and folders that only hold them).
// Raise JUNK_RULES when they change: backups taken under the old rules are tidied once
// (saveVault.tidyAll).
const JUNK_RULES = 1
const JUNK_DIRS = /(^|\/)(logs?|[^/]*caches?|shaders?|vulkan|crash(es|dumps|[ _-]?reports?|pad)?|crashreportclient|backtrace|\.sentry-native|analytics|temp|tmp|screenshots?|videos?|movies?|webbrowser|cef|blob_storage|local storage|session storage|indexeddb|service worker|nvidia|amd|mods?|workshop|binaries|content|paks|downloadeddata|paymentpackage|shopimages)(\/|$)/i
const JUNK_EXT = /\.(log|tmp|dmp|mdmp|etl|pdb|lock|mp4|webm|avi|mkv|exe|dll|pak|ucas|utoc|bundle|upipelinecache|bik|bk2|wem|bnk|dds|ktx)$/i
// Named by the SHA-256 of what's in it: something the game downloaded (Path of Exile 2's shop).
const DOWNLOADED = /(^|\/)[0-9a-f]{64}\.json$/i
// Whether a file inside a save folder should be left out of backups. Pure.
function isJunk(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/')
  return JUNK_EXT.test(p) || JUNK_DIRS.test(p) || DOWNLOADED.test(p)
}

// What a backup keeps of a save folder's files ({ s, p, n }: source, path in it, bytes). Pure.
// Path of Exile 2 had 400 MB of shop pictures in its "save". A folder with nothing but big
// pictures is the game's art. Pictures beside other files stay (a save's own thumbnail: The
// Witcher 3, People Playground), so do small ones (Spore keeps each creature in a PNG) and
// anything in a save-named folder. When unsure a file is kept: a lost save is worse than a
// few MB.
const PICTURE = /\.(png|jpe?g|webp|bmp|tga)$/i
const ART_AVERAGE = 512 * 1024
const ART_TOTAL = 5 * 1024 * 1024
function onlySaves(files) {
  const kept = files.filter(f => f.p === '' || !isJunk(f.p))
  const dirOf = (f) => `${f.s}|${f.p.split('/').slice(0, -1).join('/')}`
  const dirs = new Map()
  for (const f of kept) {
    const d = dirs.get(dirOf(f)) || { n: 0, bytes: 0, art: !f.p.split('/').slice(0, -1).some(x => SAVE_DIR.test(x) || /save/i.test(x)) }
    d.n++; d.bytes += f.n
    if (!PICTURE.test(f.p)) d.art = false
    dirs.set(dirOf(f), d)
  }
  return kept.filter(f => { const d = dirs.get(dirOf(f)); return !(d.art && d.bytes >= ART_TOTAL && d.bytes / d.n >= ART_AVERAGE) })
}

// ── 2. Emulator folders ─────────────────────────────────────────────────────
// crackWatcher.buildCandidates lists every emulator's achievement file for a
// game; the folder named after the app id is that emulator's save area. Its
// "remote" subfolder (Steam Cloud files) is the save when there is one.
const NOT_SAVE = /^(achievements?(\.(json|ini|bin))?|achiev\.ini|achieve\.dat|stats?(\.bin|\.ini)?|settings|steam_settings|steam_appid\.txt|user_?stats\.ini|usergamestats_\d+_\d+\.bin|playtime\.txt|.*\.cfg)$/i
function emulatorDirs(game) {
  const ids = [game.steam_app_id, game.manual_appid].filter(Boolean).map(String)
  if (!ids.length) return []
  let cands = []
  try { cands = require('./crackWatcher').buildCandidates(game) } catch { return [] }
  const out = new Set()
  for (const c of cands) {
    if (typeof c.path !== 'string') continue
    const parts = c.path.split(/[\\/]/)
    const i = parts.findIndex(p => ids.includes(p))
    if (i < 1) continue
    const base = parts.slice(0, i + 1).join(path.sep)
    if (game.install_path && base.toLowerCase().startsWith(String(game.install_path).toLowerCase()) && !/local_save/i.test(base)) continue
    if (!isDir(base)) continue
    const remote = path.join(base, 'remote')
    if (isDir(remote)) { out.add(remote); continue }
    // Only achievements/stats in there: not a save.
    const real = safeList(base).filter(e => !NOT_SAVE.test(e.name))
    if (real.length) out.add(base)
  }
  return [...out]
}

// ── 3. Steam Cloud ──────────────────────────────────────────────────────────
function steamCloudDirs(game) {
  if (!game.steam_app_id) return []
  const roots = new Set()
  try { const p = require('./steamStatsWatcher').getSteamPath(); if (p) roots.add(p) } catch {}
  roots.add('C:\\Program Files (x86)\\Steam')
  const out = []
  for (const root of roots) {
    for (const u of safeList(path.join(root, 'userdata'))) {
      if (!u.isDirectory()) continue
      const appDir = path.join(root, 'userdata', u.name, String(game.steam_app_id))
      const remote = path.join(appDir, 'remote')
      if (isDir(remote) && safeList(remote).length) { out.push(remote); continue }
      // Some games keep their save straight in the app's folder, with no "remote" (the maker's
      // Phantom Blade Zero: userdata\<account>\4115450\92264886555); Steam's own bookkeeping
      // files don't count.
      if (isDir(appDir) && safeList(appDir).some(e => e.isFile() && !/^remotecache\.vdf$|\.vdf$/i.test(e.name) && !isJunk(e.name))) out.push(appDir)
    }
  }
  return out
}

// ── 2b. Unreal's own save folder, under the project's code name ─────────────
// An Unreal game saves to %LOCALAPPDATA%\<Project>\Saved\SaveGames (some repacks to
// <game folder>\<Project>\Saved\SaveGames), and <Project> is often a code name the game's
// title never says: Khazan's is BBQ. Ludusavi's path is the Steam build's ("The First
// Berserker Khazan"), so the maker's repack copy saved where nothing looked, and KoZo backed up
// only the emulator's 1-byte playtime.txt. The code name is read from the game's own files: the
// folder above Binaries\Win64, or the "<Project>-Win64-Shipping.exe" name.
function unrealProjectNames(game) {
  const names = new Set()
  const parts = String(game?.install_path || '').split(/[\\/]/).filter(Boolean)
  const bi = parts.findIndex(p => /^binaries$/i.test(p))
  if (bi > 0) names.add(parts[bi - 1])
  const m = /^(.+?)-(Win64|WinGDK|Win32)-(Shipping|Test|Development)\.exe$/i.exec(String(game?.exe_name || ''))
  if (m) names.add(m[1])
  return [...names].filter(n => n && !/^(engine|binaries|win64|game|games)$/i.test(n))
}
const gameTop = (installPath) => require('./saveManifest').gameBases(installPath).pop() || null
function unrealSaveDirs(game) {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  const parts = String(game?.install_path || '').split(/[\\/]/)
  const bi = parts.findIndex(p => /^binaries$/i.test(p))
  const top = bi > 1 ? parts.slice(0, bi - 1).join(path.sep) : null
  const out = []
  for (const n of unrealProjectNames(game)) {
    for (const d of [path.join(local, n, 'Saved', 'SaveGames'), top && path.join(top, n, 'Saved', 'SaveGames')]) {
      if (d && isDir(d) && safeList(d).some(e => !isJunk(e.name))) out.push(d)
    }
  }
  // Or in the game's own folder, whatever the project is called (Phantom Blade Zero).
  const root = gameTop(game?.install_path)
  if (root) for (const e of safeList(root)) {
    if (!e.isDirectory() || /^engine$/i.test(e.name)) continue
    const d = path.join(root, e.name, 'Saved', 'SaveGames')
    if (!out.includes(d) && isDir(d) && safeList(d).length) out.push(d)
  }
  return out
}

// KoZo's own backup folders are never a game's save: the maker's Naruto backup listed its own
// backup folder as a save, so each backup copied the one before.
function backupFolders() {
  const out = []
  try {
    const st = require('../db/queries/settings')
    for (const k of ['backup_base', 'saves_backup_dir', 'auto_backup_dir', 'sync_folder', 'backup_copy_dir']) {
      const v = st.getSetting(k)
      if (v) out.push(path.resolve(v).toLowerCase())
    }
  } catch {}
  try { out.push(path.resolve(require('./saveBackup').rootPath()).toLowerCase()) } catch {}
  return out
}
// A backup folder KoZo used before (Documents\Kozo Saves, an older install's KoZo Backup) counts too:
// only the one in use was known, and the maker's Naruto listed the old one as its save again.
const OWN_FOLDER = /[\\/]kozo (saves|backup)([\\/]|$)/i
function insideBackups(p, roots = backupFolders()) {
  const k = path.resolve(String(p || '')).toLowerCase()
  return OWN_FOLDER.test(k) || roots.some(r => k === r || k.startsWith(r + path.sep))
}

// Everything known for a game, newest knowledge first. Paths that exist only.
function detect(game) {
  const found = []
  const add = (p, how) => {
    if (!p) return
    const k = path.resolve(p).toLowerCase()
    if (found.some(f => f.key === k || k.startsWith(f.key + path.sep))) return
    // A folder already listed inside the new one: the new (outer) one covers it.
    for (let i = found.length - 1; i >= 0; i--) if (found[i].key.startsWith(k + path.sep)) found.splice(i, 1)
    found.push({ key: k, path: path.resolve(p), how })
  }
  try { for (const h of require('./saveManifest').pathsFor(game)) add(h.path, 'known') } catch {}
  for (const p of unrealSaveDirs(game)) add(p, 'known')
  for (const p of emulatorDirs(game)) add(p, 'emulator')
  // The folder the game's current crack saves to, also when it sits inside the
  // game's own folder (TENOKE's SteamData), which emulatorDirs leaves out.
  try {
    const cur = require('./crackSaves').currentCloudFolder(game)
    if (cur && isDir(cur) && safeList(cur).length) add(cur, 'emulator')
  } catch {}
  for (const p of steamCloudDirs(game)) add(p, 'steam')
  return found.map(({ path: p, how }) => ({ path: p, how }))
}

// ── 4. Learning while playing ───────────────────────────────────────────────
function saveRoots(game) {
  const home = os.homedir()
  let docs = path.join(home, 'Documents')
  try { docs = require('./crackWatcher').myDocsDir() || docs } catch {}
  const pub = process.env.PUBLIC || 'C:\\Users\\Public'
  const roots = [
    path.join(docs, 'My Games'), docs, path.join(home, 'Saved Games'),
    process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
    process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    path.join(home, 'AppData', 'LocalLow'),
    path.join(pub, 'Documents'),
  ]
  if (game.install_path) roots.push(gameTop(game.install_path))
  return roots
}

// Folders under the roots that are never a game's save.
const SKIP_TOP = new Set(['microsoft', 'packages', 'temp', 'google', 'mozilla', 'bravesoftware', 'discord', 'spotify', 'nvidia',
  'nvidia corporation', 'amd', 'intel', 'steam', 'epic games', 'epicgameslauncher', 'unrealengine', 'crashdumps', 'crashreportclient',
  'd3dscache', 'kozo', 'electron', 'code', 'npm', 'npm-cache', 'pip', 'programs', 'microsoft help', 'connecteddevicesplatform',
  'onedrive', 'my music', 'my pictures', 'my videos', 'desktop.ini', 'adobe', 'zoom', 'slack', 'whatsapp', 'telegram desktop',
  'riot games', 'battle.net', 'blizzard entertainment', 'ubisoft game launcher', 'origin', 'ea desktop', 'electronic arts',
  'gog.com', 'galaxy', 'overwolf', 'medal', 'obs-studio', 'squirreltemp', 'history', 'temporary internet files', 'iconcache.db'])

// Files changed between `from` and `to` (ms) under the save roots, read without making the main
// process wait: the walk (up to 80,000 entries through AppData, Documents and Saved Games) was
// synchronous with a 4 s budget, so it held KoZo still for up to 4 s about 30 s after a game
// closed (issue #55; 0.45 s on this PC's small profile). Bounded by depth, entries and time.
async function changedFiles(game, from, to, { maxMs = 15000, maxEntries = 80000 } = {}) {
  const started = Date.now()
  let seen = 0
  const out = []
  const roots = backupFolders()
  const breathe = require('../lib/yieldEvery').yieldEvery()
  for (const root of saveRoots(game)) {
    const walk = async (dir, rel, depth) => {
      if (depth > 5 || seen > maxEntries || Date.now() - started > maxMs) return
      let entries = []
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return }
      const files = []
      for (const e of entries) {
        if (++seen > maxEntries) break
        const abs = path.join(dir, e.name)
        if (depth === 0 && SKIP_TOP.has(e.name.toLowerCase())) continue
        if (e.isDirectory() && insideBackups(abs, roots)) continue
        const r = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) { if (!JUNK_DIRS.test(r)) await walk(abs, r, depth + 1) }
        else if (e.isFile() && !JUNK_EXT.test(e.name)) files.push({ abs, r })
      }
      // A folder's files are looked at together, then kept in the folder's own order.
      const times = await Promise.all(files.map(f => fs.promises.stat(f.abs).then(st => st.mtimeMs, () => null)))
      files.forEach((f, k) => { const m = times[k]; if (m != null && m >= from && m <= to) out.push({ root, rel: f.r }) })
      await breathe()
    }
    await walk(root, '', 0)
  }
  return out
}

const SAVE_DIR = /^(save|saves|saved|savegames?|savedgames|savedata|profiles?|remote|slots?|userdata|storage)$/i
const SAVE_EXT = /\.(sav|save|savegame|sl2|ess|dat|bin|slot|profile|json|es3)$/i
// Which folders a session's changed files point to. Pure (`score` rates how
// well a folder name matches the game, 0 to 100, see saveFinder).
// Each file is attributed to the deepest folder above it whose name matches the
// game; with no name match, to a save-named folder ("Saves", "SaveGames").
// Folders under the install path only count through a save-named folder.
function pickChangedFolders(files, { score, installPath = null }) {
  const sep = (p) => p.split('/')
  const picks = new Map()
  for (const f of files) {
    if (isJunk(f.rel)) continue
    const parts = sep(f.rel).slice(0, -1)
    const inInstall = installPath && f.root === installPath
    let at = -1
    if (!inInstall) {
      for (let i = 0; i < Math.min(parts.length, 3); i++) if (score(parts[i]) >= 76) at = i
    }
    if (at < 0) {
      let s = parts.findIndex(p => SAVE_DIR.test(p))
      // Unreal's Saved holds settings and caches too; the saves are in SaveGames inside it.
      if (s >= 0 && /^saved$/i.test(parts[s]) && /^savegames$/i.test(parts[s + 1] || '')) s++
      // A save-named folder counts only when it sits under a name match or in
      // the install folder; a bare "Saves" in AppData could be anything's.
      if (s >= 0 && (inInstall || parts.slice(0, s).some(p => score(p) > 0))) at = s
    }
    if (at < 0) continue
    const dir = [f.root, ...parts.slice(0, at + 1)].join('/')
    // Windows has one "My Games", however it's written: Documents and Documents\My Games are
    // both looked through, and the same folder came out twice.
    const key = path.win32.resolve(dir).toLowerCase()
    const p = picks.get(key) || { dir, files: 0, saveLike: false }
    p.files++
    if (SAVE_EXT.test(f.rel) || parts.some(x => SAVE_DIR.test(x))) p.saveLike = true
    picks.set(key, p)
  }
  return [...picks.values()].sort((a, b) => b.files - a.files).map(p => p.dir)
}

// After a session: learn where the game saved. Adds to the confirmed paths.
async function learnFromSession(game, startedAt, endedAt) {
  try {
    const from = new Date(startedAt).getTime() - 60000
    const to = (endedAt ? new Date(endedAt).getTime() : Date.now()) + 180000
    if (!Number.isFinite(from)) return []
    const files = await changedFiles(game, from, to)
    const { buildMatcher } = require('./saveFinder')
    // The game's Unreal code name (Khazan's BBQ) is as good as its title.
    const base = buildMatcher(game)
    const code = new Set(unrealProjectNames(game).map(n => n.toLowerCase()))
    const score = (name) => (code.has(String(name).toLowerCase()) ? 100 : base(name))
    const dirs = pickChangedFolders(files, { score, installPath: gameTop(game.install_path) })
      .map(d => path.resolve(d.replace(/\//g, path.sep)))
    if (dirs.length) logger.info(`saveDetect: "${game.name}" wrote to`, { dirs })
    return dirs
  } catch (e) {
    logger.warn('saveDetect: learning failed', { message: e.message })
    return []
  }
}

// Bytes of real (non-junk) files under a folder, stopping past `limit`.
function saveBytes(dir, limit) {
  let total = 0
  const walk = (d, rel, depth) => {
    if (total > limit || depth > 6) return
    for (const e of safeList(d)) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const abs = path.join(d, e.name)
      if (e.isDirectory()) { if (!JUNK_DIRS.test(r)) walk(abs, r, depth + 1) }
      else if (e.isFile() && !isJunk(r)) { try { total += fs.statSync(abs).size } catch {} }
      if (total > limit) return
    }
  }
  try { if (fs.statSync(dir).isFile()) return fs.statSync(dir).size } catch { return 0 }
  walk(dir, '', 0)
  return total
}
const TOO_BIG = 1024 ** 3

// Detect and confirm for one game. Adds to (never replaces) what's confirmed.
// A folder holding over 1 GB of non-junk files is game data, not saves, and is
// never confirmed on its own. Returns the confirmed list.
function confirmFor(game, extra = []) {
  const asb = require('./autoSaveBackup')
  const roots = backupFolders()
  const have = asb.getSavePaths(game).filter(p => !insideBackups(p, roots))
  const found = [...detect(game).map(f => f.path), ...extra].filter(p => {
    if (insideBackups(p, roots)) return false
    if (saveBytes(p, TOO_BIG) <= TOO_BIG) return true
    logger.info(`saveDetect: "${game.name}" ${p} is too big to be only saves, not used`)
    return false
  })
  const merged = [...have]
  for (const p of found) {
    const k = p.toLowerCase()
    if (merged.some(m => { const mk = m.toLowerCase(); return mk === k || k.startsWith(mk + path.sep) })) continue
    // A broader folder replaces the narrower ones it contains.
    for (let i = merged.length - 1; i >= 0; i--) if (merged[i].toLowerCase().startsWith(k + path.sep)) merged.splice(i, 1)
    merged.push(p)
  }
  const before = asb.getSavePaths(game)
  if (merged.length !== before.length || merged.some((p, i) => p !== before[i])) {
    asb.setSavePaths(game.id, merged)
    logger.info(`saveDetect: "${game.name}" saves at`, { paths: merged })
  }
  return merged
}

// Every library game (startup, when idle).
// Every game, a few at a time: one pass over 500 games held the window still (it runs at
// start and each time the Backups page opens). Callers that don't wait get a promise that
// never rejects.
// `onlyDue` (each start): a game whose saves are already known is looked at again once a day,
// not at every start. One game's look reads many folders with calls that hold the main
// process, and right after Windows starts the disk is slow: 110 to 662 ms for one game in the
// maker's log, where all 42 of his games take 113 ms once the disk is warm (issue #55).
const CONFIRM_EVERY_MS = 24 * 3600000
let confirmingAll = null
function confirmAll({ onlyDue = false } = {}) {
  if (confirmingAll) return confirmingAll
  confirmingAll = (async () => {
    const breathe = require('../lib/yieldEvery').yieldEvery()
    const slow = require('../lib/slowJob')
    const settings = require('../db/queries/settings')
    const db = require('../db/database').getDb()
    const games = db.prepare('SELECT * FROM games WHERE is_archived = 0').all()
    let marks = {}
    try { marks = JSON.parse(settings.getSetting('save_confirm_at') || '{}') } catch {}
    const now = Date.now()
    let n = 0, looked = 0
    for (const g of games) {
      if (require('./autoSaveBackup').isOff(g)) continue
      const known = require('./autoSaveBackup').getSavePaths(g).length > 0
      if (onlyDue && known && now - (marks[g.id] || 0) < CONFIRM_EVERY_MS) { n++; continue }
      try { if (slow.time('save finder: one game', () => confirmFor(g)).length) n++ } catch {}
      marks[g.id] = Date.now(); looked++
      await breathe()
    }
    const ids = new Set(games.map(g => String(g.id)))
    for (const k of Object.keys(marks)) if (!ids.has(k)) delete marks[k]
    try { settings.setSetting('save_confirm_at', JSON.stringify(marks)) } catch {}
    return { games: games.length, withSaves: n, looked }
  })().catch(() => ({ games: 0, withSaves: 0, looked: 0 })).finally(() => { confirmingAll = null })
  return confirmingAll
}

module.exports = { unrealProjectNames, unrealSaveDirs, insideBackups, backupFolders, saveBytes, detect, emulatorDirs, steamCloudDirs, confirmFor, confirmAll, learnFromSession, changedFiles, pickChangedFolders, isJunk, onlySaves, JUNK_RULES }
