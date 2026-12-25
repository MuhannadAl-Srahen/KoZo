'use strict'
// The version of a game's files for its page, and whether Steam has moved on: nothing
// updates a cracked copy by itself. Runs when a game page opens, never in the background,
// and starts no process: the exe's version is read from its bytes.
//
// Where the version comes from, most exact first:
//   1. The Steam build the emulator was set up with (steam_settings/branches.json or
//      build_id.txt), or Steam's own manifest for a real Steam install.
//   2. The version stamped in the exe, unless it's the engine's (Unreal, Unity, ...).
//   3. The install folder's name ("Game.v1.2.3-GROUP").
// Steam's newest build comes from api.steamcmd.net (free, public, only the app id is
// sent; Steam has no keyless call for it). Its newest version number, when it has one,
// comes from the titles of the newest patch notes.

const fs = require('fs')
const path = require('path')
const logger = require('../logger')

const TTL = 6 * 60 * 60 * 1000
const MAX_CACHED = 100
const WAIT_MS = 6000
const DAY = 24 * 60 * 60 * 1000
const MAX_ENTRIES = 4000
const MAX_DEPTH = 4
const NOT_THE_GAME = /^(__redist|_commonredist|redist|directx|vcredist|dotnet|engine|logs|crashes)$/i

const latestCache = new Map()   // appid -> { at, latest }

// ── The version stamped in an exe ───────────────────────────────────────────

// Pure: a VS_VERSIONINFO block -> { fixed: 'a.b.c.d', strings: { FileVersion, ... } }.
function parseVersionBlock(buf) {
  const strings = {}
  let fixed = null
  const align = (n) => (n + 3) & ~3
  const walk = (start, end, depth) => {
    let off = start
    while (off + 6 <= end) {
      const length = buf.readUInt16LE(off)
      if (length < 6 || off + length > end) return
      const valueLength = buf.readUInt16LE(off + 2)
      const isText = buf.readUInt16LE(off + 4) === 1
      let p = off + 6
      let key = ''
      while (p + 2 <= off + length) {
        const c = buf.readUInt16LE(p)
        p += 2
        if (!c) break
        key += String.fromCharCode(c)
      }
      const valueAt = align(p)
      const valueBytes = isText ? valueLength * 2 : valueLength
      if (depth === 0 && valueBytes >= 16 && valueAt + 16 <= end && buf.readUInt32LE(valueAt) === 0xFEEF04BD) {
        const ms = buf.readUInt32LE(valueAt + 8), ls = buf.readUInt32LE(valueAt + 12)
        fixed = [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff].join('.')
      }
      if (depth === 3) {
        if (isText) strings[key] = buf.toString('utf16le', valueAt, Math.min(valueAt + valueBytes, off + length)).split('\0')[0].trim()
      } else {
        walk(align(valueAt + valueBytes), off + length, depth + 1)
      }
      off = align(off + length)
    }
  }
  walk(0, buf.length, 0)
  return { fixed, strings }
}

