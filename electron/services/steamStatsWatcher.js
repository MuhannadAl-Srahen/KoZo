const fs = require('fs')
const path = require('path')
const logger = require('../logger')

// ── Instant Steam achievement detection ───────────────────────────────────────
// The Steam Web API caches GetPlayerAchievements server-side, so a fresh unlock
// can take minutes to appear there. The Steam CLIENT, however, writes the unlock
// to a local stats file within moments:
//   <Steam>\appcache\stats\UserGameStats_<accountid>_<appid>.bin
// This service watches that file during a session and parses it (binary
// KeyValues, see binaryKV.js) together with the schema file in the same folder
// (UserGameStatsSchema_<appid>.bin) to detect newly-unlocked api-names — so the
// overlay/toast fires within ~1-2 seconds of the in-game unlock.
//
// The Web API sync (10s in-session poll + post-session retries) stays untouched
// as reconciliation: it backfills real unlock timestamps and anything the local
// parse missed. If parsing fails (format quirk), we fall back to a Web API
// sync burst instead.

const STEAMID64_BASE = 76561197960265728n

// gameId → { watcher, statsFile, schemaFile, sessionId }
const watchers = new Map()
// gameId → per-game scan debounce timer
const scanDebounce = new Map()

let cachedSteamPath // undefined = not probed, null = not found

