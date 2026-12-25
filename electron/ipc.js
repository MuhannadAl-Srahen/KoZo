const { ipcMain, shell, dialog, BrowserWindow } = require('electron')
const path = require('path')
const gamesQ = require('./db/queries/games')
const sessionsQ = require('./db/queries/sessions')
const achievementsQ = require('./db/queries/achievements')
const gameListQ = require('./db/queries/gameList')
const settingsQ = require('./db/queries/settings')
const logger = require('./logger')

function ok(data) { return { ok: true, data } }
function fail(err) {
  // An answer meant for the user ("already in your list", a dismissed admin prompt) isn't
  // a fault: it was logged at ERROR with a stack trace, which buried real errors.
  if (err?.expected) logger.info('IPC: ' + err.message)
  else logger.error('IPC error', { message: err.message, stack: err.stack })
  return { ok: false, error: err.message }
}
// An Error the user is meant to read, logged as info (see fail).
function userError(message) { const e = new Error(message); e.expected = true; return e }

// Flag the dataset as changed so auto-backup (if enabled) writes a fresh copy, and the
// phone gets the change (services/cloudSync.js; nothing happens when not signed in).
function bk() {
  try { require('./services/autoBackup').markDirty() } catch {}
  try { require('./services/cloudSync').markDirty() } catch {}
  try { require('./services/gameTags').soon() } catch {}   // a new game has no tags yet
}

// Send an event to EVERY open renderer. Using getAllWindows()[0] alone was unsafe:
// after the app minimizes to tray and the window is recreated, [0] can be the
// overlay window, so the main window never received game:updated (favorites/edits
// then only refreshed after switching tabs). Broadcast to all to be safe.
function broadcast(channel, payload) {
  try {
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(channel, payload)
    }
  } catch {}
}

// SQL predicate for games whose install status is MANAGED BY STEAM. A game must
// have a steam_app_id, not be cracked, AND not belong to a foreign launcher —
// Every handler is also kept by name, so a change made on the phone (services/cloudSync.js)
// runs through exactly the code the PC's own buttons use: same checks, same side effects.
const handlers = new Map()
// Freeze watchdog (the maker saw "KoZo (Not Responding)" on a game page, and nothing on the
// page's own requests took over 15 ms when measured): when the main process stalls over a
// second, the log says for how long and which requests had just come in, so the next one
// names its cause. A 250 ms timer costs nothing measurable.
// It logs a stall over 300 ms (a player saw KoZo drop to 2 fps for a second; 1 s missed
// those), at most one line every 10 s, naming the requests that had just come in and the
// slow jobs that ran (lib/slowJob.js), so a log says what froze.
const recentCalls = []
const slowJob = require('./lib/slowJob')
let watchTick = Date.now(), lastFreezeLog = 0
setInterval(() => {
  const now = Date.now(), late = now - watchTick - 250
  watchTick = now
  if (late > 300 && now - lastFreezeLog > 10000) {
    lastFreezeLog = now
    const calls = recentCalls.filter(c => c.at >= now - late - 2000).map(c => c.channel)
    const jobs = slowJob.since(late + 1500).map(j => `${j.name} ${j.ms} ms`)
    // Async jobs still going on (slowJob.track): a freeze inside one's later steps.
    const running = [...new Set(slowJob.active())].slice(-8)
    // Where the main thread was stuck (lib/stallCatcher.js, freezes over 0.7 s): its message
    // can arrive just after this tick, so the line waits a moment for it.
    setTimeout(() => {
      const where = require('./lib/stallCatcher').whereFor(now, late)
      logger.warn(`main: froze ${late} ms`, { requests: [...new Set(calls)].slice(-8), jobs: jobs.slice(-8), running, ...(where ? { where } : {}) })
    }, 150)
  }
}, 250).unref()
require('./lib/stallCatcher').start()
function handle(channel, fn) {
  handlers.set(channel, fn)
  ipcMain.handle(channel, async (_, ...args) => {
    recentCalls.push({ channel, at: Date.now() })
    if (recentCalls.length > 40) recentCalls.shift()
    try {
      // The part of a request that runs before its first await holds the window: timed. The rest
      // is named while it runs, for a freeze in its later steps.
      return ok(await slowJob.track(`request ${channel}`, slowJob.time(`request ${channel}`, () => fn(...args))))
    } catch (err) {
      return fail(err)
    }
  })
}
async function invoke(channel, ...args) {
  const fn = handlers.get(channel)
  if (!fn) return { ok: false, error: `No handler for ${channel}` }
  try { return ok(await fn(...args)) } catch (err) { return fail(err) }
}

// ── Games ────────────────────────────────────────────────────────────────────
handle('games:list', () => gamesQ.listGamesWithStats())
handle('games:get', (id) => gamesQ.getGame(id))
handle('games:version', (id, opts) => require('./services/gameVersion').getVersion(id, opts || {}))
// Playthroughs (db/queries/playthroughs.js): playing a game again from the start. Starting
// one puts the game back to Playing; hours, sessions and achievements stay as they are.
// XP doesn't move when one starts (the first finish still counts), so no level-up check.
handle('games:playthroughs', (id) => require('./db/queries/playthroughs').listForGame(id))
handle('games:newPlaythrough', (id, opts) => {
  const r = require('./db/queries/playthroughs').startNew(id, opts || {})
  try { require('./services/statusSync').setGameStatus(Number(id), 'playing', { announce: false }) } catch {}
  try { require('./services/autoBackup').markDirty() } catch {}
  broadcast('game:updated', Number(id))
  return r
})
handle('games:playthroughNote', (id, number, note) => {
  const r = require('./db/queries/playthroughs').setNote(id, number, note)
  try { require('./services/autoBackup').markDirty() } catch {}
  return r
})
handle('games:undoPlaythrough', (id, undo) => {
  const pt = require('./db/queries/playthroughs')
  pt.undoLast(id, { createdFirst: !!undo?.createdFirst })
  const db = require('./db/database').getDb()
  try { require('./services/statusSync').setGameStatus(Number(id), undo?.prevStatus || null, { announce: false }) } catch {}
  // The status and its date exactly as they were (the date says when it was finished).
  db.prepare('UPDATE games SET completion_status = ?, completion_status_at = ? WHERE id = ?').run(undo?.prevStatus || null, undo?.prevStatusAt || null, Number(id))
  try { require('./services/xpTracker').rebase() } catch {}
  try { require('./services/autoBackup').markDirty() } catch {}
  broadcast('game:updated', Number(id))
  return true
})
// "Use the new copy": an update installed beside the old copy. Play starts the new file
// from now on; only an exe inside the game's own folder is accepted.
handle('games:useCopy', (id, file) => {
  const game = gamesQ.getGame(id)
  if (!game) throw new Error('Game not found')
  const p = path.resolve(String(file || ''))
  const root = path.resolve(String(game.install_path || ''))
  if (!game.install_path || !p.toLowerCase().startsWith(root.toLowerCase() + path.sep) || !/\.exe$/i.test(p) || !require('fs').existsSync(p)) {
    throw new Error("That file isn't in this game's folder")
  }
  gamesQ.updateGame(id, { exe_name: path.basename(p), launch_file: p })
  broadcast('game:updated', id)
  return gamesQ.getGame(id)
})
// Shared by games:add and gameList:moveToLibrary: insert, fetch Steam art +
// genres + achievements, and make sure the game is on the Game List too.
// `quick` (Move to Library): don't wait for the banner download; the row's own
// art shows until the file lands and game:updated repaints the card.
async function addLibraryGame(data, { quick = false } = {}) {
  // capsule_fallback is a transport-only hint for banner download — not a column.
  // sgdb_id / sgdb_cover: the SteamGridDB game the user picked in Add Game's
  // "Not on Steam" results; its cover is applied as-is instead of a name guess.
  const { capsule_fallback, sgdb_id, sgdb_cover, ...gameData } = data || {}
  const game = gamesQ.addGame(gameData)
  // Added on this PC: if its folder goes, that's an uninstall worth asking about.
  try { require('./services/uninstalled').noteInstalled([game.id]) } catch {}

  if (game?.steam_app_id) {
    // Download the banner NOW so it shows immediately when Library refreshes after add.
    // This is why Game List never has this problem — it stores a CDN URL instantly.
    const fetchBanner = async () => { try {
      const { downloadBanner } = require('./services/steamApi')
      const fallback = capsule_fallback ? [capsule_fallback] : []
      const bannerPath = await downloadBanner(game.steam_app_id, game.id, fallback)
      gamesQ.updateGame(game.id, { banner_local_path: bannerPath })
      game.banner_local_path = bannerPath
    } catch (e) {
      // No appid art exists (e.g. unreleased) — fall back to the hashed capsule
      // as the remote banner so the card isn't blank.
      if (capsule_fallback) {
        gamesQ.updateGame(game.id, { banner_url: capsule_fallback })
        game.banner_url = capsule_fallback
      } else {
        const { storeRemoteFallback } = require('./services/steamApi')
        const url = await storeRemoteFallback(game.id, game.steam_app_id)
        if (url) game.banner_url = url
      }
      logger.warn(`Banner download failed for game ${game.id}`, { message: e.message })
    } }
    if (quick) setImmediate(() => { fetchBanner().then(() => { try { broadcast('game:updated', game.id) } catch {} }) })
    else await fetchBanner()

    // Achievements sync in background — doesn't block the add response
    const { fetchAndStoreAchievements } = require('./services/achievementSync')
    // Hero art and genres used to be awaited here one after another, so the
    // dialog sat on "Adding…" well after the cover was ready. They now finish
    // in the background and the card updates when they land.
    setImmediate(async () => {
      // Wide hero for GameDetail — new titles keep it under a hashed path.
      try {
        game.hero_local_path = await require('./services/steamApi').downloadHero(game.steam_app_id, game.id)
      } catch (e) {
        logger.warn(`Hero download failed for game ${game.id}`, { message: e.message })
      }

      // Steam store genres — power auto-grouping on the Game List and genre chips.
      try {
        const { getStoreArt } = require('./services/steamApi')
        const art = await getStoreArt(game.steam_app_id)
        if (art?.genres?.length) {
          gamesQ.updateGame(game.id, { genres: JSON.stringify(art.genres) })
          game.genres = JSON.stringify(art.genres)
        }
      } catch (e) {
        logger.warn(`Genre fetch failed for game add`, { gameId: game.id, message: e.message })
        // The self-healing backfill will pick this game up shortly.
        require('./services/steamApi').runGenreBackfill().catch(() => {})
      }
      try { broadcast('game:updated', game.id) } catch {}
      await fetchAndStoreAchievements(game.id)
      try {
        broadcast('game:updated', game.id)
      } catch {}
    })
  } else {
    // No Steam appid → auto-resolve by name and import the achievement LIST so
    // it appears automatically, no App ID typing needed. This includes CRACKED
    // adds: a cracked game added without picking a Steam match used to fall
    // through both branches — no schema, no manual_appid — so its emulator's
    // unlock file parsed on every scan and every unlock was dropped as
    // schemaMissing, forever. After the name-match lands, run the same crack
    // unlock import the appid path gets.
    const { autoImportSchemaByName, fetchAndStoreAchievements: fetchAndStore } = require('./services/achievementSync')
    setImmediate(async () => {
      // Not on Steam → cover + hero from SteamGridDB (with a key) or GOG (without).
      try {
        const sgdb = require('./services/steamGridDb')
        if (sgdb_id && sgdb_cover) {
          const [hero] = await sgdb.heroes(sgdb_id).catch(() => [])
          await sgdb.applyArt(game.id, sgdb_cover, hero?.url || null)
          broadcast('game:updated', game.id)
        } else if (await sgdb.autoArt(gamesQ.getGame(game.id))) broadcast('game:updated', game.id)
      } catch {}
      await autoImportSchemaByName(game.id).catch(() => {})
      if (game?.is_cracked) await fetchAndStore(game.id).catch(() => {})
    })
  }

  try { require('./services/gameTags').soon() } catch {}
  try { gameListQ.ensureListRowForGame(gamesQ.getGame(game.id) || game) } catch (e) {
    logger.warn('games:add: Game List sync failed', { message: e.message })
  }
  claimPlays()
  bk()
  return game
}
handle('games:add', (data) => addLibraryGame(data))
// Add Game, before adding: the game KoZo already has for this, by Steam id, by folder (the
// game file's folder, or one inside the other) or by the same words in the name (accents
// aside). The maker scanned God of War Ragnarok (a game with no launcher, so no Steam id), then
// added the Steam version with the same game file, and had it twice.
handle('games:findSame', ({ steam_app_id, name, install_path } = {}) => {
  const { sameGameFolder } = require('./services/pcScanner')
  const { nameKey } = require('./services/steamGridDb')
  const rows = require('./db/database').getDb().prepare('SELECT * FROM games').all()
  if (steam_app_id) {
    const byId = rows.find(g => String(g.steam_app_id) === String(steam_app_id))
    if (byId) return { game: byId, by: 'steam' }
  }
  const dir = String(install_path || '').trim()
  if (dir) {
    const byDir = rows.find(g => g.install_path && sameGameFolder(g.install_path, dir))
    if (byDir) return { game: byDir, by: 'folder' }
  }
  const key = nameKey(name)
  const byName = key && rows.find(g => nameKey(g.name) === key)
  return byName ? { game: byName, by: 'name' } : null
})
// Make a game KoZo has (added by Scan PC with no Steam id) the Steam game it is: its Steam id
// and Steam's name (unless renamed by hand), the game file and folder picked in Add Game, its
// Game List row with it, and Steam's art and achievements. Hours, sessions and unlocks stay.
handle('games:linkSteam', async (id, { steam_app_id, name, exe_name, install_path, capsule } = {}) => {
  const game = gamesQ.getGame(Number(id))
  if (!game || !steam_app_id) return null
  const patch = { steam_app_id: Number(steam_app_id), is_archived: 0 }
  if (name && !game.name_edited) patch.name = String(name).trim()
  if (exe_name && /\.exe$/i.test(exe_name)) patch.exe_name = exe_name.trim()
  if (install_path) { patch.install_path = install_path.trim(); patch.is_installed = 1 }
  if (!game.is_cracked && game.source !== 'steam') patch.source = 'steam'
  gamesQ.updateGame(game.id, patch)
  const db = require('./db/database').getDb()
  db.prepare('UPDATE game_list SET steam_app_id = ?, name = COALESCE(?, name) WHERE game_id = ?').run(patch.steam_app_id, patch.name || null, game.id)
  const fresh = gamesQ.getGame(game.id)
  try { gameListQ.ensureListRowForGame(fresh) } catch {}
  dropNameTwins(fresh)
  claimPlays()
  const { downloadBanner } = require('./services/steamApi')
  downloadBanner(fresh.steam_app_id, fresh.id, capsule ? [capsule] : [])
    .then(p => { gamesQ.updateGame(fresh.id, { banner_local_path: p }); broadcast('game:updated', fresh.id) }).catch(() => {})
  setImmediate(() => require('./services/achievementSync').fetchAndStoreAchievements(fresh.id).catch(() => {}))
  bk()
  broadcast('game:updated', fresh.id)
  return gamesQ.getGame(fresh.id)
})
// A Game List row left behind under the game's other name (the scan's "God of War - Ragnarok"
// beside Steam's "God of War Ragnarök"): no Steam id, not tied to a game, nothing of its own
// (no rating, plan, favorite, price alert, release tracking, not finished or dropped) and the
// same words as a row that has the Steam id. Deleted; anything with something of its own stays.
function dropNameTwins(game) {
  const { nameKey } = require('./services/steamGridDb')
  const db = require('./db/database').getDb()
  const withId = db.prepare('SELECT name FROM game_list WHERE steam_app_id IS NOT NULL AND game_id IS NOT NULL').all()
  const keys = new Set(withId.map(r => nameKey(r.name)).filter(Boolean))
  if (game?.name) keys.add(nameKey(game.name))
  const loose = db.prepare(`SELECT id, name FROM game_list WHERE steam_app_id IS NULL AND game_id IS NULL
    AND rating IS NULL AND planned_month IS NULL AND COALESCE(is_favorite, 0) = 0 AND price_target_cents IS NULL
    AND COALESCE(release_watch, 0) = 0 AND status NOT IN ('finished', 'dropped')`).all()
  let n = 0
  for (const r of loose) {
    if (!keys.has(nameKey(r.name))) continue
    db.prepare('DELETE FROM game_list WHERE id = ?').run(r.id)
    n++
  }
  if (n) logger.info(`games: removed ${n} Game List row(s) left under another name of a game`)
  return n
}
// Once: rows left from before (the maker's "God of War - Ragnarok" beside "God of War Ragnarök").
setImmediate(() => {
  try {
    if (settingsQ.getSetting('list_name_twins_v1') === '1') return
    dropNameTwins(null)
    settingsQ.setSetting('list_name_twins_v1', '1')
  } catch (e) { logger.warn('list_name_twins_v1 failed', { message: e.message }) }
})
// Plan library games for a month: the plan lives on each game's Game List row
// (created if missing), so the Library and Game List month filters agree.
handle('games:planMonth', (gameIds, month) => {
  const ids = []
  for (const id of (gameIds || []).map(Number)) {
    const g = gamesQ.getGame(id)
    if (!g) continue
    gameListQ.ensureListRowForGame(g)
    const row = require('./db/database').getDb().prepare('SELECT id FROM game_list WHERE game_id = ?').get(id)
    if (row) ids.push(row.id)
  }
  const value = gameListQ.setPlannedMonth(ids, month)
  bk()
  broadcast('game:updated', null)
  return value
})
// Library > Select > Edit: one change for many games (status, favorite, hidden).
// Returns what each game had, so Undo can put it back (games:bulkRestore). A status
// set this way never opens the rating window for every finished game.
const BULK_FIELDS = ['completion_status', 'is_favorite', 'is_hidden']
handle('games:bulkUpdate', (ids, patch) => {
  const fields = Object.keys(patch || {}).filter(k => BULK_FIELDS.includes(k))
  const before = []
  if (!fields.length) return { before }
  const statusSync = require('./services/statusSync')
  for (const id of (ids || []).map(Number)) {
    const g = gamesQ.getGame(id)
    if (!g) continue
    const was = { id }
    for (const k of fields) was[k] = g[k] ?? null
    if (fields.includes('completion_status')) was.completion_status_at = g.completion_status_at ?? null
    before.push(was)
    const flags = {}
    for (const k of fields) if (k !== 'completion_status') flags[k] = patch[k] ? 1 : 0
    if (Object.keys(flags).length) gamesQ.updateGame(id, flags)
    if (fields.includes('completion_status')) statusSync.setGameStatus(id, patch.completion_status || null, { announce: false })
  }
  bk()
  broadcast('game:updated', null)
  return { before }
})
handle('games:bulkRestore', (before) => {
  const statusSync = require('./services/statusSync')
  const db = require('./db/database').getDb()
  for (const b of before || []) {
    const id = Number(b.id)
    if (!gamesQ.getGame(id)) continue
    const flags = {}
    if ('is_favorite' in b) flags.is_favorite = b.is_favorite ? 1 : 0
    if ('is_hidden' in b) flags.is_hidden = b.is_hidden ? 1 : 0
    if (Object.keys(flags).length) gamesQ.updateGame(id, flags)
    if ('completion_status' in b) {
      statusSync.setGameStatus(id, b.completion_status || null, { announce: false })
      db.prepare('UPDATE games SET completion_status_at = ? WHERE id = ?').run(b.completion_status_at ?? null, id)
    }
  }
  bk()
  broadcast('game:updated', null)
  return true
})
handle('games:update', (id, data) => {
  // Status changes go through statusSync so linked Game List rows stay in step.
  const { completion_status, ...rest } = data || {}
  let r = null
  const before = rest.banner_local_path ? gamesQ.getGame(id) : null
  if (Object.keys(rest).length) r = gamesQ.updateGame(id, rest)
  // A cover from a file: the Game List shows it too, not the art its row remembers.
  if (before && rest.banner_local_path !== before.banner_local_path) {
    require('./db/database').getDb().prepare('UPDATE game_list SET banner_url = NULL, banner_rev = COALESCE(banner_rev, 0) + 1 WHERE game_id = ?').run(id)
  }
  if (completion_status !== undefined) {
    r = require('./services/statusSync').setGameStatus(id, completion_status)
  }
  bk()
  // Broadcast so Library/GameDetail/Achievements re-render (e.g. favorite toggle, edits)
  broadcast('game:updated', id)
  return r || gamesQ.getGame(id)
})
handle('shell:openExternal', (url) => {
  if (typeof url === 'string' && (url.startsWith('https://') || url.startsWith('http://'))) {
    shell.openExternal(url)
  }
  return true
})
// Delete for good: the game with its sessions and achievements (both cascade).
// Its Game List row stays, unlinked. The cover and banner files go too.
// Play was pressed and the watched file never started: services/launchCheck.js.
// Games played without being in KoZo: the corner card's list and its answer (services/unknownGames.js).
handle('games:unknown', () => require('./services/unknownGames').list())
handle('games:unknownAnswer', (key, what) => require('./services/unknownGames').answer(String(key || ''), what))
// Its earlier plays come in as sessions as soon as a game is in the Library.
function claimPlays() {
  try { require('./services/unknownGames').claim() } catch (e) { logger.warn('games: earlier plays failed', { message: e.message }) }
}
handle('games:launchMiss', () => require('./services/launchCheck').current())
handle('games:dismissLaunchMiss', (id) => { require('./services/launchCheck').dismiss(Number(id)); return true })
handle('games:setWatchedExe', async (id, proc) => {
  const g = await require('./services/launchCheck').choose(Number(id), proc)
  broadcast('game:updated', Number(id))
  bk()
  return g
})
// A news toast clicked (a release, a price, a sale): KoZo opens on that page. Only KoZo's
// own pages, never an address from outside.
handle('overlay:openNotice', (where) => {
  const route = String(where || '')
  if (!/^\/[\w\-/?=&.%]*$/.test(route)) return false
  require('./services/notifications').openInApp(route)
  return true
})
// The overlay's toast about that, for when another window was in front.
handle('overlay:openLaunchMiss', () => {
  require('./main').getOrCreateMainWindow((win) => {
    win.webContents.send('launch:miss', require('./services/launchCheck').current())
  })
  return true
})

// `listRows`: the uninstalled card's "Delete from KoZo" takes the Game List entry too. The
// Library's Delete keeps an entry that still has something to show (below).
// A kept entry still saying Playing is asked about (components/KeptOnListPrompt.jsx): a game
// that's gone isn't being played (Need for Speed stayed "Playing" on the Game List).
function deleteGames(ids, { listRows = false } = {}) {
  const fsx = require('fs')
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite)
  const stillPlaying = []
  for (const id of list) {
    const g = gamesQ.getGame(id)
    const db = require('./db/database').getDb()
    const row = db.prepare('SELECT * FROM game_list WHERE game_id = ?').get(id)
    gamesQ.deleteGame(id)
    if (row && listRows) {
      db.prepare('DELETE FROM game_list WHERE id = ?').run(row.id)
    } else if (row) {
      // The row loses the game's art with it, so it takes the Steam id and the link along.
      const kept = { ...row, steam_app_id: row.steam_app_id || g?.steam_app_id || null, banner_url: row.banner_url || g?.banner_url || null }
      if (gameListQ.isBlankRow(kept)) db.prepare('DELETE FROM game_list WHERE id = ?').run(row.id)
      else {
        db.prepare('UPDATE game_list SET steam_app_id = ?, banner_url = ? WHERE id = ?').run(kept.steam_app_id, kept.banner_url, row.id)
        if (row.status === 'playing') stillPlaying.push({ id: row.id, name: row.name || g?.name || '', banner_url: kept.banner_url || null })
      }
    }
    for (const f of [g?.banner_local_path, g?.hero_local_path]) {
      if (f && /[\\/]banners[\\/]/i.test(f)) { try { fsx.unlinkSync(f) } catch {} }
    }
    broadcast('game:updated', id)
  }
  bk(); releasesPrune()
  if (stillPlaying.length) broadcast('gameList:keptPlaying', stillPlaying)
  return list.length
}
handle('games:delete', (ids) => deleteGames(ids))

