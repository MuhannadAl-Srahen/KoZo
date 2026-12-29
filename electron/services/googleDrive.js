'use strict'

// The off-PC copy: KoZo's backups (game-save vaults + kozo-autobackup.json)
// copied to the user's Google Drive, in a "KoZo Backup" folder. Survives a
// format of every drive.
//
// - Sign-in: Google OAuth for installed apps (browser, PKCE, a one-shot
//   127.0.0.1 listener, like steamOpenId.js). Scope drive.file: KoZo only
//   sees the files it made. The refresh token is encrypted with safeStorage
//   (setting gdrive_token, never exported).
// - Sync (after a save backup, debounced, never while a game runs; and at
//   startup): uploads what Drive is missing.
// - The Google client ID: pasted once in KoZo (setting gdrive_client_id /
//   gdrive_client_secret, never exported) or built into defaults.js. Blobs are content-addressed and
//   deduplicated, so only changed save files ever go up.
// - Space: KoZo stays inside a budget (gdrive_budget_gb, default 1) and the
//   real free space of the Drive. When it doesn't fit, the oldest automatic
//   restore points are left out of the Drive copy (cloudPrunePlan); the copy
//   on this PC is never touched. Saves bigger than 2 GB stay on this PC only.
// - Files are named by their path under the backups ("Saves/Dead Cells/vault/
//   blobs/<sha1>.gz"), so restoring on a new PC is downloading them back to the
//   same places.
// - PCs on one Google account share the folder. Save files are named by their
//   content, so they sit side by side. Each PC has its own library file
//   ("Data/kozo-library-<install_id>.json"), so none replaces another's. Another
//   PC's data only comes in when the user says yes (components/backups/DriveOffer).

const fs     = require('fs')
const path   = require('path')
const http   = require('http')
const crypto = require('crypto')
const logger = require('../logger')

const SCOPE = 'https://www.googleapis.com/auth/drive.file'
const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const FOLDER_NAME = 'KoZo Backup'
const BIG_GAME = 2 * 1024 ** 3
const GB = 1024 ** 3
const KEEP_FREE = 2 * GB   // same room saveVault keeps
// This PC's and other PCs' library files, and the one shared file older versions wrote.
const LIBRARY_FILE = /^Data\/kozo-(library-[^/]+|autobackup)\.json$/
const libraryName = (install) => `Data/kozo-library-${install}.json`

// Did this install write that file? A backups folder just taken over can hold another's.
function ownsFile(file, install) {
  try {
    const fd = fs.openSync(file, 'r')
    const head = Buffer.alloc(400)
    const n = fs.readSync(fd, head, 0, 400, 0)
    fs.closeSync(fd)
    return /"install":"([^"]+)"/.exec(head.toString('utf8', 0, n))?.[1] === install
  } catch { return false }
}

function settings() { return require('../db/queries/settings') }
// The Google Cloud "Desktop app" client: the one the user pasted in KoZo
// (Connections, Set up Google Drive), else the one built into defaults.js.
function defaults() {
  const d = require('../defaults')
  const s = settings()
  const id = String(s.getSetting('gdrive_client_id') || '').trim()
  const secret = String(s.getSetting('gdrive_client_secret') || '').trim()
  return id ? { GOOGLE_CLIENT_ID: id, GOOGLE_CLIENT_SECRET: secret } : d
}
function axios() { return require('../lib/axios') }

function budgetOf(s) { const v = s.getSetting('gdrive_budget_gb'); return v == null || v === '' ? 1 : Number(v) }
function configured() { return !!defaults().GOOGLE_CLIENT_ID }

// ── Tokens ──────────────────────────────────────────────────────────────────
function saveToken(tok) {
  const { safeStorage } = require('electron')
  const json = JSON.stringify(tok)
  const val = safeStorage.isEncryptionAvailable() ? 'enc:' + safeStorage.encryptString(json).toString('base64') : 'raw:' + Buffer.from(json).toString('base64')
  settings().setSetting('gdrive_token', val)
}
function loadToken() {
  const v = settings().getSetting('gdrive_token')
  if (!v) return null
  try {
    const { safeStorage } = require('electron')
    if (v.startsWith('enc:')) return JSON.parse(safeStorage.decryptString(Buffer.from(v.slice(4), 'base64')))
    if (v.startsWith('raw:')) return JSON.parse(Buffer.from(v.slice(4), 'base64').toString('utf8'))
  } catch {}
  return null
}

