'use strict'
// A game's price on Steam over time, for the chart in the Prices tab (a player, AsukaAzure,
// issue #50: "show game price like when it was dropped like a chart (like steamdb)").
//
// Steam itself keeps no price history anyone can ask for, SteamDB has no service for apps, and
// CheapShark only knows the lowest. IsThereAnyDeal has every change, per country:
//   POST /lookup/id/shop/61/v1   Steam app id -> its game id, no key
//   GET  /games/history/v2       the changes, needs a key (registered at isthereanydeal.com/apps/my)
// The key is KoZo's own (defaults.ITAD_KEY, filled in by the release build from a GitHub secret)
// or the user's (setting `itad_key`). Its rules: name them and link to them, and never change a
// price. So nothing here is filled in or guessed: a point is a change they saw, and the only
// price added is the one Steam shows right now.

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const BASE = 'https://api.isthereanydeal.com'
const SITE = 'https://isthereanydeal.com'
const STEAM_SHOP = 61
const SINCE = '2012-01-01T00:00:00Z'   // without a date they send only the last 3 months
const FRESH = 12 * 3600000
const KEEP = 80                        // games kept on disk

function axios() { return require('axios') }
function settings() { return require('../db/queries/settings') }

function key() {
  let own = ''
  try { own = (settings().getSetting('itad_key') || '').trim() } catch {}
  return own || require('../defaults').ITAD_KEY || ''
}

// ── What was asked before ───────────────────────────────────────────────────
let store = null   // { ids: { appid: id|null }, games: { 'appid:cc': { at, points, currency } } }
function file() { return path.join(require('electron').app.getPath('userData'), 'price-history.json') }
function load() {
  if (store) return store
  try { store = JSON.parse(fs.readFileSync(file(), 'utf8')) } catch {}
  if (!store?.ids || !store?.games) store = { ids: {}, games: {} }
  return store
}
function save() {
  const games = Object.entries(store.games).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP)
  store.games = Object.fromEntries(games)
  try { fs.promises.writeFile(file(), JSON.stringify(store)).catch(() => {}) } catch {}
}

// ── Pure ─────────────────────────────────────────────────────────────────────
// Their log -> the changes, oldest first: { at, cents, regular, pct }, cents null while Steam
// didn't sell it. Cents are the price times 100, like Steam's. Only the newest currency counts:
// a country Steam moved to another currency has older prices that can't be compared. Neighbours
// with the same price are one point.
function toPoints(log) {
  const rows = (Array.isArray(log) ? log : [])
    .filter(e => e && Number(e.shop?.id) === STEAM_SHOP && Number.isFinite(Date.parse(e.timestamp)))
    .map(e => ({ at: Date.parse(e.timestamp), deal: e.deal || null }))
    .sort((a, b) => a.at - b.at)
  const currency = [...rows].reverse().find(r => r.deal)?.deal.price?.currency || null
  const points = []
  for (const r of rows) {
    if (r.deal && r.deal.price?.currency !== currency) { points.length = 0; continue }
    const cents = r.deal ? Math.round(Number(r.deal.price.amount) * 100) : null
    const regular = r.deal ? Math.round(Number(r.deal.regular?.amount ?? r.deal.price.amount) * 100) : null
    if (cents != null && !Number.isFinite(cents)) continue
    const p = { at: r.at, cents, regular, pct: r.deal ? Math.round(Number(r.deal.cut) || 0) : 0 }
    const last = points[points.length - 1]
    if (last && last.cents === p.cents && last.regular === p.regular) continue
    points.push(p)
  }
  while (points.length && points[0].cents == null) points.shift()
  return { points, currency }
}

// Is this really the price history of YOUR store? Their newest full price has to be the one Steam
// shows here now. A country they don't follow can come back with another one's prices, and those
// must never look like yours.
function isYours(points, live) {
  const last = [...points].reverse().find(p => p.cents != null)
  return !!(last && live && last.regular === live.original)
}

