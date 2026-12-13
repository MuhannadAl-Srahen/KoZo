// Games like's "Because you played" chips. Pure (scripts/test-parsers.js).
//
// They were your most played games of all time, so they never changed (the maker: "could you
// make it updates ... based on something or criteria"). Now, in order:
//   1. played in the last 30 days (30 minutes or more), the latest and longest first
//   2. finished in the last 90 days, or rated 8 and up, the newest finish and best rating first
//   3. most played of all time, only to fill empty places
// A game you dropped, hid, removed or rated 5 or less never shows.

const DAY = 86400000
const MIN_SEC = 30 * 60
const RECENT_SLOTS = 6   // recent games leave room for the ones you loved

export function hoursText(sec) {
  const h = sec / 3600
  return h >= 1 ? `${Math.round(h)}h` : `${Math.round(sec / 60)}m`
}

// games: Library rows; rows: Game List rows; lately: [{ game_id, seconds, last_at }].
// Returns [{ id (Steam), name, why }].
export function playedSeeds({ games = [], rows = [], lately = [], now = Date.now(), max = 10 } = {}) {
  const ratingOf = new Map(), statusOf = new Map()
  for (const r of rows) {
    const id = Number(r.steam_app_id)
    if (!id) continue
    if (r.rating != null) ratingOf.set(id, Number(r.rating))
    if (r.status) statusOf.set(id, r.status)
  }
  const bad = (id, g) => {
    const rating = ratingOf.get(id)
    return (rating != null && rating > 0 && rating <= 5) || (g?.completion_status || statusOf.get(id)) === 'dropped'
      || !!g?.is_hidden || !!g?.is_archived
  }
  const recent = new Map(lately.map(l => [Number(l.game_id), l]))
  const own = games.filter(g => Number(g.steam_app_id) > 0)
  const blocked = new Set(own.filter(g => bad(Number(g.steam_app_id), g)).map(g => Number(g.steam_app_id)))

  // A game's hours count half after ten days, so last week's game comes before last month's.
  const weight = (l) => l.seconds * 0.5 ** (Math.max(0, now - Date.parse(l.last_at)) / (10 * DAY))
  const played = own.map(g => ({ g, l: recent.get(g.id) })).filter(x => x.l && x.l.seconds >= MIN_SEC)
    .sort((a, b) => weight(b.l) - weight(a.l))
    .map(({ g, l }) => ({ id: Number(g.steam_app_id), name: g.name, why: `Played ${hoursText(l.seconds)} in the last 30 days` }))

  const byId = new Map()
  for (const g of own) {
    const at = g.completion_status === 'finished' ? Date.parse(g.completion_status_at || '') : NaN
    const fresh = now - at < 90 * DAY
    const rating = ratingOf.get(Number(g.steam_app_id)) || 0
    if (fresh || rating >= 8) byId.set(Number(g.steam_app_id), { name: g.name, at: fresh ? at : 0, rating, fresh })
  }
  for (const r of rows) {
    const id = Number(r.steam_app_id)
    if (id && !byId.has(id) && Number(r.rating) >= 8) byId.set(id, { name: r.name, at: 0, rating: Number(r.rating), fresh: false })
  }
  const loved = [...byId.entries()].sort(([, a], [, b]) => b.at - a.at || b.rating - a.rating)
    .map(([id, x]) => ({ id, name: x.name, why: x.rating >= 8 ? `You rated it ${Math.round(x.rating)}` : 'You finished it lately' }))

  const most = [...own].filter(g => (g.total_playtime_seconds || 0) >= MIN_SEC)
    .sort((a, b) => b.total_playtime_seconds - a.total_playtime_seconds)
    .map(g => ({ id: Number(g.steam_app_id), name: g.name, why: `Played ${hoursText(g.total_playtime_seconds)} in all` }))

  const out = [], seen = new Set()
  for (const x of [...played.slice(0, RECENT_SLOTS), ...loved, ...played.slice(RECENT_SLOTS), ...most]) {
    if (out.length >= max) break
    if (seen.has(x.id) || blocked.has(x.id) || bad(x.id, null)) continue
    seen.add(x.id)
    out.push(x)
  }
  return out
}
