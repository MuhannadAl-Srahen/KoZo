// Crack achievement scanner — heavily inspired by Achievement-Watcher.
//
// Supported emulators & sources:
//   Goldberg SteamEmu, online-fix, CODEX, EMPRESS, ALI213,
//   SmartSteamEmu (SSE binary), CreamAPI, SKIDROW, Reloaded/3DM (RLD!),
//   PLAZA, RLD!, DARKSiDERS, Hoodlum
//
// File formats handled:
//   JSON  — { "ACH_NAME": { "earned": true, "earned_time": 1234567890 } }
//   INI   — [ACH_NAME]\nAchieved=1\nUnlockTime=1234567890  (CODEX/EMPRESS variants)
//   BIN   — SmartSteamEmu 24-byte chunk format (CRC32 API name lookup)
//   BIN   — GSE's UserGameStats_<account>_<appid>.bin, Steam's own format (since 2026-12-26)

'use strict'

const fs   = require('fs')
const path = require('path')
const os   = require('os')
const logger = require('../logger')

// Pure safety net — the live chokidar watcher (watchGame) re-scans instantly
// on every file write, so this periodic pass only exists to catch anything a
// watcher somehow missed. 60s (was 15s) cuts the redundant synchronous
// fs.existsSync/readFileSync sweep over every candidate path to a quarter of
// its previous frequency — that sweep, running every 15s on top of the live
// watch AND processWatcher's own periodic sync, was contributing to the
// in-session stutter without adding any real detection speed.
const SCAN_INTERVAL_MS = 60_000
let scanTimer = null

// Schema-bootstrap attempts this run: gameId → Set<appid> already tried, so a
// crack config declaring multiple dead appids can't loop manual_appid writes.
const bootstrapTried = new Map()

// ── Tiny helpers ─────────────────────────────────────────────────────────────

// Pure: text in whatever an emulator wrote. UTF-8 with a BOM made JSON.parse throw (0 unlocks),
// and a UTF-16 INI (some Windows-built emulators) read as UTF-8 matched nothing.
function decodeText(buf) {
  if (!buf) return null
  if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) return buf.subarray(2).toString('utf16le')
  if (buf.length >= 2 && buf[0] === 0xFE && buf[1] === 0xFF) {
    let b = Buffer.from(buf.subarray(2))
    if (b.length % 2) b = b.subarray(0, b.length - 1)
    return b.swap16().toString('utf16le')
  }
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) return buf.subarray(3).toString('utf8')
  // UTF-16 LE with no mark: ASCII text with a zero after every letter.
  if (buf.length >= 4 && buf[0] !== 0 && buf[1] === 0 && buf[2] !== 0 && buf[3] === 0) return buf.toString('utf16le')
  return buf.toString('utf8')
}

function safeRead(p) {
  try { return decodeText(fs.readFileSync(p)) } catch { return null }
}

function safeReadBuf(p) {
  try { return fs.readFileSync(p) } catch { return null }
}

function exists(p) {
  try { return fs.existsSync(p) } catch { return false }
}

// True while a game is playing (or launching). Gates the expensive directory
// walking — see collectCandidates and watchGame's deep scan.
function sessionActive() {
  try { return require('./processWatcher').isSessionActive() } catch { return false }
}

// ── CRC32 for SSE binary matching ────────────────────────────────────────────
// Inline standard CRC-32 (IEEE 802.3) — the previously-required `crc-32`
// package was never actually installed, which silently disabled ALL SmartSteamEmu
// binary parsing (require failed → null → zero matches). Zero-dependency now.
let _crcTable = null
function crc32hex(str) {
  if (!_crcTable) {
    _crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
      _crcTable[n] = c
    }
  }
  const bytes = Buffer.from(str, 'utf8')
  let crc = -1
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ _crcTable[(crc ^ bytes[i]) & 0xFF]
  }
  return ((crc ^ -1) >>> 0).toString(16).padStart(8, '0')
}

// ── Parsers ──────────────────────────────────────────────────────────────────

// Pure: an emulator's unlock time as unix seconds, 0 when it can't be one. Some write
// milliseconds, and CreamAPI cuts the last three digits off (7 left). A number no date can hold
// threw in toISOString and stopped the whole file's unlocks from being stored.
const TIME_FROM = 946684800, TIME_TO = 4102444800   // the years 2000 to 2100
function unixSeconds(value) {
  let n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return 0
  if (n > 1e12) n /= 1000
  else if (n >= 1e6 && n < 1e7) n *= 1000
  n = Math.floor(n)
  return n >= TIME_FROM && n <= TIME_TO ? n : 0
}

// Goldberg JSON:
//   { "ACH_NAME": { "earned": true, "earned_time": 1700000000 }, ... }
// Other builds name the same two facts their own way, as the INI ones do, and some write a list
// of { "name": ... } instead.
const JSON_FLAGS = ['earned', 'achieved', 'unlocked', 'haveachieved']
const JSON_TIMES = ['earned_time', 'unlocktime', 'unlock_time', 'haveachievedtime', 'timestamp', 'time']
function lowerKeys(info) {
  return info && typeof info === 'object' ? Object.fromEntries(Object.entries(info).map(([k, v]) => [k.toLowerCase(), v])) : {}
}
function parseGoldbergJson(text) {
  try {
    const data = JSON.parse(String(text).replace(/^\uFEFF/, ''))
    const out = []
    for (const [key, info] of Object.entries(data)) {
      const row = lowerKeys(info)
      const name = Array.isArray(data) ? row.name || row.apiname : key
      // The flag can be true (bool), 1, "1" or "true". The first one present decides.
      const flag = JSON_FLAGS.find(k => k in row)
      if (!name || !flag || !/^(1|true)$/i.test(String(row[flag]))) continue
      out.push({ name: String(name), unlocktime: parseInt(row[JSON_TIMES.find(k => Number(row[k]) > 0)]) || 0 })
    }
    return out
  } catch { return [] }
}

// CODEX / EMPRESS / ALI213 / SKIDROW / online-fix INI:
//   [ACH_NAME]
//   Achieved=1      (or HaveAchieved=1, Unlocked=1, State=1, State=0101, earned=1)
//   UnlockTime=1700000000   (or HaveAchievedTime=..., Time=...)
//
//   online-fix writes the boolean as the literal word `true`/`false` instead
//   of 1/0, and its timestamp key is `timestamp=` — e.g.:
//   [TROPHY_10]
//   achieved=true
//   timestamp=1782324898
//
//   RLD! writes the state and time as little-endian hex: State=01000000, Time=<8 hex digits>,
//   or 10 digits, the last two meaning nothing: State=0100000000.
//
// Layouts with one LINE per achievement (the key is its name), read by listSectionUnlocks:
//   Hoodlum / DARKSiDERS  [Achievements] NAME=1   [AchievementsUnlockTimes] NAME=1700000000
//   SKIDROW               [Achievements] NAME=1@<progress>@1700000000 (unlocked first, time last)
//   SKIDROW achieve.dat   [ACHIEVE_DATA] NAME=1
//   RUNE's Epic build     [Achievements] NAME = unlocked
//   3DM                   [State] NAME=0101       [Time] NAME=<8 hex digits, little-endian>
// The section names were skipped as meta before, so these files read as 0 unlocks.
const META_SECTIONS = new Set(['steamachievements', 'achievements', 'achievementsunlocktimes', 'achieve_data', 'state', 'time',
  'settings', 'gamesettings', 'steam', 'steam64', 'steamstats', 'stats'])