// A game that was uninstalled: the corner card's list and its answer (services/uninstalled.js).
handle('games:uninstalled', () => require('./services/uninstalled').pending())
handle('games:uninstalledAnswer', (id, action) => {
  const r = require('./services/uninstalled').answer(id, action, { deleteGames })
  broadcast('game:updated', Number(id))
  broadcast('uninstalled:changed', null)
  return r
})

// Archive instead of delete: the game leaves the Library grid but its sessions,
// achievements and XP stay. Restoring is just flipping the flag back.
function setArchived(ids, value) {
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite)
  for (const id of list) { gamesQ.updateGame(id, { is_archived: value }); broadcast('game:updated', id) }
  bk()
  return list.length
}
handle('games:archive',   (ids) => setArchived(ids, 1))
handle('games:unarchive', (ids) => setArchived(ids, 0))

// Persist a full drag-and-drop ordering: display_order = index in the given array.
handle('games:reorder', (orderedIds) => {
  if (!Array.isArray(orderedIds) || !orderedIds.length) return false
  const db = require('./db/database').getDb()
  const stmt = db.prepare('UPDATE games SET display_order = ? WHERE id = ?')
  db.transaction(() => {
    orderedIds.forEach((id, i) => stmt.run(i, id))
  })()
  bk()
  return true
})

// Locate a game's save files across the standard Windows/Steam locations.
// ── Game-save backups (services/saveVault.js, autoSaveBackup.js) ─────────────
function saveGame(gameId) {
  const game = gamesQ.getGame(gameId)
  if (!game) throw new Error('Game not found')
  return game
}
handle('saves:find', (gameId) => {
  const game = saveGame(gameId)
  const { findSaveLocations } = require('./services/saveFinder')
  const { getSavePaths } = require('./services/autoSaveBackup')
  return { game: game.name, locations: findSaveLocations(game), confirmed: getSavePaths(game), off: !!game.save_backup_off }
})
// One game's automatic backups, off or on; and every backup it has, deleted (asked twice there).
handle('saves:setOff', (gameId, off) => { require('./services/autoSaveBackup').setOff(saveGame(gameId).id, !!off); bk(); return true })
handle('saves:deleteAll', async (gameId) => {
  const r = await require('./services/saveVault').removeAll(saveGame(gameId))
  try { require('./services/googleDrive').syncSoon(3000) } catch {}
  return r
})
handle('saves:setPaths', (gameId, paths) => require('./services/autoSaveBackup').setSavePaths(saveGame(gameId).id, paths))
// Back up now: the confirmed locations, or one given path.
handle('saves:backup', async (gameId, sourcePath) => {
  const game = saveGame(gameId)
  const paths = sourcePath ? [sourcePath] : require('./services/autoSaveBackup').resolvePaths(game)
  if (!paths.length) throw new Error('Confirm where this game keeps its saves first')
  const r = await require('./services/saveVault').snapshotAsync(game, paths, 'manual')
  if (r.skipped) throw new Error(r.skipped === 'empty' ? 'That save folder is empty' : `Nothing backed up (${r.skipped})`)
  return r
})
handle('saves:listBackups', (gameId) => {
  const game = saveGame(gameId)
  const vault = require('./services/saveVault')
  return { snapshots: vault.listSnapshots(game), bytes: vault.usage(game) }
})
handle('saves:compare', (gameId, id) => require('./services/saveVault').compare(saveGame(gameId), id))
// A game whose crack changed (an update): its progress from the old crack's folder,
// offered on its page and at Play (services/crackSaves.js).
handle('saves:progressOffer', (gameId) => require('./services/crackSaves').progressOffer(saveGame(gameId)))
handle('saves:bringProgress', async (gameId, id) => {
  const game = saveGame(gameId)
  const r = await require('./services/saveVault').restore(game, id)   // lands in the current crack's folder
  try { require('./services/saveDetect').confirmFor(game) } catch {}
  return r
})
// A game with no launcher, now installed on Steam (services/steamCopy.js).
handle('games:steamCopy', (gameId) => require('./services/steamCopy').switchOffer(gamesQ.getGame(Number(gameId))))
handle('games:switchToSteam', async (gameId) => {
  const r = await require('./services/steamCopy').switchToSteam(Number(gameId))
  broadcast('game:updated', Number(gameId))
  return r
})
handle('games:dismissSteamCopy', (gameId) => require('./services/steamCopy').dismissOffer(gamesQ.getGame(Number(gameId))))

handle('saves:dismissOffer', (gameId) => { require('./services/crackSaves').dismissOffer(saveGame(gameId)); return true })
handle('saves:restore', (gameId, id) => require('./services/saveVault').restore(saveGame(gameId), id))
handle('saves:deleteBackup', (gameId, id) => require('./services/saveVault').removeAsync(saveGame(gameId), id))
handle('saves:export', async (gameId, id) => {
  const { app } = require('electron')
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const res = await dialog.showOpenDialog(win, { title: 'Copy this restore point to...', defaultPath: app.getPath('desktop'), properties: ['openDirectory', 'createDirectory'] })
  if (res.canceled || !res.filePaths?.[0]) return null
  const out = require('./services/saveVault').exportSnapshot(saveGame(gameId), id, res.filePaths[0])
  await shell.openPath(out)
  return out
})
handle('saves:backupsDir', () => require('./services/saveBackup').rootPath())
// Settings > Data > Storage: each disk, and the games on it by size (services/gameSizes.js).
handle('storage:overview', () => require('./services/gameSizes').overview())
handle('storage:measure', (force) => { require('./services/gameSizes').measure({ force: !!force }); return true })

// Every game: where its saves are, how many restore points, newest, space used.
// Cheap: no disk search here (saves:detect does that).
// A few games at a time (lib/yieldEvery.js): reading every game's restore points in one go
// held the window still each time the Backups page opened.
handle('saves:overview', async () => {
  const vault = require('./services/saveVault')
  const { getSavePaths } = require('./services/autoSaveBackup')
  const db = require('./db/database').getDb()
  const breathe = require('./lib/yieldEvery').yieldEvery()
  const games = db.prepare('SELECT * FROM games WHERE is_archived = 0 ORDER BY last_played_at IS NULL, last_played_at DESC, name COLLATE NOCASE').all()
  const out = []
  for (const g of games) {
    await breathe()
    const paths = getSavePaths(g)
    let list = [], bytes = 0
    try { list = vault.listSnapshots(g); bytes = vault.usage(g) } catch {}
    out.push({
      id: g.id, name: g.name, art: g.banner_local_path || null, artUrl: g.banner_url || null,
      off: !!g.save_backup_off, confirmed: paths.length > 0, paths, count: list.length, latestAt: list[0]?.createdAt || null,
      latestBytes: list[0]?.bytes || 0, bytes, lastPlayed: g.last_played_at || null,
    })
  }
  return out
})

handle('saves:getAutoBackup', () => settingsQ.getSetting('auto_save_backup_enabled') === '1')
handle('saves:setAutoBackup', (enabled) => {
  settingsQ.setSetting('auto_save_backup_enabled', enabled ? '1' : '0')
  return true
})

// The Backups page header: where backups live, space, cap, Drive.
handle('saves:storage', async () => {
  const vault = require('./services/saveVault')
  const home = require('./services/backupHome')
  const db = require('./db/database').getDb()
  // The backup drive isn't there (unplugged, or it died): the page says so.
  try { require('./services/saveBackup').rootPath() } catch {
    const at = settingsQ.getSetting('saves_backup_dir') || ''
    return { missing: true, bytes: 0, root: at, base: path.dirname(at), home: home.base(), apart: false, free: null, capGb: vault.capGb() }
  }
  const games = db.prepare('SELECT id, name FROM games').all()
  const breathe = require('./lib/yieldEvery').yieldEvery()
  let bytes = 0
  for (const g of games) { try { bytes += vault.usage(g) } catch {} await breathe() }
  const root = require('./services/saveBackup').rootPath()
  // Where the backups really are. An older KoZo's "sync folder" layout (the maker's:
  // Documents\Kozo\Kozo Saves\Kozo\saves and pp-data) was never moved into the backup
  // home, so Open showed D:\KoZo Backup with nothing of theirs in it. `apart`: they live
  // outside the home; the page says so and offers to move them (saves:moveHome).
  const homeDir = home.base()
  const dataDir = settingsQ.getSetting('auto_backup_dir') || ''
  const inside = (p, dir) => !!p && !!dir && (path.resolve(p).toLowerCase() + path.sep).startsWith(path.resolve(dir).toLowerCase() + path.sep)
  const apart = !!homeDir && (!inside(root, homeDir) || (!!dataDir && !inside(dataDir, homeDir)))
  let holder = path.dirname(root)
  if (apart && dataDir) { while (holder && !inside(dataDir, holder) && path.dirname(holder) !== holder) holder = path.dirname(holder) }
  return {
    bytes,
    root,
    base: apart ? holder : (homeDir || path.dirname(root)),
    home: homeDir,
    apart,
    free: home.freeSpace(root),
    lowSpaceAt: settingsQ.getSetting('save_low_space') || null,
    capGb: vault.capGb(),
    manifest: require('./services/saveManifest').status(),
    dataAt: (() => { try { return require('fs').statSync(path.join(settingsQ.getSetting('auto_backup_dir') || '', 'kozo-autobackup.json')).mtime.toISOString() } catch { return null } })(),
  }
})
handle('saves:setCap', (gb) => { settingsQ.setSetting('save_vault_cap_gb', String(Number(gb) || 0)); return true })
handle('saves:refreshManifest', async () => {
  const r = await require('./services/saveManifest').refresh({ force: true })
  await require('./services/saveDetect').confirmAll()
  return r
})
// Find every game's saves now (the Backups page runs it when opened).
handle('saves:detect', () => require('./services/saveDetect').confirmAll())
// Move the backups into the backup home they should already be in (see saves:storage `apart`).
// Moving backups runs in the background with its progress (saves:moveProgress), never freezing
// KoZo (the maker's 1.5 GB move left the window "Not Responding").
// At most about 6 updates a second: a move is thousands of files.
let moveSentAt = 0
const moveProgress = (p) => {
  if (p && p.done < p.total && Date.now() - moveSentAt < 150) return
  moveSentAt = Date.now()
  broadcast('saves:moveProgress', p)
}
handle('saves:moveHome', async () => {
  const homeDir = require('./services/backupHome').base()
  if (!homeDir) throw new Error('KoZo has no backup folder yet')
  try { return await require('./services/backupHome').setBaseAsync(homeDir, moveProgress) } finally { moveProgress(null) }
})
// Move all backups to a folder the user picks.
handle('saves:moveBase', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const res = await dialog.showOpenDialog(win, { title: 'Where should KoZo keep its backups?', properties: ['openDirectory', 'createDirectory'] })
  if (res.canceled || !res.filePaths?.[0]) return null
  try { return await require('./services/backupHome').setBaseAsync(res.filePaths[0], moveProgress) } finally { moveProgress(null) }
})

// Restore everything: each game's newest restore point, for the games picked.
handle('saves:restorePlan', () => {
  const vault = require('./services/saveVault')
  const db = require('./db/database').getDb()
  const fs = require('fs')
  const out = []
  for (const g of db.prepare('SELECT * FROM games WHERE is_archived = 0 ORDER BY name COLLATE NOCASE').all()) {
    let list = []
    try { list = vault.listSnapshots(g) } catch {}
    if (!list.length) continue
    const latest = list[0]
    const here = (latest.sources || []).some(s => { try { return fs.existsSync(s) } catch { return false } })
    out.push({ id: g.id, name: g.name, snapshot: latest.id, createdAt: latest.createdAt, files: latest.files, hasSaveHere: here })
  }
  return out
})
handle('saves:restoreMany', async (items) => {
  const vault = require('./services/saveVault')
  const results = []
  for (const it of items || []) {
    await new Promise(r => setImmediate(r))
    try { await vault.restore(saveGame(it.id), it.snapshot); results.push({ id: it.id, ok: true }) }
    catch (e) { results.push({ id: it.id, ok: false, error: e.message }) }
  }
  return results
})

// Google Drive (services/googleDrive.js)
handle('drive:status', () => require('./services/googleDrive').status())
// The Google client the user made (Set up Google Drive in Connections).
handle('drive:setClient', ({ id, secret } = {}) => {
  const cid = String(id || '').trim(), sec = String(secret || '').trim()
  if (cid && !/\.apps\.googleusercontent\.com$/.test(cid)) throw new Error('That Client ID should end with .apps.googleusercontent.com')
  settingsQ.setSetting('gdrive_client_id', cid)
  settingsQ.setSetting('gdrive_client_secret', sec)
  return require('./services/googleDrive').status()
})
// Another PC's backup on this account: ask before adding anything (components/DriveOffer).
handle('drive:connect', async () => {
  const r = await require('./services/googleDrive').connect()
  if (r?.email == null) return r
  let offer = null
  try { offer = await driveOffer() } catch (e) { logger.warn('drive: could not look for another PC', { message: e.message }) }
  if (offer?.anything) broadcast('drive:offer', offer)
  if (offer) markDriveNewsSeen(offer)
  return { ...r, offer }
})
handle('drive:disconnect', () => require('./services/googleDrive').disconnect())
handle('drive:sync', () => require('./services/googleDrive').sync())
handle('drive:setBudget', (gb) => { settingsQ.setSetting('gdrive_budget_gb', String(Number(gb) || 0)); require('./services/googleDrive').syncSoon(3000); return true })
// What this Google account holds that this PC doesn't, for the three questions.
// The other PCs' library files, kept from the questions for their answers: each Yes used to
// download them all again before adding anything (the maker: "it takes so much time to add").
let offeredLibraries = null   // { at, list }
const OFFER_KEEP_MS = 15 * 60 * 1000
async function libraryFiles() {
  if (offeredLibraries && Date.now() - offeredLibraries.at < OFFER_KEEP_MS) return offeredLibraries.list
  const list = await require('./services/googleDrive').otherLibraries()
  offeredLibraries = { at: Date.now(), list }
  return list
}
async function driveOffer() {
  const merge = require('./services/libraryMerge')
  const { libraries, saves } = await require('./services/googleDrive').whatIsThere()
  offeredLibraries = { at: Date.now(), list: libraries }
  const none = { list: { total: 0, fresh: 0, names: [] }, library: { total: 0, fresh: 0, sessions: 0, seconds: 0, unlocks: 0, names: [] } }
  const c = libraries.length ? merge.counts(libraries.map(l => l.data)) : none
  return {
    pcs: libraries.map(l => ({ name: l.pc, at: l.at })),
    list: c.list, library: c.library, saves,
    emptyHere: merge.isEmptyHere(),
    // A download already running (closed window, or started before a restart) isn't asked again.
    downloading: !!(driveRestore && driveRestore.running),
    anything: c.list.fresh > 0 || c.library.fresh > 0 || c.library.sessions > 0 || c.library.unlocks > 0 || (saves.games > 0 && !driveRestore?.running),
  }
}
handle('drive:offer', async () => {
  const offer = await driveOffer()
  markDriveNewsSeen(offer)   // these questions are the news
  return offer
})

// Another PC on this account has something new: a bar at the top (DriveNewsBar), once for
// each new thing. Looked for at startup and hourly, never during a game, and it downloads
// nothing unless the other PC's files changed.
let driveNews = null
let driveNewsStamp = null
function setDriveNews(next) {
  driveNews = next
  broadcast('drive:news', next)
}
function driveNewsCounts(o) {
  return { list: o.list.fresh, games: o.library.fresh, sessions: o.library.sessions, unlocks: o.library.unlocks, saves: o.saves.games }
}
function markDriveNewsSeen(offer) {
  settingsQ.setSetting('drive_news_seen', JSON.stringify(driveNewsCounts(offer)))
  if (driveNews) setDriveNews(null)
}
async function checkDriveNews() {
  const drive = require('./services/googleDrive')
  // A KoZo with no Google client (run from the source) can't ask: Google answered 400 every time.
  if (!drive.configured() || !drive.connected()) { if (driveNews) setDriveNews(null); return null }
  const stamp = await drive.remoteStamp()
  if (stamp === driveNewsStamp) return driveNews
  driveNewsStamp = stamp
  const offer = await driveOffer()
  if (!offer.pcs.length) return null   // alone on this account: nothing can be new
  let seen = null
  try { seen = JSON.parse(settingsQ.getSetting('drive_news_seen') || 'null') } catch {}
  const r = require('./services/libraryMerge').newsSince(driveNewsCounts(offer), seen)
  settingsQ.setSetting('drive_news_seen', JSON.stringify(r.seen))
  if (r.isNew) setDriveNews(offer)
  else if (driveNews) setDriveNews(null)
  return driveNews
}
handle('drive:news', () => driveNews)
handle('drive:newsSeen', () => { if (driveNews) markDriveNewsSeen(driveNews); return true })
handle('drive:checkNews', () => { driveNewsStamp = null; return checkDriveNews() })
{
  const look = () => require('./services/processWatcher').runWhenIdle('driveNews', () => {
    checkDriveNews().catch(e => logger.warn('drive: could not look for news', { message: e.message }))
  })
  setTimeout(look, 90 * 1000)
  setInterval(look, 60 * 60 * 1000)
}
// One question's yes. `restoreLook`: this PC had nothing when the questions started, so its
// profile and look come along with the library, as a restore on a new Windows always did.
handle('drive:applyOffer', async ({ step, restoreLook = false } = {}) => {
  if (step === 'saves') return startDriveRestore()
  if (step !== 'list' && step !== 'library') throw new Error('Unknown question')
  const backups = (await libraryFiles()).map(l => l.data)
  const r = require('./services/libraryMerge').merge(backups, { list: step === 'list', library: step === 'library' })
  if (step === 'library' && restoreLook && backups[0]) importSettings(backups[0].settings)
  try { require('./services/xpTracker').rebase() } catch {}
  broadcast('game:updated', null)
  repairAfterImport(r.newGameIds)
  // Looking for the new games' saves reads their folders, up to a second a game on a cold
  // disk: later, never while the answer waits.
  if (r.newGameIds?.length) require('./services/processWatcher').runWhenIdle('driveSavesLookup', () => require('./services/saveDetect').confirmAll().catch(() => {}))
  return r
})

// The save backups come down in the background (the maker: 1.5 GB held the window open with
// no way to hide it). A bar at the top shows how far it is and hides; Settings > Backups
// shows it too. An update waits for it (lib/busyWork), and a download cut off by a restart or
// a crash carries on at the next start: what's already here is never downloaded again.
let driveRestore = null   // { running, done, total, bytesDone, bytes, games, error, finished }
let restoreSentAt = 0
function sendRestore(force = false) {
  const now = Date.now()
  if (!force && now - restoreSentAt < 400) return
  restoreSentAt = now
  broadcast('drive:restoreProgress', driveRestore)
}
function startDriveRestore() {
  if (driveRestore?.running) return driveRestore
  const drive = require('./services/googleDrive')
  const end = require('./lib/busyWork').start('downloading your game saves')
  settingsQ.setSetting('drive_restore_pending', '1')
  driveRestore = { running: true, done: 0, total: 0, bytesDone: 0, bytes: 0, games: 0, error: null, finished: false }
  sendRestore(true)
  ;(async () => {
    try {
      const r = await drive.restoreDown((p) => { driveRestore = { ...driveRestore, ...p }; sendRestore() })
      if (r.adopt.length) {
        const libraries = await libraryFiles().catch(() => [])
        adoptSaveFolders(r.adopt, libraries.map(l => l.data))
      }
      settingsQ.setSetting('drive_restore_pending', '')
      driveRestore = { ...driveRestore, running: false, finished: true, games: r.games }
      logger.info('drive: save backups downloaded', { files: r.files, games: r.games, bytes: r.bytes })
      require('./services/processWatcher').runWhenIdle('driveSavesLookup', () => require('./services/saveDetect').confirmAll().catch(() => {}))
    } catch (e) {
      logger.warn('drive: save download stopped', { message: e.message })
      driveRestore = { ...driveRestore, running: false, error: e.message === 'not_connected' || e.message === 'signed_out' ? 'Signed out of Google Drive.' : (e.message || 'The download stopped.') }
    } finally {
      end()
      sendRestore(true)
    }
  })()
  return driveRestore
}
handle('drive:restoreState', () => driveRestore)
handle('drive:restoreRetry', () => startDriveRestore())
handle('drive:restoreDismiss', () => { if (driveRestore && !driveRestore.running) driveRestore = null; sendRestore(true); return true })
// Carries on after a restart (an update installed, KoZo closed, the PC turned off).
setTimeout(() => {
  if (settingsQ.getSetting('drive_restore_pending') !== '1') return
  require('./services/processWatcher').runWhenIdle('driveRestoreResume', () => {
    if (!require('./services/googleDrive').connected()) return
    logger.info('drive: carrying on with the save download')
    startDriveRestore()
  })
}, 30 * 1000).unref?.()
// Save folders from another PC carry its game ids: give them this PC's.
function adoptSaveFolders(names, backups = []) {
  if (!names?.length) return
  settingsQ.setSetting('save_junk_rules', '')   // an older KoZo may have made these: tidied at the next start
  const games = require('./db/database').getDb().prepare('SELECT id, name, steam_app_id FROM games').all()
  require('./services/saveBackup').adoptFolders(names, require('./services/libraryMerge').gameResolver(backups, games))
}
const newSaveFolders = (before) => {
  const had = new Set(before.map(n => n.toLowerCase()))
  return require('./services/saveBackup').folderNames().filter(n => !had.has(n.toLowerCase()))
}
// One file with everything (services/kozoPack.js): Save everything to one
// file / Open a KoZo file (Backups, first-run RestoreOffer).
handle('pack:export', async () => {
  const { app } = require('electron')
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const day = new Date().toISOString().slice(0, 10)
  const res = await dialog.showSaveDialog(win, {
    title: 'Save everything to one file',
    defaultPath: path.join(app.getPath('documents'), `KoZo backup ${day}.kozo`),
    filters: [{ name: 'KoZo backup', extensions: ['kozo'] }],
  })
  if (res.canceled || !res.filePath) return null
  const r = await require('./services/kozoPack').exportAll(res.filePath, (done, total) => broadcast('pack:progress', { done, total }))
  shell.showItemInFolder(res.filePath)
  return { ...r, path: res.filePath }
})
handle('pack:import', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const res = await dialog.showOpenDialog(win, {
    title: 'Open a KoZo file', properties: ['openFile'],
    filters: [{ name: 'KoZo backup', extensions: ['kozo'] }],
  })
  if (res.canceled || !res.filePaths?.[0]) return null
  const foldersBefore = require('./services/saveBackup').folderNames()
  const r = require('./services/kozoPack').importAll(res.filePaths[0], (done, total) => broadcast('pack:progress', { done, total }))
  let data = null
  if (r.dataPath) {
    data = await importBackupFile(r.dataPath)
    if (data?.merged) adoptSaveFolders(newSaveFolders(foldersBefore), [JSON.parse(require('fs').readFileSync(r.dataPath, 'utf8'))])
    try { require('fs').rmSync(r.dataPath, { force: true }) } catch {}
  }
  try { await require('./services/saveDetect').confirmAll() } catch {}
  return { files: r.files, data }
})

