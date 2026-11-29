// KoZo's phone service: Steam sign-in, the parts KoZo on the PC uploads for the phone,
// the queue of changes made on the phone, covers, and a Steam relay. Runs as Cloudflare
// Pages Functions (functions/auth, functions/v1) over a D1 database (schema.sql).
// Same origin as the phone app, so no CORS. Tested in node by cloud/test/api.test.mjs.

import openid from '../../electron/lib/openidCheck.js'
import * as steam from './steam.js'

export const PARTS = new Set(['profile', 'library', 'list', 'deals', 'upcoming', 'now'])
export const OP_TYPES = new Set(['list.add', 'list.update', 'list.plan', 'list.untrack', 'list.remove', 'alert.set', 'alert.remove'])
export const LIMITS = { part: 2 * 1024 * 1024, image: 200 * 1024, pending: 500, images: 2000, op: 16 * 1024, opsPerCall: 50 }
const COOKIE = 'kozo_s'
const MIN = 60e3
const DAY = 864e5

// ── Small helpers ─────────────────────────────────────────────────────────────
function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } })
}
const fail = (status, message) => json({ error: message }, status)

function randomToken(bytes = 32) {
  const a = new Uint8Array(bytes)
  crypto.getRandomValues(a)
  let s = ''
  for (const b of a) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('')
}

function readCookie(req, name) {
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim()
  }
  return null
}

