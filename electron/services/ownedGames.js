'use strict'
// Games you already have, so Discounts never offers them (the maker: "if I have bought a game then
// no need to show it on the discount page cuz I already buy it"). Before, only games in KoZo's
// Library counted, so a game bought on Steam and never added to KoZo kept showing on sale.
//
// Yours, for Discounts (`ownedSet`, synchronous: memory and one small query):
//  - every Library game with a Steam id ('library'), a no-launcher copy too, as before;
//  - every game on a Steam account counted as Mine ('steam', steamAccounts.modeOf: a shared or
//    rented account never counts, its games aren't yours). With a Steam key, Steam's whole list
//    (GetOwnedGames, kept a day in userData/steam-owned.json). Without one, Steam's own files on
//    this PC, no network: the games installed whose manifest names that account as the owner
//    (appmanifest_<appid>.acf "LastOwner", the lender for a family-shared game, so a borrowed game
//    stays out), and the games that account has played (localconfig.vdf "Playtime" over 0, except
//    one installed under another owner), and every game in that account's Steam Library cache
//    (userdata\<account>\config\librarycache\<appid>.json: Steam writes one per game in your
//    Steam Library, owned, claimed free or family-shared; none for a wishlisted or unreleased
//    game, checked on the maker's 17 Upcoming rows). Steam's public games page was the keyless way, but since
//    2026 it sends anyone not signed in to /login and holds no list (checked 2026-12-21);
//  - games marked "I own this" on Discounts ('marked', setting `deals_owned`), for a game bought
//    where KoZo can't see it (a key, another store). Undone with "I don't own this".

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const FRESH_MS = 24 * 3600 * 1000      // an account's list from Steam's website
const RETRY_MS = 3 * 3600 * 1000       // after Steam said nothing (private, offline)

function settingsQ() { return require('../db/queries/settings') }

// ── Pure ─────────────────────────────────────────────────────────────────────
// The games an account has played, from its localconfig.vdf: the numeric blocks straight under
// UserLocalConfigStore > Software > Valve > Steam > apps whose own Playtime is over 0. The same
// ids show up as keys in other lists of the file, which don't count.
function playedApps(text) {
  const t = String(text || '')
  const token = /"((?:[^"\\]|\\.)*)"|([{}])/g
  const stack = []
  const out = new Set()
  let key = null
  for (let k; (k = token.exec(t));) {
    if (k[2] === '{') { stack.push((key ?? '').toLowerCase()); key = null; continue }
    if (k[2] === '}') { stack.pop(); key = null; continue }
    if (key == null) { key = k[1]; continue }
    // key + value, inside stack
    const n = stack.length
    if (n === 6 && key.toLowerCase() === 'playtime' && Number(k[1]) > 0 && /^\d+$/.test(stack[5]) &&
        stack[1] === 'software' && stack[2] === 'valve' && stack[3] === 'steam' && stack[4] === 'apps') {
      out.add(Number(stack[5]))
    }
    key = null
  }
  return [...out]
}

// Pure: the app ids in a librarycache folder listing ("1971870.json").
function cacheApps(names) {
  return [...new Set((names || []).map(n => /^(\d+)\.json$/i.exec(n)?.[1]).filter(Boolean).map(Number))]
}

// Pure: { appid, owner } from a Steam app manifest, owner = the SteamID64 whose license it uses.
function manifestOwner(text) {
  const t = String(text || '')
  const appid = Number(t.match(/"appid"\s*"(\d+)"/i)?.[1]) || 0
  const owner = t.match(/"LastOwner"\s*"(\d+)"/i)?.[1] || ''
  return appid && owner && owner !== '0' ? { appid, owner } : null
}

// Pure: the "I own this" list from its setting.
function markedFrom(raw) {
  try {
    const list = JSON.parse(raw || '[]')
    return Array.isArray(list) ? [...new Set(list.map(Number).filter(n => n > 0))] : []
  } catch { return [] }
}

