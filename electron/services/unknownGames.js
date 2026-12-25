'use strict'
// Games played without being in KoZo (the maker: "what if the user forget to add his game to
// kozo ??"). Before, one 12-second overlay message said so and the exe's name was saved as
// "looked at" forever, so a missed message meant the game was never mentioned again, a game
// outside a known games folder was ignored, and the hours played before adding it were lost.
//
// Now processWatcher's own scans (no new process, no timer) tell this file what is running:
//   - gameSigns decides from the folder and the file itself whether it is a game;
//   - each play's start, end and away time are kept (setting `unknown_games`, this PC only);
//   - a corner card (components/prompts/UnknownGameCard.jsx) asks until it is answered;
//   - once the game is in the Library, claim() turns its plays into normal sessions.

const fs = require('fs')
const path = require('path')
const logger = require('../logger')
const exeCheck = require('./exeCheck')

const SETTING = 'unknown_games'        // [{ exe_name, path, plays: [{ s, e, idle }], toasts, hiddenAt }]
const NEVER_SETTING = 'unknown_never'  // paths (lower case) the player said aren't games
const MAX_GAMES = 20
const MAX_PLAYS = 200
const MAX_TOASTS = 3
const NEW_PLAY_GAP_MS = 180 * 1000     // the session merge window (queries/sessions.js)
const SAVE_EVERY_MS = 60 * 1000
const MIN_PLAY_SEC = 60

