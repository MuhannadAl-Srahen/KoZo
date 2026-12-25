'use strict'

// Where games REALLY keep their saves: the Ludusavi manifest
// (github.com/mtkennerly/ludusavi-manifest), a community list built from
// PCGamingWiki covering thousands of games. The 17 MB YAML is downloaded at
// most once a week (in the background, when idle), reduced to the Windows
// save paths only and kept as userData/save-manifest.json.
//
// pathsFor(game) expands the manifest's placeholders (<base>, <winAppData>,
// <storeUserId>, ...) and globs, and returns the save files/folders that exist
// on this PC. saveFinder puts these first; name guessing is only a fallback.

const fs   = require('fs')
const path = require('path')
const os   = require('os')
const logger = require('../logger')
const { compactManifest, reduceInWorker } = require('./manifestWorker')

const URL = 'https://raw.githubusercontent.com/mtkennerly/ludusavi-manifest/master/data/manifest.yaml'
const REFRESH_MS = 7 * 86400000

let index = null   // { bySteam: Map, byName: Map }

function userDataPath(...p) {
  const { app } = require('electron')
  return path.join(app.getPath('userData'), ...p)
}

const EDITION_RE = /\b(goty|game of the year|definitive|remastered|remaster|complete|enhanced|deluxe|ultimate|gold|directors? cut|anniversary|edition|hd)\b/g
function normName(s) {
  return String(s || '').toLowerCase().replace(/[™®©]/g, '').replace(/[^a-z0-9]+/g, '')
}
function normLoose(s) {
  return normName(String(s || '').toLowerCase().replace(/[™®©]/g, '').replace(EDITION_RE, ' '))
}

function buildIndex(games) {
  const bySteam = new Map(), byName = new Map(), byLoose = new Map()
  for (const g of games) {
    for (const id of g.s) bySteam.set(id, g)
    byName.set(normName(g.n), g)
    if (!byLoose.has(normLoose(g.n))) byLoose.set(normLoose(g.n), g)
  }
  return { bySteam, byName, byLoose, count: games.length }
}

function load() {
  if (index) return index
  try {
    const data = JSON.parse(fs.readFileSync(userDataPath('save-manifest.json'), 'utf8'))
    index = buildIndex(data.games || [])
  } catch { index = null }
  return index
}

// The same without making the main process wait for the disk: read at every start by the
// weekly check (saveVaultStartup: save manifest, 0.4 to 0.5 s in the maker's logs, issue #55).
async function loadAsync() {
  if (index) return index
  const text = await fs.promises.readFile(userDataPath('save-manifest.json'), 'utf8').catch(() => null)
  if (index || !text) return index
  try { index = buildIndex(JSON.parse(text).games || []) } catch { index = null }
  return index
}

function status() {
  const settings = require('../db/queries/settings')
  const idx = load()
  return { games: idx?.count || 0, updatedAt: settings.getSetting('save_manifest_at') || null }
}

// Download + reduce, to a file and then a game at a time (manifestWorker.js): the whole list in
// memory, as text and as objects, doubled KoZo's memory on its first start.
async function refresh({ force = false } = {}) {
  const settings = require('../db/queries/settings')
  const last = Date.parse(settings.getSetting('save_manifest_at') || '') || 0
  if (!force && Date.now() - last < REFRESH_MS && await loadAsync()) return status()
  const axios = require('../lib/axios')
  const file = userDataPath('save-manifest.yaml.part')
  let games, skipped
  try {
    const res = await axios.get(URL, { responseType: 'stream', timeout: 180000 })
    await require('stream/promises').pipeline(res.data, fs.createWriteStream(file))
    ;({ games, skipped } = await reduceInWorker(file))
  } finally { await fs.promises.rm(file, { force: true }).catch(() => {}) }
  // A list that came out nearly empty is a changed format or a broken download: keep the old one.
  if (games.length < 1000) throw new Error(`only ${games.length} games could be read`)
  fs.writeFileSync(userDataPath('save-manifest.json'), JSON.stringify({ games }))
  index = buildIndex(games)
  settings.setSetting('save_manifest_at', new Date().toISOString())
  logger.info(`saveManifest: ${games.length} games with known save locations${skipped ? `, ${skipped} unreadable` : ''}`)
  return status()
}