// An exe's version resource, reading only the few bytes it needs. Null when it has none.
// Asynchronous: opening a big game file lets Windows Defender scan it first, and with the
// synchronous calls KoZo stood still meanwhile. The maker's Khazan page froze KoZo 6.6 and 6.3 s
// ("Not Responding"), the stall catcher pointing at this read; the 8 KB it reads were never
// the cost.
async function readExeVersion(file) {
  let fh = null
  try {
    fh = await fs.promises.open(file, 'r')
    const read = async (pos, len) => {
      const b = Buffer.alloc(len)
      const { bytesRead } = await fh.read(b, 0, len, pos)
      return b.subarray(0, bytesRead)
    }
    const head = await read(0, 8192)
    if (head.length < 64 || head.toString('latin1', 0, 2) !== 'MZ') return null
    const pe = head.readUInt32LE(0x3c)
    if (pe + 24 > head.length || head.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null
    const sectionCount = head.readUInt16LE(pe + 6)
    const optional = pe + 24
    const dirs = optional + (head.readUInt16LE(optional) === 0x20b ? 112 : 96)
    const resourceRva = head.readUInt32LE(dirs + 16)
    if (!resourceRva) return null
    const sections = []
    const table = optional + head.readUInt16LE(pe + 20)
    for (let i = 0; i < sectionCount; i++) {
      const o = table + i * 40
      if (o + 40 > head.length) break
      sections.push({ va: head.readUInt32LE(o + 12), size: Math.max(head.readUInt32LE(o + 8), head.readUInt32LE(o + 16)), raw: head.readUInt32LE(o + 20) })
    }
    const toOffset = (rva) => {
      const s = sections.find(x => rva >= x.va && rva < x.va + x.size)
      return s ? rva - s.va + s.raw : null
    }
    const base = toOffset(resourceRva)
    if (base == null) return null
    // A resource directory: 16 bytes, then 8 per entry (named ones first). Without an
    // id, the first entry: a version resource has one name and one language that matter.
    const entry = async (dirOffset, wantId) => {
      const h = await read(base + dirOffset, 16)
      if (h.length < 16) return null
      const named = h.readUInt16LE(12), total = named + h.readUInt16LE(14)
      if (!total || total > 4096) return null
      const list = await read(base + dirOffset + 16, total * 8)
      for (let i = 0; i * 8 + 8 <= list.length; i++) {
        if (wantId == null || (i >= named && list.readUInt32LE(i * 8) === wantId)) return list.readUInt32LE(i * 8 + 4)
      }
      return null
    }
    const SUB = 0x80000000, RT_VERSION = 16
    let to = await entry(0, RT_VERSION)
    if (to == null || !(to & SUB)) return null
    to = await entry(to & 0x7fffffff, null)
    if (to == null || !(to & SUB)) return null
    to = await entry(to & 0x7fffffff, null)
    if (to == null || (to & SUB)) return null
    const dataEntry = await read(base + to, 16)
    if (dataEntry.length < 16) return null
    const at = toOffset(dataEntry.readUInt32LE(0))
    if (at == null) return null
    return parseVersionBlock(await read(at, Math.min(dataEntry.readUInt32LE(4), 65536)))
  } catch {
    return null
  } finally {
    if (fh) await fh.close().catch(() => {})
  }
}

// Pure: "2, 5, 0, 1" -> "2.5.0.1", "1.2.0.0" -> "1.2". The stamp a build tool leaves
// when nobody set one ("1.0.0.0", "0.0.0.0") says nothing, so it counts as none.
function cleanVersion(raw) {
  const m = String(raw ?? '').match(/\d+(?:\s*[.,]\s*\d+)+/)
  if (!m) return null
  const parts = m[0].split(/\s*[.,]\s*/)
  while (parts.length > 2 && /^0+$/.test(parts[parts.length - 1])) parts.pop()
  const v = parts.join('.')
  return /^[01](\.0)*$/.test(v) ? null : v
}

// An engine's own version says nothing about the game (Unreal stamps 4.27.2, Unity 2021.3).
const ENGINE = /\b(unreal|unrealgame|epic games|unity|godot|bootstrap|cryengine|gamemaker|game maker|rpg maker|nw\.js|electron)\b/i
// Unreal's stamp also comes under the studio's own name: Khazan's game file says Neople and "KZ",
// with "++UE4+Release-4.27-CL-0", and KoZo showed v4.27 as the game's version.
const ENGINE_STAMP = /\+\+UE\d|\bUE[45]\b|\+Release-\d|\bUnrealEngine\b|BootstrapPackagedGame/i

// Pure: what parseVersionBlock read -> the game's version, or null.
function exeVersion(info) {
  if (!info) return null
  const s = info.strings || {}
  if (ENGINE.test([s.ProductName, s.CompanyName, s.FileDescription].filter(Boolean).join(' '))) return null
  if (ENGINE_STAMP.test([s.ProductVersion, s.FileVersion, s.InternalName, s.ProductName].filter(Boolean).join(' '))) return null
  const v = cleanVersion(s.FileVersion) || cleanVersion(s.ProductVersion) || cleanVersion(info.fixed)
  return v && Number(v.split('.')[0]) < 2000 ? v : null
}

// ── Builds from the files around the game ───────────────────────────────────

// Pure: steam_settings/branches.json -> { build, date }.
function buildFromBranches(text) {
  try {
    const list = JSON.parse(text)
    const b = Array.isArray(list) ? (list.find(x => x?.name === 'public') || list[0]) : null
    const build = Number(b?.build_id)
    if (!(build > 0)) return null
    const at = Number(b.time_updated)
    return { build, date: at > 0 ? at * 1000 : null }
  } catch { return null }
}

// Pure: a Steam appmanifest_<id>.acf -> { build, date }.
function buildFromManifest(text) {
  const build = Number(String(text).match(/"buildid"\s+"(\d+)"/i)?.[1])
  if (!(build > 0)) return null
  const at = Number(String(text).match(/"LastUpdated"\s+"(\d+)"/i)?.[1])
  return { build, date: at > 0 ? at * 1000 : null }
}

// Pure: "Game.Name.v1.2.3-GROUP" -> "1.2.3".
function versionInFolder(name) {
  const m = String(name).match(/(?:^|[ ._-])v(\d+(?:[._]\d+)+)(?=$|[ ._-])/i)
  return m ? cleanVersion(m[1].replace(/_/g, '.')) : null
}

const readText = (file) => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }

