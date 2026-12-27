'use strict'
// KoZo on your phone (Settings > Phone). The phone app and KoZo's phone service
// live in cloud/ (Cloudflare Pages + D1); both PC and phone sign in through Steam.
//  - Up: the parts the phone shows (profile, library, list, deals, upcoming, now), built
//    from the database by the pure builders below, sent only when they changed. Covers
//    with no Steam picture go up once each, by hash.
//  - Down: the changes made on the phone, applied through the SAME IPC handlers the PC's
//    own buttons use (ipc.invoke), so every check and side effect is the same.
// Nothing runs until the user signs in. The phone never talks to this PC directly.

const crypto = require('crypto')
const http = require('http')
const os = require('os')
const logger = require('../logger')

const settings = () => require('../db/queries/settings')
const db = () => require('../db/database').getDb()

const UPLOAD_DELAY_MS = 3000          // a change on this PC reaches the phone in seconds
const POLL_MS = 45 * 1000             // no phone seen lately: every 45 s (one small request; it's also how the PC learns a phone is open)
const FAST_MS = 8000                  // a phone open (the service says so): every few seconds
const UPCOMING_EVERY_MS = 6 * 3600 * 1000
const LIST_STATUS = new Set(['want_to_play', 'playing', 'finished', 'on_hold', 'dropped', 'upcoming'])
const KEEP_APPLIED = 500

// ── Where, and who ────────────────────────────────────────────────────────────
function baseUrl() {
  let d = {}
  try { d = require('../defaults') } catch {}
  return String(process.env.KOZO_CLOUD_URL || settings().getSetting('cloud_url') || d.CLOUD_URL || 'https://kozo-7wc.pages.dev').replace(/\/+$/, '')
}

function saveToken(token) {
  const { safeStorage } = require('electron')
  const val = safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(token).toString('base64') : 'raw:' + Buffer.from(token).toString('base64')
  settings().setSetting('cloud_token', val)
}
function loadToken() {
  const v = settings().getSetting('cloud_token')
  if (!v) return null
  try {
    if (v.startsWith('enc:')) return require('electron').safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'))
    if (v.startsWith('raw:')) return Buffer.from(v.slice(4), 'base64').toString('utf8')
  } catch {}
  return null
}
function readJson(key, fallback) { try { return JSON.parse(settings().getSetting(key) || 'null') ?? fallback } catch { return fallback } }
function writeJson(key, value) { settings().setSetting(key, JSON.stringify(value)) }

function signedIn() { return !!settings().getSetting('cloud_token') }

function forgetHere() {
  clearTimeout(loopTimer); clearTimeout(dirtyTimer)
  for (const k of ['cloud_token', 'cloud_steam_id', 'cloud_device_id', 'cloud_hashes', 'cloud_synced_at', 'cloud_upcoming_at']) settings().setSetting(k, '')
  lastError = null
  changed()
}

let lastError = null
let applied24 = []      // when phone changes were applied (for "N changes today")
function changed() {
  try { require('../ipc').broadcast('cloud:changed', status()) } catch {}
}

function status() {
  const now = Date.now()
  applied24 = applied24.filter(t => now - t < 864e5)
  return {
    signedIn: signedIn(),
    steamId: settings().getSetting('cloud_steam_id') || null,
    url: baseUrl(),
    syncedAt: Number(settings().getSetting('cloud_synced_at')) || null,
    appliedToday: applied24.length,
    busy: !!busy,
    error: lastError,
  }
}

// ── Talking to the service ────────────────────────────────────────────────────
async function api(method, path, body, { raw, type } = {}) {
  const token = loadToken()
  if (!token) throw Object.assign(new Error('Not signed in'), { code: 'signed_out' })
  const headers = { authorization: `Bearer ${token}`, 'x-kozo': '1' }
  let payload
  if (raw) { payload = raw; headers['content-type'] = type }
  else if (body !== undefined) { payload = typeof body === 'string' ? body : JSON.stringify(body); headers['content-type'] = 'application/json' }
  const res = await fetch(baseUrl() + path, { method, headers, body: payload, signal: AbortSignal.timeout(30000) })
  if (res.status === 401) {
    // This PC was removed (from the phone, or the account was deleted): sign out here too.
    logger.info('cloudSync: the service no longer knows this PC, signing out here')
    forgetHere()
    throw Object.assign(new Error('Signed out'), { code: 'signed_out' })
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error || `KoZo's phone service answered ${res.status}`)
  return data
}