// A "KoZo Backup" folder already on one of this PC's drives (after a reinstall).
// Also the ones in cloud folders (kind: 'copy'), restored without moving them.
handle('backup:findExisting', async () => {
  // The drive list without blocking: findExisting's own list asks PowerShell and waits,
  // which held the window still for about 0.3 s when Backups opened before the idle warm-up.
  try { await require('./services/backupHome').fixedDrivesAsync() } catch {}
  const fs = require('fs')
  const backupCopy = require('./services/backupCopy')
  const current = require('./services/backupHome').base()
  const copyDir = backupCopy.dir()
  const copies = await backupCopy.existingCopies()
  const isCopy = (p) => copies.some(c => c.toLowerCase() === p.toLowerCase())
  const local = require('./services/backupHome').findExisting().filter(p => !isCopy(p))
  return [...local, ...copies].map(p => {
    // The current file, or one kept beside it (written by an earlier install):
    // the newest that has games in it.
    let at = null, games = null
    let files = []
    try { files = fs.readdirSync(path.join(p, 'Data')).filter(n => /^kozo-autobackup.*\.json$/.test(n)).map(n => path.join(p, 'Data', n)) } catch {}
    files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
    for (const f of files) {
      try {
        const n = (JSON.parse(fs.readFileSync(f, 'utf8')).games || []).length
        if (n > 0) { games = n; at = fs.statSync(f).mtime.toISOString(); break }
      } catch {}
    }
    const inUse = [current, copyDir].some(x => !!x && x.toLowerCase() === p.toLowerCase())
    return { path: p, at, games, current: inUse, kind: isCopy(p) ? 'copy' : 'local' }
  })
})
// `copy`: the folder stays where it is and becomes the backup copy, with its
// saves pulled down to this PC. Without it the folder becomes KoZo's backup
// home (setBase), which must never happen to a cloud folder or a USB stick.
handle('backup:restoreFolder', async (picked, { copy = false } = {}) => {
  const fs = require('fs')
  const backupCopy = require('./services/backupCopy')
  const folder = copy ? backupCopy.resolveBackupFolder(picked) : String(picked)
  if (!folder) throw new Error('No KoZo backup in that folder')
  // Before importing anything: a refusal must leave the library untouched.
  if (copy) backupCopy.validate(folder)
  const dataDir = path.join(String(folder), 'Data')
  // The newest data file there (the current one, or one kept beside it).
  let files = []
  try { files = fs.readdirSync(dataDir).filter(n => /^kozo-autobackup.*\.json$/.test(n)).map(n => path.join(dataDir, n)) } catch {}
  const best = files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs).find(f => {
    try { return (JSON.parse(fs.readFileSync(f, 'utf8')).games || []).length > 0 } catch { return false }
  })
  const foldersBefore = require('./services/saveBackup').folderNames()
  const data = best ? await importBackupFile(best) : null
  if (copy) {
    backupCopy.set(folder)
    await backupCopy.syncNow()
  } else {
    await require('./services/backupHome').setBaseAsync(String(folder), moveProgress)
    moveProgress(null)
  }
  if (data?.merged) adoptSaveFolders(newSaveFolders(foldersBefore), [JSON.parse(fs.readFileSync(best, 'utf8'))])
  try { await require('./services/saveDetect').confirmAll() } catch {}
  return { data }
})

// A copy of the backups in a folder the user picks (services/backupCopy.js).
handle('backup:copyDetect', () => require('./services/cloudFolders').detect())
handle('backup:copyStatus', () => require('./services/backupCopy').status())
// A folder from copyDetect, or null to ask. Null back = they cancelled.
handle('backup:copySet', async (folder) => {
  let picked = folder
  if (!picked) {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const res = await dialog.showOpenDialog(win, { title: 'Where should KoZo keep a copy of your backups?', properties: ['openDirectory', 'createDirectory'] })
    if (res.canceled || !res.filePaths?.[0]) return null
    picked = res.filePaths[0]
  }
  return require('./services/backupCopy').set(picked)
})
handle('backup:copyNow', () => require('./services/backupCopy').syncNow())
handle('backup:copyOff', () => require('./services/backupCopy').off())

// Back up every game with a confirmed (or known) save location at once.
handle('saves:backupAll', async () => {
  const db = require('./db/database').getDb()
  const { resolvePaths } = require('./services/autoSaveBackup')
  const vault = require('./services/saveVault')
  const games = db.prepare('SELECT * FROM games WHERE is_archived = 0 AND COALESCE(save_backup_off, 0) = 0').all()
  const results = []
  for (const g of games) {
    await new Promise(r => setImmediate(r))   // let the event loop turn between games
    let paths = []
    try { paths = resolvePaths(g) } catch {}
    if (!paths.length) { results.push({ name: g.name, status: 'no_saves' }); continue }
    try {
      const r = await vault.snapshotAsync(g, paths, 'manual')
      results.push({ name: g.name, status: r.skipped ? 'no_saves' : 'ok', files: r.files })
    } catch (e) {
      results.push({ name: g.name, status: 'error', error: e.message })
    }
    broadcast('saves:backupAllProgress', { done: results.length, total: games.length, name: g.name })
  }
  return {
    backedUp: results.filter(r => r.status === 'ok').length,
    noSaves:  results.filter(r => r.status === 'no_saves').length,
    failed:   results.filter(r => r.status === 'error').length,
    needConfirm: results.filter(r => r.status === 'no_saves').map(r => r.name),
    results,
    dir: require('./services/saveBackup').rootPath(),
  }
})

// Open a folder in Windows Explorer (used by the save-file finder).
// A folder opens; a file is shown selected in its folder, never opened: opening a
// program file through here would run it.
handle('shell:openPath', async (p) => {
  if (typeof p !== 'string' || !p) return false
  let st = null
  try { st = await require('fs').promises.stat(p) } catch {}
  if (!st) throw new Error('That folder is gone')
  if (!st.isDirectory()) { shell.showItemInFolder(p); return true }
  const err = await shell.openPath(p)
  if (err) throw new Error(err)
  return true
})

// Launch the game. Steam-linked games go through `steam://run/<appid>` which
// uses the Steam client (handles auth, cloud saves, achievements). Manual games
// fall back to spawning the .exe directly from install_path.
// Is a process with this exe name running right now? Returns null when we
// genuinely can't tell (PowerShell unavailable/blocked), so callers can
// distinguish "definitely not running" from "no idea". One spawn, only ever on
// an explicit Play click — never on the in-session polling cadence.
async function isExeRunning(exeName) {
  const base = String(exeName || '').replace(/\.exe$/i, '')
  if (!base) return null
  try {
    // The name goes in as data (an environment variable), never pasted into the command:
    // a file name with a quote, including a curly one (PowerShell treats ' and ’ alike),
    // could otherwise end the text and run whatever followed.
    const { stdout } = await require('util').promisify(require('child_process').execFile)(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '@(Get-Process -Name $env:KOZO_NAME -ErrorAction SilentlyContinue).Count'],
      { timeout: 5000, windowsHide: true, env: { ...process.env, KOZO_NAME: base } }
    )
    const n = parseInt(String(stdout).trim(), 10)
    return Number.isFinite(n) ? n > 0 : null
  } catch { return null }
}

// One launch in flight per game. Without this, a Play click that appears to do
// nothing (an elevated launch waiting on the UAC prompt, or a slow-starting
// game) invites more clicks — and each one raised ANOTHER consent dialog. The
// logs show seven inside two seconds. Repeat clicks now join the first attempt.
const launchInFlight = new Map()   // gameId → Promise

// Play, from the app or the tray menu (tray.js): one launch per game at a time.
async function launchGame(id) {
  const existing = launchInFlight.get(id)
  if (existing) return existing
  const p = (async () => doLaunch(id))()
  launchInFlight.set(id, p)
  try {
    const r = await p
    try { require('./services/launchCheck').arm(gamesQ.getGame(id), r) } catch {}
    // Pull the next process scan forward so "Now Playing" lights up in a couple
    // of seconds instead of waiting out the idle poll.
    try { require('./services/processWatcher').nudge() } catch {}
    // Pre-warm the overlay window while the game is still starting up — its
    // renderer-process creation at toast time was a frame hitch in-game.
    // warm() also arms the idle teardown, so a Play that never becomes a
    // session (stale path, dismissed Steam dialog) can't leak the renderer.
    try { require('./overlayWindow').warm() } catch {}
    return r
  } finally { launchInFlight.delete(id) }
}
handle('games:launch', (id) => launchGame(id))

// Start a program the way Explorer does (ShellExecute via Start-Process).
// A direct spawn() from KoZo hands the game every inheritable handle KoZo has
// open (sockets, pipes, files), so they stayed held for as long as the game
// ran, even after KoZo itself quit. ShellExecute passes none. Resolves with
// { pid } once the program has stayed up for `holdMs`, or { exitedCode } if it
// was already gone by then (a launcher stub, or a game that died at once).
// The file and folder go to PowerShell as environment variables, never pasted into the
// command: PowerShell ends a quoted text at ' and also at the curly ‘ ’ ‚ ‛, which game
// folder names (from downloads) can hold, so a pasted name could run a command (and a
// plain "Assassin’s Creed" folder failed to start).
function shellStart(file, cwd, { holdMs = 1200 } = {}) {
  const { spawn } = require('child_process')
  const psLaunch = require('./lib/psLaunch')
  return new Promise((resolve, reject) => {
    const ps = spawn('powershell.exe', psLaunch.startArgs({ holdMs }), { windowsHide: true, env: psLaunch.startEnv(file, cwd) })
    let out = '', err = ''
    ps.stdout.on('data', d => { out += d })
    ps.stderr.on('data', d => { err += d })
    ps.once('error', reject)
    ps.once('close', (code) => {
      if (code !== 0) return reject(Object.assign(new Error(String(err).trim() || `Start-Process exited with ${code}`), { code: 'SHELL_START' }))
      const exited = out.match(/KOZO_EXITED=(-?\d*)/)
      if (exited) return resolve({ exitedCode: exited[1] === '' ? null : Number(exited[1]) })
      const pid = out.match(/KOZO_PID=(\d+)/)?.[1]
      resolve({ pid: pid ? Number(pid) : undefined })
    })
  })
}

