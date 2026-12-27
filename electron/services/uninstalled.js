// A game was uninstalled: its folder (or its game file) is gone, so installCheck flagged it
// not installed. Before, the card only went dim and the game stayed "Playing" everywhere,
// also on the Game List (the maker uninstalled Need for Speed Most Wanted and it still said
// Playing). Now a card in KoZo's corner (components/prompts/UninstalledCard.jsx, the maker's pick
// over a bar or a window) asks what to do: a status, Remove from Library, Delete from KoZo,
// or keep it as it is.
//
// Asked once per game and folder (setting `uninstall_asked`: { id: install_path }). A game
// that comes back (reinstalled, drive plugged in) is forgotten, so a later uninstall asks
// again. A game whose whole drive is missing is not asked: that's an unplugged drive.
// A finished game is never asked about (the maker, uninstalling Hollow Knight after finishing
// it: "why would I remove it complete with all of my achievements and sessions time"): it
// stays as it is, and counts as answered, so putting it back to Playing before it's
// installed again doesn't bring the card up either. The same for On hold and Dropped (the maker, on
// GTA VI: "I have put it on hold and it's show this"): the card's own answers are given already.
//
// Only a game this PC has seen installed is asked about (setting `installed_seen`, this PC's
// own, never backed up): a game the Library from another PC brought in (Google Drive's
// questions, libraryMerge) was never here, so "its folder is gone from this PC" was wrong and
// the card asked about every one of them on the maker's laptop.

const logger = require('../logger')

const SETTING = 'uninstall_asked'
const SEEN = 'installed_seen'
const STATUSES = new Set(['finished', 'dropped', 'on_hold'])

function db() { return require('../db/database').getDb() }
function settings() { return require('../db/queries/settings') }

function askedMap() {
  try { return JSON.parse(settings().getSetting(SETTING) || '{}') || {} } catch { return {} }
}
function saveAsked(map) {
  try { settings().setSetting(SETTING, JSON.stringify(map)) } catch {}
}

// The games this PC has seen installed. The first time (no setting yet), every game installed
// now counts, and nothing else: a game missing before this rule existed may have come from
// another PC, and asking about one of those is the mistake this fixes.
function seenSet() {
  let raw = null
  try { raw = settings().getSetting(SEEN) } catch {}
  if (raw == null || raw === '') {
    let ids = []
    try { ids = db().prepare('SELECT id FROM games WHERE is_installed = 1').all().map(r => r.id) } catch {}
    try { settings().setSetting(SEEN, JSON.stringify(ids)) } catch {}
    return new Set(ids)
  }
  try { return new Set((JSON.parse(raw) || []).map(Number)) } catch { return new Set() }
}

// installCheck tells it which games it found installed, and Add Game / Scan PC which they added.
function noteInstalled(ids) {
  const seen = seenSet()
  let grew = false
  for (const id of ids || []) if (!seen.has(Number(id))) { seen.add(Number(id)); grew = true }
  if (grew) try { settings().setSetting(SEEN, JSON.stringify([...seen])) } catch {}
}

// Pure: which games to ask about. `rows` are not-installed, not-archived games with a folder;
// `asked` the setting; `gone(path)` true when the folder's whole drive is missing;
// `wasHere` the games this PC has seen installed (left out: every game counts).
const isSettled = (r) => STATUSES.has(r.completion_status || r.list_status)
function pickPending(rows, asked, driveGone, wasHere = null) {
  const out = []
  const seen = new Set()
  for (const r of rows) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    if (wasHere && !wasHere.has(r.id)) continue
    if (asked[r.id] && asked[r.id] === r.install_path) continue
    if (isSettled(r)) continue
    if (driveGone(r.install_path)) continue
    out.push(r)
  }
  return out
}

// Answers for games that are installed again (or gone) are dropped, so they're asked next time.
function forgetReturned(asked, stillMissingIds) {
  const keep = {}
  for (const [id, p] of Object.entries(asked)) if (stillMissingIds.has(Number(id))) keep[id] = p
  return keep
}

function driveGone(p) {
  const m = /^([a-z]):[\\/]/i.exec(String(p || ''))
  if (!m) return false
  try { return !require('fs').existsSync(`${m[1]}:\\`) } catch { return false }
}

function pending() {
  let rows = []
  try {
    rows = db().prepare(`
      SELECT g.id, g.name, g.install_path, g.completion_status, g.banner_local_path, g.banner_url,
             g.steam_app_id, g.total_playtime_seconds,
             (SELECT gl.status FROM game_list gl WHERE gl.game_id = g.id LIMIT 1) AS list_status
      FROM games g
      WHERE g.is_installed = 0 AND COALESCE(g.is_archived, 0) = 0
        AND g.install_path IS NOT NULL AND g.install_path != ''
      ORDER BY g.last_played_at DESC, g.id
    `).all()
  } catch (e) { logger.warn('uninstalled: list failed', { message: e.message }); return [] }
  const asked = askedMap()
  // Removed games too: one answered with Remove and restored later was asked about all over again.
  let missing = rows
  try { missing = db().prepare('SELECT id FROM games WHERE is_installed = 0').all() } catch {}
  const trimmed = forgetReturned(asked, new Set(missing.map(r => r.id)))
  let changed = Object.keys(trimmed).length !== Object.keys(asked).length
  for (const r of rows) {
    if (!isSettled(r) || trimmed[r.id] === r.install_path || driveGone(r.install_path)) continue
    trimmed[r.id] = r.install_path
    changed = true
  }
  if (changed) saveAsked(trimmed)
  return pickPending(rows, trimmed, driveGone, seenSet())
}

function markAsked(id) {
  const g = db().prepare('SELECT install_path FROM games WHERE id = ?').get(id)
  const map = askedMap()
  map[id] = g?.install_path || ''
  saveAsked(map)
}

/**
 * The answer from the card. `action`: finished | dropped | on_hold (a status, the game stays
 * in the Library, dimmed), remove (Library's Remove: the history stays, Archived shelf),
 * delete (the game, its history and its Game List entry), keep (nothing changes).
 * `deleteGames` is ipc.js's delete, passed in so the file cleanup lives in one place.
 */
function answer(id, action, { deleteGames } = {}) {
  id = Number(id)
  const game = db().prepare('SELECT id, name, completion_status FROM games WHERE id = ?').get(id)
  if (!game) return { ok: true }
  const statusSync = require('./statusSync')
  if (STATUSES.has(action)) {
    // Dropped here asks nothing more: this card offered Remove beside it.
    statusSync.setGameStatus(id, action, { announce: action !== 'dropped' })
    markAsked(id)
  } else if (action === 'remove') {
    // Removed and not installed isn't "Playing" any more: On hold says it was left unfinished,
    // and the card's button says so before it's pressed.
    if (game.completion_status === 'playing') statusSync.setGameStatus(id, 'on_hold')
    db().prepare('UPDATE games SET is_archived = 1 WHERE id = ?').run(id)
    markAsked(id)
  } else if (action === 'delete') {
    if (typeof deleteGames !== 'function') throw new Error('No delete')
    deleteGames([id], { listRows: true })
    const map = askedMap(); delete map[id]; saveAsked(map)
  } else if (action === 'keep') {
    markAsked(id)
  } else {
    throw new Error(`Unknown answer: ${action}`)
  }
  logger.info(`uninstalled: "${game.name}" → ${action}`)
  try { require('./autoBackup').markDirty() } catch {}
  return { ok: true }
}

module.exports = { pending, answer, pickPending, forgetReturned, noteInstalled, SETTING, SEEN }