// ── Sign in through Steam (in the browser, back to a one-shot listener here) ──
let signing = null
function signIn() {
  if (signing) signing.finish({ error: 'superseded' })
  return new Promise((resolve) => {
    const state = crypto.randomBytes(18).toString('base64url')
    const attempt = {}
    let done = false
    const finish = (r) => {
      if (done) return
      done = true
      clearTimeout(attempt.timer)
      try { attempt.server?.close() } catch {}
      if (signing === attempt) signing = null
      resolve(r)
    }
    attempt.finish = finish
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== '/done') { res.writeHead(404); res.end(); return }
      let result = { error: 'cancelled' }
      const code = url.searchParams.get('code')
      if (code && url.searchParams.get('state') === state) {
        try {
          const r = await fetch(baseUrl() + '/auth/pc/token', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-kozo': '1' },
            body: JSON.stringify({ code, state, name: os.hostname() }),
            signal: AbortSignal.timeout(20000),
          })
          const data = await r.json().catch(() => null)
          if (!r.ok || !data?.token) throw new Error(data?.error || `answered ${r.status}`)
          saveToken(data.token)
          settings().setSetting('cloud_steam_id', String(data.steamId || ''))
          settings().setSetting('cloud_device_id', String(data.deviceId || ''))
          settings().setSetting('cloud_hashes', '')
          result = { steamId: data.steamId }
          logger.info('cloudSync: signed in')
        } catch (e) {
          logger.warn('cloudSync: sign-in failed', { message: e.message })
          result = { error: 'failed' }
        }
      }
      const okText = result.steamId
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;background:#0e0e1a;color:#ececf8;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center;padding:24px"><h2>${okText ? 'KoZo on your phone is ready' : 'KoZo could not sign in'}</h2><p style="color:#7878a0">${okText ? 'Open the link KoZo shows on your phone and sign in with the same Steam account. You can close this tab.' : 'Go back to KoZo and try again.'}</p></div></body></html>`)
      finish(result)
      if (result.steamId) { changed(); syncSoon(1000) }
    })
    attempt.server = server
    signing = attempt
    server.on('error', () => finish({ error: 'listener' }))
    server.listen(0, '127.0.0.1', () => {
      if (done) return
      const port = server.address().port
      require('electron').shell.openExternal(`${baseUrl()}/auth/steam?to=pc&port=${port}&state=${state}`)
    })
    attempt.timer = setTimeout(() => finish({ error: 'timeout' }), 5 * 60 * 1000)
    attempt.timer.unref?.()
  })
}

async function signOut() {
  try { if (signedIn()) await api('POST', '/v1/signout', {}) } catch {}
  forgetHere()
  return status()
}

async function deleteAll() {
  await api('DELETE', '/v1/account')
  forgetHere()
  return status()
}

async function devices() { return (await api('GET', '/v1/devices')).devices || [] }
async function removeDevice(id) { await api('DELETE', `/v1/devices/${encodeURIComponent(id)}`); return devices() }

// ── What the phone shows: pure builders (scripts/test-parsers.js) ─────────────
// Nothing about folders, files, saves or other Steam accounts ever goes up.
function cleanUrl(u) { return typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null }
function genresOf(v) {
  if (Array.isArray(v)) return v.slice(0, 8)
  try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.slice(0, 8) : [] } catch { return [] }
}

// games: listGamesWithStats rows; sessionsBy: Map(game id → count); coverOf(game) → 'img:<sha1>' | url | null.
function buildLibrary(games, { sessionsBy = new Map(), coverOf = () => null } = {}) {
  return {
    games: (games || [])
      .filter(g => !g.is_archived && !g.is_hidden)
      .map(g => ({
        id: g.id,
        name: g.name,
        steam_app_id: g.steam_app_id || null,
        cover: coverOf(g),
        status: g.completion_status || null,
        status_at: g.completion_status_at || null,
        seconds: g.total_playtime_seconds || 0,
        sessions: sessionsBy.get(g.id) || 0,
        last_played: g.last_played_at || null,
        first_played: g.first_played_at || null,
        ach: [g._unlocked || 0, g._total || 0],
        fav: !!g.is_favorite,
        genres: genresOf(g.genres),
        no_launcher: !!g.is_cracked,
        planned_month: g.planned_month || null,
      })),
  }
}

