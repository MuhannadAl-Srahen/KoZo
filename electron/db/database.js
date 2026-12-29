const Database = require('better-sqlite3')
const path = require('path')
const fs = require('fs')
const { app } = require('electron')

let db = null

const DEFAULT_SETTINGS = [
  ['accent_color', '#a78bfa'],
  ['launch_on_startup', 'false'],
  ['detection_sensitivity_seconds', '15'],
  ['keep_history_when_uninstalled', 'true'],
  ['show_playtime_format', 'hm'],
  ['show_achievement_rarity', 'true'],
  ['animated_live_indicator', 'true'],
  ['auto_detect_steam', 'true'],
  ['auto_detect_epic', 'true'],
  ['auto_detect_gog', 'false'],
  ['steam_api_key', ''],
  ['steam_user_id', ''],
  ['idle_pause_min', '5'],
  ['away_pause_sec', '60'],
  ['break_reminder_min', '0'],
]

function getDb() {
  if (!db) throw new Error('Database not initialized. Call initDatabase() first.')
  return db
}

function initDatabase() {
  const userDataPath = app.getPath('userData')
  const dbPath = path.join(userDataPath, 'kozo.db')
  const backupPath = path.join(userDataPath, 'kozo.db.bak')

  try {
    db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')

    const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
    db.exec(schema)

    runMigrations()

    seedDefaults()
    // Open sessions are NOT closed here — processWatcher.resolveOrphanSessions
    // owns that, and it can tell "game still running, resume as one session"
    // from "game closed while KoZo was off, cap at the last heartbeat".
    purgeOcrUnlocks()
    try { mergeCaseDuplicateAchievements() } catch (_) {}   // a repair never stops KoZo from opening
    purgeForeignStatsUnlocks()
    repairExeMisattribution()

    return db
  } catch (err) {
    // ONLY a genuinely unreadable file justifies moving the user's database
    // aside. This catch used to swallow everything — a locked file, a transient
    // EPERM from antivirus, a bug in one of the migrations below — and respond
    // by renaming their entire library to .bak and starting empty.
    const code = String(err?.code || '')
    const msg  = String(err?.message || '')
    const corrupt =
      /SQLITE_CORRUPT|SQLITE_NOTADB|SQLITE_FORMAT/.test(code) ||
      /file is not a database|database disk image is malformed|file is encrypted/i.test(msg)
    if (!corrupt) {
      try { require('../logger').error('initDatabase failed (NOT treated as corruption)', { code, message: msg }) } catch (_) {}
      throw err
    }
    return recoverDatabase(dbPath, backupPath, err)
  }
}