function sessionCookie(token, origin, maxAge = 365 * 24 * 3600) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${origin.startsWith('https:') ? '; Secure' : ''}`
}

export function phoneName(ua) {
  const s = String(ua || '')
  if (/iPhone/i.test(s)) return 'iPhone'
  if (/iPad/i.test(s)) return 'iPad'
  if (/Android/i.test(s)) return 'Android phone'
  return 'Browser'
}

// A plain page for the sign-in steps (shown in the browser, not the app).
function page(status, title, text) {
  const esc = (v) => String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>KoZo</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#10101a;color:#e8e8f0;font:16px/1.5 system-ui,sans-serif}
main{max-width:420px;padding:32px 24px;text-align:center}h1{font-size:22px;margin:0 0 8px}p{color:#a4a4b8;margin:0}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p></main></body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

async function readJson(req, max) {
  const text = await req.text()
  if (text.length > max) throw Object.assign(new Error('Too big'), { status: 413 })
  try { return JSON.parse(text) } catch { throw Object.assign(new Error('Not JSON'), { status: 400 }) }
}

// The device a request comes from: a PC sends its token as a bearer, a phone as its cookie.
async function who(req, env) {
  const auth = req.headers.get('authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : readCookie(req, COOKIE)
  if (!token) return null
  const dev = await env.DB.prepare('SELECT id, steam_id, kind, name, last_seen FROM devices WHERE token_hash = ?').bind(await sha256(token)).first()
  if (!dev) return null
  // Kept fresh to the half minute: a PC checks often while a phone is open (phoneActive).
  if (Date.now() - dev.last_seen > 30e3) await env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').bind(Date.now(), dev.id).run()
  return dev
}

async function newDevice(env, steamId, kind, name) {
  const token = randomToken()
  const id = randomToken(9)
  const now = Date.now()
  await env.DB.prepare('INSERT INTO devices (id, steam_id, kind, name, token_hash, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, steamId, kind, String(name || '').slice(0, 60) || (kind === 'pc' ? 'PC' : 'Phone'), await sha256(token), now, now).run()
  return { id, token }
}

// ── Entry ─────────────────────────────────────────────────────────────────────
export async function handle(req, env) {
  const url = new URL(req.url)
  try {
    if (url.pathname.startsWith('/auth/')) return await auth(req, env, url)
    if (!url.pathname.startsWith('/v1/')) return fail(404, 'Not found')
    // A change must carry X-KoZo: a cross-site form can't set it (and SameSite=Lax keeps
    // the phone's cookie off cross-site posts anyway).
    if (!['GET', 'HEAD'].includes(req.method) && req.headers.get('x-kozo') !== '1') return fail(403, 'Missing X-KoZo header')
    const dev = await who(req, env)
    if (!dev) return fail(401, 'Sign in first')
    return await v1(req, env, url, dev)
  } catch (e) {
    if (e?.status) return fail(e.status, e.message)
    console.error('kozo api', e?.stack || e)
    return fail(500, 'Something went wrong')
  }
}

// ── Sign-in through Steam ─────────────────────────────────────────────────────
async function auth(req, env, url) {
  const p = url.pathname
  const now = Date.now()

  // Start: /auth/steam?to=phone, or ?to=pc&port=<loopback port>&state=<PC's state>.
  if (p === '/auth/steam' && req.method === 'GET') {
    const to = url.searchParams.get('to') === 'pc' ? 'pc' : 'phone'
    let port = null, pcState = null
    if (to === 'pc') {
      port = Number(url.searchParams.get('port'))
      pcState = url.searchParams.get('state') || ''
      if (!(Number.isInteger(port) && port >= 1024 && port <= 65535) || !/^[A-Za-z0-9_-]{16,64}$/.test(pcState)) return page(400, 'Sign-in link not valid', 'Start again from KoZo on your PC.')
    }
    const l = randomToken(18)
    await env.DB.prepare('DELETE FROM logins WHERE expires < ?').bind(now).run()
    await env.DB.prepare('INSERT INTO logins (state, kind, port, pc_state, expires) VALUES (?, ?, ?, ?, ?)').bind(l, to, port, pcState, now + 10 * MIN).run()
    return Response.redirect(openid.loginUrl(`${url.origin}/auth/steam/callback?l=${l}`, url.origin), 302)
  }

  // Back from Steam: ask Steam whether it really signed this, then sign the device in.
  if (p === '/auth/steam/callback' && req.method === 'GET') {
    const l = url.searchParams.get('l') || ''
    const login = l ? await env.DB.prepare('SELECT * FROM logins WHERE state = ?').bind(l).first() : null
    if (!login || login.expires < now) return page(400, 'This sign-in expired', 'Start again from KoZo.')
    await env.DB.prepare('DELETE FROM logins WHERE state = ?').bind(l).run()
    const oid = new URLSearchParams([...url.searchParams].filter(([k]) => k.startsWith('openid.')))
    const r = await fetch(openid.STEAM_OP, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: openid.checkAuthBody(oid) })
    const v = openid.verifyAssertion(oid, {
      signatureOk: openid.signatureValid(await r.text()),
      returnTo: `${url.origin}/auth/steam/callback?l=${l}`,
      steamDate: r.headers.get('date'),
    })
    if (!v.ok) return page(403, 'Steam could not confirm this sign-in', 'Try again.')
    return signedIn(req, env, url, login, v.steamId)
  }

  // Test-only sign-in, for `wrangler pages dev` and the tests (env.DEV = '1' only).
  if (p === '/auth/dev' && req.method === 'GET') {
    if (env.DEV !== '1') return fail(404, 'Not found')
    const steamId = url.searchParams.get('steam') || ''
    if (!/^7656\d{13}$/.test(steamId)) return fail(400, 'steam must be a SteamID64')
    const to = url.searchParams.get('to') === 'pc' ? 'pc' : 'phone'
    const login = { kind: to, port: Number(url.searchParams.get('port')) || null, pc_state: url.searchParams.get('state') || '' }
    return signedIn(req, env, url, login, steamId)
  }

  // A PC trades its one-use code for its token.
  if (p === '/auth/pc/token' && req.method === 'POST') {
    if (req.headers.get('x-kozo') !== '1') return fail(403, 'Missing X-KoZo header')
    const body = await readJson(req, 4096)
    const row = await env.DB.prepare('SELECT * FROM codes WHERE code_hash = ?').bind(await sha256(String(body.code || ''))).first()
    if (!row || row.expires < now || row.pc_state !== String(body.state || '')) return fail(400, 'This sign-in expired. Start again.')
    await env.DB.prepare('DELETE FROM codes WHERE code_hash = ?').bind(row.code_hash).run()
    const d = await newDevice(env, row.steam_id, 'pc', body.name)
    return json({ token: d.token, deviceId: d.id, steamId: row.steam_id })
  }

  return fail(404, 'Not found')
}

async function signedIn(req, env, url, login, steamId) {
  const now = Date.now()
  await env.DB.prepare('INSERT OR IGNORE INTO accounts (steam_id, created_at) VALUES (?, ?)').bind(steamId, now).run()
  if (login.kind === 'pc') {
    const code = randomToken(24)
    await env.DB.prepare('DELETE FROM codes WHERE expires < ?').bind(now).run()
    await env.DB.prepare('INSERT INTO codes (code_hash, steam_id, pc_state, expires) VALUES (?, ?, ?, ?)').bind(await sha256(code), steamId, login.pc_state, now + 2 * MIN).run()
    return Response.redirect(`http://127.0.0.1:${login.port}/done?state=${encodeURIComponent(login.pc_state)}&code=${encodeURIComponent(code)}`, 302)
  }
  const d = await newDevice(env, steamId, 'phone', phoneName(req.headers.get('user-agent')))
  return new Response(null, { status: 302, headers: { location: `${url.origin}/`, 'set-cookie': sessionCookie(d.token, url.origin), 'cache-control': 'no-store' } })
}