// rows: listGameListItems rows; coverOf(row) for a row tied to a Library game's own cover.
function buildList(rows, { coverOf = () => null } = {}) {
  return {
    rows: (rows || []).map(r => ({
      id: r.id,
      name: r.name,
      steam_app_id: r.steam_app_id || null,
      game_id: r.game_id || null,
      status: r.status || null,
      planned_month: r.planned_month || null,
      rating: r.rating ?? null,
      release_date: r.release_date || null,
      track: !!r.release_watch,
      fav: !!r.is_favorite,
      order: r.display_order ?? null,
      added_at: r.added_at || null,
      genres: genresOf(r.genres),
      art: cleanUrl(r.banner_url) || coverOf(r),
      alert: r.price_target_cents != null ? { cents: r.price_target_cents, cc: r.price_target_cc || null, hit: !!r.price_target_hit } : null,
    })),
  }
}

function buildProfile({ xp, badges, prof = {}, look = {}, totals = {}, avatar = null, recent = [] }) {
  return {
    name: prof.profile_name || 'Player',
    tagline: prof.profile_tagline || '',
    title: prof.profile_title || '',
    avatar,
    level: xp?.level ?? 1,
    tier: xp?.tier || '',
    nextTier: xp?.nextTier || null,
    totalXp: xp?.totalXp ?? 0,
    progress: xp?.progress ?? 0,
    toNextLevel: xp?.toNextLevel ?? 0,
    streak: xp?.currentStreak ?? 0,
    bestStreak: xp?.longestStreak ?? 0,
    freezes: xp?.streakFreezes ?? 0,
    playDays: xp?.playDays ?? 0,
    badges: (badges?.list || []).map(b => ({ key: b.key, group: b.group, name: b.name, desc: b.desc, have: b.have, need: b.need, earned: !!b.earned })),
    totals,
    recent,
    look: { accent: look.accent || null, theme: look.theme || 'dark' },
  }
}

// Discounts' stored answer (deals.stored()), with the date it was asked.
function buildDeals(stored) {
  if (!stored?.data) return { at: null, cc: null, deals: [], yours: [], alerts: [] }
  const d = stored.data
  return { at: stored.at, cc: stored.cc, taste: d.taste || [], deals: d.deals || [], yours: d.yours || [], alerts: d.alerts || [] }
}

// Tracked releases, and Steam's calendar as the PC last saw it (8 a day at most).
function buildUpcoming(tracked, calendar, { perDay = 8 } = {}) {
  const days = new Map()
  for (const it of calendar?.items || []) {
    const key = new Date(it.day).toISOString().slice(0, 10)
    const list = days.get(key) || []
    // steamCalendar keeps a game's pictures under `art` (the phone showed none: it read `capsule`).
    const art = it.art || {}
    if (list.length < perDay) list.push({ appid: it.appid, name: it.name, day: it.day, capsule: cleanUrl(art.capsule) || cleanUrl(art.header) || null, portrait: cleanUrl(art.portrait) || null, onWishlist: !!it.onWishlist, onList: !!it.onList, owned: !!it.owned, early: !!it.early, v1: !!it.v1 })
    days.set(key, list)
  }
  return {
    tracked: (tracked || []).map(r => ({ id: r.id, name: r.name, steam_app_id: r.steam_app_id || null, status: r.status, release_date: r.release_date || null, art: cleanUrl(r.banner_url), genres: genresOf(r.genres) })),
    calendar: calendar ? { from: calendar.from, to: calendar.to, items: [...days.values()].flat() } : null,
  }
}

// While something is playing its "last played" moves every 30 seconds and the phone doesn't show it,
// so it stays out: it made this part new each time, about 550 uploads a day on the maker's PC.
function buildNow(active, last) {
  return {
    playing: (active || []).map(s => ({ gameId: s.gameId, name: s.name, started_at: s.started_at || null })),
    last: last ? { gameId: last.id, name: last.name, at: active?.length ? null : last.last_played_at } : null,
  }
}

