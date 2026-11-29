// Tests for KoZo's phone service (src/api.js) in node, against a D1 stand-in built on
// better-sqlite3 and a fake Steam. better-sqlite3 here is built for Electron, so run it
// through Electron's node, from the repo root:
//   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron cloud/test/api.test.mjs
import { createRequire } from 'module'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import path from 'path'
import { handle, sha256, LIMITS } from '../src/api.js'

const require = createRequire(import.meta.url)
const here = path.dirname(fileURLToPath(import.meta.url))
const Database = require(path.join(here, '..', '..', 'node_modules', 'better-sqlite3'))

// ── D1 stand-in ─────────────────────────────────────────────────────────────
const sqlite = new Database(':memory:')
sqlite.exec(readFileSync(path.join(here, '..', 'schema.sql'), 'utf8'))
class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args }
  bind(...a) { return new Stmt(this.sql, a.map(v => v instanceof Uint8Array ? Buffer.from(v) : v)) }
  async first() { return sqlite.prepare(this.sql).get(...this.args) ?? null }
  async all() { return { results: sqlite.prepare(this.sql).all(...this.args) } }
  async run() { const r = sqlite.prepare(this.sql).run(...this.args); return { meta: { changes: r.changes } } }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  batch: async (stmts) => sqlite.transaction(() => stmts.map(s => sqlite.prepare(s.sql).run(...s.args)))(),
}
const env = { DB, DEV: '1' }

// ── Fake Steam ──────────────────────────────────────────────────────────────
let steamSays = 'ns:http://specs.openid.net/auth/2.0\nis_valid:true\n'
globalThis.fetch = async (url, init = {}) => {
  const u = String(url)
  if (u === 'https://steamcommunity.com/openid/login' && init.method === 'POST') {
    return new Response(steamSays, { headers: { date: new Date().toUTCString() } })
  }
  if (u.startsWith('https://store.steampowered.com/search/results/')) {
    return Response.json({ items: [{ name: 'Hades II', logo: 'https://cdn.akamai.steamstatic.com/steam/apps/1145350/capsule_sm_120.jpg?t=1' }, { name: 'No id', logo: 'x' }] })
  }
  if (u.startsWith('https://store.steampowered.com/api/appdetails')) {
    return Response.json({ 1145350: { success: true, data: { name: 'Hades II', type: 'game', short_description: 'Battle beyond the Underworld.', genres: [{ description: 'Action' }], is_free: false, price_overview: { final: 2249, initial: 2999, discount_percent: 25, final_formatted: '$22.49', initial_formatted: '$29.99', currency: 'USD' }, release_date: { coming_soon: false, date: 'Sep 25, 2025' } } } })
  }
  if (u.startsWith('https://api.steampowered.com/IStoreBrowseService/GetItems/')) {
    return Response.json({ response: { store_items: [{ appid: 1145350, name: 'Hades II', assets: { asset_url_format: 'steam/apps/1145350/${FILENAME}', library_capsule: 'portrait.jpg', header: 'header.jpg' } }] } })
  }
  throw new Error('test: unexpected fetch ' + u)
}