async function doLaunch(id) {
  const game = gamesQ.getGame(id)
  if (!game) throw new Error('Game not found')
  // Back up the save before the game can touch it (quick: unchanged files are
  // already stored; gives up after a few seconds rather than delay the launch). It runs
  // off the main process now, so KoZo keeps answering while it waits (issue #55).
  try { await require('./services/autoSaveBackup').beforePlayWithin(game) } catch {}

  const fs = require('fs')

  // Decide launch method. The local exe wins whenever it's a real file —
  // this is what lets you mark a cracked game as Steam-linked (for the schema
  // + cover art) and still launch the patched copy on disk instead of Steam.
  // Steam URI is only the fallback for owned-but-not-installed Steam games
  // where we have no executable to spawn directly.
  // A game played through Steam starts through Steam (steam://run), never its file:
  // started directly, a game like Halls of Torment says "Could not initialize the Steam
  // API" (it needs Steam to hand it its connection). Games with no launcher, launcher
  // files and store links keep their own way.
  const viaSteam = !!game.steam_app_id && game.source === 'steam' && !game.is_cracked && !game.launch_file && !game.launch_uri
  const hasUsableLocalExe =
    !viaSteam &&
    !!game.install_path &&
    !!game.exe_name &&
    !/^steam_\d+\.exe$/i.test(game.exe_name) &&   // sync placeholder
    fs.existsSync(path.join(game.install_path, game.exe_name))

  // A launcher file (.bat / .cmd / .lnk) wins when it's there: it is how the
  // copy on disk expects to be started. Run from its own folder, like a
  // double-click; processWatcher picks the game up by exe_name as usual.
  if (game.launch_file && fs.existsSync(game.launch_file)) {
    // A .bat exits once it has started the game, so don't wait on it.
    await shellStart(game.launch_file, path.dirname(game.launch_file), { holdMs: 0 })
    return { launched: 'launcher', path: game.launch_file }
  }

  // A store launcher starts the game itself (Epic needs its sign-in; Xbox
  // games live in protected WindowsApps folders). services/launcherImport.js.
  if (game.launch_uri) {
    if (/^shell:AppsFolder\\/i.test(game.launch_uri)) {
      const { spawn } = require('child_process')
      const child = spawn('explorer.exe', [game.launch_uri], { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', (e) => logger.warn(`store launch failed for "${game.name}": ${e.message}`))
      child.unref()
      return { launched: 'store', uri: game.launch_uri }
    }
    if (/^(com\.epicgames\.launcher|goggalaxy):\/\//i.test(game.launch_uri)) {
      await shell.openExternal(game.launch_uri)
      return { launched: 'store', uri: game.launch_uri }
    }
  }

  if (hasUsableLocalExe) {
    const fullPath = path.join(game.install_path, game.exe_name)
    const { spawn } = require('child_process')

    // ShellExecute with -Verb RunAs — the only way to force the UAC elevation
    // prompt regardless of the exe's own manifest. Needed because a plain
    // CreateProcess (what spawn() uses) never shows that prompt itself: if the
    // manifest demands elevation it just fails, and if it doesn't but the exe
    // still needs admin (common with repacks writing into Program Files) it
    // launches "successfully" and then silently does nothing — which is what
    // made Play look like a dead button instead of an error.
    //
    // This USED to resolve the moment powershell.exe itself spawned, with
    // stdio ignored — so it reported success no matter what happened next.
    // Declining the UAC prompt, a blocked elevation, or a broken path all came
    // back as "launched" and Play looked dead (the logs show seven Play clicks
    // in two seconds). Now we run PowerShell to completion, ask Start-Process
    // for the real process via -PassThru, and report what actually happened.
    async function launchElevated() {
      logger.warn(`launching elevated (UAC) via ShellExecute: ${fullPath}`)
      // As in shellStart: the path and folder go in as environment variables, never pasted.
      const psLaunch = require('./lib/psLaunch')
      const { code, out, err } = await new Promise((resolve, reject) => {
        const ps = spawn('powershell.exe', psLaunch.startArgs({ elevated: true }),
          { windowsHide: true, env: psLaunch.startEnv(fullPath, game.install_path) })
        let out = '', err = ''
        ps.stdout.on('data', d => { out += d })
        ps.stderr.on('data', d => { err += d })
        // The UAC consent dialog blocks Start-Process until the user answers,
        // so this genuinely can sit for a while. Cap it, and treat a timeout as
        // "probably fine, prompt still open" rather than an error.
        const t = setTimeout(() => { resolve({ code: null, out, err, timedOut: true }) }, 90_000)
        ps.once('close', c => { clearTimeout(t); resolve({ code: c, out, err }) })
        ps.once('error', e => { clearTimeout(t); reject(e) })
      })

      if (code === 0 || code === null) {
        const pid = out.match(/KOZO_PID=(\d+)/)?.[1]
        return { launched: 'shell-elevated', path: fullPath, pid: pid ? Number(pid) : undefined }
      }

      // Win32 error 1223 = ERROR_CANCELLED, i.e. the user dismissed the prompt.
      // Worth naming exactly: it's the single most common reason Play "does
      // nothing", and it's not a bug the user can fix by clicking again.
      const msg = String(err || '').trim()
      logger.warn(`elevated launch failed for "${game.name}": ${msg || 'exit ' + code}`)
      if (/cancell?ed by the user|operation was cancell?ed|1223/i.test(msg)) {
        throw userError(
          `"${game.name}" needs administrator rights, and the Windows permission prompt was dismissed. ` +
          'Click Play again and choose Yes. If no prompt appears at all, your account may not be allowed to elevate.'
        )
      }
      throw new Error(
        `Windows refused to start "${game.name}" with administrator rights.\n\n${msg || `PowerShell exited with code ${code}.`}`
      )
    }

    // Remembered from a previous launch that needed elevation — skip straight
    // to it instead of repeating a doomed plain launch every time.
    if (game.run_as_admin) return await launchElevated()

    try {
      const r = await shellStart(fullPath, game.install_path)
      if (r.exitedCode !== undefined) {
        // It exited within 1.2s. That's either (a) a launcher stub that
        // handed off to the real game exe and quit — completely normal, lots
        // of repacks do this — or (b) the game dying instantly because it
        // couldn't write where it needed to without admin. Exit code doesn't
        // distinguish them (a silent admin-death is usually code 0), so ask
        // Windows whether anything named like this game is actually running.
        const alive = await isExeRunning(game.exe_name).catch(() => null)
        if (alive === false) {
          throw Object.assign(
            new Error(`exited immediately (code ${r.exitedCode}) and no "${game.exe_name}" process is running`),
            { code: 'EARLY_EXIT' })
        }
      }
      return { launched: 'spawn', path: fullPath }
    } catch (e) {
      // ShellExecute shows the admin prompt itself for exes that ask for it;
      // a dismissed prompt is the user's answer, not a reason to ask again.
      if (/cancell?ed by the user|operation was cancell?ed/i.test(e.message)) {
        throw userError(`"${game.name}" needs administrator rights, and the Windows permission prompt was dismissed. Click Play again and choose Yes.`)
      }
      // EACCES/EPERM/EARLY_EXIT all point the same way here: the exe needs
      // admin rights. Fall back to the elevated launch now, and remember it
      // so future Play clicks go straight there.
      logger.warn(`spawn failed (${e.code || e.message}) — retrying elevated: ${fullPath}`)
      const result = await launchElevated()
      try { gamesQ.updateGame(game.id, { run_as_admin: 1 }) } catch {}
      return result
    }
  }

  // Cracked games: never fall back to Steam — that's the wrong client.
  if (game.is_cracked) {
    // Distinguish "never configured" from "was configured but the file is
    // gone now" (moved install, renamed exe after an update, or the drive
    // it lives on isn't connected) — the generic message reads like Play is
    // just broken when really the path on disk changed out from under it.
    if (!game.install_path || !game.exe_name) {
      throw new Error(
        'KoZo has no game file for this game, so it can\'t start it. Open Edit and choose its exe.'
      )
    }
    if (!fs.existsSync(game.install_path)) {
      throw new Error(
        `Can't find the game's folder anymore: ${game.install_path}. The game may have been moved or uninstalled, ` +
        'or it lives on a drive that isn\'t connected right now. Edit the game → Browse to re-point it.'
      )
    }
    throw new Error(
      `Found the folder, but not "${game.exe_name}" inside it: ${game.install_path}. ` +
      'the game may have been updated/reinstalled with a different exe. Edit the game → Browse to re-point it.'
    )
  }

  if (game.steam_app_id) {
    await shell.openExternal(`steam://run/${game.steam_app_id}`)
    // steam://run always "succeeds" from KoZo's side — Electron hands the URI
    // to the OS and gets no feedback on whether Steam actually found/launched
    // anything, so a game that isn't really there any more looks exactly like
    // Play doing nothing. When KoZo's OWN cached path is also stale (not just
    // unset — the folder/exe genuinely isn't there), surface that as a soft
    // heads-up rather than silence: Steam has its own install tracking and
    // may well launch it fine regardless, but if nothing happens this is why.
    const pathWasConfigured = !!game.install_path && !!game.exe_name
    const pathIsStale = pathWasConfigured && !fs.existsSync(game.install_path)
    const warning = pathIsStale
      ? `Sent to Steam. Heads up: KoZo's saved path for this game (${game.install_path}) no longer exists. If nothing launches, the game may need reinstalling, or its files moved to a new location. Try Scan PC, or Edit → Browse to re-point it.`
      : undefined
    return { launched: 'steam', via: 'steam://run', warning }
  }

  throw new Error('No way to launch. Set the install path and executable (Edit → Browse).')
}

// ── Crack discovery ──────────────────────────────────────────────────────────
// Games with emulator achievement data on this PC that aren't in the library.
// Read-only: it lists what it found, the user decides what (if anything) to add.
handle('crack:discover', async () => {
  return require('./services/crackDiscovery').discover()
})

handle('crack:dismissDiscovered', (appId) => {
  return require('./services/crackDiscovery').dismiss(appId)
})

// ── Sessions ─────────────────────────────────────────────────────────────────
handle('sessions:list', (filters) => sessionsQ.listSessions(filters))
handle('sessions:get', (id) => sessionsQ.getSession(id))
handle('sessions:getForGame', (gameId) => sessionsQ.listSessions({ gameId }))

// ── Achievements ──────────────────────────────────────────────────────────────
handle('achievements:listForGame', (gameId) => achievementsQ.listAchievementsForGame(gameId))
handle('achievements:listAll', (filters) => achievementsQ.listAllAchievements(filters))
handle('achievements:listUnlocksForGame', (gameId) => achievementsQ.listAchievementsForGame(gameId))
handle('achievements:addUnlock', (data) => { achievementsQ.addUnlock(data); bk(); return true })
handle('achievements:removeUnlock', (id) => { achievementsQ.removeUnlock(id); bk(); return true })
// Manual unlock toggle — the fallback for cracks whose emulator never persists
// unlocks to disk. Unlocking routes through emitNewUnlocks so the overlay toast,
// notification and XP check all fire exactly like a real detected unlock.
// A game played on a shared (rented) Steam account: what someone else unlocked there first, so
// Steam never showed it to you (steamAccounts.othersOnAccount; files only, no network).
handle('achievements:othersOnAccount', (gameId) => require('./services/steamAccounts').othersOnAccount(gameId))
// How far along each counted achievement is ("31 / 50"), from Steam's files on this PC.
handle('achievements:progress', (gameId) => require('./services/steamAccounts').progressFor(Number(gameId)))
// "I did these too": the ticked ones become yours, like Mark as Unlocked (source manual), dated
// now and tied to no session (when you got there isn't known), with one toast and the XP check.
handle('achievements:claim', (gameId, achievementIds) => {
  const db = require('./db/database').getDb()
  const game = gamesQ.getGame(Number(gameId))
  if (!game) throw new Error('Game not found')
  const unlocked_at = new Date().toISOString()
  const getAch = db.prepare('SELECT * FROM achievements WHERE id = ? AND game_id = ?')
  const claimed = []
  db.transaction(() => {
    for (const id of new Set((achievementIds || []).map(Number))) {
      const ach = getAch.get(id, game.id)
      if (!ach) continue
      if (achievementsQ.addUnlock({ achievement_id: ach.id, session_id: null, unlocked_at, source: 'manual' }) > 0) claimed.push({ ...ach, unlocked_at })
    }
  })()
  if (claimed.length) {
    // Ticked by hand: unlocked first by someone else on a shared account, or earned with an
    // emulator that saves nothing.
    logger.info(`achievements: ${claimed.length} marked by hand for "${game.name}"`)
    try { require('./services/achievementSync').emitNewUnlocks(game, claimed) } catch (e) { logger.warn('claim emit failed', { message: e.message }) }
    bk()
    broadcast('game:updated', game.id)
  }
  return { claimed: claimed.length }
})
handle('achievements:toggleManual', (achievementId) => {
  const db = require('./db/database').getDb()
  const ach = db.prepare('SELECT * FROM achievements WHERE id = ?').get(achievementId)
  if (!ach) throw new Error('Achievement not found')
  const existing = db.prepare('SELECT id FROM achievement_unlocks WHERE achievement_id = ?').get(achievementId)

  if (existing) {
    achievementsQ.removeUnlock(achievementId)
    // Silent XP re-check so totals stay consistent (check only toasts on level UP).
    try { require('./services/xpTracker').check({ reason: 'manual_lock' }) } catch {}
    bk()
    broadcast('game:updated', ach.game_id)
    return { unlocked: false }
  }

  const unlocked_at = new Date().toISOString()
  achievementsQ.addUnlock({ achievement_id: achievementId, session_id: null, unlocked_at, source: 'manual' })
  const game = gamesQ.getGame(ach.game_id)
  try {
    require('./services/achievementSync').emitNewUnlocks(game, [{ ...ach, unlocked_at }])
  } catch (e) {
    logger.warn('toggleManual emit failed', { message: e.message })
  }
  bk()
  broadcast('game:updated', ach.game_id)
  return { unlocked: true, unlocked_at }
})
// Automatically resolve a Steam appid by name and import the achievement list
// (for Xbox/Epic/etc.) — no App ID typing. Used on add and from GameDetail.
handle('achievements:autoImport', async (gameId) => {
  const { autoImportSchemaByName } = require('./services/achievementSync')
  // Explicit user action — force so "Re-import" refreshes an existing list
  // instead of bailing with reason 'already'.
  const res = await autoImportSchemaByName(gameId, { force: true })
  bk()
  return res
})

// Everything the Achievements hub tab needs in one round-trip: totals, the
// recent-unlocks feed, rarest unlocked trophies, and per-game completion.
handle('achievements:hub', () => {
  const db = require('./db/database').getDb()

  const totals = db.prepare(`
    SELECT COUNT(a.id) AS total, COUNT(au.id) AS unlocked
    FROM achievements a
    LEFT JOIN achievement_unlocks au ON au.achievement_id = a.id
  `).get()

  const recent = db.prepare(`
    SELECT au.unlocked_at, au.source,
           a.display_name, a.description, a.icon_url, a.global_unlock_percent,
           g.id AS game_id, g.name AS game_name
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    ORDER BY au.unlocked_at DESC
    LIMIT 60
  `).all()

  const rarest = db.prepare(`
    SELECT a.display_name, a.description, a.icon_url, a.global_unlock_percent,
           au.unlocked_at, g.id AS game_id, g.name AS game_name
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    WHERE a.global_unlock_percent IS NOT NULL
    ORDER BY a.global_unlock_percent ASC
    LIMIT 12
  `).all()

  const perGame = db.prepare(`
    SELECT g.id, g.name, g.banner_local_path, g.banner_url,
           COUNT(a.id) AS total, COUNT(au.id) AS unlocked
    FROM games g
    JOIN achievements a ON a.game_id = g.id
    LEFT JOIN achievement_unlocks au ON au.achievement_id = a.id
    GROUP BY g.id
    HAVING total > 0
    ORDER BY (CAST(COUNT(au.id) AS REAL) / COUNT(a.id)) DESC, g.name
  `).all()

  return { totals, recent, rarest, perGame }
})

// ── Game List ─────────────────────────────────────────────────────────────────
handle('gameList:list', (filters) => gameListQ.listGameListItems(filters))
handle('gameList:get', (id) => gameListQ.getGameListItem(id))
handle('gameList:add', async (data) => {
  // Game List cards are remote-only (no local download), so make sure the
  // stored banner_url is one that actually exists — the appid portrait 404s for
  // newer/unreleased titles. Resolve to the real art when needed.
  if (data?.steam_app_id) {
    try {
      const { resolveBannerUrl, getStoreArt } = require('./services/steamApi')
      const [bannerUrl, art] = await Promise.all([
        resolveBannerUrl(data.steam_app_id),
        getStoreArt(data.steam_app_id),
      ])
      data = { ...data, banner_url: bannerUrl }
      if (art?.genres?.length) data.genres = JSON.stringify(art.genres)
      if (art?.release_date) data.release_date = art.release_date
    } catch (e) {
      logger.warn(`Banner/genre resolve failed for game list add`, { steamAppId: data.steam_app_id, message: e.message })
      require('./services/steamApi').runGenreBackfill().catch(() => {})
    }
  }
  const r = gameListQ.addGameListItem(data); bk(); dealsListChanged(); return r
})
// opts.quiet: a change from the phone. It asks nothing on the PC (no rating window, no
// "plan it for this month" card): the phone already set the rating.
handle('gameList:update', (id, data, opts = {}) => {
  if (data?.status || data?.rating !== undefined) require('./services/steamApi').clearTasteProfile()
  const prev = data?.status ? gameListQ.getGameListItem(id) : null
  const r = gameListQ.updateGameListItem(id, data)
  // Mirror a status change onto the linked library game (and vice versa elsewhere).
  // Only on a real CHANGE: re-asserting the same status would clear a linked
  // game's Finished flag on any unrelated edit (rename, rating, list membership).
  if (data?.status && data.status !== prev?.status) {
    try { require('./services/statusSync').syncFromGameList(id, data.status) } catch (e) { logger.warn('statusSync from game list failed', { message: e.message }) }
    if (data.status === 'finished' && !opts.quiet) require('./services/statusSync').announceFinished({ listId: id })
    // Set Playing on the Game List: offer to plan it for this month (services/suggestions.js).
    if (data.status === 'playing' && !opts.quiet) {
      const linked = gameListQ.getGameListItem(id)?.game_id
      try { require('./services/suggestions').askPlan(linked ? { gameId: linked } : { listId: id }) } catch {}
    }
    // Dropped: offer to take its game out of the Library too.
    if (data.status === 'dropped' && !opts.quiet) {
      const linked = gameListQ.getGameListItem(id)?.game_id
      if (linked) try { require('./services/suggestions').askRemove({ gameId: linked }) } catch {}
    }
  }
  // Newly marked "upcoming" with no stored release date → fetch it right away so
  // the Upcoming tab shows the countdown immediately (not on the next backfill).
  if (data?.status === 'upcoming' && r?.steam_app_id && !r?.release_date) {
    setImmediate(async () => {
      try {
        const art = await require('./services/steamApi').getStoreArt(r.steam_app_id)
        if (art?.release_date) {
          gameListQ.updateGameListItem(id, { release_date: art.release_date })
          broadcast('game:updated', null)
        }
      } catch {}
    })
  }
  bk(); broadcast('game:updated', null); if (data?.status) dealsListChanged(); return r
})
handle('gameList:delete', (id) => { gameListQ.deleteGameListItem(id); bk(); dealsListChanged(); releasesPrune(); return true })
// Discounts' "On your Game List" follows the Game List at once (services/deals.js listChanged):
// a game taken off the list stayed there until the hourly refresh.
function dealsListChanged() { try { require('./services/deals').listChanged() } catch {} }
// Game List rows were deleted: the "Now out" panel drops the ones it named.
function releasesPrune() { try { require('./services/releaseWatch').prune() } catch {} }
// Game List → Library. Each row links to its library game when one exists
// (archived ones come back), otherwise a new library game is created from the
// row; Steam games get art/genres/achievements like a normal add. Non-Steam
// games have no exe yet, so playtime tracking starts once one is set in Edit.
handle('gameList:moveToLibrary', async (ids) => {
  const statusSync = require('./services/statusSync')
  const db = require('./db/database').getDb()
  const moved = []
  for (const id of (Array.isArray(ids) ? ids : [ids])) {
    const row = gameListQ.getGameListItem(id)
    if (!row) continue
    let game = db.prepare(`
      SELECT * FROM games
      WHERE id = @game_id
         OR (steam_app_id IS NOT NULL AND steam_app_id = @steam_app_id)
         OR lower(name) = lower(@name)
      LIMIT 1
    `).get({ game_id: row.game_id ?? -1, steam_app_id: row.steam_app_id ?? null, name: row.name })
    let created = false
    if (game) {
      if (game.is_archived) gamesQ.updateGame(game.id, { is_archived: 0 })
    } else {
      game = await addLibraryGame({
        name: row.name,
        steam_app_id: row.steam_app_id ?? null,
        exe_name: '',
        install_path: null,
        source: row.steam_app_id ? 'steam' : 'manual',
        is_installed: 0,
        banner_url: row.banner_url || null,
      }, { quick: true })
      created = true
    }
    if (row.game_id !== game.id) gameListQ.updateGameListItem(row.id, { game_id: game.id })
    if (statusSync.SHARED_STATUSES.has(row.status) && !game.completion_status) {
      try { statusSync.setGameStatus(game.id, row.status, { announce: false }) } catch {}
    }
    broadcast('game:updated', game.id)
    moved.push({
      listId: row.id, gameId: game.id, name: row.name, created,
      cover: game.banner_local_path ? null : (row.banner_url || game.banner_url || null),
      coverPath: game.banner_local_path || null,
      needsExe: !game.exe_name,
    })
  }
  bk(); dealsListChanged()
  return moved
})
handle('gameList:plannedMonths', () => gameListQ.plannedMonths())
// Play Plan board: one month's planned rows, plus how long each linked game
// was played inside that month (local month bounds come from the renderer).
handle('gameList:planBoard', (month, from, to) => {
  if (!/^\d{4}-\d{2}$/.test(String(month || ''))) return []
  return require('./db/database').getDb().prepare(`
    SELECT gl.*,
      (SELECT g.banner_local_path FROM games g WHERE g.id = gl.game_id) AS game_banner_local_path,
      (SELECT COALESCE(SUM(s.duration_seconds), 0) FROM sessions s
        WHERE s.game_id = gl.game_id AND s.started_at >= ? AND s.started_at < ?) AS month_seconds
    FROM game_list gl
    WHERE gl.planned_month = ?
    ORDER BY gl.is_favorite DESC, gl.display_order IS NULL, gl.display_order, gl.id
  `).all(String(from || ''), String(to || ''), month)
})
// Every month that has plans: how many games, and how many of them are done.
// Game List header: how many rows per status, and the average rating.
handle('gameList:statusCounts', () => {
  const db = require('./db/database').getDb()
  const out = { all: 0 }
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM game_list GROUP BY status').all()) { out[r.status] = r.n; out.all += r.n }
  const rt = db.prepare('SELECT COUNT(*) AS n, AVG(rating) AS avg FROM game_list WHERE rating IS NOT NULL AND rating > 0').get()
  out.rated = rt.n || 0
  out.avgRating = rt.avg || null
  return out
})
handle('gameList:planSummary', () => require('./db/database').getDb().prepare(`
  SELECT planned_month AS month, COUNT(*) AS total,
         SUM(CASE WHEN status = 'finished' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN status = 'dropped' THEN 1 ELSE 0 END) AS dropped
  FROM game_list WHERE planned_month IS NOT NULL
  GROUP BY planned_month ORDER BY planned_month
`).all())
handle('gameList:planMonth', (ids, month) => {
  const list = (Array.isArray(ids) ? ids : [ids]).map(Number).filter(Number.isFinite)
  const value = gameListQ.setPlannedMonth(list, month)
  bk()
  return value
})
handle('gameList:reorderPage', (filters, offset, pageIds) => {
  if (!Array.isArray(pageIds) || !pageIds.length) return false
  gameListQ.reorderGameListPage(filters || {}, Number(offset) || 0, pageIds)
  bk()
  return true
})


// ── Genres ────────────────────────────────────────────────────────────────────
handle('genres:distinct', () => gameListQ.distinctGenres())
// Genre backfill now runs on its own (app startup + after a backup restore —
// see runGenreBackfill() in services/steamApi.js). No manual UI trigger.

// ── Settings ──────────────────────────────────────────────────────────────────
handle('settings:get', (key) => settingsQ.getSetting(key))
// The saved look, read before the first paint (preload ui.bootLook, src/main.jsx). Read
// later through settings:get, the first frame showed the default purple accent and the
// tint theme's default purple hue until the answer came. Sync on purpose: two small
// SQLite reads, nothing else is waited on.
ipcMain.on('look:boot', (e) => {
  try { e.returnValue = { appearance: settingsQ.getSetting('appearance') || null, accent: settingsQ.getSetting('accent_color') || null } }
  catch { e.returnValue = null }
})
handle('settings:set', (key, value) => {
  const was = key === 'steam_user_id' ? settingsQ.getSetting(key) : null
  settingsQ.setSetting(key, value)
  if (key === 'steam_api_key') settingsQ.setSetting('steam_key_refused', '')   // a new key starts clean
  if (key === 'pad_wake_combo') require('./services/controllerWake').setCombo(value)
  if (key === 'pad_wake_hold_ms') require('./services/controllerWake').setHold(value)
  // The window, tray and KoZo's shortcuts take the accent color (appIcon.js).
  if (key === 'accent_color') { try { require('./appIcon').applyAccentIcon(value) } catch {} }
  // Another Steam account: nothing learned about the old one (privacy, sync errors) holds.
  if (key === 'steam_user_id' && String(was || '') !== String(value || '')) {
    try { require('./services/steamAccounts').forget(); require('./services/achievementSync').resetAccountState() } catch {}
    broadcast('steam:accounts-changed', null)
  }
  return true
})
handle('settings:getAll', () => settingsQ.getAllSettings())

// ── Controller (Settings > Shortcuts; services/controllerWake.js) ───────────
handle('controller:status', () => require('./services/controllerWake').status())
handle('controller:test', () => require('./services/controllerWake').test())
handle('controller:record', (on) => require('./services/controllerWake').record(!!on))
handle('controller:takeWake', () => require('./services/controllerWake').takeWake())

// ── Active sessions (from process watcher) ───────────────────────────────────
// Cross-check each entry against the games table so a stale in-memory session
// for a deleted game can never bleed into the UI.
handle('sessions:active', () => {
  const { getActiveSessions, getDetectingGames } = require('./services/processWatcher')
  const map = getActiveSessions()
  const out = []
  for (const [gameId, session] of map.entries()) {
    const game = gamesQ.getGame(gameId)
    if (!game) continue   // game was removed from library, skip
    out.push({ gameId, ...session, game_name: session.game_name || game.name })
  }
  // Optimistic "Now Playing": games detected but whose session hasn't officially
  // started yet (still inside the sensitivity window) — shown as `pending` so the
  // sidebar card + cover LIVE badge appear ~one poll after launch.
  for (const [gameId, info] of getDetectingGames().entries()) {
    if (map.has(gameId)) continue
    const game = gamesQ.getGame(gameId)
    if (!game) continue
    out.push({ gameId, game_name: info.game_name || game.name, started_at: info.started_at, pending: true, idle: false, idle_seconds: 0 })
  }
  return out
})

handle('watcher:pause',  () => { require('./services/processWatcher').pause();  return true })
handle('watcher:resume', () => { require('./services/processWatcher').resume(); return true })

// ── File picker for game executable ─────────────────────────────────────────
// The game's program, or a launcher file (.bat / .cmd / .lnk) that starts it.
// For a launcher, `launch_file` is what Play runs and `exe_name` is the best
// guess at the real game program in the same folder (what KoZo watches for
// playtime); `candidates` lists the other .exe files there, biggest first.
const HELPER_EXE = /^(unins|uninstall|setup|install|vc_?redist|dxsetup|dxwebsetup|crashreport|crashhandler|unitycrashhandler|ue4prereq|uerprereq|easyanticheat|be_?service|launcherpatcher|updater|notification_helper|cefprocess|quicksfv)/i
function exeCandidates(dir) {
  const fs = require('fs')
  const out = []
  const scan = (d, depth) => {
    let entries = []
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(d, e.name)
      if (e.isFile() && /\.exe$/i.test(e.name) && !HELPER_EXE.test(e.name)) {
        try { out.push({ exe_name: e.name, install_path: d, size: fs.statSync(full).size }) } catch {}
      } else if (e.isDirectory() && depth < 2 && !/^(redist|_commonredist|directx|support|__installer|engine)$/i.test(e.name)) {
        scan(full, depth + 1)
      }
    }
  }
  scan(dir, 0)
  return out.sort((x, y) => y.size - x.size).slice(0, 8)
}

handle('dialog:pickExe', async (defaultPath) => {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const opts = {
    title: 'Select the game (.exe) or its launcher (.bat, .cmd, shortcut)',
    properties: ['openFile'],
    filters: [
      { name: 'Games and launchers', extensions: ['exe', 'bat', 'cmd', 'lnk'] },
      { name: 'All files', extensions: ['*'] },
    ],
  }
  if (defaultPath && typeof defaultPath === 'string') opts.defaultPath = defaultPath
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || !result.filePaths?.[0]) return null
  const full = result.filePaths[0]
  const ext = path.extname(full).toLowerCase()
  if (ext === '.lnk') {
    // A shortcut straight to an .exe is that .exe (its arguments kept by
    // launching through the shortcut); anything else is treated like a .bat.
    let target = null
    try { target = require('electron').shell.readShortcutLink(full).target } catch {}
    if (target && /\.exe$/i.test(target)) {
      return { exe_name: path.basename(target), install_path: path.dirname(target), full_path: target, launch_file: full }
    }
  }
  if (ext === '.bat' || ext === '.cmd' || ext === '.lnk') {
    const dir = path.dirname(full)
    const candidates = exeCandidates(dir)
    return {
      launch_file: full,
      exe_name: candidates[0]?.exe_name || null,
      install_path: candidates[0]?.install_path || dir,
      candidates,
      full_path: full,
    }
  }
  return {
    exe_name: path.basename(full),
    install_path: path.dirname(full),
    full_path: full,
    launch_file: null,
  }
})

// .exe files near a folder (the "which program is the game?" step after
// picking a launcher).
handle('dialog:exeCandidates', (dir) => (dir ? exeCandidates(String(dir)) : []))

// Pick an image and return its bytes as a data: URL so the renderer can load it
// into a <canvas> WITHOUT cross-origin canvas tainting (the kozo:// protocol is a
// different origin, which would taint the canvas and break toDataURL()). Used by
// the crop modal as its source image.
const PICK_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp',
}
handle('image:pickData', async () => {
  const fs = require('fs')
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const opts = {
    title: 'Select an image',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
  }
  const result = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
  if (result.canceled || !result.filePaths?.[0]) return null
  const src = result.filePaths[0]
  const ext = (path.extname(src) || '.png').toLowerCase()
  const mime = PICK_MIME[ext] || 'image/png'
  const buf = fs.readFileSync(src)
  return { dataUrl: `data:${mime};base64,${buf.toString('base64')}` }
})

// Persist a cropped image (data: URL from the crop modal's canvas) into userData.
// Always writes a .png/.jpg for predictable, high-quality output.
handle('image:saveCropped', async ({ kind, dataUrl } = {}) => {
  const { app } = require('electron')
  const fs = require('fs')
  if (!dataUrl || typeof dataUrl !== 'string') throw new Error('No image data')
  const m = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,(.+)$/)
  if (!m) throw new Error('Unsupported image data')
  const ext = m[1] === 'jpeg' ? '.jpg' : `.${m[1]}`
  const dir = path.join(app.getPath('userData'), 'profile')
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  const safeKind = ['banner', 'avatar', 'cover'].includes(kind) ? kind : 'image'
  const dest = path.join(dir, `${safeKind}-${Date.now()}${ext}`)
  fs.writeFileSync(dest, Buffer.from(m[2], 'base64'))
  return { path: dest }
})

// ── List currently running processes (for AddGame/EditGame exe picker) ─────
handle('processes:listRunning', async () => {
  const { listRunningProcesses } = require('./services/processWatcher')
  return listRunningProcesses()
})

// ── Steam (stub — wired in Steam API step) ────────────────────────────────────
handle('steam:testKey', async (key) => {
  const { testApiKey } = require('./services/steamApi')
  return testApiKey(key)
})

handle('steam:search', async (query, opts) => {
  const { searchGames } = require('./services/steamApi')
  return searchGames(query, { strict: opts?.strict === true })
})

handle('steam:getStoreArt', async (appId) => {
  const { getStoreArt } = require('./services/steamApi')
  return getStoreArt(appId)
})

// Privacy-class failure from the game's last Steam sync, so GameDetail can show
// an inline "profile is private" warning without a manual diagnose.
// Re-test whether Steam will serve unlocks and correct the stored privacy flag.
// Used by the Settings banner's re-check button.
handle('steam:recheckPrivacy', () =>
  require('./services/achievementSync').revalidateProfilePrivacy())

handle('steam:lastSyncError', (gameId) =>
  require('./services/achievementSync').getLastSyncError(gameId))

// End-to-end tracking self-test: synthetic crack file → real scanner → real DB
// unlock → real overlay toast. Push-button proof the critical pipeline works.
handle('tracking:selfTest', () => require('./services/trackingSelfTest').runSelfTest())

// ── App version / updates ─────────────────────────────────────────────────────
handle('app:getVersion', () => require('electron').app.getVersion())
handle('app:checkForUpdates', () => require('./services/appUpdater').checkForUpdates())
handle('app:updateState', () => require('./services/appUpdater').getState())
handle('app:installUpdate', (opts) => require('./services/appUpdater').installUpdate(opts || {}))
// "What's new", shown once after an update. When, and why not: appUpdater.whatsNewPlan.
handle('app:whatsNew', async () => {
  const settingsQ = require('./db/queries/settings')
  const up = require('./services/appUpdater')
  const current = require('../package.json').version
  const plan = up.whatsNewPlan({
    seen: settingsQ.getSetting('last_seen_version'), current,
    packaged: require('electron').app.isPackaged, state: up.getState().state,
  })
  if (plan.record) settingsQ.setSetting('last_seen_version', current)
  return plan.show ? up.notesFor(current) : null
})
// Settings > About > Report a problem: the text and the link, private details taken out. Sends nothing.
handle('app:report', (opts) => require('./services/problemReport').report(opts || {}))
// Settings > About > What's new: this version's notes, any time.
handle('app:releaseNotes', () => require('./services/appUpdater').notesFor(require('../package.json').version))

// Resolve a SteamID64 from a profile URL / custom name / raw ID. Uses the passed
// key if given (onboarding, before it's saved), else the stored key.
handle('steam:resolveId', async (input, apiKeyOverride) => {
  const { resolveSteamId } = require('./services/steamApi')
  const apiKey = apiKeyOverride || settingsQ.getSetting('steam_api_key')
  return resolveSteamId(input, apiKey)
})

// Lightweight "what does Steam say about this game right now" probe.
// Lets the UI prove that achievement sync is reaching Steam and surfaces
// the actual failure reason (private profile, missing schema, etc).
handle('steam:diagnose', async (gameId) => {
  const steamApi = require('./services/steamApi')
  const game = gamesQ.getGame(gameId)
  if (!game) return { error: 'game_not_found' }
  if (!game.steam_app_id) return { error: 'not_steam_linked' }
  const apiKey  = settingsQ.getSetting('steam_api_key')
  const steamId = settingsQ.getSetting('steam_user_id')
  if (!steamId) return { error: 'no_steam_id' }

  // Keyless diagnose — probe the public community XML feed instead.
  if (!apiKey) {
    const xml = await steamApi.getPlayerAchievementsXml(game.steam_app_id, steamId)
    const db = require('./db/database').getDb()
    const local = db.prepare(`
      SELECT COUNT(a.id) AS total, COUNT(au.id) AS unlocked
      FROM achievements a
      LEFT JOIN achievement_unlocks au ON au.achievement_id = a.id
      WHERE a.game_id = ?
    `).get(gameId)
    return {
      ok: !xml.error,
      keyless: true,
      steam_app_id: game.steam_app_id,
      schema_count: xml.error ? 0 : xml.schema.length,
      steam_unlocks: xml.error ? 0 : xml.unlocks.length,
      local_total: local.total,
      local_unlocked: local.unlocked,
      error: xml.error,
    }
  }

  const profile = await steamApi.getPlayerSummary(apiKey, steamId)
  if (!profile) return { error: 'profile_not_found' }

  let schemaCount = 0
  try {
    const schema = await steamApi.getSchemaForGame(game.steam_app_id, apiKey)
    schemaCount = schema.length
  } catch (e) {
    return { error: 'schema_fetch_failed', detail: e.message }
  }

  const player = await steamApi.getPlayerAchievements(game.steam_app_id, apiKey, steamId)
  const db = require('./db/database').getDb()
  const local = db.prepare(`
    SELECT
      COUNT(a.id) AS total,
      COUNT(au.id) AS unlocked
    FROM achievements a
    LEFT JOIN achievement_unlocks au ON au.achievement_id = a.id
    WHERE a.game_id = ?
  `).get(gameId)

  return {
    ok: !player.error,
    profile_name: profile.persona_name,
    steam_app_id: game.steam_app_id,
    schema_count: schemaCount,
    steam_unlocks: player.unlocks.length,
    local_total: local.total,
    local_unlocked: local.unlocked,
    error: player.error,
  }
})

