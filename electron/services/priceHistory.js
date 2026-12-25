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
//
// KoZo also writes down every Steam price it sees in your country (`record`, called by deals.js
// for each price Steam gives it: Discounts' hourly refresh, a game's window), never sent anywhere.
// Issue #62 (the maker, in Jordan: "Steam says $8, the graph says $18 on the same day"): Steam
// sells there in US dollars but at its own prices, IsThereAnyDeal had nothing that matched, so the
// chart fell back to the US store's prices with no price for today, and the Winter Sale wasn't on
// it. Now: their history is asked again when Steam shows a price they haven't logged yet; KoZo's
// own record fills in after their last change; and where they have nothing for your country,
// KoZo's own record is the chart once it covers two weeks (`OWN_DAYS`), until then the US prices,
// brought up to today and beside the price here now (`here`).

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const BASE = 'https://api.isthereanydeal.com'
const SITE = 'https://isthereanydeal.com'
const STEAM_SHOP = 61
const SINCE = '2012-01-01T00:00:00Z'   // without a date they send only the last 3 months
const FRESH = 12 * 3600000
const KEEP = 80                        // games kept on disk
const HOUR = 3600000
const DAY = 86400000
const OWN_DAYS = 14                    // KoZo's own record is a chart once it covers this long
const SEEN_GAMES = 2000                // games in KoZo's own record
const SEEN_POINTS = 60                 // changes kept per game and country

function axios() { return require('../lib/axios') }
function settings() { return require('../db/queries/settings') }

function key() {
  let own = ''
  try { own = (settings().getSetting('itad_key') || '').trim() } catch {}
  return own || require('../defaults').ITAD_KEY || ''
}

// ── What was asked before ───────────────────────────────────────────────────
let store = null   // { ids: { appid: id|null }, games: { 'appid:cc': { at, points, currency } }, seen: { 'appid:cc': { seen, sample, points } } }
function file() { return path.join(require('electron').app.getPath('userData'), 'price-history.json') }
function load() {
  if (store) return store
  try { store = JSON.parse(fs.readFileSync(file(), 'utf8')) } catch {}
  if (!store?.ids || !store?.games) store = { ids: {}, games: {} }
  if (!store.seen || typeof store.seen !== 'object') store.seen = {}
  return store
}
let saveTimer = null
// In the tray (lib/trayMemory.js): read again from its file when asked, never while a write waits.
function dropMemory() {
  if (saveTimer || running.size) return false
  store = null
  return true
}
function save() {
  const games = Object.entries(store.games).sort((a, b) => b[1].at - a[1].at).slice(0, KEEP)
  store.games = Object.fromEntries(games)
  const seen = Object.entries(store.seen)
  if (seen.length > SEEN_GAMES) store.seen = Object.fromEntries(seen.sort((a, b) => b[1].seen - a[1].seen).slice(0, SEEN_GAMES))
  // Discounts records a few hundred prices at once: one write a few seconds later.
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    try { fs.promises.writeFile(file(), JSON.stringify(store)).catch(() => {}) } catch {}
  }, 3000)
  saveTimer.unref?.()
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

// KoZo's own record of a game's price in one country, with what Steam shows now: a new point
// only when the price changed; `seen` (the last time it was looked at) moves either way.
function addSeen(rec, price, now) {
  if (!price || !Number.isFinite(Number(price.final))) return rec || null
  const points = [...(rec?.points || [])]
  const last = points[points.length - 1]
  if (!last || last.cents !== price.final || last.regular !== price.original) {
    points.push({ at: now, cents: price.final, regular: price.original ?? price.final, pct: price.pct || 0 })
  }
  return { seen: now, sample: price.finalText || rec?.sample || null, points: points.slice(-SEEN_POINTS) }
}

// Pure: the US store's price history drawn at the prices here. IsThereAnyDeal has no history for
// many countries and answers with the US store's (the maker's Khazan in Jordan: their chart said
// $59.99 and $35.99 while Steam asked $34.99 and $20.99), and no service keeps Steam's history for
// those regions (looked for on 2026-12-22). Steam runs a sale at the same % off in every store, so
// each US point becomes the full price here (scaled by the US full price then against now, which
// follows a base price change) with that point's discount: Khazan's -40% is $20.99, as Steam
// asks (Steam drops the fraction of a cent: -85% of $49.99 is $7.49). Null when there is nothing
// to scale by.
function atLocalPrices(points, live, usFullNow) {
  const full = Number(live?.original), usFull = Number(usFullNow)
  if (!(full > 0) || !(usFull > 0) || !points?.length) return null
  return points.map(p => {
    if (p.cents == null) return p
    const regular = Math.round((p.regular ?? p.cents) * full / usFull)
    const pct = p.pct || 0
    return { ...p, regular, cents: pct > 0 ? Math.floor(regular * (100 - pct) / 100 + 1e-6) : (p.cents === 0 ? 0 : regular) }
  })
}