// ── Helpers ─────────────────────────────────────────────────────────────────
const BASE = 'https://kozo.test'
let failures = 0, passes = 0
function check(name, ok, detail = '') {
  if (ok) passes++; else failures++
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${!ok && detail ? '  ' + detail : ''}`)
}
async function call(method, p, { cookie, token, body, kozo = true, headers = {} } = {}) {
  const h = { ...headers }
  if (cookie) h.cookie = cookie
  if (token) h.authorization = `Bearer ${token}`
  if (kozo && !['GET', 'HEAD'].includes(method)) h['x-kozo'] = '1'
  let b = body
  if (body !== undefined && !(body instanceof Uint8Array) && typeof body !== 'string') { b = JSON.stringify(body); h['content-type'] ||= 'application/json' }
  const res = await handle(new Request(BASE + p, { method, headers: h, body: b, redirect: 'manual' }), env)
  const ct = res.headers.get('content-type') || ''
  const data = ct.includes('json') ? await res.json() : null
  return { res, status: res.status, data }
}
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0]
const ME = '76561198000000001'
const OTHER = '76561198000000002'

// ── Sign-in ─────────────────────────────────────────────────────────────────
{
  const r = await call('GET', '/v1/me')
  check('not signed in: 401', r.status === 401)
}
const phone = await call('GET', `/auth/dev?to=phone&steam=${ME}`)
const phoneCookie = cookieOf(phone.res)
check('phone sign-in sets an HttpOnly cookie and goes to the app', phone.status === 302 && /^kozo_s=.{20,}/.test(phoneCookie) && /HttpOnly/.test(phone.res.headers.get('set-cookie')) && /Secure/.test(phone.res.headers.get('set-cookie')) && phone.res.headers.get('location') === `${BASE}/`)
{
  const r = await call('GET', '/v1/me', { cookie: phoneCookie })
  check('phone is signed in as its Steam account', r.status === 200 && r.data.steamId === ME && r.data.device.kind === 'phone')
}
{
  const r = await call('GET', `/auth/dev?to=phone&steam=123`)
  check('a bad SteamID is refused', r.status === 400)
  const prod = await handle(new Request(`${BASE}/auth/dev?to=phone&steam=${ME}`), { DB })
  check('test sign-in does not exist outside DEV', prod.status === 404)
}
const pcState = 'abcdefghijklmnop1234'
const pc = await call('GET', `/auth/dev?to=pc&steam=${ME}&port=50123&state=${pcState}`)
const loc = new URL(pc.res.headers.get('location'))
check('PC sign-in returns to the PC with a code', pc.status === 302 && loc.origin === 'http://127.0.0.1:50123' && loc.pathname === '/done' && loc.searchParams.get('state') === pcState && loc.searchParams.get('code').length > 20)
const code = loc.searchParams.get('code')
{
  const noHeader = await call('POST', '/auth/pc/token', { body: { code, state: pcState }, kozo: false })
  const wrongState = await call('POST', '/auth/pc/token', { body: { code, state: 'nope-nope-nope-nope' } })
  check('token needs X-KoZo and the same state', noHeader.status === 403 && wrongState.status === 400)
}
const tok = await call('POST', '/auth/pc/token', { body: { code, state: pcState, name: 'Desk PC' } })
const pcToken = tok.data?.token
check('PC trades the code for a token', tok.status === 200 && pcToken?.length > 20 && tok.data.steamId === ME)
{
  const again = await call('POST', '/auth/pc/token', { body: { code, state: pcState } })
  check('a code works once', again.status === 400)
  const row = sqlite.prepare('SELECT token_hash FROM devices WHERE id = ?').get(tok.data.deviceId)
  check('only a hash of the token is stored', row.token_hash === await sha256(pcToken) && row.token_hash !== pcToken)
}

// ── Real Steam callback ─────────────────────────────────────────────────────
{
  const start = await call('GET', '/auth/steam?to=phone')
  const steamUrl = new URL(start.res.headers.get('location'))
  const returnTo = steamUrl.searchParams.get('openid.return_to')
  check('start goes to Steam with our return address', start.status === 302 && steamUrl.origin === 'https://steamcommunity.com' && returnTo.startsWith(`${BASE}/auth/steam/callback?l=`) && steamUrl.searchParams.get('openid.realm') === BASE)
  const signedParams = (rt) => {
    const q = new URL(rt)
    const nonce = new Date().toISOString().replace(/\.\d+Z$/, 'Z') + 'abc'
    for (const [k, v] of Object.entries({
      'openid.ns': 'http://specs.openid.net/auth/2.0', 'openid.mode': 'id_res', 'openid.op_endpoint': 'https://steamcommunity.com/openid/login',
      'openid.claimed_id': `https://steamcommunity.com/openid/id/${ME}`, 'openid.identity': `https://steamcommunity.com/openid/id/${ME}`,
      'openid.return_to': rt, 'openid.response_nonce': nonce, 'openid.assoc_handle': '1234567890',
      'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle', 'openid.sig': 'sig=',
    })) q.searchParams.set(k, v)
    return q.pathname + q.search
  }
  const cb = await call('GET', signedParams(returnTo))
  check('Steam-confirmed callback signs the phone in', cb.status === 302 && /^kozo_s=/.test(cookieOf(cb.res)))
  const replay = await call('GET', signedParams(returnTo))
  check('the same callback twice is refused', replay.status === 400)
  const start2 = await call('GET', '/auth/steam?to=phone')
  const rt2 = new URL(start2.res.headers.get('location')).searchParams.get('openid.return_to')
  const forged = signedParams(rt2).replace(encodeURIComponent(rt2), encodeURIComponent(`${BASE}/auth/steam/callback?l=someone-else`))
  const bad = await call('GET', forged)
  check('an answer for another return address is refused', bad.status === 403)
  steamSays = 'ns:http://specs.openid.net/auth/2.0\nis_valid:false\n'
  const start3 = await call('GET', '/auth/steam?to=phone')
  const rt3 = new URL(start3.res.headers.get('location')).searchParams.get('openid.return_to')
  const unsigned = await call('GET', signedParams(rt3))
  check('an answer Steam did not sign is refused', unsigned.status === 403)
  steamSays = 'ns:http://specs.openid.net/auth/2.0\nis_valid:true\n'
  const pcBad = await call('GET', '/auth/steam?to=pc&port=80&state=short')
  check('a PC start with a bad port or state is refused', pcBad.status === 400)
}