function getSteamPath() {
  // KOZO_STEAM_PATH: the tests point KoZo at a pretend Steam folder ('' = no Steam at all), so
  // a test run never reads the real one.
  if (process.env.KOZO_STEAM_PATH != null) return process.env.KOZO_STEAM_PATH || null
  if (cachedSteamPath !== undefined) return cachedSteamPath
  const { execSync } = require('child_process')
  const tryReg = (cmd, valueName) => {
    try {
      // timeout: this also runs on the startup path (main.js cache warm) — a
      // hung reg.exe must fail this probe, never freeze boot.
      const out = execSync(cmd, { encoding: 'utf8', stdio: 'pipe', timeout: 3000 })
      const m = out.match(new RegExp(`${valueName}\\s+REG_SZ\\s+(.+)`, 'i'))
      if (m) {
        const p = m[1].trim().replace(/\//g, '\\')
        if (fs.existsSync(p)) return p
      }
    } catch {}
    return null
  }
  cachedSteamPath =
    tryReg('reg query "HKCU\\Software\\Valve\\Steam" /v SteamPath', 'SteamPath') ||
    tryReg('reg query "HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam" /v InstallPath', 'InstallPath') ||
    (fs.existsSync('C:\\Program Files (x86)\\Steam') ? 'C:\\Program Files (x86)\\Steam' : null)
  if (!cachedSteamPath) logger.debug('steamStatsWatcher: Steam install path not found')
  return cachedSteamPath
}

// The same lookup without blocking, for the start (main.js): as execSync it held KoZo's
// start for about 50 ms. Fills the same answer getSteamPath returns.
function steamPathFromReg(out, valueName) {
  const m = String(out || '').match(new RegExp(`${valueName}\\s+REG_SZ\\s+(.+)`, 'i'))
  if (!m) return null
  const p = m[1].trim().replace(/\//g, '\\')
  return fs.existsSync(p) ? p : null
}
function regQuery(args) {
  return new Promise((resolve) => {
    require('child_process').execFile('reg', args, { encoding: 'utf8', timeout: 3000, windowsHide: true }, (err, out) => resolve(err ? null : out))
  })
}
async function warmSteamPath() {
  if (process.env.KOZO_STEAM_PATH != null) return process.env.KOZO_STEAM_PATH || null
  if (cachedSteamPath !== undefined) return cachedSteamPath
  const found =
    steamPathFromReg(await regQuery(['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath']), 'SteamPath') ||
    steamPathFromReg(await regQuery(['query', 'HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', '/v', 'InstallPath']), 'InstallPath') ||
    (fs.existsSync('C:\\Program Files (x86)\\Steam') ? 'C:\\Program Files (x86)\\Steam' : null)
  if (cachedSteamPath === undefined) cachedSteamPath = found
  return cachedSteamPath
}

// SteamID64 (stored in settings) → account id used in the stats filename.
function getAccountId() {
  try {
    const raw = require('../db/queries/settings').getSetting('steam_user_id')
    if (!raw || !/^\d+$/.test(String(raw).trim())) return null
    const id64 = BigInt(String(raw).trim())
    if (id64 <= STEAMID64_BASE) return null
    return (id64 - STEAMID64_BASE).toString()
  } catch { return null }
}

// Every account on this PC, each with its mode (services/steamAccounts.js). Reading "any
// account's file" in full was tried once and imported 47 Ghost of Tsushima unlocks that belonged
// to the account the game was shared from; reading only the connected account then left every
// game played on another account with no achievements at all. So: an account that is yours
// counts fully, any other account counts only what was unlocked during a KoZo session of that
// game on this PC (steamAccounts.countedUnlocks), which keeps other people's unlocks out.
function statsFilesFor(appid) {
  const steam = module.exports.getSteamPath()
  if (!steam) return null
  const accounts = require('./steamAccounts').accountsForApp(appid)
  if (!accounts.length) return null
  return {
    accounts,
    schemaFile: path.join(steam, 'appcache', 'stats', `UserGameStatsSchema_${appid}.bin`),
  }
}

// Does Steam on this PC hold unlock data for this game, for any account?
function hasLocalStats(appid) {
  const files = statsFilesFor(appid)
  if (!files) return false
  return files.accounts.some(a => [a.statsFile, a.libraryFile].some(f => { try { return !!f && fs.statSync(f).size > 0 } catch { return false } }))
}

// Web API fallback when the local parse fails: sync now, then a short burst —
// the API cache usually clears within a couple of minutes.
const burstScheduled = new Set()
function webApiBurst(gameId) {
  if (burstScheduled.has(gameId)) return
  burstScheduled.add(gameId)
  const run = () => {
    require('./achievementSync').syncPlayerUnlocks(gameId).catch(() => {})
  }
  setImmediate(run)
  for (const sec of [20, 45, 90]) setTimeout(run, sec * 1000)
  setTimeout(() => burstScheduled.delete(gameId), 120 * 1000)
}

// `entry` = { watcher, statsFile, schemaFile, sessionId }. Passed in rather than
// looked up, so a one-shot scan never has to register itself in the shared
// watchers map (that placeholder made a session starting mid-scan skip its real
// live watcher for the whole session — see scanGameOnce).
async function scanGame(gameId, entry) {
  if (!entry) return { added: 0 }
  const gamesQ = require('../db/queries/games')
  const achievementsQ = require('../db/queries/achievements')

  const game = gamesQ.getGame(gameId)
  if (!game) return { added: 0 }

  // Each account's file, and what of it counts (all of it, or only what happened during a
  // session of this game here).
  const accounts = entry.accounts || []
  const sa = require('./steamAccounts')
  let windows = []
  try {
    windows = sa.sessionWindows(require('../db/database').getDb()
      .prepare('SELECT id, started_at, ended_at FROM sessions WHERE game_id = ?').all(gameId))
  } catch {}
  let unlockedSet = null             // lowercase api name -> { t, sessionId }, the earliest per name
  const report = []
  for (const acc of accounts) {
    // The stats file and Steam's Library cache together (steamAccounts.accountEntries): on a
    // rented account in Offline Mode the cache was written when the stats file wasn't.
    const set = sa.accountEntries(acc, entry.schemaFile)
    if (set === null) continue
    if (!unlockedSet) unlockedSet = new Map()
    const counted = sa.countedUnlocks(set, acc.mode, windows)
    report.push({ steamId: acc.steamId, mode: acc.mode, unlocked: set.size, counted: counted.length })
    for (const c of counted) {
      const key = String(c.name).toLowerCase()
      const cur = unlockedSet.get(key)
      if (!cur || (c.t > 0 && (cur.t === 0 || c.t < cur.t))) unlockedSet.set(key, c)
    }
  }
  if (unlockedSet === null) {
    logger.debug(`steamStatsWatcher: local parse unavailable for "${game.name}" — Web API burst fallback`)
    // Only worth a network fallback for a game actually being played (a live
    // watcher). A library-wide sweep must not fire a burst per game — most
    // misses there are simply "you never launched this one on this machine".
    if (entry.watcher) webApiBurst(gameId)
    return { added: 0, fallback: true, accounts: report }
  }

  // Make sure the schema rows exist so api-names can be matched to local rows.
  let localAchs = achievementsQ.listAchievementsForGame(gameId)
  if (!localAchs.length) {
    try { localAchs = await require('./achievementSync').ensureSchema(gameId) } catch {}
  }

  let added = 0
  const newUnlocks = []
  const now = new Date().toISOString()
  for (const ach of localAchs) {
    // unlock_id, not unlocked_at — a recorded unlock whose date Steam never
    // reported has a NULL unlocked_at and is still unlocked.
    if (ach.unlock_id != null) continue
    // Names in any case: the stored one and the file's can differ in capitals.
    const hit = ach.steam_api_name ? unlockedSet.get(String(ach.steam_api_name).toLowerCase()) : null
    if (!hit) continue
    // Steam records the real unlock time in the same file (AchievementTimes),
    // so a locally-detected unlock carries its true date — no need to stamp
    // "now" and hope the Web API corrects it later (it can't, on a private
    // profile). Falls back to now only when the file has no time for that bit.
    const ts = hit.t
    const unlocked_at = ts > 0 ? new Date(ts * 1000).toISOString() : now
    try {
      // addUnlock is INSERT OR IGNORE — 0 inserted means the unlock was already
      // recorded (another sync path beat us to it); no toast, no XP for it.
      // A dated unlock belongs to the session it happened in (or to none): a backlog read
      // when a session starts used to be filed under that session, 59 unlocks in one case.
      const inserted = achievementsQ.addUnlock({
        achievement_id: ach.id,
        session_id: ts > 0 ? (hit.sessionId ?? null) : (entry.sessionId ?? null),
        unlocked_at,
        source: 'steam_stats',
      })
      if (inserted > 0) {
        newUnlocks.push({ ...ach, unlocked_at })
        added++
      }
    } catch {}
  }

  if (added > 0) {
    logger.info(`steamStatsWatcher: ${added} instant unlock(s) for "${game.name}" from local Steam stats`)
    require('./achievementSync').emitNewUnlocks(game, newUnlocks)
  }
  return { added, accounts: report }
}

function scheduleScan(gameId) {
  clearTimeout(scanDebounce.get(gameId))
  scanDebounce.set(gameId, setTimeout(() => {
    scanDebounce.delete(gameId)
    scanGame(gameId, watchers.get(gameId)).catch(e =>
      logger.warn(`steamStatsWatcher: scan failed for game ${gameId}`, { message: e.message }))
  }, 300))
}

/**
 * Start watching the local Steam stats file for one game's session. No-op for
 * cracked games (crackWatcher covers those), foreign launchers, or games
 * without a steam_app_id.
 */
function watchGame(gameId, sessionId) {
  if (watchers.has(gameId)) return
  let game
  try { game = require('../db/queries/games').getGame(gameId) } catch { return }
  if (!game || !game.steam_app_id || game.is_cracked === 1) return
  try {
    if (require('./achievementSync').isForeignLauncher(game)) return
  } catch { return }

  const files = statsFilesFor(game.steam_app_id)
  if (!files) return

  let chokidar
  try { chokidar = require('chokidar') } catch { return }

  let watcher
  try {
    // Watch the exact file (chokidar handles it appearing later). Steam rewrites
    // it atomically on unlock, so awaitWriteFinish avoids reading a half-write.
    // Every account's file: the game may be played on any of them. Each account's Steam
    // Library cache too, which Steam writes on its own schedule (steamAccounts.libraryCacheUnlocks).
    watcher = chokidar.watch(files.accounts.flatMap(a => [a.statsFile, a.libraryFile].filter(Boolean)), {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 250, pollInterval: 100 },
    })
  } catch (e) {
    logger.warn(`steamStatsWatcher: failed to watch for game ${gameId}`, { message: e.message })
    return
  }

  watcher.on('add',    () => scheduleScan(gameId))
  watcher.on('change', () => scheduleScan(gameId))
  watcher.on('error', (e) => logger.debug('steamStatsWatcher: watch error', { message: e.message }))

  watchers.set(gameId, { watcher, ...files, sessionId: sessionId ?? null })
  logger.info(`steamStatsWatcher: watching local Steam stats for "${game.name}"`, { accounts: files.accounts.length })

  // Initial scan — catches unlocks that landed before the watcher started
  // (e.g. earned at the very start of the session, or while KoZo was closed).
  scheduleScan(gameId)
}

function unwatchGame(gameId) {
  const entry = watchers.get(gameId)
  if (!entry) return
  watchers.delete(gameId)
  clearTimeout(scanDebounce.get(gameId))
  scanDebounce.delete(gameId)
  try { entry.watcher?.close() } catch {}
}

function unwatchAll() {
  for (const gameId of [...watchers.keys()]) unwatchGame(gameId)
}

// The accounts or their modes changed: watch the running games again with the new set.
function rewatchActive() {
  for (const [gameId, entry] of [...watchers.entries()]) {
    unwatchGame(gameId)
    watchGame(gameId, entry.sessionId)
  }
}

// ── Library-wide catch-up ────────────────────────────────────────────────────
// Reconcile one game against Steam's local stats files WITHOUT needing a live
// watcher. Two small file reads, no network, and — the important part — no
// dependence on the Steam profile being public. A private profile makes the Web
// API return `private` for every request, which used to mean a Steam game's
// unlocks simply never appeared; this path doesn't care.
async function scanGameOnce(gameId, sessionId = null) {
  const gamesQ = require('../db/queries/games')
  let game
  try { game = gamesQ.getGame(gameId) } catch { return { added: 0 } }
  if (!game || !game.steam_app_id || game.is_cracked === 1) return { added: 0 }
  try {
    if (require('./achievementSync').isForeignLauncher(game)) return { added: 0 }
  } catch { return { added: 0 } }

  const files = statsFilesFor(game.steam_app_id)
  if (!files) return { added: 0 }
  // Never register this one-shot in the shared watchers map: a session starting
  // while it awaits (ensureSchema is a network fetch) would see the map entry,
  // skip attaching the real live watcher, and then lose it again when this call
  // cleaned up — leaving that whole session with no instant unlock detection.
  return await scanGame(gameId, watchers.get(gameId) || { watcher: null, ...files, sessionId })
}

/**
 * Sweep every Steam game in the library against the local stats files. Run at
 * startup (deferred until nothing is playing) so unlocks earned while KoZo was
 * closed show up on their own. Cheap: a couple of small reads per game, and it
 * bails immediately if Steam or the account id can't be resolved.
 */
async function scanAllSteamGames({ quiet = false } = {}) {
  if (!module.exports.getSteamPath()) {
    logger.debug('steamStatsWatcher: no Steam path, skipping library sweep')
    return { totalAdded: 0, gamesScanned: 0 }
  }
  let games = []
  try {
    games = require('../db/database').getDb()
      .prepare('SELECT id, steam_app_id FROM games WHERE steam_app_id IS NOT NULL AND IFNULL(is_cracked,0) != 1')
      .all()
  } catch { return { totalAdded: 0, gamesScanned: 0 } }

  let totalAdded = 0
  // quiet: after the user says which account is theirs, a backlog comes in. No toasts for it.
  const sync = quiet ? require('./achievementSync') : null
  // scanGameOnce only waits when a game has no achievement list yet, so without this the whole
  // library was read in one go, the window held still for it (part of the freeze at each start).
  const breathe = require('../lib/yieldEvery').yieldEvery()
  for (const g of games) {
    const hush = quiet && !watchers.has(g.id)
    if (hush) sync.silenceGame(g.id)
    // The game's files read once without waiting first, so the read below (which holds the main
    // process) finds them in memory: right after Windows starts the disk is slow (440 ms for
    // this sweep in a player's log, issue #55; 3 to 16 ms a game once warm).
    try {
      const files = statsFilesFor(g.steam_app_id)
      if (files) await Promise.all([files.schemaFile, ...files.accounts.flatMap(a => [a.statsFile, a.libraryFile])].filter(Boolean).map(f => fs.promises.readFile(f).catch(() => null)))
    } catch {}
    try { totalAdded += (await scanGameOnce(g.id))?.added || 0 } catch {}
    finally { if (hush) sync.unsilenceGame(g.id) }
    await breathe()
  }
  if (totalAdded > 0) {
    logger.info(`steamStatsWatcher: library sweep recorded ${totalAdded} unlock(s) from local Steam stats`)
  }
  return { totalAdded, gamesScanned: games.length }
}

// ── Unlocks Steam writes while no game is running ────────────────────────────
// Steam doesn't always write an unlock while the game runs. An EA game's reach Steam through EA
// later (Need for Speed Heat: an unlock written at 12:08, KoZo's last session of it ended at
// 9:25), Offline Mode sends them once Steam is online, and another PC's come down when Steam
// refreshes the account's stats. KoZo only read the files at its start and at a session of that
// game, so such an unlock waited for one of those. Now the folders themselves are watched (one
// handle each, no polling) and a changed file is read at once; while another game runs, after it.
const bg = { watchers: new Map(), sigs: new Map(), timers: new Map(), recheck: null }

// The app id a file in Steam's stats folder ('stats') or an account's Library cache ('library')
// is about, or null for any other file.
function appidFromSteamFile(kind, name) {
  const s = String(name || '')
  const m = kind === 'stats' ? /^UserGameStats_\d+_(\d+)\.bin$/i.exec(s) : /^(\d+)\.json$/i.exec(s)
  return m ? Number(m[1]) : null
}

function backgroundDirs(steam, accounts) {
  const out = [{ dir: path.join(steam, 'appcache', 'stats'), kind: 'stats' }]
  for (const d of accounts) {
    if (d.isDirectory() && /^\d+$/.test(d.name) && d.name !== '0') {
      out.push({ dir: path.join(steam, 'userdata', d.name, 'config', 'librarycache'), kind: 'library' })
    }
  }
  return out
}
function accountDirs(steam) {
  try { return fs.readdirSync(path.join(steam, 'userdata'), { withFileTypes: true }) } catch { return [] }
}
// Every 30 minutes, without waiting for the disk: one look held KoZo still for 3 s on a busy one.
async function recheckBackground(steam) {
  const accounts = await fs.promises.readdir(path.join(steam, 'userdata'), { withFileTypes: true }).catch(() => [])
  if (bg.recheck) armBackground(steam, accounts)   // stopped meanwhile: nothing to watch
}

function scanAppInBackground(appid) {
  let row
  try {
    row = require('../db/database').getDb()
      .prepare('SELECT id FROM games WHERE steam_app_id = ? AND IFNULL(is_cracked,0) != 1').get(appid)
  } catch { return }
  // Not in the Library, or being played: its session's own watcher reads it.
  if (!row || watchers.has(row.id)) return
  const run = () => { scanGameOnce(row.id).catch(() => {}) }
  try { require('./processWatcher').runWhenIdle(`steamStatsBg:${row.id}`, run) } catch { run() }
}

function onSteamFile(dir, kind, name) {
  const appid = appidFromSteamFile(kind, name)
  if (!appid) return
  const file = path.join(dir, String(name))
  // Windows reports a file being read as a change too (KoZo reads these itself): only a new
  // time or size counts.
  let st
  try { st = fs.statSync(file) } catch { return }
  const sig = `${st.mtimeMs}:${st.size}`
  if (bg.sigs.get(file) === sig) return
  bg.sigs.set(file, sig)
  // Steam writes the stats file and the Library cache close together: one read for both.
  clearTimeout(bg.timers.get(appid))
  bg.timers.set(appid, setTimeout(() => { bg.timers.delete(appid); scanAppInBackground(appid) }, 2000))
}

function armBackground(steam, accounts = accountDirs(steam)) {
  for (const { dir, kind } of backgroundDirs(steam, accounts)) {
    if (bg.watchers.has(dir)) continue
    try {
      const w = fs.watch(dir, { persistent: false }, (_event, name) => { if (name) onSteamFile(dir, kind, name) })
      // The folder went away (Steam cleared its cache): the next check watches it again.
      w.on('error', () => { try { w.close() } catch {} bg.watchers.delete(dir) })
      bg.watchers.set(dir, w)
    } catch {}   // not there yet (an account with no Library cache): the next check tries again
  }
}

function startBackground() {
  stopBackground()
  const steam = module.exports.getSteamPath()
  if (!steam) return
  armBackground(steam)
  // A new account signed in, or a folder Steam made again.
  bg.recheck = setInterval(() => { recheckBackground(steam).catch(() => {}) }, 30 * 60 * 1000)
  bg.recheck.unref?.()
  logger.info('steamStatsWatcher: watching Steam\'s stats folders for unlocks written outside a session', { folders: bg.watchers.size })
}

// For a test that failed: what the folder watch holds (folders watched, reads waiting, the
// last change seen for `file`).
function backgroundState(file = null) {
  return {
    watching: [...bg.watchers.keys()].map(d => d.split(/[\\/]/).slice(-2).join('/')),
    waiting: [...bg.timers.keys()],
    seen: file ? bg.sigs.get(file) || null : null,
  }
}

function stopBackground() {
  clearInterval(bg.recheck)
  bg.recheck = null
  for (const w of bg.watchers.values()) { try { w.close() } catch {} }
  bg.watchers.clear()
  for (const t of bg.timers.values()) clearTimeout(t)
  bg.timers.clear()
}

// Read the logged-in Steam account (SteamID64 + persona name) from Steam's
// local loginusers.vdf — picks the MostRecent account, falling back to the
// newest Timestamp. Used for silent auto-setup so nobody types their ID.
function detectLoggedInUser() {
  const steamPath = module.exports.getSteamPath()
  if (!steamPath) return { error: 'steam_not_found' }
  const vdfPath = path.join(steamPath, 'config', 'loginusers.vdf')
  if (!fs.existsSync(vdfPath)) return { error: 'no_users' }
  try {
    const raw = fs.readFileSync(vdfPath, 'utf8')
    const users = []
    for (const m of raw.matchAll(/"(7656\d{13})"\s*\{([^}]*)\}/g)) {
      const body = m[2]
      users.push({
        steamId: m[1],
        personaName: body.match(/"PersonaName"\s*"([^"]*)"/i)?.[1] || '',
        mostRecent: /"MostRecent"\s*"1"/i.test(body),
        timestamp: parseInt(body.match(/"Timestamp"\s*"(\d+)"/i)?.[1] || '0', 10),
      })
    }
    if (!users.length) return { error: 'no_users' }
    // Several accounts: which one is the user's can't be told from here. The last one signed
    // in may be a shared account (that is how a shared account once became "yours"), so the
    // caller gets the list and asks.
    const accounts = users.slice().sort((a, b) => b.timestamp - a.timestamp)
      .map(u => ({ steamId: u.steamId, personaName: u.personaName }))
    if (users.length > 1) return { accounts }
    return { steamId: users[0].steamId, personaName: users[0].personaName, accounts }
  } catch (e) {
    logger.warn('detectLoggedInUser failed', { message: e.message })
    return { error: 'parse_failed' }
  }
}

// True while this game's local stats files are watched (unlocks arrive instantly).
function isWatching(gameId) { return watchers.has(gameId) }

module.exports = {
  isWatching,
  watchGame, unwatchGame, unwatchAll, rewatchActive, scanGame, scanGameOnce, scanAllSteamGames, backgroundState,
  getSteamPath, warmSteamPath, detectLoggedInUser, hasLocalStats, statsFilesFor,
  startBackground, stopBackground,
  // pure, for scripts/test-parsers.js
  appidFromSteamFile,
}