function emulatorBuild(folders) {
  for (const dir of folders) {
    const branches = readText(path.join(dir, 'steam_settings', 'branches.json'))
    const fromBranches = branches && buildFromBranches(branches)
    if (fromBranches) return fromBranches
    const build = Number((readText(path.join(dir, 'steam_settings', 'build_id.txt')) || '').trim())
    if (build > 0) return { build, date: null }
  }
  return null
}

function manifestBuild(dir, appid) {
  const lib = String(dir).match(/^(.*[\\/]steamapps)[\\/]common[\\/]/i)?.[1]
  if (!lib || !appid) return null
  const text = readText(path.join(lib, `appmanifest_${appid}.acf`))
  return text ? buildFromManifest(text) : null
}

// The game's exe, and the real one for an Unreal game whose exe is only a small launcher.
async function findExes(root, exeName) {
  const want = String(exeName || '').toLowerCase()
  const found = { exact: null, shipping: null }
  const queue = [[root, 0]]
  let seen = 0
  while (queue.length && seen < MAX_ENTRIES && !(found.exact && found.shipping)) {
    const [dir, depth] = queue.shift()
    let list
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of list) {
      seen++
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !NOT_THE_GAME.test(e.name)) queue.push([path.join(dir, e.name), depth + 1])
      } else if (!found.exact && want && e.name.toLowerCase() === want) {
        found.exact = path.join(dir, e.name)
      } else if (!found.shipping && /-shipping\.exe$/i.test(e.name)) {
        found.shipping = path.join(dir, e.name)
      }
    }
  }
  return found
}

