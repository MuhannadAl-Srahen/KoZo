'use strict'

// Covers with no key for games that aren't on Steam (the maker: "anything that can be done without
// the key and just can be build in it would be better"). GOG keeps a database of games from every
// store for its Galaxy app, and it answers without a key: League of Legends, Valorant, Genshin
// Impact, Escape from Tarkov and old games that are sold nowhere now. steamGridDb.js uses it when
// the player has no SteamGridDB key, or when SteamGridDB finds nothing.
//
// Ids are `gog:<id>`, so they never mix with SteamGridDB's numbers.

const API = 'https://gamesdb.gog.com'
const PREFIX = 'gog:'
const cache = new Map()   // id -> item, so picking one from a search asks nothing again

const isId = (id) => String(id || '').startsWith(PREFIX)

// ── Pure ─────────────────────────────────────────────────────────────────────

// "…/<hash>{formatter}.{ext}?namespace=gamesdb". Only GOG's own picture server.
function imageUrl(image, formatter = '') {
  const url = String(image?.url_format || '').replace('{formatter}', formatter).replace('{ext}', 'jpg')
  return /^https:\/\/images\.gog\.com\//.test(url) && !/[{}]/.test(url) ? url : null
}

// `releases` = in how many stores the game is known, which tells the real one from its leftovers
// (an empty "Starcraft (2030)" beside the 1998 game).
function toItem(g) {
  const name = g?.title?.['en-US'] || g?.title?.['*'] || ''
  if (!g?.id || !name || (g.type && g.type !== 'game')) return null
  const year = Number(String(g.first_release_date || '').slice(0, 4)) || null
  return {
    id: PREFIX + g.id, name, year, verified: false, source: 'gog',
    cover: imageUrl(g.vertical_cover), thumb: imageUrl(g.vertical_cover, '_glx_vertical_cover'),
    hero: imageUrl(g.background),
    releases: (g.releases || []).filter(r => r.platform_id !== 'test').length,
  }
}

// What to ask for: the search finds nothing for "Command and Conquer", whose title has "&".
function searchTerm(name) {
  const words = String(name || '').replace(/[™®©]/g, ' ').split(/\s+/).filter(w => w && !/^(and|the|of|a|an|&)$/i.test(w))
  return words.join(' ') || String(name || '').trim()
}

// While typing in Add Game: only names that hold every word typed (the last may be unfinished), names
// that start with it first, then the best known. The search itself is loose: "Osu!" also answers "Ossuary".
function forTyped(query, items) {
  const { nameWords } = require('./steamGridDb')
  const want = nameWords(query)
  if (!want.length) return []
  const starts = (i) => (nameWords(i.name).join(' ').startsWith(want.join(' ')) ? 1 : 0)
  return items
    .filter(i => { const has = nameWords(i.name); return i.cover && want.every(w => has.some(h => h.startsWith(w))) })
    .sort((a, b) => starts(b) - starts(a) || b.releases - a.releases)
}

// ── Asking ───────────────────────────────────────────────────────────────────

async function get(pathname, params) {
  if (process.env.KOZO_SMOKE) return null   // a test library's made-up names must not find real art
  const res = await require('../lib/axios').get(API + pathname, {
    params, timeout: 15000, headers: { Accept: 'application/json', 'User-Agent': 'KoZo' }, validateStatus: () => true,
  })
  if (res.status === 404) return null
  if (res.status !== 200) throw new Error(`GOG responded ${res.status}`)
  return res.data
}

function keep(item) {
  if (!item) return null
  cache.delete(item.id); cache.set(item.id, item)
  if (cache.size > 200) cache.delete(cache.keys().next().value)
  return item
}

async function search(name) {
  const title = searchTerm(name)
  if (!title) return []
  const data = await get('/games', { title })
  return (data?.items || []).map(toItem).filter(Boolean).map(keep)
}
async function byId(id) {
  const raw = String(id).slice(PREFIX.length)
  if (!/^\d+$/.test(raw)) return null
  return cache.get(id) || keep(toItem(await get(`/games/${raw}`)))
}
// The game behind a Steam id: never a guess by name.
async function bySteam(appId) {
  const data = await get(`/platforms/steam/external_releases/${Number(appId)}`)
  return keep(toItem(data?.game))
}

// The shapes steamGridDb.js gives: a list of pictures.
const coversOf = (i) => (i?.cover ? [{ id: `${i.id}-cover`, url: i.cover, thumb: i.thumb || i.cover, score: 0 }] : [])
const heroesOf = (i) => (i?.hero ? [{ id: `${i.id}-hero`, url: i.hero, thumb: i.hero }] : [])

module.exports = { isId, search, byId, bySteam, coversOf, heroesOf, toItem, imageUrl, searchTerm, forTyped }
