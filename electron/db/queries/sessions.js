const { getDb } = require('../database')

// Sessions shorter than this aren't kept: a launcher flash, a crash on start
// or a quick check isn't a play session. A relaunch within the 3 minute merge
// window still joins the session before it, so nothing real is lost.
const MIN_SESSION_SEC = 60

function listSessions(filters = {}) {
  let query = `
    SELECT s.*, g.name AS game_name, g.banner_local_path, g.banner_url
    FROM sessions s
    JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NOT NULL
  `
  const params = []

  if (filters.gameId) {
    query += ' AND s.game_id = ?'
    params.push(filters.gameId)
  }

  if (filters.from) {
    query += ' AND s.started_at >= ?'
    params.push(filters.from)
  }

  if (filters.to) {
    query += ' AND s.started_at <= ?'
    params.push(filters.to)
  }

  query += ' ORDER BY s.started_at DESC'

  if (filters.limit) {
    query += ' LIMIT ?'
    params.push(filters.limit)
  }

  if (filters.offset) {
    query += ' OFFSET ?'
    params.push(filters.offset)
  }

  return getDb().prepare(query).all(...params)
}

function getSession(id) {
  return getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(id)
}

function getActiveSessions() {
  return getDb().prepare(`
    SELECT s.*, g.name AS game_name, g.exe_name
    FROM sessions s
    JOIN games g ON g.id = s.game_id
    WHERE s.ended_at IS NULL
  `).all()
}

function startSession(gameId) {
  const now = new Date().toISOString()
  const result = getDb().prepare(`
    INSERT INTO sessions (game_id, started_at) VALUES (?, ?)
  `).run(gameId, now)

  getDb().prepare(`
    UPDATE games SET first_played_at = COALESCE(first_played_at, ?), last_played_at = ? WHERE id = ?
  `).run(now, now, gameId)

  return getSession(result.lastInsertRowid)
}

// Like startSession, but if a session for this game ended within the last
// 3 minutes (e.g. because KoZo was restarted while the game was running),
// reopen that session instead of creating a new one so restarts don't
// produce a flood of short split sessions.
function resumeOrStartSession(gameId) {
  const db = getDb()
  const MERGE_WINDOW_SEC = 3 * 60

  // Any DB-level orphan (ended_at IS NULL) left from a crash. Re-attach only if
  // it is FRESH — its game's last heartbeat is inside the merge window. An older
  // orphan is a crash leftover from a previous play; re-attaching it would count
  // every hour since as playtime, so close it at the last observed moment first.
  const orphan = db.prepare(
    `SELECT * FROM sessions WHERE game_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1`
  ).get(gameId)
  if (orphan) {
    const startMs = new Date(orphan.started_at).getTime()
    const game = db.prepare('SELECT last_played_at FROM games WHERE id = ?').get(gameId)
    const beatMs = Math.max(startMs, game?.last_played_at ? new Date(game.last_played_at).getTime() : startMs)
    // Carry the idle already persisted on the row (heartbeat) so it stays excluded.
    const storedIdle = Math.max(0, orphan.idle_seconds || 0)
    if (Date.now() - beatMs <= MERGE_WINDOW_SEC * 1000) return { ...orphan, prev_excluded: storedIdle }

    const dur = Math.max(0, Math.floor((beatMs - startMs) / 1000) - storedIdle)
    db.prepare('UPDATE sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?')
      .run(new Date(beatMs).toISOString(), dur, orphan.id)
    if (dur >= MIN_SESSION_SEC) {
      db.prepare('UPDATE games SET total_playtime_seconds = total_playtime_seconds + ? WHERE id = ?').run(dur, gameId)
    } else {
      db.prepare('DELETE FROM sessions WHERE id = ?').run(orphan.id)
    }
  }

  // Recently-ended session within the 3-minute merge window.
  const cutoff = new Date(Date.now() - MERGE_WINDOW_SEC * 1000).toISOString()
  const recent = db.prepare(
    `SELECT * FROM sessions WHERE game_id = ? AND ended_at >= ? ORDER BY ended_at DESC LIMIT 1`
  ).get(gameId, cutoff)

  if (recent) {
    // Idle/AFK seconds already excluded from this leg. Reopening recomputes the
    // duration from the raw timestamps, so the caller has to carry the exclusion
    // forward — otherwise a merge silently re-credits time spent away.
    const rawSpanSec = Math.max(0, Math.floor((new Date(recent.ended_at) - new Date(recent.started_at)) / 1000))
    // The gap between the previous leg's end and this reopen is NOT playtime
    // either: the session only ended because KoZo confirmed the exe was gone
    // (scan miss or real quit), so the gap is by definition time the game
    // wasn't running. Same accounting resolveOrphanSessions applies to the
    // KoZo-was-off gap. Without this, every quick quit-and-relaunch silently
    // re-credited up to 3 minutes of confirmed-closed time.
    const gapSec = Math.max(0, Math.floor((Date.now() - new Date(recent.ended_at).getTime()) / 1000))
    const prevExcluded = Math.max(0, rawSpanSec - (recent.duration_seconds || 0)) + gapSec
    // Reverse the playtime credit then reopen the row so duration accumulates naturally.
    db.prepare(`UPDATE games SET total_playtime_seconds = MAX(0, total_playtime_seconds - ?) WHERE id = ?`)
      .run(recent.duration_seconds || 0, gameId)
    db.prepare(`UPDATE sessions SET ended_at = NULL, duration_seconds = NULL WHERE id = ?`)
      .run(recent.id)
    return { ...getSession(recent.id), prev_excluded: prevExcluded }
  }

  return startSession(gameId)
}

function endSession(id) {
  const now = new Date().toISOString()
  const session = getSession(id)
  if (!session) return null

  const durationSeconds = Math.max(
    0,
    Math.floor((new Date(now) - new Date(session.started_at)) / 1000)
  )

  getDb().prepare(`
    UPDATE sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?
  `).run(now, durationSeconds, id)

  getDb().prepare(`
    UPDATE games
    SET total_playtime_seconds = total_playtime_seconds + ?,
        last_played_at = ?
    WHERE id = ?
  `).run(durationSeconds, now, session.game_id)

  return getSession(id)
}

function getWeeklyPlaytime() {
  const since = new Date(Date.now() - 7 * 86400000).toISOString()
  return getDb().prepare(`
    SELECT COALESCE(SUM(duration_seconds), 0) AS seconds
    FROM sessions
    WHERE ended_at IS NOT NULL AND started_at >= ?
  `).get(since)
}

// SQL: the local day a session (`s`) was surely still being played on. Its played time laid end
// to end from its start: a play from 23:00 to 1:00 is on both days, while one left paused over
// midnight counts for the second day only when it was played for longer than until midnight.
// A minute past it at least, like the shortest session KoZo keeps.
const LAST_PLAY_DAY = `DATE(s.started_at, '+' || MAX(0, COALESCE(s.duration_seconds, 0) - ${MIN_SESSION_SEC}) || ' seconds', 'localtime')`

module.exports = { MIN_SESSION_SEC, LAST_PLAY_DAY, listSessions, getSession, getActiveSessions, startSession, resumeOrStartSession, endSession, getWeeklyPlaytime }