// Pure: the program a Steam loader starts, from its ini. Two layouts:
//   gbe ColdClientLoader.ini: [SteamClient] Exe=game.exe  ExeRunDir=.
//   older loaders (steamclient64.ini): [Launcher] Target=game.exe  StartIn=Game
function loaderTargetFromIni(text) {
  const get = (key) => String(text || '').match(new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`, 'im'))?.[1] || null
  const exe = get('Exe') || get('Target')
  if (!exe || !/\.exe$/i.test(exe)) return null
  return { exe, dir: get('ExeRunDir') || get('StartIn') || null }
}

// The real game file behind a loader: a small exe with a loader ini beside it that
// names another program. Without this, a December copy started through its loader
// read as "this copy" long after a new copy was installed beside it.
function loaderTarget(exeFile) {
  if (!exeFile) return null
  const here = path.dirname(exeFile)
  for (const name of ['ColdClientLoader.ini', 'steamclient64.ini', 'steamclient.ini']) {
    const t = loaderTargetFromIni(readText(path.join(here, name)))
    if (!t) continue
    const tries = [t.dir ? path.resolve(here, t.dir, t.exe) : null, path.resolve(here, t.exe)].filter(Boolean)
    const hit = tries.find(p => { try { return fs.statSync(p).isFile() } catch { return false } })
    if (hit && hit.toLowerCase() !== exeFile.toLowerCase()) return hit
  }
  return null
}

// Pure: of other copies of the same game file, the one installed more than a day
// after the copy Play starts (an update installed beside the old copy, not over it).
function pickNewerCopy(current, others) {
  if (!current?.created) return null
  const newer = (others || []).filter(o => o.created > current.created + DAY).sort((a, b) => b.created - a.created)
  return newer.length ? { file: newer[0].file, installedAt: newer[0].created } : null
}

async function findCopies(root, name, skip) {
  const want = String(name).toLowerCase()
  const out = []
  const queue = [[root, 0]]
  let seen = 0
  while (queue.length && seen < MAX_ENTRIES) {
    const [dir, depth] = queue.shift()
    let list
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of list) {
      seen++
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { if (depth < MAX_DEPTH && !NOT_THE_GAME.test(e.name)) queue.push([p, depth + 1]) }
      else if (e.name.toLowerCase() === want && p.toLowerCase() !== String(skip).toLowerCase()) out.push(p)
    }
  }
  return out
}
const createdAt = (file) => { try { const st = fs.statSync(file); return st.birthtimeMs || st.ctimeMs || null } catch { return null } }

// What this PC's copy is. Null when its folder isn't here.
async function readLocal(game) {
  const dir = game?.install_path
  if (!dir || !(await fs.promises.stat(dir).then(st => st.isDirectory(), () => false))) return null
  const found = await findExes(dir, game.exe_name)
  const shipping = found.shipping
  // Play may start a loader: the copy is the program it starts.
  const exact = loaderTarget(found.exact) || found.exact
  // A tool or an installer says nothing about the game's version.
  const watched = exact && !require('./pcScanner').isHelperExe(path.basename(exact)) ? exact : null
  const exes = [watched, shipping].filter(Boolean)
  const folders = [...new Set([dir, ...exes.map(x => path.dirname(x))])]
  const emu = emulatorBuild(folders)
  const built = emu || manifestBuild(dir, game.steam_app_id)
  let version = null, versionFrom = null
  for (const x of exes) {
    version = exeVersion(await readExeVersion(x))
    if (version) { versionFrom = 'the game file'; break }
  }
  if (!version) {
    version = versionInFolder(path.basename(dir)) || versionInFolder(path.basename(path.dirname(dir)))
    if (version) versionFrom = 'the folder name'
  }
  // The biggest exe is the game itself: a launcher's date can be any time.
  let fileDate = null, biggest = -1
  for (const x of exes) {
    try {
      const st = await fs.promises.stat(x)
      if (st.size > biggest) { biggest = st.size; fileDate = st.mtimeMs }
    } catch {}
  }
  // An update installed beside this copy instead of over it.
  let newerCopy = null
  if (watched) {
    const others = (await findCopies(dir, path.basename(watched), watched)).map(file => ({ file, created: createdAt(file) })).filter(o => o.created)
    newerCopy = pickNewerCopy({ file: watched, created: createdAt(watched) }, others)
  }
  return {
    version, versionFrom,
    build: built?.build || null, buildFrom: built ? (emu ? 'the emulator settings' : "Steam's install record") : null,
    date: built?.date || fileDate || null, dateFrom: built?.date ? (emu ? 'the emulator settings' : "Steam's install record") : fileDate ? 'the game file' : null,
    newerCopy,
    top: require('./crackWatcher').gameTopDir(dir),
  }
}

// ── What the files' dates prove ────────────────────────────────────────────
// A repack often keeps no version or build anywhere (Khazan, Nine Sols), and asking the player
// is no use: "how will the user know that, I installed it from a torrent" (the maker). Dates
// can still prove something when read right: a download or a patch writes every file it changes
// with that day's date, and installers keep those dates. So when Steam published patch notes
// after the newest file in the copy, the copy doesn't have that patch, for certain. When the
// newest file is newer than Steam's newest build, the copy has it. A file an installer wrote
// itself (modified within minutes of being created, Khazan's main data file) says only when it
// was installed, and then the dates prove nothing. Only big files count (1 MB and up: the game,
// not settings), and never the emulator's files, saves, logs or what a repack adds.
const DATES_SKIP_DIR = /^(saved|logs?|crash(es|dumps)?|steam_settings|_?redist|_commonredist|__installer|directx|vcredist|dotnet|.*soundtrack.*|.*artbook.*)$/i
const DATES_SKIP_FILE = /^(steam_api(64)?\.dll|steamclient(64)?\.dll|unins\d+\.(exe|dat)|.*\.(log|ini|txt|cfg|bat|nfo|json|vdf))$/i
const WROTE_AT_INSTALL = 10 * 60 * 1000
const datesCache = new Map()   // top folder -> { at, value }

async function fileDates(top) {
  const hit = datesCache.get(top)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.value
  let newest = 0, rewritten = 0, installedAt = 0, seen = 0
  const queue = [[top, 0]]
  while (queue.length && seen < 20000) {
    const [dir, depth] = queue.shift()
    let list
    try { list = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const e of list) {
      seen++
      const p = path.join(dir, e.name)
      if (e.isDirectory()) { if (depth < 8 && !DATES_SKIP_DIR.test(e.name)) queue.push([p, depth + 1]); continue }
      if (DATES_SKIP_FILE.test(e.name)) continue
      let st
      try { st = await fs.promises.stat(p) } catch { continue }
      if (st.size < 1048576) continue
      if (st.birthtimeMs && st.mtimeMs >= st.birthtimeMs - WROTE_AT_INSTALL) { rewritten++; installedAt = Math.max(installedAt, st.mtimeMs); continue }
      newest = Math.max(newest, st.mtimeMs)
    }
  }
  const value = { newest: newest || null, rewritten, installedAt: installedAt || null }
  datesCache.set(top, { at: Date.now(), value })
  return value
}

// Pure: what the dates prove against Steam. `patchAt`: Steam's newest PC patch notes.
// -> { say: 'behind' | 'current' | null, why }
function datesProve(dates, latest, patchAt) {
  if (!dates?.newest || !latest) return { say: null, why: 'no-files' }
  if (dates.rewritten) return { say: null, why: 'rewritten' }
  if (patchAt && patchAt > dates.newest + 2 * DAY) return { say: 'behind', why: 'patch-after' }
  if (latest.at && dates.newest >= latest.at) return { say: 'current', why: 'files-after' }
  return { say: null, why: 'too-close' }
}

// Patch notes for consoles only say nothing about a PC copy.
const consoleOnly = (title) => /\b(ps[45]|playstation|xbox|switch)\b/i.test(title) && !/\bpc\b/i.test(title)

// ── What Steam has ──────────────────────────────────────────────────────────

// Pure: "Update 0.5.4.7" -> "0.5.4.7". "HoT Patch | 2026-10-29" -> null.
function versionInTitle(title) {
  const t = String(title || '')
  const m = t.match(/\b(?:v|ver\.?|version|update|patch|hotfix|build)\s*(\d+(?:\.\d+)+)/i) || t.match(/\b(\d+\.\d+\.\d+(?:\.\d+)?)\b/)
  return m ? m[1] : null
}

// Pure: your copy's version among ALL of Steam's news (patch notes, and news with a version in
// the title), not only the newest few (newsFacts). Found: how many updates came after it, and
// when it was out. The maker's "v1.0130.1 · May be outdated" could only compare dates; when
// Steam's news names the version, the answer is certain.
function versionInNews(version, items) {
  if (!version) return null
  const notes = (items || []).filter(n => n.patch || versionInTitle(n.title)).sort((a, b) => (b.date || 0) - (a.date || 0))
  const i = notes.findIndex(n => { const v = versionInTitle(n.title); return v && compareVersions(v, version) === 0 })
  if (i < 0) return null
  return { newer: i, since: notes[i].date || null, title: notes[i].title, newest: notes[0] ? { title: notes[0].title, at: notes[0].date || null, url: notes[0].url || null } : null }
}

// Pure: what the newest patch notes say. Only the newest few count: an old number on a
// game that stopped writing them would make an old copy look current.
function newsFacts(items) {
  const patches = (items || []).filter(n => n.patch).sort((a, b) => b.date - a.date)
  if (!patches.length) return null
  let version = null
  for (const n of patches.slice(0, 3)) {
    version = versionInTitle(n.title)
    if (version) break
  }
  return { at: patches[0].date || null, version }
}

const within = (promise, ms) => Promise.race([
  promise.catch(() => null),
  new Promise(resolve => setTimeout(() => resolve(null), ms)),
])

async function fetchBuild(appid) {
  const r = await require('../lib/axios').get(`https://api.steamcmd.net/v1/info/${appid}`, {
    timeout: WAIT_MS, headers: { 'User-Agent': 'KoZo' },
  })
  const pub = r.data?.data?.[appid]?.depots?.branches?.public
  const build = Number(pub?.buildid)
  if (!(build > 0)) return null
  const at = Number(pub.timeupdated)
  return { build, at: at > 0 ? at * 1000 : null }
}