// ── Parts ───────────────────────────────────────────────────────────────────
{
  const noHeader = await call('PUT', '/v1/parts/list', { token: pcToken, body: { rows: [] }, kozo: false })
  check('a change without X-KoZo is refused', noHeader.status === 403)
  const r1 = await call('PUT', '/v1/parts/list', { token: pcToken, body: { rows: [{ id: 1, name: 'Hades II' }] } })
  const same = await call('PUT', '/v1/parts/list', { token: pcToken, body: { rows: [{ id: 1, name: 'Hades II' }] } })
  const r2 = await call('PUT', '/v1/parts/list', { token: pcToken, body: { rows: [{ id: 1, name: 'Hades II' }, { id: 2, name: 'Celeste' }] } })
  check('a part gets a new rev only when it changes', r1.data.rev === 1 && same.data.same === true && same.data.rev === 1 && r2.data.rev === 2)
  const fromPhone = await call('PUT', '/v1/parts/list', { cookie: phoneCookie, body: { rows: [] } })
  const unknown = await call('PUT', '/v1/parts/secrets', { token: pcToken, body: {} })
  const notJson = await call('PUT', '/v1/parts/deals', { token: pcToken, body: '{oops' })
  const tooBig = await call('PUT', '/v1/parts/deals', { token: pcToken, body: JSON.stringify({ x: 'a'.repeat(LIMITS.part) }) })
  check('only the PC writes parts, known ones, JSON, not too big', fromPhone.status === 403 && unknown.status === 404 && notJson.status === 400 && tooBig.status === 413)
  const all = await call('GET', '/v1/parts', { cookie: phoneCookie })
  check('the phone reads the parts', all.status === 200 && all.data.revs.list === 2 && all.data.parts.list.data.rows.length === 2)
  const have = await call('GET', '/v1/parts?have=list:2', { cookie: phoneCookie })
  check('a part the phone already has is not sent again', have.status === 200 && !have.data.parts.list && have.data.revs.list === 2)
  const partial = await call('GET', '/v1/parts?have=list:1', { cookie: phoneCookie })
  check('a newer part is sent with its data', partial.data.parts.list?.data?.rows?.length === 2 && partial.data.parts.list.rev === 2)
}

// ── Changes from the phone ──────────────────────────────────────────────────
{
  const ops = [
    { id: 'op-aaaaaaaa1', type: 'list.add', payload: { name: 'Hades II', steam_app_id: 1145350, status: 'want_to_play' } },
    { id: 'op-aaaaaaaa2', type: 'list.update', payload: { id: 2, fields: { status: 'finished', rating: 9 } } },
  ]
  const a = await call('POST', '/v1/ops', { cookie: phoneCookie, body: { ops } })
  const again = await call('POST', '/v1/ops', { cookie: phoneCookie, body: { ops } })
  const pending = await call('GET', '/v1/ops', { token: pcToken })
  check('changes queue once, even when sent twice', a.status === 200 && again.status === 200 && pending.data.ops.length === 2 && pending.data.ops[0].payload.name === 'Hades II')
  check('the PC hears that a phone is open, so it checks often', pending.data.phoneActive === true)
  const badType = await call('POST', '/v1/ops', { cookie: phoneCookie, body: { ops: [{ id: 'op-bbbbbbbb1', type: 'games.launch', payload: { id: 1 } }] } })
  const badId = await call('POST', '/v1/ops', { cookie: phoneCookie, body: { ops: [{ id: 'x', type: 'list.remove', payload: { id: 1 } }] } })
  const tooMany = await call('POST', '/v1/ops', { cookie: phoneCookie, body: { ops: Array.from({ length: 51 }, (_, i) => ({ id: `op-many-${i}xx`, type: 'list.remove', payload: {} })) } })
  check('a change that could start a game, a bad id, or too many at once are refused', badType.status === 400 && badId.status === 400 && tooMany.status === 400)
  const phoneReads = await call('GET', '/v1/ops', { cookie: phoneCookie })
  check('only the PC takes the queue', phoneReads.status === 403)
  await call('POST', '/v1/ops/ack', { token: pcToken, body: { results: [{ id: 'op-aaaaaaaa1', result: { rowId: 7 } }] } })
  const status = await call('GET', '/v1/ops/status?ids=op-aaaaaaaa1,op-aaaaaaaa2', { cookie: phoneCookie })
  const left = await call('GET', '/v1/ops', { token: pcToken })
  check('an applied change says so to the phone and leaves the queue', status.data.ops['op-aaaaaaaa1'].applied_at > 0 && status.data.ops['op-aaaaaaaa1'].result.rowId === 7 && status.data.ops['op-aaaaaaaa2'].applied_at == null && left.data.ops.length === 1)
}