let access = null   // { token, until }
let refreshing = null   // one refresh at a time: the save download asks from several requests at once
function accessToken() {
  if (access && access.until > Date.now() + 60000) return Promise.resolve(access.token)
  if (!refreshing) refreshing = refreshToken().finally(() => { refreshing = null })
  return refreshing
}
async function refreshToken() {
  const tok = loadToken()
  if (!tok?.refresh_token) throw new Error('not_connected')
  const d = defaults()
  const res = await axios().post('https://oauth2.googleapis.com/token', new URLSearchParams({
    client_id: d.GOOGLE_CLIENT_ID, client_secret: d.GOOGLE_CLIENT_SECRET,
    refresh_token: tok.refresh_token, grant_type: 'refresh_token',
  }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 })
    .catch(e => {
      if (e.response?.data?.error === 'invalid_grant') {
        settings().setSetting('gdrive_token', '')
        throw new Error('signed_out')
      }
      throw e
    })
  access = { token: res.data.access_token, until: Date.now() + (res.data.expires_in || 3600) * 1000 }
  return access.token
}
async function api(method, url, opts = {}) {
  const token = await accessToken()
  for (let attempt = 0; ; attempt++) {
    try {
      return await axios()({ method, url, timeout: 120000, maxBodyLength: Infinity, maxContentLength: Infinity, ...opts,
        headers: { Authorization: `Bearer ${token}`, ...(opts.headers || {}) } })
    } catch (e) {
      const st = e.response?.status
      if (attempt < 3 && (!st || st === 429 || st >= 500)) { await new Promise(r => setTimeout(r, 1500 * 2 ** attempt)); continue }
      throw e
    }
  }
}

// ── Sign in ─────────────────────────────────────────────────────────────────
let signing = null
function connect() {
  if (!configured()) return Promise.resolve({ error: 'not_configured' })
  if (signing) { try { signing.server.close() } catch {} ; signing.finish({ error: 'superseded' }) }
  const d = defaults()
  const verifier = crypto.randomBytes(48).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const state = crypto.randomBytes(16).toString('hex')
  return new Promise((resolve) => {
    let done = false
    const attempt = {}
    const finish = (r) => { if (done) return; done = true; clearTimeout(attempt.timer); if (signing === attempt) signing = null; resolve(r) }
    attempt.finish = finish
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== '/') { res.writeHead(404); res.end(); return }
      const code = url.searchParams.get('code')
      const ok = code && url.searchParams.get('state') === state
      let result = { error: url.searchParams.get('error') || 'cancelled' }
      if (ok) {
        try {
          const tok = await axios().post('https://oauth2.googleapis.com/token', new URLSearchParams({
            code, client_id: d.GOOGLE_CLIENT_ID, client_secret: d.GOOGLE_CLIENT_SECRET,
            redirect_uri: attempt.redirect, grant_type: 'authorization_code', code_verifier: verifier,
          }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 })
          saveToken({ refresh_token: tok.data.refresh_token })
          access = { token: tok.data.access_token, until: Date.now() + (tok.data.expires_in || 3600) * 1000 }
          const about = await api('get', `${API}/about`, { params: { fields: 'user(emailAddress)' } })
          settings().setSetting('gdrive_email', about.data?.user?.emailAddress || '')
          result = { email: about.data?.user?.emailAddress || '' }
          logger.info('googleDrive: connected')
          syncSoon(2000)
        } catch (e) {
          logger.warn('googleDrive: sign-in failed', { message: e.message })
          result = { error: 'failed' }
        }
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;background:#0e0e1a;color:#ececf8;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center"><h2>${result.email != null ? 'KoZo is connected to Google Drive' : 'Google Drive was not connected'}</h2><p style="color:#7878a0">You can close this tab and go back to KoZo.</p></div></body></html>`)
      try { server.close() } catch {}
      finish(result)
    })
    attempt.server = server
    server.on('error', () => finish({ error: 'listener' }))
    server.listen(0, '127.0.0.1', () => {
      attempt.redirect = `http://127.0.0.1:${server.address().port}`
      const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      auth.search = new URLSearchParams({
        client_id: d.GOOGLE_CLIENT_ID, redirect_uri: attempt.redirect, response_type: 'code', scope: SCOPE,
        code_challenge: challenge, code_challenge_method: 'S256', access_type: 'offline', prompt: 'consent', state,
      }).toString()
      require('electron').shell.openExternal(auth.toString())
    })
    attempt.timer = setTimeout(() => { try { server.close() } catch {} ; finish({ error: 'timeout' }) }, 5 * 60000)
    signing = attempt
  })
}

