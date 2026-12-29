'use strict'
// KoZo on your phone, end to end: KoZo on a throwaway profile (never %APPDATA%\KoZo) <->
// the phone service running locally <-> the phone app in a phone-sized window. Signs in
// with the service's test login, syncs, checks what the phone gets (and that no folder
// does), makes changes in the phone app as a person would, lets the PC apply them, and
// checks the result on both sides, with screenshots. Needs the internet (covers, a Steam
// search). Development only (scripts/ isn't in the installer). From the repo:
//   npx vite build && npx vite build -c vite.phone.config.js
//   cd cloud && npx wrangler d1 execute kozo --local --file schema.sql   (once)
//   cd cloud && npx wrangler pages dev --binding DEV=1 --port 8788 --ip 127.0.0.1
//   env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron scripts/phone-check.js
// PHONE_URL picks another service, PHONE_SHOTS where the screenshots go.
const { app, BrowserWindow, shell } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')

const root = path.join(__dirname, '..')
const OUT = process.env.PHONE_SHOTS || path.join(require('os').tmpdir(), 'kozo-phone-check')
const URL_ = process.env.PHONE_URL || 'http://127.0.0.1:8788'
fs.mkdirSync(OUT, { recursive: true })
process.env.KOZO_CLOUD_URL = URL_

BrowserWindow.prototype.show = function () { this.showInactive() }
BrowserWindow.prototype.focus = function () {}
app.on('browser-window-created', (_e, w) => { try { w.setPosition(-4000, 60); w.webContents.setBackgroundThrottling(false) } catch {} })
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('mute-audio')
app.commandLine.appendSwitch('force-device-scale-factor', '1')

const tmp = require('./lib/tempDir').tempDir('kozo-phone-')
app.setPath('userData', tmp)
app.setPath('documents', path.join(tmp, 'Documents'))
process.env.KOZO_SMOKE = '1'
process.env.KOZO_STEAM_PATH = ''   // never read this PC's Steam accounts
process.env.KOZO_RENDERER = 'dist'

for (const f of ['crackWatcher', 'desktopProbe']) {
  const m = require(path.join(root, 'electron', 'services', `${f}.js`))
  m.start = () => {}; if (m.refresh) m.refresh = () => {}
}
require(path.join(root, 'electron', 'services', 'installCheck.js')).reconcile = async () => ({ checked: 0 })
const sync0 = require(path.join(root, 'electron', 'services', 'achievementSync.js'))
if (sync0.sweepSteamGames) sync0.sweepSteamGames = async () => {}
require(path.join(root, 'electron', 'services', 'steamForYou.js')).forYou = async () => null
const steamApi = require(path.join(root, 'electron', 'services', 'steamApi.js'))
const main = require(path.join(root, 'electron', 'main.js'))