// Names for the accounts in a local scan's report.
function withPersonas(accounts) {
  try {
    const known = require('./services/steamAccounts').knownAccounts()
    const own = settingsQ.getSetting('steam_user_id')
    return accounts.map(a => {
      const k = known.find(x => x.steamId === a.steamId)
      return { ...a, persona: k?.persona || k?.accountName || '', connected: a.steamId === own }
    })
  } catch { return accounts }
}

handle('steam:refresh', async (gameId) => {
  const { refreshGameData } = require('./services/steamApi')
  const { syncPlayerUnlocks } = require('./services/achievementSync')
  const { scanGameForCrackAchievements } = require('./services/crackWatcher')

  const game = gamesQ.getGame(gameId)

  // For cracked games: schema fetch is best-effort (needed to populate the
  // achievement list). If Steam rejects it (403, no key, etc.) we continue
  // anyway — the crack file scan is the real source of truth for unlocks.
  let result = {}
  try {
    result = await refreshGameData(gameId) || {}
  } catch (schemaErr) {
    if (!game?.is_cracked) throw schemaErr   // real failure for official games
    logger.warn(`steam:refresh: schema skipped for cracked game "${game?.name}": ${schemaErr.message}`)
    result = { schemaSkipped: true, schemaError: schemaErr.message }
  }

  let playerSync = { added: 0 }
  // Steam's own files on this PC, for every account the game was played on: no network, and no
  // privacy setting in the way.
  let local = { added: 0, accounts: [] }
  if (!game?.is_cracked) {
    local = await require('./services/steamStatsWatcher').scanGameOnce(gameId).catch(() => ({ added: 0, accounts: [] }))
    playerSync = await syncPlayerUnlocks(gameId).catch(() => ({ added: 0 }))
  }

  // Same mid-session gate as crack:scanGame below: GameDetail auto-fires this
  // on page open, and `fresh` alone would force the install-tree walk while the
  // game streams off the same disk.
  const walkOk = (() => { try { return !require('./services/processWatcher').isSessionActive() } catch { return true } })()
  const crackScan = await scanGameForCrackAchievements(gameId, { fresh: true, allowWalk: walkOk, catchUp: true })
    .catch(() => ({ added: 0, hits: [], scannedPaths: [] }))

  return {
    ...result,
    playerUnlocksAdded: (playerSync.added || 0) + (local.added || 0),
    playerSyncReason: playerSync.reason,
    local: { added: local.added || 0, accounts: withPersonas(local.accounts || []) },
    account: require('./services/achievementSync').accountState(),
    crackUnlocksAdded: crackScan.added,
    crackHits: crackScan.hits,
    crackScannedPaths: crackScan.scannedPaths,
    isCracked: !!game?.is_cracked,
  }
})

handle('crack:scanGame', async (gameId) => {
  const { scanGameForCrackAchievements } = require('./services/crackWatcher')
  // Manual check from the UI — bypass the failed-schema-fetch backoff AND the
  // poll's cached directory walk. BUT: GameDetail auto-fires this on page open,
  // and `fresh` alone forced a synchronous install-tree readdirSync walk even
  // mid-session (blocking the main process while the game streams off the same
  // disk). allowWalk gates the walk on no-session; fixed candidate paths + the
  // live watcher fully cover in-session unlocks. catchUp: found unlocks may be
  // old — timestamp-less ones store NULL, not a fake "today".
  const inSession = (() => { try { return require('./services/processWatcher').isSessionActive() } catch { return false } })()
  return scanGameForCrackAchievements(gameId, { forceSchema: true, fresh: true, allowWalk: !inSession, catchUp: true })
})
handle('crack:scanAll', async () => {
  const { scanAllCrackedGames } = require('./services/crackWatcher')
  return scanAllCrackedGames()
})

// Structured diagnosis: emulator family, config vs stored appid, every existing
// candidate file with its parsed unlock count, and a plain-language verdict.
handle('crack:diagnose', (gameId) => {
  const { diagnoseGame } = require('./services/crackWatcher')
  return diagnoseGame(gameId)
})

// Write the achievement list into a Goldberg crack's steam_settings so the
// emulator starts tracking and saving unlocks (some repacks ship without it —
// the game then never records ANY achievement, however long it's played).
handle('crack:enableAchievements', async (gameId) => {
  const { enableGoldbergAchievements } = require('./services/crackWatcher')
  return enableGoldbergAchievements(gameId)
})

// ── PC Scanner ────────────────────────────────────────────────────────────────
handle('scanner:getDefaultPaths', () => {
  const { getDefaultScanPaths } = require('./services/pcScanner')
  return getDefaultScanPaths()
})

// Name → Steam match, kept for the session so a rescan doesn't look names up again.
const scanMatchCache = new Map()

// One scan at a time: a press while one runs (another page, Settings, a second click) gets
// the same answer instead of starting a second walk over every folder.
let scanRunning = null
handle('scanner:scan', (paths) => {
  if (!scanRunning) scanRunning = scanNow(paths).finally(() => { scanRunning = null })
  return scanRunning
})
async function scanNow(paths) {
  const { scanInWorker } = require('./services/scanWorker')
  const { findAppByName } = require('./services/steamApi')
  const fsx = require('fs')
  const pathMod = require('path')
  const db = require('./db/database').getDb()

  // Existing library: track both install paths AND steam appids for dedup
  const { sameGameFolder } = require('./services/pcScanner')
  const { nameKey } = require('./services/steamGridDb')
  const existingRows = db.prepare('SELECT name, install_path, steam_app_id FROM games').all()
  const existingAppIds = new Set(existingRows.filter(g => g.steam_app_id).map(g => String(g.steam_app_id)))
  // Steam's own library folders are always looked at, also ones added after the scan list was
  // saved (a D: and an E: library were never scanned). Not in a test run: only its own folders.
  if (!process.env.KOZO_SMOKE) {
    try {
      const libs = require('./services/installCheck').steamLibraries().map(l => pathMod.join(l, 'steamapps', 'common'))
      paths = [...(paths || []), ...libs]
    } catch {}
  }
  // The same folder, one inside the other, or the same name: which file the scan chose this
  // time doesn't make it another game.
  const libraryRowFor = (g) => existingRows.find(r => sameGameFolder(r.install_path, g.install_path) || (nameKey(g.name) && nameKey(r.name) === nameKey(g.name)))

  // Skip folders that aren't there (an unplugged drive) and folders inside
  // another selected folder (C:\ already covers C:\...\steamapps\common).
  const norm = (p) => pathMod.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase()
  const existing = [...new Set((paths || []).filter(p => { try { return fsx.existsSync(p) } catch { return false } }).map(p => pathMod.resolve(p)))]
  const roots = existing.filter(p => !existing.some(o => o !== p && norm(p).startsWith(norm(o) + pathMod.sep)))

  // Every folder scans in its own worker, in parallel; the app stays usable.
  let foldersDone = 0
  broadcast('scanner:progress', { stage: 'folders', done: 0, total: roots.length })
  const perRoot = await Promise.all(roots.map(p => scanInWorker(p).then(r => {
    broadcast('scanner:progress', { stage: 'folders', done: ++foldersDone, total: roots.length })
    return r
  })))

  const results = []
  const seenPath = new Set()
  const seenAppId = new Set()
  for (const list of perRoot) {
    for (const g of list) {
      const pathKey = g.install_path.toLowerCase()
      if (seenPath.has(pathKey)) continue
      // Dedup duplicate appid within the same scan (e.g. same game in two folders)
      if (g.steam_app_id && seenAppId.has(String(g.steam_app_id))) continue
      seenPath.add(pathKey)
      if (g.steam_app_id) seenAppId.add(String(g.steam_app_id))
      results.push({ ...g, isInstalled: true })
    }
  }

  // Epic, GOG and Xbox know their own games, wherever those are installed. One scan finds them
  // all. A launcher that can't be read just adds nothing.
  if (!process.env.KOZO_SMOKE) try {
    const li = require('./services/launcherImport')
    const merged = li.mergeLauncherGames(results, await scanLaunchers({ match: false }))
    results.length = 0
    results.push(...merged)
    for (const g of results) if (g.steam_app_id) seenAppId.add(String(g.steam_app_id))
  } catch (e) { logger.warn('scanner: launchers could not be read', { message: e.message }) }

  // Enrich cracked games (no appid) by matching their name to a Steam title,
  // which gives them real cover art and a clean name, just like Add Game. Games
  // already in the library are skipped (nothing to add), and lookups are cached
  // and capped at 6 s each so one slow request can't stall the scan.
  const toMatch = process.env.KOZO_SMOKE ? [] : results.filter(g => !g.steam_app_id && g.name && !g.no_game_file && !libraryRowFor(g))
  const timeout = (ms) => new Promise(r => setTimeout(() => r(null), ms))
  let idx = 0, matched = 0
  if (toMatch.length) broadcast('scanner:progress', { stage: 'matching', done: 0, total: toMatch.length })
  async function worker() {
    while (idx < toMatch.length) {
      const g = toMatch[idx++]
      try {
        const key = g.name.toLowerCase()
        let match = scanMatchCache.get(key)
        if (match === undefined) {
          match = await Promise.race([findAppByName(g.name).catch(() => null), timeout(6000)])
          scanMatchCache.set(key, match || null)
        }
        if (match && !seenAppId.has(String(match.steam_app_id))) {
          seenAppId.add(String(match.steam_app_id))
          g.steam_app_id = match.steam_app_id
          g.name = match.name                 // use Steam's canonical title
          g.matched_from_name = true          // (cracked copy keeps is_cracked = 1)
        }
      } catch {}
      broadcast('scanner:progress', { stage: 'matching', done: ++matched, total: toMatch.length })
    }
  }
  await Promise.all(Array.from({ length: Math.min(10, toMatch.length) }, worker))

  // Mark which results are already in the library (after appid enrichment).
  for (const g of results) {
    g.alreadyInLibrary = !!g.alreadyInLibrary || !!libraryRowFor(g) || !!(g.steam_app_id && existingAppIds.has(String(g.steam_app_id)))
  }

  // Games already in KoZo (services/scanPlan.js). Each result is matched to its Library row.
  // What is certain is fixed right here: "installed again", and "the same game file in another
  // folder" (never for a removed game, never onto a drive that isn't there, and the game file is
  // never swapped by the scan itself). Everything else is offered on the card: bring a removed
  // game back, a new folder, a better game file.
  try {
    const plan = require('./services/scanPlan')
    const rows = db.prepare(`SELECT id, name, install_path, exe_name, launch_file, steam_app_id, is_archived, is_installed,
      completion_status, banner_local_path, banner_url, total_playtime_seconds, crack_dir FROM games`).all()
    const exists = (p) => { try { return !!p && fsx.existsSync(p) } catch { return false } }
    const driveGone = (p) => { const m = /^([a-z]):[\\/]/i.exec(String(p || '')); return !!m && !exists(m[1] + ':\\') }
    const taken = new Set()
    const fixes = []
    // Sure finds are matched first: a moved game's leftover folder (God of War Ragnarök's
    // _Redist with QuickSFV.EXE, an unsure file) could otherwise take the row by its folder and
    // leave the card with the real game file as a copy with nothing to fix.
    const doubtful = (g) => (g.exe_unsure || g.no_game_file ? 1 : 0)
    for (const g of results.slice().sort((a, b) => doubtful(a) - doubtful(b))) {
      let hit = plan.matchRow(g, rows, taken)
      // Another copy of a game matched above (a second game file inside that game's own
      // folder, the same Steam id, or the same name): it's in the Library, with nothing to add
      // or change. Each row is matched once, so this one used to show as a NEW game, named
      // after its folder (Dead Space's crack copy "voices38").
      const copy = !hit && g.alreadyInLibrary
      if (copy) hit = plan.matchRow(g, rows)
      if (!hit) continue
      const row = hit.row
      taken.add(row.id)
      const { auto, offer } = copy ? { auto: {}, offer: {} } : plan.planChanges(g, row, { exists, driveGone })
      if (auto.installed) fixes.push({ row, g, set: { is_installed: 1 } })
      if (auto.folder) fixes.push({ row, g, set: { install_path: auto.folder.to, is_installed: 1, ...(auto.folder.exe ? { exe_name: auto.folder.exe } : {}) }, from: auto.folder.from })
      g.alreadyInLibrary = true
      g.library = {
        id: row.id, name: row.name, status: row.completion_status || null, is_archived: row.is_archived ? 1 : 0,
        is_installed: (auto.installed || auto.folder) ? 1 : (row.is_installed ? 1 : 0),
        exe_name: auto.folder?.exe || row.exe_name || '', install_path: auto.folder?.to || row.install_path || '',
        launch_file: row.launch_file || null,
      }
      g.changes = offer
      if (auto.installed) g.fixed = { installed: true }
      if (auto.folder) g.fixed = { folder: auto.folder.to }
      g.library_cover_path = row.banner_local_path || null
      g.library_cover_url = row.banner_url || null
    }
    if (fixes.length) {
      db.transaction(() => { for (const f of fixes) gamesQ.updateGame(f.row.id, f.set) })()
      logger.info(`scanner: ${fixes.length} game(s) found again`, {
        games: fixes.map(f => f.set.install_path ? `${f.row.name}: ${f.from || '(no folder)'} -> ${f.set.install_path}` : `${f.row.name}: installed again`),
      })
      broadcast('game:updated', fixes.length === 1 ? fixes[0].row.id : null)
      broadcast('uninstalled:changed', null)
      bk()
    }
  } catch (e) {
    logger.warn('scanner: library pass failed', { message: e.message })
  }

  return results
}

// Scan PC, for games already in KoZo: the changes the user ticked (services/scanPlan.js).
// list = [{ id, restore, installed, install_path, exe_name, launch_file, picked }]. Never while
// that game runs (its session is tied to the file being watched), never a status change, never
// the Steam id.
handle('scanner:updateGames', async (list) => {
  const fsx = require('fs')
  const pathMod = require('path')
  const plan = require('./services/scanPlan')
  const pw = require('./services/processWatcher')
  const { isHelperExe } = require('./services/pcScanner')
  const exists = (p) => { try { return !!p && fsx.existsSync(p) } catch { return false } }
  const running = new Set()
  // Both are Maps keyed by game id.
  try { for (const id of pw.getActiveSessions().keys()) running.add(Number(id)) } catch {}
  try { for (const id of pw.getDetectingGames().keys()) running.add(Number(id)) } catch {}
  const updated = [], skipped = []
  for (const c of Array.isArray(list) ? list : []) {
    const row = gamesQ.getGame(Number(c?.id))
    if (!row) continue
    const skip = (reason) => skipped.push({ id: row.id, name: row.name, reason })
    if (running.has(row.id)) { skip('running'); continue }
    if (c.install_path && !exists(c.install_path)) { skip('folder gone'); continue }
    if (c.exe_name) {
      // The file can sit deeper than the game's folder (a Steam game keeps its root: Phantom
      // Blade Zero's PBZ.exe is under steam), so look where the scan saw it.
      const file = pathMod.join(c.exe_dir || c.install_path || row.install_path || '', c.exe_name)
      if (!exists(file)) { skip('file gone'); continue }
      if (pw.HARD_DENY?.has(String(c.exe_name).toLowerCase())) { skip('Windows program'); continue }
      if (!c.picked && isHelperExe(c.exe_name)) { skip('tool'); continue }
    }
    const patch = plan.patchFor(row, c, { exists })
    if (!Object.keys(patch).length) continue
    gamesQ.updateGame(row.id, patch)
    updated.push(row.id)
    logger.info(`scanner: updated "${row.name}"`, { patch })
    broadcast('game:updated', row.id)
  }
  if (updated.length) { broadcast('uninstalled:changed', null); bk() }
  return { updated: updated.length, skipped }
})

// ── Import from launchers (Epic, GOG, Xbox) ───────────────────────────────────
// Reads each launcher's own records (services/launcherImport.js), flags what
// the Library already has, and name-matches the rest to Steam for covers and
// genres, the same way Scan PC treats cracked games.
async function scanLaunchers({ match = true } = {}) {
  const li = require('./services/launcherImport')
  const { findAppByName } = require('./services/steamApi')
  const db = require('./db/database').getDb()
  const found = await li.readAll()
  const rows = db.prepare('SELECT install_path, name, launch_uri, steam_app_id FROM games').all()
  const paths = new Set(rows.filter(r => r.install_path).map(r => r.install_path.toLowerCase().replace(/[\\/]+$/, '')))
  const names = new Set(rows.map(r => String(r.name || '').trim().toLowerCase()))
  const uris = new Set(rows.filter(r => r.launch_uri).map(r => r.launch_uri.toLowerCase()))
  const appIds = new Set(rows.filter(r => r.steam_app_id).map(r => String(r.steam_app_id)))
  for (const g of found) {
    g.key = li.keyOf(g)
    g.alreadyInLibrary = paths.has(g.install_path.toLowerCase().replace(/[\\/]+$/, '')) ||
      names.has(g.name.toLowerCase()) || (g.launch_uri && uris.has(g.launch_uri.toLowerCase()))
  }
  const timeout = (ms) => new Promise(r => setTimeout(() => r(null), ms))
  const toMatch = match ? found.filter(g => !g.alreadyInLibrary) : []
  let i = 0
  async function worker() {
    while (i < toMatch.length) {
      const g = toMatch[i++]
      try {
        const k = g.name.toLowerCase()
        let match = scanMatchCache.get(k)
        if (match === undefined) {
          match = await Promise.race([findAppByName(g.name).catch(() => null), timeout(6000)])
          scanMatchCache.set(k, match || null)
        }
        if (match) {
          g.steam_app_id = match.steam_app_id
          if (appIds.has(String(match.steam_app_id))) g.alreadyInLibrary = true
        }
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, toMatch.length) }, worker))
  return found
}

// Found games the user hasn't added or dismissed yet (the Library strip).
function launcherSeen() {
  try { return new Set(JSON.parse(settingsQ.getSetting('launcher_seen') || '[]')) } catch { return new Set() }
}
let launcherPending = []
handle('launchers:pending', () => launcherPending)
handle('launchers:dismiss', (keys) => {
  const seen = launcherSeen()
  for (const k of (keys || [])) seen.add(k)
  settingsQ.setSetting('launcher_seen', JSON.stringify([...seen].slice(-2000)))
  launcherPending = launcherPending.filter(g => !seen.has(g.key))
  return true
})

// "Found automatically": on each launch, once nothing is playing, look for
// new launcher games and tell the Library. Local reads only (no Steam
// lookups; the review dialog does those). Nothing is added without the user.
// Once a day: each look starts reg.exe twice and a PowerShell (Xbox), which held KoZo still at a
// start. In between, the last answer (setting launcher_found, this PC only) is used.
const LAUNCHER_SCAN_EVERY_MS = 24 * 3600000
setTimeout(() => {
  require('./services/processWatcher').runWhenIdle('launcherScan', async () => {
    try {
      const seen = launcherSeen()
      let found = null
      const at = Number(settingsQ.getSetting('launcher_scan_at') || 0)
      if (Date.now() - at < LAUNCHER_SCAN_EVERY_MS) {
        try { found = JSON.parse(settingsQ.getSetting('launcher_found') || 'null') } catch {}
        // Added to the Library since: not new any more.
        if (Array.isArray(found)) {
          const inLib = new Set(require('./db/database').getDb().prepare('SELECT install_path FROM games WHERE install_path IS NOT NULL').all().map(r => r.install_path.toLowerCase().replace(/[\\/]+$/, '')))
          found = found.filter(g => !inLib.has(String(g.install_path || '').toLowerCase().replace(/[\\/]+$/, '')))
        }
      }
      if (!Array.isArray(found)) {
        found = (await scanLaunchers({ match: false })).filter(g => !g.alreadyInLibrary)
        settingsQ.setSetting('launcher_found', JSON.stringify(found))
        settingsQ.setSetting('launcher_scan_at', String(Date.now()))
      }
      launcherPending = found.filter(g => !g.alreadyInLibrary && !seen.has(g.key))
      if (launcherPending.length) {
        logger.info(`launchers: ${launcherPending.length} new game(s) found`)
        broadcast('launchers:found', launcherPending.length)
      }
    } catch (e) { logger.warn('launchers: scan failed', { message: e.message }) }
  })
}, 50000)

// Map the scanner's detected launcher to the persisted `source` so the library
// shows a correct Steam/Epic/GOG/Xbox/EA/Ubisoft badge (not a generic "Manual").
const TYPE_TO_SOURCE = {
  Steam: 'steam', Epic: 'epic', GOG: 'gog',
  Xbox: 'xbox', EA: 'ea', Ubisoft: 'ubisoft', Cracked: 'cracked',
}