async function disconnect() {
  const tok = loadToken()
  if (tok?.refresh_token) {
    try { await axios().post('https://oauth2.googleapis.com/revoke', new URLSearchParams({ token: tok.refresh_token }).toString(), { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }) } catch {}
  }
  for (const k of ['gdrive_token', 'gdrive_email', 'gdrive_folder_id', 'gdrive_last_sync', 'gdrive_error']) settings().setSetting(k, '')
  access = null
  try { fs.rmSync(statePath(), { force: true }); fs.rmSync(gonePath(), { force: true }) } catch {}
  return true
}

// ── Remote folder and listing ───────────────────────────────────────────────
async function folderId() {
  const s = settings()
  const known = s.getSetting('gdrive_folder_id')
  if (known) {
    try {
      const r = await api('get', `${API}/files/${known}`, { params: { fields: 'id,trashed' } })
      if (!r.data.trashed) return known
    } catch {}
  }
  const q = `name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder' and trashed=false`
  const found = await api('get', `${API}/files`, { params: { q, fields: 'files(id)', spaces: 'drive' } })
  let id = found.data.files?.[0]?.id
  if (!id) {
    const made = await api('post', `${API}/files`, { data: { name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }, params: { fields: 'id' } })
    id = made.data.id
  }
  s.setSetting('gdrive_folder_id', id)
  return id
}

async function listRemote(folder) {
  const out = new Map()
  let pageToken
  do {
    const r = await api('get', `${API}/files`, { params: {
      q: `'${folder}' in parents and trashed=false`, fields: 'nextPageToken,files(id,name,size,modifiedTime)', pageSize: 1000, pageToken,
    } })
    for (const f of r.data.files || []) out.set(f.name, { id: f.id, size: Number(f.size) || 0, modified: f.modifiedTime || null })
    pageToken = r.data.nextPageToken
  } while (pageToken)
  return out
}

async function upload(folder, name, abs, existingId = null) {
  const data = await fs.promises.readFile(abs)
  const meta = existingId ? {} : { name, parents: [folder], appProperties: { kozo: '1' } }
  if (data.length < 5 * 1024 * 1024) {
    const boundary = 'kozo' + crypto.randomBytes(8).toString('hex')
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      data, Buffer.from(`\r\n--${boundary}--`),
    ])
    const r = await api(existingId ? 'patch' : 'post', existingId ? `${UPLOAD}/${existingId}` : UPLOAD, {
      params: { uploadType: 'multipart', fields: 'id,size' }, data: body, headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    })
    return r.data.id
  }
  const start = await api(existingId ? 'patch' : 'post', existingId ? `${UPLOAD}/${existingId}` : UPLOAD, {
    params: { uploadType: 'resumable' }, data: meta, headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(data.length) },
  })
  const r = await api('put', start.headers.location, { data, headers: { 'Content-Type': 'application/octet-stream' } })
  return r.data.id
}

