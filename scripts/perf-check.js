'use strict'

// Speed check: the real app on a throwaway profile with a big pretend library (500 games,
// 30,000 sessions, 20,000 achievements; the same library every run, so runs compare), or with
// PERF_REAL=1 a copy of your own library (keys, accounts and backup folders removed).
// Off screen, muted, never focused, no network. Measures:
//   - start until the Library shows its cards
//   - each page: time until its content shows, and until it stops moving
//   - every request to the background process (slowest first), and any freeze there
//   - graphics memory after scrolling the whole Library
//   - Finished, Year review, XP and Library list query times, plus a fingerprint of their
//     results, so a faster query can be checked to give exactly the same answer
//
//   npx vite build && electron scripts/perf-check.js            (PERF_OUT=file.json to save)
//
// Development only: build.files leaves scripts/ out of the installer.

const { app, BrowserWindow, session, ipcMain, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')
const { performance, monitorEventLoopDelay } = require('perf_hooks')

const root = path.join(__dirname, '..')
const REAL = process.env.PERF_REAL === '1'
const OUT = process.env.PERF_OUT || null
const N_GAMES = 500, N_SESS = 30000, ACH_PER = 40, N_UNLOCK = 8000
// PERF_IDLE=1: KoZo left open on the Library for PERF_IDLE_SEC seconds (default 180), signed
// in to the phone sync against a stand-in phone service here (PERF_IDLE_SYNC=0: not signed
// in; PERF_PHONE=0: no phone open, the 45 s loop). Reports every stall of the main process
// with the slow jobs behind it (electron/lib/slowJob.js) and every hitch in the window's
// frames (a player: "120fps drops suddenly to 2fps").
const IDLE = process.env.PERF_IDLE === '1'
const IDLE_SEC = Number(process.env.PERF_IDLE_SEC) || 180
const IDLE_SYNC = IDLE && process.env.PERF_IDLE_SYNC !== '0'
const PHONE_OPEN = process.env.PERF_PHONE !== '0'
if (!fs.existsSync(path.join(root, 'renderer-dist', 'index.html'))) { console.error('run `npx vite build` first'); process.exit(2) }

// Off screen and muted; the overlay is see-through and off screen too.
{
  const realTop = BrowserWindow.prototype.setAlwaysOnTop
  BrowserWindow.prototype.setAlwaysOnTop = function (...a) { try { this.setOpacity(0); this.setPosition(-3000, 60) } catch {} return realTop.apply(this, a) }
}
BrowserWindow.prototype.show = function () { this.showInactive() }
BrowserWindow.prototype.focus = function () {}
app.on('browser-window-created', (_e, w) => { try { w.setPosition(-3000, 60); w.webContents.setBackgroundThrottling(false); w.webContents.setAudioMuted(true) } catch {} })
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('mute-audio')
// Memory is read after a forced clean-up (gc), or it swings 100 MB+ from run to run.
app.commandLine.appendSwitch('js-flags', '--expose-gc')
// No network from the background process (axios follows these); the window's is cancelled below.
// PERF_ONLINE=1: network on (Steam's store and its pictures, as a real search uses them).
const ONLINE = process.env.PERF_ONLINE === '1'
if (!ONLINE) process.env.HTTPS_PROXY = process.env.HTTP_PROXY = 'http://127.0.0.1:9'

// Every request to the background process, timed.
let where = 'start'
const ipcStats = {}
const realHandle = ipcMain.handle.bind(ipcMain)
// PERF_RECORD=file.json: every answer the window got, kept to replay the same pages elsewhere
// (the WebView2 comparison in the scratchpad). Stays on this PC; it holds your library.
const recorded = process.env.PERF_RECORD ? [] : null
ipcMain.handle = (ch, fn) => realHandle(ch, async (...a) => {
  const t = performance.now()
  let out
  try { out = await fn(...a); return out } finally {
    if (recorded && recorded.length < 20000) { try { recorded.push({ ch, args: JSON.parse(JSON.stringify(a.slice(1))), out: JSON.parse(JSON.stringify(out ?? null)) }) } catch {} }
    const d = performance.now() - t
    const s = ipcStats[ch] || (ipcStats[ch] = { n: 0, total: 0, max: 0, maxAt: '' })
    s.n++; s.total += d
    if (d > s.max) { s.max = d; s.maxAt = where }
  }
})

const realDb = path.join(app.getPath('appData'), 'KoZo', 'kozo.db')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kozo-perf-'))
app.setPath('userData', tmp)
app.setPath('documents', path.join(tmp, 'Documents'))
process.env.KOZO_SMOKE = '1'
process.env.KOZO_RENDERER = 'dist'
// The app icons are drawn once per profile and kept (electron/appIcon.js); reuse them so a run
// measures a usual start, not the very first one.
try { fs.cpSync(path.join(app.getPath('appData'), 'KoZo', 'icon-cache'), path.join(tmp, 'icon-cache'), { recursive: true }) } catch {}
if (!fs.existsSync(path.join(tmp, 'icon-cache'))) { try { const ic = require(path.join(root, 'electron', 'appIcon.js')); ic.getWindowImage(); ic.getTrayImage() } catch {} }
// PERF_CACHES=1: your Steam store caches (Steam's calendar, Upcoming, picks, Discounts, the save
// manifest; store data only, nothing of yours), so a start reads what a real start reads: a
// fresh profile has none, and the maker's start froze in upcomingWarm while this check didn't.
if (process.env.PERF_CACHES === '1') {
  for (const f of ['steam-calendar.json', 'upcoming-cache.json', 'picks-cache.json', 'steam-foryou.json', 'deals-cache.json', 'save-manifest.json']) {
    try { fs.copyFileSync(path.join(app.getPath('appData'), 'KoZo', f), path.join(tmp, f)) } catch {}
  }
}

// Same numbers every run.
let seed = 20261109
const rand = () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
const rnd = (n) => Math.floor(rand() * n)
const pick = (a) => a[rnd(a.length)]

function buildLibrary() {
  const D = require(path.join(root, 'node_modules', 'better-sqlite3'))
  const dbFile = path.join(tmp, 'kozo.db')
  if (fs.existsSync(realDb)) {
    const real = new D(realDb, { readonly: true, fileMustExist: true })
    real.exec(`VACUUM INTO '${dbFile.replace(/\\/g, '/').replace(/'/g, "''")}'`)
    real.close()
  }
  const db = new D(dbFile)
  if (!fs.existsSync(realDb)) { db.close(); return }   // a fresh profile: the app makes its own tables
  // PERF_KEEP_STEAM=1: your Steam account settings stay (nothing is sent: the network is off),
  // to see what a library connected to Steam costs, as the installed app has it.
  db.prepare(`DELETE FROM settings WHERE key LIKE 'gdrive%' OR (key LIKE 'steam%' AND ${process.env.PERF_KEEP_STEAM === '1' ? '0' : '1'}) OR key IN ('steamgriddb_key','discord_client_id','discord_presence','auto_backup_dir','saves_backup_dir','backup_base','backup_copy_dir','sync_folder','install_id','auto_detect_steam','profile_avatar_path','profile_banner_path')`).run()
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('onboarding_done', '1')`).run()
  if (IDLE_SYNC) db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('cloud_token', ?)`).run('raw:' + Buffer.from('perf-token').toString('base64'))
  else db.prepare(`DELETE FROM settings WHERE key = 'cloud_token'`).run()
  if (REAL) { db.close(); return }

  db.exec('DELETE FROM achievement_unlocks; DELETE FROM achievements; DELETE FROM sessions; DELETE FROM custom_list_games; DELETE FROM game_list; DELETE FROM games;')
  // One 600x900 cover, copied per game (the size KoZo stores covers at).
  const cover = nativeImage.createFromPath(path.join(root, 'build', 'icon.png')).resize({ width: 600, height: 900 }).toJPEG(85)
  // PERF_IDLE: a different photo-like cover per game (cut from the site's share picture), as a
  // real library has; a flat icon copied 500 times turns into JPEGs far faster than covers do.
  const photo = IDLE ? nativeImage.createFromPath(path.join(root, 'site', 'assets', 'og.jpg')) : null
  const coverFor = (i) => {
    if (!photo || photo.isEmpty()) return cover
    const { width, height } = photo.getSize()
    const w = Math.round(height * 2 / 3), x = (i * 37) % Math.max(1, width - w)
    return photo.crop({ x, y: 0, width: w, height }).resize({ width: 600, height: 900 }).toJPEG(85)
  }
  const GEN = ['Action', 'RPG', 'Indie', 'Strategy', 'Puzzle', 'Adventure', 'Shooter', 'Simulation', 'Racing', 'Horror']
  const ST = ['playing', 'finished', 'not_started', 'dropped', 'on_hold', 'playing', 'finished']
  const lib = path.join(tmp, 'lib'), ban = path.join(tmp, 'banners')
  fs.mkdirSync(ban, { recursive: true })
  const insG = db.prepare(`INSERT INTO games (name, exe_name, install_path, banner_local_path, source, is_cracked, is_installed, completion_status, genres, is_favorite) VALUES (?,?,?,?,?,?,1,?,?,?)`)
  const ids = []
  db.transaction(() => {
    for (let i = 1; i <= N_GAMES; i++) {
      const dir = path.join(lib, `Test Game ${i}`)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `TestGame${i}.exe`), 'MZ')
      const b = path.join(ban, `test-${i}.jpg`)
      fs.writeFileSync(b, coverFor(i))
      const noLauncher = i % 3 === 0
      ids.push(insG.run(`Test Game ${i}`, `TestGame${i}.exe`, dir, b, noLauncher ? 'cracked' : 'manual', noLauncher ? 1 : 0, pick(ST), JSON.stringify([pick(GEN), pick(GEN)]), i % 25 === 0 ? 1 : 0).lastInsertRowid)
    }
  })()
  const insS = db.prepare(`INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, idle_seconds) VALUES (?,?,?,?,?)`)
  const anchor = Date.UTC(2026, 10, 1), span = 3 * 365 * 864e5
  const byGame = {}
  db.transaction(() => {
    for (let k = 0; k < N_SESS; k++) {
      const g = ids[Math.floor(Math.pow(rand(), 2) * ids.length)]   // a few games played a lot
      const st = anchor - rnd(span), dur = 600 + rnd(10200), idle = rnd(300)
      const end = new Date(st + (dur + idle) * 1000).toISOString()
      const id = insS.run(g, new Date(st).toISOString(), end, dur, idle).lastInsertRowid
      ;(byGame[g] = byGame[g] || []).push({ id, end })
    }
  })()
  db.exec(`UPDATE games SET total_playtime_seconds = COALESCE((SELECT SUM(duration_seconds) FROM sessions s WHERE s.game_id = games.id), 0),
    first_played_at = (SELECT MIN(started_at) FROM sessions s WHERE s.game_id = games.id), last_played_at = (SELECT MAX(ended_at) FROM sessions s WHERE s.game_id = games.id)`)
  const insA = db.prepare(`INSERT INTO achievements (game_id, steam_api_name, display_name, description, global_unlock_percent) VALUES (?,?,?,?,?)`)
  const achs = []
  db.transaction(() => { for (const g of ids) for (let j = 1; j <= ACH_PER; j++) achs.push({ g, id: insA.run(g, `ACH_${j}`, `Achievement ${j}`, `Do thing number ${j}`, rand() * 90).lastInsertRowid }) })()
  const insU = db.prepare(`INSERT OR IGNORE INTO achievement_unlocks (achievement_id, session_id, unlocked_at, source) VALUES (?,?,?,?)`)
  db.transaction(() => {
    for (let k = 0; k < N_UNLOCK; k++) {
      const a = pick(achs), ss = byGame[a.g], s = ss ? pick(ss) : null
      insU.run(a.id, s ? s.id : null, s ? s.end : new Date(anchor - rnd(span)).toISOString(), a.g % 3 === 0 ? 'crack' : 'steam')
    }
  })()
  const insL = db.prepare(`INSERT INTO game_list (game_id, name, status, rating, planned_month, display_order) VALUES (?,?,?,?,?,?)`)
  const months = [...Array(8)].map((_, i) => { const d = new Date(anchor); d.setUTCMonth(d.getUTCMonth() - 3 + i); return d.toISOString().slice(0, 7) })
  db.transaction(() => {
    ids.forEach((g, i) => insL.run(g, `Test Game ${i + 1}`, pick(['playing', 'finished', 'want_to_play', 'on_hold', 'dropped']), i % 4 === 0 ? 1 + rnd(10) : null, i % 5 === 0 ? pick(months) : null, i))
    for (let i = 0; i < 300; i++) insL.run(null, `Wanted Game ${i}`, pick(['want_to_play', 'upcoming', 'want_to_play']), null, i % 4 === 0 ? pick(months) : null, 1000 + i)
  })()
  db.close()
}