handle('scanner:addGames', async (games) => {
  const { downloadBanner } = require('./services/steamApi')
  const db = require('./db/database').getDb()

  const { sameGameFolder } = require('./services/pcScanner')
  const sgdb = require('./services/steamGridDb')

  // Re-check dedup at add time (the modal data could be stale)
  const existingRows = db.prepare('SELECT name, install_path, steam_app_id FROM games').all()
  const existingAppIds = new Set(existingRows.filter(g => g.steam_app_id).map(g => String(g.steam_app_id)))
  const timeout = (ms) => new Promise(r => setTimeout(r, ms))

  // Not on Steam: SteamGridDB or GOG knows the real name and the cover. Asked before adding, so the
  // card and its Game List row have that name from the start, and a row kept from before is
  // found again instead of a second one appearing. A name the person typed stays.
  const list = (games || []).filter(g => !g.no_game_file || (g.exe_picked && g.exe_name))
  const offSteam = list.filter(g => !g.steam_app_id)
  const matches = new Map()
  let nextMatch = 0
  // A game with no launcher that is a Steam game is added AS that Steam game when its name is
  // Steam's exactly (accents and punctuation aside: "God of War - Ragnarok" is "God of War
  // Ragnarök"), so its page, art and achievements are Steam's and adding the Steam copy later
  // finds it instead of making a second one (the maker's God of War Ragnarok).
  const steamHits = new Map()
  const { findAppByName } = require('./services/steamApi')
  await Promise.all(Array.from({ length: Math.min(4, offSteam.length) }, async () => {
    while (nextMatch < offSteam.length) {
      const g = offSteam[nextMatch++]
      const m = await Promise.race([sgdb.matchGame(g.name).catch(() => null), timeout(6000)])
      if (m) matches.set(g, m)
      if (g.detected_type !== 'Cracked' && g.detected_type) continue
      const name = (!g.name_edited && sgdb.officialName(m)) || g.name
      const hit = await Promise.race([findAppByName(name).catch(() => null), timeout(6000)])
      if (hit?.steam_app_id && sgdb.nameKey(hit.name) === sgdb.nameKey(name)) steamHits.set(g, hit)
    }
  }))

  const added = []
  const bannerJobs = []
  const coverJobs = []
  for (const g0 of list) {
    const hit = steamHits.get(g0)
    const g = hit ? { ...g0, steam_app_id: hit.steam_app_id, name: g0.name_edited ? g0.name : hit.name } : g0
    try {
      const name = (!g.name_edited && !hit && sgdb.officialName(matches.get(g0))) || g.name
      // Skip true duplicates
      if (existingRows.some(r => sameGameFolder(r.install_path, g.install_path) || (sgdb.nameKey(name) && sgdb.nameKey(r.name) === sgdb.nameKey(name)))) continue
      if (g.steam_app_id && existingAppIds.has(String(g.steam_app_id))) continue

      const game = gamesQ.addGame({
        name,
        exe_name: g.exe_name || (g.steam_app_id ? `steam_${g.steam_app_id}.exe` : null),
        install_path: g.install_path || null,
        steam_app_id: g.steam_app_id || null,
        source: TYPE_TO_SOURCE[g.detected_type] || (g.steam_app_id ? 'steam' : 'manual'),
        is_cracked: g.is_cracked ? 1 : 0,
        is_installed: g.isInstalled === false ? 0 : 1,
        launch_uri: g.launch_uri || null,
        banner_url: g.steam_app_id
          ? `https://cdn.akamai.steamstatic.com/steam/apps/${g.steam_app_id}/library_600x900_2x.jpg`
          : null,
        banner_local_path: null,
      })
      // Picked by hand as a .bat or a shortcut: Play starts that, the exe is what gets watched.
      if (g.launch_file) { try { gamesQ.updateGame(game.id, { launch_file: g.launch_file }) } catch {} }
      added.push(game)
      try { require('./services/uninstalled').noteInstalled([game.id]) } catch {}
      try { gameListQ.ensureListRowForGame(game) } catch {}
      if (game.steam_app_id) existingAppIds.add(String(game.steam_app_id))
      existingRows.push({ name: game.name, install_path: game.install_path, steam_app_id: game.steam_app_id })

      // Download banner now so the library shows cover art immediately
      if (game.steam_app_id) {
        bannerJobs.push(
          downloadBanner(game.steam_app_id, game.id)
            .then(p => gamesQ.updateGame(game.id, { banner_local_path: p }))
            .catch(() => {})
        )
        // Steam store genres for auto-grouping — non-fatal on failure
        const { getStoreArt } = require('./services/steamApi')
        bannerJobs.push(
          getStoreArt(game.steam_app_id)
            .then(art => {
              if (art?.genres?.length) gamesQ.updateGame(game.id, { genres: JSON.stringify(art.genres) })
            })
            .catch(() => {})
        )
        const { fetchAndStoreAchievements } = require('./services/achievementSync')
        setImmediate(() => fetchAndStoreAchievements(game.id).catch(() => {}))
      } else {
        // No appid detected (Xbox/Epic/manual, or an unzipped/cracked game whose
        // folder had no steam_appid.txt) → auto-resolve the appid by name and
        // import the achievement list. For cracked games this stores manual_appid,
        // which the crack watcher and schema loader now use as a fallback — so
        // game3rb/AnkerGames-style unzipped games get achievement tracking too.
        const { autoImportSchemaByName } = require('./services/achievementSync')
        setImmediate(() => autoImportSchemaByName(game.id).catch(() => {}))
        coverJobs.push({ game, match: matches.get(g0) || null })
      }
    } catch (e) {
      logger.warn('scanner:addGames failed for one game', { message: e.message, name: g.name })
    }
  }
  if (added.length) claimPlays()
  if (bannerJobs.length) await Promise.allSettled(bannerJobs)
  if (added.length) broadcast('game:updated', null)

  // The covers, a few at a time. The window waits a moment so the cards arrive with them, and
  // a slow one still lands by itself. The big picture behind each comes after its cover.
  const coverOf = ({ game, match }) => new Promise(done => {
    sgdb.autoArt(game, { match, onCover: () => { broadcast('game:updated', game.id); done() } })
      .then(got => { if (got) broadcast('game:updated', game.id) })
      .catch(() => {})
      .finally(done)
  })
  let nextCover = 0
  const covers = Promise.all(Array.from({ length: Math.min(3, coverJobs.length) }, async () => {
    while (nextCover < coverJobs.length) await coverOf(coverJobs[nextCover++])
  }))
  await Promise.race([covers, timeout(10000)])
  if (added.length) bk()
  return { added: added.length }
})

// Look up the Steam profile for the saved (or supplied) Steam ID + API key.
// Auto-detect the logged-in Steam account from Steam's local loginusers.vdf —
// no more typing the SteamID64 by hand. Picks the MostRecent account, falling
// back to the newest Timestamp when several are saved.
handle('steam:detectUser', () => require('./services/steamStatsWatcher').detectLoggedInUser())

// Steam accounts on this PC and whose achievements count (services/steamAccounts.js):
// Settings > Connections > Steam accounts.
handle('steam:accounts', () => require('./services/steamAccounts').listAccounts())
handle('steam:accountState', () => require('./services/achievementSync').accountState())
handle('steam:hoursFor', (gameId) => require('./services/steamAccounts').hoursFor(gameId))
handle('steam:useAccount', (steamId) => require('./services/steamAccounts').useAccount(steamId))
handle('steam:setAccountMode', (steamId, mode) => require('./services/steamAccounts').setMode(steamId, mode))
handle('steam:removeForeign', () => require('./services/steamAccounts').removeForeign())
handle('steam:restoreUnlocks', (rows) => require('./services/steamAccounts').restoreUnlocks(rows))

// Real browser "Sign in with Steam" (OpenID) — fallback / account switching.
handle('steam:signIn', () => require('./services/steamOpenId').signIn())

// Store-page details (description, developers, screenshots) for the Upcoming popup.
handle('steam:storeDetails', (appId) => require('./services/steamApi').getStoreDetails(appId))
handle('steam:comingSoon', (feed, page) => require('./services/steamApi').getComingSoon(feed, page))
// Upcoming's Steam layout: Steam's store index for the weeks asked, ranked (services/steamCalendar.js).
handle('steam:calendar', (range) => require('./services/steamCalendar').get(range || {}))
// appIds → { [appid]: { portrait, hero, header, capsule } } real store art URLs.
handle('steam:tasteProfile', () => require('./services/steamApi').getTasteProfile())
handle('steam:picks', () => require('./services/steamApi').getPicks())
// Steam's own picks for Upcoming: the store's Personal Calendar, after a sign-in on
// Upcoming's "For you on Steam", from the connected Steam account (services/steamForYou.js).
handle('steam:forYou', () => {
  const fy = require('./services/steamForYou')
  fy.clearOldStoreLogin()
  return fy.forYou()
})
handle('steam:reviews', (appId) => require('./services/steamApi').getReviews(Number(appId)))
// Discount games (pages/Deals.jsx, services/deals.js).
handle('deals:list', (opts) => require('./services/deals').getDeals(opts || {}))
handle('deals:markSeen', () => require('./services/deals').markSeen())
// The next page of Steam's sales, when Discounts is scrolled to its end.
handle('deals:more', () => require('./services/deals').moreDeals())
// Every sale in one genre, for a search like "Horror" on Discounts.
handle('deals:byGenre', (tagId, page) => require('./services/deals').dealsByGenre(tagId, page))
handle('deals:saleMap', () => require('./services/deals').saleMap())
handle('deals:unseen', () => require('./services/deals').unseen())
handle('deals:unseenDetails', () => require('./services/deals').unseenDetails())
handle('deals:gamePrices', (appid) => require('./services/deals').gamePrices(appid))
handle('deals:priceHistory', (appid) => require('./services/deals').priceHistory(appid))
// The user's own IsThereAnyDeal key (Settings > Connections > Advanced), kept only once accepted.
handle('deals:setHistoryKey', async (key) => {
  const clean = String(key || '').trim()
  const t = await require('./services/priceHistory').testKey(clean)
  if (t.valid) settingsQ.setSetting('itad_key', clean)
  return t
})
handle('deals:setTarget', (appid, cents, meta) => require('./services/deals').setTarget(appid, cents, meta))
// Right-click "Tell me at its lowest price": an alert at the deepest discount it has had.
handle('deals:alertAtLowest', (appid, meta) => require('./services/deals').alertAtLowest(appid, meta))
// Smart suggestions: the corner card (services/suggestions.js, components/SuggestionCard.jsx).
handle('suggestions:list', () => require('./services/suggestions').list())
handle('suggestions:answer', (key, action) => require('./services/suggestions').answer(key, action))
handle('suggestions:prefs', () => require('./services/suggestions').prefs())
handle('suggestions:setPref', (kind, on) => require('./services/suggestions').setPref(kind, on))
handle('suggestions:check', () => { require('./services/suggestions').check({ force: true }); return true })
// The Discounts window's Add / Remove for the Game List.
handle('deals:listState', (appid) => require('./services/deals').listState(appid))
handle('deals:removeFromList', (appid) => require('./services/deals').removeFromList(appid))
// "I own this" on Discounts (services/ownedGames.js): a game bought where KoZo can't see it.
handle('deals:markOwned', (appid, owned = true) => { require('./services/ownedGames').setMarked(appid, !!owned); return require('./services/deals').listState(appid) })

// Steam wishlist into the Game List (services/wishlist.js).
handle('gameList:wishlistPreview', () => require('./services/wishlist').preview())
handle('gameList:wishlistImport', async (appids) => {
  const r = await require('./services/wishlist').importGames(appids)
  if (r.added) broadcast('game:updated', null)
  return r
})

// The developer's own announcements, for a game's page.
handle('steam:news', (appid) => require('./services/steamNews').getNews(appid))
// Games like (pages/GamesLike.jsx, Game Detail): steamApi.similarGames.
handle('steam:similar', (appId) => require('./services/steamApi').similarGames(Number(appId)))
// The second batch, when Games like is scrolled to its end.
handle('steam:similarMore', (appId) => require('./services/steamApi').similarMore(Number(appId)))
// Searching by genre: Steam's tags by name, and the games that carry one.
handle('steam:tags', async () => [...await require('./services/steamApi').getTagNames()].map(([id, name]) => ({ id, name })))
handle('steam:byGenre', (tagId, opts) => require('./services/steamApi').gamesByGenre(tagId, opts || {}))
handle('steam:appAssets', async (appIds) => Object.fromEntries(await require('./services/steamApi').getAppAssets(appIds, { allowStale: true })))

// Called when the Upcoming tab opens: warms the store-details cache for every
// upcoming game (so popups open instantly) AND backfills missing release dates
// — fixes released games (e.g. Dead Cells added long ago) sitting in "No date
// yet" forever. Serialized with a small delay to respect Steam's rate limits.
// Delegates to releaseWatch, which also updates CHANGED dates (delays).
handle('gameList:refreshUpcomingInfo', () => require('./services/releaseWatch').refreshUpcomingDates())
handle('releases:unseen', () => require('./services/releaseWatch').prune())
handle('releases:dismiss', (ids) => { require('./services/releaseWatch').dismiss(ids); return true })

// Returns persona name and avatar so the user can confirm the right account is loaded.
handle('steam:getProfile', async (overrides) => {
  const { getPlayerSummary } = require('./services/steamApi')
  const apiKey  = overrides?.apiKey  ?? settingsQ.getSetting('steam_api_key')
  const steamId = overrides?.steamId ?? settingsQ.getSetting('steam_user_id')
  if (!apiKey)  return { ok: false, reason: 'no_api_key' }
  if (!steamId) return { ok: false, reason: 'no_steam_id' }
  const profile = await getPlayerSummary(apiKey, steamId)
  if (!profile) return { ok: false, reason: 'not_found' }
  return { ok: true, profile }
})

// Re-download banners for all Steam games at 2x quality, plus re-resolve the
// remote cover URLs for Game List rows. Progress lives in main-process state so
// the Settings tab can leave/return mid-run and still show the live counter.
const bannerRefreshState = { running: false, done: 0, total: 0 }
handle('banners:refreshStatus', () => ({ ...bannerRefreshState }))
async function refreshAllBannersJob() {
  if (bannerRefreshState.running) return { alreadyRunning: true }

  const { refreshBanners, resolveBannerUrl } = require('./services/steamApi')
  const db = require('./db/database').getDb()
  const games = db.prepare('SELECT id FROM games WHERE steam_app_id IS NOT NULL').all()
  const listRows = db.prepare('SELECT id, steam_app_id FROM game_list WHERE steam_app_id IS NOT NULL').all()

  bannerRefreshState.running = true
  bannerRefreshState.done = 0
  bannerRefreshState.total = games.length + listRows.length
  broadcast('banners:refreshProgress', { ...bannerRefreshState })

  let upgraded = 0
  const queue = [
    ...games.map(g => ({ kind: 'game', id: g.id })),
    ...listRows.map(r => ({ kind: 'list', id: r.id, appId: r.steam_app_id })),
  ]
  async function worker() {
    for (;;) {
      const job = queue.shift()
      if (!job) return
      try {
        if (job.kind === 'game') {
          await refreshBanners(job.id)
        } else {
          const url = await resolveBannerUrl(job.appId)
          if (url) {
            gameListQ.updateGameListItem(job.id, { banner_url: url })
            // Re-resolving usually returns the SAME url, so bump the revision
            // or the browser just serves its cached copy and nothing changes.
            try {
              require('./db/database').getDb()
                .prepare('UPDATE game_list SET banner_rev = COALESCE(banner_rev, 0) + 1 WHERE id = ?')
                .run(job.id)
            } catch (_) {}
          }
        }
        upgraded++
      } catch {}
      bannerRefreshState.done++
      broadcast('banners:refreshProgress', { ...bannerRefreshState })
    }
  }
  // Small parallelism — 3 workers keep it much faster than the old sequential
  // loop without hammering Steam's CDN/rate limits.
  await Promise.all([worker(), worker(), worker()])

  bannerRefreshState.running = false
  broadcast('banners:refreshProgress', { ...bannerRefreshState })
  bk()
  broadcast('game:updated', null)
  return { upgraded }
}
handle('steam:refreshAllBanners', async () => {
  const r = await refreshAllBannersJob()
  // Games that aren't on Steam get their covers from SteamGridDB or GOG.
  try { if (await require('./services/steamGridDb').autoArtAll()) broadcast('game:updated', null) } catch {}
  return r
})

// ── SteamGridDB (covers for non-Steam games) ─────────────────────────────────
handle('sgdb:test', (key) => require('./services/steamGridDb').testKey(key))
// Which keys KoZo brings itself (Settings shows "built in" for those). `dev`: a copy run from the
// source, the only place the whole keys section is shown.
handle('keys:builtIn', () => {
  const d = require('./defaults')
  return { steamgriddb: !!d.STEAMGRIDDB_KEY, priceHistory: !!d.ITAD_KEY, discord: !!d.DISCORD_CLIENT_ID, discordId: d.DISCORD_CLIENT_ID || null, dev: !require('electron').app.isPackaged && process.env.KOZO_RENDERER !== 'dist' }
})
handle('sgdb:search', (name) => require('./services/steamGridDb').searchGame(name))
// Rate a finished game 1 to 10. The rating lives on the Game List row; a
// Library game without one gets its row created first.
handle('gameList:rate', ({ listId = null, gameId = null } = {}, rating) => {
  const value = rating == null ? null : Math.max(1, Math.min(10, Math.round(Number(rating))))
  let id = listId
  if (!id && gameId) {
    const g = gamesQ.getGame(Number(gameId))
    if (g) gameListQ.ensureListRowForGame(g)
    id = require('./db/database').getDb().prepare('SELECT id FROM game_list WHERE game_id = ? LIMIT 1').get(Number(gameId))?.id
  }
  if (!id) throw new Error('Game not found')
  gameListQ.updateGameListItem(id, { rating: value })
  require('./services/steamApi').clearTasteProfile()
  bk(); broadcast('game:updated', null)
  return value
})

// Every finished game, Library and Game List together (linked ones once),
// for the Finished tab: cover, rating, playtime, achievements, finish date.
handle('games:finished', () => require('./db/queries/games').listFinishedGames())
// The Finished page's own order (drag and drop): every finished game as [{ game_id, list_id }].
handle('games:orderFinished', (entries) => {
  if (!Array.isArray(entries)) return false
  const done = require('./db/queries/games').orderFinished(entries)
  bk()
  return done
})
// Hours in the last 30 days per game (Games like's "Because you played").
handle('games:playedLately', () => require('./db/queries/games').playedLately())

// Untrack a release from the Steam calendar. A row still marked Upcoming was
// only ever on the list because it was tracked, so it goes; a game you also
// set to Want to play / Playing stays on your list and just stops being watched.
handle('gameList:untrack', (id) => {
  const db = require('./db/database').getDb()
  const row = db.prepare('SELECT id, status FROM game_list WHERE id = ?').get(Number(id))
  if (!row) return false
  if (row.status === 'upcoming') gameListQ.deleteGameListItem(row.id)
  else db.prepare('UPDATE game_list SET release_watch = 0 WHERE id = ?').run(row.id)
  bk(); broadcast('game:updated', null); dealsListChanged(); releasesPrune()
  return true
})

// Every release-watched game (any status), for the calendar's Tracked shelf
// and the "Tracked" marks on its cards.
handle('gameList:tracked', () => require('./db/database').getDb().prepare(`
  SELECT id, game_id, steam_app_id, name, banner_url, status, release_date, genres, added_at
  FROM game_list WHERE release_watch = 1 ORDER BY release_date IS NULL, id
`).all())

// Settings → Appearance → Background: copy the chosen picture into KoZo's own
// folder (so moving or deleting the original doesn't break it) and return
// that path. Earlier wallpapers are removed. null when the dialog is cancelled.
handle('appearance:pickWallpaper', async () => {
  const { dialog, app } = require('electron')
  const fsx = require('fs')
  const pathMod = require('path')
  const r = await dialog.showOpenDialog({
    title: 'Choose a background picture',
    properties: ['openFile'],
    filters: [{ name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'] }],
  })
  if (r.canceled || !r.filePaths?.[0]) return null
  const src = r.filePaths[0]
  const dir = app.getPath('userData')
  for (const f of fsx.readdirSync(dir)) {
    if (/^wallpaper-\d+\./.test(f)) { try { fsx.unlinkSync(pathMod.join(dir, f)) } catch {} }
  }
  const dest = pathMod.join(dir, `wallpaper-${Date.now()}${pathMod.extname(src).toLowerCase()}`)
  fsx.copyFileSync(src, dest)
  return dest
})
handle('sgdb:searchGames', (q) => require('./services/steamGridDb').searchWithCovers(q))
handle('sgdb:grids', (sgdbId) => require('./services/steamGridDb').grids(sgdbId))
handle('sgdb:heroes', (sgdbId) => require('./services/steamGridDb').heroes(sgdbId))
handle('sgdb:apply', async (gameId, coverUrl, heroUrl) => {
  const g = await require('./services/steamGridDb').applyArt(Number(gameId), coverUrl, heroUrl)
  bk(); broadcast('game:updated', Number(gameId))
  return g
})
// Saving a key: store it, then fill covers for every non-Steam game in the background.
handle('sgdb:setKey', async (key) => {
  const settingsQ = require('./db/queries/settings')
  const clean = String(key || '').trim()
  if (clean) {
    const t = await require('./services/steamGridDb').testKey(clean)
    if (!t.valid) return t
  }
  settingsQ.setSetting('steamgriddb_key', clean)
  if (clean) {
    require('./services/processWatcher').runWhenIdle('sgdbAutoArt', () => {
      require('./services/steamGridDb').autoArtAll()
        .then(n => { if (n) broadcast('game:updated', null) })
        .catch(() => {})
    })
  }
  return { valid: true }
})

// One-time art repair: covers/heroes fetched before KoZo knew about Steam's
// hashed asset paths are wide headers or missing for newer titles. Re-run the
// image refresh once, when no game is running.
setTimeout(() => {
  try {
    const settingsQ = require('./db/queries/settings')
    if (settingsQ.getSetting('art_repair_v1') === '1') return
    require('./services/processWatcher').runWhenIdle('artRepair', async () => {
      try {
        await refreshAllBannersJob()
        settingsQ.setSetting('art_repair_v1', '1')
        logger.info('art repair: Steam covers and heroes refreshed')
      } catch (e) { logger.warn('art repair failed', { message: e.message }) }
    })
  } catch {}
}, 30000)

// Every launch, once idle: games that still have no cover (or a Steam game with
// no hero) get another try. Steam first (demos fall back to their full game),
// then SteamGridDB or GOG. A game that still finds nothing is left
// alone for 3 days (setting art_missing_tried) so this never hammers anything.
// One time: games the scanner named after their folder ("Command-and-Conquer-Generals-Zero-Hour")
// get a real name, and a cover picked by the better match: the old one took the search's first
// hit. A name the user changed isn't touched, because it no longer looks like a folder. Offline,
// it waits for the next launch.
async function tidyFolderNames() {
  const settingsQ = require('./db/queries/settings')
  const { tidyFolderName } = require('./services/pcScanner')
  const sgdb = require('./services/steamGridDb')
  const pw = require('./services/processWatcher')
  const db = require('./db/database').getDb()
  const rows = db.prepare('SELECT * FROM games WHERE steam_app_id IS NULL').all()
  for (const g of rows) {
    const tidy = tidyFolderName(g.name)
    if (!tidy) continue
    if (pw.isSessionActive()) return
    let match = null
    try { match = await sgdb.matchGame(tidy) } catch { return }
    const name = sgdb.officialName(match) || tidy
    db.transaction(() => {
      db.prepare('UPDATE games SET name = ? WHERE id = ?').run(name, g.id)
      db.prepare('UPDATE game_list SET name = ? WHERE game_id = ?').run(name, g.id)
    })()
    logger.info(`names: "${g.name}" is now "${name}"`)
    if (match) await sgdb.autoArt({ ...g, name }, { force: true, match })
    broadcast('game:updated', g.id)
  }
  settingsQ.setSetting('folder_names_v1', '1')
  bk()
}
setTimeout(() => {
  try {
    if (require('./db/queries/settings').getSetting('folder_names_v1') === '1') return
    require('./services/processWatcher').runWhenIdle('folderNames', () => {
      tidyFolderNames().catch(e => logger.warn('names: tidy failed', { message: e.message }))
    })
  } catch {}
}, 30 * 1000)

async function fillMissingArt() {
  const fsx = require('fs')
  const settingsQ = require('./db/queries/settings')
  const steamApi = require('./services/steamApi')
  const sgdb = require('./services/steamGridDb')
  // Looked at without waiting on the disk: a check per game before the first await held
  // KoZo still up to 1.5 s at a start in the maker's logs (issue #55).
  const has = (p) => (p ? fsx.promises.access(p).then(() => true, () => false) : Promise.resolve(false))
  let tried = {}
  try { tried = JSON.parse(settingsQ.getSetting('art_missing_tried') || '{}') } catch {}
  const now = Date.now()
  const rows = []
  for (const g of require('./db/database').getDb().prepare('SELECT * FROM games').all()) {
    if (tried[g.id] && now - tried[g.id] <= 3 * 86400000) continue
    if (!(await has(g.banner_local_path)) || (g.steam_app_id && !(await has(g.hero_local_path)))) rows.push(g)
  }
  let changed = 0
  for (const g of rows) {
    if (require('./services/processWatcher').isSessionActive()) break
    let got = false
    if (g.steam_app_id) {
      if (!(await has(g.banner_local_path))) {
        try {
          const p = await steamApi.downloadBanner(g.steam_app_id, g.id)
          require('./db/database').getDb().prepare('UPDATE games SET banner_local_path = ?, banner_rev = COALESCE(banner_rev, 0) + 1 WHERE id = ?').run(p, g.id)
          got = true
        } catch {}
      }
      if (!(await has(g.hero_local_path))) {
        try { await steamApi.downloadHero(g.steam_app_id, g.id); got = true } catch {}
      }
    }
    const fresh = require('./db/database').getDb().prepare('SELECT * FROM games WHERE id = ?').get(g.id)
    if (!fresh) continue   // deleted while this pass was running
    if (!(await has(fresh.banner_local_path)) && await sgdb.autoArt(fresh)) got = true
    if (got) { changed++; broadcast('game:updated', g.id); delete tried[g.id] }
    else tried[g.id] = now
  }
  settingsQ.setSetting('art_missing_tried', JSON.stringify(tried))
  if (changed) { bk(); logger.info(`art: filled missing covers for ${changed} game(s)`) }
}
// One time: covers downloaded before covers were stored at card size get
// shrunk too (1200x1800 → 600x900, about 6 MB less image memory per card).
setTimeout(() => {
  try {
    const settingsQ = require('./db/queries/settings')
    if (settingsQ.getSetting('covers_resized_v1') === '1') return
    require('./services/processWatcher').runWhenIdle('coversResize', async () => {
      const fsx = require('fs')
      const { shrinkCover } = require('./services/steamApi')
      const rows = require('./db/database').getDb().prepare('SELECT id, banner_local_path FROM games WHERE banner_local_path IS NOT NULL').all()
      let n = 0
      for (const g of rows) {
        if (require('./services/processWatcher').isSessionActive()) return   // try again next launch
        try { if (fsx.existsSync(g.banner_local_path) && shrinkCover(g.banner_local_path)) n++ } catch {}
        await new Promise(r => setImmediate(r))
      }
      settingsQ.setSetting('covers_resized_v1', '1')
      if (n) logger.info(`covers: shrank ${n} stored cover(s) to card size`)
    })
  } catch {}
}, 40000)

setTimeout(() => {
  require('./services/processWatcher').runWhenIdle('fillMissingArt', () => {
    fillMissingArt().catch(e => logger.warn('art: missing-art pass failed', { message: e.message }))
  })
}, 45000)

// ── App system settings (startup, minimize) ───────────────────────────────────
const TASK_NAME = 'KoZo_AutoStart'
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'

// Every Run-key value that could be KoZo, found by ENUMERATING the key rather
// than guessing names.
//
// This is why "turn startup off" didn't work: Electron names the Run value after
// the AppUserModelID when one is set, so the real entry was
// `com.kozo.gametracker`, while the cleanup only ever tried deleting "KoZo" and
// app.getName(). It also verified only the registry, never Task Scheduler, so it
// happily reported success while the entry sat there and the app kept starting.
// Names differ between dev and packaged builds too (electron.app.* forms), so
// matching on a fixed list can never be reliable — read what's actually there.
// Both lookups run without blocking: as execSync they froze KoZo about 0.1 s every time
// Settings > General opened (scripts/perf-check.js).
function runQuiet(file, args) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile(file, args, { encoding: 'utf8', windowsHide: true, timeout: 10000 }, (err, stdout) => err ? reject(err) : resolve(String(stdout || '')))
  })
}