function entryFor(game) {
  const idx = load()
  if (!idx) return null
  const ids = [game.steam_app_id, game.manual_appid].filter(Boolean).map(Number)
  for (const id of ids) if (idx.bySteam.has(id)) return idx.bySteam.get(id)
  return idx.byName.get(normName(game.name)) || idx.byLoose.get(normLoose(game.name)) || null
}

// The Steam library root of an install path (…\steamapps\common\Game → …).
function libraryRoot(installPath) {
  if (!installPath) return null
  const m = /^(.*?)[\\/]steamapps[\\/]common[\\/]/i.exec(installPath + path.sep)
  return m ? m[1] : path.dirname(installPath)
}

// The folders that can be the game's own ("<base>"): where its exe is, then each one above it up
// to the game's top folder. The save list means the top one, and the exe is often deeper: the
// maker's Phantom Blade Zero starts from PBZ\steam and saves in PBZ\ProjectPBZ\Saved, so 42
// hours were never backed up. Above an Unreal project only when Engine sits there: without it the
// project is the game, and the folder above holds every other game. Pure but for that look.
const EXE_DIR = /^(bin|bin32|bin64|binaries|x64|x86|win64|win32|winx64|wingdk|retail|release)$/i
function gameBases(installPath, isThere = fs.existsSync) {
  if (!installPath) return []
  const w = path.win32
  let dir = w.resolve(String(installPath))
  const out = [dir]
  const store = /^(.*?[\\/](?:steamapps[\\/]common|XboxGames)[\\/][^\\/]+)/i.exec(dir)
  const up = () => { dir = w.dirname(dir); out.push(dir) }
  if (store) { while (dir.length > store[1].length) up(); return out }
  while (EXE_DIR.test(w.basename(dir)) && w.dirname(w.dirname(dir)) !== w.dirname(dir)) {
    const platform = /^(win64|win32|winx64|wingdk)$/i.test(w.basename(dir)) && /^binaries$/i.test(w.basename(w.dirname(dir)))
    up()
    // Unreal's <game>\<Project>\Binaries\Win64: the game is above the project.
    if (platform) { up(); if (isThere(w.join(w.dirname(dir), 'Engine'))) up(); break }
  }
  return out
}

// Placeholder values for one game on this PC.
function placeholders(game, entry) {
  const home = os.homedir()
  let docs = path.join(home, 'Documents')
  try { docs = require('electron').app.getPath('documents') } catch {}
  let steam = null
  try { steam = require('./steamStatsWatcher').getSteamPath() } catch {}
  return {
    '<base>': game.install_path || null,
    '<root>': libraryRoot(game.install_path),
    '<steamRoot>': steam,
    '<game>': entry?.i?.[0] || (game.install_path ? path.basename(game.install_path) : game.name),
    '<home>': home,
    '<winAppData>': process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
    '<winLocalAppData>': process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    '<winLocalAppDataLow>': path.join(home, 'AppData', 'LocalLow'),
    '<winDocuments>': docs,
    '<winPublic>': process.env.PUBLIC || 'C:\\Users\\Public',
    '<winProgramData>': process.env.ProgramData || 'C:\\ProgramData',
    '<winDir>': process.env.windir || 'C:\\Windows',
    '<storeUserId>': '*',
    '<storeGameId>': game.steam_app_id ? String(game.steam_app_id) : '*',
    '<osUserName>': os.userInfo().username,
  }
}