// ── What goes up ────────────────────────────────────────────────────────────
const AUTO = new Set(['before-play', 'after-play', 'auto', 'before-restore'])
// Which restore points fit in `budget` bytes. Pure.
// games: [{ key, snaps: [{ id, createdAt, reason, blobs: [[hash, bytes], ...] }] }]
// Drops the oldest automatic restore point (never a game's newest, never a
// manual one) until the deduplicated total fits. Returns { keep: Set of
// "key|id", bytes, over } (over = even the minimum doesn't fit).
function cloudPrunePlan(games, budget) {
  const refs = new Map()   // key|hash -> count
  const size = new Map()   // key|hash -> bytes
  for (const g of games) for (const s of g.snaps) for (const [h, n] of s.blobs) {
    const k = `${g.key}|${h}`
    refs.set(k, (refs.get(k) || 0) + 1); size.set(k, n)
  }
  let bytes = [...size.values()].reduce((a, n) => a + n, 0)
  const keep = new Set(games.flatMap(g => g.snaps.map(s => `${g.key}|${s.id}`)))
  if (!budget || bytes <= budget) return { keep, bytes, over: false }
  const droppable = []
  for (const g of games) {
    // The same ones the clean-up on this PC never takes.
    const always = require('./saveVault').keepAlways(g.snaps)
    for (const s of g.snaps) if (!always.has(s.id) && AUTO.has(s.reason)) droppable.push({ g, s })
  }
  droppable.sort((a, b) => String(a.s.createdAt).localeCompare(String(b.s.createdAt)))
  for (const { g, s } of droppable) {
    if (bytes <= budget) break
    keep.delete(`${g.key}|${s.id}`)
    for (const [h] of s.blobs) {
      const k = `${g.key}|${h}`
      const left = refs.get(k) - 1
      refs.set(k, left)
      if (left === 0) bytes -= size.get(k)
    }
  }
  return { keep, bytes, over: bytes > budget }
}

function statePath() { return path.join(require('electron').app.getPath('userData'), 'drive-state.json') }
function readState() { try { return JSON.parse(fs.readFileSync(statePath(), 'utf8')) } catch { return { up: {} } } }
function writeState(st) { try { fs.writeFileSync(statePath(), JSON.stringify(st)) } catch {} }

// What KoZo deleted here on purpose (an old restore point thinned out, one the user deleted, files
// nothing uses any more), one Drive name a line. Drive drops only these, and what is still here
// but left out for its size limit. It used to drop whatever wasn't here, so a backup drive that
// died, was formatted or came back damaged emptied the Drive copy at the next start.
function gonePath() { return path.join(require('electron').app.getPath('userData'), 'drive-deleted.txt') }
// `how`: 'all' is everything under it (a game whose backups were all deleted), noted with a / at
// the end. 'asked' is one restore point the player deleted, noted with a ! at the end. Both go
// whoever put them on Drive; the rest only when this KoZo did (sync).
function noteDeleted(rel, how) {
  if (!settings().getSetting('gdrive_token') || !rel || rel.startsWith('..')) return
  try { fs.appendFileSync(gonePath(), ['Saves', ...rel.split(/[\\/]/)].join('/') + (how === 'all' ? '/' : how === 'asked' ? '!' : '') + '\n') } catch (e) { logger.warn('googleDrive: could not note a deleted backup', { message: e.message }) }
}
function readDeleted() { try { return new Set(fs.readFileSync(gonePath(), 'utf8').split('\n').filter(Boolean)) } catch { return new Set() } }

// Local backups as { name -> abs } plus per-game snapshot info for the plan.
// Without blocking: it read every restore point and looked at every blob on the main
// process, about 55 s after each start and after every after-play backup (the maker's logs:
// an unnamed 0.6 to 1.2 s freeze right before "googleDrive: uploaded", issue #55).
async function localPlan() {
  const fsp = fs.promises
  const breathe = require('../lib/yieldEvery').yieldEvery()
  const savesRoot = require('./saveBackup').rootPath()
  const games = [], big = []
  let dirs = []
  try { dirs = await fsp.readdir(savesRoot, { withFileTypes: true }) } catch {}
  for (const g of dirs) {
    if (!g.isDirectory()) continue
    const vault = path.join(savesRoot, g.name, 'vault')
    let names
    try { names = await fsp.readdir(path.join(vault, 'snapshots')) } catch { continue }
    const sizes = new Map()   // a blob is in many restore points: looked at once
    const sizeOf = async (h) => {
      if (!sizes.has(h)) sizes.set(h, await fsp.stat(path.join(vault, 'blobs', `${h}.gz`)).then(st => st.size, () => null))
      return sizes.get(h)
    }
    const snaps = []
    for (const n of names) {
      if (!n.endsWith('.json')) continue
      try {
        const s = JSON.parse(await fsp.readFile(path.join(vault, 'snapshots', n), 'utf8'))
        const hashes = [...new Set(s.files.map(f => f.h))]
        const blobs = []
        for (const h of hashes) { const size = await sizeOf(h); if (size != null) blobs.push([h, size]) }
        if (blobs.length !== hashes.length) continue   // incomplete: never upload
        snaps.push({ id: s.id, createdAt: s.createdAt, reason: s.reason, bytes: s.bytes, file: n, blobs })
      } catch {}
      await breathe()
    }
    if (!snaps.length) continue
    const newest = [...snaps].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]
    if (newest.bytes > BIG_GAME) { big.push(g.name); continue }
    games.push({ key: g.name, vault, snaps })
  }
  return { games, big }
}

