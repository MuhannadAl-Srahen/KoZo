import NAMES from '../../electron/lib/genreNames.json'

// The Genre dropdown (Discounts, Games like). The Game List's filter runs in SQL with
// the same rule, electron/lib/genreMatch.js: keep the two the same (scripts/test-parsers.js
// checks that they agree). Picked from a list, never typed in a search: the maker found typing
// a genre odd beside the Game List's dropdown.
const low = (v) => String(v || '').trim().toLowerCase()
function listOf(v) {
  if (Array.isArray(v)) return v
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : [] } catch { return [] }
}
// Steam's broad genres and the ten strongest tags. Horror takes Survival Horror too.
export function hasGenre(item, genre) {
  const g = low(genre)
  return !!g && [...listOf(item?.genres), ...listOf(item?.tags).slice(0, 10)].some(t => low(t) === g || low(t).endsWith(` ${g}`))
}
// Every genre, as Steam's own tags ([{ id, name }]), where Steam is asked for the games.
export function genreTags(tags) {
  const by = new Map((tags || []).map(t => [low(t.name), t]))
  return NAMES.map(n => by.get(low(n))).filter(Boolean)
}
