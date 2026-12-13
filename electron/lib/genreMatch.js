// The genres a game counts as, for the Game List's Genre dropdown (its filter runs in SQL here).
// The same rule as src/lib/genres.js: keep the two the same (scripts/test-parsers.js checks
// that they agree). genreNames.json is the one list of Steam tags KoZo calls a genre.
const NAMES = require('./genreNames.json')

const low = (v) => String(v || '').trim().toLowerCase()
function listOf(v) {
  if (Array.isArray(v)) return v
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : [] } catch { return [] }
}
// Steam's broad genres and the game's ten strongest tags (a weaker tag is one that few players
// gave, so it would bring in games nobody calls that). Horror takes Survival Horror too.
const STRONG_TAGS = 10
function hasGenre(item, genre) {
  const g = low(genre)
  return !!g && [...listOf(item?.genres), ...listOf(item?.tags).slice(0, STRONG_TAGS)].some(t => low(t) === g || low(t).endsWith(` ${g}`))
}
// What the dropdown offers: only genres that at least one of these games has, A to Z.
function genresIn(items) {
  const out = new Map()
  for (const n of NAMES) if (items.some(i => hasGenre(i, n))) out.set(low(n), n)
  for (const i of items) for (const n of listOf(i?.genres)) if (low(n) && !out.has(low(n))) out.set(low(n), n)
  return [...out.values()].sort((a, b) => a.localeCompare(b))
}

module.exports = { hasGenre, genresIn, STRONG_TAGS }