// What Steam charges this minute goes last, when it isn't what they saw last (a sale that began
// or ended since).
function withLive(points, live, now) {
  const last = points[points.length - 1]
  if (!live || !last || last.cents === live.final) return points
  return [...points, { at: now, cents: live.final, regular: live.original, pct: live.pct || 0 }]
}

// ── Asking ───────────────────────────────────────────────────────────────────
async function gameId(appid) {
  const s = load()
  if (s.ids[appid]) return s.ids[appid]
  const r = await axios().post(`${BASE}/lookup/id/shop/${STEAM_SHOP}/v1`, [`app/${appid}`], { timeout: 12000 })
  const id = r.data?.[`app/${appid}`] || null
  if (id) { s.ids[appid] = id; save() }
  return id
}

async function ask(appid, cc, fresh = FRESH) {
  const s = load()
  const k = `${appid}:${cc}`
  const kept = s.games[k]
  if (kept && Date.now() - kept.at < fresh) return kept
  try {
    const id = await gameId(appid)
    if (!id) return { at: Date.now(), points: [], currency: null }
    const r = await axios().get(`${BASE}/games/history/v2`, {
      timeout: 15000, params: { id, country: cc, shops: STEAM_SHOP, since: SINCE }, headers: { 'ITAD-API-Key': key() },
    })
    s.games[k] = { at: Date.now(), ...toPoints(r.data) }
    save()
    return s.games[k]
  } catch (e) {
    if (kept) return kept   // old is still true, it only misses the last days
    throw e
  }
}

const running = new Map()
// `live` = Steam's price here now ({ final, original, pct, finalText }, deals.js gamePrices).
// state: 'ok' | 'nokey' | 'none' (they have nothing for this game) | 'failed'.
async function history(appid, { cc, live }) {
  const id = Number(appid)
  if (!id) return { state: 'none' }
  if (!key()) return { state: 'nokey' }
  const k = `${id}:${cc}`
  if (!running.has(k)) {
    running.set(k, (async () => {
      let mine = await ask(id, cc)
      if (cc === 'US') return { ...mine, usPrices: false }
      // The full price may have changed since they were last asked: once more before giving up.
      if (!isYours(mine.points, live)) mine = await ask(id, cc, 3600000)
      if (isYours(mine.points, live)) return { ...mine, usPrices: false }
      // Not the prices Steam shows here: the US ones, and the chart says so.
      return { ...(await ask(id, 'US')), usPrices: true }
    })().finally(() => running.delete(k)))
  }
  try {
    const r = await running.get(k)
    if (!r.points.length) return { state: 'none' }
    const points = r.usPrices ? r.points : withLive(r.points, live, Date.now())
    return { state: 'ok', points, usPrices: r.usPrices, sample: r.usPrices ? '$9.99' : live?.finalText || null, currency: r.currency, now: Date.now(), source: SITE }
  } catch (e) {
    const status = e.response?.status || null
    logger.warn('priceHistory: no answer', { appid: id, status, message: e.message })
    return { state: 'failed', badKey: status === 401 || status === 403 }
  }
}

// Settings > Connections: is this key accepted? Asked with a real question (Half-Life 2).
async function testKey(value) {
  const clean = String(value || '').trim()
  if (!clean) return { valid: true }
  try {
    await axios().get(`${BASE}/games/history/v2`, {
      timeout: 12000, params: { id: '018d937f-012f-73b8-ab2c-898516969e6a', country: 'US', shops: STEAM_SHOP }, headers: { 'ITAD-API-Key': clean },
    })
    return { valid: true }
  } catch (e) {
    const status = e.response?.status
    if (status === 401 || status === 403) return { valid: false, rejected: true, message: 'IsThereAnyDeal refused this key.' }
    return { valid: false, message: 'Could not reach IsThereAnyDeal to check the key.' }
  }
}

module.exports = { history, testKey, toPoints, isYours, withLive, hasKey: () => !!key() }