async function findRunEntries() {
  const { app } = require('electron')
  const out = []
  let raw = ''
  try { raw = await runQuiet('reg', ['query', RUN_KEY]) } catch { return out }

  const selfExe  = String(process.execPath || '').toLowerCase()
  const selfPath = String(app.getAppPath?.() || '').toLowerCase()
  const knownNames = new Set([
    'kozo', String(app.getName?.() || '').toLowerCase(),
    'com.kozo.gametracker', 'com.kozo.gametracker.dev', // the AppUserModelID (main.js; .dev in a dev run)
    'electron.app.kozo', 'electron.app.electron',  // Electron's default naming
  ].filter(Boolean))

  for (const line of raw.split(/\r?\n/)) {
    // "    <name>    REG_SZ    <data>"
    const m = line.match(/^\s{4}(.+?)\s{4,}REG_[A-Z_]+\s{4,}(.*)$/)
    if (!m) continue
    const name = m[1].trim()
    const data = String(m[2] || '').toLowerCase()
    const isOurs =
      knownNames.has(name.toLowerCase()) ||
      (selfExe && data.includes(selfExe)) ||
      (selfPath && data.includes(selfPath)) ||
      /\bkozo\.exe/.test(data)
    if (isOurs) out.push(name)
  }
  return out
}

async function hasScheduledTask() {
  try {
    await runQuiet('schtasks', ['/query', '/tn', TASK_NAME])
    return true
  } catch { return false }
}

handle('app:getStartup', async () => {
  // Report the union of both mechanisms. Checking only one is how the toggle
  // ended up disagreeing with what Windows actually does at boot.
  const [task, runValues] = await Promise.all([hasScheduledTask(), findRunEntries()])
  return {
    openAtLogin: task || runValues.length > 0,
    method: task ? 'task_scheduler' : (runValues.length ? 'registry' : 'none'),
    entries: runValues,
  }
})

// The command Windows runs at logon. In a packaged build process.execPath is
// KoZo.exe → launching it bare starts the app. In dev it is electron.exe, and
// launching THAT bare opens Electron's default welcome window, so dev also
// passes the app directory. --startup tells main.js it was Windows that
// started KoZo (Start minimized applies only then).
function startupCommand() {
  const { app } = require('electron')
  return { execPath: process.execPath, args: [...(app.isPackaged ? [] : [app.getAppPath()]), '--startup'] }
}

