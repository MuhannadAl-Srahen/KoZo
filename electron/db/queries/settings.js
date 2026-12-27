
const { getDb } = require('../database')

// Keys to someone's own accounts. In the database they are encrypted by Windows for this user
// (safeStorage), like the Google and phone sign-ins: the file held them as plain text, for any
// program or anyone given a copy of it. Everything else in KoZo reads and writes them here.
const SECRETS = new Set(['steam_api_key', 'steamgriddb_key', 'itad_key'])
const MARK = 'enc:'

function safeStorage() {
  // Electron's only, and only once it is ready: a script run without it sees the key as saved.
  try { const s = require('electron').safeStorage; return s?.isEncryptionAvailable() ? s : null } catch { return null }
}
function seal(value) {
  const s = value ? safeStorage() : null
  return s ? MARK + s.encryptString(value).toString('base64') : value
}
const opened = new Map()   // as saved -> the key: a few places read one often
function open(saved) {
  if (!saved || !saved.startsWith(MARK)) return saved
  if (opened.has(saved)) return opened.get(saved)
  let value = ''   // another Windows user's or PC's: no key, never the scrambled text
  try { value = safeStorage()?.decryptString(Buffer.from(saved.slice(MARK.length), 'base64')) || '' } catch {}
  if (value) { opened.clear(); opened.set(saved, value) }
  return value
}

function getSetting(key) {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key)
  if (!row) return null
  return SECRETS.has(key) ? open(row.value) : row.value
}

function setSetting(key, value) {
  const text = String(value)
  getDb().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, SECRETS.has(key) ? seal(text) : text)
}

function getAllSettings() {
  const rows = getDb().prepare('SELECT key, value FROM settings').all()
  return Object.fromEntries(rows.map(r => [r.key, SECRETS.has(r.key) ? open(r.value) : r.value]))
}

// Keys an older KoZo saved as plain text, once at start. secure_delete writes over the old text
// instead of only letting go of its place in the file, and the log file that held it is emptied.
function protectSecrets() {
  if (!safeStorage()) return 0
  const db = getDb()
  const plain = db.prepare(`SELECT key, value FROM settings WHERE key IN (${[...SECRETS].map(() => '?').join(',')})`)
    .all(...SECRETS).filter(r => r.value && !r.value.startsWith(MARK))
  if (!plain.length) return 0
  const before = db.pragma('secure_delete', { simple: true })
  db.pragma('secure_delete = ON')
  try {
    db.transaction(() => { for (const r of plain) setSetting(r.key, r.value) })()
    db.pragma('wal_checkpoint(TRUNCATE)')
  } finally { db.pragma(`secure_delete = ${before}`) }
  return plain.length
}

module.exports = { getSetting, setSetting, getAllSettings, protectSecrets }