// `force`: the game page's "Check again", past both caches.
async function latestOnSteam(appid, { force = false } = {}) {
  const id = Number(appid)
  if (!(id > 0)) return null
  const hit = latestCache.get(id)
  if (!force && hit && Date.now() - hit.at < TTL) return hit.latest
  const [built, items] = await Promise.all([
    within(fetchBuild(id), WAIT_MS),
    within(require('./steamNews').getNews(id, { force }), WAIT_MS),
  ])
  const news = items ? newsFacts(items) : null
  if (!built && !news && !items?.length) return hit?.latest || null   // keep the last answer
  const latest = {
    build: built?.build || null, at: built?.at || news?.at || null, version: news?.version || null,
    // Kept small: the titles and dates are all versionInNews needs.
    news: (items || []).map(n => ({ title: n.title, date: n.date, patch: n.patch, url: n.url })),
  }
  latestCache.set(id, { at: Date.now(), latest })
  if (latestCache.size > MAX_CACHED) latestCache.delete(latestCache.keys().next().value)
  return latest
}

// ── The tag ─────────────────────────────────────────────────────────────────

// Pure: 1.10 is newer than 1.9, so numbers, not text.
function compareVersions(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

// Pure. Builds and version numbers can be compared for certain ('behind', 'current').
// Dates can't: an update may not touch the exe, and a copy from another store has its own
// dates. So a date only ever says 'maybe', and never that a copy is up to date.
// `inNews` (versionInNews): Steam's news names your version, so updates after it are certain.
function versionState(local, latest, inNews = null) {
  if (!local || !latest) return 'unknown'
  if (local.build && latest.build) return local.build >= latest.build ? 'current' : 'behind'
  if (local.version && latest.version) return compareVersions(local.version, latest.version) >= 0 ? 'current' : 'behind'
  if (inNews) return inNews.newer > 0 ? 'behind' : 'current'
  if (local.proven) return local.proven   // the files' dates (datesProve)
  return 'unknown'
}

const fullDate = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })

// Pure: what the page shows. Null when there's nothing to say about this copy.
function versionSummary(local, latest, inNews = null) {
  if (!local) return null
  const text = local.version ? `v${local.version}`
    : local.build ? `Build ${local.build}`
      : local.date ? `Files from ${new Date(local.date).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}`
        : null
  if (!text) return null
  const state = versionState(local, latest, inNews)
  const mine = local.version ? `version ${local.version}` : local.build ? `build ${local.build}` : "no version number in its files"
  const lines = [`Your copy: ${mine}${local.date ? `, from ${fullDate(local.date)}` : ''}.`]
  if (latest) {
    const theirs = latest.version ? `version ${latest.version}` : latest.build ? `build ${latest.build}` : null
    const when = latest.at ? `updated ${fullDate(latest.at)}` : null
    if (theirs || when) lines.push(`Steam: ${[theirs, when].filter(Boolean).join(', ')}.`)
  }
  if (inNews && !(local.build && latest?.build) && !(local.version && latest?.version)) {
    lines.push(inNews.newer > 0
      ? `Steam's news names your version${inNews.since ? ` (${fullDate(inNews.since)})` : ''}, and ${inNews.newer} update${inNews.newer === 1 ? '' : 's'} came after it.`
      : `Steam's newest patch notes name your version${inNews.since ? ` (${fullDate(inNews.since)})` : ''}.`)
  }
  return { text, state, hint: lines.join(' ') }
}