// ── Sync ────────────────────────────────────────────────────────────────────
let syncing = null
let syncAgain = null
let soonTimer = null
function connected() { return !!loadToken()?.refresh_token }

function syncSoon(ms = 60000) {
  if (!configured() || !connected()) return
  clearTimeout(soonTimer)
  soonTimer = setTimeout(() => {
    const run = () => { sync().catch(() => {}) }
    try { require('./processWatcher').runWhenIdle('googleDriveSync', run) } catch { run() }
  }, ms)
}

function broadcastStatus() {
  try {
    const { BrowserWindow } = require('electron')
    const st = status()
    for (const w of BrowserWindow.getAllWindows()) { if (!w.isDestroyed()) w.webContents.send('drive:status', st) }
  } catch {}
}

function busy() { try { return require('./processWatcher').isSessionActive() } catch { return false } }

async function sync() {
  if (!configured() || !connected()) return { skipped: 'not_connected' }
  // Asked while one runs: once more after it, so what changed meanwhile goes up too (it
  // reads the backups without blocking now, so a run lasts longer).
  if (syncing) {
    if (!syncAgain) syncAgain = syncing.then(() => { syncAgain = null; return sync() })
    return syncAgain
  }
  syncing = (async () => {
    const s = settings()
    try {
      const folder = await folderId()
      const remote = await listRemote(folder)
      const about = await api('get', `${API}/about`, { params: { fields: 'storageQuota' } })
      const q = about.data.storageQuota || {}
      const remoteBytes = [...remote.values()].reduce((a, f) => a + f.size, 0)
      const budgetGb = budgetOf(s)
      let budget = budgetGb > 0 ? budgetGb * GB : 0
      if (q.limit) {
        const room = remoteBytes + (Number(q.limit) - Number(q.usage || 0)) - 512 * 1024 * 1024
        budget = budget ? Math.min(budget, room) : room
      }
      const { games, big } = await localPlan()
      const plan = cloudPrunePlan(games.map(g => ({ key: g.key, snaps: g.snaps })), Math.max(budget, 1))

      // Wanted on Drive: name -> abs
      const want = new Map()
      for (const g of games) {
        const rel = (p) => ['Saves', g.key, 'vault', ...p].join('/')
        const meta = path.join(g.vault, 'meta.json')
        if (await fs.promises.access(meta).then(() => true, () => false)) want.set(rel(['meta.json']), meta)
        for (const sn of g.snaps) {
          if (!plan.keep.has(`${g.key}|${sn.id}`)) continue
          for (const [h] of sn.blobs) want.set(rel(['blobs', `${h}.gz`]), path.join(g.vault, 'blobs', `${h}.gz`))
        }
      }
      // Snapshots after their blobs, so Drive never lists a restore point with
      // missing files.
      const snapsWanted = new Map()
      for (const g of games) for (const sn of g.snaps) {
        if (plan.keep.has(`${g.key}|${sn.id}`)) snapsWanted.set(['Saves', g.key, 'vault', 'snapshots', sn.file].join('/'), path.join(g.vault, 'snapshots', sn.file))
      }

      const state = readState()
      let up = 0, upBytes = 0
      for (const map of [want, snapsWanted]) {
        for (const [name, abs] of map) {
          if (busy()) { syncSoon(); return { paused: true } }
          // Already there, maybe from another PC on this account: not this PC's to delete later.
          if (remote.has(name)) continue
          const id = await upload(folder, name, abs)
          state.up[name] = { id }
          up++; upBytes += await fs.promises.stat(abs).then(st => st.size, () => 0)
          if (up % 25 === 0) writeState(state)
        }
      }
      // This PC's library: its own file on Drive, replaced when it changed.
      const dataDir = s.getSetting('auto_backup_dir')
      const dataFile = dataDir && path.join(dataDir, 'kozo-autobackup.json')
      const me = require('./autoBackup').installId()
      if (dataFile && fs.existsSync(dataFile) && ownsFile(dataFile, me)) {
        const name = libraryName(me)
        const m = fs.statSync(dataFile).mtimeMs
        if (!remote.has(name) || (state.up[name]?.m || 0) < m) {
          const id = await upload(folder, name, dataFile, remote.get(name)?.id || null)
          state.up[name] = { id, m }
          up++
        }
      }
      // Remove from Drive only what was deleted here on purpose (noteDeleted), or left out for the
      // size limit, and of that only what THIS install put there: a fresh install (empty state)
      // thins out nothing of another PC's. What the player deleted by hand goes in any case. It
      // was held to the same rule, so a game whose backups an earlier install had put up stayed
      // on Drive after Delete all, and the note about it was gone (the maker's a deleted game).
      const drop = readDeleted(), noted = new Set(drop)
      for (const g of games) for (const sn of g.snaps) {
        if (plan.keep.has(`${g.key}|${sn.id}`)) continue
        drop.add(['Saves', g.key, 'vault', 'snapshots', sn.file].join('/'))
        for (const [h] of sn.blobs) drop.add(['Saves', g.key, 'vault', 'blobs', `${h}.gz`].join('/'))
      }
      const folders = [...noted].filter(n => n.endsWith('/'))
      const folderOf = (name) => folders.find(d => name.startsWith(d))
      let removed = 0
      for (const [name, f] of remote) {
        if (name.startsWith('Data/') || want.has(name) || snapsWanted.has(name)) continue
        const asked = folderOf(name) || noted.has(name + '!')
        if (!asked && !(state.up[name] && drop.has(name))) continue
        // Snapshots first in the same pass doesn't matter: blobs a kept snapshot
        // uses are in `want`.
        try { await api('delete', `${API}/files/${f.id}`); delete state.up[name]; removed++ } catch { for (const n of [name, name + '!', folderOf(name)]) noted.delete(n) }
      }
      // An old restore point KoZo thinned out here, put on Drive by another install: it stays there,
      // and is not one this PC lacks (it was offered back at every start).
      state.thinned = [...new Set([...(state.thinned || []), ...noted])].filter(n => SNAPSHOT.test(n) && remote.has(n))
      // Done with those; what couldn't be removed, or was deleted meanwhile, waits for the next one.
      if (noted.size) { try { fs.writeFileSync(gonePath(), [...readDeleted()].filter(n => !noted.has(n)).map(n => n + '\n').join('')) } catch {} }
      writeState(state)
      const result = {
        uploaded: up, uploadedBytes: upBytes, removed, bytes: plan.bytes, over: plan.over, big,
        quota: q.limit ? { limit: Number(q.limit), usage: Number(q.usage || 0) } : null,
      }
      s.setSetting('gdrive_last_sync', new Date().toISOString())
      s.setSetting('gdrive_last_result', JSON.stringify(result))
      s.setSetting('gdrive_error', '')
      if (up || removed) logger.info(`googleDrive: uploaded ${up}, removed ${removed}`)
      broadcastStatus()
      return result
    } catch (e) {
      const msg = e.message === 'signed_out' ? 'signed_out' : (e.response?.data?.error?.message || e.message)
      s.setSetting('gdrive_error', msg)
      logger.warn('googleDrive: sync failed', { message: msg })
      return { error: msg }
    } finally {
      syncing = null
      broadcastStatus()
    }
  })()
  // Named while it runs, so a freeze during it says so (lib/slowJob.js).
  require('../lib/slowJob').track('google drive sync', syncing)
  return syncing
}