const sleep = (t) => new Promise(r => setTimeout(r, t))
const ms = (n) => Math.round(n)
const hash = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex').slice(0, 12)

// Built before KoZo's main code loads: it opens the database as soon as the app is ready.
buildLibrary()
// Background freezes: a 50 ms timer that fires late (watched from here on, after the build).
const stalls = []
{ let last = performance.now(); setInterval(() => { const now = performance.now(); const late = now - last - 50; if (late > 80) stalls.push({ at: where, ms: ms(late) }); last = now }, 50).unref() }
const eld = monitorEventLoopDelay({ resolution: 10 }); eld.enable()
// PERF_PROFILE=1: what the background process spends its time on from start until the
// Library is up, as the functions that took longest themselves (and a .cpuprofile beside OUT).
let profiler = null
if (process.env.PERF_PROFILE === '1') {
  const inspector = require('inspector')
  profiler = new inspector.Session()
  profiler.connect()
  profiler.post('Profiler.enable')
  profiler.post('Profiler.setSamplingInterval', { interval: 500 })
  profiler.post('Profiler.start')
}
function stopProfile() {
  return new Promise((resolve) => {
    if (!profiler) return resolve(null)
    profiler.post('Profiler.stop', (err, res) => {
      if (err || !res) return resolve(null)
      const p = res.profile
      if (OUT) fs.writeFileSync(OUT.replace(/\.json$/, '') + '.cpuprofile', JSON.stringify(p))
      const dt = {}; const byId = new Map(p.nodes.map(n => [n.id, n]))
      for (let i = 0; i < p.samples.length; i++) { const id = p.samples[i]; dt[id] = (dt[id] || 0) + (p.timeDeltas[i] || 0) }
      const self = {}
      for (const [id, us] of Object.entries(dt)) {
        const n = byId.get(Number(id)); const f = n.callFrame
        if (/^\((idle|program|garbage collector)\)$/.test(f.functionName)) continue
        const key = `${f.functionName || '(anonymous)'} ${String(f.url).replace(/^.*[\\/](electron|node_modules)[\\/]/, '$1/')}:${f.lineNumber + 1}`
        self[key] = (self[key] || 0) + us
      }
      resolve(Object.entries(self).sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, us]) => `${Math.round(us / 1000)} ms  ${k}`))
    })
  })
}
// The stand-in phone service: answers what KoZo's phone sync asks, counts the calls.
const cloudCalls = {}
if (IDLE_SYNC) {
  const srv = require('http').createServer((req, res) => {
    const key = `${req.method} ${req.url.replace(/\/(img|parts)\/[^?/]+/, '/$1/:x').split('?')[0]}`
    cloudCalls[key] = (cloudCalls[key] || 0) + 1
    req.resume()
    req.on('end', () => {
      const body = req.url.startsWith('/v1/ops') && req.method === 'GET' ? { ops: [], phoneActive: PHONE_OPEN }
        : req.url.startsWith('/v1/img/have') ? { have: [] } : {}
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
    })
  })
  srv.listen(0, '127.0.0.1', () => { process.env.KOZO_CLOUD_URL = `http://127.0.0.1:${srv.address().port}` })
  srv.unref()
}
const tMain = performance.now()
const main = require(path.join(root, 'electron', 'main.js'))