function xmlEsc(v) { return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

// A plain `schtasks /create /sc ONLOGON` keeps Task Scheduler's defaults: it
// won't start on battery, kills KoZo after 72 hours and runs it at below
// normal priority. The XML form sets all of that explicitly.
function startupTaskXml({ execPath, args }, runLevel = 'HighestAvailable') {
  const user = [process.env.USERDOMAIN, process.env.USERNAME].filter(Boolean).join('\\')
  const argStr = args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Start KoZo when you sign in to Windows.</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled>${user ? `<UserId>${xmlEsc(user)}</UserId>` : ''}</LogonTrigger></Triggers>
  <Principals><Principal id="Author">${user ? `<UserId>${xmlEsc(user)}</UserId>` : ''}<LogonType>InteractiveToken</LogonType><RunLevel>${runLevel}</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>false</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings><StopOnIdleEnd>false</StopOnIdleEnd><RestartOnIdle>false</RestartOnIdle></IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>${xmlEsc(execPath)}</Command>${argStr ? `<Arguments>${xmlEsc(argStr)}</Arguments>` : ''}</Exec></Actions>
</Task>`
}

// Task Scheduler first (works even when KoZo runs as administrator, no UAC at
// boot), the Run key as a fallback. Both start KoZo with --startup.
async function registerStartup(taskName = TASK_NAME) {
  const { app } = require('electron')
  const { execSync } = require('child_process')
  const fs = require('fs')
  const os = require('os')
  const cmd = startupCommand()
  const tmp = path.join(os.tmpdir(), `kozo-startup-${process.pid}.xml`)
  try {
    // schtasks wants the XML as UTF-16 (with a BOM) to match its declaration.
    // The highest run level only registers while KoZo itself runs as
    // administrator (otherwise "Access is denied"), so a normal-level task is
    // the next try before falling all the way back to the Run key.
    for (const level of ['HighestAvailable', 'LeastPrivilege']) {
      fs.writeFileSync(tmp, '\ufeff' + startupTaskXml(cmd, level), 'utf16le')
      try {
        execSync(`schtasks /create /tn "${taskName}" /xml "${tmp}" /f`, { stdio: 'pipe', timeout: 5000 })
        break
      } catch (e) {
        if (level === 'LeastPrivilege') throw e
      }
    }
    // An older Run value would start a second copy next to the task.
    for (const name of await findRunEntries()) {
      try { execSync(`reg delete "${RUN_KEY}" /v "${name}" /f`, { stdio: 'pipe' }) } catch {}
    }
    return { ok: true, method: 'task_scheduler' }
  } catch (taskErr) {
    try {
      app.setLoginItemSettings({ openAtLogin: true, path: cmd.execPath, args: cmd.args })
      return { ok: true, method: 'registry' }
    } catch (regErr) {
      return { ok: false, error: regErr.message }
    }
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

handle('app:setStartup', async (enable) => {
  const { app } = require('electron')
  const { execSync } = require('child_process')
  const { execPath, args: launchArgs } = startupCommand()

  if (!enable) {
    // Remove EVERY entry that is actually there, then verify BOTH mechanisms.
    // The old version guessed at value names and only re-checked the registry,
    // so a surviving scheduled task — or a Run value under a name it didn't
    // guess — reported "off" while Windows kept starting the app.
    try { execSync(`schtasks /delete /tn "${TASK_NAME}" /f`, { stdio: 'pipe' }) } catch {}
    for (const args of [launchArgs, launchArgs.filter(a => a !== '--startup')]) {
      try { app.setLoginItemSettings({ openAtLogin: false, path: execPath, args }) } catch {}
    }
    for (const name of await findRunEntries()) {
      try { execSync(`reg delete "${RUN_KEY}" /v "${name}" /f`, { stdio: 'pipe' }) } catch {}
    }

    const [stillTask, stillRun] = await Promise.all([hasScheduledTask(), findRunEntries()])
    const stillOn   = stillTask || stillRun.length > 0
    if (stillOn) {
      logger.warn('app:setStartup(false): entries survived removal', { task: stillTask, run: stillRun })
    }
    return {
      ok: !stillOn,
      openAtLogin: stillOn,
      // A scheduled task created with /rl HIGHEST can need elevation to delete;
      // say so instead of silently claiming success.
      error: stillOn
        ? (stillTask
            ? 'A Windows scheduled task for KoZo could not be removed. It may need administrator rights.'
            : `Windows startup entries could not be removed: ${stillRun.join(', ')}`)
        : undefined,
    }
  }

  settingsQ.setSetting('startup_v2', '1')
  return registerStartup()
})

// One-time: startup entries made before --startup and the XML task existed
// are re-registered, so they gain the argument and the battery/time-limit fix.
setTimeout(() => {
  require('./services/processWatcher').runWhenIdle('startupUpgrade', async () => {
    try {
      // Only the installed app: a dev or smoke-test run must never point
      // Windows startup at electron.exe.
      if (!require('electron').app.isPackaged) return
      if (settingsQ.getSetting('startup_v2') === '1') return
      if (await hasScheduledTask() || (await findRunEntries()).length) {
        const r = await registerStartup()
        logger.info('startup entry upgraded', r)
      }
      settingsQ.setSetting('startup_v2', '1')
    } catch (e) { logger.warn('startup upgrade failed', { message: e.message }) }
  })
}, 30000)

// Big Picture runs the main window full screen while it's open.
// Graphics acceleration (read at startup by main.js from gpu.json).
function gpuFile() { return path.join(require('electron').app.getPath('userData'), 'gpu.json') }
handle('app:getGpu', () => {
  let saved = true
  try { saved = JSON.parse(require('fs').readFileSync(gpuFile(), 'utf8')).acceleration !== false } catch {}
  let active = true
  try { active = require('electron').app.getGPUFeatureStatus().gpu_compositing?.startsWith('enabled') ?? true } catch {}
  return { acceleration: saved, active }
})
handle('app:setGpu', (on) => {
  require('fs').writeFileSync(gpuFile(), JSON.stringify({ acceleration: !!on }))
  return !!on
})
handle('app:relaunch', () => {
  const { app } = require('electron')
  app.relaunch()
  app.isQuitting = true
  app.quit()
  return true
})

// true / false, or null when that isn't known (foregroundProbe.js).
handle('app:isInFront', () => {
  const f = require('./services/foregroundProbe').current()
  return f ? f.pid === process.pid : null
})

// Big Picture gets out of the way once a game starts (like Steam's does).
handle('app:minimize', () => {
  const win = require('./main').getMainWindow()
  if (win && !win.isDestroyed()) win.minimize()
  return true
})

// Big Picture after a game it started closes: back in front (Windows refuses
// a plain focus() from the background, so briefly always-on-top).
handle('app:bringToFront', () => {
  const { app } = require('electron')
  const win = require('./main').getMainWindow()
  if (!win || win.isDestroyed()) return false
  if (win.isMinimized()) win.restore()
  win.show()
  try {
    win.setAlwaysOnTop(true)
    app.focus({ steal: true })
    win.focus()
    setTimeout(() => { if (!win.isDestroyed()) win.setAlwaysOnTop(false) }, 400)
  } catch {}
  return true
})

handle('app:setFullScreen', (on) => {
  const win = require('./main').getMainWindow()
  if (win && !win.isDestroyed()) win.setFullScreen(!!on)
  return !!on
})

// ── Discord Rich Presence ─────────────────────────────────────────────────────
handle('discord:status', () => require('./services/discordPresence').getStatus())
handle('discord:apply', () => {
  const d = require('./services/discordPresence')
  d.stop()
  d.refresh()
  return d.getStatus()
})

handle('app:getStartMinimized', () => {
  const settingsQ = require('./db/queries/settings')
  return settingsQ.getSetting('start_minimized') === '1'
})

handle('app:setStartMinimized', (enable) => {
  const settingsQ = require('./db/queries/settings')
  settingsQ.setSetting('start_minimized', enable ? '1' : '0')
  return true
})

// ── Folder picker ──────────────────────────────────────────────────────────────
handle('dialog:pickFolder', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const opts = {
    title: 'Select a folder',
    properties: ['openDirectory'],
  }
  const result = win
    ? await dialog.showOpenDialog(win, opts)
    : await dialog.showOpenDialog(opts)
  if (result.canceled || !result.filePaths?.[0]) return null
  return result.filePaths[0]
})

// ── Overlay window ────────────────────────────────────────────────────────────
handle('overlay:hide', () => {
  try { require('./overlayWindow').hideOverlay() } catch {}
  return true
})

// The overlay renderer calls this once its listeners are attached so queued
// messages flush safely (avoids a load-vs-listener race that dropped toasts).
// An overlay freeze over 100 ms, with the toast it followed (OverlayApp's PerformanceObserver).
handle('overlay:perf', (d) => {
  let inGame = false
  try { inGame = require('./services/processWatcher').isSessionActive() } catch {}
  logger.info(`overlay: froze ${Number(d?.ms) || 0} ms after a "${String(d?.after || 'none').slice(0, 20)}" toast${inGame ? ' during a game' : ''}`)
  return true
})
handle('overlay:ready', () => {
  try { require('./overlayWindow').markReady() } catch {}
  return true
})

// Renderer toggles click capture as the cursor enters/leaves a toast, so the
// overlay only intercepts clicks over a toast and stays click-through elsewhere.
handle('overlay:setInteractive', (interactive) => {
  try { require('./overlayWindow').setInteractive(!!interactive) } catch {}
  return true
})

// Push a live accent change to the overlay window so its toasts match the app.
handle('overlay:applyAccent', (hex) => {
  try { require('./overlayWindow').applyAccent(hex) } catch {}
  return true
})

// "Add to library" on the overlay's New-Game-Detected notification: bring the
// main window to the front and hand the exe to its add-game flow (the renderer
// prefills the Add modal from this event).
handle('overlay:addUnknownGame', (data) => {
  // getOrCreateMainWindow (not a getAllWindows() scan) — the main window may
  // have been unloaded while sitting hidden in the tray to save RAM, and this
  // click comes from the OVERLAY window, which is always alive independently
  // of it. Recreates on demand and waits for it to finish loading before the
  // renderer's prefill listener could possibly miss the send.
  require('./main').getOrCreateMainWindow((win) => {
    win.webContents.send('unknown-process:add', data || {})
  })
  return true
})
// "Never ask" on the same message: the corner card stays quiet about it too.
handle('overlay:neverUnknownGame', (d) => {
  if (d?.exe_name && d.install_path) require('./services/unknownGames').neverPath(path.join(String(d.install_path), String(d.exe_name)))
  return true
})

// Fire a sample achievement so the user can verify the overlay + in-app toast
// work, independent of Steam (used by the Settings "Test notification" button).
// Settings > Tracking > Break reminder > Try it.
handle('overlay:testBreak', () => {
  let g = null
  try {
    g = require('./db/database').getDb().prepare('SELECT name, banner_local_path, banner_url FROM games WHERE banner_local_path IS NOT NULL OR banner_url IS NOT NULL ORDER BY last_played_at DESC LIMIT 1').get()
  } catch {}
  require('./overlayWindow').sendBreakReminder({
    gameName: g?.name || 'Your game', playedSec: 2 * 60 * 60,
    artPath: g?.banner_local_path || null, artUrl: g?.banner_url || null,
  })
  return true
})

// Settings > General > Notifications: one notification the way real news would come
// (services/notifications.js): Windows with no game running, else the overlay.
handle('notifications:test', async () => {
  const n = require('./services/notifications')
  const title = 'KoZo notifications are on'
  const body = 'Release dates, games you want on sale and price alerts show like this.'
  return n.notify({ kind: 'test', title, body, open: '/settings?tab=general',
    overlay: n.overlayNotice({ kind: 'date', header: 'KoZo', title, body }) })
})
handle('overlay:test', () => {
  const payload = {
    gameId: 0,
    gameName: 'KoZo',
    achievements: [{
      display_name: 'It works!',
      description: 'Your achievement notifications are set up correctly.',
      icon_url: null,
    }],
  }
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send('achievement:unlocked', payload)
  })
  const ow = require('./overlayWindow')
  try { ow.sendAchievements(payload) } catch {}
  // Also preview the session toast with cover art (first game that has one).
  try {
    const g = require('./db/database').getDb()
      .prepare('SELECT name, banner_local_path, banner_url FROM games WHERE banner_local_path IS NOT NULL OR banner_url IS NOT NULL LIMIT 1').get()
    if (g) ow.sendSessionStarted({ gameName: g.name, gameId: 0, artPath: g.banner_local_path || null, artUrl: g.banner_url || null })
  } catch {}
  // And the "Out Now" toast a tracked release gets, using a Game List game
  // (upcoming first) so the preview shows real cover art.
  try {
    const row = require('./db/database').getDb().prepare(`
      SELECT id, name, steam_app_id, release_date, banner_url, game_id FROM game_list
      ORDER BY (status = 'upcoming') DESC, (steam_app_id IS NULL) ASC LIMIT 1`).get()
    if (row) {
      setTimeout(() => {
        require('./services/releaseWatch').sendReleaseToast([{ ...row, release_date: row.release_date || 'today' }]).catch(() => {})
      }, 1500)
    }
  } catch {}
  return true
})

// ── Auto-backup config ────────────────────────────────────────────────────────

// ── Backup / Restore (Import) ─────────────────────────────────────────────────
// Paths are per-machine (a restore on a new PC must keep the folders just set up there) and
// the API key is never exported: keep the local values.
const LOCAL_SETTINGS = new Set(['steam_foreign_found', 'sync_folder', 'auto_backup_dir', 'saves_backup_dir', 'backup_base', 'backup_copy_dir', 'backup_copy_error', 'steam_api_key', 'steamgriddb_key', 'itad_key',
  'gdrive_token', 'gdrive_folder_id', 'gdrive_email', 'gdrive_last_sync', 'gdrive_last_result', 'gdrive_error', 'gdrive_client_id', 'gdrive_client_secret', 'install_id', 'backup_defaults_v1', 'drive_news_seen', 'launch_miss_dismissed', 'steam_store_cc', 'steam_key_refused',
  'unknown_games', 'unknown_never', 'pw_evaluated_exes_v2', 'installed_seen', 'drive_restore_pending'])

// The phone sign-in and Google Drive belong to this PC too. KoZo never exports them
// (autoBackup SECRET_SETTINGS), but a restore took them from a file that had them: a crafted
// backup could point the phone sync at another server, which KoZo then sent its sign-in to
// (security review, 2026-12-05).
const keepsLocal = (key) => LOCAL_SETTINGS.has(key) || /^(cloud_|gdrive_)/.test(String(key))

// Profile, look and preferences from a backup, on a PC that had nothing.
function importSettings(rows) {
  const db = require('./db/database').getDb()
  const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
  db.transaction(() => { for (const r of rows || []) if (r?.key && !keepsLocal(r.key)) stmt.run(r.key, r.value ?? null) })()
}

// A backup only exports DB rows, never the local `banners` image files those
// rows' banner_local_path points at — on a fresh machine/reinstall those
// files never existed, so covers would render blank. Repair silently in the
// background: clear any stale local path (falls back to the remote banner_url
// immediately) and re-download it for Steam games, same as `steam:refreshAllBanners`.
function repairAfterImport(newGameIds = []) {
  const db = require('./db/database').getDb()
  const fs = require('fs')
  setImmediate(async () => {
    try {
      const { refreshBanners, runGenreBackfill } = require('./services/steamApi')

      // Portrait banners (Library/Sessions cards)
      const bannerRows = db.prepare(
        "SELECT id, banner_local_path FROM games WHERE steam_app_id IS NOT NULL AND banner_local_path IS NOT NULL"
      ).all()
      const staleBanner = bannerRows.filter(r => !fs.existsSync(r.banner_local_path))
      if (staleBanner.length) {
        const clearStmt = db.prepare('UPDATE games SET banner_local_path = NULL WHERE id = ?')
        for (const r of staleBanner) clearStmt.run(r.id)
      }

      // Hero banners (GameDetail / Profile showcase backdrop)
      const heroRows = db.prepare(
        "SELECT id, hero_local_path FROM games WHERE steam_app_id IS NOT NULL AND hero_local_path IS NOT NULL"
      ).all()
      const staleHero = heroRows.filter(r => !fs.existsSync(r.hero_local_path))
      if (staleHero.length) {
        const clearStmt = db.prepare('UPDATE games SET hero_local_path = NULL WHERE id = ?')
        for (const r of staleHero) clearStmt.run(r.id)
      }

      // Profile avatar/banner images live outside the DB — clear stale paths so
      // the Profile page shows initials/gradient instead of a broken image.
      for (const key of ['profile_avatar_path', 'profile_banner_path']) {
        const p = settingsQ.getSetting(key)
        if (p && !fs.existsSync(p)) settingsQ.setSetting(key, '')
      }

      // Games a merge just added have no pictures here yet.
      const addedSteam = newGameIds.filter(id => db.prepare('SELECT steam_app_id FROM games WHERE id = ?').get(id)?.steam_app_id != null)
      const staleIds = [...new Set([...staleBanner, ...staleHero].map(r => r.id).concat(addedSteam))]
      if (staleIds.length) {
        broadcast('game:updated', null)   // remote banner_url fallback shows immediately
        for (const id of staleIds) {
          try { await refreshBanners(id) } catch (e) { logger.warn(`Post-restore banner repair failed for game ${id}`, { message: e.message }) }
        }
        broadcast('game:updated', null)
      }
      await runGenreBackfill()
    } catch (e) {
      logger.warn('Post-restore repair pass failed', { message: e.message })
    }
  })
}

// The "always-synced" auto-backup (services/autoBackup.js) IS the export now —
// it keeps kozo-autobackup.json current. Restores from any such file — via the
// file picker (backup:import) or straight from the sync folder (sync:restore).
async function importBackupFile(filePath) {
  const db = require('./db/database').getDb()
  const fs = require('fs')

  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (data.app !== 'kozo' || !Array.isArray(data.games)) throw new Error('Not a valid KoZo backup file')

  // From another PC, onto a library of its own: ids mean different games there, so adding
  // by id would overwrite this PC's. It goes in by what each row is, and nothing is lost.
  const merge = require('./services/libraryMerge')
  if (!merge.isEmptyHere() && data.install !== require('./services/autoBackup').installId()) {
    const r = merge.merge([data], { list: true, library: true })
    broadcast('game:updated', null)
    repairAfterImport(r.newGameIds)
    return { games: r.library.fresh, sessions: r.library.sessions, achievements: r.library.unlocks, gameList: r.list.fresh, merged: true }
  }

  // Build safe upsert for each table using only columns that exist in the current schema
  function getColSet(tableName) {
    return new Set(db.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name))
  }

  function upsertRows(tableName, rows) {
    if (!rows?.length) return 0
    const cols = getColSet(tableName)
    const useCols = Object.keys(rows[0]).filter(c => cols.has(c))
    if (!useCols.length) return 0
    const stmt = db.prepare(
      `INSERT OR REPLACE INTO ${tableName} (${useCols.join(', ')}) VALUES (${useCols.map(() => '?').join(', ')})`
    )
    let n = 0
    for (const row of rows) { try { stmt.run(useCols.map(c => row[c] ?? null)); n++ } catch {} }
    return n
  }

  const TABLES = ['categories', 'games', 'game_list', 'custom_lists', 'custom_list_games', 'sessions', 'achievements', 'achievement_unlocks', 'playthroughs', 'settings']
  const rowsFor = (t) => t === 'settings' && Array.isArray(data[t])
    ? data[t].filter(r => r?.key && !keepsLocal(r.key))
    : data[t]
  const counts = {}
  const doImport = db.transaction(() => {
    for (const t of TABLES) counts[t] = upsertRows(t, rowsFor(t))
  })
  // INSERT OR REPLACE DELETEs the conflicting row before re-inserting it, and
  // sessions/achievements are ON DELETE CASCADE from games — so restoring a
  // backup used to wipe every session, achievement and unlock belonging to any
  // game whose id appeared in it, including everything recorded since the
  // backup was taken. With foreign keys off the children survive and stay
  // correctly linked (the row is replaced under the same id), which turns a
  // destructive overwrite into a merge. The pragma is a no-op INSIDE a
  // transaction, so it has to be toggled around it — same as the
  // achievement_unlocks migration in db/database.js.
  db.pragma('foreign_keys = OFF')
  try {
    doImport()
  } finally {
    db.pragma('foreign_keys = ON')
  }

  broadcast('game:updated', null)

  repairAfterImport()

  return {
    games: counts.games || 0,
    sessions: counts.sessions || 0,
    achievements: counts.achievements || 0,
    gameList: counts.game_list || 0,
  }
}

handle('backup:import', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const res = await dialog.showOpenDialog(win, {
    title: 'Import KoZo backup',
    filters: [{ name: 'KoZo Backup', extensions: ['json'] }],
    properties: ['openFile'],
  })
  if (res.canceled || !res.filePaths?.[0]) return null
  return importBackupFile(res.filePaths[0])
})

// ── Sync folder ("sign in" without an account) ───────────────────────────────
// Point KoZo's app-data auto-backup + game-save backups at one folder — put it
// inside OneDrive/Google Drive/Dropbox and everything follows the user to any
// PC. Restore = read the auto-backup JSON straight from that folder.
handle('sync:setup', async () => {
  const fs = require('fs')
  const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose a sync folder (put it inside OneDrive / Google Drive / Dropbox)',
    properties: ['openDirectory', 'createDirectory'],
  })
  if (res.canceled || !res.filePaths?.[0]) return null

  const folder = res.filePaths[0]
  const appDataDir = path.join(folder, 'app-data')
  const savesDir = path.join(folder, 'saves')
  fs.mkdirSync(appDataDir, { recursive: true })
  fs.mkdirSync(savesDir, { recursive: true })

  // Existing save backups follow the user into the sync folder — otherwise they
  // silently disappear from every game's Save Manager (old folder still has them,
  // nothing reads it anymore).
  const saveBackup = require('./services/saveBackup')
  const oldSavesRoot = saveBackup.rootPath()

  settingsQ.setSetting('sync_folder', folder)
  settingsQ.setSetting('auto_backup_dir', appDataDir)
  settingsQ.setSetting('saves_backup_dir', savesDir)
  settingsQ.setSetting('auto_backup_enabled', '1')
  settingsQ.setSetting('auto_save_backup_enabled', '1')
  saveBackup.migrateRoot(oldSavesRoot, savesDir)
  // force: the user just picked a folder and expects a file to appear in it,
  // so this one bypasses the "don't write while a game is running" gate.
  require('./services/autoBackup').writeNow({ force: true })
  return getSyncStatus()
})

function getSyncStatus() {
  const fs = require('fs')
  const folder = settingsQ.getSetting('sync_folder')
  if (!folder) return { configured: false }
  const jsonPath = path.join(settingsQ.getSetting('auto_backup_dir') || path.join(folder, 'app-data'), 'kozo-autobackup.json')
  let lastBackupAt = null
  try { lastBackupAt = fs.statSync(jsonPath).mtime.toISOString() } catch {}
  return { configured: true, folder, lastBackupAt, hasBackup: lastBackupAt != null }
}

handle('sync:status', () => getSyncStatus())

handle('sync:restore', async () => {
  const fs = require('fs')
  const dir = settingsQ.getSetting('auto_backup_dir')
  if (!dir) return { error: 'not_configured' }
  const jsonPath = path.join(dir, 'kozo-autobackup.json')
  if (!fs.existsSync(jsonPath)) return { error: 'no_backup_found' }
  return importBackupFile(jsonPath)
})

// ── Stats ─────────────────────────────────────────────────────────────────────
// "Hide from library" only ever hid the card in the Library grid — every stats
// query joined `games` without checking is_hidden, so a game the user had
// deliberately removed from view still topped their charts. Statistics now
// excludes hidden games by default and offers a toggle to bring them back.
// `alias` is the sessions table's alias in the calling query, never user input.
const visibleOnly = (includeHidden, alias = 'sessions') =>
  includeHidden ? '' : `AND EXISTS (SELECT 1 FROM games gh WHERE gh.id = ${alias}.game_id AND gh.is_hidden = 0)`

// Same idea for achievement rows, which reach games through `achievements`.
const visibleAch = (includeHidden, alias = 'au') =>
  includeHidden ? '' : `AND EXISTS (
    SELECT 1 FROM achievements ah JOIN games gh ON gh.id = ah.game_id
    WHERE ah.id = ${alias}.achievement_id AND gh.is_hidden = 0)`

handle('stats:get', (period, includeHidden = false) => {
  const db = require('./db/database').getDb()
  const vis = visibleOnly(includeHidden)
  const now = Date.now()
  const periodMs = {
    '1d': 86400000,
    '7d': 7 * 86400000,
    '30d': 30 * 86400000,
  }
  const since = period === 'all'
    ? new Date(0).toISOString()
    : new Date(now - (periodMs[period] || 7 * 86400000)).toISOString()

  const playtime = db.prepare(`
    SELECT COALESCE(SUM(duration_seconds), 0) AS seconds FROM sessions
    WHERE ended_at IS NOT NULL AND started_at >= ? ${vis}
  `).get(since)

  const topGames = db.prepare(`
    SELECT g.id, g.name, g.banner_local_path, g.banner_url, g.hero_local_path, SUM(s.duration_seconds) AS seconds
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ?
      ${includeHidden ? '' : 'AND g.is_hidden = 0'}
    GROUP BY g.id ORDER BY seconds DESC LIMIT 8
  `).all(since)

  // Local days, like every other day-based surface (hourly chart, streaks, the
  // Sessions timeline). Grouping by UTC put an after-midnight session on the
  // previous bar for anyone east of Greenwich.
  const dailyActivity = db.prepare(`
    SELECT DATE(started_at, 'localtime') AS day, SUM(duration_seconds) AS seconds
    FROM sessions WHERE ended_at IS NOT NULL AND started_at >= ? ${vis}
    GROUP BY day ORDER BY day ASC
  `).all(since)

  // Hourly breakdown of TODAY (local time) — drives the 24h view so it shows a
  // real hour-by-hour chart instead of a lonely single day bar.
  const hourlyActivity = db.prepare(`
    SELECT CAST(strftime('%H', started_at, 'localtime') AS INTEGER) AS hour,
           SUM(duration_seconds) AS seconds
    FROM sessions
    WHERE ended_at IS NOT NULL AND started_at >= ? AND DATE(started_at, 'localtime') = DATE('now', 'localtime') ${vis}
    GROUP BY hour
  `).all(new Date(now - 2 * 86400000).toISOString())   // the index finds the last two days first; every session converted to local time was 0.1 s at 30,000

  const longestSessions = db.prepare(`
    SELECT s.id, s.duration_seconds, g.id AS game_id, g.name AS game_name, g.banner_local_path, g.banner_url, s.started_at
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ?
      ${includeHidden ? '' : 'AND g.is_hidden = 0'}
    ORDER BY s.duration_seconds DESC, s.id ASC LIMIT 5
  `).all(since)

  const sessionCount = db.prepare(`
    SELECT COUNT(*) AS count FROM sessions WHERE ended_at IS NOT NULL AND started_at >= ? ${vis}
  `).get(since)

  const gamesPlayedCount = db.prepare(`
    SELECT COUNT(DISTINCT game_id) AS count FROM sessions
    WHERE ended_at IS NOT NULL AND started_at >= ? ${vis}
  `).get(since)

  const recentAchievements = db.prepare(`
    SELECT a.display_name, a.icon_url, g.name AS game_name, au.unlocked_at
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    WHERE au.unlocked_at >= ?
      ${includeHidden ? '' : 'AND g.is_hidden = 0'}
    ORDER BY au.unlocked_at DESC LIMIT 5
  `).all(since)

  // Period-filtered unlock count so the "Unlocked" stat card shows how many
  // were unlocked in the selected period, not all time.
  const ach = visibleAch(includeHidden)
  const unlockedInPeriod = period === 'all'
    ? db.prepare(`SELECT COUNT(DISTINCT achievement_id) AS n FROM achievement_unlocks au WHERE 1=1 ${ach}`).get().n
    : db.prepare(`SELECT COUNT(DISTINCT achievement_id) AS n FROM achievement_unlocks au
                  WHERE au.unlocked_at >= ? AND au.unlocked_at IS NOT NULL ${ach}`).get(since).n
  const achievementCounts = {
    unlocked: unlockedInPeriod || 0,
    total: includeHidden
      ? (achievementsQ.getAchievementCounts()?.total) || 0
      : db.prepare(`SELECT COUNT(*) AS n FROM achievements a
                    JOIN games g ON g.id = a.game_id WHERE g.is_hidden = 0`).get().n || 0,
  }
  const weeklyPlaytime = includeHidden
    ? sessionsQ.getWeeklyPlaytime()
    : db.prepare(`SELECT COALESCE(SUM(duration_seconds), 0) AS seconds FROM sessions
                  WHERE ended_at IS NOT NULL AND started_at >= ? ${vis}`)
        .get(new Date(now - 7 * 86400000).toISOString())

  return {
    playtime, topGames, dailyActivity, hourlyActivity, longestSessions,
    achievementCounts, weeklyPlaytime,
    sessionCount, gamesPlayedCount, recentAchievements,
  }
})

// A local day's sessions lie inside the UTC dates one day either side of it, so the index can
// find them first and only those few are converted to local time.
function dayWindow(day) {
  const d = new Date(String(day) + 'T00:00:00Z')
  if (isNaN(d)) return ['0000-01-01', '9999-12-31']   // dates as text: a bare '9999' turns into a number here
  return [new Date(d - 2 * 86400000).toISOString().slice(0, 10), new Date(+d + 3 * 86400000).toISOString().slice(0, 10)]
}

// Drill-down for one calendar day (clicked in the Daily Activity chart).
// `day` is a LOCAL YYYY-MM-DD key (same basis as dailyActivity above).
handle('stats:dayActivity', (day, includeHidden = false) => {
  const db = require('./db/database').getDb()
  const hide = includeHidden ? '' : 'AND g.is_hidden = 0'

  // Per-game playtime + session count for that day.
  const games = db.prepare(`
    SELECT g.id, g.name, g.banner_local_path, g.banner_url, g.hero_local_path, g.source, g.is_cracked,
           SUM(s.duration_seconds) AS seconds, COUNT(*) AS sessions
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ? AND s.started_at < ? AND DATE(s.started_at, 'localtime') = ? ${hide}
    GROUP BY g.id ORDER BY seconds DESC
  `).all(...dayWindow(day), day)

  const totalSeconds = games.reduce((a, g) => a + (g.seconds || 0), 0)

  // Achievements unlocked that day.
  const achievements = db.prepare(`
    SELECT a.display_name, a.icon_url, g.name AS game_name, au.unlocked_at
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    WHERE au.unlocked_at IS NOT NULL AND au.unlocked_at >= ? AND au.unlocked_at < ? AND DATE(au.unlocked_at, 'localtime') = ? ${hide}
    ORDER BY au.unlocked_at DESC
  `).all(...dayWindow(day), day)

  // Individual sessions that day, longest first (for the Longest Sessions panel).
  const sessions = db.prepare(`
    SELECT s.id, s.duration_seconds, g.id AS game_id, g.name AS game_name, g.banner_local_path, g.banner_url, s.started_at
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ? AND s.started_at < ? AND DATE(s.started_at, 'localtime') = ? ${hide}
    ORDER BY s.duration_seconds DESC, s.id ASC LIMIT 8
  `).all(...dayWindow(day), day)

  return { day, totalSeconds, games, achievements, sessions }
})

// Drill-down for one month (a bar of All time's monthly chart, clickable like the days: the maker
// wanted the bars clickable like the game page's). `month` is a LOCAL YYYY-MM key. Narrowed by a
// plain date range first (a couple of days wider for time zones), then the exact local month.
handle('stats:monthActivity', (month, includeHidden = false) => {
  const db = require('./db/database').getDb()
  const hide = includeHidden ? '' : 'AND g.is_hidden = 0'
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || ''))
  if (!m) return { month, totalSeconds: 0, games: [], achievements: [], sessions: [] }
  const from = new Date(Date.UTC(+m[1], +m[2] - 1, 1) - 2 * 86400000).toISOString().slice(0, 10)
  const to = new Date(Date.UTC(+m[1], +m[2], 1) + 2 * 86400000).toISOString().slice(0, 10)
  const games = db.prepare(`
    SELECT g.id, g.name, g.banner_local_path, g.banner_url, g.hero_local_path, g.source, g.is_cracked,
           SUM(s.duration_seconds) AS seconds, COUNT(*) AS sessions
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ? AND s.started_at < ? AND strftime('%Y-%m', s.started_at, 'localtime') = ? ${hide}
    GROUP BY g.id ORDER BY seconds DESC
  `).all(from, to, month)
  const totalSeconds = games.reduce((a, g) => a + (g.seconds || 0), 0)
  const achievements = db.prepare(`
    SELECT a.display_name, a.icon_url, g.name AS game_name, au.unlocked_at
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    WHERE au.unlocked_at IS NOT NULL AND au.unlocked_at >= ? AND au.unlocked_at < ? AND strftime('%Y-%m', au.unlocked_at, 'localtime') = ? ${hide}
    ORDER BY au.unlocked_at DESC LIMIT 30
  `).all(from, to, month)
  const sessions = db.prepare(`
    SELECT s.id, s.duration_seconds, g.id AS game_id, g.name AS game_name, g.banner_local_path, g.banner_url, s.started_at
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL AND s.started_at >= ? AND s.started_at < ? AND strftime('%Y-%m', s.started_at, 'localtime') = ? ${hide}
    ORDER BY s.duration_seconds DESC, s.id ASC LIMIT 8
  `).all(from, to, month)
  return { month, totalSeconds, games, achievements, sessions }
})

// Drill-down for one hour of TODAY (clicked in the 24h Hourly Activity chart).
// `hour` is a local-time hour 0–23 (same basis as hourlyActivity's strftime
// '%H','localtime'). Mirrors stats:dayActivity so the lower panels re-scope the
// same way they do for a clicked day.
handle('stats:hourActivity', (hour, includeHidden = false) => {
  const db = require('./db/database').getDb()
  const h = String(hour).padStart(2, '0')
  const hide = includeHidden ? '' : 'AND g.is_hidden = 0'

  const games = db.prepare(`
    SELECT g.id, g.name, g.banner_local_path, g.banner_url, g.hero_local_path, g.source, g.is_cracked,
           SUM(s.duration_seconds) AS seconds, COUNT(*) AS sessions
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL
      AND DATE(s.started_at, 'localtime') = DATE('now', 'localtime')
      AND strftime('%H', s.started_at, 'localtime') = ? ${hide}
    GROUP BY g.id ORDER BY seconds DESC
  `).all(h)

  const totalSeconds = games.reduce((a, g) => a + (g.seconds || 0), 0)

  const achievements = db.prepare(`
    SELECT a.display_name, a.icon_url, g.name AS game_name, au.unlocked_at
    FROM achievement_unlocks au
    JOIN achievements a ON a.id = au.achievement_id
    JOIN games g ON g.id = a.game_id
    WHERE au.unlocked_at IS NOT NULL
      AND DATE(au.unlocked_at, 'localtime') = DATE('now', 'localtime')
      AND strftime('%H', au.unlocked_at, 'localtime') = ? ${hide}
    ORDER BY au.unlocked_at DESC
  `).all(h)

  const sessions = db.prepare(`
    SELECT s.id, s.duration_seconds, g.id AS game_id, g.name AS game_name, g.banner_local_path, g.banner_url, s.started_at
    FROM sessions s JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL
      AND DATE(s.started_at, 'localtime') = DATE('now', 'localtime')
      AND strftime('%H', s.started_at, 'localtime') = ? ${hide}
    ORDER BY s.duration_seconds DESC, s.id ASC LIMIT 8
  `).all(h)

  return { hour, totalSeconds, games, achievements, sessions }
})

// ── XP / Level system ─────────────────────────────────────────────────────────
// The computation lives in services/xp.js (shared with xpTracker, which detects
// level-ups after sessions/unlocks/finishes). These handlers just delegate.
// Activity > Your year.
handle('stats:years', () => {
  const finished = require('./db/queries/games').listFinishedGames()
  return require('./db/queries/yearReview').availableYears(finished)
})
handle('stats:year', (year) => {
  const finished = require('./db/queries/games').listFinishedGames()
  return require('./db/queries/yearReview').yearReview(year, finished)
})
// The share picture is shown small to fit the window. With `out` (its own width) that part of the
// page is drawn again at its real size instead of copied from the screen, so it comes out sharp.
// null when it can't be done (DevTools has the page, or no answer): the screen's copy is used.
async function captureSharp(win, rect) {
  const { nativeImage, screen } = require('electron')
  const out = Math.round(Number(rect.out)), outH = Math.round(Number(rect.outHeight))
  // Half a pixel in from each edge, so nothing beside the card shows as a thin line.
  const clip = { x: rect.x + 0.5, y: rect.y + 0.5, width: rect.width - 1, height: rect.height - 1 }
  const dbg = win.webContents.debugger
  if (dbg.isAttached()) return null
  try {
    const screenScale = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1
    dbg.attach('1.3')
    const res = await Promise.race([
      dbg.sendCommand('Page.captureScreenshot', { format: 'png', clip: { ...clip, scale: Math.min(6, out / clip.width / screenScale) } }),
      new Promise(r => setTimeout(() => r(null), 5000)),
    ])
    const image = res?.data ? nativeImage.createFromBuffer(Buffer.from(res.data, 'base64')) : null
    return image && !image.isEmpty() ? image.resize({ width: out, height: outH, quality: 'best' }) : null
  } catch (e) {
    logger.warn('share picture: copied from the screen', { error: e.message })
    return null
  } finally { try { dbg.detach() } catch {} }
}
// A picture of part of the window, for sharing a year. rect is in window pixels
// (the page converts from its own, as it knows the UI scale). 'probe' writes
// nothing anywhere: it's how the smoke test checks a real picture comes out.
handle('stats:captureCard', async (rect, action, year) => {
  const { clipboard, dialog, app } = require('electron')
  const win = require('./main').getMainWindow()
  if (!win || win.isDestroyed()) throw new Error('KoZo has no window open.')
  const area = {
    x: Math.max(0, Math.round(Number(rect?.x) || 0)), y: Math.max(0, Math.round(Number(rect?.y) || 0)),
    width: Math.max(1, Math.round(Number(rect?.width) || 0)), height: Math.max(1, Math.round(Number(rect?.height) || 0)),
  }
  const image = (rect?.out > 0 && rect.outHeight > 0 && rect.width > 1 && await captureSharp(win, rect)) || await win.webContents.capturePage(area)
  if (image.isEmpty()) throw new Error('Could not take the picture. Try again with KoZo on screen.')
  if (action === 'probe') {
    const { width, height } = image.getSize()
    const bmp = image.toBitmap()
    const colors = new Set()
    for (let i = 0; i < bmp.length; i += Math.max(4, Math.floor(bmp.length / 4000) * 4)) colors.add(`${bmp[i]},${bmp[i + 1]},${bmp[i + 2]}`)
    return { width, height, colors: colors.size, bytes: image.toPNG().length }
  }
  if (action === 'copy') { clipboard.writeImage(image); return { copied: true } }
  const res = await dialog.showSaveDialog(win, {
    title: 'Save your year',
    defaultPath: path.join(app.getPath('pictures'), `KoZo ${Number(year) || 'year'}.png`),
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  })
  if (res.canceled || !res.filePath) return { canceled: true }
  require('fs').writeFileSync(res.filePath, image.toPNG())
  return { path: res.filePath }
})

handle('stats:xp', () => require('./services/xp').computeXp())
// Profile: the one-time repair of the last short break in the play streak (services/xp.js
// repairCandidate). The days become frozen: the streak joins up, they add no XP of their own.
handle('stats:repairStreak', () => {
  const xp = require('./services/xp')
  const days = xp.computeXp().streakRepair
  if (!days?.length) throw userError("There's no break in your streak that can be repaired right now.")
  settingsQ.setSetting('streak_repair_days', JSON.stringify(days))
  settingsQ.setSetting('streak_repair_used', '1')
  logger.info('streak: repaired', { days })
  try { require('./services/xpTracker').check({ reason: 'streak_repair' }) } catch {}
  try { require('./services/autoBackup').markDirty() } catch {}
  broadcast('game:updated', null)
  return xp.computeXp()
})
handle('stats:xpHistory', (limit) => require('./services/xp').xpHistory(limit || 25))
handle('stats:badges', () => require('./services/badges').computeBadges())

// ── KoZo on your phone (services/cloudSync.js, cloud/) ─────────────────────────
handle('cloud:status', () => require('./services/cloudSync').status())
handle('cloud:signIn', () => require('./services/cloudSync').signIn())
handle('cloud:signOut', () => require('./services/cloudSync').signOut())
handle('cloud:syncNow', () => require('./services/cloudSync').syncNow())
handle('cloud:devices', () => require('./services/cloudSync').devices())
handle('cloud:removeDevice', (id) => require('./services/cloudSync').removeDevice(id))
handle('cloud:deleteAll', () => require('./services/cloudSync').deleteAll())

module.exports = { launchGame, invoke, broadcast }