// ── Covers ────────────────────────────────────────────────────────────────────
// A card-size JPEG of a local cover, made once per file version.
const coverMemo = new Map()   // path|mtime → { hash, bytes } (bytes dropped once uploaded)
function localCover(filePath, width = 360, { madeOnly = false } = {}) {
  if (!filePath) return null
  try {
    const fs = require('fs')
    const st = fs.statSync(filePath)
    const key = `${filePath}|${st.mtimeMs}|${width}`
    if (coverMemo.has(key)) return coverMemo.get(key)
    if (madeOnly) return null
    const { nativeImage } = require('electron')
    let img = nativeImage.createFromPath(filePath)
    if (img.isEmpty()) return null
    if (img.getSize().width > width) img = img.resize({ width, quality: 'good' })
    const bytes = img.toJPEG(82)
    if (!bytes?.length || bytes.length > 200 * 1024) return null
    const hit = { hash: crypto.createHash('sha1').update(bytes).digest('hex'), bytes }
    coverMemo.set(key, hit)
    return hit
  } catch { return null }
}

// The covers turned into phone JPEGs ahead of a build, one at a time with the window given a
// turn between them (lib/yieldEvery.js), never during a game. Made inside the build, all at
// once, they held KoZo still for 2.1 s on the first sync of 500 games (scripts/perf-check.js
// PERF_IDLE=1); a player saw KoZo freeze for a second right after signing in on his phone.
async function prepareCovers() {
  const breathe = require('../lib/yieldEvery').yieldEvery()
  const paths = db().prepare("SELECT banner_local_path AS p FROM games WHERE banner_local_path IS NOT NULL AND banner_local_path != ''").all().map(r => r.p)
  const avatar = settings().getSetting('profile_avatar_path')
  if (avatar) paths.push(avatar)
  for (const p of paths) {
    if (sessionActive()) return
    localCover(p)
    await breathe()
  }
}

async function uploadCovers(covers) {
  const want = [...new Map(covers.filter(Boolean).map(c => [c.hash, c])).values()]
  if (!want.length) return
  const have = new Set()
  for (let i = 0; i < want.length; i += 400) {
    const r = await api('POST', '/v1/img/have', { hashes: want.slice(i, i + 400).map(c => c.hash) })
    for (const h of r.have || []) have.add(h)
  }
  for (const c of want) {
    if (have.has(c.hash) || !c.bytes) continue
    await api('PUT', `/v1/img/${c.hash}`, undefined, { raw: c.bytes, type: 'image/jpeg' })
  }
}