// ── State ────────────────────────────────────────────────────────────────────
let disk = null   // { accounts: { steamId: { at, ids, how } }, installed: { steamId: ids } }
function file() { return path.join(require('electron').app.getPath('userData'), 'steam-owned.json') }
function load() {
  if (disk) return disk
  try { disk = JSON.parse(fs.readFileSync(file(), 'utf8')) } catch {}
  if (!disk || typeof disk !== 'object') disk = {}
  disk.accounts = disk.accounts || {}
  disk.installed = disk.installed || {}
  return disk
}
function save() {
  fs.promises.writeFile(file(), JSON.stringify(disk)).catch(() => {})
}

// The Steam accounts on this PC (and the connected one) that count as yours.
function mineAccounts() {
  try {
    const sa = require('./steamAccounts')
    const ids = new Set(sa.knownAccounts().map(a => a.steamId).filter(Boolean))
    const connected = String(settingsQ().getSetting('steam_user_id') || '').trim()
    if (connected) ids.add(connected)
    return [...ids].filter(id => sa.modeOf(id, Math.max(1, ids.size)) === 'mine')
  } catch { return [] }
}

function marked() { return markedFrom(settingsQ().getSetting('deals_owned')) }

function libraryIds() {
  return require('../db/database').getDb()
    .prepare('SELECT DISTINCT steam_app_id AS id FROM games WHERE steam_app_id IS NOT NULL').all().map(r => Number(r.id))
}

// One account's games: Steam's own list when the key read one (exact), else this PC's files.
// "Played" can't tell a free weekend from a purchase, so it only stands in when there's no list.
function accountGames(d, steamId) {
  const web = d.accounts[steamId]?.ids || []
  return web.length ? web : (d.installed[steamId] || [])
}

// Every Steam id you have: Library, Mine accounts (as last read), "I own this".
function ownedSet() {
  const out = new Set(libraryIds())
  const d = load()
  for (const id of mineAccounts()) for (const a of accountGames(d, id)) out.add(Number(a))
  for (const a of marked()) out.add(a)
  return out
}

// How a game is yours, for the Discounts window's words: 'library' | 'steam' | 'marked' | null.
function ownedHow(appid) {
  const id = Number(appid)
  if (libraryIds().includes(id)) return 'library'
  const d = load()
  for (const s of mineAccounts()) if (accountGames(d, s).includes(id)) return 'steam'
  if (marked().includes(id)) return 'marked'
  return null
}

function setMarked(appid, owned) {
  const id = Number(appid)
  if (!(id > 0)) return marked()
  const list = new Set(marked())
  if (owned) list.add(id); else list.delete(id)
  settingsQ().setSetting('deals_owned', JSON.stringify([...list]))
  try { require('./autoBackup').markDirty() } catch {}
  changed()
  return [...list]
}

function changed() {
  try { require('./deals').listChanged() } catch {}
}

// ── Asking Steam ─────────────────────────────────────────────────────────────
// Steam's whole list for an account, with the saved key. [] without one (or a private profile).
async function webList(steamId) {
  const key = String(settingsQ().getSetting('steam_api_key') || '').trim()
  if (!key) return []
  const games = await require('./steamApi').getOwnedGames(key, steamId).catch(() => [])
  return games.map(g => Number(g.appid)).filter(n => n > 0)
}

// The games an account played on this PC (localconfig.vdf), [] when there's no such file.
async function playedOnPc(steamId) {
  let steam = null
  try { steam = require('./steamStatsWatcher').getSteamPath() } catch {}
  if (!steam) return []
  const accountId = require('./steamAccounts').accountIdOf(steamId)
  try { return playedApps(await fs.promises.readFile(path.join(steam, 'userdata', String(accountId), 'config', 'localconfig.vdf'), 'utf8')) }
  catch { return [] }
}

// The games in an account's Steam Library, from Steam's cache of its Library pages.
async function inSteamLibrary(steamId) {
  let steam = null
  try { steam = require('./steamStatsWatcher').getSteamPath() } catch {}
  if (!steam) return []
  const accountId = require('./steamAccounts').accountIdOf(steamId)
  try { return cacheApps(await fs.promises.readdir(path.join(steam, 'userdata', String(accountId), 'config', 'librarycache'))) }
  catch { return [] }
}