// The tag and, for its window on the game page, everything it was decided from.
// `force`: "Check again", past the caches.
async function getVersion(gameId, { force = false } = {}) {
  const game = require('../db/queries/games').getGame(gameId)
  if (!game) return null
  const local = await readLocal(game)
  if (!local) return null
  let latest = null
  try { latest = await latestOnSteam(game.steam_app_id, { force }) }
  catch (e) { logger.warn('gameVersion: Steam check failed', { message: e.message }) }
  // No build or version to compare: what the files' dates prove, if anything.
  let dates = null, proof = null
  const patch = (latest?.news || []).filter(n => n.patch && !consoleOnly(n.title)).sort((a, b) => b.date - a.date)[0] || null
  if (latest && !(local.build && latest.build) && !(local.version && latest.version)) {
    if (force) datesCache.delete(local.top)
    dates = await fileDates(local.top)
    proof = datesProve(dates, latest, patch?.date || null)
    if (proof.say) local.proven = proof.say
  }
  const inNews = versionInNews(local.version, latest?.news)
  const summary = versionSummary(local, latest, inNews)
  const details = summary ? {
    appid: Number(game.steam_app_id) || null,
    checkedAt: Date.now(),
    local: { version: local.version, versionFrom: local.versionFrom, build: local.build, buildFrom: local.buildFrom, date: local.date, dateFrom: local.dateFrom },
    dates: dates && { newest: dates.newest, rewritten: dates.rewritten, installedAt: dates.installedAt, why: proof?.why || null, patch: proof?.why === 'patch-after' ? patch : null },
    latest: latest ? { version: latest.version, build: latest.build, at: latest.at, newest: (latest.news || []).find(n => n.patch) || null } : null,
    inNews,
  } : null
  if (!local.newerCopy) return summary && { ...summary, details }
  return { ...(summary || {}), details, newerCopy: local.newerCopy }
}

module.exports = {
  getVersion, readLocal, latestOnSteam, readExeVersion, datesProve,
  parseVersionBlock, cleanVersion, exeVersion, buildFromBranches, buildFromManifest, versionInFolder,
  versionInTitle, newsFacts, compareVersions, versionState, versionSummary, versionInNews,
  loaderTargetFromIni, loaderTarget, pickNewerCopy,
}