// ── Another PC's backup on this account ─────────────────────────────────────
// What it holds is offered in questions (components/backups/DriveOffer): nothing comes down or
// changes here until the user says yes.

// Pure: the library files worth offering. The newest per install, never this PC's own,
// never an empty one. Newest first. An old shared file with no install id counts on its own.
function pickLibraries(files, me) {
  const best = new Map()
  for (const f of files) {
    if (f.install && f.install === me) continue
    if (!f.games && !f.list) continue
    const key = f.install || f.name
    const cur = best.get(key)
    if (!cur || String(f.at || '') > String(cur.at || '')) best.set(key, f)
  }
  return [...best.values()].sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')))
}

async function librariesIn(remote) {
  const files = []
  for (const [name, f] of remote) {
    if (!LIBRARY_FILE.test(name)) continue
    try {
      const r = await api('get', `${API}/files/${f.id}`, { params: { alt: 'media' }, responseType: 'arraybuffer' })
      const data = JSON.parse(Buffer.from(r.data).toString('utf8'))
      if (data.app !== 'kozo' || !Array.isArray(data.games)) continue
      files.push({ name, install: data.install || null, pc: data.pc || null, at: data.exported_at || null, games: data.games.length, list: (data.game_list || []).length, data })
    } catch (e) { logger.warn('googleDrive: could not read a library file', { message: e.message }) }
  }
  return pickLibraries(files, require('./autoBackup').installId())
}