// Their changes, then KoZo's own after their last one (the days since they were asked).
function mergeSeen(points, own) {
  const out = [...points]
  const after = out.length ? out[out.length - 1].at : -Infinity
  for (const p of own || []) {
    if (p.at <= after) continue
    const last = out[out.length - 1]
    if (last && last.cents === p.cents && last.regular === p.regular) continue
    out.push(p)
  }
  return out
}

// Is KoZo's own record long enough to be the chart?
function ownIsLong(points, now) {
  return !!(points?.length && now - points[0].at >= OWN_DAYS * DAY)
}

function lastCents(points) {
  return points.length ? points[points.length - 1].cents : undefined
}

// deals.js: the Steam prices it was just given, for country `cc` (a Map of appid -> { price }).
function record(cc, priced, now = Date.now()) {
  if (!cc || !priced?.size) return
  const s = load()
  let changed = false
  for (const [appid, f] of priced) {
    const k = `${Number(appid)}:${cc}`
    const next = addSeen(s.seen[k], f?.price, now)
    if (next && next !== s.seen[k]) { s.seen[k] = next; changed = true }
  }
  if (changed) save()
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
// `live` = Steam's price here now ({ final, original, pct, finalText }, deals.js gamePrices),
// `liveIn(cc)` = Steam's price now in another country (the US one, when the chart shows theirs).
// state: 'ok' | 'nokey' | 'none' (nothing is known for this game) | 'failed'.
async function history(appid, { cc, live, liveIn } = {}) {
  const id = Number(appid)
  if (!id) return { state: 'none' }
  const now = Date.now()
  const rec = load().seen[`${id}:${cc}`] || null
  const own = rec?.points || []
  const ownAnswer = () => ({
    state: 'ok', points: own, usPrices: false, own: true, since: own[0].at,
    sample: live?.finalText || rec.sample || null, currency: null, now, source: null,
  })
  if (!key()) return ownIsLong(own, now) ? ownAnswer() : { state: 'nokey' }
  const k = `${id}:${cc}`
  if (!running.has(k)) {
    running.set(k, (async () => {
      let mine = await ask(id, cc)
      // A price they haven't logged yet (a sale that began since), or a full price that isn't the
      // one Steam shows here: once more, so a change comes with its own date.
      if (live && (lastCents(mine.points) !== live.final || (cc !== 'US' && !isYours(mine.points, live)))) mine = await ask(id, cc, HOUR)
      if (cc === 'US' || isYours(mine.points, live)) return { ...mine, usPrices: false }
      if (ownIsLong(own, now)) return { own: true }
      // Not the prices Steam shows here: the US ones, up to today, and the chart says so.
      const liveUs = await Promise.resolve(liveIn?.('US')).catch(() => null) || null
      let us = await ask(id, 'US')
      if (liveUs && lastCents(us.points) !== liveUs.final) us = await ask(id, 'US', HOUR)
      return { ...us, usPrices: true, liveUs }
    })().finally(() => running.delete(k)))
  }
  try {
    const r = await running.get(k)
    if (r.own) return ownAnswer()
    if (!r.points.length) return ownIsLong(own, now) ? ownAnswer() : { state: 'none' }
    if (r.usPrices) {
      const usFullNow = r.liveUs?.original ?? [...r.points].reverse().find(p => p.cents != null)?.regular
      const local = atLocalPrices(r.points, live, usFullNow)
      if (local) {
        const points = withLive(mergeSeen(local, own), live, now)
        return { state: 'ok', points, usPrices: false, fromUs: true, sample: live?.finalText || null, currency: null, now, source: SITE }
      }
      return {
        state: 'ok', points: withLive(r.points, r.liveUs, now), usPrices: true, sample: r.liveUs?.finalText || '$9.99',
        here: live ? { final: live.final, original: live.original, pct: live.pct || 0, finalText: live.finalText || null } : null,
        currency: r.currency, now, source: SITE,
      }
    }
    const points = withLive(mergeSeen(r.points, own), live, now)
    return { state: 'ok', points, usPrices: false, sample: live?.finalText || null, currency: r.currency, now, source: SITE }
  } catch (e) {
    const status = e.response?.status || null
    logger.warn('priceHistory: no answer', { appid: id, status, message: e.message })
    if (ownIsLong(own, now)) return ownAnswer()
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

module.exports = { dropMemory, history, testKey, record, toPoints, isYours, withLive, addSeen, mergeSeen, ownIsLong, atLocalPrices, hasKey: () => !!key(), OWN_DAYS }