// Fill the placeholders in; null when one has no value here. Pure.
function fillPattern(pattern, ph) {
  // Steam Cloud folders live under the Steam install, not the game's library.
  let p = pattern.startsWith('<root>/userdata/') ? pattern.replace('<root>', '<steamRoot>') : pattern
  let missing = false
  p = p.replace(/<[A-Za-z]+>/g, (k) => {
    if (!(k in ph)) { missing = true; return k }
    if (ph[k] == null) { missing = true; return k }
    return ph[k]
  })
  return missing ? null : p.replace(/\//g, path.sep)
}

// Expand * and ** against the disk; returns existing paths.
function expandGlob(pattern, limit = 200) {
  const parts = pattern.split(/[\\/]+/)
  const out = []
  const isGlob = (s) => /[*?]/.test(s)
  const rx = (s) => new RegExp('^' + s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i')
  function walk(base, i) {
    if (out.length >= limit) return
    if (i === parts.length) { if (fs.existsSync(base)) out.push(base); return }
    const seg = parts[i]
    if (seg === '**') {
      walk(base, i + 1)
      let entries = []
      try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { return }
      for (const e of entries) if (e.isDirectory()) walkDeep(path.join(base, e.name), i, 1)
      return
    }
    if (!isGlob(seg)) { walk(i === 0 ? seg + path.sep : path.join(base, seg), i + 1); return }
    let entries = []
    try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch { return }
    const r = rx(seg)
    for (const e of entries) if (r.test(e.name)) walk(path.join(base, e.name), i + 1)
  }
  function walkDeep(dir, i, depth) {
    if (depth > 5) return
    walk(dir, i + 1)
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) if (e.isDirectory()) walkDeep(path.join(dir, e.name), i, depth + 1)
  }
  walk('', 0)
  return out
}

// The game's known save files/folders that exist here. A file match inside a
// matched folder is dropped (the folder covers it). [] when the manifest
// doesn't know the game (or isn't downloaded yet).
function pathsFor(game) {
  const entry = entryFor(game)
  if (!entry) return []
  const ph = placeholders(game, entry)
  const found = new Set()
  const bases = gameBases(game.install_path)
  for (const pat of entry.f) {
    for (const base of pat.includes('<base>') && bases.length ? bases : [ph['<base>']]) {
      const filled = fillPattern(pat, { ...ph, '<base>': base })
      if (!filled) continue
      for (const p of expandGlob(filled)) found.add(path.resolve(p))
    }
  }
  const list = [...found]
  const dirs = list.filter(p => { try { return fs.statSync(p).isDirectory() } catch { return false } })
  const inside = (p) => dirs.some(d => d !== p && p.toLowerCase().startsWith(d.toLowerCase() + path.sep))
  // Many loose files in one folder: back up that folder instead.
  const files = list.filter(p => !dirs.includes(p) && !inside(p))
  const byParent = new Map()
  for (const f of files) { const d = path.dirname(f); byParent.set(d, (byParent.get(d) || 0) + 1) }
  const result = dirs.filter(d => !inside(d))
  // But never the game's own folder, or one many programs share: 682 games in the list keep
  // loose saves right beside the game, and three of them brought the whole game along.
  const wide = new Set([...bases, ...Object.entries(ph).filter(([k, v]) => v && /^<(root|home|win\w+)>$/.test(k)).map(([, v]) => v),
    path.join(ph['<winDocuments>'], 'My Games'), path.join(ph['<home>'], 'Saved Games'), path.join(ph['<winPublic>'], 'Documents')].map(p => path.resolve(p).toLowerCase()))
  for (const f of files) {
    const d = path.dirname(f)
    if (byParent.get(d) >= 3 && !wide.has(d.toLowerCase())) { if (!result.includes(d)) result.push(d) }
    else result.push(f)
  }
  return result.map(p => ({ path: p, name: entry.n }))
}

// In the tray (lib/trayMemory.js): 12,800 games' save places. Read again (about 50 ms, or
// loadAsync) when a game's saves are looked for.
function dropMemory() { index = null; return true }

module.exports = { gameBases, dropMemory, refresh, status, pathsFor, entryFor, compactManifest, fillPattern, normName }