// Pure: [{ name, body }] per section of an INI.
function iniSections(text) {
  const out = []
  const parts = String(text || '').split(/^\s*\[([^\]]+)\]\s*$/m)
  for (let i = 1; i < parts.length; i += 2) {
    const name = parts[i]?.trim()
    if (name) out.push({ name, body: parts[i + 1] || '' })
  }
  return out
}
// Pure: the key=value lines of a section body, comments left out.
function iniLines(body) {
  const out = []
  for (const raw of String(body || '').split(/\r?\n|\r/)) {
    const line = raw.trim()
    if (!line || /^[;#]/.test(line)) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    out.push({ key: line.slice(0, eq).trim().replace(/^"|"$/g, ''), value: line.slice(eq + 1).trim() })
  }
  return out
}
// Pure: 8 or 10 hex digits, little-endian, as a number ("01000000" = 1; RLD!'s fifth byte means
// nothing). NaN otherwise.
function hexLE(value) {
  const v = String(value || '').trim()
  if (!/^[0-9a-f]{8}([0-9a-f]{2})?$/i.test(v)) return NaN
  return Buffer.from(v, 'hex').readUInt32LE(0)
}
// Keys in a list section that are never an achievement.
const LIST_NOT_NAMES = /^(count|version|appid|\d+)$/i

// Pure: the unlocks of the one-line-per-achievement layouts above.
function listSectionUnlocks(sections) {
  const find = (n) => sections.find(s => s.name.toLowerCase() === n)
  const out = []
  for (const list of [find('achievements'), find('achieve_data')].filter(Boolean)) {
    const times = new Map(iniLines(find('achievementsunlocktimes')?.body).map(l => [l.key, parseInt(l.value) || 0]))
    for (const { key, value } of iniLines(list.body)) {
      if (LIST_NOT_NAMES.test(key)) continue
      let unlocked = false, time = times.get(key) || 0
      if (/^(1|true|unlocked)$/i.test(value)) unlocked = true
      else if (/^1@/.test(value)) {                           // SKIDROW
        unlocked = true
        const last = value.split('@').pop()
        if (/^\d{9,10}$/.test(last)) time = time || parseInt(last)
      }
      if (unlocked) out.push({ name: key, unlocktime: time })
    }
  }
  const state = find('state')
  if (state) {                                                // 3DM
    const times = new Map(iniLines(find('time')?.body).map(l => [l.key, hexLE(l.value)]))
    for (const { key, value } of iniLines(state.body)) {
      if (LIST_NOT_NAMES.test(key) || value !== '0101') continue
      const t = times.get(key)
      out.push({ name: key, unlocktime: Number.isFinite(t) ? t : 0 })
    }
  }
  return out
}

// Pure: a counter at its target with no flag written (Achievement Watcher Next issue #225: CODEX's
// Gears 5 and RUNE's Death Stranding 2 write CurProgress=MaxProgress and no Achieved key; the
// second one counts in decimals and goes past the target, 80.43 of 80).
function progressDone(body) {
  const read = (key) => body.match(new RegExp(`^${key}\\s*=\\s*(\\d+(?:\\.\\d+)?)(?:\\s.*)?$`, 'im'))
  const cur = read('CurProgress'), max = read('MaxProgress')
  return !!(cur && max && Number(max[1]) > 0 && Number(cur[1]) >= Number(max[1]))
}
// Pure: an unlock time over 0 and no state key at all (RLD! without State, Steamworks Fix): the
// time is the unlock. A locked entry of those writes Time=0.
function timeOnly(body) {
  if (/^(State|AchievementState|CurProgress)\s*=/im.test(body)) return false
  return iniTime(body) > 0
}
// Pure: the unlock time of a section, whatever its emulator calls it. RLD!'s 10 hex digits are
// only read as hex when a letter proves it: ten plain digits are a date in seconds already.
function iniTime(body) {
  const m = body.match(/^(?:UnlockTime|unlock_time|TimeUnlocked|(?:Have)?HaveAchievedTime|earned_time|timestamp|Time)\s*=\s*([0-9a-f]+)(?:[.\s].*)?$/im)
  if (!m) return 0
  if (/^\d+$/.test(m[1])) return parseInt(m[1])
  return hexLE(m[1]) || 0
}

// RAZOR1911 (%APPDATA%\.1911\<appid>\achievement): one line per achievement,
// "<api name> <0|1> <unix seconds>" (Achievement Watcher Next, emuSave.js).
function parseRazorText(text) {
  const out = []
  for (const raw of String(text || '').split(/\r?\n|\r/)) {
    const m = raw.trim().match(/^(\S+)\s+([01])\s+(\d+)$/)
    if (m && m[2] === '1') out.push({ name: m[1], unlocktime: parseInt(m[3]) || 0 })
  }
  return out
}

function parseCodexIni(text) {
  const sections = iniSections(text)
  const out = listSectionUnlocks(sections)
  for (const { name, body } of sections) {
    // Skip meta-sections
    const lower = name.toLowerCase()
    if (META_SECTIONS.has(lower)) continue

    // RLD!: State and Time in little-endian hex, State=01000000 is unlocked.
    const rldState = body.match(/^State\s*=\s*([0-9a-f]{8}(?:[0-9a-f]{2})?)\s*$/im)
    if (rldState) {
      if (hexLE(rldState[1]) !== 1) continue
      const t = hexLE(body.match(/^Time\s*=\s*(\S+)/im)?.[1])
      out.push({ name, unlocktime: Number.isFinite(t) ? t : 0 })
      continue
    }

    // An EXPLICIT boolean key decides alone when present — the fallback
    // heuristics below must never override "Achieved=0". Without this, a
    // section like [ACH_KILL_100] Achieved=0 / CurProgress=12 fabricated a
    // permanent unlock (with a toast and XP) the moment a progress counter's
    // value merely STARTED with a 1 — the old patterns were unanchored, so
    // CurProgress=1, 12, 150, 1000 all "matched".
    // Trailing content after the value (a hand-added ` ; comment`) is allowed,
    // but only across a whitespace boundary — `Achieved=10` still reads as the
    // value "10" (locked), never as "1" plus junk.
    const explicit = body.match(/^(Achieved|HaveAchieved|Unlocked|earned)\s*=\s*(\S+)(?:\s.*)?$/im)
    let achieved
    if (explicit) {
      achieved = /^(1|true)$/i.test(explicit[2])
    } else {
      // No explicit flag — heuristics for emulators that only write a state
      // value, every pattern anchored to the EXACT value.
      achieved =
        /^State\s*=\s*0101(?:\s.*)?$/im.test(body)            ||   // ALI213 hex state
        /^State\s*=\s*1(?:\s.*)?$/im.test(body)               ||   // Generic
        /^CurProgress\s*=\s*1(?:\s.*)?$/im.test(body)         ||   // RUNE (boolean progress)
        /^AchievementState\s*=\s*1(?:\s.*)?$/im.test(body)    ||   // RUNE alt
        progressDone(body)                                     ||   // CODEX Gears 5, RUNE Death Stranding 2
        timeOnly(body)                                              // RLD! / Steamworks Fix: a time and no state
    }

    if (!achieved) continue

    out.push({ name, unlocktime: iniTime(body) })
  }
  // A name found twice (a list and a section) counts once, with the earliest real time.
  const byName = new Map()
  for (const u of out) {
    const had = byName.get(u.name)
    if (!had || (u.unlocktime && (!had.unlocktime || u.unlocktime < had.unlocktime))) byName.set(u.name, u)
  }
  return [...byName.values()]
}

// Pure: how many achievement RECORDS an emulator's INI holds, locked or not. A file can parse to
// 0 unlocks for three different reasons, and only one of them is a format KoZo can't read:
// it holds only the header (RUNE starts at "[SteamAchievements] Count=0"), every record is locked
// (a list filled in by KoZo or Achievement Watcher), or it isn't an achievement file at all
// (RUNE's stats.ini, which the game rewrites as you play). Diagnose said "KoZo can't read this
// emulator's achievement file yet" for a RUNE game whose achievements.ini was empty and whose
// stats.ini had changed.
const RECORD_KEY = /^(Achieved|HaveAchieved|Unlocked|earned|achieved|AchievementState|UnlockTime|HaveAchievedTime)\s*=/im
function iniAchievementRecords(text) {
  const sections = iniSections(text)
  let n = 0
  for (const { name, body } of sections) {
    const lower = name.toLowerCase()
    if (lower === 'achievements' || lower === 'achieve_data' || lower === 'state') n += iniLines(body).filter(l => !LIST_NOT_NAMES.test(l.key)).length
    else if (!META_SECTIONS.has(lower) && (RECORD_KEY.test(body) || /^State\s*=/im.test(body))) n++
  }
  return n
}

// Pure: a file that holds only a header and no achievement entries, e.g. RUNE's
// "[SteamAchievements] Count=0" before its first unlock.
function holdsNoEntries(text) {
  const t = String(text || '').trim()
  if (!t || t === '{}' || t === '[]') return true
  // JSON with something in it. Not an INI "[Section]", which also starts with "[".
  if (/^(\{|\[\s*[{["\d])/.test(t)) return false
  const lines = t.split(/\r?\n|\r/).map(l => l.trim()).filter(l => l && !/^[;#]/.test(l))
  return lines.every(l => /^\[((steam)?achievements|achieve_data)\]$/i.test(l) || /^count\s*=/i.test(l))
}

// ── RUNE: an empty achievement list ──────────────────────────────────────────
// RUNE only writes a section once something unlocks, so its achievements.ini starts as
// "[SteamAchievements] Count=0". Most games go on and unlock normally, but some (Unreal games
// above all: NINJA GAIDEN 2 Black, Hellraiser Revival, SILENT HILL 2, The Last of Us Part II)
// read the list first, find it empty, and never call SetAchievement: hours of play, not one
// unlock saved. Traced and fixed by Achievement Watcher Next (Shirowwww/Achievement-Watcher-Next
// issue #246, checked again by a second player): with every achievement written in as locked,
// RUNE keeps the list and saves each unlock. KoZo does the same by itself, only while the game is
// closed (RUNE writes the file again when the game exits), and keeps the old file beside it
// (achievements.ini.kozo-backup). A list that holds only some of them loses the rest the same way
// (issue #278 there), so the missing ones are added to it; what it holds stays as it is, letter
// for letter, unlocks included.
// Pure: { text, added } in RUNE's own layout, `names` in the achievement list's own order (a game
// can ask RUNE for achievement number N, and RUNE answers with entry N of the index). null when
// nothing is missing, or when the file's names aren't this game's.
function runeListPlan(text, names) {
  const list = [...new Set((names || []).map(n => String(n || '').trim()).filter(n => n && !/[\[\]=\r\n]/.test(n)))]
  if (!list.length) return null
  let kept = '', have = []
  if (!holdsNoEntries(text)) {
    // Everything but the index, which is written again at the end.
    const blocks = String(text).split(/^(?=[ \t]*\[[^\]\r\n]*\][ \t]*\r?$)/m)
    const nameOf = (b) => (b.match(/^[ \t]*\[([^\]\r\n]*)\]/) || [])[1]?.trim()
    const others = blocks.filter(b => nameOf(b)?.toLowerCase() !== 'steamachievements')
    kept = others.join('').trimEnd()
    have = others.map(nameOf).filter(Boolean)
    const known = new Set(list.map(n => n.toLowerCase()))
    if (!have.some(n => known.has(n.toLowerCase()))) return null
  }
  // RUNE matches names letter for letter, so one it already holds keeps its own spelling.
  const spelled = new Map(have.map(n => [n.toLowerCase(), n]))
  const added = list.filter(n => !spelled.has(n.toLowerCase()))
  if (!added.length) return null
  const order = [...new Set([...list.map(n => spelled.get(n.toLowerCase()) || n), ...have])]
  const parts = added.map(n => `[${n}]\r\nAchieved=0\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=0\r\n`)
  const index = order.map((n, i) => `${String(i).padStart(5, '0')}=${n}`).join('\r\n')
  return {
    text: `${kept ? `${kept}\r\n\r\n` : ''}${parts.join('\r\n')}\r\n[SteamAchievements]\r\n${index}\r\nCount=${order.length}\r\n`,
    added: added.length,
  }
}

function gameRunning(gameId) {
  try {
    const pw = require('./processWatcher')
    return pw.getActiveSessions().has(gameId) || pw.getDetectingGames().has(gameId)
  } catch { return false }
}

// RUNE's achievements.ini files for a game: the ones that exist, and when the game's own
// steam_emu.ini says RUNE and none exists yet, the one RUNE will make.
function runeFiles(game) {
  // collectCandidates adds the app ids the emulator's own config names, without walking folders.
  const files = collectCandidates(game, true, false).unique
    .filter(c => c.source === 'RUNE' && /achievements\.ini$/i.test(c.path) && exists(c.path)).map(c => c.path)
  if (!files.length && game.install_path && detectEmulator(game.install_path) === 'RUNE') {
    const id = readEmuConfigAppIds(game.install_path)[0] || game.steam_app_id || game.manual_appid
    if (id) files.push(path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Documents', 'Steam', 'RUNE', String(id), 'achievements.ini'))
  }
  return [...new Set(files)]
}

// Fill in what RUNE's list is missing. Returns { filled: [{ path, count }], skipped }.
const runeFillFailed = new Set()
function fillRuneList(gameId) {
  const game = require('../db/queries/games').getGame(gameId)
  if (!game) return { filled: [], skipped: 'no-game' }
  if (gameRunning(gameId)) return { filled: [], skipped: 'running' }
  // By id: the order the list came in, not the page's (unlocked first, then the rarest).
  const names = require('../db/queries/achievements').listAchievementsForGame(gameId).sort((a, b) => a.id - b.id).map(a => a.steam_api_name).filter(Boolean)
  if (!names.length) return { filled: [], skipped: 'no-list' }
  const filled = []
  for (const file of runeFiles(game)) {
    if (runeFillFailed.has(file.toLowerCase())) continue
    let buf = null
    try { buf = fs.readFileSync(file) } catch {}
    const plan = runeListPlan(buf ? decodeText(buf) : '', names)
    if (!plan) continue
    const next = plan.text
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const backup = file + '.kozo-backup'
      if (buf && !exists(backup)) fs.writeFileSync(backup, buf)
      // The same text encoding as before: a UTF-16 file stays UTF-16.
      const utf16 = buf && buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE
      // Whole or not at all: the file can hold real unlocks.
      const tmp = file + '.kozo-new'
      fs.writeFileSync(tmp, utf16 ? Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(next, 'utf16le')]) : next)
      fs.renameSync(tmp, file)
      filled.push({ path: file, count: plan.added })
      logger.info(`crackWatcher: filled in RUNE's achievement list for "${game.name}" (${plan.added} locked added)`, { file })
    } catch (e) {
      runeFillFailed.add(file.toLowerCase())
      logger.warn(`crackWatcher: could not fill in RUNE's achievement list for "${game.name}"`, { file, message: e.message })
    }
  }
  return { filled, skipped: null }
}

// TENOKE (tenoke.ini beside the game) saves in SteamData\user_stats.ini beside the
// game. The format, from the format strings in its own steam_api64.dll:
//   [ACHIEVEMENTS]
//   "q_Caverns_Boss_1" = {unlocked = true, time = 1762620000}
//   [STATS]
//   "kills" = 12.000000
function parseTenokeIni(text) {
  const out = []
  let inAch = false
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim()
    const sec = line.match(/^\[([^\]]+)\]$/)
    if (sec) { inAch = sec[1].trim().toUpperCase() === 'ACHIEVEMENTS'; continue }
    if (!inAch || !line || line.startsWith(';') || line.startsWith('#')) continue
    const m = line.match(/^"?([^"=]+?)"?\s*=\s*\{(.*)\}\s*$/)
    if (!m) continue
    if (!/\bunlocked\s*=\s*(true|1)\b/i.test(m[2])) continue
    const t = m[2].match(/\btime\s*=\s*(\d+)/i)
    out.push({ name: m[1].trim(), unlocktime: t ? parseInt(t[1]) : 0 })
  }
  return out
}

// SmartSteamEmu binary (stats.bin):
//   4-byte header: int32LE = entry count
//   Each entry: 24 bytes
//     [0..3]  = CRC32 of API name (reversed bytes → hex)
//     [8..11] = unlock time (int32LE)
//     [20..23]= value: 0 or 1 = achievement; >1 = stat (skip)
//
// We match the stored CRC against crc32(schemaName) for every achievement.
function parseSseBinary(buf, schemaNames) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return []
    const count = buf.readInt32LE(0)
    const data  = buf.slice(4)
    const CHUNK = 24
    if (data.length !== count * CHUNK) return []  // sanity check

    // Pre-compute schema CRC lookup map
    const crcMap = {}     // hex → apiname
    for (const name of schemaNames) {
      const h = crc32hex(name)
      if (h) crcMap[h] = name
    }

    const out = []
    for (let i = 0; i < count; i++) {
      const chunk = data.slice(i * CHUNK, (i + 1) * CHUNK)
      const value = chunk.readInt32LE(20)
      if (value > 1) continue   // stat, not an achievement

      const crcBytes = chunk.slice(0, 4).reverse().toString('hex')
      const apiName  = crcMap[crcBytes]
      if (!apiName) continue

      const unlocktime = chunk.readInt32LE(8)
      if (value === 1) {
        out.push({ name: apiName, unlocktime })
      }
    }
    return out
  } catch { return [] }
}

// GSE (gse_fork, from its 2026-12-26 build) saves unlocks the way Steam does, in
// <saves>\<appid>\UserGameStats_<account>_<appid>.bin, and a release can turn its achievements.json
// off (no_write_user_achievements_json), so this can be the only file there is. It holds a stat's
// number and a bit per achievement; the names come from the emulator's own list
// (steam_settings\achievements.json with _group and _bit) or from a Steam schema file.
const GSE_BIN = /^usergamestats_\d+_(\d+)\.bin$/i
const GSE_SCHEMA = /^usergamestatsschema_\d+\.bin$/i

// Pure: the unlocks in that file. `list` is the emulator's achievement list, `schema` a parsed
// Steam schema; whichever names a bit is used.
function gseBinUnlocks(buf, { list = null, schema = null } = {}) {
  const kv = require('./binaryKV')
  const stats = kv.parseBinaryKV(buf)
  if (!stats) return []
  const values = kv.extractStatValues(stats), times = kv.extractAchievementTimes(stats)
  const bits = kv.extractAchievementBits(schema)
  for (const row of Array.isArray(list) ? list : []) {
    if (!row || typeof row !== 'object' || !row.name || row._group == null || row._bit == null || row._bit === '') continue
    bits.push({ statId: String(row._group), bit: Number(row._bit), apiName: String(row.name) })
  }
  const out = new Map()
  for (const { statId, bit, apiName } of bits) {
    if (out.has(apiName) || !Number.isInteger(bit) || bit < 0 || bit > 31) continue
    if (typeof values[statId] !== 'number' || ((values[statId] >>> bit) & 1) !== 1) continue
    out.set(apiName, { name: apiName, unlocktime: times[statId]?.[String(bit)] || 0 })
  }
  return [...out.values()]
}

// That file read for one game: the names from the settings beside the emulator, else from the
// schema Steam keeps for the same app id.
function readGseBin(file, installPath) {
  const buf = safeReadBuf(file)
  const id = (path.basename(file).match(GSE_BIN) || [])[1]
  if (!buf || !id) return []
  const { parseBinaryKV } = require('./binaryKV')
  for (const root of installPath && exists(installPath) ? configRoots(installPath) : []) {
    const ss = path.join(root, 'steam_settings')
    if (!exists(ss)) continue
    let list = null
    try { list = JSON.parse(safeRead(path.join(ss, 'achievements.json'))) } catch {}
    const unlocks = gseBinUnlocks(buf, { list, schema: parseBinaryKV(safeReadBuf(path.join(ss, `UserGameStatsSchema_${id}.bin`))) })
    if (unlocks.length) return unlocks
  }
  const steam = require('./steamStatsWatcher').getSteamPath()
  return steam ? gseBinUnlocks(buf, { schema: parseBinaryKV(safeReadBuf(path.join(steam, 'appcache', 'stats', `UserGameStatsSchema_${id}.bin`))) }) : []
}

// ── Path builder ─────────────────────────────────────────────────────────────

// My Documents (registry-resolved — handles OneDrive redirection), memoized so
// the reg query doesn't run on every scan.
let _myDocs = null
function myDocsDir() {
  if (_myDocs) return _myDocs
  const home = os.homedir()
  // Windows' own answer for Documents (redirection included), with no reg.exe to start:
  // that spawn blocked KoZo's start for about 40 ms. The registry read stays as the
  // fallback where Electron's app isn't available (worker threads).
  try {
    const docs = require('electron').app?.getPath?.('documents')
    if (docs) { _myDocs = docs; return _myDocs }
  } catch {}
  try {
    const { execSync } = require('child_process')
    const reg = execSync(
      'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders" /v Personal',
      // timeout: this now also runs on the startup path (main.js cache warm) —
      // a reg.exe hung by an AV interlock must fall through to the Documents
      // default, never freeze boot.
      { encoding: 'utf8', stdio: 'pipe', timeout: 3000 }
    )
    const m = reg.match(/Personal\s+REG_EXPAND_SZ\s+(.+)/i)
    if (m) _myDocs = m[1].trim().replace(/%USERPROFILE%/i, home)
  } catch {}
  if (!_myDocs) _myDocs = path.join(home, 'Documents')
  return _myDocs
}

// Folders inside `dir` (names only), kept a minute: the generic emulator roots below list
// %PUBLIC%\Documents\Steam and %ProgramData%\Steam on every scan.
const _subdirs = new Map()
function subdirs(dir) {
  const hit = _subdirs.get(dir)
  if (hit && Date.now() - hit.at < 60_000) return hit.names
  let names = []
  try { names = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).slice(0, 60) } catch {}
  _subdirs.set(dir, { at: Date.now(), names })
  return names
}

// Pure: the save folders a Goldberg / GSE (gbe_fork) build was told to use instead of the default
// %APPDATA%\GSE Saves, read from its own settings (Achievement Watcher and Playnite both scan
// fixed folders only, so a release that moves its saves loses every achievement there):
//   steam_settings\configs.user.ini [user::saves] saves_folder_name = a folder in %APPDATA%
//   steam_settings\configs.user.ini [user::saves] local_save_path   = relative to the dll's folder
//   classic Goldberg local_save.txt (beside the dll or in steam_settings): its text is that path,
//   empty means "SAVE".
// Each base holds <appid>\achievements.json.
function goldbergSaveBases({ userIni = '', localSaveTxt = null } = {}, dllDir, appdata) {
  const get = (k) => (String(userIni || '').match(new RegExp(`^[ \\t]*${k}[ \\t]*=[ \\t]*(.*?)[ \\t]*$`, 'im')) || [])[1] || ''
  const out = []
  const name = get('saves_folder_name').replace(/^["']|["']$/g, '')
  if (name && appdata) out.push(path.join(appdata, name))
  const local = get('local_save_path').replace(/^["']|["']$/g, '')
  if (local && dllDir) out.push(path.resolve(dllDir, local))
  if (localSaveTxt != null && dllDir) out.push(path.resolve(dllDir, String(localSaveTxt).trim() || 'SAVE'))
  return [...new Set(out)]
}

function buildCandidates(game) {
  const home    = os.homedir()
  const appdata = process.env.APPDATA       || path.join(home, 'AppData', 'Roaming')
  const local   = process.env.LOCALAPPDATA  || path.join(home, 'AppData', 'Local')
  const pub     = process.env.PUBLIC        || 'C:\\Users\\Public'
  const progdata= process.env.PROGRAMDATA   || 'C:\\ProgramData'
  const mydocs  = myDocsDir()

  // Unzipped/cracked games without a detected steam_app_id fall back to the
  // name-matched manual_appid — emulator folders are keyed by that same appid.
  const id  = String(game.steam_app_id || game.manual_appid || 0)
  const ip  = game.install_path || ''
  const cands = []

  const add = (filePath, parse, source) =>
    cands.push({ path: filePath, parse, source })

  const J = parseGoldbergJson
  const I = parseCodexIni

  // ── 1. Goldberg SteamEmu — AppData\Roaming ─────────────────────────────
  add(path.join(appdata, 'Goldberg SteamEmu Saves', id, 'achievements.json'), J, 'Goldberg')
  add(path.join(appdata, 'GSE Saves', id, 'achievements.json'),               J, 'Goldberg')
  add(path.join(appdata, 'Steam', id, 'achievements.json'),                   J, 'Goldberg')
  add(path.join(local,   'Goldberg SteamEmu Saves', id, 'achievements.json'), J, 'Goldberg')

  // ── 2. CODEX ─────────────────────────────────────────────────────────────
  add(path.join(pub, 'Documents', 'Steam', 'CODEX', id, 'achievements.ini'),  I, 'CODEX')
  add(path.join(appdata, 'Steam', 'CODEX', id, 'achievements.ini'),           I, 'CODEX')
  add(path.join(appdata, 'Steam', 'CODEX', id, 'stats', 'achievements.ini'),  I, 'CODEX')

  // ── 3. EMPRESS ───────────────────────────────────────────────────────────
  add(path.join(pub, 'Documents', 'EMPRESS', id, 'achievements.ini'),                   I, 'EMPRESS')
  add(path.join(pub, 'Documents', 'EMPRESS', id, 'remote', id, 'achievements.ini'),     I, 'EMPRESS')
  add(path.join(appdata, 'EMPRESS', id, 'achievements.ini'),                            I, 'EMPRESS')
  add(path.join(appdata, 'EMPRESS', id, 'remote', id, 'achievements.ini'),              I, 'EMPRESS')
  // EMPRESS saves achievements.json (Goldberg's layout) in the same folders (Achievement Watcher
  // Next's save roots), also with no app id folder in front of remote.
  add(path.join(pub, 'Documents', 'EMPRESS', id, 'remote', id, 'achievements.json'),    J, 'EMPRESS')
  add(path.join(pub, 'Documents', 'EMPRESS', 'remote', id, 'achievements.json'),        J, 'EMPRESS')
  add(path.join(appdata, 'EMPRESS', id, 'remote', id, 'achievements.json'),             J, 'EMPRESS')
  add(path.join(appdata, 'EMPRESS', 'remote', id, 'achievements.json'),                 J, 'EMPRESS')

  // ── 4. SmartSteamEmu (SSE) — binary stats.bin ────────────────────────────
  // Parsed differently — defer to scanGameSse below
  cands.push({ path: path.join(appdata, 'SmartSteamEmu', id, 'stats.bin'), parse: 'sse', source: 'SSE' })
  add(path.join(appdata, 'SmartSteamEmu', id, 'achievements.ini'),                      I, 'SSE')
  // Some builds keep both in a User folder (Hydra's list, read 2026-12-27).
  cands.push({ path: path.join(appdata, 'SmartSteamEmu', id, 'User', 'stats.bin'), parse: 'sse', source: 'SSE' })
  add(path.join(appdata, 'SmartSteamEmu', id, 'User', 'Achievements.ini'),              I, 'SSE')

  // ── 5. SKIDROW ───────────────────────────────────────────────────────────
  add(path.join(local, 'SKIDROW', id, 'achievements.ini'),                     I, 'SKIDROW')
  add(path.join(mydocs, 'SkidRow', id, 'achievements.ini'),                    I, 'SKIDROW')
  // achieve.dat and ALI213's Achievements.Bin below are INI text under another name.
  add(path.join(local, 'SKIDROW', id, 'achieve.dat'),                          I, 'SKIDROW')
  add(path.join(mydocs, 'SkidRow', id, 'achieve.dat'),                         I, 'SKIDROW')
  add(path.join(pub, 'Documents', 'Steam', 'SKIDROW', id, 'achievements.ini'), I, 'SKIDROW')
  for (const base of [path.join(mydocs, 'SkidRow'), path.join(mydocs, 'Player'), path.join(local, 'SKIDROW')]) {
    add(path.join(base, id, 'SteamEmu', 'UserStats', 'achiev.ini'),            I, 'SKIDROW')
  }

  // ── 6. CreamAPI ──────────────────────────────────────────────────────────
  add(path.join(appdata, 'CreamAPI', id, 'achievements.ini'),                                I, 'CreamAPI')
  add(path.join(appdata, 'CreamAPI', id, 'stats', 'CreamAPI.Achievements.cfg'),              I, 'CreamAPI')

  // ── 7. Reloaded / 3DM / RLD! ─────────────────────────────────────────────
  add(path.join(progdata, 'Steam', id, 'achievements.ini'),                    I, 'Reloaded')
  add(path.join(pub, 'Documents', 'RLD!', id, 'achievements.ini'),             I, 'RLD!')
  add(path.join(progdata, 'RLD!', id, 'achievements.ini'),                     I, 'RLD!')
  add(path.join(appdata, 'RLE', id, 'achievements.ini'),                       I, 'RLE')
  add(path.join(pub, 'Documents', 'Steam', 'RUNE',  id, 'achievements.ini'),   I, 'RUNE')
  add(path.join(pub, 'Documents', 'Steam', 'PLAZA', id, 'achievements.ini'),   I, 'PLAZA')

  // ── 8. ALI213 ─────────────────────────────────────────────────────────────
  add(path.join(local, 'Ali213', id, 'Stats', 'achievements.ini'),             I, 'ALI213')

  // ── 9. online-fix ─────────────────────────────────────────────────────────
  add(path.join(appdata, 'OnlineFix', id, 'achievements.json'),                J, 'online-fix')
  add(path.join(pub, 'Documents', 'OnlineFix', id, 'achievements.json'),       J, 'online-fix')
  // Real-world online-fix layout: an INI at Stats\Achievements.ini, one
  // per-achievement section (`[TROPHY_10]`) with `achieved=true`/`timestamp=`
  // — see parseCodexIni. Also put its Stats dir on our radar directly (rather
  // than relying only on a previously-discovered crack_dir) so detection and
  // the live chokidar watch work from the very first scan.
  add(path.join(pub, 'Documents', 'OnlineFix', id, 'Stats', 'Achievements.ini'), I, 'online-fix')
  add(path.join(appdata, 'OnlineFix', id, 'Stats', 'Achievements.ini'),          I, 'online-fix')
  add(path.join(pub, 'Documents', 'OnlineFix', id, 'achievements.ini'),           I, 'online-fix')

  // ── 9a. RAZOR1911 ─────────────────────────────────────────────────────────
  add(path.join(appdata, '.1911', id, 'achievement'),                             parseRazorText, 'RAZOR1911')

  // EA games through anadius' emulator: a watcher writes them down under the Steam app id.
  add(path.join(local, 'anadius', 'LSX emu', 'achievement_watcher', id, 'achievements.ini'), I, 'EA')

  // ── 9b. Any release group, not only the names above ──────────────────────
  // CODEX-style emulators write %PUBLIC%\Documents\Steam\<group>\<appid> and %ProgramData%\
  // Steam\<group>\<appid> (CODEX, RUNE, PLAZA, CPY, RLD!, 3DM, and groups that came later):
  // Achievement Watcher scans every folder there, so a new group's name is never needed.
  // Also %APPDATA%\Steam\<group>\<appid> (RUNE and RLD! save there too, Achievement Watcher Next's save
  // roots), and RLD!'s own file name, achiev.ini.
  for (const [base, extra] of [[path.join(pub, 'Documents', 'Steam'), []], [path.join(progdata, 'Steam'), ['stats']], [path.join(appdata, 'Steam'), []]]) {
    // A folder named by digits is an app id itself (the Reloaded layout above), not a group.
    for (const group of subdirs(base).filter(n => !/^\d+$/.test(n))) {
      add(path.join(base, group, id, 'achievements.ini'), I, group)
      add(path.join(base, group, id, 'achiev.ini'), I, group)
      add(path.join(base, group, id, 'Achievements.Bin'), I, group)
      for (const sub of extra) add(path.join(base, group, id, sub, 'achievements.ini'), I, group)
    }
  }

  // ── 10. In-game install folder (various layouts) ──────────────────────────
  if (ip) {
    // Goldberg local save mode — some repacks configure saves inside game folder
    add(path.join(ip, id, 'achievements.json'),                                J, 'Goldberg')
    add(path.join(ip, 'local_save', id, 'achievements.json'),                  J, 'Goldberg')
    add(path.join(ip, 'local_save', id, 'stats', 'achievements.json'),         J, 'Goldberg')
    // Goldberg inside game folder. NOTE: steam_settings\achievements.json is
    // deliberately NOT a candidate — that's the achievement DEFINITIONS file
    // (the one "Enable achievement tracking" writes), never a save file.
    add(path.join(ip, 'Goldberg SteamEmu Saves', id, 'achievements.json'),     J, 'Goldberg')
    add(path.join(ip, 'GSE Saves', id, 'achievements.json'),                   J, 'Goldberg')
    add(path.join(ip, 'steam_emu', 'saves', 'achievements.json'),              J, 'Goldberg')
    add(path.join(ip, 'steam_api', 'achievements.json'),                       J, 'Goldberg')
    // online-fix inside game
    add(path.join(ip, 'OnlineFix', 'achievements.json'),                       J, 'online-fix')
    add(path.join(ip, 'online-fix.me', 'achievements.json'),                   J, 'online-fix')
    // CODEX/INI inside game
    add(path.join(ip, 'achievements.ini'),                                     I, 'CODEX')
    add(path.join(ip, 'steam_api', 'achievements.ini'),                        I, 'CODEX')
    add(path.join(ip, 'steam_emu', 'stats', 'achievements.ini'),               I, 'CODEX')
    add(path.join(ip, 'Profile', id, 'achievements.ini'),                      I, 'CODEX')
    // EMPRESS in-game subfolder
    add(path.join(ip, 'EMPRESS', 'remote', id, 'achievements.ini'),            I, 'EMPRESS')
    // SKIDROW / RLD in-game
    add(path.join(ip, 'RUNE', id, 'achievements.ini'),                         I, 'RUNE')
    // DARKSiDERS / Hoodlum / Skidrow keep their stats in a SteamEmu folder
    // beside the exe rather than under a user directory.
    add(path.join(ip, 'SteamEmu', 'UserStats', 'achievements.ini'),            I, 'SteamEmu')
    add(path.join(ip, 'SteamEmu', 'achievements.ini'),                         I, 'SteamEmu')
    add(path.join(ip, 'SteamEmu', 'UserStats', 'achiev.ini'),                  I, 'SteamEmu')
    add(path.join(ip, 'UserStats', 'achievements.ini'),                        I, 'SteamEmu')
    // ALI213 writes Profile\<player name>\Stats; the unnamed variant is the common one. The
    // folder sits at the game's top even when the program is further down.
    const tops = [...new Set([ip, gameTopDir(ip)].filter(Boolean))]
    for (const top of tops) {
      const profile = path.join(top, 'Profile')
      for (const stats of [path.join(profile, 'Stats'), ...subdirs(profile).filter(n => !/^stats$/i.test(n)).map(n => path.join(profile, n, 'Stats'))]) {
        add(path.join(stats, 'achievements.ini'),                              I, 'ALI213')
        add(path.join(stats, 'Achievements.Bin'),                              I, 'ALI213')
      }
      // SteamFix (FreeTP): a section per unlocked achievement, holding only its time.
      add(path.join(top, 'FreeTP', 'UserData', 'Achievements.ini'),            I, 'SteamFix')
    }
    add(path.join(ip, 'ALI213', 'Profile', 'Stats', 'achievements.ini'),       I, 'ALI213')
    // Hoodlum profile layout
    add(path.join(ip, 'Profile', 'VALVE', 'Stats', 'achievements.ini'),        I, 'Hoodlum')
    // SSE inside game
    cands.push({ path: path.join(ip, 'SmartSteamEmu', 'stats.bin'), parse: 'sse', source: 'SSE' })
    // TENOKE: SteamData beside the game, also when the game sits one folder down.
    add(path.join(ip, 'SteamData', 'user_stats.ini'),                         parseTenokeIni, 'TENOKE')
    for (const dir of tenokeDirs(ip)) {
      if (dir !== ip) add(path.join(dir, 'SteamData', 'user_stats.ini'),       parseTenokeIni, 'TENOKE')
    }
    // Goldberg / GSE told by its own settings to save somewhere else (goldbergSaveBases).
    for (const root of exists(ip) ? configRoots(ip) : []) {
      const ss = path.join(root, 'steam_settings')
      const txt = [path.join(ss, 'local_save.txt'), path.join(root, 'local_save.txt')].find(exists)
      const userIni = safeRead(path.join(ss, 'configs.user.ini'))
      if (!txt && !userIni) continue
      const bases = goldbergSaveBases({ userIni: userIni || '', localSaveTxt: txt ? (safeRead(txt) || '') : null }, root, appdata)
      for (const b of bases) add(path.join(b, id, 'achievements.json'), J, 'Goldberg')
    }
  }

  // GSE's Steam-format file sits beside its achievements.json, or alone (gseBinUnlocks).
  for (const c of cands.filter(c => c.source === 'Goldberg' && path.basename(path.dirname(c.path)) === id)) {
    const dir = path.dirname(c.path)
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    for (const n of names) if ((n.match(GSE_BIN) || [])[1] === id) cands.push({ path: path.join(dir, n), parse: 'gse-bin', source: 'Goldberg' })
  }

  // The same file can come from two rules (a named group and the any-group scan): read once.
  const seen = new Set()
  return cands.filter(c => { const k = String(c.path).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
}

// ── Emulator config detection ────────────────────────────────────────────────
// Cracks ship their own appid config; when it differs from the appid KoZo
// stored (common with repacks) every fixed candidate path points at the wrong
// emulator folder. Read every appid the install folder declares.

// The install root + one level of subdirs — repacks often keep the emu config
// beside the exe in Bin/ (or Retail/, Game/, …) rather than at the root.
function configRoots(installPath) {
  if (!installPath) return []
  const roots = []
  const add = (d) => { if (d && !roots.some(r => r.toLowerCase() === d.toLowerCase())) roots.push(d) }
  const withChildren = (dir) => {
    add(dir)
    try {
      let n = 0
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory() && !SKIP_DIRS.has(ent.name.toLowerCase())) { add(path.join(dir, ent.name)); if (++n > 25) break }
      }
    } catch {}
  }
  withChildren(installPath)
  // An Unreal game is stored by its exe's folder (Khazan: BBQ\Binaries\Win64), but a repack
  // can keep the emulator where Unreal loads Steam from: Engine\Binaries\ThirdParty\Steamworks
  // \<version>\Win64 under the game's top folder (with steam_settings beside it). KoZo said
  // "No Steam emulator found" for Khazan while GSE was running there.
  const top = gameTopDir(installPath)
  if (top.toLowerCase() !== installPath.toLowerCase()) withChildren(top)
  for (const d of steamworksDirs(top)) add(d)
  // Unity loads Steam from <Game>_Data\Plugins\x86_64 (or x86), so an emulator replacing it,
  // and its steam_settings or steam_emu.ini, sits there.
  for (const dir of [installPath, top]) {
    for (const name of subdirs(dir)) {
      if (!/_Data$/i.test(name)) continue
      for (const sub of ['Plugins', path.join('Plugins', 'x86_64'), path.join('Plugins', 'x86')]) {
        const d = path.join(dir, name, sub)
        if (exists(d)) add(d)
      }
    }
  }
  return roots
}

// The game's own top folder: past Unreal's <Project>\Binaries\<platform> to the folder holding
// the project (and Engine, when it sits beside the project). Never past a drive's root.
function gameTopDir(installPath) {
  let dir = path.resolve(String(installPath || ''))
  const parent = (d) => { const p = path.dirname(d); return p === d ? d : p }
  if (/^(win64|win32|wingdk|winx64)$/i.test(path.basename(dir)) && /^binaries$/i.test(path.basename(parent(dir)))) {
    const project = parent(parent(dir))
    const up = parent(project)
    dir = up !== project && exists(path.join(up, 'Engine')) ? up : project
  }
  return dir
}

// Unreal's Steamworks folders (Engine\Binaries\ThirdParty\Steamworks\Steamv157\Win64 ...).
function steamworksDirs(top) {
  const base = path.join(top, 'Engine', 'Binaries', 'ThirdParty', 'Steamworks')
  const out = []
  for (const v of subdirs(base)) {
    for (const plat of ['Win64', 'Win32']) {
      const d = path.join(base, v, plat)
      if (exists(d)) out.push(d)
    }
  }
  return out
}

// The folders that hold a tenoke.ini: the install folder or one level down.
function tenokeDirs(installPath) {
  if (!installPath || !exists(installPath)) return []
  return configRoots(installPath).filter(r => exists(path.join(r, 'tenoke.ini')))
}

function readEmuConfigAppIds(installPath) {
  const ids = new Set()
  if (!installPath || !exists(installPath)) return []

  const tryTxt = (p) => {
    const raw = safeRead(p)
    if (raw && /^\d+$/.test(raw.trim())) ids.add(raw.trim())
  }
  const tryIni = (p) => {
    const raw = safeRead(p)
    const m = raw && raw.match(/^\s*AppId\s*=\s*(\d+)/im)
    if (m) ids.add(m[1])
  }

  for (const root of configRoots(installPath)) {
    tryTxt(path.join(root, 'steam_appid.txt'))
    tryTxt(path.join(root, 'appid.txt'))
    tryTxt(path.join(root, 'steam_settings', 'steam_appid.txt'))
    tryIni(path.join(root, 'steam_emu.ini'))       // CODEX / RUNE / PLAZA family
    tryIni(path.join(root, 'OnlineFix.ini'))
    tryIni(path.join(root, 'SmartSteamEmu.ini'))
    tryIni(path.join(root, 'ColdClientLoader.ini')) // Goldberg loader
  }
  return [...ids]
}

// Search a DLL's bytes for an emulator signature — many repacks ship a patched
// steam_api(64).dll with NO config ini at all, so filenames alone miss them.
const DLL_SIGNATURES = [
  ['gse saves', 'Goldberg'],
  ['goldberg', 'Goldberg'],
  ['steamemu saves', 'Goldberg'],
  ['smartsteamemu', 'SmartSteamEmu'],
  ['onlinefix', 'online-fix'],
  ['online-fix', 'online-fix'],
  ['creamapi', 'CreamAPI'],
]
function sniffDll(p) {
  const buf = safeReadBuf(p)
  if (!buf) return null
  const hay = buf.toString('latin1').toLowerCase()
  for (const [needle, label] of DLL_SIGNATURES) {
    if (hay.includes(needle)) return label
  }
  return undefined   // readable but no known signature
}

// Best-effort emulator family name from the install folder's config files AND
// dlls. Checks the root plus one level of subdirs — configs commonly sit beside
// the exe in Retail/, Bin/, etc., not at the folder KoZo stored.
function detectEmulator(installPath) {
  if (!installPath || !exists(installPath)) return null
  const roots = configRoots(installPath)

  // 1. Named config files — the most reliable signal.
  for (const root of roots) {
    const emuIni = safeRead(path.join(root, 'steam_emu.ini'))
    if (emuIni) {
      if (/RUNE/i.test(emuIni))  return 'RUNE'
      if (/CODEX/i.test(emuIni)) return 'CODEX'
      if (/PLAZA/i.test(emuIni)) return 'PLAZA'
      return 'CODEX/RUNE-family (steam_emu.ini)'
    }
    if (exists(path.join(root, 'tenoke.ini')))            return 'TENOKE'
    if (exists(path.join(root, 'steam_settings')) ||
        exists(path.join(root, 'ColdClientLoader.ini'))) return 'Goldberg'
    if (exists(path.join(root, 'OnlineFix.ini')) ||
        exists(path.join(root, 'OnlineFix64.dll')))      return 'online-fix'
    if (exists(path.join(root, 'ALI213.ini')))           return 'ALI213'
    if (exists(path.join(root, 'SteamFix64.dll')) ||
        exists(path.join(root, 'SteamFix.dll')))         return 'SteamFix'
    if (exists(path.join(root, 'SmartSteamEmu.ini')) ||
        exists(path.join(root, 'SmartSteamEmu.dll')) ||
        exists(path.join(root, 'SmartSteamEmu64.dll')))  return 'SmartSteamEmu'
    if (exists(path.join(root, 'cream_api.ini')))        return 'CreamAPI'
  }

  // 2. Games for Windows LIVE — achievements predate Steam entirely in these
  //    builds (old GTA IV etc.); no crack can produce Steam-style unlock files.
  for (const root of roots) {
    if (exists(path.join(root, 'xlive.dll'))) return 'GFWL'
  }

  // 3. Patched steam_api dll with no config — sniff its bytes for a signature.
  for (const root of roots) {
    for (const dll of ['steam_api64.dll', 'steam_api.dll']) {
      const p = path.join(root, dll)
      if (!exists(p)) continue
      const label = sniffDll(p)
      if (label) return label
      if (label === undefined) return `Unknown Steam emulator (${dll} present)`
    }
  }
  return null
}

// Goldberg/GSE specifics that decide whether the emulator CAN track achievements:
// without steam_settings\achievements.json it never tracks or saves a single
// unlock, no matter how long the game is played — the #1 "12 hours and nothing"
// cause. local_save.txt means saves land inside the game folder instead of
// %APPDATA%.
const mtimeOf = (file) => { try { return fs.statSync(file).mtimeMs } catch { return null } }
const subfiles = (dir) => { try { return fs.readdirSync(dir) } catch { return [] } }
function inspectGoldberg(installPath) {
  if (!installPath || !exists(installPath)) return null
  for (const root of configRoots(installPath)) {
    const ss = path.join(root, 'steam_settings')
    if (exists(ss)) {
      return {
        settingsDir: ss,
        // With Steam's schema beside it GSE makes the list itself, _group and _bit included; a
        // plain list from KoZo there would leave its new save format with nothing to go by.
        hasAchList: exists(path.join(ss, 'achievements.json')) || subfiles(ss).some(n => GSE_SCHEMA.test(n)),
        listAt: mtimeOf(path.join(ss, 'achievements.json')),
        localSave: exists(path.join(ss, 'local_save.txt')) || exists(path.join(root, 'local_save.txt')),
      }
    }
    if (exists(path.join(root, 'ColdClientLoader.ini'))) {
      return { settingsDir: null, hasAchList: false, localSave: exists(path.join(root, 'local_save.txt')) }
    }
  }
  return null
}

// Repair path for cracks that ship WITHOUT the achievements list: write the
// schema KoZo already has into steam_settings\achievements.json (Goldberg/GSE
// format) so the emulator starts tracking and persisting unlocks from the next
// launch. Only adds a file the emulator is designed to read; an existing file
// is backed up first.
async function enableGoldbergAchievements(gameId) {
  const gamesQ = require('../db/queries/games')
  const game = gamesQ.getGame(gameId)
  if (!game) return { ok: false, reason: 'game_not_found' }

  const schema = await require('./achievementSync').ensureSchema(gameId, { force: true }).catch(() => [])
  if (!schema || !schema.length) return { ok: false, reason: 'no_schema' }

  // Prefer an existing steam_settings dir; else create one beside the emu dll.
  let target = null
  const roots = configRoots(game.install_path || '')
  for (const r of roots) {
    if (exists(path.join(r, 'steam_settings'))) { target = path.join(r, 'steam_settings'); break }
  }
  if (!target) {
    for (const r of roots) {
      // steam_api*.dll, or Goldberg's ColdClient loader (steamclient64.dll +
      // ColdClientLoader.ini beside the exe), which reads steam_settings there.
      if (exists(path.join(r, 'steam_api64.dll')) || exists(path.join(r, 'steam_api.dll')) ||
          exists(path.join(r, 'ColdClientLoader.ini')) || exists(path.join(r, 'steamclient64.dll'))) {
        target = path.join(r, 'steam_settings'); break
      }
    }
  }
  if (!target) {
    // No dll and no existing steam_settings — but GSE-family repacks
    // increasingly embed the emulator inside a hooked GAME dll (Khazan ships
    // it as voices38.dll), so no steam_api*.dll ever appears on disk. If the
    // emulator's save folder for THIS appid already exists in AppData, the emu
    // is provably running for this game — create steam_settings beside the
    // exe, which is the directory the hook dll loads its config from.
    const id = String(game.steam_app_id || game.manual_appid || '')
    const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    const emuRuns = id && (
      exists(path.join(appdata, 'GSE Saves', id)) ||
      exists(path.join(appdata, 'Goldberg SteamEmu Saves', id))
    )
    if (emuRuns && game.install_path && exists(game.install_path)) {
      target = path.join(game.install_path, 'steam_settings')
    }
  }
  if (!target) return { ok: false, reason: 'no_goldberg' }

  const list = schema.map(a => ({
    name: a.steam_api_name,
    displayName: a.display_name || a.steam_api_name,
    description: a.description || '',
    hidden: a.is_hidden ? '1' : '0',
    icon: '',
    icon_gray: '',
  }))
  try {
    fs.mkdirSync(target, { recursive: true })
    const f = path.join(target, 'achievements.json')
    // Back up the crack's ORIGINAL file once — a re-run must not overwrite it with KoZo's own output.
    if (exists(f) && !exists(f + '.kozo-bak')) { try { fs.copyFileSync(f, f + '.kozo-bak') } catch {} }
    fs.writeFileSync(f, JSON.stringify(list, null, 2))
    logger.info(`crackWatcher: wrote ${list.length} achievements into ${f} for "${game.name}"`)
    return { ok: true, count: list.length, path: f }
  } catch (e) {
    return { ok: false, reason: 'write_failed', error: e.message }
  }
}

// ── Recursive walk of install folder ─────────────────────────────────────────

const MAX_DEPTH   = 4
const MAX_ENTRIES = 4000
const SKIP_DIRS = new Set([
  'engine','content','paks','movies','audio','video','binaries',
  'data','gamedata','localization','shaders','fonts','maps','levels',
  'sound','textures','redist','redistributable','__macosx',
  'shader_cache', 'vulkan', 'directx', 'dx11', 'dx12',
  // Goldberg's CONFIG dir — its achievements.json holds definitions, not saves;
  // treating it as a save file made diagnose report "emulator never persists".
  'steam_settings',
])

// recursiveScan runs on every in-session sync poll (10s) — walking a game
// install (up to 4 roots x 4000 entries) with SYNCHRONOUS readdir on the main
// process every few seconds caused visible app stutter. Directory structure
// rarely changes mid-session, so memoize the hit list per root for a few
// minutes: the chokidar live watcher and the fixed-path candidates still catch
// fresh unlock writes instantly, and every manual/diagnostic path passes
// fresh=true to bypass the cache.
const RECURSIVE_SCAN_TTL_MS = 3 * 60 * 1000
const recursiveScanCache = new Map()   // `${root}|${appid}` -> { at, hits }
const scanCacheKey = (rootPath, appid) => `${String(rootPath || '').toLowerCase()}|${appid || ''}`

function recursiveScan(rootPath, appid, fresh = false) {
  const cacheKey = scanCacheKey(rootPath, appid)
  const cached = recursiveScanCache.get(cacheKey)
  if (!fresh && cached && Date.now() - cached.at < RECURSIVE_SCAN_TTL_MS) return cached.hits

  const hits = []
  if (!rootPath || !exists(rootPath)) return hits
  let visited = 0
  function walk(dir, depth) {
    if (depth > MAX_DEPTH || visited > MAX_ENTRIES) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    visited += entries.length
    for (const ent of entries) {
      const lower = ent.name.toLowerCase()
      if (ent.isFile()) {
        if (lower === 'achievements.json') {
          hits.push({ path: path.join(dir, ent.name), parse: parseGoldbergJson, source: 'auto-JSON' })
        } else if (lower === 'achievements.ini' || lower === 'achiev.ini' || lower === 'stats.ini') {
          hits.push({ path: path.join(dir, ent.name), parse: parseCodexIni, source: 'auto-INI' })
        } else if (lower === 'achievements.bin' && path.basename(dir).toLowerCase() === 'stats') {
          // Only in a Stats folder: a game can have a file of its own by this name.
          hits.push({ path: path.join(dir, ent.name), parse: parseCodexIni, source: 'ALI213' })
        } else if (lower === 'stats.bin') {
          hits.push({ path: path.join(dir, ent.name), parse: 'sse', source: 'auto-SSE' })
        } else if (lower === 'user_stats.ini' && path.basename(dir).toLowerCase() === 'steamdata') {
          hits.push({ path: path.join(dir, ent.name), parse: parseTenokeIni, source: 'auto-TENOKE' })
        } else if (GSE_BIN.test(lower)) {
          hits.push({ path: path.join(dir, ent.name), parse: 'gse-bin', source: 'Goldberg' })
        }
      } else if (ent.isDirectory()) {
        if (SKIP_DIRS.has(lower)) continue
        if (appid && lower === String(appid)) {
          walk(path.join(dir, ent.name), depth)   // appid subfolder doesn't count against depth
        } else {
          walk(path.join(dir, ent.name), depth + 1)
        }
      }
    }
  }
  walk(rootPath, 0)
  recursiveScanCache.set(cacheKey, { at: Date.now(), hits })
  return hits
}

// ── Deep scan: find save folders by appid anywhere in the usual save roots ────
// Last-resort discovery for emulator layouts we don't know a priori: nearly
// every emu keys its save folder by appid, so sweep the machine's save roots
// for a directory literally NAMED the appid and scan whatever is inside it.
// Bounded walk (depth cap + entry cap per root) — used by the manual check and
// once per game per app run at watch time, never on the 15s poll. A found dir
// is persisted to games.crack_dir so all future scans/watchers cover it cheaply.

const DEEP_SKIP = new Set([
  'windows', 'microsoft', 'packages', 'programs', 'temp', 'tmp', 'cache',
  'node_modules', 'google', 'mozilla', 'nvidia', 'nvidia corporation',
  'intel', 'amd', 'discord', 'spotify', 'slack', 'zoom', 'obs-studio',
  'jetbrains', 'unity', 'unrealengine', 'epicgameslauncher', 'battle.net',
  'python', 'pip', 'npm', 'npm-cache', 'yarn', 'electron', 'kozo',
  'connecteddevicesplatform', 'comms', 'squirrel', 'crashdumps', 'd3dscache',
])
const DEEP_MAX_ENTRIES = 6000
const DEEP_MAX_DEPTH   = 4

// ASYNC and yielding. This walks thousands of directories across seven roots;
// done synchronously it blocks the main process (and therefore every IPC reply,
// timer and window paint) for however long the disk takes. Using fs.promises
// plus an explicit yield every DEEP_YIELD_EVERY entries keeps the event loop
// responsive throughout, so even when this does run it can't be felt.
const DEEP_YIELD_EVERY = 200
const yieldToLoop = () => new Promise(r => setImmediate(r))

async function deepScanForAppIds(appids) {
  const ids = new Set((appids || []).filter(Boolean).map(String))
  const dirs = []
  const files = []
  if (!ids.size) return { dirs, files }

  const home = os.homedir()
  const pub  = process.env.PUBLIC || 'C:\\Users\\Public'
  const roots = [...new Set([
    process.env.APPDATA      || path.join(home, 'AppData', 'Roaming'),
    process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'),
    path.join(home, 'AppData', 'LocalLow'),
    process.env.PROGRAMDATA  || 'C:\\ProgramData',
    path.join(pub, 'Documents'),
    myDocsDir(),
    path.join(home, 'Saved Games'),
  ].filter(Boolean))]

  const seenDirs = new Set()
  for (const root of roots) {
    let visited = 0
    let sinceYield = 0
    const walk = async (dir, depth) => {
      if (depth > DEEP_MAX_DEPTH || visited > DEEP_MAX_ENTRIES) return
      let entries
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return }
      visited += entries.length
      sinceYield += entries.length
      if (sinceYield >= DEEP_YIELD_EVERY) { sinceYield = 0; await yieldToLoop() }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue
        const full = path.join(dir, ent.name)
        if (ids.has(ent.name)) {
          const k = full.toLowerCase()
          if (!seenDirs.has(k)) {
            seenDirs.add(k)
            dirs.push(full)
            // Small, appid-keyed folder — the sync walk is bounded and fine here.
            for (const h of recursiveScan(full, ent.name, true)) files.push({ ...h, source: 'deep-scan' })
          }
          continue
        }
        if (!DEEP_SKIP.has(ent.name.toLowerCase())) await walk(full, depth + 1)
      }
    }
    await walk(root, 1)
  }
  return { dirs, files }
}

// Pick the dir most worth remembering/watching: prefer one that actually
// contains a parseable achievements file, else the first appid dir found.
function bestDeepDir(deep) {
  return deep.dirs.find(d =>
    deep.files.some(f => f.path.toLowerCase().startsWith(d.toLowerCase()))) || deep.dirs[0] || null
}

// ── Shared candidate collection (scan AND diagnosis use the SAME list, so the
//    report can never disagree with what the scanner actually reads) ──────────

// install_path ending in one of these means the real game root is a parent —
// achievement files often live there (…\Binaries\Win64, …\Retail, …\Game).
const BINARY_SUBDIRS = new Set([
  'win64', 'win32', 'x64', 'x86', 'binaries', 'bin', 'binary', 'win',
  'shipping', 'retail', 'game', 'app',
])

// Parser for a file the live watcher reported, keyed off its name alone. MUST
// cover every entry in WATCH_NAMES — a watched name with no parser here is a
// file that wakes a scan which then can't read it.
function parserForFile(p) {
  const n = path.basename(p).toLowerCase()
  if (n === 'achievements.json') return parseGoldbergJson
  if (n === 'stats.bin')         return 'sse'
  if (GSE_BIN.test(n))           return 'gse-bin'
  if (n === 'user_stats.ini')    return parseTenokeIni
  if (n === 'achievement')       return parseRazorText
  if (n === 'achievements.bin' || n === 'achieve.dat') return parseCodexIni
  if (n.endsWith('.ini') || n.endsWith('.cfg')) return parseCodexIni
  return null
}

function collectCandidates(game, fresh = false, allowWalk = true, extraPaths = []) {
  const gameAppid = game.steam_app_id || game.manual_appid
  const fixed     = buildCandidates(game)

  // While a game is running, do NOT walk the install tree. Directory walking is
  // DISCOVERY — finding save files in a layout we don't have a fixed path for —
  // and a layout doesn't appear mid-session. Detection of a fresh unlock during
  // play comes from the live chokidar watcher and the fixed candidate paths,
  // neither of which needs this. Skipping it keeps the in-session safety poll
  // down to a handful of stat() calls instead of a recursive readdir over a
  // game install, on the exact disk the game is streaming from.
  // `fresh` (manual "Check achievements" / diagnostics) always walks. The live
  // file watcher passes allowWalk:false: it reports the exact path that changed
  // (extraPaths below), so it needs the CACHE bypass, not the tree.
  const walkOk = (fresh && allowWalk) || !sessionActive()
  // With the walk off, serve whatever an earlier (idle) walk already found
  // instead of nothing — a pure Map lookup, no disk I/O, so install-tree
  // layouts discovered while idle stay visible for the whole session. The TTL
  // is deliberately ignored here: a stale entry only lists paths, and every
  // candidate is exists()-checked before it's read.
  const cachedHits = (p) => {
    const c = recursiveScanCache.get(scanCacheKey(p, gameAppid))
    return c ? c.hits : []
  }
  const scan = (p) => (!p ? [] : walkOk ? recursiveScan(p, gameAppid, fresh) : cachedHits(p))

  const recursive = scan(game.install_path)

  // The install folder's own emu config may declare a DIFFERENT appid than the
  // one KoZo stored (repacks do this) — emulator save folders are keyed by the
  // config appid, so build candidates for those too, tagged so a hit can
  // auto-correct manual_appid.
  const configIds = readEmuConfigAppIds(game.install_path)
  const configCandidates = []
  for (const cid of configIds) {
    if (String(cid) === String(gameAppid)) continue
    for (const c of buildCandidates({ ...game, steam_app_id: Number(cid), manual_appid: null })) {
      configCandidates.push({ ...c, appid: cid })
    }
  }

  // Parent scan when install_path points at a binary/edition subfolder.
  let extraRecursive = []
  const ipBase = path.basename((game.install_path || '').toLowerCase())
  if (BINARY_SUBDIRS.has(ipBase) && game.install_path) {
    const parent1 = path.dirname(game.install_path)
    const parent2 = path.dirname(parent1)
    const root    = path.parse(game.install_path).root
    if (parent1 !== game.install_path && parent1 !== root) {
      extraRecursive = [...extraRecursive, ...scan(parent1)]
    }
    if (parent2 !== parent1 && parent2 !== root) {
      extraRecursive = [...extraRecursive, ...scan(parent2)]
    }
  }

  // Save folder a previous deep scan discovered. Always scanned, session or
  // not: it's one small appid-keyed folder (not a game install), and it is the
  // most likely place a live unlock lands.
  const crackDirHits = game.crack_dir ? recursiveScan(game.crack_dir, gameAppid, fresh) : []

  // Files the live watcher actually saw change. chokidar watches whole dirs
  // (depth 3), not just the fixed candidate files, so it fires for unlock files
  // no candidate list knows — per-profile ALI213/Hoodlum nesting, nested
  // SteamEmu\UserStats subfolders, in-game OnlineFix Stats\. Reading the exact
  // path it reported is what keeps those layouts instant mid-session; it costs
  // one exists() + one read of a file the OS just wrote, no readdir.
  const extra = extraPaths
    .map(p => ({ path: p, parse: parserForFile(p), source: 'live-watch' }))
    .filter(c => c.parse)

  const all = [...fixed, ...configCandidates, ...recursive, ...extraRecursive, ...crackDirHits, ...extra]
  const seen = new Set()
  const unique = all.filter(c => {
    const k = c.path.toLowerCase()
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
  return { unique, configIds, gameAppid }
}

// ── Main per-game scan ────────────────────────────────────────────────────────

const goldbergFixTried = new Set()
async function scanGameForCrackAchievements(gameId, opts = {}) {
  const { getDb }     = require('../db/database')
  const achievementsQ = require('../db/queries/achievements')
  const gamesQ        = require('../db/queries/games')

  const game = gamesQ.getGame(gameId)
  if (!game) return { added: 0, hits: [], scannedPaths: [], candidatesTried: 0 }

  // A Goldberg game without its achievement list never saves an unlock at
  // all. Write the list (from the Steam schema) once per run, automatically:
  // the same fix as Check achievements, without the user having to find it.
  if (!goldbergFixTried.has(gameId) && game.install_path && detectEmulator(game.install_path) === 'Goldberg') {
    goldbergFixTried.add(gameId)
    try {
      const gi = inspectGoldberg(game.install_path)
      if (gi && !gi.hasAchList) {
        const r = await enableGoldbergAchievements(gameId)
        if (r?.ok) logger.info(`crackWatcher: turned on achievement saving for "${game.name}"`)
      }
    } catch (e) { logger.debug('crackWatcher: Goldberg auto-fix skipped', { message: e.message }) }
  }

  // Make sure the achievement schema is present BEFORE matching. Without it
  // `localAchs` is empty and every crack unlock is silently skipped — the same
  // "empty schema = no unlocks" root-cause bug that affected Steam sync. Cracked
  // games still carry a steam_app_id (for art + name matching), so the schema can
  // be fetched from Steam even though the player doesn't own the game on Steam.
  // forceSchema (manual "Check achievements") bypasses the failed-fetch backoff.
  // Never swallow this silently: with no schema, `localAchs` is empty and every
  // unlock found on disk is skipped, which looks exactly like "the crack isn't
  // saving achievements" while the real cause is a failed schema fetch.
  try { await require('./achievementSync').ensureSchema(gameId, { force: !!opts.forceSchema }) }
  catch (e) { logger.warn(`crackWatcher: ensureSchema failed for game ${gameId}`, { message: e.message }) }

  // RUNE's empty list (fillRuneList): filled in on add, at the start's sweep, on the game's page
  // and after each session, never while the game runs.
  if (!gameRunning(gameId)) { try { fillRuneList(gameId) } catch (e) { logger.debug('crackWatcher: RUNE fill skipped', { message: e.message }) } }

  const { unique } = collectCandidates(game, !!opts.fresh, opts.allowWalk !== false, opts.extraPaths || [])

  // Load schema names for SSE CRC matching
  let schemaNames = null
  function getSchemaNames() {
    if (schemaNames !== null) return schemaNames
    const achs = achievementsQ.listAchievementsForGame(gameId)
    schemaNames = achs.map(a => a.steam_api_name).filter(Boolean)
    return schemaNames
  }

  const hits        = []
  const scannedPaths = []
  const allUnlocks  = []

  for (const c of unique) {
    if (!exists(c.path)) continue
    scannedPaths.push({ path: c.path, source: c.source })

    let unlocks = []
    if (c.parse === 'sse') {
      const buf = safeReadBuf(c.path)
      if (buf) unlocks = parseSseBinary(buf, getSchemaNames())
    } else if (c.parse === 'gse-bin') {
      unlocks = readGseBin(c.path, game.install_path)
    } else {
      const text = safeRead(c.path)
      if (text) unlocks = c.parse(text)
    }

    if (unlocks.length > 0) {
      hits.push({ path: c.path, source: c.source, count: unlocks.length, appid: c.appid || null })
      for (const u of unlocks) allUnlocks.push(u)
    }
  }

  if (allUnlocks.length === 0) {
    return { added: 0, hits, scannedPaths, candidatesTried: unique.length }
  }

  // Map api_name → local achievement row
  let localAchs = achievementsQ.listAchievementsForGame(gameId)
  if (localAchs.length === 0) {
    // Unlocks parsed but no schema to match them against. Before giving up,
    // try to BOOTSTRAP the schema from an appid the crack itself declares
    // (a config-appid candidate hit, or the emu config on disk). The old flow
    // only persisted a working appid after added > 0 — which needs the schema,
    // which needs the appid: a cycle no number of scans could ever break, so
    // a game whose stored appid was null stayed at "0 unlocks" forever while
    // its unlock file parsed fine on every pass.
    const bootAppid = hits.find(h => h.appid)?.appid
      || (readEmuConfigAppIds(game.install_path)[0] ?? null)
    // One attempt per appid per app run: an emu config declaring TWO appids
    // where neither yields a schema would otherwise ping-pong manual_appid
    // between them on every scan (a pointless DB write per poll, forever).
    const tried = bootstrapTried.get(gameId) || new Set()
    if (bootAppid && !game.steam_app_id && Number(game.manual_appid || 0) !== Number(bootAppid)
        && !tried.has(Number(bootAppid))) {
      try {
        tried.add(Number(bootAppid))
        bootstrapTried.set(gameId, tried)
        gamesQ.updateGame(gameId, { manual_appid: Number(bootAppid) })
        logger.info(`crackWatcher: bootstrapping schema for "${game.name}" from crack-declared appid ${bootAppid}`)
        await require('./achievementSync').ensureSchema(gameId).catch(() => {})
        localAchs = achievementsQ.listAchievementsForGame(gameId)
      } catch {}
    }
  }
  if (localAchs.length === 0) {
    // Still nothing — without this warning the unlocks vanish silently (the
    // #1 confusing failure for cracked games).
    logger.warn(`crackWatcher: ${allUnlocks.length} unlocks parsed for "${game.name}" but no achievement schema — check the appid, add a Steam API key, or make your Steam profile public`)
    return { added: 0, hits, scannedPaths, candidatesTried: unique.length, schemaMissing: true }
  }
  const nameToAch = {}
  const alreadyUnlocked = new Set()
  for (const a of localAchs) {
    if (a.steam_api_name) nameToAch[a.steam_api_name.toUpperCase()] = a
    // unlock_id, not unlocked_at — an unlock Steam reported with unlocktime 0 is
    // stored with a NULL date and is still very much unlocked.
    if (a.unlock_id != null) alreadyUnlocked.add(a.id)
  }

  let added = 0
  const newUnlocks = []
  for (const u of allUnlocks) {
    if (!u.name) continue
    const ach = nameToAch[u.name.toUpperCase()]
    if (!ach || alreadyUnlocked.has(ach.id)) continue
    // Timestamp honesty: "now" is only true on LIVE passes (the chokidar watch
    // and the in-session safety poll — the file was just written). Catch-up
    // passes (on add, startup sweep, manual scan) can be importing months-old
    // unlocks from formats that carry no time key; stamping those "now" made
    // a long-played game's whole history read as unlocked Today. Store NULL
    // instead, exactly like the Steam path does for unlocktime 0.
    const at = unixSeconds(u.unlocktime)
    const ts = at
      ? new Date(at * 1000).toISOString()
      : (opts.catchUp ? null : new Date().toISOString())
    try {
      // addUnlock is INSERT OR IGNORE — a row that already existed reports 0
      // inserted, and must not produce a toast or an XP award.
      const inserted = achievementsQ.addUnlock({
        achievement_id: ach.id,
        session_id: null,
        unlocked_at: ts,
        source: 'crack',
      })
      alreadyUnlocked.add(ach.id)
      if (inserted > 0) {
        newUnlocks.push({ ...ach, unlocked_at: ts })
        added++
      }
    } catch {}
  }

  if (added > 0) {
    logger.info(`crackWatcher: ${added} new unlocks for "${game.name}" via [${hits.map(h => h.source).join(', ')}]`)
    // A hit under a config-declared appid means KoZo's stored appid was wrong —
    // remember the working one so future scans/watchers key off it directly.
    const hitAppid = hits.find(h => h.appid)?.appid
    if (hitAppid && !game.steam_app_id) {
      try { gamesQ.updateGame(gameId, { manual_appid: Number(hitAppid) }) } catch {}
    }
    require('./achievementSync').emitNewUnlocks(game, newUnlocks)
  }

  return { added, hits, scannedPaths, candidatesTried: unique.length }
}

// ── Structured diagnosis (powers the "Check achievements" panel) ─────────────

const SILENT_AFTER_SEC = 3600
async function diagnoseGame(gameId) {
  const gamesQ        = require('../db/queries/games')
  const achievementsQ = require('../db/queries/achievements')

  const game = gamesQ.getGame(gameId)
  if (!game) return { error: 'game_not_found' }

  // Schema first — with the keyless fallback even a no-API-key setup can load
  // the list, so "Check achievements" doubles as the list importer.
  try { await require('./achievementSync').ensureSchema(gameId) } catch {}

  const storedAppId  = game.steam_app_id || game.manual_appid || null
  const emulator     = detectEmulator(game.install_path)
  const goldberg     = emulator === 'Goldberg' ? inspectGoldberg(game.install_path) : null

  // The exact same candidate list the scanner reads. Always a fresh walk —
  // a diagnosis must reflect what's on disk right now, never the poll cache.
  const { unique, configIds: configAppIds } = collectCandidates(game, true)
  const mismatch = !!(storedAppId && configAppIds.length &&
                      !configAppIds.includes(String(storedAppId)))

  const schemaNames = achievementsQ.listAchievementsForGame(gameId)
    .map(a => a.steam_api_name).filter(Boolean)

  // RUNE's empty list, filled in now when the game is closed (the scan Check achievements runs
  // beside this may have done it a moment ago: then the file holds the locked list and its backup).
  const runeFill = fillRuneList(gameId)

  const examine = (c) => {
    if (!exists(c.path)) return null
    let parsedUnlockCount = 0
    let empty = false
    let stat = null
    let kind = 'unknown'
    try { stat = fs.statSync(c.path) } catch {}
    if (c.parse === 'sse') {
      const buf = safeReadBuf(c.path)
      if (buf) parsedUnlockCount = parseSseBinary(buf, schemaNames).length
      empty = !buf || buf.length < 8
      kind = parsedUnlockCount > 0 ? 'unlocks' : empty ? 'empty' : 'unknown'
    } else if (c.parse === 'gse-bin') {
      // Read, with nothing unlocked in it: the emulator keeps the game's own numbers here too.
      parsedUnlockCount = readGseBin(c.path, game.install_path).length
      kind = parsedUnlockCount > 0 ? 'unlocks' : 'stats'
    } else {
      const text = safeRead(c.path)
      if (text) parsedUnlockCount = c.parse(text).length
      empty = holdsNoEntries(text)
      kind = fileKind({ text, parse: c.parse, path: c.path, parsed: parsedUnlockCount, empty })
    }
    return {
      path: c.path,
      source: c.source,
      appid: c.appid || String(storedAppId || ''),
      parsedUnlockCount,
      mtime: stat ? stat.mtime.toISOString() : null,
      neverModified: stat ? Math.abs(stat.mtimeMs - stat.birthtimeMs) < 2000 : false,
      empty,
      kind,
      filledByKoZo: c.source === 'RUNE' && kind === 'locked' && exists(c.path + '.kozo-backup'),
    }
  }

  const candidates = []
  for (const c of unique) {
    const row = examine(c)
    if (row) candidates.push(row)
  }

  // No readable unlocks anywhere we know — deep-scan every save root on the
  // machine for a folder named after any of this game's appids. A find is
  // persisted to crack_dir so future scans and the live watcher cover it.
  let deepDirs = []
  let crackDir = game.crack_dir || null
  if (!candidates.some(c => c.parsedUnlockCount > 0)) {
    const deep = await deepScanForAppIds([storedAppId, ...configAppIds].filter(Boolean))
    deepDirs = deep.dirs
    for (const h of deep.files) {
      const row = examine(h)
      if (row && !candidates.some(x => x.path.toLowerCase() === row.path.toLowerCase())) {
        candidates.push(row)
      }
    }
    const best = bestDeepDir(deep)
    if (best && best.toLowerCase() !== (game.crack_dir || '').toLowerCase()) {
      try { gamesQ.updateGame(gameId, { crack_dir: best }); crackDir = best } catch {}
    }
  }

  const playedSinceList = goldberg?.listAt
    ? require('../db/database').getDb().prepare('SELECT COALESCE(SUM(duration_seconds), 0) AS s FROM sessions WHERE game_id = ? AND started_at >= ?')
      .get(gameId, new Date(goldberg.listAt).toISOString()).s
    : 0

  // Plain-language verdict for the UI.
  let verdict
  if (candidates.some(c => c.parsedUnlockCount > 0)) {
    // Unlocks parse fine — but with no schema they can't be recorded.
    verdict = schemaNames.length === 0 ? 'no-schema' : 'ok'
  }
  else if (emulator === 'GFWL') {
    // Games for Windows LIVE build — Steam-style unlocks cannot exist.
    verdict = 'gfwl'
  }
  else if (goldberg && !goldberg.hasAchList) {
    // Goldberg without steam_settings\achievements.json NEVER tracks — the
    // honest (and fixable) explanation for "no files after hours of play".
    verdict = 'crack-no-ach-config'
  }
  else if (!candidates.length) {
    if (!emulator && !configAppIds.length) verdict = 'no-emulator'
    else if (mismatch) verdict = 'appid-mismatch'
    // The list in place, hours played since, and still no file: "unlock something, then check
    // again" is no answer (the maker's Khazan, 7 h after KoZo wrote its list).
    else verdict = playedSinceList >= SILENT_AFTER_SEC ? 'emu-silent' : 'no-files'
  }
  else if (mismatch)                                 verdict = 'appid-mismatch'
  else {
    // Files exist and hold no unlock. "A format KoZo can't read" only for a file whose contents
    // KoZo doesn't recognise and that changed since it was made; a stats file, an empty list and
    // a list of locked achievements are all read correctly and simply hold no unlock.
    const runeEmpty = candidates.some(c => c.source === 'RUNE' && c.kind === 'empty')
    if (candidates.some(c => c.kind === 'unknown' && !c.neverModified)) verdict = 'unreadable-format'
    else if (runeFill.filled.length || candidates.some(c => c.filledByKoZo)) verdict = 'rune-filled'
    else if (runeEmpty && runeFill.skipped === 'running') verdict = 'rune-empty-running'
    else if (runeEmpty && runeFill.skipped === 'no-list') verdict = 'rune-empty-no-list'
    else if (candidates.some(c => c.kind === 'locked')) verdict = 'nothing-yet'
    else verdict = 'emu-not-persisting'
  }

  return {
    emulator, storedAppId, configAppIds, mismatch, candidates, verdict,
    goldberg, deepDirs, crackDir, playedSinceList,
    installPath: game.install_path || null,
    schemaCount: schemaNames.length,
    runeFilled: runeFill.filled,
  }
}

// Pure: what an emulator file holds, for Check achievements. 'unlocks', 'locked' (achievement
// records, none unlocked), 'empty' (only a header), 'stats' (a stats file, no achievements in it)
// or 'unknown' (contents KoZo doesn't recognise: the one case that is KoZo's to fix).
function fileKind({ text, parse, path: file = '', parsed = 0, empty = false }) {
  if (parsed > 0) return 'unlocks'
  if (empty) return 'empty'
  const t = String(text || '')
  if (parse === parseCodexIni && iniAchievementRecords(t) > 0) return 'locked'
  if (parse === parseTenokeIni && /^\s*"?[^"=\r\n]+"?\s*=\s*\{/m.test(t)) return 'locked'
  if (parse === parseGoldbergJson) {
    try {
      const data = JSON.parse(t)
      const rows = Array.isArray(data) ? data : Object.values(data || {})
      if (rows.length && rows.every(r => r && typeof r === 'object' && JSON_FLAGS.some(k => k in lowerKeys(r)))) return 'locked'
    } catch {}
  }
  if (/(^|[\\/])(user_)?stats\.ini$/i.test(file)) return 'stats'
  return 'unknown'
}

// ── Bulk scans ────────────────────────────────────────────────────────────────

async function scanAllCrackedGames() {
  const gamesQ = require('../db/queries/games')
  const db     = require('../db/database').getDb()
  // Only scan cracked games with some appid — steam_app_id or the name-matched
  // manual_appid (needed for the schema so unlock names can be matched).
  const games  = db.prepare(`SELECT * FROM games WHERE is_cracked = 1 AND (steam_app_id IS NOT NULL OR manual_appid IS NOT NULL)`).all()
  let totalAdded = 0
  const perGame  = []
  for (const g of games) {
    const r = await scanGameForCrackAchievements(g.id, { catchUp: true })
    perGame.push({ gameId: g.id, name: g.name, added: r.added, sources: r.hits.map(h => h.source) })
    totalAdded += r.added
    // Each game's folder walk is synchronous: let the main process breathe
    // (IPC, windows) between games instead of blocking for the whole library.
    await new Promise(resolve => setImmediate(resolve))
  }
  return { totalAdded, perGame, gamesScanned: games.length }
}

async function scanActiveSessions() {
  try {
    const { getActiveSessions, getDetectingGames } = require('./processWatcher')
    // Include games still inside the detection/sensitivity window — an unlock in
    // the first seconds of play shouldn't have to wait for the session to start.
    const ids = new Set([...getActiveSessions().keys(), ...getDetectingGames().keys()])
    let total = 0
    for (const gameId of ids) {
      const r = await scanGameForCrackAchievements(gameId)
      total += r.added
    }
    return total
  } catch (e) {
    logger.warn('crackWatcher.scanActiveSessions failed', { message: e.message })
    return 0
  }
}

// ── Live file watching (instant cracked-game unlocks) ─────────────────────────
// Crack achievement files are written to disk the moment you unlock something, so
// unlike Steam (whose Web API caches for ~1–2 min) we can surface a cracked unlock
// INSTANTLY by watching the files instead of waiting for the 15s poll. When a
// cracked game is detected we watch the emulator save folders; a change fires a
// debounced re-scan. Folders that don't exist yet (game never unlocked anything)
// go into a pending list polled every 5s and watched the moment they appear —
// otherwise the very FIRST unlock would always miss the live path. The 15s poll
// stays as a safety net.

const fileWatchers    = new Map()   // gameId → chokidar watcher
const scanDebounce    = new Map()   // gameId → timeout
const pendingPaths    = new Map()   // gameId → Set of paths the watcher saw change
const pendingPollers  = new Map()   // gameId → interval polling not-yet-existing dirs
const PENDING_POLL_MS = 5_000
const deepScanned     = new Set()   // gameIds deep-scanned this app run

// User-profile roots that see constant unrelated writes — a watcher must never
// land on one of these even via the ancestor walk.
let _busyRoots = null
function busyRoots() {
  if (_busyRoots) return _busyRoots
  const home = os.homedir()
  const pub = process.env.PUBLIC || 'C:\\Users\\Public'
  const raw = [
    process.env.APPDATA, process.env.LOCALAPPDATA, process.env.PROGRAMDATA,
    home, path.join(home, 'Documents'), myDocsDir(),
    pub, path.join(pub, 'Documents'),
  ]
  _busyRoots = new Set(raw.filter(Boolean).map(p => p.toLowerCase().replace(/[\\/]+$/, '')))
  return _busyRoots
}

// Directories worth watching for one game: the parent + emulator root of each
// candidate file, for the stored appid AND any appid the install folder's emu
// config declares (repacks often mismatch — their save folders are keyed by the
// config appid). Split into { existing, pending }: existing dirs are watched
// immediately, pending ones (not created yet) are polled for creation. We still
// skip the game's own install root and any ancestor of it — those trees can be
// huge and would make the watcher expensive; install-folder-only setups are
// covered by the 15s safety poll.
function dirsToWatch(game) {
  const ipLower = (game.install_path || '').toLowerCase().replace(/[\\/]+$/, '')
  const gameAppid = game.steam_app_id || game.manual_appid
  const cands = [...buildCandidates(game)]
  for (const cid of readEmuConfigAppIds(game.install_path)) {
    if (String(cid) === String(gameAppid)) continue
    cands.push(...buildCandidates({ ...game, steam_app_id: Number(cid), manual_appid: null }))
  }

  const allowed = (d) => {
    if (!d) return false
    const dl = d.toLowerCase().replace(/[\\/]+$/, '')
    if (dl === path.parse(d).root.toLowerCase().replace(/[\\/]+$/, '')) return false  // drive root
    if (busyRoots().has(dl)) return false                                             // %APPDATA%, Documents, …
    if (ipLower && (dl === ipLower || ipLower.startsWith(dl + path.sep.toLowerCase()))) return false  // install root / ancestor
    return true
  }

  const existing = new Map()   // lowercased → original (case-insensitive dedupe)
  const pending  = new Map()
  for (const c of cands) {
    const parent = path.dirname(c.path)
    const grand  = path.dirname(parent)   // emulator root → catches a freshly-created appid folder
    if (allowed(parent) && exists(parent)) existing.set(parent.toLowerCase(), parent)
    if (allowed(grand)) {
      if (exists(grand)) {
        existing.set(grand.toLowerCase(), grand)   // depth covers the appid dir's creation
      } else if (!exists(parent)) {
        // Neither level exists — the emulator root's creation signals the whole
        // layout, so that's the one dir worth polling for.
        pending.set(grand.toLowerCase(), grand)
      }
    }
  }
  for (const k of existing.keys()) pending.delete(k)
  // A deep-scan-discovered save folder is always watched directly (it's one
  // small appid-keyed dir — the busy-root/install-root guards don't apply).
  if (game.crack_dir && exists(game.crack_dir)) {
    existing.set(game.crack_dir.toLowerCase(), game.crack_dir)
    pending.delete(game.crack_dir.toLowerCase())
  }
  return { existing: [...existing.values()], pending: [...pending.values()] }
}

// changedPath: the file the watcher reported. Collected across the whole
// debounce window, not just the last event — an emulator commonly writes
// achievements.ini AND stats.bin within those 500ms, and dropping either loses
// the unlock for any layout the fixed candidate list doesn't cover.
// `catchUp` marks a pass that may be importing unlocks earned while KoZo (or
// the watcher) wasn't running — at watch-attach, when a pending folder finally
// appears, or after the deep scan discovers a save dir. Without it those passes
// stamped every unlock with today's date, so a game's whole back catalogue read
// as "unlocked Today" the first time it was watched. The chokidar hit path
// deliberately does NOT set it: there the file genuinely was just written.
const pendingCatchUp = new Set()

function scheduleScan(gameId, changedPath, { catchUp = false } = {}) {
  if (catchUp) pendingCatchUp.add(gameId)
  if (changedPath) {
    let paths = pendingPaths.get(gameId)
    if (!paths) { paths = new Set(); pendingPaths.set(gameId, paths) }
    paths.add(changedPath)
  }
  clearTimeout(scanDebounce.get(gameId))
  scanDebounce.set(gameId, setTimeout(() => {
    scanDebounce.delete(gameId)
    const extraPaths = [...(pendingPaths.get(gameId) || [])]
    pendingPaths.delete(gameId)
    // fresh: a file just changed on disk — this pass exists to pick it up, so
    // it must never be served the cached hit list. allowWalk:false keeps that
    // cache bypass off the install tree: this runs mid-session (and at watch
    // attach, while the game is loading), where a synchronous recursive readdir
    // is exactly the stutter the deferred deep scan was added to remove. The
    // changed paths above replace what that walk would have found.
    // A real file change wins over a coalesced catch-up: if chokidar saw a
    // write in this window the unlock genuinely did just happen.
    const catchUpNow = pendingCatchUp.delete(gameId) && extraPaths.length === 0
    scanGameForCrackAchievements(gameId, { fresh: true, allowWalk: false, extraPaths, catchUp: catchUpNow }).catch(e =>
      logger.warn(`crackWatcher: live re-scan failed for game ${gameId}`, { message: e.message }))
  }, 500))
}

const WATCH_NAMES = new Set([
  'achievements.json', 'achievements.ini', 'achiev.ini', 'stats.ini',
  'stats.bin', 'creamapi.achievements.cfg',
  'achievement',      // RAZOR1911 (%APPDATA%\.1911\<appid>\achievement)
  'user_stats.ini',   // TENOKE (SteamData\user_stats.ini)
  'achievements.bin', // ALI213
  'achieve.dat',      // SKIDROW
])

function watchGame(gameId) {
  let game
  try { game = require('../db/queries/games').getGame(gameId) } catch { return }
  if (!game || game.is_cracked !== 1) return  // SQLite boolean

  // A game with no Steam emulator at all (detectEmulator === null, or GFWL)
  // never writes an unlock to disk, so there is genuinely nothing to watch and
  // nothing KoZo can detect automatically — its achievements are marked by hand
  // (§20). A screen-capture + OCR fallback used to run here; it was removed
  // because it (a) fired a full desktopCapturer GPU readback every 6s, which is
  // the periodic in-game stutter, and (b) matched an achievement whenever its
  // NAME appeared anywhere on screen, so games that title missions after their
  // achievements (GTA IV) auto-unlocked dozens of them from mission cards.
  // Do not reintroduce screen-scraped unlocks.

  if (fileWatchers.has(gameId)) return

  const { existing, pending } = dirsToWatch(game)
  if (!existing.length && !pending.length) return

  let chokidar
  try { chokidar = require('chokidar') } catch { return }

  let watcher
  try {
    // depth 3: a watch rooted at the emulator root must still reach nested
    // layouts like EMPRESS\<id>\remote\<id>\achievements.ini. Cheap — these
    // trees only hold per-appid save folders. Don't raise it further.
    watcher = chokidar.watch(existing, {
      ignoreInitial: true,
      depth: 3,
      awaitWriteFinish: { stabilityThreshold: 350, pollInterval: 100 },
    })
  } catch (e) {
    logger.warn(`crackWatcher: could not watch files for "${game.name}"`, { message: e.message })
    return
  }

  const onHit = (fp) => {
    const n = path.basename(fp).toLowerCase()
    if (WATCH_NAMES.has(n) || GSE_BIN.test(n)) scheduleScan(gameId, fp)
  }
  watcher.on('add', onHit).on('change', onHit)
  // An 'error' emit with no listener is an uncaught main-process exception —
  // Windows raises EPERM/EBUSY routinely when an emulator (or AV) locks a file
  // mid-write, which is precisely when this watcher is doing its job.
  watcher.on('error', (e) => logger.debug(`crackWatcher: watch error for game ${gameId}`, { message: e?.message }))
  fileWatchers.set(gameId, watcher)

  // Dirs that don't exist yet (game never unlocked anything): poll for their
  // creation and add them to the watcher the moment they appear, so even the
  // first-ever unlock hits the live path. A deterministic poller — never hand
  // chokidar a nonexistent path (it would fall back to watching an ancestor).
  if (pending.length) {
    const left = new Set(pending)
    pendingPollers.set(gameId, setInterval(() => {
      for (const d of [...left]) {
        if (!exists(d)) continue
        left.delete(d)
        try { watcher.add(d) } catch {}
        scheduleScan(gameId, null, { catchUp: true })   // catch a file written before the add landed
        logger.info(`crackWatcher: watch dir appeared for "${game.name}": ${d}`)
      }
      if (!left.size) {
        clearInterval(pendingPollers.get(gameId))
        pendingPollers.delete(gameId)
      }
    }, PENDING_POLL_MS))
  }

  logger.info(`crackWatcher: live-watching ${existing.length} folder(s) (+${pending.length} pending) for "${game.name}"`)
  // Immediate catch-up scan at attach time — picks up anything unlocked while
  // KoZo (or the watcher) wasn't running, so those unlocks must NOT be dated now.
  scheduleScan(gameId, null, { catchUp: true })

  // One-time (per app run) background deep scan: if this game has no known
  // save folder yet, sweep the machine's save roots for a folder named after
  // its appid(s) and watch whatever turns up — covers emulators/layouts the
  // fixed candidate list doesn't know.
  //
  // DEFERRED UNTIL THE SESSION ENDS. This used to fire 3 seconds after the
  // session started, which is precisely the worst moment: the sweep walks up to
  // seven save roots four levels deep with synchronous readdir, on the main
  // process, while the game is loading and hammering the same disk. That was a
  // large part of the "lag when I enter a game". Nothing is lost by waiting —
  // the deep scan is folder DISCOVERY, and once it finds a dir it's persisted
  // to games.crack_dir, so from the next launch onward the folder is watched
  // live from the very first second.
  if (!game.crack_dir && !deepScanned.has(gameId)) {
    deepScanned.add(gameId)
    try {
      require('./processWatcher').runWhenIdle(`deepScan:${gameId}`, () => runDeepScan(gameId))
    } catch {}
  }
}

// The install-folder/save-root sweep for one game. Only ever called when no
// session is running (see watchGame).
async function runDeepScan(gameId) {
  let game
  try { game = require('../db/queries/games').getGame(gameId) } catch { return }
  if (!game || game.crack_dir) return
  try {
    const ids = [game.steam_app_id || game.manual_appid,
                 ...readEmuConfigAppIds(game.install_path)].filter(Boolean)
    const best = bestDeepDir(await deepScanForAppIds(ids))
    if (!best) return
    try { require('../db/queries/games').updateGame(gameId, { crack_dir: best }) } catch {}
    const w = fileWatchers.get(gameId)
    if (w) { try { w.add(best) } catch {} }
    scheduleScan(gameId, null, { catchUp: true })
    logger.info(`crackWatcher: deep scan found save folder for "${game.name}": ${best}`)
  } catch (e) {
    logger.warn(`crackWatcher: deep scan failed for game ${gameId}`, { message: e.message })
  }
}

// The session ended (processWatcher.endSession). The desktop probe ends it about 0.3 s after the
// game exits, so a file an emulator writes in the game's last second (or as it shuts down) could
// still be in scheduleScan's debounce, which unwatchGame cancels: that unlock would wait for the
// next catch-up. The watcher stays a few seconds more, one last look, then it stops, unless the
// game is running again by then. The scan stamps "now" (just after the session), which places
// it in that session like any live unlock.
const FINISH_GRACE_MS = 6000
function finishGame(gameId) {
  if (!fileWatchers.has(gameId) && !scanDebounce.has(gameId)) return
  const playingAgain = () => {
    try {
      const pw = require('./processWatcher')
      return pw.getActiveSessions().has(gameId) || pw.getDetectingGames().has(gameId)
    } catch { return false }
  }
  setTimeout(() => {
    if (playingAgain()) return
    scanGameForCrackAchievements(gameId, { fresh: true, allowWalk: false })
      .catch(e => logger.warn(`crackWatcher: last scan failed for game ${gameId}`, { message: e.message }))
      .finally(() => { if (!playingAgain()) unwatchGame(gameId) })
  }, FINISH_GRACE_MS)
}

function unwatchGame(gameId) {
  const w = fileWatchers.get(gameId)
  if (w) { try { w.close() } catch {} ; fileWatchers.delete(gameId) }
  clearInterval(pendingPollers.get(gameId)); pendingPollers.delete(gameId)
  clearTimeout(scanDebounce.get(gameId)); scanDebounce.delete(gameId)
  pendingPaths.delete(gameId)
}

// ── Lifecycle ─────────────────────────────────────────────────────────────────

function startWatching() {
  if (scanTimer) return
  scanTimer = setInterval(() => { require('../lib/slowJob').track('emulator files: running games', scanActiveSessions().catch(() => {})) }, SCAN_INTERVAL_MS)
  logger.info(`crackWatcher started (live file-watch + ${SCAN_INTERVAL_MS / 1000}s safety poll)`)
}

function stopWatching() {
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null }
  for (const id of [...fileWatchers.keys()]) unwatchGame(id)
}

module.exports = {
  startWatching, stopWatching,
  scanGameForCrackAchievements, scanAllCrackedGames, scanActiveSessions,
  watchGame, unwatchGame, finishGame,
  buildCandidates, readEmuConfigAppIds, detectEmulator, diagnoseGame, myDocsDir,
  inspectGoldberg, enableGoldbergAchievements, deepScanForAppIds, collectCandidates, gameTopDir,
  // Pure parsers — exported for the standalone test script (scripts/test-parsers.js)
  parseGoldbergJson, parseCodexIni, parseTenokeIni, parseSseBinary, goldbergSaveBases, decodeText,
  iniAchievementRecords, holdsNoEntries, runeListPlan, unixSeconds, parserForFile, fileKind, fillRuneList, parseRazorText,
  gseBinUnlocks, readGseBin,
}