// Additive migrations — safe to run on every startup, and REQUIRED after any
// db.exec(schema): schema.sql only describes the original tables, so a database
// created from it alone is ~16 columns short. The corrupt-DB recovery path used
// to skip these entirely and left the app running against that partial schema
// until the next restart.
function runMigrations() {
  {
    try { db.exec('ALTER TABLE games ADD COLUMN hero_local_path TEXT') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN last_steam_sync_at TIMESTAMP') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN steam_playtime_min INTEGER DEFAULT 0') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN is_cracked INTEGER DEFAULT 0') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN is_favorite INTEGER DEFAULT 0') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN is_favorite INTEGER DEFAULT 0') } catch (_) {}
    // Completion status (Beaten / 100% etc.) + the Steam appid used for a manual
    // achievement-list import (so foreign-launcher games can show + hand-tick achievements).
    try { db.exec('ALTER TABLE games ADD COLUMN completion_status TEXT') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN manual_appid INTEGER') } catch (_) {}
    // Hidden-from-library flag (playtime/achievements/XP still count) + timestamp of the
    // last status change (feeds the Recent XP history for finished games).
    try { db.exec('ALTER TABLE games ADD COLUMN is_hidden INTEGER DEFAULT 0') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN completion_status_at TIMESTAMP') } catch (_) {}
    // Steam store genres, stored as a JSON array string ('["Roguelike","Action"]').
    try { db.exec('ALTER TABLE games ADD COLUMN genres TEXT') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN genres TEXT') } catch (_) {}
    // Steam's tags, strongest first, as a JSON list of names (services/gameTags.js), for the
    // Game List's Genre dropdown.
    try { db.exec('ALTER TABLE game_list ADD COLUMN tags TEXT') } catch (_) {}
    // Your own order on the Finished page (drag and drop).
    try { db.exec('ALTER TABLE game_list ADD COLUMN finished_order INTEGER') } catch (_) {}
    // User-defined card order (drag & drop). REAL so an item can be dropped
    // between two neighbours without rewriting every row (fractional midpoints).
    try { db.exec('ALTER TABLE games ADD COLUMN display_order REAL') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN display_order REAL') } catch (_) {}
    // Per-game freeform notes (mods installed, save locations, where I left off).
    try { db.exec('ALTER TABLE games ADD COLUMN notes TEXT') } catch (_) {}
    // Crack save folder found by the deep scan (emulator layouts we don't know a
    // priori) — scanned and live-watched alongside the fixed candidate paths.
    try { db.exec('ALTER TABLE games ADD COLUMN crack_dir TEXT') } catch (_) {}
    // Steam release date for Game List entries — powers the Upcoming tab.
    try { db.exec('ALTER TABLE game_list ADD COLUMN release_date TEXT') } catch (_) {}
    // Set once the "it's out now!" notification has fired for an upcoming game.
    try { db.exec('ALTER TABLE game_list ADD COLUMN release_notified INTEGER DEFAULT 0') } catch (_) {}
    // Launch this game's exe elevated (UAC) every time — set manually, or auto-set
    // the first time a non-elevated launch fails/silently no-ops (see games:launch).
    try { db.exec('ALTER TABLE games ADD COLUMN run_as_admin INTEGER DEFAULT 0') } catch (_) {}
    // AFK seconds, persisted onto the OPEN session row on the heartbeat's own
    // throttle. It was in-memory only, so services/xp.js credited a live
    // session's full wall clock and AFK time produced XP (and level-ups) that
    // vanished again when the session ended and the idle was subtracted.
    try { db.exec('ALTER TABLE sessions ADD COLUMN idle_seconds INTEGER DEFAULT 0') } catch (_) {}
    // Cover-art revision, bumped every time the art is re-fetched. "Refresh
    // Cover Images" re-downloads into the SAME path / re-resolves the SAME
    // remote URL, so the browser served its cached copy and the screen never
    // changed. The cards read this as their cache-buster (they previously read
    // `_imgBust`, which nothing anywhere ever assigned).
    try { db.exec('ALTER TABLE games ADD COLUMN banner_rev INTEGER DEFAULT 0') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN banner_rev INTEGER DEFAULT 0') } catch (_) {}
    // Archived = removed from the Library grid with all history kept (replaces delete).
    try { db.exec('ALTER TABLE games ADD COLUMN is_archived INTEGER DEFAULT 0') } catch (_) {}
    // Game List play plan: the month ('YYYY-MM') the user means to play a game in.
    try { db.exec('ALTER TABLE game_list ADD COLUMN planned_month TEXT') } catch (_) {}
    // Release alerts follow this flag, not the status: a tracked game moved
    // to Want to play before it comes out still gets its "Out now" alert.
    try { db.exec('ALTER TABLE game_list ADD COLUMN release_watch INTEGER DEFAULT 0') } catch (_) {}
    // Price alert: tell me when this game is at or under this price. The amount
    // only means something in the currency it was set in, so the country stays
    // with it. price_target_hit = already told, until the price goes back above.
    try { db.exec('ALTER TABLE game_list ADD COLUMN price_target_cents INTEGER') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN price_target_cc TEXT') } catch (_) {}
    try { db.exec('ALTER TABLE game_list ADD COLUMN price_target_hit INTEGER DEFAULT 0') } catch (_) {}
    // releaseWatch's "out tomorrow" reminder, once per release date (a new date clears it).
    try { db.exec('ALTER TABLE game_list ADD COLUMN release_reminded INTEGER DEFAULT 0') } catch (_) {}
    // Streak freezes (services/xp.js streakRuns) count from the day they came to KoZo, so no
    // past streak (and no XP) changes by itself. Written once.
    try { db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('streak_freeze_since', date('now', 'localtime'))").run() } catch (_) {}
    // A .bat / .cmd / .lnk that starts the game (cracked copies often ship
    // one). Play runs it; exe_name stays the process KoZo watches for playtime.
    try { db.exec('ALTER TABLE games ADD COLUMN launch_file TEXT') } catch (_) {}
    try {
      const done = db.prepare("SELECT value FROM settings WHERE key = 'release_watch_v1'").get()
      if (!done) {
        db.exec("UPDATE game_list SET release_watch = 1 WHERE status = 'upcoming'")
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('release_watch_v1', '1')").run()
      }
    } catch (_) {}

    // Games started from a store launcher (Epic URI, Xbox shell:AppsFolder).
    try { db.exec('ALTER TABLE games ADD COLUMN launch_uri TEXT') } catch (_) {}
    // Confirmed save locations (JSON array of absolute paths) for save backups.
    try { db.exec('ALTER TABLE games ADD COLUMN save_paths TEXT') } catch (_) {}
    // 1 = the player turned this game's automatic save backups off (its Saves window).
    try { db.exec('ALTER TABLE games ADD COLUMN save_backup_off INTEGER DEFAULT 0') } catch (_) {}
    // Games and Game List rows removed here on purpose: another PC's copy on Google Drive never
    // offers them again (services/libraryMerge.js).
    db.exec(`CREATE TABLE IF NOT EXISTS removed_here (
      kind TEXT NOT NULL, name TEXT NOT NULL, steam_app_id TEXT NOT NULL DEFAULT '', at TEXT NOT NULL,
      PRIMARY KEY (kind, name, steam_app_id))`)
    // Where the game was before its folder changed (a JSON list), kept by the database itself so
    // no way of moving a game is missed: its saves are followed (services/gameMove.js).
    try { db.exec('ALTER TABLE games ADD COLUMN moved_from TEXT') } catch (_) {}
    try {
      db.exec(`CREATE TRIGGER IF NOT EXISTS games_moved AFTER UPDATE OF install_path ON games
        WHEN IFNULL(OLD.install_path, '') != '' AND IFNULL(NEW.install_path, '') != '' AND lower(OLD.install_path) != lower(NEW.install_path)
          AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(OLD.moved_from, '[]')) WHERE lower(value) = lower(OLD.install_path))
        BEGIN UPDATE games SET moved_from = json_insert(COALESCE(OLD.moved_from, '[]'), '$[#]', OLD.install_path) WHERE id = NEW.id; END`)
    } catch (_) {}
    // Settings > Data > Storage (services/gameSizes.js): the game folder's size, and when it was counted.
    try { db.exec('ALTER TABLE games ADD COLUMN size_bytes INTEGER') } catch (_) {}
    try { db.exec('ALTER TABLE games ADD COLUMN size_at TEXT') } catch (_) {}
    // The folder a size was counted from (gameSizes.sizeRoot): sizes from before it were the game
    // file's folder only (Crimson Desert's bin64), so a different root counts again.
    try { db.exec('ALTER TABLE games ADD COLUMN size_root TEXT') } catch (_) {}
    // One-time: a session that was thrown away used to leave its date behind, so a game
    // with no play said "last played 2d ago".
    try {
      const done = db.prepare("SELECT value FROM settings WHERE key = 'unplayed_dates_v1'").get()
      if (!done) {
        db.exec(`UPDATE games SET last_played_at = NULL, first_played_at = NULL
                 WHERE COALESCE(total_playtime_seconds, 0) = 0 AND id NOT IN (SELECT game_id FROM sessions)`)
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('unplayed_dates_v1', '1')").run()
      }
    } catch (_) {}
    // One-time: sessions under a minute aren't kept any more (see
    // MIN_SESSION_SEC in queries/sessions.js); drop the old ones with their time.
    try {
      const done = db.prepare("SELECT value FROM settings WHERE key = 'cleaned_short_sessions_v1'").get()
      if (!done) {
        db.transaction(() => {
          const short = db.prepare('SELECT id, game_id, COALESCE(duration_seconds, 0) AS d FROM sessions WHERE ended_at IS NOT NULL AND COALESCE(duration_seconds, 0) < 60').all()
          const sub = db.prepare('UPDATE games SET total_playtime_seconds = MAX(0, total_playtime_seconds - ?) WHERE id = ?')
          const del = db.prepare('DELETE FROM sessions WHERE id = ?')
          for (const r of short) { sub.run(r.d, r.game_id); del.run(r.id) }
          db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cleaned_short_sessions_v1', '1')").run()
        })()
      }
    } catch (_) {}

    // One-time: achievement icons stored on Steam's old image servers, where
    // newer ones answer 404 (achIcons.js). New rows are fixed as they're written.
    try {
      const done = db.prepare("SELECT value FROM settings WHERE key = 'ach_icon_host_v1'").get()
      if (!done) {
        const { achIconUrl } = require('./achIcons')
        db.transaction(() => {
          const rows = db.prepare('SELECT id, icon_url, icon_locked_url FROM achievements WHERE icon_url IS NOT NULL OR icon_locked_url IS NOT NULL').all()
          const set = db.prepare('UPDATE achievements SET icon_url = ?, icon_locked_url = ? WHERE id = ?')
          for (const r of rows) {
            const icon = achIconUrl(r.icon_url), locked = achIconUrl(r.icon_locked_url)
            if (icon !== r.icon_url || locked !== r.icon_locked_url) set.run(icon, locked, r.id)
          }
          db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ach_icon_host_v1', '1')").run()
        })()
      }
    } catch (_) {}

    relaxUnlockedAtNotNull()
    migrateCategoriesToCustomLists()
    dedupeGameList()

    // Playthroughs: playing a game again from the start (db/queries/playthroughs.js).
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS playthroughs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id INTEGER NOT NULL,
        number INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        FOREIGN KEY (game_id) REFERENCES games(id) ON DELETE CASCADE
      )`)
      db.exec('CREATE INDEX IF NOT EXISTS idx_playthroughs_game ON playthroughs(game_id, number)')
    } catch (_) {}
    // Playthroughs finished before KoZo knew the game (the maker: Sekiro, played twice, now a third).
    try { db.exec('ALTER TABLE playthroughs ADD COLUMN before_kozo INTEGER DEFAULT 0') } catch (_) {}
    // A short note per run ("Shura ending", "No-hit run"), the maker's ask.
    try { db.exec('ALTER TABLE playthroughs ADD COLUMN note TEXT') } catch (_) {}

    // Indexes. There were none, so every lookup by game or by date read every session:
    // with 500 games and 30,000 sessions the Finished page took 0.3 s and the Year review
    // froze KoZo for 0.7 s (scripts/perf-check.js). IF NOT EXISTS makes them free on later
    // starts; each one alone, so one that can't be made never stops the others.
    for (const sql of [
      'CREATE INDEX IF NOT EXISTS idx_sessions_game_start ON sessions(game_id, started_at)',
      'CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions(started_at)',
      'CREATE INDEX IF NOT EXISTS idx_unlocks_session ON achievement_unlocks(session_id)',
      'CREATE INDEX IF NOT EXISTS idx_game_list_game ON game_list(game_id)',
      'CREATE INDEX IF NOT EXISTS idx_game_list_appid ON game_list(steam_app_id)',
    ]) { try { db.exec(sql) } catch (_) {} }
  }
}

// Corrupted DB: move it aside and start fresh.
function recoverDatabase(dbPath, backupPath, err) {
    // Close the handle first — on Windows renaming a file SQLite still holds
    // open fails silently, and the retry then reopens the same corrupt file.
    try { if (db) db.close() } catch (_) {}
    db = null
    if (fs.existsSync(dbPath)) {
      for (const [from, to] of [[dbPath, backupPath], [`${dbPath}-wal`, `${backupPath}-wal`], [`${dbPath}-shm`, `${backupPath}-shm`]]) {
        try { if (fs.existsSync(from)) fs.renameSync(from, to) } catch (_) {}
      }
    }
    try {
      db = new Database(dbPath)
      db.pragma('journal_mode = WAL')
      db.pragma('foreign_keys = ON')

      const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
      db.exec(schema)
      // Same migrations as the normal path — without these the fresh database
      // is missing every column added since schema.sql was written, and the
      // very first games:add would throw.
      runMigrations()
      seedDefaults()
    } catch (fatal) {
      db = null
      try { require('../logger').error('initDatabase: recovery failed', { message: fatal.message, original: err.message }) } catch (_) {}
      throw new Error(`KoZo could not open its database (${fatal.message}). The previous file was moved to ${backupPath}.`)
    }
    try { require('../logger').warn('initDatabase: recovered from an unreadable database', { message: err.message }) } catch (_) {}

    return db
}

// achievement_unlocks.unlocked_at was created NOT NULL, but Steam reports
// unlocktime 0 for unlocks it has no date for — and INSERT OR IGNORE turns that
// constraint violation into a silent no-op, so those unlocks were dropped and
// re-detected (re-toasted) on every session-end retry. SQLite can't drop a
// NOT NULL in place, so rebuild the table once.
function relaxUnlockedAtNotNull() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'unlocked_at_nullable_v1'").get()
  if (done) return

  const nullable = db.prepare("SELECT [notnull] FROM pragma_table_info('achievement_unlocks') WHERE name = 'unlocked_at'").get()
  if (!nullable || nullable.notnull === 0) {
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('unlocked_at_nullable_v1', '1')").run()
    return
  }

  try {
    db.pragma('foreign_keys = OFF')
    db.transaction(() => {
      db.exec(`
        CREATE TABLE achievement_unlocks_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          achievement_id INTEGER NOT NULL,
          session_id INTEGER,
          unlocked_at TIMESTAMP,
          source TEXT NOT NULL,
          FOREIGN KEY (achievement_id) REFERENCES achievements(id) ON DELETE CASCADE,
          FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE SET NULL,
          UNIQUE(achievement_id)
        );
        INSERT INTO achievement_unlocks_new (id, achievement_id, session_id, unlocked_at, source)
          SELECT id, achievement_id, session_id, unlocked_at, source FROM achievement_unlocks;
        DROP TABLE achievement_unlocks;
        ALTER TABLE achievement_unlocks_new RENAME TO achievement_unlocks;
      `)
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('unlocked_at_nullable_v1', '1')").run()
    })()
  } catch (e) {
    console.error('relaxUnlockedAtNotNull failed:', e.message)
  } finally {
    try { db.pragma('foreign_keys = ON') } catch (_) {}
  }
}

function seedDefaults() {
  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  )
  const seedSettings = db.transaction(() => {
    for (const [key, value] of DEFAULT_SETTINGS) {
      insertSetting.run(key, value)
    }
  })
  seedSettings()
}

// One-time migration: merge duplicate game_list rows (same Steam appid or same
// name, case-insensitive). Manual adds had no appid so the old appid-only
// dedupe let identical entries pile up (e.g. two "Dead Cells" cards). Keeps the
// row linked to a library game (else the oldest), moves custom-list memberships
// over, backfills missing fields from the losers, then deletes them.
function dedupeGameList() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'game_list_dedupe_v1'").get()
  if (done) return

  const run = db.transaction(() => {
    const rows = db.prepare('SELECT id, game_id, steam_app_id, name, banner_url, rating, genres FROM game_list ORDER BY id').all()
    const groups = new Map()
    for (const r of rows) {
      const key = r.steam_app_id != null ? `a:${r.steam_app_id}` : `n:${(r.name || '').toLowerCase()}`
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(r)
    }

    for (const group of groups.values()) {
      if (group.length < 2) continue
      const keeper = group.find(r => r.game_id != null) || group[0]
      for (const loser of group) {
        if (loser.id === keeper.id) continue
        // Backfill anything the keeper lacks from the duplicate.
        const patch = {}
        for (const col of ['game_id', 'steam_app_id', 'banner_url', 'rating', 'genres']) {
          if (keeper[col] == null && loser[col] != null) { patch[col] = loser[col]; keeper[col] = loser[col] }
        }
        if (Object.keys(patch).length) {
          const sets = Object.keys(patch).map(c => `${c} = @${c}`).join(', ')
          db.prepare(`UPDATE game_list SET ${sets} WHERE id = @id`).run({ ...patch, id: keeper.id })
        }
        // Move custom-list memberships onto the keeper, then drop the duplicate.
        db.prepare('INSERT OR IGNORE INTO custom_list_games (list_id, item_id, added_at) SELECT list_id, ?, added_at FROM custom_list_games WHERE item_id = ?')
          .run(keeper.id, loser.id)
        db.prepare('DELETE FROM custom_list_games WHERE item_id = ?').run(loser.id)
        db.prepare('DELETE FROM game_list WHERE id = ?').run(loser.id)
      }
    }

    // Orphaned settings left over from the removed GitHub sync feature.
    db.prepare("DELETE FROM settings WHERE key LIKE 'github_%'").run()

    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('game_list_dedupe_v1', '1')").run()
  })
  try { run() } catch (e) { console.error('dedupeGameList failed:', e.message) }
}

// One-time migration: categories were replaced by Steam genres + custom lists.
// Every category that actually has games assigned becomes a custom list with the
// same games; empty categories (including the old seeded defaults) are dropped
// silently. Guarded by a settings flag so it never runs twice.
function migrateCategoriesToCustomLists() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'categories_migrated_v1'").get()
  if (done) return

  const migrate = db.transaction(() => {
    const cats = db.prepare(`
      SELECT c.id, c.name, c.emoji, c.display_order
      FROM categories c
      WHERE EXISTS (SELECT 1 FROM game_list gl WHERE gl.category_id = c.id)
      ORDER BY c.display_order
    `).all()

    const insertList = db.prepare(
      'INSERT INTO custom_lists (name, emoji, display_order) VALUES (?, ?, ?)'
    )
    const insertJunction = db.prepare(
      'INSERT OR IGNORE INTO custom_list_games (list_id, item_id) VALUES (?, ?)'
    )
    const itemsForCat = db.prepare('SELECT id FROM game_list WHERE category_id = ?')

    for (const cat of cats) {
      const listId = insertList.run(cat.name, cat.emoji, cat.display_order).lastInsertRowid
      for (const item of itemsForCat.all(cat.id)) {
        insertJunction.run(listId, item.id)
      }
    }

    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('categories_migrated_v1', 'true')").run()
  })
  // A failure here must not reach initDatabase's catch — that path treats any
  // throw as "the database file is corrupt" and moves it aside.
  try { migrate() } catch (e) { console.error('migrateCategoriesToCustomLists failed:', e.message) }
}

// One-time migration: delete every unlock the removed screen-OCR watcher wrote.
//
// That watcher marked an achievement unlocked whenever its NAME appeared as a
// substring of any text it read off the screen — with no requirement that an
// "achievement unlocked" banner was showing. Games that title their missions
// after their achievements (GTA IV is the worst case) therefore auto-unlocked
// dozens of them straight off mission cards, which is why the achievement list
// showed random completed entries. The feature is gone (see crackWatcher
// watchGame); this clears the bad rows it left behind.
//
// XP is always derived from the raw tables, so it corrects itself — but
// xpTracker's remembered baseline (xp_last_total / xp_last_level) has to move
// down with it, otherwise the user would have to re-earn the removed XP before
// any future gain registered. Unlocks from every other source (steam_api,
// steam_stats, crack, manual) are untouched.
// One time: achievements stored twice because Steam wrote a name in capitals once and in
// small letters once (see bulkUpsertAchievements). The first one stored stays; an unlock
// on the copy moves to it (the earlier date wins), then the copy goes. XP is worked out
// from the database, so it drops back by itself.
function mergeCaseDuplicateAchievements() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'ach_case_dupes_v1'").get()
  if (done) return
  db.transaction(() => {
    const dupes = db.prepare(`
      SELECT d.id AS dup, k.id AS keep FROM achievements d
      JOIN achievements k ON k.game_id = d.game_id AND lower(k.steam_api_name) = lower(d.steam_api_name) AND k.id < d.id
      WHERE NOT EXISTS (SELECT 1 FROM achievements k2 WHERE k2.game_id = d.game_id AND lower(k2.steam_api_name) = lower(d.steam_api_name) AND k2.id < k.id)
    `).all()
    const unlockOf = db.prepare('SELECT id, unlocked_at, session_id FROM achievement_unlocks WHERE achievement_id = ?')
    const move = db.prepare('UPDATE achievement_unlocks SET achievement_id = ? WHERE id = ?')
    const setDate = db.prepare('UPDATE achievement_unlocks SET unlocked_at = ?, session_id = COALESCE(session_id, ?) WHERE id = ?')
    const del = db.prepare('DELETE FROM achievements WHERE id = ?')
    for (const { dup, keep } of dupes) {
      const u = unlockOf.get(dup)
      if (u) {
        const k = unlockOf.get(keep)
        if (!k) move.run(keep, u.id)
        else if (u.unlocked_at && (!k.unlocked_at || u.unlocked_at < k.unlocked_at)) setDate.run(u.unlocked_at, u.session_id, k.id)
      }
      del.run(dup)
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ach_case_dupes_v1', ?)").run(String(dupes.length))
  })()
}

function purgeOcrUnlocks() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'ocr_unlocks_purged_v1'").get()
  if (done) return

  const run = db.transaction(() => {
    const removed = db.prepare("DELETE FROM achievement_unlocks WHERE source = 'ocr'").run().changes
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ocr_unlocks_purged_v1', '1')").run()
    // The OCR toggle no longer exists — drop its orphaned setting too.
    db.prepare("DELETE FROM settings WHERE key = 'ocr_achievement_watch'").run()
    return removed
  })

  let removed = 0
  try { removed = run() } catch (e) {
    console.error('purgeOcrUnlocks failed:', e.message)
    return
  }
  if (!removed) return

  // Re-baseline XP so the next xpTracker.check() diffs against reality.
  try {
    const xp = require('../services/xp').computeXp()
    const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    set.run('xp_last_total', String(xp.totalXp))
    set.run('xp_last_level', String(xp.level))
  } catch (e) {
    console.error('purgeOcrUnlocks: XP re-baseline failed:', e.message)
  }

  // Tesseract's cached language data is dead weight now that OCR is gone.
  try {
    fs.rmSync(path.join(app.getPath('userData'), 'ocr-cache'), { recursive: true, force: true })
  } catch (_) {}

  try {
    require('../logger').info(`purgeOcrUnlocks: removed ${removed} screen-OCR achievement unlock(s)`)
  } catch (_) {}
}

// One-time cleanup for a short-lived bug: steamStatsWatcher
// briefly fell back to ANY account's UserGameStats_*_<appid>.bin when the
// user's own was missing — and imported other accounts' achievements for
// family-shared games (47 Ghost of Tsushima unlocks the user never earned).
// Achievements are per-account even for shared games, so a 'steam_stats'
// unlock on a game with no OWN-account stats file can only be foreign —
// delete exactly those. Legit games keep their file, so they're untouched;
// so are all other sources (steam_api, crack, manual).
function purgeForeignStatsUnlocks() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'foreign_stats_purged_v1'").get()
  if (done) return

  // Steam install dir — same resolution steamStatsWatcher uses, inlined so the
  // migration cannot pull service requires into DB init.
  let steamPath = null
  try {
    const { execSync } = require('child_process')
    const out = execSync('reg query "HKCU\\Software\\Valve\\Steam" /v SteamPath', { encoding: 'utf8', stdio: 'pipe' })
    const m = out.match(/SteamPath\s+REG_SZ\s+(.+)/i)
    if (m) {
      const p = m[1].trim().replace(/\//g, '\\')
      if (fs.existsSync(p)) steamPath = p
    }
  } catch {}
  if (!steamPath && fs.existsSync('C:\\Program Files (x86)\\Steam')) steamPath = 'C:\\Program Files (x86)\\Steam'

  let acct = null
  try {
    const raw = db.prepare("SELECT value FROM settings WHERE key = 'steam_user_id'").get()?.value
    if (raw && /^\d+$/.test(String(raw).trim())) {
      const id64 = BigInt(String(raw).trim())
      const base = 76561197960265728n
      if (id64 > base) acct = (id64 - base).toString()
    }
  } catch {}

  // Can't verify ownership without both — leave the flag unset so the purge
  // retries on a later boot instead of guessing.
  if (!steamPath || !acct) return

  const statsDir = path.join(steamPath, 'appcache', 'stats')
  let removed = 0
  try {
    const games = db.prepare('SELECT id, steam_app_id FROM games WHERE steam_app_id IS NOT NULL').all()
    const del = db.prepare(
      "DELETE FROM achievement_unlocks WHERE source = 'steam_stats' AND achievement_id IN (SELECT id FROM achievements WHERE game_id = ?)"
    )
    const run = db.transaction(() => {
      let n = 0
      for (const g of games) {
        let ownExists = false
        try { ownExists = fs.existsSync(path.join(statsDir, `UserGameStats_${acct}_${g.steam_app_id}.bin`)) } catch {}
        if (!ownExists) n += del.run(g.id).changes
      }
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('foreign_stats_purged_v1', '1')").run()
      return n
    })
    removed = run()
  } catch (e) {
    console.error('purgeForeignStatsUnlocks failed:', e.message)
    return
  }
  if (!removed) return

  // Re-baseline XP so the next xpTracker.check() diffs against reality (same
  // reason as purgeOcrUnlocks above).
  try {
    const xp = require('../services/xp').computeXp()
    const set = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    set.run('xp_last_total', String(xp.totalXp))
    set.run('xp_last_level', String(xp.level))
  } catch (e) {
    console.error('purgeForeignStatsUnlocks: XP re-baseline failed:', e.message)
  }

  try {
    require('../logger').info(`purgeForeignStatsUnlocks: removed ${removed} foreign-account achievement unlock(s)`)
  } catch (_) {}
}

// One-time repair for games that were pointed at ANOTHER game's executable.
// Nothing in KoZo ever cross-checked a game's title against the exe it tracks,
// so a wrong pick in the Add Game flow silently credited that exe's playtime to
// the wrong game — for months. Two causes, both now fixed at the source:
//   • AddGameModal named a game after the LAST path segment, so browsing to
//     "…\007 First Light\Retail\007FirstLight.exe" created a game called
//     "Retail" (fixed: deriveGameNameFromPath in src/lib/utils.js).
//   • pcScanner's exe picker fell back to "largest file", which handed back
//     StellarBlade's crs-handler.exe (fixed: isHelperExe + acronym matching).
// Each entry only fires if the row STILL matches exactly what was diagnosed,
// so this can never rewrite a
// row the user has already corrected by hand.
const EXE_MISATTRIBUTION_FIXES = [
  {
    // 85 sessions / 52.8 h of League of Legends were filed under Ruined King.
    // The playtime is real, only the label was wrong, so the sessions stay and
    // the game is renamed. Ruined King's Steam art + achievement schema are
    // dropped (League of Legends is not on Steam and has no Steam achievements;
    // this row had 0 unlocks, so nothing earned is lost).
    match: { name: 'Ruined King: A League of Legends Story™', exe_name: 'League of Legends.exe' },
    set: {
      name: 'League of Legends', manual_appid: null, steam_app_id: null,
      banner_url: null, banner_local_path: null, hero_local_path: null, source: 'manual',
    },
    dropAchievements: true,
  },
  {
    // Named after its own "Retail" subfolder. Tracking was correct all along —
    // the exe, art, appid and 24 unlocks all belong to 007 First Light.
    match: { name: 'Retail', exe_name: '007FirstLight.exe' },
    set: { name: '007 First Light' },
  },
  {
    // crs-handler.exe is Unreal's crash reporter, not the game. Every unrelated
    // process of that name started a phantom StellarBlade session.
    match: { name: 'StellarBlade', exe_name: 'crs-handler.exe' },
    set: { exe_name: 'SB.exe' },
    // crs-handler.exe is Sony's Crash Reporting Service, shipped in every one
    // of their PC ports — so a session of The Last of Us Part I started a
    // StellarBlade session at the same millisecond and ran for its whole 24
    // minutes. The exe was wrong from the moment the game was added, so every
    // session ever recorded against it came from another game's process.
    dropAllSessions: true,
  },
]

function repairExeMisattribution() {
  const done = db.prepare("SELECT value FROM settings WHERE key = 'exe_misattribution_repair_v1'").get()
  if (done) return

  const run = db.transaction(() => {
    const applied = []
    for (const fix of EXE_MISATTRIBUTION_FIXES) {
      const row = db.prepare('SELECT id FROM games WHERE name = ? AND exe_name = ?')
        .get(fix.match.name, fix.match.exe_name)
      if (!row) continue

      const cols = Object.keys(fix.set)
      db.prepare(`UPDATE games SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`)
        .run(...cols.map(c => fix.set[c]), row.id)

      if (fix.dropAchievements) {
        db.prepare('DELETE FROM achievements WHERE game_id = ?').run(row.id)
      }
      if (fix.dropAllSessions) {
        db.prepare('DELETE FROM sessions WHERE game_id = ?').run(row.id)
        // total_playtime_seconds is a denormalised counter, so clearing the
        // sessions alone would leave the card still showing the phantom time.
        db.prepare(`UPDATE games SET total_playtime_seconds = 0, first_played_at = NULL,
                                     last_played_at = NULL WHERE id = ?`).run(row.id)
      }
      applied.push(`${fix.match.name} → ${fix.set.name || fix.set.exe_name}`)
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('exe_misattribution_repair_v1', '1')").run()
    return applied
  })

  let applied = []
  try { applied = run() } catch (e) {
    console.error('repairExeMisattribution failed:', e.message)
    return
  }
  if (!applied.length) return
  try {
    require('../logger').info(`repairExeMisattribution: corrected ${applied.length} game(s): ${applied.join('; ')}`)
  } catch (_) {}
}

// Close on quit so SQLite runs its shutdown checkpoint and folds the WAL back
// into the database. Without it the -wal file is never truncated: it had grown
// to 3.9 MB against a 0.6 MB database. Safe to call more than once.
function closeDatabase() {
  if (!db) return
  try { db.pragma('wal_checkpoint(TRUNCATE)') } catch (_) {}
  try { db.close() } catch (_) {}
  db = null
}

module.exports = { initDatabase, getDb, closeDatabase }