const STEAM = '7656119' + String(Date.now()).slice(-10)   // a new test account each run
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const DAY = 864e5
let failures = 0
const check = (name, ok, detail = '') => { if (!ok) failures++; console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail && !ok ? '  ' + detail : ''}`) }

async function seed(db) {
  const gamesQ = require(path.join(root, 'electron', 'db', 'queries', 'games.js'))
  const set = (k, v) => db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v)
  set('onboarding_done', '1'); set('accent_color', '#f0625c'); set('folder_names_v1', '1'); set('profile_name', 'Kozo')
  const ids = []
  for (const [appid, name, status] of [[814380, 'Sekiro: Shadows Die Twice', 'finished'], [367520, 'Hollow Knight', 'playing'], [1145360, 'Hades', null]]) {
    const g = gamesQ.addGame({ name, exe_name: 'x.exe', install_path: path.join(tmp, 'g' + appid), steam_app_id: appid, source: 'steam', is_cracked: 0, is_installed: 1, banner_url: null, banner_local_path: null })
    ids.push(g.id)
    try { const p = await steamApi.downloadBanner(appid, g.id); gamesQ.updateGame(g.id, { banner_local_path: p }) } catch (e) { console.log('no banner', name, e.message) }
    if (status) db.prepare('UPDATE games SET completion_status = ? WHERE id = ?').run(status, g.id)
  }
  const ins = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, achievements_unlocked) VALUES (?, ?, ?, ?, 0)')
  for (let off = -9; off <= -1; off++) { const s = new Date(Date.now() + off * DAY); s.setHours(20, 0, 0, 0); ins.run(ids[off % 3 === 0 ? 0 : 1], s.toISOString(), new Date(s.getTime() + 5400e3).toISOString(), 5400) }
  db.prepare('UPDATE games SET total_playtime_seconds = (SELECT COALESCE(SUM(duration_seconds),0) FROM sessions WHERE sessions.game_id = games.id), last_played_at = (SELECT MAX(ended_at) FROM sessions WHERE sessions.game_id = games.id)').run()
  const row = db.prepare("INSERT INTO game_list (name, steam_app_id, status, release_watch, release_date, banner_url) VALUES (?, ?, ?, ?, ?, ?)")
  const hdr = (id) => `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`
  row.run('Hollow Knight: Silksong', 1030300, 'upcoming', 1, new Date(Date.now() + 5 * DAY).toDateString(), hdr(1030300))
  row.run('Celeste', 504230, 'want_to_play', 0, null, hdr(504230))
  row.run('Dead Cells', 588650, 'want_to_play', 0, null, hdr(588650))
  return ids
}

process.on('unhandledRejection', (e) => { console.log('FAIL crashed:', e && e.message); app.exit(1) })
app.whenReady().then(async () => {
  let win
  for (let i = 0; i < 300 && !win; i++) {
    const w = main.getMainWindow()
    if (w && !w.isDestroyed() && !w.webContents.isLoading() && w.webContents.getURL()) win = w
    else await sleep(100)
  }
  const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
  await seed(db)
  const cs = require(path.join(root, 'electron', 'services', 'cloudSync.js'))
  const errors = []
  win.webContents.on('console-message', (_e, level, msg) => { if (level >= 3) errors.push('pc: ' + msg) })

  // ── The PC signs in (the test login stands in for Steam) ──
  shell.openExternal = async (url) => {
    const u = url.replace('/auth/steam?', `/auth/dev?steam=${STEAM}&`)
    const r = await fetch(u, { redirect: 'manual' })
    await fetch(r.headers.get('location'))
  }
  const signed = await cs.signIn()
  check('PC signs in through the service', signed.steamId === STEAM, JSON.stringify(signed))
  const t0 = Date.now()
  await cs._sync({ reason: 'test' })
  console.log(`  first sync ${Date.now() - t0} ms`)
  const st = cs.status()
  check('first sync sends everything', st.signedIn && st.syncedAt > 0 && !st.error, JSON.stringify(st))

  // ── What the phone gets ──
  const pr = await fetch(`${URL_}/auth/dev?to=phone&steam=${STEAM}`, { redirect: 'manual' })
  const cookie = (pr.headers.get('set-cookie') || '').split(';')[0]
  const parts = await (await fetch(`${URL_}/v1/parts`, { headers: { cookie } })).json()
  const lib = parts.parts.library?.data?.games || []
  const list = parts.parts.list?.data?.rows || []
  check('the phone gets the Library, with covers', lib.length === 3 && lib.filter(g => String(g.cover || '').startsWith('img:')).length >= 2, JSON.stringify(lib.map(g => [g.name, g.cover])))
  check('the phone gets the Game List', list.some(r => r.name === 'Hollow Knight: Silksong' && r.track) && list.some(r => r.name === 'Celeste'))
  check('the phone gets the profile and look', parts.parts.profile?.data?.name === 'Kozo' && parts.parts.profile.data.look.accent === '#f0625c' && parts.parts.profile.data.level >= 1)
  check('nothing about folders goes up', !JSON.stringify(parts).includes(tmp.replace(/\\/g, '\\\\')) && !JSON.stringify(parts).includes('x.exe'))
  const firstCover = lib.find(g => g.cover?.startsWith('img:'))?.cover?.slice(4)
  const img = await fetch(`${URL_}/v1/img/${firstCover}`, { headers: { cookie } })
  check('a cover comes back as a picture', img.status === 200 && img.headers.get('content-type') === 'image/jpeg')

  // ── The phone app in a phone-sized window ──
  const phone = new BrowserWindow({ width: 390, height: 844, useContentSize: true, webPreferences: { partition: 'phone-test' } })
  const pwc = phone.webContents
  pwc.on('console-message', (_e, level, msg) => { if (level >= 3) errors.push('phone: ' + msg) })
  pwc.setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36')
  await pwc.session.cookies.set({ url: URL_, name: 'kozo_s', value: cookie.split('=')[1], httpOnly: true })
  // The window sits off screen, which the page would read as hidden (and, like a phone in a
  // pocket, it then stops refreshing). This one is a phone in someone's hand.
  pwc.on('dom-ready', () => { pwc.executeJavaScript(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); Object.defineProperty(document, 'hidden', { configurable: true, get: () => false }); true`).catch(() => {}) })
  await phone.loadURL(URL_)
  await sleep(2500)
  const pev = (code) => pwc.executeJavaScript(code, true)
  // Best effort: with the screen off or locked there is no surface to capture; the checks still run.
  let shotsSkipped = 0
  const shot = async (name) => { try { fs.writeFileSync(path.join(OUT, name + '.png'), (await pwc.capturePage()).toPNG()) } catch { shotsSkipped++ } }
  const layout = () => pev(`(() => {
    const over = document.documentElement.scrollWidth > innerWidth + 1
    const small = [...document.querySelectorAll('button, a')].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 40 && !b.closest('[data-phone-game],[data-phone-row],[data-phone-deal]') && getComputedStyle(b).visibility !== 'hidden' }).map(b => (b.innerText || b.getAttribute('aria-label') || b.className).slice(0, 30))
    const cut = [...document.querySelectorAll('b, strong, h1, h2, span')].filter(e => { const cs = getComputedStyle(e); return e.scrollWidth > e.clientWidth + 1 && cs.overflow === 'hidden' && cs.textOverflow !== 'ellipsis' && !/line-clamp/.test(cs.cssText) }).map(e => e.innerText.slice(0, 30))
    return { over, small, cut }
  })()`)
  for (const tab of ['home', 'library', 'list', 'deals', 'upcoming']) {
    await pev(`document.querySelector('[data-phone-tab=${tab}]').click(); true`); await sleep(1200)
    await shot('phone-' + tab)
    const l = await layout()
    check(`phone ${tab}: no sideways scroll, tap targets 40 px or more`, !l.over && l.small.length === 0, JSON.stringify(l))
  }
  // Animations (the maker: "where is the animation for it"): Full by default, a page slides in
  // from the side of the tab tapped and its cards rise one after another.
  const anim = await pev(`(async () => {
    document.querySelector('[data-phone-tab=library]').click(); await new Promise(r => setTimeout(r, 60))
    const v = document.querySelector('[data-phone-view]')
    return { motion: document.documentElement.dataset.motion, page: v ? getComputedStyle(v).animationName : '', cards: [...document.querySelectorAll('[data-phone-game]')].slice(0, 3).map(c => getComputedStyle(c).animationName) }
  })()`)
  check('phone: pages slide in and cards rise, Full by default', anim.motion === 'full' && /pageInFull/.test(anim.page) && anim.cards.length > 0 && anim.cards.every(n => /rise/.test(n)), JSON.stringify(anim))
  await sleep(800)

  // PHONE_PERF=1: how smooth it is on a mid-range phone (a player: the UI "feels clanky").
  // The phone window's CPU is slowed 4 times; each action's frames are counted for a moment.
  if (process.env.PHONE_PERF === '1') {
    const measure = (action, ms) => pev(`new Promise(res => {
      const gaps = []; let lt = 0; const po = new PerformanceObserver(l => { for (const e of l.getEntries()) lt += e.duration })
      try { po.observe({ type: 'longtask', buffered: false }) } catch {}
      let last = performance.now(); const t0 = last
      ;(${action})()
      const f = (now) => { gaps.push(now - last); last = now; if (now - t0 < ${ms}) requestAnimationFrame(f); else { po.disconnect(); const sorted = [...gaps].sort((a, b) => a - b); res({ fps: Math.round(gaps.length / ((now - t0) / 1000)), worst: Math.round(sorted[sorted.length - 1]), over50: gaps.filter(g => g > 50).length, longTasks: Math.round(lt) }) } }
      requestAnimationFrame(f)
    })`)
    const runAll = async (label) => {
      const rows = {}
      for (const tab of ['library', 'list', 'deals', 'upcoming', 'home']) {
        rows['tab ' + tab] = await measure(`() => document.querySelector('[data-phone-tab=${tab}]').click()`, 900); await sleep(400)
      }
      await pev(`document.querySelector('[data-phone-tab=list]').click(); true`); await sleep(900)
      rows['open a sheet'] = await measure(`() => document.querySelector('[data-phone-row]')?.click()`, 900); await sleep(300)
      rows['close the sheet'] = await measure(`() => history.back()`, 700); await sleep(400)
      await pev(`document.querySelector('[data-phone-tab=library]').click(); true`); await sleep(900)
      rows['scroll the Library'] = await measure(`() => { const sc = document.scrollingElement; let n = 0; const step = () => { sc.scrollTop += 40; if (++n < 60) requestAnimationFrame(step) }; requestAnimationFrame(step) }`, 1200)
      await pev(`document.scrollingElement.scrollTop = 0; true`)
      console.log(`
Phone smoothness, ${label} (fps, worst frame ms, frames over 50 ms, long tasks ms):`)
      for (const [k, v] of Object.entries(rows)) console.log(`  ${k.padEnd(20)} ${String(v.fps).padStart(3)} fps, worst ${String(v.worst).padStart(4)} ms, ${v.over50} slow frames, long tasks ${v.longTasks} ms`)
    }
    await runAll('normal CPU')
    try { pwc.debugger.attach('1.3') } catch {}
    await pwc.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: 4 })
    await runAll('CPU 4x slower (a mid-range phone)')
    await pwc.debugger.sendCommand('Emulation.setCPUThrottlingRate', { rate: 1 })
    try { pwc.debugger.detach() } catch {}
    await pev(`document.querySelector('[data-phone-tab=home]').click(); true`); await sleep(800)
  }

  // Settings on the phone (the maker: "why there is no settings for the mobile version").
  await pev(`document.querySelector('[data-phone-settings-btn]').click(); true`); await sleep(900)
  const set = await pev(`(() => { const p = document.querySelector('[data-phone-settings]'); return { open: !!p, text: p?.innerText || '', devices: p?.querySelectorAll('[data-phone-device]').length || 0 } })()`)
  await shot('phone-settings')
  check('phone: Settings opens, with the look, animations, your PC, devices and the online copy', set.open && ['Theme', 'Color', 'Animations', 'Your PC', 'Signed in', 'Delete the online copy', 'Sign out of this phone'].every(w => set.text.toLowerCase().includes(w.toLowerCase())) && set.devices >= 2, set.text.slice(0, 300))
  const l2 = await layout()
  check('phone Settings: no sideways scroll, tap targets 40 px or more', !l2.over && l2.small.length === 0, JSON.stringify(l2))
  const pick = (label, value) => pev(`(() => { const g = document.querySelector('[role=radiogroup][aria-label="${label}"]'); const b = [...g.querySelectorAll('[role=radio]')].find(x => x.innerText.trim() === '${value}'); b.click(); return true })()`)
  await pick('Theme', 'Light'); await sleep(400)
  const light = await pev(`({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() })`)
  await shot('phone-settings-light')
  check('phone: Light applies at once', light.theme === 'light', JSON.stringify(light))
  await pick('Animations', 'Off'); await sleep(200)
  check('phone: Animations Off stops the motion', await pev(`document.documentElement.dataset.motion === 'off'`))
  await pick('Theme', 'Same as my PC'); await pick('Animations', 'Full'); await sleep(300)
  check("phone: back to the PC's look, kept on the phone", await pev(`document.documentElement.dataset.theme !== 'light' && document.documentElement.dataset.motion === 'full' && JSON.parse(localStorage.getItem('kozo:phone:prefs')).theme === 'pc'`))
  await pev(`history.back(); true`); await sleep(700)
  check("phone: the phone's Back button closes Settings", await pev(`!document.querySelector('[data-phone-settings]')`))

  const text = await pev(`document.body.innerText`)
  check('the phone never offers Play', !/\bPlay\b(?! it in| Plan)/.test(text.replace(/Played|Playing|player/gi, '')), text.match(/.{0,20}\bPlay\b.{0,20}/)?.[0])

  // The Steam tab: Steam's calendar as the PC saw it, with Steam's pictures.
  await pev(`document.querySelector('[data-phone-tab=upcoming]').click(); true`); await sleep(500)
  await pev(`[...document.querySelectorAll('[role=tab]')].find(t => /Steam/.test(t.innerText))?.click(); true`); await sleep(2500)
  const cal = await pev(`({ cards: document.querySelectorAll('[data-phone-cal]').length, pictures: document.querySelectorAll('[data-phone-cal] img').length })`)
  await shot('phone-upcoming-steam')
  check("the Steam tab shows Steam's calendar with pictures", cal.cards > 0 && cal.pictures >= Math.min(cal.cards, 4), JSON.stringify(cal))

  // A Game List change on the phone: Celeste finished, rated 9, planned this month, then Save.
  await pev(`document.querySelector('[data-phone-tab=list]').click(); true`); await sleep(600)
  const opened = await pev(`(async () => { const c = [...document.querySelectorAll('[data-phone-row]')].find(x => x.innerText.includes('Celeste')); c?.click(); await new Promise(r => setTimeout(r, 600)); return !!document.querySelector('[role=dialog]') })()`)
  check('a Game List card opens its sheet', opened)
  const sheet = await pev(`(() => { const d = document.querySelector('[role=dialog]'); return { text: d.innerText, steam: d.querySelector('[data-phone-steam]')?.href || '', save: !!d.querySelector('[data-phone-save]'), saveOff: d.querySelector('[data-phone-save]')?.disabled } })()`)
  check('the sheet has Save, Open on Steam, and no price or release alert', sheet.save && sheet.saveOff && sheet.steam === 'https://store.steampowered.com/app/504230/' && !/Tell me|Price/.test(sheet.text), JSON.stringify(sheet).slice(0, 300))
  await shot('phone-list-sheet')
  await pev(`(async () => {
    const d = document.querySelector('[role=dialog]')
    ;[...d.querySelectorAll('[role=radio]')].find(b => b.innerText === 'Finished').click(); await new Promise(r => setTimeout(r, 300))
    ;[...d.querySelectorAll('button')].find(b => b.innerText.trim() === '9').click(); await new Promise(r => setTimeout(r, 300))
    ;[...d.querySelectorAll('button')].find(b => /${new Date().toLocaleDateString(undefined, { month: 'long' })}/.test(b.innerText)).click(); await new Promise(r => setTimeout(r, 300))
    return true
  })()`)
  const before = db.prepare("SELECT status, rating FROM game_list WHERE name = 'Celeste'").get()
  await shot('phone-list-sheet-edited')
  check('nothing is sent before Save', before.status === 'want_to_play' && (await pev(`!document.querySelector('[data-phone-waiting]')`)))
  await pev(`document.querySelector('[data-phone-save]').click(); true`); await sleep(800)
  const waiting = await pev(`({ card: [...document.querySelectorAll('[data-phone-row]')].some(c => c.innerText.includes('Celeste') && c.innerText.includes('Waiting for your PC')), bar: document.querySelector('[data-phone-waiting]')?.innerText || '' })`)
  check('after Save the phone shows it at once, and says it is on the way to the PC', waiting.card && /on the way to your PC/.test(waiting.bar), JSON.stringify(waiting))
  check('after Save a message says so, and the sheet has slid away', /Saved/.test(await pev(`document.querySelector('[data-phone-toast]')?.innerText || ''`)) && await pev(`!document.querySelector('[role=dialog]')`))
  await shot('phone-waiting')

  // ── The PC takes it by itself (its own loop, no manual sync) ──
  const month = new Date().getFullYear() + '-' + String(new Date().getMonth() + 1).padStart(2, '0')
  const dialogsBefore = await win.webContents.executeJavaScript(`document.querySelectorAll('[role=dialog]').length`)
  const waitFor = async (fn, maxMs) => { const t = Date.now(); while (Date.now() - t < maxMs) { if (fn()) return Date.now() - t; await sleep(250) } return null }
  const firstMs = await waitFor(() => { const r = db.prepare("SELECT status, rating, planned_month FROM game_list WHERE name = 'Celeste'").get(); return r.status === 'finished' && r.rating === 9 && r.planned_month === month }, 60000)
  console.log(`  first phone change reached the PC in ${firstMs} ms (the PC learns a phone is open on its next check)`)
  check('the PC applies the phone change by itself, within a minute', firstMs != null)
  const dialogsAfter = await win.webContents.executeJavaScript(`document.querySelectorAll('[role=dialog]').length`)
  check('no rating window opened on the PC for a phone change', dialogsAfter === dialogsBefore, `${dialogsBefore} -> ${dialogsAfter}`)

  // Now the PC knows a phone is open: the next change arrives in seconds.
  await pev(`(async () => { const c = [...document.querySelectorAll('[data-phone-row]')].find(x => x.innerText.includes('Dead Cells')); c?.click(); await new Promise(r => setTimeout(r, 500))
    const d = document.querySelector('[role=dialog]'); [...d.querySelectorAll('[role=radio]')].find(b => b.innerText === 'Playing').click(); await new Promise(r => setTimeout(r, 200))
    d.querySelector('[data-phone-save]').click(); return true })()`)
  const secondMs = await waitFor(() => db.prepare("SELECT status FROM game_list WHERE name = 'Dead Cells'").get().status === 'playing', 30000)
  console.log(`  next phone change reached the PC in ${secondMs} ms`)
  check('with the phone open, a change reaches the PC within about 10 seconds', secondMs != null && secondMs < 12000, String(secondMs))

  // And the other way: a change on the PC shows on the phone without touching it.
  await win.webContents.executeJavaScript(`(async () => { const rows = (await window.kozo.api.gameList.list({ limit: 100 })).data.items; const r = rows.find(x => x.name === 'Hollow Knight: Silksong'); await window.kozo.api.gameList.update(r.id, { rating: 10 }); return true })()`)
  const t3 = Date.now()
  // The phone app, untouched: Game List, Upcoming tab, until Silksong's card shows 10/10 by itself.
  await pev(`(async () => { document.querySelector('[data-phone-tab=list]').click(); await new Promise(r => setTimeout(r, 300)); [...document.querySelectorAll('[role=tab]')].find(x => /Upcoming/.test(x.innerText))?.click(); return true })()`)
  let phoneMs = null, onPhone = ''
  for (let i = 0; i < 100 && phoneMs == null; i++) {
    await sleep(250)
    onPhone = await pev(`[...document.querySelectorAll('[data-phone-row]')].find(c => c.innerText.includes('Silksong'))?.innerText || ''`)
    if (/10\/10/.test(onPhone)) phoneMs = Date.now() - t3
  }
  console.log(`  a PC change showed in the phone app by itself in ${phoneMs} ms`)
  check('a change on the PC shows in the phone app by itself within about 15 seconds', phoneMs != null && phoneMs < 16000, `${phoneMs} | ${onPhone}`)

  // Add a game from a Steam search (the service asks Steam).
  await pev(`document.querySelector('[data-phone-tab=list]').click(); true`); await sleep(400)
  await pev(`document.querySelector('[data-phone-add]').click(); true`); await sleep(500)
  await pev(`(() => { const i = document.querySelector('[data-phone-search]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'Hades II'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
  let hits = 0
  for (let i = 0; i < 20 && !hits; i++) { await sleep(500); hits = await pev(`document.querySelectorAll('[data-phone-hit]').length`) }
  await shot('phone-search')
  check('Steam search works through the service', hits > 0)
  let added = false
  if (hits) {
    await pev(`document.querySelector('[data-phone-hit]').click(); true`); await sleep(2500)
    const store = await pev(`({ steam: document.querySelector('[role=dialog] [data-phone-steam]')?.href || '' })`)
    check('a Steam game window opens its Steam page', /^https:\/\/store\.steampowered\.com\/app\/\d+\/$/.test(store.steam), store.steam)
    await shot('phone-store')
    added = await pev(`(async () => { const b = document.querySelector('[data-phone-add-confirm]'); if (!b) return false; b.click(); await new Promise(r => setTimeout(r, 800)); return true })()`)
  }
  check('a game is added from the phone', added)
  const addMs = await waitFor(() => !!db.prepare("SELECT id FROM game_list WHERE name LIKE 'Hades II%'").get(), 30000)
  const hades2 = db.prepare("SELECT id, status, steam_app_id FROM game_list WHERE name LIKE 'Hades II%'").get()
  check('the PC added the game from the phone, in seconds', !!hades2 && hades2.status === 'want_to_play' && hades2.steam_app_id > 0 && addMs < 12000, `${addMs} ${JSON.stringify(hades2)}`)
  check('the PC says it applied changes today', cs.status().appliedToday >= 3, JSON.stringify(cs.status()))
  await sleep(9000)
  check('nothing doubles', db.prepare("SELECT COUNT(*) AS n FROM game_list WHERE name LIKE 'Hades II%'").get().n === 1)

  // The phone settles by itself: no more "waiting".
  await sleep(11000)
  const still = await pev(`({ cards: [...document.querySelectorAll('[data-phone-row]')].filter(c => c.innerText.includes('Waiting for your PC')).length, bar: !!document.querySelector('[data-phone-waiting]') })`)
  await shot('phone-settled')
  check('once the PC has them, the phone shows them as done by itself', still.cards === 0 && !still.bar, JSON.stringify(still))

  // Settings on the PC: the row and the panel.
  await win.webContents.executeJavaScript(`location.hash = '#/settings?tab=phone'; true`); await sleep(2500)
  // A new profile on a PC with a KoZo backup is offered it (RestoreOffer): closed, it covers the page.
  await win.webContents.executeJavaScript(`document.querySelector('[role=dialog] [aria-label="Close"]')?.click(); true`); await sleep(500)
  await win.webContents.executeJavaScript(`document.querySelector('[data-phone-panel]')?.scrollIntoView({ block: 'center' }); true`); await sleep(500)
  win.setContentSize(1300, 900); await sleep(500)
  try { fs.writeFileSync(path.join(OUT, 'pc-settings-phone.png'), (await win.webContents.capturePage()).toPNG()) } catch {}
  const panel = await win.webContents.executeJavaScript(`({ qr: !!document.querySelector('[data-phone-qr]'), devices: document.querySelectorAll('[data-phone-device]').length, text: document.querySelector('[data-phone-panel]')?.innerText || '' })`)
  check('Settings, Phone shows the QR code and both devices', panel.qr && panel.devices === 2, JSON.stringify(panel).slice(0, 300))
  const online = await win.webContents.executeJavaScript(`(async () => { document.querySelector('[data-phone-delete]')?.click(); await new Promise(r => setTimeout(r, 200)); const t = document.querySelector('[data-phone-online]')?.innerText || ''; [...document.querySelectorAll('[data-phone-delete-confirm] button')].at(-1)?.click(); return t })()`)
  check('Settings, Phone says what Delete the online copy does', /Yes, delete it/.test(online) && /Nothing on this PC is deleted/.test(online), online.slice(0, 200))

  // Sign out of the PC: the service forgets this PC.
  await cs.signOut()
  const devs = await (await fetch(`${URL_}/v1/devices`, { headers: { cookie } })).json()
  check('signing out of the PC removes it from the account', !cs.status().signedIn && devs.devices.every(d => d.kind !== 'pc'), JSON.stringify(devs))

  console.log('screenshots:', OUT, shotsSkipped ? `(${shotsSkipped} skipped: no screen to capture)` : '')
  console.log('errors:', errors.length ? errors.slice(0, 8).join(' | ') : 'none')
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED')
  app.exit(failures ? 1 : 0)
})