// ── Building and sending the parts ────────────────────────────────────────────
// What the phone shows, built from the database. `want`: the parts to build. During a game
// only the cheap ones are built (the Game List and what's playing).
function gather({ want = new Set(['profile', 'library', 'list', 'deals', 'now']), madeOnly = false } = {}) {
  const gamesQ = require('../db/queries/games')
  const gameListQ = require('../db/queries/gameList')
  const covers = []
  const coverFor = (p) => { const c = localCover(p, 360, { madeOnly }); if (c) { covers.push(c); return `img:${c.hash}` } return null }
  const out = {}
  const games = (want.has('library') || want.has('profile') || want.has('now')) ? gamesQ.listGamesWithStats() : []
  const hidden = new Set(games.filter(g => g.is_archived || g.is_hidden).map(g => g.id))

  let library = null
  if (want.has('library') || want.has('profile')) {
    const sessionsBy = new Map(db().prepare('SELECT game_id, COUNT(*) AS n FROM sessions GROUP BY game_id').all().map(r => [r.game_id, r.n]))
    library = buildLibrary(games, { sessionsBy, coverOf: g => coverFor(g.banner_local_path) || cleanUrl(g.banner_url) })
    if (want.has('library')) out.library = library
  }
  if (want.has('list')) out.list = buildList(gameListQ.listGameListItems({ limit: 100000 }).items, { coverOf: r => coverFor(r.game_banner_local_path) })

  if (want.has('profile')) {
    const xp = require('./xp').computeXp()
    const badges = require('./badges').computeBadges(xp)
    const s = settings()
    const prof = Object.fromEntries(['profile_name', 'profile_tagline', 'profile_title'].map(k => [k, s.getSetting(k) || '']))
    let look = {}
    try { const a = JSON.parse(s.getSetting('appearance') || '{}'); look = { theme: a.theme || 'dark', accent: s.getSetting('accent_color') || null } } catch { look = { accent: s.getSetting('accent_color') || null } }
    const shown = library.games
    const totals = {
      seconds: shown.reduce((a, g) => a + g.seconds, 0),
      games: shown.length,
      finished: xp.finishedCount || 0,
      achievements: xp.unlockCount || 0,
      sessions: shown.reduce((a, g) => a + g.sessions, 0),
    }
    const recent = db().prepare(`SELECT s.game_id AS gameId, g.name, s.started_at, s.duration_seconds AS seconds
      FROM sessions s JOIN games g ON g.id = s.game_id WHERE s.ended_at IS NOT NULL ORDER BY s.started_at DESC LIMIT 20`).all()
      .filter(r => !hidden.has(r.gameId)).slice(0, 8)
    const avatar = coverFor(s.getSetting('profile_avatar_path'))
    out.profile = buildProfile({ xp, badges, prof, look, totals, avatar, recent })
  }

  if (want.has('deals')) out.deals = buildDeals(require('./deals').stored())

  if (want.has('now')) {
    const watcher = require('./processWatcher')
    const active = [...(watcher.getActiveSessions?.() || new Map()).entries()].map(([gameId, sess]) => ({ gameId, name: sess.game_name || games.find(g => g.id === gameId)?.name || '', started_at: sess.started_at || sess.startedAt || null }))
    const last = games.filter(g => !hidden.has(g.id) && g.last_played_at).sort((a, b) => String(b.last_played_at).localeCompare(String(a.last_played_at)))[0] || null
    out.now = buildNow(active, last)
  }
  return { out, covers }
}

async function upcomingPart() {
  const tracked = db().prepare(`SELECT id, steam_app_id, name, banner_url, status, release_date, genres
    FROM game_list WHERE release_watch = 1 ORDER BY release_date IS NULL, id`).all()
  let calendar = null
  try { calendar = await require('./steamCalendar').get() } catch (e) { logger.info('cloudSync: no calendar this time', { message: e.message }) }
  return buildUpcoming(tracked, calendar)
}

function hashOf(text) { return crypto.createHash('sha1').update(text).digest('hex') }

let busy = null
// The parts are only built again after something changed here (markDirty), on Sync now or
// a window show, or every 10 minutes as a safety net. Building them every 8 s while a phone
// was open (the library, XP, badges, Discounts) was main-process work nobody needed.
let dataDirty = true
let lastFullAt = 0
const FULL_EVERY_MS = 10 * 60 * 1000
let dirtyTimer = null
let loopTimer = null
let phoneActive = false

function sessionActive() { try { return !!require('./processWatcher').isSessionActive() } catch { return false } }

// Send the parts that changed (by hash). `only` limits it; during a game only the Game List
// and what's playing are built, never the heavier ones (XP, Discounts, the calendar).
async function upload({ only = null, force = false } = {}) {
  if (!signedIn()) return
  if (!only && !force && !dataDirty && Date.now() - lastFullAt < FULL_EVERY_MS) return
  const playing = sessionActive()
  const want = new Set(only || (playing ? ['list', 'now'] : ['profile', 'library', 'list', 'deals', 'now']))
  const upcomingDue = !only && !playing && Date.now() - (Number(settings().getSetting('cloud_upcoming_at')) || 0) > UPCOMING_EVERY_MS
  if (!playing) await prepareCovers()
  const { out, covers } = require('../lib/slowJob').time(`phone sync: build ${[...want].join(', ')}`, () => gather({ want, madeOnly: playing }))
  if (upcomingDue) out.upcoming = await upcomingPart()
  const hashes = readJson('cloud_hashes', {})
  const parts = Object.keys(out)
  if (covers.length) await uploadCovers(covers)
  let sent = 0
  for (const part of parts) {
    const text = JSON.stringify(out[part])
    const h = hashOf(text)
    if (hashes[part] === h) continue
    await api('PUT', `/v1/parts/${part}`, text)
    hashes[part] = h
    sent++
  }
  writeJson('cloud_hashes', hashes)
  if (!only && !playing) { dataDirty = false; lastFullAt = Date.now() }
  if (upcomingDue) settings().setSetting('cloud_upcoming_at', String(Date.now()))
  settings().setSetting('cloud_synced_at', String(Date.now()))
  if (sent) logger.info(`cloudSync: sent ${sent} part(s)`)
}