app.whenReady().then(async () => {
  if (!ONLINE) session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (d, cb) => cb({ cancel: !/^https?:\/\/(localhost|127\.0\.0\.1)/.test(d.url) }))

  let win
  for (let i = 0; i < 600 && !win; i++) {
    const w = main.getMainWindow()
    if (w && !w.isDestroyed() && !w.webContents.isLoading() && w.webContents.getURL()) win = w
    else await sleep(50)
  }
  const wc = win.webContents
  win.setContentSize(1400, 880)
  const ev = (code) => wc.executeJavaScript(code, true)
  for (let i = 0; i < 400; i++) { if (await ev(`document.querySelectorAll('.app-main [data-gpnav]').length > 2`).catch(() => false)) break; await sleep(50) }
  const startMs = ms(performance.now() - tMain)
  // The window itself: first paint, and how long its own start blocked it (script + first render).
  const paint = await ev(`new Promise(res => {
    const fcp = performance.getEntriesByType('paint').find(e => e.name === 'first-contentful-paint')?.startTime
    let blocked = 0
    try { new PerformanceObserver(() => {}).observe({ type: 'longtask', buffered: true }) } catch {}
    try { for (const e of performance.getEntriesByType('longtask')) blocked += e.duration } catch {}
    res({ firstPaint: Math.round(fcp || 0), cardsAt: Math.round(performance.now()), scriptsKB: Math.round(performance.getEntriesByType('resource').filter(r => /\\.js$/.test(r.name)).reduce((s, r) => s + (r.decodedBodySize || 0), 0) / 1024) })
  })`).catch(() => null)

  // Behave as if someone were looking at the window; close one-time dialogs.
  await ev(`(() => { document.hasFocus = () => true; const el = document.documentElement; const off = () => { if (el.hasAttribute('data-inactive')) el.removeAttribute('data-inactive') }; new MutationObserver(off).observe(el, { attributes: true, attributeFilter: ['data-inactive'] }); off(); return true })()`)
  setInterval(() => { ev("[...document.querySelectorAll('[role=dialog]')].forEach(d => [...d.querySelectorAll('button')].find(b => /^(OK|Not now|Close|Skip)$/i.test(b.innerText.trim()))?.click()); true").catch(() => {}) }, 700)
  await sleep(4000)
  const profileTop = await stopProfile()
  if (profileTop) { console.log('Start, longest functions (own time):'); for (const l of profileTop) console.log('  ' + l) }
  // PERF_START_ONLY=1: only the start (to compare starts over a few quick runs).
  if (process.env.PERF_START_ONLY === '1') {
    const memMb = Math.round(app.getAppMetrics().filter(m => m.type === 'Tab').reduce((s, m) => s + (m.memory.privateBytes || m.memory.workingSetSize), 0) / 1024)
    console.log(`START ${startMs} ms | first paint ${paint?.firstPaint} ms | scripts ${paint?.scriptsKB} KB | window memory ${memMb} MB | freezes ${stalls.filter(s => s.at === 'start').map(s => s.ms).join(',') || 'none'}`)
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 300)
  }

  // PERF_SEARCH=1 (with PERF_CACHES=1 for your Steam calendar): Upcoming's search typed a letter
  // at a time, as a person types (the maker: "a lag when I search on a game in the upcoming").
  // Each letter: the time until the window has drawn the result, the window's long tasks, and
  // main-process stalls. PERF_SEARCH_WORDS=a,b picks the words, PERF_SEARCH_COUNT the calendar's
  // Game count (0 = All), PERF_SEARCH_TABS=steam,tba the tabs.
  if (process.env.PERF_SEARCH === '1') {
    const words = (process.env.PERF_SEARCH_WORDS || 'resident evil,sim').split(',')
    const tabs = (process.env.PERF_SEARCH_TABS || 'steam,tba').split(',')
    const count = process.env.PERF_SEARCH_COUNT
    // PERF_LOOK='{"glow":"strong",...}' (and PERF_ACCENT='#a78bfa'): a look to measure in, such as
    // the maker's (Strong glow and the moving glow make every redraw cost more).
    if (process.env.PERF_LOOK || process.env.PERF_ACCENT) {
      const was = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data || '{}')`)
      const look = { ...JSON.parse(was || '{}'), ...JSON.parse(process.env.PERF_LOOK || '{}') }
      await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(JSON.stringify(look))}), ${process.env.PERF_ACCENT ? `window.kozo.api.settings.set('accent_color', ${JSON.stringify(process.env.PERF_ACCENT)})` : 'null'}]).then(() => true)`)
      wc.reload(); await sleep(3000)
      await ev(`(() => { document.hasFocus = () => true; const el = document.documentElement; const off = () => { if (el.hasAttribute('data-inactive')) el.removeAttribute('data-inactive') }; new MutationObserver(off).observe(el, { attributes: true, attributeFilter: ['data-inactive'] }); off(); return true })()`)
    }
    await ev(`localStorage.setItem('kozo:calendar:view', 'steam'); ${count != null ? `localStorage.setItem('kozo:calendar:count', ${JSON.stringify(count)});` : ''} location.hash = '#/upcoming'; true`)
    for (let i = 0; i < 300; i++) { if (await ev(`!!document.querySelector('[data-steam-weeks] [data-cap]')`).catch(() => false)) break; await sleep(100) }
    await sleep(4000)
    const items = await ev(`document.querySelector('[data-steam-weeks]')?.innerText.match(/(\\d+) games? in these weeks/)?.[1] || '?'`)
    await ev(`(() => {
      window.__lts = []
      new PerformanceObserver(l => { for (const e of l.getEntries()) window.__lts.push({ at: e.startTime, ms: e.duration }) }).observe({ type: 'longtask', buffered: false })
      window.__gapsS = []; let last = performance.now()
      const f = (now) => { const g = now - last; if (g > 50) window.__gapsS.push({ at: now, ms: g }); last = now; requestAnimationFrame(f) }
      requestAnimationFrame(f)
      window.__type = (q) => new Promise(res => {
        const el = document.querySelector('[data-upcoming-search] input')
        const t0 = performance.now()
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, q)
        el.dispatchEvent(new Event('input', { bubbles: true }))
        requestAnimationFrame(() => requestAnimationFrame(() => res(performance.now() - t0)))
      })
      return true
    })()`)
    const results = []
    for (const tab of tabs) {
      await ev(`document.querySelector('[data-upcoming-tab=${tab}]').click(); true`); await sleep(2500)
      for (const word of words) {
        where = `upcoming search: ${tab}, "${word}"`
        const s0 = stalls.length
        const p0 = await ev('performance.now()')
        const lat = []
        for (let i = 1; i <= word.length; i++) { lat.push(await ev(`window.__type(${JSON.stringify(word.slice(0, i))})`)); await sleep(130) }
        await sleep(2500)   // Steam's store search and any later weeks come in here
        const back = []
        for (let i = word.length - 1; i >= 0; i--) { back.push(await ev(`window.__type(${JSON.stringify(word.slice(0, i))})`)); await sleep(130) }
        await sleep(1500)
        const w = await ev(`({ lt: window.__lts.filter(e => e.at >= ${p0}), gaps: window.__gapsS.filter(e => e.at >= ${p0}) })`)
        const r = (a) => Math.round(a)
        const sorted = [...lat].sort((a, b) => a - b)
        results.push({ tab, word, typing: lat.map(r), median: r(sorted[Math.floor(sorted.length / 2)]), worst: r(Math.max(...lat)), deleting: back.map(r),
          longTasks: w.lt.length, longTaskMs: r(w.lt.reduce((s, e) => s + e.ms, 0)), worstLongTask: r(Math.max(0, ...w.lt.map(e => e.ms))),
          worstFrameGap: r(Math.max(0, ...w.gaps.map(e => e.ms))), mainStalls: stalls.slice(s0).map(s => s.ms) })
      }
    }
    console.log(`\nUPCOMING SEARCH, Steam calendar ${items} games (Game count ${count ?? 'default'})`)
    for (const x of results) {
      console.log(`  ${x.tab} "${x.word}": per letter median ${x.median} ms, worst ${x.worst} ms | long tasks ${x.longTasks} (${x.longTaskMs} ms, worst ${x.worstLongTask} ms) | worst frame gap ${x.worstFrameGap} ms | main stalls ${x.mainStalls.join(',') || 'none'}`)
      console.log(`    typing: ${x.typing.join(' ')} | deleting: ${x.deleting.join(' ')}`)
    }
    if (OUT) fs.writeFileSync(OUT, JSON.stringify({ items, count, results }, null, 1))
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // PERF_SESSION=1: a whole play session, a harmless Windows program run under a game's name:
  // KoZo sees it start, tracks 75 s, sees it end, then the after-play backup 30 s later. Every
  // stall of the main process on the way, with the freeze lines (and their "where") from the
  // log (issue #55: freezes around a game's start and end that had no name).
  if (process.env.PERF_SESSION === '1') {
    const E = (p) => require(path.join(root, 'electron', ...p.split('/')))
    const { spawn } = require('child_process')
    const db = E('db/database.js').getDb()
    const settingsQ = E('db/queries/settings.js')
    const pw = E('services/processWatcher.js')
    const home = path.join(os.homedir(), `kozo-perf-session-${process.pid}`)
    const dir = path.join(home, 'Perf Session Game', 'Binaries', 'Win64')
    // No game-like name: the KoZo you have installed watches this PC too and would ask about a
    // "forgotten game" called -Shipping (it did on 2026-12-15).
    const exe = 'PerfSessionTest.exe'
    const saveDir = path.join(home, 'Saves')
    fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(saveDir, { recursive: true })
    fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), path.join(dir, exe))
    for (let i = 0; i < 12; i++) fs.writeFileSync(path.join(saveDir, `slot${i}.sav`), crypto.randomBytes(400 * 1024))
    settingsQ.setSetting('saves_backup_dir', path.join(tmp, 'KoZo Backup', 'Saves'))
    settingsQ.setSetting('auto_save_backup_enabled', '1')
    // PERF_SESSION_TRAY=1: "Hide KoZo in the tray when a game starts" on, and memory as Task
    // Manager shows it halfway through the session.
    const trayOn = process.env.PERF_SESSION_TRAY === '1'
    if (trayOn) settingsQ.setSetting('minimize_on_play', '1')
    const memNow = () => new Promise((resolve) => {
      const m = app.getAppMetrics()
      require('child_process').execFile('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { @(${m.map(x => x.pid).join(',')}) -contains $_.IDProcess } | Select-Object IDProcess, WorkingSetPrivate | ConvertTo-Json -Compress`], { windowsHide: true }, (err, out) => {
        const ws = new Map(); try { for (const r of [].concat(JSON.parse(out))) ws.set(r.IDProcess, Math.round(r.WorkingSetPrivate / 1048576)) } catch {}
        const rows = m.map(x => `${ws.get(x.pid) ?? '?'} ${x.type === 'Browser' ? 'main' : x.type === 'Tab' ? 'page' : x.type === 'GPU' ? 'graphics' : x.serviceName ? x.serviceName.replace(/^.*\./, '') : x.type}`)
        resolve(`${m.reduce((a, x) => a + (ws.get(x.pid) || 0), 0)} MB (${rows.join(', ')})`)
      })
    })
    const id = db.prepare(`INSERT INTO games (name, exe_name, install_path, source, is_installed, save_paths) VALUES (?,?,?,?,1,?)`).run('Perf Session Game', exe, path.dirname(path.dirname(dir)), 'manual', JSON.stringify([saveDir])).lastInsertRowid
    // An evening's look around first, so there is something to let go of.
    if (trayOn) {
      for (const h of ['#/game-list', '#/upcoming', '#/deals', '#/profile', '#/']) { await ev(`location.hash = ${JSON.stringify(h)}; true`); await sleep(3000) }
      console.log(`Memory before the game, window open: ${await memNow()}`)
    }
    const t0 = performance.now()
    const st = []
    { let last = performance.now(); setInterval(() => { const now = performance.now(); if (now - last - 20 > 80) st.push({ at: +((now - t0) / 1000).toFixed(1), ms: ms(now - last - 20) }); last = now }, 20).unref() }
    const marks = []
    const mark = (m) => marks.push(`${((performance.now() - t0) / 1000).toFixed(1)} s ${m}`)
    const child = spawn(path.join(dir, exe), ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
    mark('game started ' + new Date().toISOString())
    let started = false
    pw.nudge()   // once: each nudge restarts its 2 s wait, so one a second never let the scan run
    for (let i = 0; i < 40 && !started; i++) { await sleep(1000); started = [...pw.getActiveSessions().entries()].some(([k, v]) => k == id || v?.game_id == id) }
    mark(started ? 'session started' : 'session NEVER started')
    if (trayOn) { await sleep(5000); mark(`main window: ${main.getMainWindow() && !main.getMainWindow().isDestroyed() ? (main.getMainWindow().isVisible() ? 'still shown' : 'hidden in the tray') : 'gone'}`) }
    await sleep(trayOn ? 70000 : 75000)
    if (trayOn) mark(`main window after 70 s: ${main.getMainWindow() && !main.getMainWindow().isDestroyed() ? 'still loaded' : 'unloaded'}; memory ${await memNow()}`)
    child.kill(); mark('game closed')
    for (let i = 0; i < 30 && [...pw.getActiveSessions().entries()].some(([k, v]) => k == id || v?.game_id == id); i++) await sleep(500)
    mark('session ended')
    await sleep(45000)
    const snaps = db.prepare('SELECT COUNT(*) n FROM sessions WHERE game_id = ?').get(id).n
    mark(`sessions recorded: ${snaps}`)
    let froze = []
    try { for (const f of fs.readdirSync(path.join(tmp, 'logs'))) for (const l of fs.readFileSync(path.join(tmp, 'logs', f), 'utf8').split('\n')) if (/main: froze|saveVault: .*backup|slow job|Session started|game started|Session ended|processWatcher|desktopProbe/.test(l)) froze.push(l.slice(12, 300)) } catch {}
    console.log('\nPLAY SESSION')
    for (const m of marks) console.log('  ' + m)
    console.log(`  stalls over 80 ms: ${st.map(s => `${s.ms} ms at ${s.at} s`).join(', ') || 'none'}`)
    for (const l of froze) console.log('  log: ' + l)
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // PERF_SAVES=1 (with PERF_REAL=1): finding each game's saves (saveDetect.confirmFor, "save
  // finder: one game" up to 662 ms in the maker's log), split into finding and sizing. Reads only.
  if (process.env.PERF_SAVES === '1') {
    const E = (p) => require(path.join(root, 'electron', ...p.split('/')))
    const sd = E('services/saveDetect.js')
    const games = E('db/database.js').getDb().prepare('SELECT * FROM games WHERE is_archived = 0').all()
    console.log(`\nSAVE FINDER, ${games.length} games (run twice: cold, then warm)`)
    for (let run = 1; run <= 2; run++) {
      let dSum = 0, sSum = 0
      for (const g of games) {
        let t = performance.now(); let found = []
        try { found = sd.detect(g).map(f => f.path) } catch {}
        const d = performance.now() - t
        t = performance.now(); for (const p of found) { try { sd.saveBytes(p, 1024 ** 3) } catch {} }
        const s = performance.now() - t
        dSum += d; sSum += s
        if (run === 1 && d + s > 40) console.log(`  ${String(ms(d)).padStart(5)} ms finding, ${String(ms(s)).padStart(5)} ms sizing ${found.length} folder(s)  ${g.name}`)
      }
      console.log(`  run ${run}: finding ${ms(dSum)} ms, sizing ${ms(sSum)} ms in all`)
    }
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // PERF_STEAM=1 (with PERF_REAL=1): the start's Steam stats sweep, one game at a time, with the
  // longest stall of each (issue #55: "startupCatchUp: Steam stats files 440 ms"). Reads this
  // PC's Steam files, never writes them; unlocks found go into the throwaway copy only.
  if (process.env.PERF_STEAM === '1') {
    const E = (p) => require(path.join(root, 'electron', ...p.split('/')))
    const ssw = E('services/steamStatsWatcher.js')
    const db = E('db/database.js').getDb()
    const games = db.prepare('SELECT id, name FROM games WHERE steam_app_id IS NOT NULL AND IFNULL(is_cracked,0) != 1').all()
    console.log(`\nSTEAM STATS SWEEP, ${games.length} Steam games, Steam at ${ssw.getSteamPath() ? 'found' : 'not found'}`)
    if (process.env.PERF_PROFILE === '1') { profiler = new (require('inspector').Session)(); profiler.connect(); profiler.post('Profiler.enable'); profiler.post('Profiler.setSamplingInterval', { interval: 200 }); profiler.post('Profiler.start') }
    for (const g of games) {
      let worst = 0, last = performance.now()
      const iv = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last - 10); last = now }, 10)
      const t = performance.now()
      let syncMs = 0, r = null
      try { const p = ssw.scanGameOnce(g.id); syncMs = performance.now() - t; r = await p } catch (e) { r = { error: e.message } }
      const total = performance.now() - t
      await sleep(50); clearInterval(iv)
      console.log(`  ${String(ms(syncMs)).padStart(5)} ms before its first wait, ${String(ms(total)).padStart(5)} ms in all, longest stall ${ms(Math.max(worst, syncMs))} ms  ${g.name}${r?.added ? ` (+${r.added})` : ''}`)
    }
    const top = await stopProfile()
    if (top) { console.log('Longest functions:'); for (const l of top.slice(0, 15)) console.log('  ' + l) }
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // PERF_TRAY=1 (with PERF_REAL=1 PERF_CACHES=1 for your own library): memory as Task Manager
  // shows it (each process's private working set), with the window open, then in the tray:
  // KoZo unloads the window 60 s after it is hidden and may end the graphics process 30 s
  // later (gpuTrim). PERF_TRAY_SEC: how long it stays in the tray (default 150).
  if (process.env.PERF_TRAY === '1') {
    const { execFile } = require('child_process')
    const privateWs = (pids) => new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { @(${pids.join(',')}) -contains $_.IDProcess } | Select-Object IDProcess, WorkingSetPrivate | ConvertTo-Json -Compress`], { windowsHide: true }, (err, out) => {
        const m = new Map()
        try { for (const r of [].concat(JSON.parse(out))) m.set(r.IDProcess, Math.round(r.WorkingSetPrivate / 1048576)) } catch {}
        resolve(m)
      })
    })
    const samples = []
    const mem = async (label) => {
      if (!win.isDestroyed()) await ev('window.gc && window.gc(); true').catch(() => {})
      await sleep(2500)
      const metrics = app.getAppMetrics()
      const ws = await privateWs(metrics.map(m => m.pid))
      const rows = metrics.map(m => ({ type: m.type === 'Browser' ? 'background (main)' : m.type === 'Tab' ? 'window' : m.type === 'GPU' ? 'graphics' : m.serviceName ? `${m.type} (${m.serviceName.replace(/^.*\./, '')})` : m.type, pid: m.pid, mb: ws.get(m.pid) ?? null }))
      const mu = process.memoryUsage()
      samples.push({ label, total: rows.reduce((s, r) => s + (r.mb || 0), 0), rows, heapMb: Math.round(mu.heapUsed / 1048576), mu: `heap ${Math.round(mu.heapTotal / 1048576)} MB (used ${Math.round(mu.heapUsed / 1048576)}), outside the heap ${Math.round(mu.external / 1048576)} MB` })
    }
    const bootLookAnswer = recorded ? await ev('window.kozo.ui.bootLook()').catch(() => null) : null
    where = 'tray: window open'
    await ev(`location.hash = '#/'; true`); await sleep(6000)
    await mem('Window open on the Library')
    const perPage = []
    for (const h of ['#/game-list', '#/upcoming', '#/deals', '#/activity?tab=overview', '#/profile', '#/']) {
      await ev(`location.hash = ${JSON.stringify(h)}; true`); await sleep(3500)
      // PERF_TRAY_PAGES=1: the graphics and window processes after each page.
      if (process.env.PERF_TRAY_PAGES === '1') {
        const m = app.getAppMetrics(); const ws = await privateWs(m.map(x => x.pid))
        const of = (t) => m.filter(x => x.type === t).reduce((a, x) => a + (ws.get(x.pid) || 0), 0)
        perPage.push(`${h}: graphics ${of('GPU')} MB, window ${of('Tab')} MB`)
      }
    }
    if (perPage.length) console.log('After each page:\n  ' + perPage.join('\n  '))
    await mem('Window open, after 6 pages')
    where = 'tray'
    win.hide()
    await sleep(30000)
    await mem('Closed to the tray, 30 s later (window still loaded)')
    await sleep(Math.max(0, (Number(process.env.PERF_TRAY_SEC) || 150) * 1000 - 30000))
    await mem(`In the tray, ${Number(process.env.PERF_TRAY_SEC) || 150} s later (window unloaded)`)
    // Back from the tray, then an overlay message: each with its stalls (issue #55: freezes as
    // the window opened, and as the overlay came up).
    const stallsDuring = async (fn, waitMs) => {
      const st = []; let last = performance.now()
      const iv = setInterval(() => { const now = performance.now(); if (now - last - 20 > 80) st.push(ms(now - last - 20)); last = now }, 20)
      fn(); await sleep(waitMs); clearInterval(iv)
      return st
    }
    where = 'tray: window opened again'
    const reopen = await stallsDuring(() => main.showFromAnywhere(), 8000)
    where = 'tray: overlay message'
    win.hide && main.getMainWindow()?.hide()
    const overlay = await stallsDuring(() => require(path.join(root, 'electron', 'overlayWindow.js')).sendNotice({ title: 'Test', body: 'A test message' }), 6000)
    let trayLog = []
    try { for (const f of fs.readdirSync(path.join(tmp, 'logs'))) for (const l of fs.readFileSync(path.join(tmp, 'logs', f), 'utf8').split('\n')) if (/tray:|main: froze/.test(l)) trayLog.push(l.replace(/^\[[^\]]+\] /, '').slice(0, 260)) } catch {}
    console.log(`\nWindow opened again from the tray: stalls ${reopen.join(', ') || 'none'} ms; overlay message: ${overlay.join(', ') || 'none'} ms`)
    for (const l of trayLog) console.log('  log: ' + l)
    if (recorded) fs.writeFileSync(process.env.PERF_RECORD, JSON.stringify({ boot: bootLookAnswer, calls: recorded }))
    console.log(`\nMEMORY, Task Manager's way (private working set, MB). Library: ${REAL ? 'a copy of yours' : `${N_GAMES} test games`}`)
    for (const s of samples) {
      console.log(`  ${s.label}: ${s.total} MB (background: ${s.mu})`)
      for (const r of s.rows) console.log(`      ${String(r.mb).padStart(5)}  ${r.type}`)
    }
    if (OUT) fs.writeFileSync(OUT, JSON.stringify(samples, null, 1))
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // PERF_BACKUP=1: game-save backups and the Google Drive plan, each timed with the longest
  // stall of the main process while it ran (issue #55: a 40 MB save folder froze KoZo up to
  // 4.75 s after a session, and the before-play backup about 4 s at a game's start).
  if (process.env.PERF_BACKUP === '1') {
    const E = (p) => require(path.join(root, 'electron', ...p.split('/')))
    const settingsQ = E('db/queries/settings.js')
    const db = E('db/database.js').getDb()
    settingsQ.setSetting('saves_backup_dir', path.join(tmp, 'KoZo Backup', 'Saves'))
    settingsQ.setSetting('auto_save_backup_enabled', '1')
    const game = db.prepare('SELECT * FROM games ORDER BY id LIMIT 1').get()
    const saveDir = path.join(tmp, 'Saves', 'Perf Game')
    // 30 files, 40 MB, made of a few thousand repeated pieces with noise between: about as
    // compressible as real saves, and the slowest kind for gzip's strongest level.
    const tokens = [...Array(4096)].map(() => Buffer.from([...Array(8)].map(() => rnd(256))))
    const writeSaves = (round) => {
      fs.mkdirSync(saveDir, { recursive: true })
      const sizes = [12, 12, ...Array(28).fill(16 / 28)].map(mb => Math.round(mb * 1048576))
      sizes.forEach((n, i) => {
        const b = Buffer.alloc(n)
        for (let o = 0; o < n; o += 8) { if (rnd(5) === 0) b[o] = rnd(256); else tokens[(rnd(4096) + round) % 4096].copy(b, o) }
        fs.writeFileSync(path.join(saveDir, `slot${i}.sav`), b)
      })
    }
    writeSaves(1)
    db.prepare('UPDATE games SET save_paths = ? WHERE id = ?').run(JSON.stringify([saveDir]), game.id)
    const results = []
    const measure = async (name, fn) => {
      where = `backups: ${name}`
      await sleep(300)   // this script's own file writing just before is not the step's stall
      // PERF_PROFILE=1: the main process's longest functions during each step.
      if (process.env.PERF_PROFILE === '1') {
        profiler = new (require('inspector').Session)(); profiler.connect()
        profiler.post('Profiler.enable'); profiler.post('Profiler.setSamplingInterval', { interval: 500 }); profiler.post('Profiler.start')
      }
      const s0 = stalls.length, t = performance.now()
      const when = []
      { let last = performance.now(); var iv = setInterval(() => { const now = performance.now(); if (now - last - 20 > 80) when.push(`${ms(now - last - 20)} ms at ${ms(now - t)}`); last = now }, 20) }
      let r = null
      try { r = await fn() } catch (e) { r = { error: e.message } }
      const took = ms(performance.now() - t)
      await sleep(400)
      clearInterval(iv)
      if (process.env.PERF_BACKUP_WHEN === '1') console.log(`${name}: stalls ${when.join(', ') || 'none'}`)
      const top = await stopProfile()
      if (top) console.log(`${name}, longest functions:\n  ${top.slice(0, 8).join('\n  ')}`)
      const st = stalls.slice(s0).map(s => s.ms)
      results.push({ name, ms: took, worst: Math.max(0, ...st), stalls: st, result: r?.error || r?.skipped || (r?.files != null ? `${r.files} files` : r?.games ? `${r.games.length} game(s)` : r == null ? 'nothing' : 'done') })
    }
    const ipc = E('ipc.js')
    await measure('before-play, every file new (4 s budget)', () => E('services/autoSaveBackup.js').beforePlay(game))
    await measure('full backup, every file new', () => ipc.invoke('saves:backup', game.id).then(r => (r.ok ? r.data : { error: r.error })))
    writeSaves(2)
    await measure('full backup, every file changed', () => ipc.invoke('saves:backup', game.id).then(r => (r.ok ? r.data : { error: r.error })))
    await measure('full backup, nothing changed', () => ipc.invoke('saves:backup', game.id).then(r => (r.ok ? r.data : { error: r.error })))
    // 150 restore points for the Drive plan, copies of the newest.
    const vault = E('services/saveVault.js')
    const snaps = path.join(E('services/saveBackup.js').gameDir(game.name, String(game.id)), 'vault', 'snapshots')
    const newest = fs.readdirSync(snaps).filter(n => n.endsWith('.json')).sort().pop()
    const snap = JSON.parse(fs.readFileSync(path.join(snaps, newest), 'utf8'))
    for (let i = 0; i < 150; i++) { const id = `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T00-00-${String(i).padStart(3, '0')}Z_auto`; fs.writeFileSync(path.join(snaps, `${id}.json`), JSON.stringify({ ...snap, id, reason: 'auto' })) }
    await measure(`Google Drive plan, ${vault.listSnapshots(game).length} restore points`, () => E('services/googleDrive.js').localPlan())
    // The stall catcher (electron/lib/stallCatcher.js): a freeze made on purpose here must be
    // named in the log by this function's name.
    await sleep(11000)   // the watchdog writes one line per 10 s at most
    ;(function heldOnPurposeForTheStallCatcher() { const t = Date.now(); while (Date.now() - t < 1500) {} })()
    await sleep(2000)
    let caught = null
    try {
      const logs = path.join(tmp, 'logs')
      for (const f of fs.readdirSync(logs)) for (const l of fs.readFileSync(path.join(logs, f), 'utf8').split('\n')) { if (/main: froze/.test(l) && /heldOnPurposeForTheStallCatcher/.test(l)) caught = l; else if (/froze|stallCatcher/.test(l) && process.env.PERF_BACKUP_WHEN === '1') console.log('  log: ' + l.slice(0, 300)) }
    } catch {}
    console.log(`\nStall catcher: ${caught ? 'named the freeze: ' + caught.replace(/^.*main: froze/, 'froze') : 'did NOT name the freeze'}`)
    console.log('\nBACKUPS (40 MB save folder, 30 files)')
    for (const x of results) console.log(`  ${x.name.padEnd(48)} ${String(x.ms).padStart(6)} ms | longest stall ${x.worst} ms | ${x.result}${x.stalls.length > 1 ? ` | stalls ${x.stalls.join(',')}` : ''}`)
    if (OUT) fs.writeFileSync(OUT, JSON.stringify(results, null, 1))
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  if (IDLE) {
    where = 'idle on the Library'
    await ev(`location.hash = '#/'; true`); await sleep(3000)
    // Frame gaps in the window: a gap over 100 ms is a hitch someone sees.
    await ev(`(() => { window.__gaps = []; let last = performance.now(); const f = (now) => { const g = now - last; if (g > 100) window.__gaps.push({ at: Math.round(now), ms: Math.round(g) }); last = now; requestAnimationFrame(f) }; requestAnimationFrame(f); return true })()`)
    const slowJob = require(path.join(root, 'electron', 'lib', 'slowJob.js'))
    const s0 = stalls.length, t0 = Date.now(), p0 = performance.now()
    // PERF_PROFILE=1 here: what the main process spent its time on while idle.
    if (process.env.PERF_PROFILE === '1') {
      const inspector = require('inspector')
      profiler = new inspector.Session(); profiler.connect()
      profiler.post('Profiler.enable'); profiler.post('Profiler.setSamplingInterval', { interval: 500 }); profiler.post('Profiler.start')
    }
    const stallAt = []
    { let last = performance.now(); const iv = setInterval(() => { const now = performance.now(); const late = now - last - 50; if (late > 80) stallAt.push({ atSec: +((now - p0) / 1000).toFixed(1), ms: Math.round(late) }); last = now }, 50); setTimeout(() => clearInterval(iv), IDLE_SEC * 1000).unref() }
    // Halfway: a look at Settings > Backups, as someone browsing would, then back.
    await sleep(IDLE_SEC * 500)
    const tB = ((performance.now() - p0) / 1000).toFixed(1)
    await ev(`location.hash = '#/settings?tab=data'; true`); await sleep(6000)
    await ev(`location.hash = '#/'; true`)
    console.log(`(opened Settings > Backups at ${tB} s)`)
    await sleep(Math.max(0, IDLE_SEC * 500 - 6000))
    const idleTop = await stopProfile()
    const gaps = await ev('window.__gaps')
    const jobs = slowJob.since(Date.now() - t0 + 1000)
    const idleStalls = stalls.slice(s0)
    const byJob = {}
    for (const j of jobs) { const k = j.name.replace(/\d+/g, '#'); const b = byJob[k] || (byJob[k] = { n: 0, max: 0, total: 0 }); b.n++; b.total += j.ms; b.max = Math.max(b.max, j.ms) }
    console.log(`
IDLE ${IDLE_SEC} s on the Library, ${N_GAMES} games, phone sync ${IDLE_SYNC ? (PHONE_OPEN ? 'on, phone open' : 'on, no phone open') : 'off'}`)
    console.log(`Main-process stalls over 80 ms: ${idleStalls.length}${idleStalls.length ? ', worst ' + Math.max(...idleStalls.map(s => s.ms)) + ' ms' : ''}`)
    console.log(`Window frame gaps over 100 ms: ${gaps.length}${gaps.length ? ', worst ' + Math.max(...gaps.map(g => g.ms)) + ' ms' : ''}`)
    if (gaps.length) {
      const vis = await ev('({ vis: document.visibilityState, focus: document.hasFocus() })').catch(() => null)
      console.log(`  first at ${((gaps[0].at - gaps[0].ms) / 1000).toFixed(1)} s page time, last at ${(gaps[gaps.length - 1].at / 1000).toFixed(1)} s; sizes ${[...new Set(gaps.map(g => Math.round(g.ms / 100) * 100))].join(',')} ms; window now ${JSON.stringify(vis)}, visible ${win.isVisible()}, minimized ${win.isMinimized()}`)
    }
    console.log('Slow jobs (50 ms and up):')
    for (const [k, b] of Object.entries(byJob).sort((a, b) => b[1].total - a[1].total)) console.log(`  ${k.padEnd(48)} ${b.n}x, max ${b.max} ms, total ${b.total} ms`)
    if (IDLE_SYNC) console.log(`Phone service calls: ${JSON.stringify(cloudCalls)}`)
    console.log(`Stalls (seconds into the idle run): ${stallAt.map(x => `${x.ms} ms at ${x.atSec} s`).join(', ') || 'none'}`)
    const before = stalls.slice(0, s0)
    console.log(`Before the idle run (start-up): stalls ${before.map(x => x.ms + ' ms').join(', ') || 'none'}; slow jobs ${slowJob.since(Date.now() - t0 + 600000).filter(j => j.at < t0).map(j => `${j.name} ${j.ms} ms`).join('; ') || 'none'}`)
    console.log(`Slow jobs with times: ${jobs.map(j => `${j.name} ${j.ms} ms at ${((j.at - t0) / 1000).toFixed(1)} s`).join('; ') || 'none'}`)
    if (idleTop) { console.log('Idle, longest functions (own time):'); for (const l of idleTop) console.log('  ' + l) }
    if (OUT) fs.writeFileSync(OUT, JSON.stringify({ idleSec: IDLE_SEC, sync: IDLE_SYNC, phoneOpen: PHONE_OPEN, stalls: idleStalls, gaps, jobs, cloudCalls }, null, 1))
    app.isQuitting = true
    return setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
  }

  // Queries, timed in place, with a fingerprint of their answers.
  where = 'perf-check timing the queries itself'
  const gamesQ = require(path.join(root, 'electron', 'db', 'queries', 'games.js'))
  const yr = require(path.join(root, 'electron', 'db', 'queries', 'yearReview.js'))
  const xp = require(path.join(root, 'electron', 'services', 'xp.js'))
  const timeIt = (fn) => { const t = performance.now(); const v = fn(); return { ms: +(performance.now() - t).toFixed(1), v } }
  const fin = timeIt(() => gamesQ.listFinishedGames())
  const year = new Date(Date.UTC(2026, 5, 1)).getFullYear()
  const yrs = timeIt(() => yr.availableYears(fin.v, 2026))
  const rev = timeIt(() => yr.yearReview(year, fin.v))
  const rev2 = timeIt(() => yr.yearReview(year - 1, fin.v))
  const xp1 = timeIt(() => xp.computeXp())
  const xp2 = timeIt(() => xp.computeXp())
  const list = timeIt(() => gamesQ.listGamesWithStats())
  const queries = {
    finished: fin.ms, years: yrs.ms, yearReview: rev.ms, xpFirst: xp1.ms, xpAgain: xp2.ms, libraryList: list.ms,
    answers: { finished: hash(fin.v), years: hash(yrs.v), yearReview: hash([rev.v, rev2.v]), xp: hash(xp1.v), xpAgain: hash(xp2.v), list: hash(list.v) },
  }

  await ev(`(() => { window.__lt = 0; window.__ltMax = 0; new PerformanceObserver(l => { for (const e of l.getEntries()) { window.__lt += e.duration; window.__ltMax = Math.max(window.__ltMax, e.duration) } }).observe({ type: 'longtask', buffered: false }); return true })()`)
  const gid = await ev('window.kozo.api.games.list().then(r => (r.data || []).sort((a,b)=>(b.total_playtime_seconds||0)-(a.total_playtime_seconds||0))[0]?.id)')
  const route = ['#/', '#/game-list', '#/plan', '#/finished', '#/activity?tab=overview', '#/activity?tab=sessions', '#/activity?tab=achievements', '#/activity?tab=year', '#/profile',
    `#/game/${gid}`, '#/settings?tab=general', '#/settings?tab=appearance', '#/settings?tab=tracking', '#/settings?tab=backups', '#/settings?tab=storage', '#/settings?tab=about', '#/big', '#/']
  const navOnce = (hash) => ev(`new Promise(res => {
    const t0 = performance.now(); const lt0 = window.__lt; window.__ltMax = 0
    const a = [...document.querySelectorAll('a[href]')].find(x => x.getAttribute('href') === ${JSON.stringify(hash)})
    if (a) a.click(); else location.hash = ${JSON.stringify(hash)}
    const check = () => {
      const main = document.querySelector('.app-main') || document.body
      const txt = (main.innerText || '').trim().length
      const busy = !!document.querySelector('[class*="_sk_"], [class*="skeleton" i]')
      if (txt > 20 && !busy) { const ready = Math.round(performance.now() - t0); const settle = () => { const moving = document.getAnimations().filter(x => x.playState === 'running' && x.effect?.getComputedTiming?.().endTime !== Infinity).length; if (!moving || performance.now() - t0 > 6000) return res({ ready, still: Math.round(performance.now() - t0), longTasks: Math.round(window.__lt - lt0) }); requestAnimationFrame(settle) }; return requestAnimationFrame(settle) }
      if (performance.now() - t0 > 15000) return res({ ready: 'timeout', still: null, longTasks: Math.round(window.__lt - lt0) })
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })`)
  const pages = {}
  for (let r = 0; r < 2; r++) {
    for (const h of route) {
      where = h
      ;(pages[h] = pages[h] || []).push(await navOnce(h))
      await sleep(1500)
    }
  }

  // The Library scrolled from top to bottom, then graphics memory. Card-size cover copies
  // are made once and kept, so the scroll waits for them, as on any later start.
  where = 'Library scroll'
  await ev(`location.hash = '#/'; true`); await sleep(2500)
  try {
    const cards = require(path.join(root, 'electron', 'services', 'cardCovers.js'))
    await ev(`(async () => { const sc = [...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)).sort((a, b) => b.scrollHeight - a.scrollHeight)[0]; if (!sc) return; for (let y = 0; y < sc.scrollHeight; y += 600) { sc.scrollTop = y; await new Promise(r => setTimeout(r, 40)) } sc.scrollTop = 0 })()`)
    for (let i = 0; i < 240 && cards.pending(); i++) await sleep(500)
    if (cards.pending()) console.log('card covers still being made:', cards.pending())
    wc.reload(); await sleep(3000)
    await ev(`(() => { document.hasFocus = () => true; const el = document.documentElement; const off = () => { if (el.hasAttribute('data-inactive')) el.removeAttribute('data-inactive') }; new MutationObserver(off).observe(el, { attributes: true, attributeFilter: ['data-inactive'] }); off(); return true })()`)
    await ev(`location.hash = '#/'; true`); await sleep(2500)
  } catch {}
  const scroll = await ev(`new Promise(res => { const sc = [...document.querySelectorAll('*')].filter(e => e.scrollHeight > e.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(e).overflowY)).sort((a, b) => b.scrollHeight - a.scrollHeight)[0]; if (!sc) return res(null)
    let frames = 0, worst = 0, last = performance.now(); const t0 = last
    const step = () => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; frames++; sc.scrollTop += 60; if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2 || now - t0 > 8000) return res({ fps: Math.round(frames / ((now - t0) / 1000)), worstFrame: Math.round(worst) }); requestAnimationFrame(step) }
    requestAnimationFrame(step) })`)
  await sleep(5000)
  await ev('window.gc && window.gc(); true').catch(() => {}); await sleep(1500)
  const memory = {}
  for (const m of app.getAppMetrics()) {
    const k = m.type === 'Tab' ? 'window' : m.type === 'GPU' ? 'graphics' : m.type === 'Browser' ? 'background' : 'other'
    memory[k] = (memory[k] || 0) + Math.round((m.memory.privateBytes || m.memory.workingSetSize) / 1024)
  }

  // The background process at rest, window hidden.
  where = 'at rest, window hidden'
  win.hide()
  const c0 = process.cpuUsage(); const t0 = performance.now()
  await sleep(30000)
  const cu = process.cpuUsage(c0)
  const restCpu = +((cu.user + cu.system) / 1000 / (performance.now() - t0) * 100).toFixed(2)

  const slow = Object.entries(ipcStats).map(([ch, s]) => ({ ch, calls: s.n, avg: +(s.total / s.n).toFixed(1), max: ms(s.max), at: s.maxAt })).sort((a, b) => b.max - a.max)
  const result = { library: REAL ? 'your library (copy)' : `${N_GAMES} games, ${N_SESS} sessions`, startMs, paint, queries, pages, scroll, memory, restCpu, slow, stalls, loopDelayMaxMs: ms(eld.max / 1e6) }

  console.log(`\nLibrary: ${result.library}`)
  console.log(`Start until the Library shows cards: ${startMs} ms; window's first paint ${paint?.firstPaint} ms after it began loading, ${paint?.scriptsKB} KB of scripts`)
  console.log(`Queries (ms): Finished ${queries.finished}, years ${queries.years}, Year review ${queries.yearReview}, XP ${queries.xpFirst} then ${queries.xpAgain}, Library list ${queries.libraryList}`)
  console.log(`Answers: ${JSON.stringify(queries.answers)}`)
  console.log('Pages (shows / stops moving, ms, both visits):')
  for (const [h, l] of Object.entries(pages)) console.log(`  ${h.padEnd(28)} ${l.map(x => `${x.ready} / ${x.still}`).join('   ')}`)
  console.log(`Library scroll: ${scroll?.fps} fps, worst frame ${scroll?.worstFrame} ms`)
  console.log(`Memory (MB): ${JSON.stringify(memory)}`)
  console.log(`Background at rest: ${restCpu}% of one core`)
  console.log('Slowest requests:')
  for (const s of slow.slice(0, 12)) console.log(`  ${s.ch.padEnd(30)} max ${s.max} ms (${s.at}), avg ${s.avg} ms, ${s.calls} calls`)
  console.log(`Background freezes over 80 ms: ${stalls.length ? stalls.map(s => `${s.ms} ms (${s.at})`).join(', ') : 'none'}`)
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 1))

  app.isQuitting = true
  setTimeout(() => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} ; app.exit(0) }, 500)
}).catch((e) => { console.log('failed', e.stack || e.message); app.exit(1) })
setTimeout(() => { console.log('timed out'); app.exit(2) }, 480000).unref()