// Pure: one account's games from this PC's files. `installed` = { owner: [appid] } from the
// manifests, `played` = what the account played. A played game installed under someone else's
// license (family sharing) is theirs.
function localOwned(steamId, installed, played) {
  const mine = new Set((installed[steamId] || []).map(Number))
  const others = new Set(Object.entries(installed).filter(([o]) => o !== steamId).flatMap(([, ids]) => ids.map(Number)))
  for (const id of played || []) if (!others.has(Number(id)) || mine.has(Number(id))) mine.add(Number(id))
  return [...mine]
}

// The installed Steam games, by owner, from their manifests. A couple of small reads per game.
async function installedByOwner() {
  const out = {}
  let libs = []
  try { libs = require('./installCheck').steamLibraries() } catch {}
  for (const lib of libs) {
    const dir = path.join(lib, 'steamapps')
    let names = []
    try { names = (await fs.promises.readdir(dir)).filter(n => /^appmanifest_\d+\.acf$/i.test(n)) } catch { continue }
    for (const n of names) {
      try {
        const m = manifestOwner(await fs.promises.readFile(path.join(dir, n), 'utf8'))
        if (m) (out[m.owner] = out[m.owner] || []).push(m.appid)
      } catch {}
    }
  }
  return out
}

let running = null
// Read again what's due: this PC's Steam files every time (no network), Steam's list once a day
// per account when there is a key. Never during a game, never in a test run. Tells Discounts when
// something changed.
function refresh({ force = false } = {}) {
  if (running) return running
  if (process.env.KOZO_SMOKE) return Promise.resolve(false)
  running = (async () => {
    const d = load()
    const before = JSON.stringify([d.accounts, d.installed])
    const mine = mineAccounts()
    try {
      const inst = await installedByOwner()
      const local = {}
      // Mortal Kombat 1, bought on the maker's account but never installed or played on this PC,
      // stayed on sale in Discounts: Steam had refused the saved key since 2026-12-19 (401), so
      // the account's list never came, and the files knew nothing of it. Its Library cache did.
      for (const id of mine) local[id] = [...new Set([...localOwned(id, inst, await playedOnPc(id)), ...await inSteamLibrary(id)])]
      d.installed = local
    } catch {}
    for (const id of mine) {
      const had = d.accounts[id]
      const due = !had || Date.now() - had.at > (had.ids?.length ? FRESH_MS : RETRY_MS)
      if (!force && !due) continue
      try {
        const ids = await webList(id)
        // An empty answer (no key, a private profile, Steam down) never wipes a list read before.
        d.accounts[id] = ids.length ? { at: Date.now(), ids } : { ...(had || { ids: [] }), at: Date.now() }
        if (ids.length) logger.info('ownedGames: read the games on a Steam account', { games: ids.length })
      } catch (e) {
        logger.warn('ownedGames: no answer from Steam', { message: e.message })
      }
    }
    const now = JSON.stringify([d.accounts, d.installed])
    if (now !== before) { save(); changed() }
    return now !== before
  })().finally(() => { running = null })
  return running
}

// After a while, through runWhenIdle: Discounts asks for it each time it's asked for deals, and
// this PC's files are read again 5 minutes apart at most (Steam's list keeps its day).
const LOCAL_MS = 5 * 60 * 1000
let lastAsked = 0
function refreshWhenIdle() {
  if (Date.now() - lastAsked < LOCAL_MS) return
  lastAsked = Date.now()
  try { require('./processWatcher').runWhenIdle('ownedGames', () => refresh().catch(() => {})) }
  catch { refresh().catch(() => {}) }
}

module.exports = { ownedSet, ownedHow, setMarked, marked, refresh, refreshWhenIdle, playedApps, manifestOwner, markedFrom, localOwned, cacheApps, mineAccounts }