// ── Changes from the phone ────────────────────────────────────────────────────
function validMonth(m) { return m == null || m === '' ? null : (/^\d{4}-\d{2}$/.test(String(m)) ? String(m) : undefined) }

// The IPC call (channel and arguments) a phone change becomes; null = nothing to do.
// Pure, so the mapping is checked by scripts/test-parsers.js.
function opToCall(op, rowId) {
  const p = op?.payload || {}
  switch (op?.type) {
    case 'list.update': {
      const f = {}
      if (p.fields?.status !== undefined) { if (!LIST_STATUS.has(p.fields.status)) return { invalid: true }; f.status = p.fields.status }
      if (p.fields?.rating !== undefined) {
        const r = p.fields.rating == null ? null : Math.round(Number(p.fields.rating))
        if (r != null && !(r >= 1 && r <= 10)) return { invalid: true }
        f.rating = r
      }
      if (p.fields?.track !== undefined) f.release_watch = p.fields.track ? 1 : 0
      if (p.fields?.fav !== undefined) f.is_favorite = p.fields.fav ? 1 : 0
      if (!Object.keys(f).length) return { invalid: true }
      return { needsRow: true, channel: 'gameList:update', args: [rowId, f, { quiet: true }] }
    }
    case 'list.plan': {
      const m = validMonth(p.month)
      if (m === undefined) return { invalid: true }
      return { needsRow: true, channel: 'gameList:planMonth', args: [[rowId], m] }
    }
    case 'list.untrack': return { needsRow: true, channel: 'gameList:untrack', args: [rowId] }
    case 'list.remove': return { needsRow: true, channel: 'gameList:delete', args: [rowId] }
    case 'alert.set': {
      const cents = Math.round(Number(p.cents))
      if (!(Number(p.appid) > 0) || !(cents >= 0)) return { invalid: true }
      return { channel: 'deals:setTarget', args: [Number(p.appid), cents, { name: String(p.name || '').slice(0, 200), banner_url: cleanUrl(p.banner_url) }] }
    }
    case 'alert.remove':
      if (!(Number(p.appid) > 0)) return { invalid: true }
      return { channel: 'deals:setTarget', args: [Number(p.appid), null] }
    default: return { invalid: true }
  }
}

async function applyOp(op, idmap) {
  const ipc = require('../ipc')
  const gameListQ = require('../db/queries/gameList')
  const call = async (channel, ...args) => {
    const r = await ipc.invoke(channel, ...args)
    if (!r.ok) throw new Error(r.error)
    return r.data
  }
  const p = op.payload || {}
  if (op.type === 'list.add') {
    const name = String(p.name || '').trim().slice(0, 200)
    if (!name) return { status: 'invalid' }
    const appid = Number(p.steam_app_id) > 0 ? Number(p.steam_app_id) : null
    const status = LIST_STATUS.has(p.status) ? p.status : 'want_to_play'
    const have = appid ? db().prepare('SELECT id FROM game_list WHERE steam_app_id = ?').get(appid) : null
    if (have) { idmap[op.id] = have.id; return { status: 'exists', rowId: have.id } }
    const row = await call('gameList:add', {
      name, steam_app_id: appid, status,
      banner_url: cleanUrl(p.banner_url), release_date: p.release_date ? String(p.release_date).slice(0, 40) : null,
      genres: Array.isArray(p.genres) ? JSON.stringify(p.genres.slice(0, 8).map(String)) : null,
    })
    idmap[op.id] = row.id
    const month = validMonth(p.planned_month)
    if (month) await call('gameList:planMonth', [row.id], month)
    return { status: 'done', rowId: row.id }
  }
  const ref = p.id
  const rowId = typeof ref === 'string' && ref.startsWith('op:') ? idmap[ref.slice(3)] || null : (Number(ref) > 0 ? Number(ref) : null)
  const c = opToCall(op, rowId)
  if (c.invalid) return { status: 'invalid' }
  if (c.needsRow && (!rowId || !gameListQ.getGameListItem(rowId))) return { status: 'gone' }
  await call(c.channel, ...c.args)
  return { status: 'done' }
}