// ── Covers ──────────────────────────────────────────────────────────────────
{
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6])
  const hash = 'a'.repeat(40)
  const put = await call('PUT', `/v1/img/${hash}`, { token: pcToken, body: bytes, headers: { 'content-type': 'image/jpeg' } })
  const have = await call('POST', '/v1/img/have', { token: pcToken, body: { hashes: [hash, 'b'.repeat(40)] } })
  const get = await handle(new Request(`${BASE}/v1/img/${hash}`, { headers: { cookie: phoneCookie } }), env)
  const back = new Uint8Array(await get.arrayBuffer())
  check('a cover goes up once and comes back the same', put.status === 200 && have.data.have.length === 1 && get.status === 200 && get.headers.get('content-type') === 'image/jpeg' && back.length === bytes.length && back.every((b, i) => b === bytes[i]))
  const wrongType = await call('PUT', `/v1/img/${'c'.repeat(40)}`, { token: pcToken, body: bytes, headers: { 'content-type': 'text/html' } })
  const big = await call('PUT', `/v1/img/${'d'.repeat(40)}`, { token: pcToken, body: new Uint8Array(LIMITS.image + 1), headers: { 'content-type': 'image/jpeg' } })
  check('only pictures, not too big', wrongType.status === 415 && big.status === 413)
}

// ── Steam for the phone ─────────────────────────────────────────────────────
{
  const s = await call('GET', '/v1/steam/search?q=hades', { cookie: phoneCookie })
  const d = await call('GET', '/v1/steam/app/1145350?cc=jo', { cookie: phoneCookie })
  const a = await call('GET', '/v1/steam/assets?ids=1145350', { cookie: phoneCookie })
  check('Steam search, details and art reach the phone', s.data.items.length === 1 && s.data.items[0].steam_app_id === 1145350 && d.data.app.price.finalText === '$22.49' && /library|portrait\.jpg$/.test(a.data.assets[1145350].portrait))
  const anon = await call('GET', '/v1/steam/search?q=hades')
  check('the Steam relay needs a sign-in', anon.status === 401)
}

// ── Accounts stay apart ─────────────────────────────────────────────────────
{
  const other = await call('GET', `/auth/dev?to=phone&steam=${OTHER}`)
  const otherCookie = cookieOf(other.res)
  const parts = await call('GET', '/v1/parts', { cookie: otherCookie })
  const img = await handle(new Request(`${BASE}/v1/img/${'a'.repeat(40)}`, { headers: { cookie: otherCookie } }), env)
  const status = await call('GET', '/v1/ops/status?ids=op-aaaaaaaa1', { cookie: otherCookie })
  check("another account sees none of this one's data", Object.keys(parts.data.parts).length === 0 && img.status === 404 && Object.keys(status.data.ops).length === 0)
}

// ── Devices, sign out, delete everything ────────────────────────────────────
{
  const list = await call('GET', '/v1/devices', { cookie: phoneCookie })
  check('devices list this account only and mark the current one', list.data.devices.every(d => d.kind === 'phone' || d.kind === 'pc') && list.data.devices.filter(d => d.current).length === 1)
  const extra = await call('GET', `/auth/dev?to=phone&steam=${ME}`)
  const extraCookie = cookieOf(extra.res)
  const out = await call('POST', '/v1/signout', { cookie: extraCookie })
  const after = await call('GET', '/v1/me', { cookie: extraCookie })
  check('sign out ends that device only', out.status === 200 && /Max-Age=0/.test(out.res.headers.get('set-cookie')) && after.status === 401 && (await call('GET', '/v1/me', { cookie: phoneCookie })).status === 200)
  const del = await call('DELETE', '/v1/account', { cookie: phoneCookie })
  const counts = ['devices', 'parts', 'ops', 'images', 'accounts'].map(t => sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE steam_id = ?`).get(ME).n)
  const pcAfter = await call('GET', '/v1/me', { token: pcToken })
  const otherLeft = sqlite.prepare('SELECT COUNT(*) AS n FROM devices WHERE steam_id = ?').get(OTHER).n
  check('deleting the account removes all of its data, not others', del.status === 200 && counts.every(n => n === 0) && pcAfter.status === 401 && otherLeft === 1)
}

console.log(`\n${passes} passed, ${failures} failed`)
process.exit(failures ? 1 : 0)