const lower = (s) => String(s || '').toLowerCase()
const norm = (p) => lower(p).replace(/\//g, '\\')

// ── Is it a game? ────────────────────────────────────────────────────────────

// Names many games share: the name alone says nothing, so each run's path is looked up again
// and "not a game" is never remembered for them.
const GENERIC_EXE = /^(game|start|play|launch|launcher|main|client|run|app|application|win64|x64)([-_. ]?(x?64|x?86|32))?\.exe$/i
const isGenericExe = (name) => GENERIC_EXE.test(String(name || ''))

// Programs that make or run games, or draw with the same parts, but aren't one.
const NOT_A_GAME_EXE = /^(unrealeditor|ue4editor|ueditor|unity( hub)?|godot.*|blender|obs(32|64)?|vrserver|vrmonitor|vrcompositor|vrdashboard|steamvr.*|steam|rungameid|retroarch)[-_. ]?.*\.exe$/i
// The launcher, mod tools and patchers in a game's folder: the game itself runs under its own file.
const GAME_TOOL_EXE = /(launcher|loader|installer|patcher|editor|updater|config|settings)[-_. ]?(x?64|x?86|32)?\.exe$/i
const NOT_A_GAME_PATH = /\\(appdata|mods|windows|temp|tmp|\$recycle\.bin|common files|steamvr|node_modules)\\/i

const GRAPHICS = /^(d3d(8|9|10|10_1|10core|11|12)|dxgi|ddraw|opengl32|vulkan-1)\.dll$/i
const PLAY_PARTS = /^(xinput\w*|xaudio2\w*|x3daudio\w*|fmod\w*|bink\w*|mss(32|64)|physx\w*|steam_api(64)?)\.dll$/i

// Pure. `hinted`: the path is in a known games folder. `dlls`: what the exe loads (null when the
// file can't be read, like a protected game). `beside`: file and folder names next to it.
// Graphics parts alone never count outside a games folder: browsers and chat apps load them too.
function gameSigns({ exePath, hinted = false, dlls = null, beside = [] }) {
  const p = norm(exePath)
  const exe = path.win32.basename(p)
  if (!exe.endsWith('.exe') || NOT_A_GAME_EXE.test(exe) || GAME_TOOL_EXE.test(exe) || NOT_A_GAME_PATH.test(p)) return null
  const pc = require('./pcScanner')
  if (pc.isHelperExe(exe) || pc.isLauncherApp(p)) return null
  const names = new Set(beside.map(lower))
  const base = exe.replace(/\.exe$/, '')
  if (names.has('unityplayer.dll') || names.has(`${base}_data`)) return 'unity'
  if (names.has(`${base}.pck`)) return 'godot'
  if (names.has('data.win')) return 'gamemaker'
  if (/-(win64|win32|wingdk)-shipping\.exe$/.test(exe)) return 'unreal'
  if (names.has('steam_api.dll') || names.has('steam_api64.dll') || (dlls || []).some(d => /^steam_api(64)?\.dll$/i.test(d))) return 'steam'
  if (dlls && dlls.some(d => GRAPHICS.test(d)) && dlls.some(d => PLAY_PARTS.test(d))) return 'parts'
  if (!hinted) return null
  // In a games folder: a file that can't be read may be protected, and any game part is enough.
  if (p.includes('\\steamapps\\common\\') || p.includes('\\xboxgames\\')) return 'store'
  if (!dlls || !dlls.length) return 'folder'
  return exeCheck.loadsGameParts(dlls) || exeCheck.engineBeside(exe, beside) ? 'folder' : null
}

// Opened once without blocking first: the antivirus may hold a file back on its first open
// (one program on the maker's PC took 9 s), and that wait must not be the main process's.
async function inspect(exePath, hinted) {
  try {
    const fh = await fs.promises.open(exePath, 'r')
    try { await fh.read(Buffer.alloc(4096), 0, 4096, 0) } finally { await fh.close() }
  } catch {}
  const found = exeCheck.readImports(exePath)
  const beside = await fs.promises.readdir(path.dirname(exePath)).catch(() => [])
  return gameSigns({ exePath, hinted, dlls: found ? found.dlls : null, beside })
}

// ── Plays ────────────────────────────────────────────────────────────────────

// Pure: the game was seen running at `now`. Adds to the last play, or starts one when it was
// away for over three minutes (closed, or the PC slept). `idleSec` is the time since the last
// key, click or controller press, `idleAfter` the AFK setting (0 = off): the first away sight
// takes the whole quiet stretch off, the ones after it only the time since the last sight.
function addSight(plays, { now, since = now, idleSec = 0, idleAfter = 0 }) {
  const out = plays.slice(-MAX_PLAYS)
  let last = out[out.length - 1]
  const started = !last || now - last.e > NEW_PLAY_GAP_MS
  if (started) {
    const s = Math.max(since, last ? last.e + 1 : 0)
    last = { s, e: s, idle: 0 }
    out.push(last)
  } else {
    last = { ...last }
    out[out.length - 1] = last
  }
  const away = idleAfter > 0 && idleSec >= idleAfter
  if (away) {
    const gap = Math.max(0, (now - last.e) / 1000)
    last.idle += last.away ? gap : Math.min(idleSec, (now - last.s) / 1000)
  }
  last.away = away
  last.e = Math.max(last.e, now)
  last.idle = Math.min(Math.round(last.idle), Math.floor((last.e - last.s) / 1000))
  return { plays: out, started }
}

const playSec = (p) => Math.max(0, Math.floor((p.e - p.s) / 1000) - Math.max(0, p.idle || 0))
// Pure: only plays long enough to be a session (MIN_SESSION_SEC).
const realPlays = (plays) => (plays || []).filter(p => playSec(p) >= MIN_PLAY_SEC)

const total = (g) => realPlays(g.plays).reduce((n, p) => n + playSec(p), 0)
const sameFolder = (a, b) => require('./pcScanner').sameGameFolder(a, b)
const dirOf = (g) => path.win32.dirname(g.path)

// Pure: what the card shows. "Not now" hides a game until a play that began after it. Two
// programs in one game's folder are one game: the one played longest speaks for it.
function toAsk(games) {
  const all = games || []
  return all
    .filter(g => !all.some(o => o !== g && sameFolder(dirOf(o), dirOf(g)) &&
      (total(o) > total(g) || (total(o) === total(g) && all.indexOf(o) < all.indexOf(g)))))
    .filter(g => realPlays(g.plays).some(p => p.s > (g.hiddenAt || 0)))
    .map(g => {
      const real = realPlays(g.plays)
      return {
        key: norm(g.path), exe_name: g.exe_name, path: g.path, install_path: path.win32.dirname(g.path),
        plays: real.length, seconds: real.reduce((n, p) => n + playSec(p), 0), last: real[real.length - 1].e,
      }
    })
    .sort((a, b) => b.last - a.last)
}

// Pure: is this Library row the game that was played? The same folder, or with no folder to
// compare, the same file name, unless many games share that name ("game.exe").
function isSameGame(entry, game) {
  if (!entry || !game) return false
  if (game.install_path) return sameFolder(game.install_path, dirOf(entry))
  return !!game.exe_name && lower(entry.exe_name) === lower(game.exe_name) && !isGenericExe(entry.exe_name)
}

// Pure: of the programs played in one game's folder, the one whose plays are the game's: the
// file KoZo watches now, else the one played longest.
function pickEntry(entries, game) {
  return entries.find(e => lower(e.exe_name) === lower(game.exe_name)) ||
    [...entries].sort((a, b) => total(b) - total(a))[0] || null
}

// Pure: the plays as session rows, leaving out any that overlap a session KoZo already has, so
// the same hours never count twice.
function playsToSessions(plays, existing) {
  const spans = (existing || []).map(x => [Date.parse(x.started_at), x.ended_at ? Date.parse(x.ended_at) : Infinity])
  return realPlays(plays)
    .filter(p => !spans.some(([s, e]) => p.s < e && p.e > s))
    .map(p => ({ started_at: new Date(p.s).toISOString(), ended_at: new Date(p.e).toISOString(), duration_seconds: playSec(p), idle_seconds: Math.round(p.idle || 0) }))
}

// ── State ────────────────────────────────────────────────────────────────────

let games = null       // loaded on first use
let never = null
let dirty = false
let savedAt = 0
let askedKeys = ''     // what the card was last told, so it reloads only on a change

const settings = () => require('../db/queries/settings')
function readList(key) {
  try { const v = JSON.parse(settings().getSetting(key) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}
function load() {
  if (games) return
  games = readList(SETTING).filter(g => g && g.path && g.exe_name && Array.isArray(g.plays))
  never = new Set(readList(NEVER_SETTING))
  askedKeys = toAsk(games).map(g => g.key).join('|')   // the card reads the list itself when it opens
}
function save(now = Date.now()) {
  if (!games || !dirty) return
  dirty = false; savedAt = now
  try { settings().setSetting(SETTING, JSON.stringify(games)) } catch (e) { logger.warn('unknownGames: save failed', { message: e.message }) }
}
// Kept within the last minute, so a crash loses at most that.
function saveSoon(now) { dirty = true; if (now - savedAt >= SAVE_EVERY_MS) save(now) }

function broadcast() {
  const { BrowserWindow } = require('electron')
  for (const w of BrowserWindow?.getAllWindows?.() || []) if (!w.isDestroyed()) w.webContents.send('unknown-games:changed')
}
function tellCard() {
  const keys = toAsk(games).map(g => g.key).join('|')
  if (keys === askedKeys) return
  askedKeys = keys
  broadcast()
}

const isNever = (exePath) => { load(); return never.has(norm(exePath)) }

// A scan saw these programs: add the time to the games already known. Returns the names it
// handled, and the games whose play just began (for the overlay message). A shared name is
// left for the caller to look up when its game isn't already mid-play.
function observe({ now, running, idleSec = 0, idleAfter = 0 }) {
  load()
  const handled = new Set()
  const began = []
  let changed = false
  for (const g of games) {
    const exe = lower(g.exe_name)
    if (!running.has(exe)) continue
    const last = g.plays[g.plays.length - 1]
    if (isGenericExe(exe) && !(last && now - last.e <= NEW_PLAY_GAP_MS)) continue
    const r = addSight(g.plays, { now, idleSec, idleAfter })
    g.plays = r.plays
    handled.add(exe)
    changed = true
    if (r.started) began.push(g)
  }
  if (changed) { saveSoon(now); tellCard() }
  return { handled, began }
}

// A program turned out to be a game KoZo doesn't have.
function found(exeName, exePath, since, now = Date.now()) {
  load()
  const key = norm(exePath)
  if (never.has(key)) return null
  let g = games.find(x => norm(x.path) === key)
  if (!g) {
    g = { exe_name: exeName, path: exePath, plays: [], toasts: 0, hiddenAt: 0 }
    games.push(g)
    if (games.length > MAX_GAMES) {
      const lastSeen = (x) => x.plays[x.plays.length - 1]?.e || 0
      const oldest = games.filter(x => x !== g).sort((a, b) => lastSeen(a) - lastSeen(b))[0]
      games.splice(games.indexOf(oldest), 1)
    }
  }
  const r = addSight(g.plays, { now, since })
  g.plays = r.plays
  dirty = true; save(now)
  tellCard()
  return r.started ? g : null
}

// The overlay message for a play that just began: at most three times a game.
function takeToast(g) {
  if (!g || (g.toasts || 0) >= MAX_TOASTS) return null
  g.toasts = (g.toasts || 0) + 1
  dirty = true; save()
  return { exe_name: g.exe_name, install_path: path.win32.dirname(g.path) }
}

// The card's list. A game whose file is gone (uninstalled since) isn't asked about.
async function list() {
  load()
  const out = []
  for (const g of toAsk(games)) {
    try { await fs.promises.access(g.path); out.push(g) } catch {}
  }
  return out
}

function forget(match) {
  load()
  const gone = games.filter(match)
  if (!gone.length) return gone
  games = games.filter(g => !gone.includes(g))
  dirty = true; save(); tellCard()
  return gone
}

// 'later' hides it until it's played again; 'never' = not a game.
function answer(key, what) {
  load()
  const g = games.find(x => norm(x.path) === key)
  if (what === 'later') {
    if (g) { g.hiddenAt = Date.now(); dirty = true; save(); tellCard() }
    return true
  }
  if (what === 'never' && g) neverPath(g.path)
  return true
}
function neverPath(exePath) {
  load()
  never.add(norm(exePath))
  try { settings().setSetting(NEVER_SETTING, JSON.stringify([...never])) } catch {}
  forget(g => norm(g.path) === norm(exePath))
}

// Games that are in the Library now: their plays become sessions. Runs after every way of
// adding a game, and from each scan. Returns the ids that got hours.
function claim(libraryRows) {
  load()
  if (!games.length) return []
  const db = require('../db/database').getDb()
  const rows = libraryRows || db.prepare('SELECT id, name, exe_name, install_path FROM games').all()
  const ids = []
  for (const game of rows) {
    const mine = games.filter(g => isSameGame(g, game))
    if (!mine.length) continue
    const entry = pickEntry(mine, game)
    let n = 0, sec = 0
    try {
      db.transaction(() => {
        const existing = db.prepare('SELECT started_at, ended_at FROM sessions WHERE game_id = ?').all(game.id)
        const add = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, idle_seconds) VALUES (?, ?, ?, ?, ?)')
        const sessions = playsToSessions(entry.plays, existing)
        for (const x of sessions) { add.run(game.id, x.started_at, x.ended_at, x.duration_seconds, x.idle_seconds); sec += x.duration_seconds }
        n = sessions.length
        if (!n) return
        const now = db.prepare('SELECT first_played_at, last_played_at FROM games WHERE id = ?').get(game.id)
        const first = [now.first_played_at, sessions[0].started_at].filter(Boolean).sort((a, b) => Date.parse(a) - Date.parse(b))[0]
        const last = [now.last_played_at, sessions[n - 1].ended_at].filter(Boolean).sort((a, b) => Date.parse(b) - Date.parse(a))[0]
        db.prepare('UPDATE games SET total_playtime_seconds = COALESCE(total_playtime_seconds, 0) + ?, first_played_at = ?, last_played_at = ? WHERE id = ?').run(sec, first, last, game.id)
      })()
    } catch (e) {
      logger.warn(`unknownGames: could not bring in the plays of "${game.name}"`, { message: e.message })
      continue
    }
    forget(g => mine.includes(g))
    if (!n) continue
    ids.push(game.id)
    logger.info(`unknownGames: "${game.name}" got ${n} earlier play(s), ${sec}s`)
  }
  if (ids.length) {
    // Earned before, so no level-up toast for it now.
    try { require('./xpTracker').rebase() } catch {}
    try { require('./autoBackup').markDirty() } catch {}
    try { require('./cloudSync').markDirty() } catch {}
    const { BrowserWindow } = require('electron')
    for (const w of BrowserWindow?.getAllWindows?.() || []) if (!w.isDestroyed()) w.webContents.send('game:updated', ids.length === 1 ? ids[0] : null)
  }
  return ids
}

// Tests start from a clean slate; the next use reads the settings again.
function reset() { games = null; never = null; dirty = false; savedAt = 0; askedKeys = '' }

module.exports = {
  gameSigns, inspect, isGenericExe, addSight, playSec, realPlays, toAsk, isSameGame, pickEntry, playsToSessions,
  observe, found, takeToast, list, answer, neverPath, isNever, claim, save, reset, SETTING, NEVER_SETTING,
}