// Changes only when another PC's library file or the save backups changed, so looking for
// news downloads nothing the rest of the time.
// The other PCs' library files as one text; the same text = nothing new in them.
function librariesStamp(remote) {
  const mine = libraryName(require('./autoBackup').installId())
  const parts = []
  for (const [name, f] of remote) {
    if (LIBRARY_FILE.test(name) && name !== mine) parts.push(`${name}:${f.size}:${f.modified}`)
  }
  return parts.sort().join('|')
}
async function remoteStamp() {
  const remote = await listRemote(await folderId())
  return `${librariesStamp(remote)}#${[...remote.keys()].filter(n => n.startsWith('Saves/')).length}`
}

async function otherLibraries() {
  return librariesIn(await listRemote(await folderId()))
}

// Pure: Drive's save files this PC lacks, in an order that never leaves a restore point with
// missing pieces: the pieces, then the restore points, then the folder's owner.
function missingSaves(remote, savesRoot, exists = fs.existsSync) {
  const out = []
  for (const [name, f] of remote) {
    if (!name.startsWith('Saves/')) continue
    const rel = name.slice(6).split('/')
    if (rel.some(p => !p || p === '..' || p === '.' || /[\\:]/.test(p))) continue
    const dest = path.join(savesRoot, ...rel)
    if (exists(dest)) continue
    out.push({ name, dest, id: f.id, size: f.size, game: rel[0] })
  }
  return out.sort((x, y) => rankOf(x.name) - rankOf(y.name))
}
const SNAPSHOT = /^Saves\/[^/]+\/vault\/snapshots\/[^/]+\.json$/
const rankOf = (n) => (/\/meta\.json$/.test(n) ? 2 : /\/snapshots\//.test(n) ? 1 : 0)
const gamesIn = (items) => new Set(items.filter(i => SNAPSHOT.test(i.name)).map(i => i.game)).size
// Pure: without the restore points this PC deleted or thinned out itself. The pieces stay in the
// list: another restore point may need them.
function notDropped(items, noted, thinned = []) {
  const gone = new Set(thinned), folders = [...noted].filter(n => n.endsWith('/'))
  return items.filter(i => !folders.some(d => i.name.startsWith(d))
    && !(SNAPSHOT.test(i.name) && (gone.has(i.name) || noted.has(i.name) || noted.has(i.name + '!'))))
}
// Pure: the games those files are backups of, each with what the question says about it. Only
// games with a restore point to bring: loose pieces alone are no backup.
function saveGames(items, hasHere = () => false) {
  const by = new Map()
  for (const i of items) {
    const g = by.get(i.game) || { key: i.game, name: i.game, points: 0, bytes: 0, at: null, here: hasHere(i.game) }
    by.set(i.game, g)
    g.bytes += i.size || 0
    if (!SNAPSHOT.test(i.name)) continue
    g.points++
    const t = /\/(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)[^/]*$/.exec(i.name)
    const at = t && `${t[1]}T${t[2]}:${t[3]}:${t[4]}Z`
    if (at && (!g.at || at > g.at)) g.at = at
  }
  return [...by.values()].filter(g => g.points).sort((x, y) => x.name.localeCompare(y.name))
}
const sizeOf = (items) => items.reduce((sum, i) => sum + (i.size || 0), 0)

// `left`: backup folders the player said no to. `all` keeps them in, marked.
async function whatIsThere({ left = new Set(), all = false } = {}) {
  const remote = await listRemote(await folderId())
  const savesRoot = require('./saveBackup').rootPath()
  const missing = notDropped(missingSaves(remote, savesRoot), readDeleted(), readState().thinned)
  const items = saveGames(missing, (g) => fs.existsSync(path.join(savesRoot, g, 'vault', 'snapshots')))
    .map(g => ({ ...g, removed: left.has(g.name) })).filter(g => all || !g.removed)
  return {
    libraries: await librariesIn(remote),
    stamp: librariesStamp(remote),
    // room: how many bytes fit (null when Windows won't say).
    saves: { games: items.length, bytes: items.reduce((n, g) => n + g.bytes, 0), items, room: roomFor(savesRoot) },
  }
}

function roomFor(savesRoot) {
  const free = require('./backupHome').freeSpace(savesRoot)
  return free == null ? null : Math.max(0, free - KEEP_FREE)
}

// Downloads the save backups this PC lacks, all or only of `games` (their folder names). They only go into the vault: a game's current
// saves stay until the user puts one back. Waits while a game runs.
async function restoreDown(onProgress, games = null) {
  const remote = await listRemote(await folderId())
  const savesRoot = require('./saveBackup').rootPath()
  const items = notDropped(missingSaves(remote, savesRoot), readDeleted(), readState().thinned).filter(i => !games || games.includes(i.game))
  const bytes = sizeOf(items), room = roomFor(savesRoot)
  if (room != null && room < bytes) throw new Error('This PC does not have enough free space for those backups.')
  let done = 0, bytesDone = 0
  const adopt = []
  const report = () => onProgress?.({ done, total: items.length, bytesDone, bytes })
  report()
  // Several files at a time: one after another, 1.5 GB of small pieces took most of an hour
  // (the maker). The waves keep the old order safe: every piece of a restore point is here
  // before the restore point, and every restore point before the folder's owner file.
  // Written with fs.promises, so the window never waits on the disk.
  for (const rank of [0, 1, 2]) {
    const wave = items.filter(i => rankOf(i.name) === rank)
    let next = 0
    const worker = async () => {
      while (next < wave.length) {
        const item = wave[next++]
        while (busy()) await new Promise(r => setTimeout(r, 5000))
        const r = await api('get', `${API}/files/${item.id}`, { params: { alt: 'media' }, responseType: 'arraybuffer' })
        await fs.promises.mkdir(path.dirname(item.dest), { recursive: true })
        await fs.promises.writeFile(item.dest + '.tmp', Buffer.from(r.data))
        await fs.promises.rename(item.dest + '.tmp', item.dest)
        if (/\/vault\/meta\.json$/.test(item.name)) adopt.push(item.game)
        done++
        bytesDone += item.size || 0
        report()
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALLEL_DOWN, wave.length) }, worker))
  }
  return { files: done, games: gamesIn(items), bytes, adopt }
}
const PARALLEL_DOWN = 6

function status() {
  const s = settings()
  let last = null
  try { last = JSON.parse(s.getSetting('gdrive_last_result') || 'null') } catch {}
  return {
    configured: configured(),
    connected: connected(),
    email: s.getSetting('gdrive_email') || '',
    lastSync: s.getSetting('gdrive_last_sync') || null,
    syncing: !!syncing,
    error: s.getSetting('gdrive_error') || null,
    budgetGb: budgetOf(s),
    last,
  }
}

module.exports = { configured, connected, connect, disconnect, sync, syncSoon, restoreDown, status, cloudPrunePlan, noteDeleted, localPlan, whatIsThere, otherLibraries, remoteStamp, pickLibraries, missingSaves, notDropped, saveGames }