// ── API ───────────────────────────────────────────────────────────────────────
async function v1(req, env, url, dev) {
  const p = url.pathname
  const m = req.method
  const sid = dev.steam_id
  const pcOnly = () => { if (dev.kind !== 'pc') throw Object.assign(new Error('Only KoZo on the PC can do that'), { status: 403 }) }

  if (p === '/v1/me' && m === 'GET') {
    const pc = await env.DB.prepare("SELECT MAX(last_seen) AS seen FROM devices WHERE steam_id = ? AND kind = 'pc'").bind(sid).first()
    return json({ steamId: sid, device: { id: dev.id, kind: dev.kind, name: dev.name }, pcSeen: pc?.seen || null })
  }

  // Parts. The phone sends the revs it has (?have=list:4,deals:2) and gets only newer ones.
  if (p === '/v1/parts' && m === 'GET') {
    const have = new Map()
    for (const pair of (url.searchParams.get('have') || '').split(',')) {
      const [k, v] = pair.split(':')
      if (PARTS.has(k)) have.set(k, Number(v) || 0)
    }
    // The revs first; the (big) JSON only for parts the phone doesn't have yet. The phone asks
    // every few seconds while open, and nearly always has them all.
    const rows = (await env.DB.prepare('SELECT part, rev, updated_at FROM parts WHERE steam_id = ?').bind(sid).all()).results || []
    const want = rows.filter(r => !(have.has(r.part) && have.get(r.part) >= r.rev))
    const bodies = want.length
      ? Object.fromEntries(((await env.DB.prepare(`SELECT part, json FROM parts WHERE steam_id = ? AND part IN (${want.map(() => '?').join(',')})`).bind(sid, ...want.map(r => r.part)).all()).results || []).map(r => [r.part, r.json]))
      : {}
    const chunks = want.filter(r => bodies[r.part] != null).map(r => `${JSON.stringify(r.part)}:{"rev":${r.rev},"updated_at":${r.updated_at},"data":${bodies[r.part]}}`)
    const revs = Object.fromEntries(rows.map(r => [r.part, r.rev]))
    return new Response(`{"revs":${JSON.stringify(revs)},"parts":{${chunks.join(',')}}}`, { headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } })
  }
  const partMatch = p.match(/^\/v1\/parts\/([a-z]+)$/)
  if (partMatch && m === 'PUT') {
    pcOnly()
    const part = partMatch[1]
    if (!PARTS.has(part)) return fail(404, 'Unknown part')
    const text = await req.text()
    if (text.length > LIMITS.part) return fail(413, 'Too big')
    try { JSON.parse(text) } catch { return fail(400, 'Not JSON') }
    const hash = await sha256(text)
    const old = await env.DB.prepare('SELECT hash, rev FROM parts WHERE steam_id = ? AND part = ?').bind(sid, part).first()
    if (old && old.hash === hash) return json({ rev: old.rev, same: true })
    const rev = (old?.rev || 0) + 1
    await env.DB.prepare('INSERT OR REPLACE INTO parts (steam_id, part, json, hash, rev, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(sid, part, text, hash, rev, Date.now()).run()
    return json({ rev })
  }

  // Changes from the phone.
  if (p === '/v1/ops' && m === 'POST') {
    const body = await readJson(req, LIMITS.op * LIMITS.opsPerCall)
    const ops = Array.isArray(body?.ops) ? body.ops : []
    if (!ops.length || ops.length > LIMITS.opsPerCall) return fail(400, 'Send 1 to 50 changes')
    const waiting = await env.DB.prepare('SELECT COUNT(*) AS n FROM ops WHERE steam_id = ? AND applied_at IS NULL').bind(sid).first()
    if ((waiting?.n || 0) + ops.length > LIMITS.pending) return fail(429, 'Too many changes are waiting for your PC')
    const now = Date.now()
    const stmts = []
    for (const op of ops) {
      const payload = JSON.stringify(op?.payload ?? {})
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(op?.id || '')) || !OP_TYPES.has(op?.type) || payload.length > LIMITS.op) return fail(400, 'A change is not valid')
      stmts.push(env.DB.prepare('INSERT OR IGNORE INTO ops (id, steam_id, type, payload, created_at) VALUES (?, ?, ?, ?, ?)').bind(op.id, sid, op.type, payload, now))
    }
    await env.DB.batch(stmts)
    return json({ accepted: ops.length })
  }
  if (p === '/v1/ops' && m === 'GET') {
    pcOnly()
    const rows = (await env.DB.prepare('SELECT seq, id, type, payload, created_at FROM ops WHERE steam_id = ? AND applied_at IS NULL ORDER BY seq LIMIT 100').bind(sid).all()).results || []
    // A phone open in the last 90 s: the PC checks every few seconds instead of every two minutes.
    const phone = await env.DB.prepare("SELECT MAX(last_seen) AS seen FROM devices WHERE steam_id = ? AND kind = 'phone'").bind(sid).first()
    return json({ ops: rows.map(r => ({ seq: r.seq, id: r.id, type: r.type, payload: JSON.parse(r.payload), created_at: r.created_at })), phoneActive: !!phone?.seen && Date.now() - phone.seen < 90e3 })
  }
  if (p === '/v1/ops/ack' && m === 'POST') {
    pcOnly()
    const body = await readJson(req, 256 * 1024)
    const results = Array.isArray(body?.results) ? body.results.slice(0, 200) : []
    const now = Date.now()
    const stmts = results.map(r => env.DB.prepare('UPDATE ops SET applied_at = ?, result = ? WHERE steam_id = ? AND id = ?').bind(now, JSON.stringify(r.result ?? null).slice(0, 4096), sid, String(r.id)))
    stmts.push(env.DB.prepare('DELETE FROM ops WHERE steam_id = ? AND applied_at IS NOT NULL AND applied_at < ?').bind(sid, now - 30 * DAY))
    await env.DB.batch(stmts)
    return json({ acked: results.length })
  }
  if (p === '/v1/ops/status' && m === 'GET') {
    const ids = (url.searchParams.get('ids') || '').split(',').filter(id => /^[A-Za-z0-9_-]{8,64}$/.test(id)).slice(0, 100)
    if (!ids.length) return json({ ops: {} })
    const rows = (await env.DB.prepare(`SELECT id, applied_at, result FROM ops WHERE steam_id = ? AND id IN (${ids.map(() => '?').join(',')})`).bind(sid, ...ids).all()).results || []
    return json({ ops: Object.fromEntries(rows.map(r => [r.id, { applied_at: r.applied_at, result: r.result ? JSON.parse(r.result) : null }])) })
  }

  // Covers by SHA-1 of their bytes.
  if (p === '/v1/img/have' && m === 'POST') {
    pcOnly()
    const body = await readJson(req, 64 * 1024)
    const hashes = (Array.isArray(body?.hashes) ? body.hashes : []).filter(h => /^[0-9a-f]{40}$/.test(h)).slice(0, 500)
    if (!hashes.length) return json({ have: [] })
    const rows = (await env.DB.prepare(`SELECT hash FROM images WHERE steam_id = ? AND hash IN (${hashes.map(() => '?').join(',')})`).bind(sid, ...hashes).all()).results || []
    return json({ have: rows.map(r => r.hash) })
  }
  const imgMatch = p.match(/^\/v1\/img\/([0-9a-f]{40})$/)
  if (imgMatch && m === 'PUT') {
    pcOnly()
    const type = (req.headers.get('content-type') || '').split(';')[0].trim()
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(415, 'JPEG, PNG or WebP only')
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (!bytes.length || bytes.length > LIMITS.image) return fail(413, 'Too big')
    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM images WHERE steam_id = ?').bind(sid).first()
    if ((count?.n || 0) >= LIMITS.images) return fail(429, 'Too many pictures')
    await env.DB.prepare('INSERT OR IGNORE INTO images (steam_id, hash, type, bytes, created_at) VALUES (?, ?, ?, ?, ?)').bind(sid, imgMatch[1], type, bytes, Date.now()).run()
    return json({ ok: true })
  }
  if (imgMatch && m === 'GET') {
    const row = await env.DB.prepare('SELECT type, bytes FROM images WHERE steam_id = ? AND hash = ?').bind(sid, imgMatch[1]).first()
    if (!row) return fail(404, 'Not found')
    const bytes = row.bytes instanceof ArrayBuffer ? new Uint8Array(row.bytes) : Uint8Array.from(row.bytes)
    return new Response(bytes, { headers: { 'content-type': row.type, 'cache-control': 'private, max-age=31536000, immutable' } })
  }

  // Devices and the account.
  if (p === '/v1/devices' && m === 'GET') {
    const rows = (await env.DB.prepare('SELECT id, kind, name, created_at, last_seen FROM devices WHERE steam_id = ? ORDER BY created_at').bind(sid).all()).results || []
    return json({ devices: rows.map(r => ({ ...r, current: r.id === dev.id })) })
  }
  const devMatch = p.match(/^\/v1\/devices\/([A-Za-z0-9_-]+)$/)
  if (devMatch && m === 'DELETE') {
    await env.DB.prepare('DELETE FROM devices WHERE steam_id = ? AND id = ?').bind(sid, devMatch[1]).run()
    return json({ ok: true })
  }
  if (p === '/v1/signout' && m === 'POST') {
    await env.DB.prepare('DELETE FROM devices WHERE id = ?').bind(dev.id).run()
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', url.origin, 0) })
  }
  if (p === '/v1/account' && m === 'DELETE') {
    await env.DB.batch(['devices', 'parts', 'ops', 'images', 'codes', 'accounts'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE steam_id = ?`).bind(sid)))
    return json({ ok: true }, 200, { 'set-cookie': sessionCookie('', url.origin, 0) })
  }

  // Steam, for the phone.
  if (p === '/v1/steam/search' && m === 'GET') return json({ items: await steam.search(url.searchParams.get('q')) })
  const appMatch = p.match(/^\/v1\/steam\/app\/(\d+)$/)
  if (appMatch && m === 'GET') return json({ app: await steam.details(appMatch[1], url.searchParams.get('cc')) })
  if (p === '/v1/steam/assets' && m === 'GET') return json({ assets: await steam.assets((url.searchParams.get('ids') || '').split(',')) })

  return fail(404, 'Not found')
}