async function pullChanges() {
  if (!signedIn()) return 0
  const { ops = [], phoneActive: phone = false } = await api('GET', '/v1/ops')
  phoneActive = !!phone
  if (!ops.length) return 0
  const appliedIds = new Set(readJson('cloud_applied', []))
  const idmap = readJson('cloud_idmap', {})
  const results = []
  for (const op of ops) {
    let result
    if (appliedIds.has(op.id)) result = { status: 'done', again: true }
    else {
      try { result = await applyOp(op, idmap) } catch (e) { result = { status: 'failed', message: String(e.message).slice(0, 200) } }
      appliedIds.add(op.id)
      applied24.push(Date.now())
    }
    results.push({ id: op.id, result })
  }
  writeJson('cloud_applied', [...appliedIds].slice(-KEEP_APPLIED))
  const mapKeys = Object.keys(idmap)
  if (mapKeys.length > 300) for (const k of mapKeys.slice(0, mapKeys.length - 300)) delete idmap[k]
  writeJson('cloud_idmap', idmap)
  await api('POST', '/v1/ops/ack', { results })
  logger.info(`cloudSync: applied ${results.length} change(s) from the phone`)
  try { require('../ipc').broadcast('game:updated', null) } catch {}
  return results.length
}

// ── When ──────────────────────────────────────────────────────────────────────
// One loop: take the phone's changes, send what changed here, then wait. Every few seconds
// while a phone has KoZo open (the service says so), every 45 seconds otherwise. Taking
// changes is a few small database writes, so it also runs during a game (upload() keeps to
// the cheap parts then).
function scheduleNext(ms) {
  clearTimeout(loopTimer)
  if (!signedIn()) return
  loopTimer = setTimeout(() => sync({ reason: 'timer' }), ms)
  loopTimer.unref?.()
}

async function sync({ reason = 'timer' } = {}) {
  if (!signedIn()) return
  if (busy) return busy
  busy = require('../lib/slowJob').track('phone sync', (async () => {
    try {
      const n = await pullChanges()
      await upload({ force: reason !== 'timer' })
      lastError = null
      if (n || reason !== 'timer') changed()
    } catch (e) {
      if (e.code !== 'signed_out') {
        lastError = e.message
        logger.info('cloudSync: sync failed', { reason, message: e.message })
      }
      changed()
    } finally {
      busy = null
      scheduleNext(phoneActive ? FAST_MS : POLL_MS)
    }
  })())
  return busy
}

function syncSoon(ms = UPLOAD_DELAY_MS) {
  if (!signedIn()) return
  clearTimeout(dirtyTimer)
  dirtyTimer = setTimeout(() => sync({ reason: 'changed' }), ms)
  dirtyTimer.unref?.()
}

// Something in the database changed (ipc.js bk(), a Discounts refresh).
function markDirty() { dataDirty = true; if (signedIn()) syncSoon() }

// A game started or ended: only the small "now" part, at once.
function nowChanged() {
  dataDirty = true   // a session started or ended: hours and XP change too
  if (!signedIn()) return
  setTimeout(() => upload({ only: ['now'] }).catch(() => {}), 3000).unref?.()
}

let started = false
function start() {
  if (started) return
  started = true
  try {
    const watcher = require('./processWatcher')
    let wasPlaying = false
    watcher.onChange?.(() => {
      const playing = watcher.isSessionActive?.() || false
      if (playing !== wasPlaying) { wasPlaying = playing; nowChanged() }
    })
  } catch {}
  if (signedIn()) scheduleNext(15000)
}

// The main window was shown: changes made on the phone show up now.
function onShow() { if (signedIn()) sync({ reason: 'show' }) }

async function syncNow() { await sync({ reason: 'button' }); return status() }

module.exports = {
  start, onShow, markDirty, nowChanged, syncNow, signIn, signOut, deleteAll, devices, removeDevice, status, baseUrl,
  // Pure, for scripts/test-parsers.js.
  buildLibrary, buildList, buildProfile, buildDeals, buildUpcoming, buildNow, opToCall,
  // For the smoke test.
  _sync: sync, _upload: upload, _pull: pullChanges,
}
