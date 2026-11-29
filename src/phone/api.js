// KoZo on your phone: talking to KoZo's phone service (cloud/src/api.js, same origin) and
// keeping the last answer on the phone, so the app opens at once and works offline.

const PARTS = ['profile', 'library', 'list', 'deals', 'upcoming', 'now']

// ── A tiny key-value store (IndexedDB, localStorage if that fails) ───────────
let dbp = null
function idb() {
  if (dbp) return dbp
  dbp = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open('kozo-phone', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('kv')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    } catch (e) { reject(e) }
  })
  return dbp
}
export async function load(key, fallback = null) {
  try {
    const db = await idb()
    return await new Promise((resolve) => {
      const r = db.transaction('kv').objectStore('kv').get(key)
      r.onsuccess = () => resolve(r.result ?? fallback)
      r.onerror = () => resolve(fallback)
    })
  } catch {
    try { return JSON.parse(localStorage.getItem('kozo:' + key)) ?? fallback } catch { return fallback }
  }
}
export async function save(key, value) {
  try {
    const db = await idb()
    await new Promise((resolve) => {
      const tx = db.transaction('kv', 'readwrite')
      tx.objectStore('kv').put(value, key)
      tx.oncomplete = resolve
      tx.onerror = resolve
    })
  } catch {
    try { localStorage.setItem('kozo:' + key, JSON.stringify(value)) } catch {}
  }
}

// ── Requests ──────────────────────────────────────────────────────────────────
async function call(method, path, body) {
  const headers = {}
  if (method !== 'GET') headers['x-kozo'] = '1'
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin', cache: 'no-store' })
  if (res.status === 401) throw Object.assign(new Error('Sign in first'), { status: 401 })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw Object.assign(new Error(data?.error || `KoZo answered ${res.status}`), { status: res.status })
  return data
}

export const me = () => call('GET', '/v1/me')
export const devices = async () => (await call('GET', '/v1/devices')).devices || []
export const removeDevice = (id) => call('DELETE', `/v1/devices/${encodeURIComponent(id)}`)
export const signOut = () => call('POST', '/v1/signout', {})
export const deleteAccount = () => call('DELETE', '/v1/account')
export const searchSteam = async (q) => (await call('GET', `/v1/steam/search?q=${encodeURIComponent(q)}`)).items || []
export const steamApp = async (id, cc) => (await call('GET', `/v1/steam/app/${Number(id)}?cc=${encodeURIComponent(cc || '')}`)).app
export const steamAssets = async (ids) => (await call('GET', `/v1/steam/assets?ids=${ids.join(',')}`)).assets || {}

// Newer parts than the ones we have; merged into `parts` and kept.
export async function refreshParts(parts) {
  const have = PARTS.filter(p => parts?.[p]?.rev).map(p => `${p}:${parts[p].rev}`).join(',')
  const r = await call('GET', `/v1/parts${have ? `?have=${have}` : ''}`)
  const next = { ...(parts || {}) }
  for (const [name, part] of Object.entries(r.parts || {})) next[name] = part
  for (const name of Object.keys(next)) if (!(name in (r.revs || {}))) delete next[name]   // gone on the server
  await save('parts', next)
  return next
}

// Changes: queued on the phone first (so one made offline isn't lost), then sent.
export function newOp(type, payload) {
  const id = (crypto.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`).replace(/[^A-Za-z0-9_-]/g, '')
  return { id, type, payload, created_at: Date.now(), sent: false }
}

export async function sendOps(ops) {
  const unsent = ops.filter(o => !o.sent && !o.done)
  if (!unsent.length) return ops
  await call('POST', '/v1/ops', { ops: unsent.slice(0, 50).map(({ id, type, payload }) => ({ id, type, payload })) })
  const sentIds = new Set(unsent.slice(0, 50).map(o => o.id))
  return ops.map(o => sentIds.has(o.id) ? { ...o, sent: true } : o)
}

export async function checkOps(ops) {
  const waiting = ops.filter(o => o.sent && !o.applied_at && !o.done)
  if (!waiting.length) return ops
  const r = await call('GET', `/v1/ops/status?ids=${waiting.slice(0, 100).map(o => o.id).join(',')}`)
  return ops.map(o => {
    const st = r.ops?.[o.id]
    if (o.sent && !o.applied_at && !st) return { ...o, sent: false }        // never arrived: send again
    return st?.applied_at ? { ...o, applied_at: st.applied_at, result: st.result } : o
  })
}
