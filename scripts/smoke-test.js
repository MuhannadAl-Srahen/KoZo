'use strict'

// Smoke test: starts the real app (main process + built renderer) on a fresh,
// throwaway profile, then visits every page and pokes the things that broke
// before a release: right-click menus, controller navigation across page
// changes, Big Picture, Pick for me, page overflow at a narrow width.
//
//   npx vite build && npx electron scripts/smoke-test.js
//
// No extra packages: it drives the renderer from the main process with
// webContents.executeJavaScript. Prints PASS/FAIL like test-parsers.js and
// exits 1 on any failure. Never touches your real KoZo data (own userData).

const { app, BrowserWindow } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')

const root = path.join(__dirname, '..')
if (!fs.existsSync(path.join(root, 'renderer-dist', 'index.html'))) {
  console.error('renderer-dist is missing: run `npx vite build` first.')
  process.exit(2)
}

// Before main.js loads: its own DB, logs and single-instance lock.
const tmp = require('./lib/tempDir').tempDir('kozo-smoke-')
app.setPath('userData', tmp)
// Its own Documents too: backupHome.ensure() runs 45s in and, on this fresh
// profile, would otherwise adopt the real KoZo Backup folder, overwrite the
// real library file and move old backups into this throwaway folder.
app.setPath('documents', path.join(tmp, 'Documents'))
process.env.KOZO_SMOKE = '1'
process.env.KOZO_RENDERER = 'dist'
require('./lib/quietWindows')
// A pretend Steam folder (empty until the steamaccounts part fills it): KoZo reads every Steam
// account's files on the PC, and a test run must never read the real ones.
const fakeSteam = path.join(tmp, 'Steam')
fs.mkdirSync(fakeSteam, { recursive: true })
process.env.KOZO_STEAM_PATH = fakeSteam

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.error(`  FAIL  ${name}${detail ? `: ${detail}` : ''}`) }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
// SMOKE_ONLY=upcoming,tray,... runs only those parts (the start and the seeded library always
// run): after a change, test what changed, not all ~290 checks (the maker's call).
// Parts: pages library edit backups gamelist year sessions toolexe scan drive privacy steamaccounts
// version wishlist upcoming review appearance narrow controller pick big steamcopy update playthrough
// uninstalled listscroll dealsearch lists endless extras tray icon unknown report
const ONLY = process.env.SMOKE_ONLY ? process.env.SMOKE_ONLY.split(',').map(x => x.trim()) : null
const want = (part) => !ONLY || ONLY.includes(part)

function finish(code) {
  console.log(`\n${pass} passed, ${fail} failed`)
  app.isQuitting = true
  setTimeout(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    app.exit(code)
  }, 300)
}
// The whole suite takes 7 to 8 minutes. At 420 s the release machine had 22 s left with 1.16.4, and
// 1.17.0's new checks went past it, which would have stopped the release after the merge.
setTimeout(() => { console.error('  FAIL  timed out after 900s'); fail++; finish(1) }, 900000).unref()

const main = require(path.join(root, 'electron', 'main.js'))
// Windows counts a window under other windows as hidden, and a hidden window draws nothing, so
// checks that need it drawn (the end of a list coming into view) passed or failed by where the
// test window sat on the screen. Off, as in perf-check (main.js's own switch kept: one value wins).
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication,CalculateNativeWinOcclusion')

async function waitForWindow() {
  for (let i = 0; i < 200; i++) {
    const w = main.getMainWindow()
    if (w && !w.isDestroyed() && !w.webContents.isLoading() && w.webContents.getURL()) return w
    await sleep(100)
  }
  throw new Error('main window never loaded')
}

app.whenReady().then(async () => {
  let win
  try { win = await waitForWindow() } catch (e) { check('main window loads', false, e.message); return finish(1) }
  check('main window loads', true)
  const wc = win.webContents
  wc.setBackgroundThrottling(false)
  win.setContentSize(1440, 900)

  // Renderer errors (network failures are expected offline and ignored).
  const errors = []
  wc.on('console-message', (e) => {
    const msg = String(e.message || '')
    if (e.level !== 'error') return
    if (/net::ERR_|Failed to load resource|ERR_INTERNET|ENOTFOUND|status of 4\d\d|status of 5\d\d/i.test(msg)) return
    errors.push(msg.slice(0, 300))
  })
  wc.on('render-process-gone', (_e, d) => errors.push('renderer gone: ' + d.reason))

  const ev = (code) => wc.executeJavaScript(code, true)
  const go = async (hash, wait = 1500) => { await ev(`location.hash = ${JSON.stringify(hash)}; true`); await sleep(wait) }
  const escape = async () => { await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await sleep(300) }
  const errorsSince = (n) => errors.slice(n)

  await sleep(1500)
  // ── Seed a small library ──
  const seeded = await ev(`(async () => {
    const api = window.kozo.api
    await api.settings.set('onboarding_done', '1')
    const ids = []
    for (const [name, genres] of [['Smoke Alpha', '["Action","RPG"]'], ['Smoke Beta', '["Puzzle"]'], ['Smoke Gamma', '["Action"]']]) {
      const r = await api.games.add({ name, exe_name: name.replace(' ', '') + '.exe', install_path: 'C:\\\\SmokeGames\\\\' + name, source: 'manual' })
      if (r?.ok) { ids.push(r.data.id); await api.games.update(r.data.id, { genres }) }
    }
    const d = new Date(); const month = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    await api.games.planMonth(ids, month)
    const list = await api.gameList.list({ limit: 50 })
    for (const row of (list.data?.items || [])) await api.gameList.update(row.id, { status: 'want_to_play' })
    await api.games.update(ids[2], { completion_status: 'finished' })
    await api.games.update(ids[1], { is_cracked: 1 })   // a game with no launcher: its page must not say cracked
    return ids
  })()`)
  check('seed 3 games', Array.isArray(seeded) && seeded.length === 3, JSON.stringify(seeded))
  // Test games have made-up folders, so the uninstalled card would sit in the corner of every
  // part: it asks nothing until its own part.
  const uninstalledSvc = require(path.join(root, 'electron', 'services', 'uninstalled.js'))
  const realPending = uninstalledSvc.pending
  uninstalledSvc.pending = () => []
  await ev(`location.reload(); true`); await sleep(2500)
  await escape()   // the "rate it" dialog from the Finished game

  if (want('pages')) {
  // ── Every page ──
  const pages = [
    ['#/', 'Library', true], ['#/game-list', 'Game List', true], ['#/plan', 'Play Plan', true],
    ['#/finished', 'Finished', true], ['#/upcoming', 'Upcoming', false],
    ['#/like', 'Games like', false], ['#/like?app=367520', 'Games like (seeded)', false], ['#/deals', 'Discounts', false],
    ['#/activity?tab=overview', 'Activity overview', false], ['#/activity?tab=sessions', 'Activity sessions', false],
    ['#/activity?tab=achievements', 'Activity achievements', false], ['#/profile', 'Profile', false],
    ['#/settings', 'Settings', false], [`#/game/${seeded?.[0]}`, 'Game page', false],
    [`#/game/${seeded?.[1]}`, 'Game page, no launcher', false],
  ]
  for (const [hash, label, hasMenu] of pages) {
    const before = errors.length
    await go(hash, 1800)
    const st = await ev(`(() => {
      const main = document.querySelector('.app-main')
      return { text: (main?.innerText || '').trim().length, boundary: /Something went wrong/i.test(document.body.innerText),
               over: main ? main.scrollWidth > main.clientWidth + 2 : true,
               crack: (document.body.innerText.match(/.{0,30}\\bcrack(ed|s)?\\b.{0,30}/i) || [''])[0] }
    })()`)
    check(`${label}: renders`, st.text > 20 && !st.boundary, JSON.stringify(st))
    check(`${label}: no errors`, errorsSince(before).length === 0, errorsSince(before).join(' | '))
    check(`${label}: no sideways scroll`, !st.over)
    // The app's words match the site's: games with no launcher, never cracked (the maker's call).
    // Pages listing Steam's store are skipped: a game there can really be called "Crack".
    if (!/^#\/(upcoming|like|deals)/.test(hash)) check(`${label}: never says cracked`, !st.crack, st.crack)
    if (hasMenu) {
      const menu = await ev(`(async () => {
        const card = document.querySelector('.app-main [data-gpnav]')
        if (!card) return 'no card'
        card.scrollIntoView({ block: 'center' })
        await new Promise(r => setTimeout(r, 250))
        const b = card.getBoundingClientRect()
        const t = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 60)) || card
        t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: b.left + b.width / 2, clientY: b.top + 40 }))
        await new Promise(r => setTimeout(r, 300))
        return document.querySelector('[role=menu]') ? 'menu' : 'no menu'
      })()`)
      check(`${label}: right-click menu opens`, menu === 'menu', menu)
      await escape()
    }
  }

  // Settings tabs
  const tabs = await ev(`(async () => {
    location.hash = '#/settings'; await new Promise(r => setTimeout(r, 1200))
    const out = []
    const sel = '.app-main nav[aria-label="Settings sections"] button'
    const n = document.querySelectorAll(sel).length
    for (let i = 0; i < n; i++) {
      document.querySelectorAll(sel)[i].click()
      await new Promise(r => setTimeout(r, 500))
      out.push(document.querySelector('.app-main').innerText.trim().length > 20)
    }
    return out
  })()`)
  check('Settings: every tab renders', tabs.length > 3 && tabs.every(Boolean), JSON.stringify(tabs))
  const crackTabs = await ev(`(async () => {
    const out = [], sel = '.app-main nav[aria-label="Settings sections"] button'
    for (let i = 0; i < document.querySelectorAll(sel).length; i++) {
      document.querySelectorAll(sel)[i].click()
      await new Promise(r => setTimeout(r, 400))
      const m = document.body.innerText.match(/.{0,30}\\bcrack(ed|s)?\\b.{0,30}/i)
      if (m) out.push(m[0])
    }
    return out
  })()`)
  check('Settings: no tab says cracked', crackTabs.length === 0, crackTabs.join(' | '))
  }

  if (want('edit')) {
  // The Edit window of a game with no launcher, More options open: its Store option said
  // "Cracked" after the rest of the app had stopped saying it.
  await go(`#/game/${seeded?.[1]}`, 1500)
  const editText = await ev(`(async () => {
    const more = [...document.querySelectorAll('button')].find(x => x.title === 'Game options')
    if (!more) return 'no menu button'
    more.click()
    await new Promise(r => setTimeout(r, 300))
    const edit = [...document.querySelectorAll('button')].find(b => /^\\s*edit game\\s*$/i.test(b.innerText))
    if (!edit) return 'no edit item'
    edit.click()
    await new Promise(r => setTimeout(r, 700))
    const dlg = document.querySelector('[role=dialog]')
    if (!dlg) return 'no dialog'
    ;[...dlg.querySelectorAll('button')].find(b => /more options/i.test(b.innerText))?.click()
    await new Promise(r => setTimeout(r, 300))
    return document.querySelector('[role=dialog]')?.innerText || 'closed'
  })()`)
  check('Edit: opens for a game with no launcher', /No launcher/.test(editText), editText.slice(0, 80))
  check('Edit: never says cracked', !/\bcrack(ed|s)?\b/i.test(editText), (editText.match(/.{0,30}\bcrack.{0,30}/i) || [''])[0])
  await escape()
  }

  if (want('library')) {
  const db0 = () => require(path.join(root, 'electron', 'db', 'database.js')).getDb()
  // The Library's tabs (Current, Finished, Dropped, Hidden, Removed) replaced three folding rows
  // under the grid, and a game removed with its history kept leaves the Library view.
  const [alphaId, betaId] = seeded
  await go('#/', 1500)
  const libEv = (body) => ev(`(async () => {
    const wait = (ms) => new Promise(r => setTimeout(r, ms))
    const tabs = () => [...document.querySelectorAll('[data-lib-tab]')].map(b => b.dataset.libTab + ':' + b.getAttribute('aria-selected')).join()
    const text = () => document.querySelector('.app-main').innerText
    const cards = () => document.querySelectorAll('.app-main [data-gpnav] [data-gpclick]').length
    const game = async (id) => ((await window.kozo.api.games.list())?.data || []).find(g => g.id === id)
    const menuOn = async (name) => {
      const card = [...document.querySelectorAll('.app-main [data-gpnav]')].find(c => c.innerText.includes(name))
      if (!card) return false
      card.scrollIntoView({ block: 'center' }); await wait(200)
      const b = card.getBoundingClientRect()
      const t = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 60)) || card
      t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: b.left + b.width / 2, clientY: b.top + 40 }))
      await wait(300)
      return !!document.querySelector('[role=menu]')
    }
    const menuItem = (label) => [...document.querySelectorAll('[role=menu] button, [role=menuitem]')].find(b => b.innerText.trim().startsWith(label))
    ${body}
  })()`)
  check('Library: the grid is the only view', await ev(`localStorage.setItem('kozo:view:library', 'list') || (!document.querySelector('.app-main button[title="List"], .app-main button[title="Big grid"]') && !!document.querySelector('.app-main [data-card-size]'))`))
  // Cards open from the keyboard too, and say what their color means (lib/openCard.js).
  const keys = await libEv(`
    const c = [...document.querySelectorAll('.app-main [data-gpclick]')].find(x => x.getAttribute('aria-label') === 'Smoke Alpha')
    if (!c) return { none: true }
    c.focus()
    const out = { focused: document.activeElement === c, word: !!c.querySelector('[data-status-word]')?.innerText }
    const star = [...c.querySelectorAll('button')].find(b => /favorites/i.test(b.title + b.ariaLabel) || /Pin to top/.test(b.title))
    star?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await wait(300)
    out.stayed = !!star && !location.hash.startsWith('#/game/')
    c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); await wait(500)
    out.opened = location.hash
    return out`)
  check('Library: a card opens with Enter, a button inside it keeps its own Enter', keys.focused && keys.stayed && keys.opened === `#/game/${alphaId}`, JSON.stringify(keys))
  await go('#/', 1000)
  const lib1 = await libEv(`
    return { tabs: tabs(), alpha: text().includes('Smoke Alpha'), gamma: text().includes('Smoke Gamma'), rows: !!document.querySelector('[class*=hiddenHeader]') }`)
  check('Library: tabs for what the library holds, Current first', lib1.tabs === 'current:true,finished:false', JSON.stringify(lib1))
  check('Library: no Games / Playtime / Achievements boxes on top (Activity has them)', await ev(`!document.querySelector('.app-main [class*=statsBar]') && !/This week/i.test(document.querySelector('.app-main').innerText.slice(0, 200))`))
  check('Library: a finished game is in its tab, not under the grid', lib1.alpha && !lib1.gamma && !lib1.rows, JSON.stringify(lib1))
  const lib2 = await libEv(`
    document.querySelector('[data-lib-tab=finished]').click(); await wait(500)
    return { tabs: tabs(), cards: cards(), gamma: text().includes('Smoke Gamma'), alpha: text().includes('Smoke Alpha'), status: text().includes('All statuses') }`)
  check('Library: the Finished tab shows the finished game with the same grid', lib2.cards === 1 && lib2.gamma && !lib2.alpha && /finished:true/.test(lib2.tabs), JSON.stringify(lib2))
  check('Library: no status dropdown on a tab', lib2.status === false, JSON.stringify(lib2))
  await go(`#/game/${alphaId}`, 1000)
  await go('#/', 1200)
  const lib3 = await libEv(`return { tabs: tabs() }`)
  check('Library: back from a game page lands on the tab you left', /finished:true/.test(lib3.tabs), JSON.stringify(lib3))
  const lib4 = await libEv(`
    document.querySelector('[data-lib-tab=current]').click(); await wait(300)
    await window.kozo.api.games.update(${betaId}, { is_hidden: 1 }); await wait(1200)
    const out = { tabs: tabs(), beta: text().includes('Smoke Beta') }
    document.querySelector('[data-lib-tab=hidden]')?.click(); await wait(400)
    out.hiddenCards = cards(); out.note = document.querySelector('[data-lib-note]')?.innerText || ''
    await window.kozo.api.games.update(${betaId}, { is_hidden: 0 }); await wait(1200)
    out.after = tabs()
    return out`)
  check('Library: a hidden game gets a Hidden tab', /hidden:false/.test(lib4.tabs) && !lib4.beta && lib4.hiddenCards === 1 && /Still tracked/.test(lib4.note), JSON.stringify(lib4))
  check('Library: an emptied tab closes and Current comes back', lib4.after === 'current:true,finished:false', JSON.stringify(lib4))
  // On hold has its own tab (the maker's ask): Current is Playing and not started.
  const holdRowWas = db0().prepare('SELECT id, status FROM game_list WHERE game_id = ?').get(betaId)
  const libHold = await libEv(`
    await window.kozo.api.games.update(${betaId}, { completion_status: 'on_hold' }); await wait(1200)
    const out = { tabs: tabs(), beta: text().includes('Smoke Beta') }
    document.querySelector('[data-lib-tab=on_hold]')?.click(); await wait(400)
    out.cards = cards(); out.holdBeta = text().includes('Smoke Beta'); out.status = text().includes('All statuses')
    await window.kozo.api.games.update(${betaId}, { completion_status: null }); await wait(1200)
    out.after = tabs()
    return out`)
  if (holdRowWas) db0().prepare('UPDATE game_list SET status = ? WHERE id = ?').run(holdRowWas.status, holdRowWas.id)
  check('Library: an On hold game gets its own tab, not Current', /on_hold:false/.test(libHold.tabs) && libHold.beta === false, JSON.stringify(libHold))
  check('Library: the On hold tab shows it with the same grid, no status filter', libHold.cards === 1 && libHold.holdBeta && libHold.status === false, JSON.stringify(libHold))
  check('Library: the On hold tab closes when it empties', libHold.after === 'current:true,finished:false', JSON.stringify(libHold))
  const lib5 = await libEv(`
    if (!(await menuOn('Smoke Alpha'))) return { step: 'no menu' }
    menuItem('Remove from library')?.click(); await wait(300)
    menuItem('Keep history')?.click(); await wait(1200)
    const out = { archived: (await game(${alphaId}))?.is_archived, alpha: [...document.querySelectorAll('.app-main [data-gpnav]')].some(c => c.innerText.includes('Smoke Alpha')), tabs: tabs(), bar: document.querySelector('[data-undo-bar]')?.innerText || '' }
    ;[...document.querySelectorAll('[data-undo-bar] button')].find(b => /Undo/.test(b.textContent))?.click(); await wait(1200)
    out.undone = (await game(${alphaId}))?.is_archived; out.tabsAfter = tabs()
    return out`)
  check('Library: Remove with history kept takes the game out of the view', lib5.archived === 1 && lib5.alpha === false && /removed:false/.test(lib5.tabs), JSON.stringify(lib5))
  check('Library: it says where the game went, and Undo brings it back', /Removed Smoke Alpha/.test(lib5.bar) && lib5.undone === 0 && !/removed/.test(lib5.tabsAfter), JSON.stringify(lib5))
  const lib6 = await libEv(`
    await window.kozo.api.games.archive([${alphaId}]); await wait(1200)
    document.querySelector('[data-lib-tab=removed]')?.click(); await wait(400)
    const out = { note: document.querySelector('[data-lib-note]')?.innerText || '', cards: cards() }
    if (!(await menuOn('Smoke Alpha'))) return { ...out, step: 'no menu' }
    out.menu = document.querySelector('[role=menu]').innerText
    menuItem('Restore to library')?.click(); await wait(1200)
    out.archived = (await game(${alphaId}))?.is_archived; out.tabs = tabs()
    return out`)
  check('Library: the Removed tab says the history is kept', /kept/.test(lib6.note) && lib6.cards === 1, JSON.stringify(lib6))
  // Settings > Appearance can leave the Removed tab out: those games are nowhere in the Library.
  const lookWas = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data ?? null)`)
  await ev(`window.kozo.api.games.archive([${alphaId}]).then(() => window.kozo.api.settings.get('appearance')).then(r => { const p = r?.data ? JSON.parse(r.data) : {}; p.hideLibraryRemovedTab = true; return window.kozo.api.settings.set('appearance', JSON.stringify(p)) }).then(() => true)`)
  await ev(`location.reload(); true`); await sleep(2500)
  const off = await libEv(`return { tabs: tabs(), alpha: [...document.querySelectorAll('.app-main [data-gpnav]')].some(c => c.innerText.includes('Smoke Alpha')) }`)
  check('Library: the Removed tab can be turned off in Settings', !/removed/.test(off.tabs) && off.alpha === false, JSON.stringify(off))
  await ev(`window.kozo.api.settings.set('appearance', ${JSON.stringify(lookWas)}).then(() => window.kozo.api.games.unarchive([${alphaId}])).then(() => true)`)
  await ev(`location.reload(); true`); await sleep(2500)
  check('Library: a removed game offers Restore and Delete, not Hide or Plan',
    /Restore to library/.test(lib6.menu || '') && /Delete with history/.test(lib6.menu || '') && !/Hide from library|Plan for month/.test(lib6.menu || ''), JSON.stringify(lib6))
  check('Library: Restore brings it back and the tab closes', lib6.archived === 0 && lib6.tabs === 'current:true,finished:false', JSON.stringify(lib6))
  const lib7 = await libEv(`
    const input = document.querySelector('.app-main input[aria-label="Search games"]')
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    set.call(input, 'Gamma'); input.dispatchEvent(new Event('input', { bubbles: true })); await wait(400)
    const out = { empty: text(), count: document.querySelector('[data-lib-tab=finished]')?.innerText || '' }
    ;[...document.querySelectorAll('.app-main button')].find(b => b.innerText.trim() === 'Show Finished')?.click(); await wait(900)
    out.tabs = tabs(); out.gamma = text().includes('Smoke Gamma')
    out.cards = [...document.querySelectorAll('.app-main [data-gpnav]')].map(c => c.innerText.replace(/s+/g, ' ').slice(0, 60))

    set.call(input, ''); input.dispatchEvent(new Event('input', { bubbles: true })); await wait(300)
    document.querySelector('[data-lib-tab=current]')?.click(); await wait(300)
    return out`)
  check('Library: a search says which other tab has the game', /Found in Finished \(1\)/.test(lib7.empty) && /1/.test(lib7.count), JSON.stringify(lib7).slice(0, 300))
  check('Library: one click shows it there', /finished:true/.test(lib7.tabs) && lib7.gamma, JSON.stringify(lib7).slice(0, 300))
  await go('#/?show=finished', 1200)
  const lib8 = await libEv(`
    const out = { tabs: tabs(), hash: location.hash }
    document.querySelector('[data-lib-tab=current]')?.click(); await wait(300)
    return out`)
  check('Library: a link can open a tab', /finished:true/.test(lib8.tabs) && lib8.hash === '#/', JSON.stringify(lib8))
  check('Library: no errors', errors.length === 0, errors.join(' | '))
  }

  if (want('backups')) {
  // Backups: a copy in a folder of your own (a path skips the folder dialog).
  const copyTo = require('./lib/tempDir').tempDir('.kozo-smoke-copy-', os.homedir())
  const copyRes = await ev(`(async () => {
    const api = window.kozo.api
    const wait = (ms) => new Promise(r => setTimeout(r, ms))
    const text = () => document.querySelector('.app-main').innerText
    location.hash = '#/settings?tab=data'; await wait(1800)
    const summary = text()
    const click = (label) => [...document.querySelectorAll('.app-main button')].find(x => x.innerText.trim() === label)?.click()
    click('Set up'); await wait(400)
    const before = document.body.innerText
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300)
    click('Get everything back'); await wait(400)
    const getBack = document.body.innerText
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300)
    const set = await api.backup.copySet(${JSON.stringify(copyTo)})
    await api.backup.copyNow()
    const status = (await api.backup.copyStatus()).data
    await wait(500)
    return { summary, before, getBack, set, status, during: text() }
  })()`)
  check('Backups: page is short (the choices are in pop-ups)', /Off this PC/.test(copyRes.summary) && !/Choose a folder|A \.kozo file/.test(copyRes.summary), copyRes.summary.slice(0, 300))
  check('Backups: Set up offers a cloud folder', /Keep a copy off this PC/.test(copyRes.before) && /Choose a folder/.test(copyRes.before), copyRes.before.slice(-300))
  check('Backups: Get everything back lists the sources', /A folder/.test(copyRes.getBack) && /A \.kozo file/.test(copyRes.getBack), copyRes.getBack.slice(-300))
  check('Backups: never offers OneDrive', !/OneDrive/i.test(copyRes.before))
  check('Backups: copy folder is set', copyRes.set?.ok && copyRes.status?.configured && copyRes.status?.reachable && !copyRes.status?.error, JSON.stringify(copyRes.status))
  check('Backups: page shows the copy', /Copy now/.test(copyRes.during) && /Stop copying/.test(await ev(`document.documentElement.textContent`)), copyRes.during.slice(0, 300))
  const copyOff = await ev(`(async () => {
    await window.kozo.api.backup.copyOff()
    await new Promise(r => setTimeout(r, 400))
    return document.querySelector('.app-main').innerText
  })()`)
  check('Backups: stop copying goes back to Set up', /Off this PC/.test(copyOff) && /Set up/.test(copyOff), copyOff.slice(0, 300))

  // Put a save back (the maker: getting a save back was "a bit complicated", never tried): the
  // Backups page lists the game with Restore, its window leads with the newest backup, the file on
  // disk comes back, and Undo puts back the save from before.
  {
    const saveDir = require('./lib/tempDir').tempDir('kozo-smoke-save-')
    const saveFile = path.join(saveDir, 'slot1.sav')
    fs.writeFileSync(saveFile, 'LEVEL 1')
    const gid = await ev(`window.kozo.api.games.add({ name: 'Smoke Restore Game', exe_name: 'SmokeRestore.exe', install_path: 'C:\\\\SmokeGames\\\\Restore', source: 'manual' }).then(r => r.data.id)`)
    await ev(`window.kozo.api.saves.setPaths(${gid}, [${JSON.stringify(saveDir)}])`)
    await ev(`window.kozo.api.saves.backup(${gid})`)
    await sleep(1100)
    fs.writeFileSync(saveFile, 'LEVEL 2')
    await ev(`window.kozo.api.saves.backup(${gid})`)
    fs.writeFileSync(saveFile, 'BROKEN')
    // The page was open already: leave it and come back, so it reads the backups again.
    await go('#/', 600); await go('#/settings?tab=data', 1200)
    const listed = await ev(`(async () => {
      for (let i = 0; i < 40; i++) { const r = document.querySelector('[data-backup-game="${gid}"]'); if (r) return r.innerText; await new Promise(x => setTimeout(x, 250)) }
      return 'NO ROW: ' + (document.querySelector('[data-backups-restore]')?.innerText || 'no section').slice(0, 400)
    })()`)
    check('Put a save back: the game is listed with its backups and Restore', /2 backups/.test(listed) && /Restore/.test(listed), listed)
    await ev(`document.querySelector('[data-backup-game="${gid}"] button')?.click(); true`); await sleep(1200)
    check('Put a save back: its window leads with the newest backup', await ev(`!!document.querySelector('[role=dialog] [data-restore-newest]')`))
    await ev(`[...document.querySelectorAll('[data-restore-newest] button')].find(b => /Restore/.test(b.innerText))?.click(); true`); await sleep(1000)
    check('Put a save back: it says in one sentence what happens', await ev(`/Your save goes back to .+ so you can undo/.test(document.querySelector('[role=dialog]')?.innerText || '')`))
    await ev(`document.querySelector('[data-restore-confirm]')?.click(); true`); await sleep(1800)
    check('Put a save back: the newest backup is on disk again', fs.readFileSync(saveFile, 'utf8') === 'LEVEL 2', fs.readFileSync(saveFile, 'utf8'))
    check('Put a save back: Newest still means the newest real backup, not the copy made before restoring', await ev(`!/before a restore/.test(document.querySelector('[data-restore-newest]')?.parentElement.innerText || '') && /your save before a restore/.test(document.querySelector('[data-older-backups]')?.textContent || '') && !document.querySelector('[data-older-backups]').open`))
    await ev(`document.querySelector('[data-restore-undo]')?.click(); true`); await sleep(1800)
    check('Put a save back: Undo puts back the save from before', fs.readFileSync(saveFile, 'utf8') === 'BROKEN', fs.readFileSync(saveFile, 'utf8'))
    // One game's backups turned off in the same window: what it has stays unless deleted there.
    const auto = require(path.join(root, 'electron', 'services', 'autoSaveBackup.js'))
    const points = () => ev(`window.kozo.api.saves.listBackups(${gid}).then(r => r.data.snapshots.length)`)
    const flip = () => ev(`document.querySelector('[data-save-backups] [role=switch]')?.click(); true`)
    const press = (label) => ev(`[...document.querySelectorAll('[data-save-backups] button')].find(b => b.innerText.trim() === '${label}')?.click(); true`)
    const had = await points()
    await flip(); await sleep(600)
    check('Backups off for one game: asks what to do with the ones there are', await ev(`/Keep the ${had} backups/.test(document.querySelector('[data-save-backups-ask=keep]')?.innerText || '')`))
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'saves-off.png'), (await win.webContents.capturePage()).toPNG())
    await press('Keep them'); await sleep(300)
    fs.writeFileSync(saveFile, 'LEVEL 3')
    await ev(`window.kozo.api.saves.setAutoBackup(true)`)
    await auto.catchUp()
    auto.beforePlay({ id: gid, name: 'Smoke Restore Game' }); await sleep(800)
    check('Backups off for one game: nothing new is backed up, the old ones stay', had > 0 && await points() === had, `${had} -> ${await points()}`)
    await flip(); await sleep(1800)
    check('Backups page behind it counts the new one by itself', await ev(`/${had + 1} backups/.test(document.querySelector('[data-backup-game="${gid}"]')?.textContent || '')`))
    check('Backups on again: the save is backed up at once', await points() === had + 1, String(await points()))
    await flip(); await sleep(600)
    await press('Delete them'); await sleep(300); await press('Delete all'); await sleep(1500)
    check('Backups page behind it shows they are gone by itself', await ev(`/Backups off$/.test(document.querySelector('[data-backups-off] [data-backup-game="${gid}"] [class*=connStatus]')?.textContent || '')`), await ev(`document.querySelector('[data-backup-game="${gid}"]')?.textContent || ''`))
    check('Delete them: its backups are gone, the save is not', await points() === 0 && fs.readFileSync(saveFile, 'utf8') === 'LEVEL 3', String(await points()))
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await sleep(400)
    await go('#/', 600); await go('#/settings?tab=data', 1200)
    check('Backups page: a game with backups off is only in the closed Backups off list', await ev(`(async () => { for (let i = 0; i < 40; i++) { const r = document.querySelector('[data-backup-game="${gid}"]'); if (r) return /Backups off/.test(r.textContent) && !!r.closest('[data-backups-off]') && !r.closest('details').open && document.querySelectorAll('[data-backup-game="${gid}"]').length === 1; await new Promise(x => setTimeout(x, 250)) } return false })()`))
    // Where a game was before it moved is kept by the database itself (services/gameMove.js).
    const mvDb = require(path.join(root, 'electron', 'db', 'database.js')).getDb(), mv = (p) => mvDb.prepare('UPDATE games SET install_path = ? WHERE id = ?').run(p, gid)
    mvDb.prepare('UPDATE games SET install_path = NULL, moved_from = NULL WHERE id = ?').run(gid)
    for (const p of ['C:\\Old\\Game', 'D:\\New\\Game', 'd:\\new\\game', 'C:\\Old\\Game', 'E:\\Last\\Game']) mv(p)
    const mvList = mvDb.prepare('SELECT moved_from FROM games WHERE id = ?').get(gid).moved_from
    check('Moved game: the folders it was in are remembered, each once', mvList && JSON.parse(mvList).join('|').toLowerCase() === 'c:\\old\\game|d:\\new\\game', mvList)
    await ev(`window.kozo.api.games.delete(${gid}).then(() => true)`)
    try { fs.rmSync(saveDir, { recursive: true, force: true }) } catch {}
  }

  // Restoring from that folder: the library and saves come back, the folder stays
  // where it is and becomes the copy, and KoZo's own backup home doesn't move.
  const settingsQ = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
  const backupHome = require(path.join(root, 'electron', 'services', 'backupHome.js'))
  const copyHome = path.join(copyTo, 'KoZo Backup')
  const blob = path.join('Saves', 'Smoke Restored', 'vault', 'blobs', 'abc.gz')
  fs.mkdirSync(path.join(copyHome, path.dirname(blob)), { recursive: true })
  fs.writeFileSync(path.join(copyHome, blob), 'saved game')
  fs.mkdirSync(path.join(copyHome, 'Data'), { recursive: true })
  const payload = require(path.join(root, 'electron', 'services', 'autoBackup.js')).buildPayload()
  fs.writeFileSync(path.join(copyHome, 'Data', 'kozo-autobackup.json'), JSON.stringify(payload))
  const baseBefore = backupHome.base()
  const restored = await ev(`window.kozo.api.backup.restoreFolder(${JSON.stringify(copyTo)}, { copy: true })`)
  check('Restore: reads the backup from the folder', restored?.ok && restored.data?.data?.games === payload.games.length, JSON.stringify(restored).slice(0, 200))
  check('Restore: backup home did not move', backupHome.base() === baseBefore, `${baseBefore} -> ${backupHome.base()}`)
  check('Restore: the folder becomes the copy', settingsQ.getSetting('backup_copy_dir') === copyHome, settingsQ.getSetting('backup_copy_dir'))
  check('Restore: saves came down to this PC', fs.existsSync(path.join(require(path.join(root, 'electron', 'services', 'saveBackup.js')).rootPath(), 'Smoke Restored', 'vault', 'blobs', 'abc.gz')))
  check('Restore: the folder keeps its files', fs.existsSync(path.join(copyHome, blob)))
  const noBackup = require('./lib/tempDir').tempDir('.kozo-smoke-empty-', os.homedir())
  const refused = await ev(`window.kozo.api.backup.restoreFolder(${JSON.stringify(noBackup)}, { copy: true })`)
  check('Restore: a folder with no backup is refused', refused?.ok === false && /No KoZo backup/.test(refused.error || ''), JSON.stringify(refused))
  await ev(`window.kozo.api.backup.copyOff()`)
  try { fs.rmSync(copyTo, { recursive: true, force: true }); fs.rmSync(noBackup, { recursive: true, force: true }) } catch {}
  }

  if (want('gamelist')) {
  // The Game List window: full width with the store tabs from the first frame for
  // a Steam game, the small form without one. Neither needs Steam to answer.
  {
    const api = `window.kozo.api.gameList`
    await ev(`(async () => {
      await ${api}.add({ name: 'Smoke Window Steam', steam_app_id: 814380, status: 'want_to_play', rating: null, game_id: null })
      await ${api}.add({ name: 'Smoke Window Plain', steam_app_id: null, status: 'want_to_play', rating: null, game_id: null })
      return true
    })()`)
    await ev(`location.hash = '#/plan'; true`); await sleep(300)
    await ev(`location.hash = '#/game-list'; true`)
    const open = (name) => ev(`(async () => {
      let wrap = null
      for (let i = 0; i < 100 && !wrap; i++) {
        wrap = [...document.querySelectorAll('.app-main [data-gpnav]')].find(c => c.innerText.includes(${JSON.stringify(name)}))
        if (!wrap) await new Promise(r => setTimeout(r, 100))
      }
      wrap?.firstElementChild?.click()
      let d = null
      for (let i = 0; i < 60 && !d; i++) {
        await new Promise(r => setTimeout(r, 50))
        d = document.querySelector('[role=dialog]')
      }
      // Layout width, not the on-screen box: the window opens with a small scale
      // animation. It also has to fit the screen, and the release machine's is small.
      const o = d?.parentElement
      const cs = o && getComputedStyle(o)
      const room = o ? Math.floor(o.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)) : 0
      const out = { width: d?.offsetWidth || 0, room, tabs: [...(d?.querySelectorAll('[role=tab]') || [])].map(t => t.innerText.trim()), text: d?.innerText || '',
        editButtons: [...(d?.querySelectorAll('button') || [])].filter(b => b.innerText.trim() === 'Edit' && b.getAttribute('role') !== 'tab').length }
      d?.querySelector('button[aria-label="Close dialog"]')?.click()
      await new Promise(r => setTimeout(r, 300))
      return out
    })()`)
    const steam = await open('Smoke Window Steam')
    check('Game List window: full width at once', steam.width === Math.min(1120, steam.room), `${steam.width} of ${steam.room}`)
    check('Game List window: store tabs, Prices and Edit', ['Overview', 'About', 'Details', 'System requirements', 'Prices', 'Edit'].every(t => steam.tabs.includes(t)), steam.tabs.join(', '))
    check('Game List window: one way into editing', steam.editButtons === 0, steam.editButtons)
    const plain = await open('Smoke Window Plain')
    check('Game List window: no Steam page keeps the small form', plain.width === Math.min(560, plain.room) && plain.tabs.length === 0 && /Status/i.test(plain.text), `${plain.width} of ${plain.room}`)
    await ev(`location.hash = '#/settings?tab=layout'; true`); await sleep(1800)
    await ev(`location.hash = '#/settings?tab=tracking'; true`); await sleep(1800)
    check('Settings: stop counting after switching away, 1 minute by default', await ev(`document.querySelector('[aria-label="Stop counting after switching away"] [aria-pressed=true]')?.innerText === '1m'`))
    // Play Plan: a dropped game leaves the month's count (the maker: "what if I don't like it?").
    const plan = await ev(`(async () => {
      const d = new Date(), month = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
      const ids = []
      for (const [name, status] of [['Smoke Window Plan Done', 'finished'], ['Smoke Window Plan Dropped', 'dropped'], ['Smoke Window Plan Next', 'want_to_play']]) {
        const r = await ${api}.add({ name, steam_app_id: null, status, rating: null, game_id: null }); ids.push(r.data?.id ?? r.data)
      }
      await ${api}.planMonth(ids, month)
      const sm = ((await ${api}.planSummary()).data || []).find(m => m.month === month) || {}
      location.hash = '#/plan'
      await new Promise(r => setTimeout(r, 2200))
      return { sm, text: document.querySelector('.app-main')?.innerText || '' }
    })()`)
    const want = `${plan.sm.done} of ${plan.sm.total - plan.sm.dropped} done · ${plan.sm.dropped} dropped`
    check('Play Plan: a dropped game leaves the count', plan.sm.dropped >= 1 && plan.text.includes(want), `${want} | ${JSON.stringify(plan.sm)}`)
    // Several games dragged at once (the maker: "what if I want to move like 6 games together"):
    // in Select, dragging one selected card carries the others; they land together, in order.
    const moved = await ev(`(async () => {
      for (const n of ['A', 'B', 'C', 'D', 'E']) await ${api}.add({ name: 'Smoke Window Move ' + n, steam_app_id: null, status: 'want_to_play', rating: null, game_id: null })
      location.hash = '#/plan'; await new Promise(r => setTimeout(r, 300))
      location.hash = '#/game-list'; await new Promise(r => setTimeout(r, 1800))
      const cards = () => [...document.querySelectorAll('.app-main [data-gamelist-card]')]
      const nameOf = (c) => (c.innerText.match(/Smoke Window Move ([A-E])/) || [])[1] || null
      const before = cards().map(nameOf).filter(Boolean)
      if (before.length < 5) return { error: 'cards not shown', before }
      document.querySelector('button[aria-label="Select games"]').click(); await new Promise(r => setTimeout(r, 300))
      const pick = [before[1], before[3], before[4]]
      for (const n of pick) { cards().find(c => nameOf(c) === n).firstElementChild.click(); await new Promise(r => setTimeout(r, 120)) }
      const hint = document.querySelector('.app-main').innerText.includes('drag one to move them together')
      const grab = cards().find(c => nameOf(c) === pick[1]), target = cards().find(c => nameOf(c) === before[0])
      const dt = new DataTransfer()
      const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }))
      fire(grab, 'dragstart'); await new Promise(r => setTimeout(r, 150))
      const faded = cards().filter(c => /cardCarried/.test(c.className)).length
      fire(target, 'dragenter'); fire(target, 'dragover'); fire(target, 'drop'); fire(grab, 'dragend')
      await new Promise(r => setTimeout(r, 1200))
      const after = cards().map(nameOf).filter(Boolean)
      const saved = ((await ${api}.list({ limit: 200 })).data?.items || []).map(r => (r.name.match(/^Smoke Window Move ([A-E])$/) || [])[1]).filter(Boolean)
      document.querySelector('button[aria-label="Select games"]')?.click()
      return { before, pick, hint, faded, after, saved }
    })()`)
    const together = moved.after && JSON.stringify(moved.after) === JSON.stringify([...moved.pick, ...moved.before.filter(n => !moved.pick.includes(n))])
    check('Game List: select mode says several games can be dragged together', !!moved.hint, JSON.stringify(moved))
    check('Game List: dragging one selected game carries the others (they fade while moving)', moved.faded === 3, JSON.stringify(moved))
    check('Game List: they land together before the target, in their order, and the order is saved', together && JSON.stringify(moved.saved) === JSON.stringify(moved.after), JSON.stringify(moved))
    // Leave the list as it was: Pick for me below chooses from it.
    await ev(`(async () => {
      const rows = (await ${api}.list({ limit: 50 })).data?.items || []
      for (const r of rows) if (/^Smoke Window /.test(r.name)) await ${api}.delete(r.id)
      return true
    })()`)
  }
  }

  if (want('year')) {
  // A play over midnight is on both days (queries/sessions.js LAST_PLAY_DAY), in this PC's time.
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const { LAST_PLAY_DAY } = require(path.join(root, 'electron', 'db', 'queries', 'sessions.js'))
    const lastDay = (h, m, secs) => db.prepare(`SELECT ${LAST_PLAY_DAY} AS d FROM (SELECT ? AS started_at, ? AS duration_seconds) s`)
      .get(new Date(2026, 10, 26, h, m).toISOString(), secs).d
    check('midnight: 23:00 to 1:00 counts for both days', lastDay(23, 0, 7200) === '2026-11-27', lastDay(23, 0, 7200))
    check('midnight: half an hour from 23:00, or 40 s past midnight, stays one day', lastDay(23, 0, 1800) === '2026-11-26' && lastDay(23, 59, 100) === '2026-11-26' && lastDay(12, 0, null) === '2026-11-26')
  }
  // Your year, on seeded sessions: the numbers on the page match the database, and
  // sharing makes a real picture. Steam isn't needed for any of it.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const y = new Date().getFullYear()
    const addSession = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, idle_seconds) VALUES (?, ?, ?, ?, 0)')
    const added = [
      [seeded[0], `${y}-02-10T12:00:00.000Z`, `${y}-02-10T13:00:00.000Z`, 3600],
      [seeded[0], `${y}-02-11T12:00:00.000Z`, `${y}-02-11T12:30:00.000Z`, 1800],
      [seeded[1], `${y}-03-15T12:00:00.000Z`, `${y}-03-15T14:00:00.000Z`, 7200],
      [seeded[1], `${y - 1}-06-15T12:00:00.000Z`, `${y - 1}-06-15T12:40:00.000Z`, 2400],
    ].map(a => addSession.run(...a).lastInsertRowid)
    const year = await ev(`window.kozo.api.stats.year(${y})`)
    const d = year?.data
    check('Your year: totals', d?.seconds === 12600 && d.sessions === 3 && d.games === 2 && d.days === 3, JSON.stringify(d && { s: d.seconds, n: d.sessions, g: d.games, days: d.days }))
    check('Your year: last year stays out', (await ev(`window.kozo.api.stats.year(${y - 1})`))?.data?.seconds === 2400)
    check('Your year: streak and busiest month', d?.streak === 2 && d.busiestMonth === 3, JSON.stringify(d && [d.streak, d.busiestMonth]))
    check('Your year: most played first', d?.topGames?.[0]?.id === seeded[1] && d.topGames[0].seconds === 7200)
    check('Your year: both years offered', JSON.stringify((await ev(`window.kozo.api.stats.years()`))?.data?.slice(0, 2)) === JSON.stringify([y, y - 1]))
    await go('#/activity?tab=year', 1500)
    const page = await ev(`(() => ({
      hours: document.querySelector('[data-year-hours]')?.innerText || '',
      bars: document.querySelectorAll('.app-main [class*=_col_]').length,
      over: document.querySelector('.app-main').scrollWidth > document.querySelector('.app-main').clientWidth + 2,
      boundary: /Something went wrong/i.test(document.body.innerText),
    }))()`)
    check('Your year: shows the hours', /^3h/.test(page.hours), page.hours)
    check('Your year: a bar place for each month', page.bars === 12, String(page.bars))
    check('Your year: no sideways scroll', !page.over && !page.boundary)
    check('Your year: each month knows its games', d?.monthGames?.[1]?.[0]?.id === seeded[0] && d.monthGames[1][0].seconds === 5400 && d.monthGames[2][0]?.id === seeded[1] && d.monthGames[0].length === 0)
    const month = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const head = () => document.querySelector('[data-year-top] h2')?.innerText, ids = () => [...document.querySelectorAll('[data-year-game]')].map(x => Number(x.dataset.yearGame))
      const feb = () => document.querySelectorAll('[data-year-months] button')[1]
      const year = { head: head(), ids: ids() }
      feb().click(); await wait(300); const one = { head: head(), ids: ids() }
      feb().click(); await wait(300); return { year, one, back: head(), idle: document.querySelectorAll('[data-year-months] button')[0].disabled }
    })()`)
    check('Your year: a month shows what was played in it', month.year.ids.length === 2 && month.one.head === 'Most played in February' && month.one.ids.join() === String(seeded[0]) && month.back === 'Most played' && month.idle, JSON.stringify(month))
    await ev(`[...document.querySelectorAll('.app-main button')].find(b => b.innerText.trim() === 'Share')?.click(); true`)
    await sleep(700)
    // Every style: whole 2:3 posters, inside the picture, at its own size.
    for (const [style, size, posters] of [['posters', '1200x675', 2], ['cinematic', '1200x675', 2], ['wall', '1200x', 2], ['stats', '1200x675', 0], ['story', '1080x1920', 2]]) {
      const r = await ev(`(async () => {
        document.querySelector('[data-share-style=${style}]').click(); await new Promise(r => setTimeout(r, 450))
        const el = document.querySelector('[data-share-card=${style}]'), r = el?.getBoundingClientRect(), z = window.kozo.ui.getZoom()
        if (!r) return null
        const [w, h] = '${size}'.split('x').map(Number)
        const ps = [...el.querySelectorAll('[data-share-poster]')].map(p => p.getBoundingClientRect())
        const pic = await window.kozo.api.stats.captureCard({ x: r.left * z, y: r.top * z, width: r.width * z, height: r.height * z, out: w, outHeight: h || Math.round(r.height * w / r.width) }, 'probe', ${y})
        return { pic: pic?.data, ps: ps.length, whole: ps.every(p => Math.abs(p.width / p.height - 2 / 3) < 0.02 && p.left >= r.left - 1 && p.right <= r.right + 1 && p.top >= r.top - 1 && p.bottom <= r.bottom + 1), fits: r.bottom <= innerHeight && r.right <= innerWidth }
      })()`)
      check(`Your year: the ${style} picture`, r && r.ps >= posters && r.whole && r.fits && `${r.pic?.width}x${r.pic?.height}`.startsWith(size) && r.pic.colors > 8, JSON.stringify(r))
    }
    const shot = await ev(`(async () => {
      const r = document.querySelector('[data-share-card]')?.getBoundingClientRect()
      if (!r) return null
      const z = window.kozo.ui.getZoom()
      return window.kozo.api.stats.captureCard({ x: r.left * z, y: r.top * z, width: r.width * z, height: r.height * z }, 'probe', ${y})
    })()`)
    check('Your year: sharing makes a real picture', shot?.ok && shot.data.width > 100 && shot.data.colors > 8 && shot.data.bytes > 1000, JSON.stringify(shot))
    await escape(); await sleep(300)
    db.prepare(`DELETE FROM sessions WHERE id IN (${added.map(() => '?').join(',')})`).run(...added)
    check('Your year: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('sessions')) {
  // The chart's bars are days. A bar narrows the rows under the bars to that day, a row
  // opens what happened in it, under itself. No popups. Seeded, so Steam isn't needed.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const ago = (h) => new Date(Date.now() - h * 3600000).toISOString()
    const addSession = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, idle_seconds, achievements_unlocked) VALUES (?, ?, ?, ?, ?, ?)')
    const session = addSession.run(seeded[0], ago(3), ago(1), 3600, 3600, 2).lastInsertRowid
    const near = addSession.run(seeded[0], ago(4), ago(3.5), 1800, 0, 1).lastInsertRowid   // usually the same day
    const older = addSession.run(seeded[0], ago(72), ago(71.5), 1800, 0, 1).lastInsertRowid
    const addAch = db.prepare('INSERT INTO achievements (game_id, steam_api_name, display_name, description) VALUES (?, ?, ?, ?)')
    const unlock = db.prepare("INSERT INTO achievement_unlocks (achievement_id, session_id, unlocked_at, source) VALUES (?, ?, ?, 'manual')")
    const achs = ['First', 'Second', 'Near', 'Older', 'Elsewhere', 'Locked'].map(n => addAch.run(seeded[0], 'smoke_' + n, 'Smoke ' + n, 'A test achievement').lastInsertRowid)
    unlock.run(achs[1], session, ago(1.5))
    unlock.run(achs[0], session, ago(2.5))
    unlock.run(achs[2], near, ago(3.8))
    unlock.run(achs[3], older, ago(71.75))
    unlock.run(achs[4], null, ago(2))
    const keyOf = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
    const dayKey = keyOf(ago(3)), olderKey = keyOf(ago(72))
    const sameDay = dayKey === keyOf(ago(4))
    await go(`#/game/${seeded[0]}`, 2500)
    const open = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const details = () => [...document.querySelectorAll('[data-session-detail]')]
      const text = () => details().map(d => d.innerText).join(' | ')
      const rows = () => document.querySelectorAll('[data-session-row]').length
      const row = (id) => document.querySelector('[data-session-row="' + id + '"]')
      const openRow = async (id) => { row(id)?.click(); await wait(300) }
      const dialogs = () => document.querySelectorAll('[role="dialog"]').length
      const esc = async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300) }
      const tab = (name) => [...document.querySelectorAll('.app-main button')].find(b => new RegExp('^' + name).test(b.innerText.trim()))?.click()
      const bar = async (key) => { document.querySelector('[data-month-day="' + key + '"]')?.click(); await wait(300) }
      tab('Sessions')
      await wait(300)
      const allRows = rows()
      const bars = document.querySelectorAll('[data-month-day]').length
      const zero = document.querySelectorAll('.app-main div[title$="no play"]').length

      await bar('${dayKey}')
      const chartBottom = document.querySelector('[data-month-day]').getBoundingClientRect().bottom
      const rowTop = row('${session}')?.getBoundingClientRect().top ?? -1
      const picked = { popup: dialogs(), rows: rows(), under: rowTop >= chartBottom, pressed: document.querySelector('[data-month-day="${dayKey}"]')?.getAttribute('aria-pressed'), closed: text(), allButton: [...document.querySelectorAll('.app-main button')].some(b => /All sessions/.test(b.innerText)), rowText: row('${session}')?.innerText }
      await openRow('${session}')
      const opened = text()
      const detailTop = details()[0]?.getBoundingClientRect().top ?? -1
      const underRow = detailTop >= (row('${session}')?.getBoundingClientRect().bottom ?? 1e9)
      await openRow('${near}')
      const switched = text()
      await openRow('${near}')
      const closedAgain = details().length
      await bar('${dayKey}')
      const backRows = rows()

      await bar('${olderKey}')
      const olderDay = text(), olderRows = rows()
      await bar('${olderKey}')
      const allAgain = rows()

      await openRow('${session}')
      const fromRow = text(), rowDialogs = dialogs(), rowKeepsList = rows()
      ;[...details()[0].querySelectorAll('button')].find(b => b.innerText.includes('Smoke First'))?.click()
      await wait(300)
      const stacked = dialogs(), stillThere = details().length
      await esc()
      const afterEsc = dialogs(), dayAfterEsc = details().length

      tab('Overview')
      await wait(400)
      await bar('${olderKey}')
      const fromOverview = text(), fromOverviewRows = rows()
      tab('Overview')
      await wait(400)
      document.querySelector('[data-session-row="${session}"]')?.click()
      await wait(300)
      const rowFromOverview = text()
      return { allRows, bars, zero, picked, opened, underRow, switched, closedAgain, backRows, olderDay, olderRows, allAgain, fromRow, rowDialogs, rowKeepsList, stacked, stillThere, afterEsc, dayAfterEsc, fromOverview, fromOverviewRows, rowFromOverview }
    })()`)
    check('Chart: a bar is a day, and only days with play can be clicked', open?.bars === (sameDay ? 2 : 3) && open.zero >= 1, JSON.stringify(open && [open.bars, open.zero]))
    check('Chart: every session is listed before a bar is picked', open?.allRows === 3, open?.allRows)
    check('Chart: a bar opens no popup', open?.picked?.popup === 0)
    check('Chart: the day shows as rows under the bars, with nothing else added', open?.picked?.under && open.picked.allButton === false && /\d/.test(open.picked.rowText || ''), JSON.stringify(open?.picked)?.slice(0, 200))
    check('Chart: only that day\'s sessions', open?.picked?.rows === (sameDay ? 2 : 1), open?.picked?.rows)
    check('Chart: the picked bar is marked', open?.picked?.pressed === 'true')
    if (sameDay) {
      check('Chart: several sessions start closed', !/Smoke First|Smoke Near/.test(open?.picked?.closed || ''), open?.picked?.closed?.slice(0, 160))
      check('Chart: opening a session shows what happened in it', /Smoke First/.test(open?.opened || '') && !/Smoke Near/.test(open?.opened || ''), open?.opened?.slice(0, 160))
      check('Chart: it opens right under its row', open?.underRow === true)
      check('Chart: opening another shows that one instead', /Smoke Near/.test(open?.switched || '') && !/Smoke First/.test(open?.switched || ''), open?.switched?.slice(0, 160))
      check('Chart: the same row again closes it', open?.closedAgain === 0, open?.closedAgain)
    }
    check('Chart: the session says played and paused', /1h played, 1h paused/i.test(open?.opened || ''), open?.opened?.slice(0, 160))
    check('Chart: the picked bar again goes back to every session', open?.backRows === 3)
    // Nothing opens by itself, also with one session (the maker's call): only a click opens it.
    check('Chart: a day with one session shows it closed', open?.olderRows === 1 && (open?.olderDay || '') === '', open?.olderDay?.slice(0, 160))
    check('Chart: that bar again goes back too', open?.allAgain === 3)
    check('Session row: opens itself in the full list, no popup', /Smoke First/.test(open?.fromRow || '') && /Smoke Second/.test(open?.fromRow || '') && open.rowDialogs === 0 && open.rowKeepsList === 3, open?.fromRow?.slice(0, 160))
    check('Session row: in the order they came', (open?.fromRow || '').indexOf('Smoke First') < (open?.fromRow || '').indexOf('Smoke Second'))
    check('Session row: only what this session earned', !/Smoke Older|Smoke Elsewhere|Smoke Locked/.test(open?.fromRow || ''))
    check('Session row: an achievement opens on top, and the session stays open', open?.stacked === 1 && open.stillThere === 1 && open.afterEsc === 0 && open.dayAfterEsc === 1, JSON.stringify(open && [open.stacked, open.afterEsc, open.dayAfterEsc]))
    check('Overview: a bar goes to that day under the bars, closed', open?.fromOverviewRows === 1 && (open?.fromOverview || '') === '', JSON.stringify([open?.fromOverviewRows, open?.fromOverview?.slice(0, 80)]))
    check('Overview: a session goes there, open', /Smoke First/.test(open?.rowFromOverview || ''), open?.rowFromOverview?.slice(0, 120))
    db.prepare(`DELETE FROM achievements WHERE id IN (${achs.map(() => '?').join(',')})`).run(...achs)
    db.prepare('DELETE FROM sessions WHERE id IN (?, ?, ?)').run(session, near, older)
    await ev(`location.hash = '#/'; true`); await sleep(600)
    check('Session window: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('toolexe')) {
  // A tool or an installer as a game's exe: its page says so, until it has sessions.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const tool = db.prepare("INSERT INTO games (name, exe_name, source, is_installed) VALUES ('Smoke Tool Game', 'WorldBuilder.exe', 'cracked', 1)").run().lastInsertRowid
    await go(`#/game/${tool}`, 1500)
    const note = () => ev(`document.querySelector('[data-exe-note]')?.innerText || ''`)
    check('Wrong exe: the page says what KoZo is watching', /WorldBuilder\.exe/.test(await note()) && /tracked/.test(await note()), await note())
    const opened = await ev(`(async () => {
      document.querySelector('[data-exe-note] button')?.click()
      await new Promise(r => setTimeout(r, 400))
      return document.querySelectorAll('[role="dialog"]').length
    })()`)
    check('Wrong exe: its button opens Edit', opened === 1, opened)
    await escape(); await sleep(300)
    const sid = db.prepare("INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 600)").run(tool, new Date(Date.now() - 3600000).toISOString(), new Date().toISOString()).lastInsertRowid
    await go('#/', 400); await go(`#/game/${tool}`, 1200)
    check('Wrong exe: a game with sessions shows no note', (await note()) === '')
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sid)
    db.prepare('UPDATE games SET exe_name = ? WHERE id = ?').run('The Real Game.exe', tool)
    await go('#/', 400); await go(`#/game/${tool}`, 1200)
    check('Wrong exe: a real exe shows no note', (await note()) === '')
    db.prepare('DELETE FROM games WHERE id = ?').run(tool)
    await go('#/', 400)
    check('Wrong exe: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('scan')) {
  // Scan PC with games KoZo already has: a removed one comes back, a wrong game file is fixed,
  // a moved game is found again, and any card's game file can be chosen by hand.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    // Not under Temp: Scan PC never looks inside a temp folder. Made-up names only.
    const scanRoot = path.join(os.homedir(), `kozo-smoke-scan-${process.pid}`, 'Games')
    const put = (rel) => { const f = path.join(scanRoot, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.alloc(64)); return f }
    put('Smoke Back/SmokeBack.exe')
    put('Smoke Fix/SmokeFix.exe'); put('Smoke Fix/WorldBuilder.exe')
    put('Smoke - Moved/SmokeMoved.exe')
    put('Smoke Fine/SmokeFine.exe'); put('Smoke Fine/bin/FineAlt.exe')
    put('Smoke Unsure/Thing.exe'); put('Smoke Unsure/bin/Other.exe')
    put('Smoke Tools/WorldBuilder.exe')
    const addRow = (name, dir, exe, more = {}) => db.prepare(`INSERT INTO games (name, exe_name, install_path, source, is_cracked, is_installed, is_archived)
      VALUES (@name, @exe, @dir, 'cracked', 1, @inst, @arch)`).run({ name, exe, dir, inst: more.inst ?? 1, arch: more.arch ?? 0 }).lastInsertRowid
    const ids = {
      back: addRow('Smoke Back', path.join(scanRoot, 'Smoke Back'), 'SmokeBack.exe', { inst: 0, arch: 1 }),
      fix: addRow('Smoke Fix', path.join(scanRoot, 'Smoke Fix'), 'WorldBuilder.exe'),
      moved: addRow('Smoke: Moved™', 'C:\\SmokeGone\\Smoke Moved', 'SmokeMoved.exe', { inst: 0 }),
      fine: addRow('Smoke Fine', path.join(scanRoot, 'Smoke Fine'), 'SmokeFine.exe'),
    }
    const row = (id) => db.prepare('SELECT * FROM games WHERE id = ?').get(id)
    const wasPaths = settings.getSetting('scan_paths')
    settings.setSetting('scan_paths', JSON.stringify([scanRoot]))
    await go('#/', 1200)
    await ev(`document.querySelector('[data-tour="scan-pc"]')?.click(); true`)
    let cards = []
    // Also until they are drawn: a card (content-visibility) has no text before its first frame.
    for (let i = 0; i < 60 && !(cards.length && cards[0].text); i++) {
      await sleep(250)
      cards = await ev(`[...document.querySelectorAll('[data-scan-card]')].map(c => ({ name: c.dataset.scanName, state: c.dataset.scanCard, text: c.innerText }))`)
    }
    const card = (part) => cards.find(c => c.name.includes(part)) || { state: 'missing', text: '' }
    check('Scan: a removed game installed again can be brought back', card('Smoke Back').state === 'update' && /Removed/.test(card('Smoke Back').text) && /Back in your Library/.test(card('Smoke Back').text), JSON.stringify(card('Smoke Back')))
    check('Scan: a tool stored as the game gets the real file offered', card('Smoke Fix').state === 'update' && /Game file\s*SmokeFix\.exe, was WorldBuilder\.exe/.test(card('Smoke Fix').text), JSON.stringify(card('Smoke Fix')))
    check('Scan: a moved game is found again by itself, its file kept', /Found again/.test(card('Moved').text) &&
      row(ids.moved).install_path === path.join(scanRoot, 'Smoke - Moved') && row(ids.moved).is_installed === 1 && row(ids.moved).exe_name === 'SmokeMoved.exe', JSON.stringify(card('Moved')))
    check('Scan: a game that is fine has nothing to do', card('Smoke Fine').state === 'in-library' && /In your Library/.test(card('Smoke Fine').text), JSON.stringify(card('Smoke Fine')))
    check('Scan: no sign of a game, not sure', card('Smoke Unsure').state === 'unsure', JSON.stringify(card('Smoke Unsure')))
    check('Scan: only tools, no game file yet', card('Smoke Tools').state === 'no-file' && /Choose the game file/.test(card('Smoke Tools').text), JSON.stringify(card('Smoke Tools')))
    const scanText = await ev(`document.querySelector('[role=dialog]')?.innerText || ''`)
    check('Scan: no long dashes, never the forbidden word', !/[\u2013\u2014]/.test(scanText) && !/\bcrack(ed|s)?\b/i.test(scanText), (scanText.match(/.{0,30}([\u2013\u2014]|crack).{0,30}/i) || [''])[0])

    // The game file menu: every file in the folder, with its size, folder and what it is.
    const pickIn = (part, file) => ev(`(async () => { try {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const c = [...document.querySelectorAll('[data-scan-card]')].find(x => x.dataset.scanName.includes(${JSON.stringify(part)}))
      c.querySelector('[data-scan-exe]').click(); await wait(300)
      const menuEl = document.querySelector('[role=menu]')
      const menu = menuEl?.innerText || ''
      // A click by script works even under the window; a person needs the menu on top.
      const mr = menuEl?.getBoundingClientRect()
      const onTop = !!mr && menuEl.contains(document.elementFromPoint(mr.left + mr.width / 2, mr.top + Math.min(mr.height - 4, 30)))
      ${file ?`;[...document.querySelectorAll('[role=menu] button')].find(b => b.innerText.includes(${JSON.stringify(file)}))?.click(); await wait(300)` : ''}
      return { menu, onTop, state: c.dataset.scanCard, text: c.innerText, hash: location.hash, dialogs: document.querySelectorAll('[role=dialog]').length, title: document.querySelector('[role=dialog] h2')?.innerText }
    } catch (e) { return { error: String(e && e.stack || e) } } })()`)
    const unsure = await pickIn('Smoke Unsure', 'Other.exe')
    check('Scan: the file menu opens on top of the results window', unsure.onTop, JSON.stringify(unsure))
    check('Scan: the file menu lists the folder\'s files, size and folder',/Thing\.exe/.test(unsure.menu) && /Other\.exe/.test(unsure.menu) && /\bbin\b/.test(unsure.menu) && /Not sure/.test(unsure.menu) && /Browse for the file/.test(unsure.menu), unsure.menu)
    check('Scan: picking a file makes the game ready to add', unsure.state === 'new' && /Other\.exe/.test(unsure.text), JSON.stringify(unsure))
    const tools = await pickIn('Smoke Tools', 'WorldBuilder.exe')
    check('Scan: a tool can still be picked by hand, with a warning', tools.state === 'new' && /Looks like a tool/.test(tools.text) && /Tool/.test(tools.menu), JSON.stringify(tools))
    const fine = await pickIn('Smoke Fine', 'FineAlt.exe')
    check('Scan: another file on a game in KoZo turns it into an update', fine.state === 'update' && /FineAlt\.exe/.test(fine.text), JSON.stringify(fine))
    const esc = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const c = [...document.querySelectorAll('[data-scan-card]')].find(x => x.dataset.scanName.includes('Smoke Fix'))
      c.querySelector('[data-scan-exe]').click(); await wait(300)
      const opened = !!document.querySelector('[role=menu]')
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300)
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(300)
      return { opened, menu: !!document.querySelector('[role=menu]'), dialog: !!document.querySelector('[role=dialog]') }
    })()`)
    check('Scan: Escape closes the file menu, not the results', esc.opened && !esc.menu && esc.dialog, JSON.stringify(esc))

    // Tick the updates and the new ones, then do it.
    const applied = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      document.querySelector('[data-scan-select-updates]')?.click(); await wait(200)
      for (const part of ['Smoke Unsure', 'Smoke Tools']) {
        const c = [...document.querySelectorAll('[data-scan-card]')].find(x => x.dataset.scanName.includes(part))
        if (!c.className.includes('Selected')) c.click()
      }
      await wait(200)
      const label = document.querySelector('[data-scan-apply]').innerText
      document.querySelector('[data-scan-apply]').click()
      // Adding waits up to 10 s for covers (none come offline). The Library closes the window once done.
      for (let i = 0; i < 120 && document.querySelector('[data-scan-apply]') && !document.querySelector('[data-scan-msg]'); i++) await wait(200)
      return { label, closed: !document.querySelector('[data-scan-apply]'), msg: document.querySelector('[data-scan-msg]')?.innerText || '' }
    })()`)
    check('Scan: one button adds and updates', /Add 2, update 3/.test(applied.label) && (applied.closed || /Added 2, updated 3/.test(applied.msg)), JSON.stringify(applied))
    const back = row(ids.back), fix = row(ids.fix), fineRow = row(ids.fine)
    check('Scan: the removed game is back and installed', back.is_archived === 0 && back.is_installed === 1, JSON.stringify(back))
    check('Scan: the wrong game file is fixed', fix.exe_name === 'SmokeFix.exe', fix.exe_name)
    check('Scan: a file picked for a game in KoZo is saved', fineRow.exe_name === 'FineAlt.exe', fineRow.exe_name)
    const addedUnsure = db.prepare("SELECT * FROM games WHERE exe_name = 'Other.exe'").get()
    check('Scan: a new game with a picked file lives where that file is', addedUnsure?.install_path === path.join(scanRoot, 'Smoke Unsure', 'bin'), JSON.stringify(addedUnsure))
    check('Scan: a hand-picked file is added even where only tools were found', !!db.prepare("SELECT 1 FROM games WHERE exe_name = 'WorldBuilder.exe' AND install_path LIKE ?").get(scanRoot + '%'))
    await escape(); await sleep(400)
    await go('#/', 1200)
    const grid = await ev(`[...document.querySelectorAll('.app-main [data-gpnav]')].map(c => c.innerText).join(' | ')`)
    check('Scan: the game brought back is in the Library', /Smoke Back/.test(grid), grid.slice(0, 200))

    db.prepare("DELETE FROM games WHERE install_path LIKE ?").run(scanRoot + '%')
    db.prepare('DELETE FROM games WHERE id IN (?, ?, ?, ?)').run(ids.back, ids.fix, ids.moved, ids.fine)
    db.prepare("DELETE FROM game_list WHERE name LIKE 'Smoke%' AND game_id IS NULL AND name NOT IN ('Smoke Alpha', 'Smoke Beta', 'Smoke Gamma')").run()
    settings.setSetting('scan_paths', wasPaths || '')
    try { fs.rmSync(path.dirname(scanRoot), { recursive: true, force: true }) } catch {}
    await go('#/', 600)
    check('Scan: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('drive')) {
  // Signing in with a Google account that holds another PC's backup: three questions, one
  // after another. A pretend Drive, so no account and no network. Ids collide on purpose:
  // the other PC's first game has the id of a different game here.
  {
    const before = errors.length
    const { createFakeDrive, install } = require('./fake-drive')
    const zlib = require('zlib'), crypto = require('crypto')
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const googleDrive = require(path.join(root, 'electron', 'services', 'googleDrive.js'))
    const saveVault = require(path.join(root, 'electron', 'services', 'saveVault.js'))
    const saveBackup = require(path.join(root, 'electron', 'services', 'saveBackup.js'))
    const autoBackup = require(path.join(root, 'electron', 'services', 'autoBackup.js'))
    const drive = createFakeDrive()
    const undo = install(drive)
    const realConnect = googleDrive.connect
    googleDrive.connect = async () => ({ email: 'someone@example.com' })
    const was = { id: settings.getSetting('gdrive_client_id'), secret: settings.getSetting('gdrive_client_secret') }
    settings.setSetting('gdrive_client_id', 'smoke.apps.googleusercontent.com')
    settings.setSetting('gdrive_client_secret', 'smoke')
    settings.setSetting('gdrive_token', 'raw:' + Buffer.from(JSON.stringify({ refresh_token: 'fake' })).toString('base64'))

    const here = db.prepare('SELECT id, name FROM games WHERE id IN (?, ?)').all(seeded[0], seeded[1])
    const hereFirst = here.find(g => g.id === seeded[0]), hereSecond = here.find(g => g.id === seeded[1])
    const count = (t) => db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c
    const at = (h) => new Date(Date.now() - h * 3600000).toISOString()
    const content = Buffer.from('a save from the other PC')
    const hash = crypto.createHash('sha1').update(content).digest('hex')
    const payload = {
      version: 1, app: 'kozo', install: 'other-pc', pc: 'SMOKE-PC', exported_at: at(2), auto: true,
      games: [
        { id: seeded[0], name: 'Smoke Other PC Game', steam_app_id: null, exe_name: 'other.exe', source: 'manual', install_path: 'Q:/nowhere', is_installed: 1, total_playtime_seconds: 3600, created_at: at(90) },
        { id: 987654, name: hereSecond.name, steam_app_id: null, exe_name: 'theirs.exe', source: 'manual', total_playtime_seconds: 1800 },
      ],
      sessions: [
        { id: 1, game_id: seeded[0], started_at: at(30), ended_at: at(29), duration_seconds: 3600, achievements_unlocked: 1 },
        { id: 2, game_id: 987654, started_at: at(40), ended_at: at(39.5), duration_seconds: 1800, achievements_unlocked: 0 },
      ],
      achievements: [{ id: 1, game_id: seeded[0], steam_api_name: 'smoke_other', display_name: 'Smoke Other Unlock' }],
      achievement_unlocks: [{ id: 1, achievement_id: 1, session_id: 1, unlocked_at: at(29.5), source: 'crack' }],
      game_list: [
        { id: 1, game_id: seeded[0], name: 'Smoke Other PC Game', status: 'playing' },
        { id: 2, game_id: 987654, name: hereSecond.name, status: 'dropped' },
        { id: 3, game_id: null, name: 'Smoke Wish', steam_app_id: 987001, status: 'upcoming' },
        { id: 4, game_id: null, name: 'Smoke Wish', steam_app_id: 987001, status: 'upcoming' },
      ],
      settings: [{ key: 'smoke_from_other_pc', value: '1' }],
    }
    const folder = 'Smoke Other PC Game'
    const snap = { id: '2026-01-01T00-00-00-000Z_manual', gameId: seeded[0], gameName: folder, createdAt: at(2), reason: 'manual', label: null, sources: ['C:\\Users\\SomeoneElse\\AppData\\Roaming\\SmokeOther'], files: [{ s: 0, p: 'save.dat', h: hash, n: content.length, m: Date.now() }], bytes: content.length }
    const root0 = (await drive.request({ method: 'post', url: 'https://www.googleapis.com/drive/v3/files', data: { name: 'KoZo Backup', mimeType: 'application/vnd.google-apps.folder' } })).data.id
    const put = (name, bytes) => drive.add({ name, parents: [root0] }, Buffer.from(bytes))
    put('Data/kozo-library-other-pc.json', JSON.stringify(payload))
    put(`Saves/${folder}/vault/blobs/${hash}.gz`, zlib.gzipSync(content))
    put(`Saves/${folder}/vault/snapshots/${snap.id}.json`, JSON.stringify(snap))
    put(`Saves/${folder}/vault/meta.json`, JSON.stringify({ gameId: seeded[0], gameName: folder, vault: 1 }))
    const otherFile = Buffer.from(drive.read('Data/kozo-library-other-pc.json'))

    const offerStep = () => ev(`document.querySelector('[data-drive-offer]')?.dataset.driveOffer || ''`)
    const offerText = () => ev(`document.querySelector('[data-drive-offer]')?.innerText || ''`)
    const waitStep = async (want) => { for (let i = 0; i < 60 && (await offerStep()) !== want; i++) await sleep(100); return offerStep() }
    const press = (which) => ev(`document.querySelector('[data-offer-${which}]')?.click(); true`)
    const startCounts = { games: count('games'), list: count('game_list'), sessions: count('sessions') }
    const playedBefore = db.prepare('SELECT total_playtime_seconds t FROM games WHERE id = ?').get(seeded[1]).t || 0

    const signedIn = await ev('window.kozo.api.drive.connect()')
    check('Google: sign-in finds the other PC', signedIn?.ok && signedIn.data?.offer?.anything === true && signedIn.data.offer.pcs?.[0]?.name === 'SMOKE-PC', JSON.stringify(signedIn?.data?.offer)?.slice(0, 200))
    check('Google: the first question is the Game List', (await waitStep('list')) === 'list', await offerStep())
    const q1 = await offerText()
    check('Google: it says where it is from', /Game List on SMOKE-PC/.test(q1) && /Question 1 of 3/.test(q1), q1.slice(0, 200))
    const listed = () => ev(`[...document.querySelectorAll('[data-offer-item]')].map(e => e.dataset.offerItem).sort().join('|')`)
    check('Google: it lists every new game by name, and only those', (await listed()) === 'Smoke Other PC Game|Smoke Wish' && /2 of 2 chosen/.test(q1), await listed())
    check('Google: nothing changed before an answer', count('games') === startCounts.games && count('game_list') === startCounts.list)

    await press('yes')
    check('Google: the Library comes second', (await waitStep('library')) === 'library', await offerStep())
    check('Google: Game List added what is new', count('game_list') === startCounts.list + 2, count('game_list') - startCounts.list)
    check('Google: no duplicates on the list', db.prepare("SELECT COUNT(*) c FROM game_list WHERE name = 'Smoke Wish'").get().c === 1 && db.prepare('SELECT COUNT(*) c FROM game_list WHERE lower(name) = lower(?)').get(hereSecond.name).c === 1)
    check('Google: a row already here keeps its status', db.prepare('SELECT status FROM game_list WHERE lower(name) = lower(?)').get(hereSecond.name).status !== 'dropped')
    check('Google: that question added no games', count('games') === startCounts.games)
    check('Google: the second question says what comes', /played on SMOKE-PC/.test(await offerText()) && (await listed()) === 'Smoke Other PC Game' && /Question 2 of 3/.test(await offerText()), (await offerText()).slice(0, 200))

    await press('yes')
    check('Google: game saves come third', (await waitStep('saves')) === 'saves', await offerStep())
    const added = db.prepare("SELECT * FROM games WHERE name = 'Smoke Other PC Game'").get()
    check('Google: a new game with this PC\'s own id', count('games') === startCounts.games + 1 && added && added.id !== seeded[0], JSON.stringify(added?.id))
    check('Google: the game that had that id is untouched', db.prepare('SELECT name FROM games WHERE id = ?').get(seeded[0]).name === hereFirst.name)
    check('Google: a game not on this PC shows as not installed', added?.is_installed === 0)
    check('Google: its session and achievement moved to it', db.prepare('SELECT COUNT(*) c FROM sessions WHERE game_id = ?').get(added?.id).c === 1 && db.prepare("SELECT au.session_id s FROM achievement_unlocks au JOIN achievements a ON a.id = au.achievement_id WHERE a.game_id = ?").get(added?.id)?.s != null)
    check('Google: the same game gets the other PC\'s playtime', (db.prepare('SELECT total_playtime_seconds t FROM games WHERE id = ?').get(seeded[1]).t || 0) === playedBefore + 1800)
    check('Google: a game already here keeps its exe', db.prepare('SELECT exe_name e FROM games WHERE id = ?').get(seeded[1]).e !== 'theirs.exe')
    check('Google: the list row from question 1 is linked, not doubled', db.prepare("SELECT game_id g FROM game_list WHERE name = 'Smoke Other PC Game'").all().map(r => r.g).join() === String(added?.id))
    check('Google: settings of the other PC stay out on a PC with a library', settings.getSetting('smoke_from_other_pc') == null)
    const xp = require(path.join(root, 'electron', 'services', 'xp.js')).computeXp()
    check('Google: no surprise XP after the next session', Number(settings.getSetting('xp_last_total')) === xp.totalXp, settings.getSetting('xp_last_total') + ' vs ' + xp.totalXp)

    check('Google: the saves question names the games', (await listed()) === folder && /1 backup/.test(await offerText()), await offerText())
    check('Google: the saves question says they stay backups', /Question 3 of 3/.test(await offerText()) && /current saves are not touched/.test(await offerText()), (await offerText()).slice(0, 200))
    await press('yes')
    check('Google: then it is done', (await waitStep('done')) === 'done', await offerStep())
    const lines = await offerText()
    check('Google: the end says what was added', /Game List: 2 games added/.test(lines) && /Library: 1 game added/.test(lines) && /Game saves: .+ downloading in the background/.test(lines), lines)
    // The saves come down in the background (the maker: 1.5 GB with no way to hide it): the
    // window is already done, a bar at the top says how far, and its X hides it.
    let restore = null
    for (let i = 0; i < 100; i++) { restore = (await ev('window.kozo.api.drive.restoreState()'))?.data; if (restore?.finished || restore?.error) break; await sleep(100) }
    check('Google: the saves download finishes in the background', restore?.finished && !restore?.error, JSON.stringify(restore))
    const restoreBar = await ev(`document.querySelector('[data-drive-restore]')?.getAttribute('data-drive-restore') || ''`)
    check('Google: a bar at the top says the saves are down', restoreBar === 'done', restoreBar)
    const snaps = saveVault.listSnapshots({ id: added?.id, name: added?.name })
    check('Google: the saves are on the right game', snaps.length === 1, snaps.length)
    check('Google: not on the game that has their old id', !saveVault.listSnapshots({ id: seeded[0], name: hereFirst.name }).some(x => x.id === snap.id))
    check('Google: a restore goes to this PC\'s home folder', snaps[0]?.sources?.[0] === path.join(require('os').homedir(), 'AppData', 'Roaming', 'SmokeOther'), snaps[0]?.sources?.[0])

    await press('done')
    await sleep(2500)
    const again = await ev('window.kozo.api.drive.offer()')
    check('Google: asked again, nothing is left to add', again?.ok && again.data.anything === false, JSON.stringify(again?.data)?.slice(0, 200))

    // This PC's own file goes up beside the other PC's, which stays as it was. The library
    // backup is turned on by the start's saveVaultStartup (45 s in), which a run of only a few
    // parts doesn't reach: then writeNow wrote nothing and this check failed.
    if (settings.getSetting('auto_backup_enabled') !== '1' || !settings.getSetting('auto_backup_dir')) {
      settings.setSetting('auto_backup_enabled', '1')
      if (!settings.getSetting('auto_backup_dir')) settings.setSetting('auto_backup_dir', path.join(app.getPath('userData'), 'smoke-library-backup'))
    }
    await autoBackup.writeNow({ force: true })
    const synced = await googleDrive.sync()
    const me = settings.getSetting('install_id')
    check('Google: this PC has its own library file', synced && !synced.error && drive.names().includes(`Data/kozo-library-${me}.json`), JSON.stringify(synced)?.slice(0, 160))
    check('Google: the other PC\'s file is untouched', otherFile.equals(drive.read('Data/kozo-library-other-pc.json')))
    check('Google: nothing of the other PC was deleted', drive.calls.remove.length === 0, drive.calls.remove.join())
    check('Google: the old shared file is not written', !drive.names().includes('Data/kozo-autobackup.json'))

    // A No leaves everything as it was, and closes when there's nothing else to ask.
    put('Data/kozo-library-third.json', JSON.stringify({ app: 'kozo', install: 'third', pc: 'THIRD', exported_at: at(1), games: [], game_list: [{ id: 1, name: 'Smoke Third Wish', status: 'want_to_play' }, { id: 2, name: 'Smoke Third Other', status: 'upcoming' }] }))
    let listBefore = count('game_list')
    await ev('window.kozo.api.drive.connect()')
    check('Google: only what has something new is asked', (await waitStep('list')) === 'list' && !/Question/.test(await offerText()), (await offerText()).slice(0, 120))
    await press('no')
    await sleep(300)
    check('Google: No adds nothing and closes', count('game_list') === listBefore && (await offerStep()) === '', await offerStep())
    const after = await ev('window.kozo.api.drive.offer()')
    check('Google: after a No, the same games are not offered again', after.data.anything === false, JSON.stringify(after.data.list))
    // Get everything back still has them, marked and unticked; ticking one adds only that one.
    const all = await ev('window.kozo.api.drive.offer({ all: true })')
    check('Google: asked for in Backups, they are there and marked', all.data.list.items.filter(i => i.removed).map(i => i.name).sort().join() === 'Smoke Third Other,Smoke Third Wish', JSON.stringify(all.data.list))
    BrowserWindow.getAllWindows().forEach(w => w.webContents.send('drive:offer', all.data))
    await waitStep('list')
    const ticks = () => ev(`[...document.querySelectorAll('[data-offer-item] input')].map(i => i.checked).join()`)
    check('Google: they start unticked, so nothing comes back by a quick Yes', (await ticks()) === 'false,false' && (await ev(`document.querySelector('[data-offer-yes]').disabled`)), await ticks())
    await ev(`document.querySelector('[data-offer-item="Smoke Third Other"] input').click(); true`); await sleep(100)
    await press('yes')
    check('Google: only the ticked game is added', (await waitStep('done')) === 'done' && count('game_list') === listBefore + 1 && db.prepare("SELECT COUNT(*) c FROM game_list WHERE name = 'Smoke Third Other'").get().c === 1, await offerText())
    await press('done'); await sleep(2500)
    db.prepare("DELETE FROM game_list WHERE name = 'Smoke Third Other'").run()
    listBefore = count('game_list')
    db.prepare("INSERT OR REPLACE INTO removed_here (kind, name, steam_app_id, at) VALUES ('list', 'Smoke Third Other', '', '')").run()

    // Later, the other PC has more: a bar at the top, once. Not a window.
    const bar = () => ev(`document.querySelector('[data-drive-news]')?.innerText || ''`)
    const news = async () => { await ev('window.kozo.api.drive.checkNews()'); await sleep(300) }
    const wishFrom = (pc, name) => JSON.stringify({ app: 'kozo', install: pc, pc: pc.toUpperCase(), exported_at: at(1), games: [], game_list: [{ id: 1, name, status: 'want_to_play' }] })
    await news()
    check('Google news: what was already asked is not news', (await bar()) === '', await bar())
    put('Data/kozo-library-fourth.json', wishFrom('fourth', 'Smoke Fourth Wish'))
    await news()
    check('Google news: something new shows the bar', /something new/.test(await bar()) && /1 game on the Game List/.test(await bar()) || /2 games on the Game List/.test(await bar()), await bar())
    check('Google news: no window, and nothing added', (await offerStep()) === '' && count('game_list') === listBefore)
    await ev(`document.querySelector('[data-drive-news-hide]').click(); true`); await sleep(200)
    check('Google news: the X hides it', (await bar()) === '')
    await news()
    check('Google news: the same thing is not said twice', (await bar()) === '', await bar())
    put('Data/kozo-library-fifth.json', wishFrom('fifth', 'Smoke Fifth Wish'))
    await news()
    check('Google news: the next new thing shows it again', /something new/.test(await bar()), await bar())
    await ev(`document.querySelector('[data-drive-news-open]').click(); true`)
    check('Google news: See what\'s new opens the questions', (await waitStep('list')) === 'list', await offerStep())
    check('Google news: the bar goes away', (await bar()) === '')
    for (let i = 0; i < 4 && (await offerStep()); i++) { await press('no'); await sleep(250) }
    await news()
    check('Google news: answering No is an answer', (await bar()) === '', await bar())
    // A game this PC and the other one both have, removed here: not offered again (the maker: "if I
    // remove some games from the game list, after I open KoZo another time it tells me to add them").
    const offered = () => ev(`window.kozo.api.drive.offer().then(r => r.data.list)`)
    db.prepare("DELETE FROM removed_here WHERE name = 'Smoke Fifth Wish'").run()   // the No above left it out
    const freshBefore = (await offered()).fresh
    const both = await ev(`window.kozo.api.gameList.add({ name: 'Smoke Fifth Wish', steam_app_id: null, status: 'want_to_play', rating: null, game_id: null }).then(r => r.data?.id ?? r.data)`)
    const freshWith = (await offered()).fresh
    await ev(`window.kozo.api.gameList.delete(${both}).then(() => true)`)
    await news()
    const freshAfter = (await offered()).fresh
    check('Google news: a game removed from the Game List is not offered again', (await bar()) === '' && freshWith === freshBefore - 1 && freshAfter === freshWith, `${freshBefore} ${freshWith} ${freshAfter} ${await bar()}`)
    // Even with nothing remembered as removed (before 2.0.1), the same file is no news at a new start.
    db.prepare('DELETE FROM removed_here').run()
    settings.setSetting('drive_news_seen', JSON.stringify({ ...JSON.parse(settings.getSetting('drive_news_seen')), list: 0 }))
    await news()
    check("Google news: another PC's unchanged file is never news again", (await bar()) === '', await bar())

    googleDrive.connect = realConnect
    await googleDrive.disconnect()
    undo()
    for (const k of ['gdrive_client_id', 'gdrive_client_secret']) settings.setSetting(k, (k.endsWith('id') ? was.id : was.secret) || '')
    db.prepare("DELETE FROM game_list WHERE name IN ('Smoke Other PC Game', 'Smoke Wish')").run()
    db.prepare('DELETE FROM games WHERE id = ?').run(added?.id)
    db.prepare('UPDATE games SET total_playtime_seconds = ? WHERE id = ?').run(playedBefore, seeded[1])
    db.prepare('DELETE FROM sessions WHERE game_id = ? AND duration_seconds = 1800').run(seeded[1])
    try { fs.rmSync(path.join(saveBackup.rootPath(), folder), { recursive: true, force: true }) } catch {}
    await go('#/', 600)
    check('Google: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('privacy')) {
  // Keys to other accounts are encrypted by Windows in the database (queries/settings.js).
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const q = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const saved = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value
    const was = q.getSetting('itad_key') || ''
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('itad_key', 'SMOKE-PLAIN-KEY')").run()
    check('keys: one saved as plain text still reads', q.getSetting('itad_key') === 'SMOKE-PLAIN-KEY')
    const n = q.protectSecrets()
    check('keys: it is encrypted at the start, and reads the same', n === 1 && /^enc:/.test(saved('itad_key')) && q.getSetting('itad_key') === 'SMOKE-PLAIN-KEY' && q.getAllSettings().itad_key === 'SMOKE-PLAIN-KEY', `${n} ${String(saved('itad_key')).slice(0, 6)}`)
    const left = ['kozo.db', 'kozo.db-wal'].filter(f => { try { return fs.readFileSync(path.join(tmp, f)).includes('SMOKE-PLAIN-KEY') } catch { return false } })
    check('keys: no trace of the plain text in the database files', !left.length, left.join())
    q.setSetting('itad_key', 'SMOKE-SECOND')
    check('keys: a new one is encrypted as it is saved', /^enc:/.test(saved('itad_key')) && q.getSetting('itad_key') === 'SMOKE-SECOND')
    db.prepare("UPDATE settings SET value = 'enc:bm90IG1pbmU=' WHERE key = 'itad_key'").run()
    check('keys: one from another PC reads as no key', q.getSetting('itad_key') === '')
    q.setSetting('itad_key', was)
    check('keys: an empty one stays empty', was !== '' || saved('itad_key') === '')
  }
  // A game that isn't on the Steam account answers "Profile is not public". That must
  // never raise the account-wide warning. Steam is stubbed, so this works offline.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const steam = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const real = { accountPrivacy: steam.accountPrivacy, getPlayerAchievements: steam.getPlayerAchievements, getPlayerAchievementsXml: steam.getPlayerAchievementsXml }
    const was = { id: settings.getSetting('steam_user_id'), flag: settings.getSetting('steam_profile_private') }
    settings.setSetting('steam_user_id', '76561190000000000')
    const notOwned = db.prepare("INSERT INTO games (name, exe_name, steam_app_id, source) VALUES ('Smoke Not Owned', 'smokenotowned.exe', '999001', 'steam')").run().lastInsertRowid
    const flag = () => settings.getSetting('steam_profile_private') || ''
    const recheck = () => ev('window.kozo.api.steam.recheckPrivacy()')
    steam.getPlayerAchievements = steam.getPlayerAchievementsXml = async () => ({ unlocks: [], error: 'private' })

    settings.setSetting('steam_profile_private', '')
    steam.accountPrivacy = async () => null
    let r = await recheck()
    check('Steam privacy: a game not on the account raises no warning', flag() === '' && r?.data?.checked === false, JSON.stringify(r?.data))
    settings.setSetting('steam_profile_private', 'private')
    steam.accountPrivacy = async () => 'public'
    r = await recheck()
    check('Steam privacy: a public account clears an old warning', flag() === '' && r?.data?.private === false && r.data.changed === true, JSON.stringify(r?.data))
    steam.accountPrivacy = async () => 'private'
    r = await recheck()
    check('Steam privacy: a really private account still warns', flag() === 'private' && r?.data?.private === true, JSON.stringify(r?.data))

    // No answer about the account: a game Steam served before can still tell.
    steam.accountPrivacy = async () => null
    const ach = db.prepare("INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, 'smoke_served', 'Smoke Served')").run(notOwned).lastInsertRowid
    db.prepare("INSERT INTO achievement_unlocks (achievement_id, unlocked_at, source) VALUES (?, ?, 'steam_api')").run(ach, new Date().toISOString())
    settings.setSetting('steam_profile_private', '')
    r = await recheck()
    check('Steam privacy: a game Steam served before, now refused, warns', flag() === 'private' && r?.data?.private === true, JSON.stringify(r?.data))

    Object.assign(steam, real)
    db.prepare('DELETE FROM games WHERE id = ?').run(notOwned)
    settings.setSetting('steam_user_id', was.id || '')
    settings.setSetting('steam_profile_private', was.flag || '')
    check('Steam privacy: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('steamaccounts')) {
  // Two Steam accounts on the PC: one the user's own, one shared with other people. Unlocks are
  // read from Steam's own files for both; on the shared one only what was unlocked during a
  // session of the game counts. The Steam folder is a pretend one, the app id is made up.
  {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const steam = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const sa = require(path.join(root, 'electron', 'services', 'steamAccounts.js'))
    const kv = require(path.join(root, 'electron', 'services', 'binaryKV.js'))
    const sync = require(path.join(root, 'electron', 'services', 'achievementSync.js'))
    const real = { accountPrivacy: steam.accountPrivacy, getPlayerAchievements: steam.getPlayerAchievements, getPlayerAchievementsXml: steam.getPlayerAchievementsXml, refreshGameData: steam.refreshGameData }
    const was = Object.fromEntries(['steam_user_id', 'steam_persona', 'steam_user_confirmed', 'steam_accounts', 'steam_profile_private'].map(k => [k, settings.getSetting(k)]))
    const OWN = '76561198000000011', SHARED = '76561198000000022', APP = 9200001
    const acct = (id) => sa.accountIdOf(id)
    fs.mkdirSync(path.join(fakeSteam, 'config'), { recursive: true })
    fs.mkdirSync(path.join(fakeSteam, 'appcache', 'stats'), { recursive: true })
    fs.writeFileSync(path.join(fakeSteam, 'config', 'loginusers.vdf'),
      `"users"\n{\n\t"${SHARED}"\n\t{\n\t\t"AccountName"\t\t"smoke_shop"\n\t\t"PersonaName"\t\t"Smoke Shop"\n\t\t"timestamp"\t\t"1794405977"\n\t}\n` +
      `\t"${OWN}"\n\t{\n\t\t"AccountName"\t\t"smoke_me"\n\t\t"PersonaName"\t\t"Smoke Me"\n\t\t"timestamp"\t\t"1793592873"\n\t}\n}\n`)
    const gameId = db.prepare("INSERT INTO games (name, exe_name, steam_app_id, source) VALUES ('Smoke Shared Play', 'smokeshared.exe', ?, 'steam')").run(String(APP)).lastInsertRowid
    const names = ['OWN_OLD_1', 'OWN_OLD_2', 'SHOP_MINE', 'SHOP_OTHER_1', 'SHOP_OTHER_2']
    for (const n of names) db.prepare('INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, ?, ?)').run(gameId, n.toLowerCase(), 'Smoke ' + n)
    const t0 = Date.now() - 5 * 86400000
    const iso = (ms) => new Date(ms).toISOString()
    const s1 = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 3600)').run(gameId, iso(t0), iso(t0 + 3600000)).lastInsertRowid
    const s2 = db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 3600)').run(gameId, iso(t0 + 2 * 86400000), iso(t0 + 2 * 86400000 + 3600000)).lastInsertRowid
    const sec = (ms) => Math.round(ms / 1000)
    const bits = Object.fromEntries(names.map((n, i) => [i, { name: n, bit: i }]))
    const stats = path.join(fakeSteam, 'appcache', 'stats')
    fs.writeFileSync(path.join(stats, `UserGameStatsSchema_${APP}.bin`), kv.encodeBinaryKV({ [APP]: { stats: { 1: { type: 'ACHIEVEMENTS', bits } } } }))
    // Own account: two unlocks from long before any session. Shared: one during the first
    // session, two by someone else outside every session.
    fs.writeFileSync(path.join(stats, `UserGameStats_${acct(OWN)}_${APP}.bin`),
      kv.encodeBinaryKV({ cache: { 1: { data: 0b00011, AchievementTimes: { 0: sec(t0 - 90 * 86400000), 1: sec(t0 - 80 * 86400000) } } } }))
    fs.writeFileSync(path.join(stats, `UserGameStats_${acct(SHARED)}_${APP}.bin`),
      kv.encodeBinaryKV({ cache: { 1: { data: 0b11100, AchievementTimes: { 2: sec(t0 + 1200000), 3: sec(t0 + 86400000), 4: sec(t0 + 86400000) + 60 } } } }))
    sa.forget()
    steam.refreshGameData = async () => ({ achievementCount: names.length })
    steam.getPlayerAchievements = steam.getPlayerAchievementsXml = async () => ({ unlocks: [], error: 'private' })
    steam.accountPrivacy = async () => 'public'
    const stored = () => db.prepare(`SELECT a.steam_api_name AS name, au.session_id FROM achievement_unlocks au JOIN achievements a ON a.id = au.achievement_id WHERE a.game_id = ? ORDER BY a.id`).all(gameId)
    const wipe = () => db.prepare('DELETE FROM achievement_unlocks WHERE achievement_id IN (SELECT id FROM achievements WHERE game_id = ?)').run(gameId)

    // Nobody said which account is whose: neither is trusted, only the in-session unlock counts.
    settings.setSetting('steam_user_id', SHARED); settings.setSetting('steam_persona', 'Smoke Shop')
    settings.setSetting('steam_user_confirmed', ''); settings.setSetting('steam_accounts', '')
    sync.resetAccountState()
    let r = await ev(`window.kozo.api.steam.refresh(${gameId})`)
    let rows = stored()
    check('Steam accounts: with no account picked, only what was unlocked while playing counts',
      rows.length === 1 && rows[0].name === 'shop_mine' && rows[0].session_id === s1, JSON.stringify(rows))
    check('Steam accounts: the unlock is filed under the session it happened in, not the latest', rows[0]?.session_id === s1 && s2 !== s1)

    // Settings asks which one is yours, and the window lists both.
    await go('#/settings?tab=accounts', 1500)
    const row = await ev(`(() => { const b = document.querySelector('[data-steam-accounts-btn]'); return { btn: !!b, text: document.querySelector('.app-main').innerText } })()`)
    check('Steam accounts: Settings asks which account is yours', row.btn && /2 Steam accounts on this PC/.test(row.text), row.text.slice(0, 200))
    const builtIn = await ev(`window.kozo.api.dialog.builtInKeys()`)
    check('Connections: Settings knows what KoZo brings itself', builtIn?.ok && builtIn.data.discord === true && builtIn.data.dev === false, JSON.stringify(builtIn))
    check('Connections: a player sees no keys section', await ev(`!document.querySelector('[data-own-keys]') && !/your own keys|API key|development copy/i.test(document.querySelector('.app-main').textContent)`))
    {
      // A saved key Steam refuses is said where it can be changed; it was only lines in the log.
      const realSummary = steam.getPlayerSummary
      steam.getPlayerSummary = async () => null
      settings.setSetting('steam_api_key', 'SMOKEKEY')
      steam.noteKey('ANOTHERKEY', true)
      check('Steam key: a key only being tried says nothing about the saved one', settings.getSetting('steam_key_refused') !== '1')
      steam.noteKey('SMOKEKEY', true)
      await go('#/', 600); await go('#/settings?tab=accounts', 1500)
      const said = () => ev(`(() => { const e = document.querySelector('[data-key-refused]'); return !!e && e.getBoundingClientRect().height > 0 && /refused/.test(e.innerText) })()`)
      check('Steam key: a refused key is said in Connections, unfolded', await said())
      steam.noteKey('SMOKEKEY', false)
      await go('#/', 600); await go('#/settings?tab=accounts', 1500)
      check('Steam key: gone once Steam takes it', !(await said()))
      steam.noteKey('SMOKEKEY', true)
      await ev("window.kozo.api.settings.set('steam_api_key', '')")
      check('Steam key: a changed key starts clean', !settings.getSetting('steam_key_refused'))
      steam.getPlayerSummary = realSummary
    }
    await ev(`document.querySelector('[data-steam-accounts-btn]').click(); true`); await sleep(900)
    const win = await ev(`document.querySelector('[data-steam-accounts]')?.innerText || ''`)
    check('Steam accounts: the window lists every account on the PC', /Smoke Shop/.test(win) && /Smoke Me/.test(win) && /Which account is yours/.test(win), win.slice(0, 300))

    // "This is mine" on the own account: its old unlocks count now, quietly; the shared one's don't.
    await ev(`(() => { const row = document.querySelector('[data-steam-account="${OWN}"]'); [...row.querySelectorAll('button')].find(b => /This is mine/.test(b.textContent))?.click(); return true })()`)
    await sleep(2500)
    rows = stored()
    check('Steam accounts: your own account counts in full',
      settings.getSetting('steam_user_id') === OWN && rows.map(x => x.name).join() === 'own_old_1,own_old_2,shop_mine', JSON.stringify(rows))
    const win2 = await ev(`document.querySelector('[data-steam-accounts]')?.innerText || ''`)
    check('Steam accounts: the window shows which one is yours', /Your account/.test(win2) && !/Which account is yours/.test(win2), win2.slice(0, 300))

    // Unlocks other people earned that are already stored are offered for removal, with Undo.
    const achId = (n) => db.prepare('SELECT id FROM achievements WHERE game_id = ? AND steam_api_name = ?').get(gameId, n).id
    for (const [n, t] of [['shop_other_1', sec(t0 + 86400000) * 1000], ['shop_other_2', (sec(t0 + 86400000) + 60) * 1000]]) {
      db.prepare("INSERT INTO achievement_unlocks (achievement_id, session_id, unlocked_at, source) VALUES (?, ?, ?, 'steam_stats')").run(achId(n), s2, iso(t))
    }
    sa.findForeign()
    await ev(`window.kozo.api.steam.accounts(); true`); await sleep(200)
    await escape(); await sleep(300)
    await ev(`document.querySelector('[data-steam-accounts-btn]').click(); true`); await sleep(900)
    const offer = await ev(`document.querySelector('[data-steam-foreign]')?.innerText || ''`)
    check('Steam accounts: other people\'s unlocks are offered for removal, not removed', /2 achievements/.test(offer) && /Smoke Shared Play 2/.test(offer) && stored().length === 5, offer)
    await ev(`[...document.querySelectorAll('[data-steam-foreign] button')].find(b => /Remove them/.test(b.textContent))?.click(); true`); await sleep(1200)
    check('Steam accounts: Remove takes only theirs', stored().map(x => x.name).join() === 'own_old_1,own_old_2,shop_mine', JSON.stringify(stored()))
    await ev(`[...document.querySelectorAll('[data-undo-bar] button')].find(b => /Undo/.test(b.textContent))?.click(); true`); await sleep(1200)
    check('Steam accounts: Undo brings them back', stored().length === 5, JSON.stringify(stored()))
    await ev(`window.kozo.api.steam.removeForeign()`)
    await escape(); await sleep(300)

    // The game page: Steam's website refuses the game, and nobody is told to change privacy.
    await go(`#/game/${gameId}`, 1500)
    r = await ev(`window.kozo.api.steam.refresh(${gameId})`)
    check('Steam accounts: the check reports what each account holds',
      r?.ok && r.data.playerSyncReason === 'private' && r.data.account?.mode === 'mine' && (r.data.local?.accounts || []).length === 2, JSON.stringify(r?.data)?.slice(0, 300))
    const lastErr = await ev(`window.kozo.api.steam.lastSyncError(${gameId})`)
    check('Steam accounts: no privacy warning when this PC has the unlocks', lastErr?.ok && !lastErr.data, JSON.stringify(lastErr))

    // Steam's Library cache is read too: on a rented account in Offline Mode it was written when
    // the stats file wasn't. An unlock only it holds, during the second session, is yours.
    db.prepare('INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, ?, ?)').run(gameId, 'shop_cache', 'Smoke SHOP_CACHE')
    const libDir = path.join(fakeSteam, 'userdata', acct(SHARED), 'config', 'librarycache')
    fs.mkdirSync(libDir, { recursive: true })
    fs.writeFileSync(path.join(libDir, `${APP}.json`), JSON.stringify([['achievements', { version: 2, data: {
      vecHighlight: [{ strID: 'SHOP_CACHE', bAchieved: true, rtUnlocked: sec(t0 + 2 * 86400000 + 600000) }], vecUnachieved: [], vecAchievedHidden: [], nTotal: 6, nAchieved: 4 } }]]))
    sa.forget()
    await ev(`window.kozo.api.steam.refresh(${gameId})`)
    const cached = stored().find(x => x.name === 'shop_cache')
    check('Steam accounts: an unlock only Steam\'s Library cache holds is read, in its session', cached?.session_id === s2, JSON.stringify(stored()))

    // What someone else unlocked on the shared account: listed on the game page, claim what you did.
    await go('#/', 400); await go(`#/game/${gameId}`, 1500)
    await ev(`[...document.querySelectorAll('[role=tab], button')].find(b => /^Achievements/.test(b.innerText.trim()))?.click(); true`); await sleep(700)
    // textContent: the cards draw lazily (content-visibility), and innerText skips what isn't drawn.
    const others = await ev(`(() => { const s = document.querySelector('[data-ach-others]'); return s ? s.textContent : '' })()`)
    check('Achievements: unlocked by someone else on the shared account are listed apart, with why',
      /Unlocked by someone else on Smoke Shop/i.test(others) && /SHOP_OTHER_1/.test(others) && /SHOP_OTHER_2/.test(others) && /one unlock per account/.test(others) && !/SHOP_MINE/.test(others), others.slice(0, 400))
    check('Achievements: no long dashes there', !/[–—]/.test(others))
    await ev(`document.querySelector('[data-claim-start]')?.click(); true`); await sleep(300)
    await ev(`document.querySelector('[data-claim-pick="${achId('shop_other_1')}"]')?.click(); true`); await sleep(200)
    await ev(`document.querySelector('[data-claim]')?.click(); true`); await sleep(1500)
    const claimed = db.prepare(`SELECT au.source FROM achievement_unlocks au WHERE au.achievement_id = ?`).get(achId('shop_other_1'))
    check('Achievements: "I did these too" makes the ticked one yours', claimed?.source === 'manual' && !db.prepare('SELECT 1 FROM achievement_unlocks WHERE achievement_id = ?').get(achId('shop_other_2')), JSON.stringify(claimed))
    const left = await ev(`document.querySelector('[data-ach-others]')?.textContent || ''`)
    check('Achievements: the claimed one leaves the list', /SHOP_OTHER_2/.test(left) && !/SHOP_OTHER_1/.test(left), left.slice(0, 300))
    sa.findForeign()
    check('Achievements: a claim is never taken for someone else\'s unlock', !(sa.readForeign()?.games || []).some(g => g.id === gameId), JSON.stringify(sa.readForeign()))

    // Steam writes an unlock while no game is running (an EA game's reach Steam late, Offline
    // Mode's once online): it counts when the file changes, not at the next start or session.
    const ssw = require(path.join(root, 'electron', 'services', 'steamStatsWatcher.js'))
    db.prepare('INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, ?, ?)').run(gameId, 'own_late', 'Smoke OWN_LATE')
    bits[5] = { name: 'OWN_LATE', bit: 5 }
    fs.writeFileSync(path.join(stats, `UserGameStatsSchema_${APP}.bin`), kv.encodeBinaryKV({ [APP]: { stats: { 1: { type: 'ACHIEVEMENTS', bits } } } }))
    ssw.startBackground()
    await sleep(400)
    fs.writeFileSync(path.join(stats, `UserGameStats_${acct(OWN)}_${APP}.bin`),
      kv.encodeBinaryKV({ cache: { 1: { data: 0b100011, AchievementTimes: { 0: sec(t0 - 90 * 86400000), 1: sec(t0 - 80 * 86400000), 5: sec(Date.now()) } } } }))
    let late = null
    const lateFile = path.join(stats, `UserGameStats_${acct(OWN)}_${APP}.bin`)
    const wrote = Date.now()
    const findLate = () => db.prepare(`SELECT au.source FROM achievement_unlocks au JOIN achievements a ON a.id = au.achievement_id WHERE a.game_id = ? AND a.steam_api_name = 'own_late'`).get(gameId)
    for (let i = 0; i < 20 && !late; i++) { await sleep(300); late = findLate() }
    // The release build of 1.17.3 failed here once (2026-12-15) where every run before took 2.5 s:
    // when it fails, say what the watch held and whether the read came late or never.
    let why = ''
    if (!late) {
      const pw = require(path.join(root, 'electron', 'services', 'processWatcher.js'))
      const state = { ...ssw.backgroundState(lateFile), session: pw.isSessionActive(), detecting: [...pw.getDetectingGames().keys()], deferred: pw.deferredKeys(), watched: ssw.isWatching?.(gameId) }
      for (let i = 0; i < 50 && !late; i++) { await sleep(300); late = findLate() }
      why = ` | ${JSON.stringify(state)} | ${late ? `came after ${Date.now() - wrote} ms` : 'never came in 21 s'}`
      late = null
    }
    check('Steam: an unlock Steam writes while no game is running counts within seconds', late?.source === 'steam_stats', JSON.stringify(stored()) + why)
    ssw.stopBackground()

    // A game with no launcher, played a while, and nothing from its emulator (Dead Space's saves
    // no achievements anywhere): the tab says so and the ones earned can be ticked.
    const quietId = db.prepare("INSERT INTO games (name, exe_name, source, is_cracked, total_playtime_seconds) VALUES ('Smoke Quiet Emu', 'smokequiet.exe', 'cracked', 1, 1500)").run().lastInsertRowid
    for (const n of ['QUIET_A', 'QUIET_B']) db.prepare('INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, ?, ?)').run(quietId, n.toLowerCase(), 'Smoke ' + n)
    await go('#/', 400); await go(`#/game/${quietId}`, 1500)
    await ev(`[...document.querySelectorAll('[role=tab], button')].find(b => /^Achievements/.test(b.innerText.trim()))?.click(); true`); await sleep(700)
    const quiet = await ev(`document.querySelector('[data-ach-silent]')?.textContent || ''`)
    check('Achievements: a no-launcher game whose emulator saved nothing says so', /hasn't saved a single achievement/.test(quiet) && /Mark the ones I got/.test(quiet) && !/[–—]/.test(quiet) && !/crack/i.test(quiet), quiet.slice(0, 300))
    // Check achievements, with the emulator set up right and two hours played since: a straight
    // answer, not "unlock something, then check again" (the maker's Khazan).
    const quietDir = fs.mkdtempSync(path.join(path.dirname(stats), 'quiet-'))
    fs.mkdirSync(path.join(quietDir, 'steam_settings'))
    const quietList = path.join(quietDir, 'steam_settings', 'achievements.json')
    fs.writeFileSync(quietList, JSON.stringify([{ name: 'quiet_a' }, { name: 'quiet_b' }]))
    fs.utimesSync(quietList, new Date(Date.now() - 86400000), new Date(Date.now() - 86400000))
    db.prepare('UPDATE games SET install_path = ? WHERE id = ?').run(quietDir, quietId)
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 7200)').run(quietId, new Date(Date.now() - 7300000).toISOString(), new Date(Date.now() - 100000).toISOString())
    await ev(`[...document.querySelectorAll('[data-ach-silent] button')].find(b => /Check achievements/.test(b.innerText))?.click(); true`)
    let answer = ''
    for (let i = 0; i < 40 && !answer; i++) { await sleep(300); answer = await ev(`document.querySelector('[role=dialog]')?.innerText || ''`) }
    check("Achievements: a copy that never saves them is said plainly, with the hours", /doesn't save its achievements/.test(answer) && /2h/.test(answer) && /Mark the ones I got/.test(answer) && !/[–—]/.test(answer), answer.slice(0, 500))
    await ev(`[...document.querySelectorAll('[role=dialog] button')].find(b => /^Close$/.test(b.innerText.trim()))?.click(); true`); await sleep(400)
    db.prepare('DELETE FROM sessions WHERE game_id = ?').run(quietId)
    const quietAch = db.prepare("SELECT id FROM achievements WHERE game_id = ? AND steam_api_name = 'quiet_a'").get(quietId).id
    await ev(`document.querySelector('[data-ach-silent] [data-claim-start]')?.click(); true`); await sleep(300)
    await ev(`document.querySelector('[data-claim-pick="${quietAch}"]')?.click(); true`); await sleep(200)
    await ev(`document.querySelector('[data-ach-silent] [data-claim]')?.click(); true`); await sleep(1500)
    const marked = db.prepare('SELECT source FROM achievement_unlocks WHERE achievement_id = ?').get(quietAch)
    check('Achievements: "Mark the ones I got" adds the ticked one', marked?.source === 'manual', JSON.stringify(marked))
    const after = await ev(`document.querySelector('[data-ach-silent]') ? 'shown' : 'gone'`)
    check('Achievements: once one is in, the note goes', after === 'gone', after)
    db.prepare('DELETE FROM achievement_unlocks WHERE achievement_id IN (SELECT id FROM achievements WHERE game_id = ?)').run(quietId)
    db.prepare('DELETE FROM achievements WHERE game_id = ?').run(quietId)
    db.prepare('DELETE FROM games WHERE id = ?').run(quietId)

    // Hours Steam counted: yours beside KoZo's, never the shared account's bigger number.
    for (const [who, min] of [[OWN, 600], [SHARED, 28068]]) {
      const dir = path.join(fakeSteam, 'userdata', acct(who), 'config')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'localconfig.vdf'), `"UserLocalConfigStore"\n{\n"Software" { "Valve" { "Steam" { "apps" { "${APP}" { "LastPlayed" "1795000000" "Playtime" "${min}" } } } } }\n}\n`)
    }
    sa.forget()
    await go('#/', 400); await go(`#/game/${gameId}`, 1500)
    const hoursRow = () => ev(`document.querySelector('[data-steam-hours]')?.innerText || ''`)
    check('Steam hours: your account\'s hours show beside KoZo\'s', /10h/.test(await hoursRow()) && !/46[78]/.test(await hoursRow()), await hoursRow())
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'steam-hours.png'), (await wc.capturePage()).toPNG())
    const layoutTo = (name) => ev(`[...document.querySelectorAll('.app-main button')].find(b => b.innerText.trim() === '${name}')?.click(); true`)
    await layoutTo('Cinematic'); await sleep(900)
    check('Steam hours: in the cinematic layout too', /10h/.test(await hoursRow()) && /on Steam/.test(await hoursRow()), await hoursRow())
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'steam-hours-cinematic.png'), (await wc.capturePage()).toPNG())
    await layoutTo('Store'); await sleep(500)
    settings.setSetting('steam_accounts', JSON.stringify({ [OWN]: 'shared', [SHARED]: 'shared' }))
    await go('#/', 400); await go(`#/game/${gameId}`, 1500)
    check('Steam hours: nothing from accounts marked Shared', (await hoursRow()) === '', await hoursRow())

    Object.assign(steam, real)
    db.prepare('DELETE FROM games WHERE id = ?').run(gameId)
    for (const [k, v] of Object.entries(was)) settings.setSetting(k, v || '')
    for (const f of fs.readdirSync(stats)) fs.rmSync(path.join(stats, f), { force: true })
    fs.rmSync(path.join(fakeSteam, 'config', 'loginusers.vdf'), { force: true })
    fs.rmSync(path.join(fakeSteam, 'userdata'), { recursive: true, force: true })
    sa.forget(); sync.resetAccountState()
    settings.setSetting('steam_foreign_found', '')
    await go('#/', 600)
    check('Steam accounts: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('version')) {
  // The version tag, from files in a throwaway folder. No Steam id, so nothing goes online.
  {
    const before = errors.length
    const fs = require('fs')
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const was = db.prepare('SELECT install_path, exe_name, steam_app_id FROM games WHERE id = ?').get(seeded[1])
    const dir = path.join(app.getPath('userData'), 'version-test', 'Game.Name.v3.4.5-TEST')
    fs.mkdirSync(path.join(dir, 'steam_settings'), { recursive: true })
    const exe = path.join(dir, 'kozo-version-test.exe')
    fs.writeFileSync(exe, 'not a real exe')
    db.prepare('UPDATE games SET install_path = ?, exe_name = ?, steam_app_id = NULL WHERE id = ?').run(dir, 'kozo-version-test.exe', seeded[1])
    const tag = () => ev(`document.querySelector('[data-game-version]')?.innerText?.trim() || ''`)
    check('Version: from the folder name', (await ev(`window.kozo.api.games.version(${seeded[1]})`))?.data?.text === 'v3.4.5')
    fs.writeFileSync(path.join(dir, 'steam_settings', 'branches.json'), JSON.stringify([{ name: 'public', build_id: 4242, time_updated: 1764856145 }]))
    const built = (await ev(`window.kozo.api.games.version(${seeded[1]})`))?.data
    check('Version: the folder still names it, with the build in the hint', built?.text === 'v3.4.5' && /2025/.test(built.hint), JSON.stringify(built))
    await go(`#/game/${seeded[1]}`, 2000)
    check('Version: the tag is on the game page', /^v3\.4\.5/.test(await tag()), await tag())
    check('Version: nothing to compare with, so no claim about updates', !/Update out|Up to date|outdated/i.test(await tag()), await tag())
    fs.rmSync(path.join(app.getPath('userData'), 'version-test'), { recursive: true, force: true })
    check('Version: a folder that is gone gives no tag', (await ev(`window.kozo.api.games.version(${seeded[1]})`))?.data === null)
    db.prepare('UPDATE games SET install_path = ?, exe_name = ?, steam_app_id = ? WHERE id = ?').run(was.install_path, was.exe_name, was.steam_app_id, seeded[1])
    await ev(`location.hash = '#/'; true`); await sleep(600)
    check('Version: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('wishlist')) {
  // Steam wishlist, price alerts and news. These work with Steam unreachable too,
  // so the checks that need its answer only run when there is one.
  {
    const before = errors.length
    const steamId = (await ev(`window.kozo.api.settings.get('steam_user_id')`))?.data || ''
    await ev(`window.kozo.api.settings.set('steam_user_id', '')`)
    await go('#/game-list?wishlist=1', 1500)
    const wishState = await ev(`document.querySelector('[data-wishlist-state]')?.getAttribute('data-wishlist-state') || 'none'`)
    check('Wishlist: not connected says so', wishState === 'not_connected', wishState)
    await ev(`window.kozo.api.settings.set('steam_user_id', ${JSON.stringify(steamId)})`)
    check('Wishlist: the address is clean afterwards', await ev(`!location.hash.includes('wishlist')`))
    await escape(); await sleep(300)
    check('Wishlist: toolbar button', await ev(`[...document.querySelectorAll('.app-main button')].some(b => b.getAttribute('aria-label') === 'Steam wishlist')`))
    const imported = await ev(`window.kozo.api.gameList.wishlistImport([])`)
    check('Wishlist: importing nothing adds nothing', imported?.ok && imported.data.added === 0, JSON.stringify(imported))

    const deals = require(path.join(root, 'electron', 'services', 'deals.js'))
    const ow2 = require(path.join(root, 'electron', 'overlayWindow.js'))
    const APP = 814380
    const set = await ev(`window.kozo.api.deals.setTarget(${APP}, 500, { name: 'Smoke Alert' })`)
    check('Price alert: saves', set?.ok && set.data.target === 500, JSON.stringify(set)?.slice(0, 200))
    const rowOf = () => ev(`(async () => ((await window.kozo.api.gameList.list({ limit: 50 })).data?.items || []).find(r => r.steam_app_id == ${APP}))()`)
    const row = await rowOf()
    check('Price alert: a game not on the list joins it', row?.status === 'want_to_play' && row.price_target_cents === 500, JSON.stringify(row)?.slice(0, 200))
    if (row) {
      const { buildPayload } = require(path.join(root, 'electron', 'services', 'autoBackup.js'))
      const saved = buildPayload().game_list.find(r => r.id === row.id)
      check('Price alert: part of the backup', saved?.price_target_cents === 500 && !!saved.price_target_cc, JSON.stringify(saved)?.slice(0, 160))
    }
    // A price Steam really gave: the toast speaks once, and not again.
    if (set?.data?.price) {
      const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
      db.prepare('UPDATE game_list SET price_target_cents = ?, price_target_hit = 0 WHERE steam_app_id = ?').run(99999900, APP)
      const real = ow2.sendPriceFlash
      let flashes = 0
      ow2.sendPriceFlash = (data) => { flashes++; real(data) }
      // Outside a game KoZo's message waits until someone is at the PC (notifications.whenPresent:
      // system idle under 60 s). Nobody touches GitHub's runner, so it waited there and the check
      // counted 0. Someone is at the PC here.
      const pm = require('electron').powerMonitor
      const idle = pm.getSystemIdleTime
      pm.getSystemIdleTime = () => 0
      await deals.refreshAlerts(); await deals.refreshAlerts()
      pm.getSystemIdleTime = idle
      ow2.sendPriceFlash = real
      check('Price alert: speaks once when reached', flashes === 1, String(flashes))
    }
    // The Prices tab, whatever Steam answers.
    await ev(`location.hash = '#/plan'; true`); await sleep(300)
    await ev(`location.hash = '#/game-list'; true`); await sleep(1200)
    const tab = await ev(`(async () => {
      const wrap = [...document.querySelectorAll('.app-main [data-gpnav]')].find(c => c.innerText.includes('Sekiro') || c.innerText.includes('Smoke Alert') || c.innerText.includes('SEKIRO'))
      wrap?.firstElementChild?.click()
      let t = null
      for (let i = 0; i < 60 && !t; i++) { await new Promise(r => setTimeout(r, 50)); t = [...document.querySelectorAll('[role=dialog] [role=tab]')].find(x => x.innerText.trim() === 'Prices') }
      t?.click()
      let text = ''
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 100))
        text = document.querySelector('[role=dialog]')?.innerText || ''
        if (/where to buy|could not get the prices/i.test(text)) break
      }
      document.querySelector('[role=dialog] button[aria-label="Close dialog"]')?.click()
      return text.slice(0, 400)
    })()`)
    check('Prices tab: shows', /where to buy|could not get the prices/i.test(tab), tab.slice(0, 160).replace(/\s+/g, ' '))
    await sleep(300)
    const off = await ev(`window.kozo.api.deals.setTarget(${APP}, null)`)
    check('Price alert: removes', off?.ok && off.data.target === null, JSON.stringify(off)?.slice(0, 160))
    const again = await rowOf()
    if (again) await ev(`window.kozo.api.gameList.delete(${again.id})`)

    const news = await ev(`window.kozo.api.steam.news(${APP})`)
    check('News: answers, or nothing, never an error', news?.ok && Array.isArray(news.data), JSON.stringify(news)?.slice(0, 160))
    check('News: no Steam game, no news', (await ev(`window.kozo.api.steam.news(0)`))?.data?.length === 0)
    await ev(`window.kozo.api.games.update(${seeded[0]}, { steam_app_id: '${APP}' })`)
    await go(`#/game/${seeded[0]}`, 2500)
    const newsTab = await ev(`(async () => {
      const t = [...document.querySelectorAll('.app-main button')].find(b => /^News/.test(b.innerText.trim()))
      if (!t) return 'none'
      t.click()
      for (let i = 0; i < 30; i++) {
        await new Promise(r => setTimeout(r, 100))
        if (document.querySelector('.app-main article')) break
      }
      const head = document.querySelector('.app-main article button')
      if (!head) return 'no items'
      head.click()
      await new Promise(r => setTimeout(r, 200))
      return document.querySelector('.app-main article').innerText.length > 40 ? 'opened' : 'short'
    })()`)
    check('News tab: opens an item when there is news', news?.data?.length ? newsTab === 'opened' : true, newsTab)
    await ev(`window.kozo.api.games.update(${seeded[0]}, { steam_app_id: null })`)

    await ev(`location.hash = '#/settings?tab=tracking'; true`); await sleep(1500)
    check('Settings: break reminder is off by default', await ev(`document.querySelector('[aria-label="Break reminder"] [aria-pressed="true"]')?.innerText.trim() === 'Off'`))
    await ev(`location.hash = '#/'; true`); await sleep(600)
    check('Wishlist, alerts, news: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('upcoming')) {
  // Upcoming, All: a day with releases shows games, not just a count.
  const upcoming = await ev(`(async () => {
    localStorage.setItem('kozo:calendar:view', 'steam')
    localStorage.setItem('kozo:calendar:pick', 'all')
    location.hash = '#/upcoming'
    for (let i = 0; i < 80; i++) {
      await new Promise(r => setTimeout(r, 100))
      if (document.querySelector('.app-main [class*=steamCapFrame], .app-main [data-cap]')) break
    }
    // Steam's look: every weekday is a box, empty or not (data-games = its releases).
    const days = [...document.querySelectorAll('.app-main [data-day]')].filter(d => Number(d.dataset.games) > 0)
    const weeks = [...document.querySelectorAll('.app-main [class*=steamWeek_], .app-main [class*=calWeek_]')]
    return {
      days: days.length, empty: days.filter(d => !d.querySelector('[class*=steamCapFrame], [data-cap]')).length,
      weeks: weeks.length, fiveEach: weeks.every(w => w.querySelectorAll('[data-day]').length === 5),
      heads: [...document.querySelectorAll('.app-main [class*=steamWeekHead] span, .app-main [class*=calWeekHead] span')].map(s => s.textContent.trim()).join(','),
      text: document.querySelector('.app-main').innerText,
    }
  })()`)
  // Offline there are no games at all, which isn't what this checks.
  if (upcoming.days) {
    check('Upcoming: every day with releases shows games', upcoming.empty === 0, `${upcoming.empty} of ${upcoming.days} days are empty`)
    check('Upcoming: no "No picks" days', !/No picks/.test(upcoming.text))
    check("Upcoming: Steam's Monday to Friday weeks", upcoming.weeks > 0 && upcoming.fiveEach && /^monday,tuesday,wednesday,thursday,friday$/i.test(upcoming.heads), JSON.stringify({ weeks: upcoming.weeks, fiveEach: upcoming.fiveEach, heads: upcoming.heads }))
  }

  // Upcoming's top bar, on made-up releases so it runs the same on GitHub's machine.
  {
    const before = errors.length
    const steam = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const real = { getPicks: steam.getPicks, getComingSoon: steam.getComingSoon, getAppAssets: steam.getAppAssets }
    const dayText = (n) => new Date(Date.now() + n * 86400000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    const fake = (id, name, n) => ({ appid: id, name, release: dayText(n), capsule: null })
    const items = [fake(9100001, 'Smoke Match A', 3), fake(9100002, 'Smoke Other A', 3), fake(9100003, 'Smoke Match B', 4), fake(9100004, 'Smoke Other B', 5)]
    const answer = (picks) => ({ picks, sources: Object.keys(picks).length ? 2 : 0, names: ['Smoke Source'], wanted: [] })
    steam.getPicks = async () => answer({ 9100001: { pct: 90, because: ['Smoke Source'] }, 9100003: { pct: 70, because: ['Smoke Source'] } })
    steam.getComingSoon = async (feed, page) => ({ items: feed === 'soon' && page === 0 ? items : [], total: items.length })
    steam.getAppAssets = async () => ({})
    // For you on Steam: none here (this PC's own Steam account would be found otherwise);
    // a made-up answer further down.
    const forYouSvc = require(path.join(root, 'electron', 'services', 'steamForYou.js'))
    const realForYou = forYouSvc.forYou
    forYouSvc.forYou = async () => null
    // The Steam layout reads Steam's store index (services/steamCalendar.js); when that can't
    // be reached it falls back to these lists and their picks bar, which is what this block checks.
    const calSvc = require(path.join(root, 'electron', 'services', 'steamCalendar.js'))
    const realCal = calSvc.get
    calSvc.get = async () => { throw new Error('offline') }

    const open = async (pick) => {
      await ev(`localStorage.setItem('kozo:calendar:view', 'steam'); ${pick ? `localStorage.setItem('kozo:calendar:pick', '${pick}')` : "localStorage.removeItem('kozo:calendar:pick')"}; location.hash = '#/upcoming'; location.reload(); true`)
      await sleep(600)
      for (let i = 0; i < 60; i++) {
        if (await ev(`!!document.querySelector('[data-pick]') && !document.querySelector('.app-main [class*=coverPending]')`).catch(() => false)) break
        await sleep(100)
      }
      await sleep(300)
    }
    const caps = () => ev(`[...document.querySelectorAll('.app-main [data-cap] > button[title]')].map(b => b.title).sort().join()`)
    const active = () => ev(`document.querySelector('[data-pick][class*=viewBtnActive]')?.dataset.pick`)
    const press = async (pick) => { await ev(`document.querySelector('[data-pick=${pick}]').click(); true`); await sleep(350) }

    await open('picked')
    check('Upcoming: the old choice opens on Like my games', (await active()) === 'like', await active())
    check('Upcoming: Like my games shows only matches', (await caps()) === 'Smoke Match A,Smoke Match B', await caps())
    await press('others')
    check('Upcoming: Other games shows only the rest', (await caps()) === 'Smoke Other A,Smoke Other B', await caps())
    check('Upcoming: the banner follows the choice', !/% match/.test(await ev(`document.querySelector('[data-upcoming-hero]')?.innerText || ''`)))
    await press('all')
    check('Upcoming: All shows both', (await caps()) === 'Smoke Match A,Smoke Match B,Smoke Other A,Smoke Other B', await caps())
    check('Upcoming: the choice is remembered', (await ev(`localStorage.getItem('kozo:calendar:pick')`)) === 'all')
    await open(null)
    check('Upcoming: with matches, a first visit starts on Like my games', (await active()) === 'like', await active())

    // Nothing like yours: nobody opens on an empty calendar, and the empty one explains itself.
    steam.getPicks = async () => answer({})
    await open(null)
    check('Upcoming: without matches, a first visit starts on All', (await active()) === 'all', await active())
    check('Upcoming: and shows the releases', (await caps()).split(',').length === 4, await caps())
    await press('like')
    check('Upcoming: an empty Like my games says what to do', (await caps()) === '' && /Add a few games to your Library or Game List/.test(await ev(`document.querySelector('.app-main').innerText`)))

    // Steam failing doesn't leave skeletons on the page for ever.
    steam.getPicks = async () => { throw new Error('offline') }
    await open('like')
    check('Upcoming: Steam failing is said, not stuck', /Steam didn't answer/.test(await ev(`document.querySelector('.app-main').innerText`)))
    await press('all')
    check('Upcoming: and All still works', (await caps()).split(',').length === 4, await caps())

    // A Steam account with a wishlist: For you on Steam comes first, and shows only its games.
    steam.getPicks = async () => answer({ 9100001: { pct: 90, because: ['Smoke Source'] } })
    forYouSvc.forYou = async () => ({ items: [{ appid: 9100002, wishlist: true, because: null, pct: null }, { appid: 9100004, wishlist: false, because: ['Smoke Played'], pct: 80 }], wishlist: 1, played: ['Smoke Played'] })
    await open(null)
    check('Upcoming: with a Steam account, a first visit starts on For you on Steam', (await active()) === 'steam', await active())
    check('Upcoming: For you on Steam shows only its games', (await caps()) === 'Smoke Other A,Smoke Other B', await caps())
    // textContent: weeks below the fold aren't drawn (content-visibility), so innerText skips them.
    check('Upcoming: and says why', /On your Steam wishlist/.test(await ev(`document.querySelector('.app-main').textContent`)))
    forYouSvc.forYou = realForYou

    Object.assign(steam, real)
    calSvc.get = realCal
    await ev(`localStorage.removeItem('kozo:calendar:pick'); location.hash = '#/'; location.reload(); true`)
    await sleep(800)
    check('Upcoming top bar: no errors', errors.length === before, errors.slice(before).join(' | '))
  }

  // Steam's own calendar (services/steamCalendar.js, stubbed with made-up games): its weeks,
  // its covers, its controls.
  {
    const before = errors.length
    const calSvc = require(path.join(root, 'electron', 'services', 'steamCalendar.js'))
    const realCal = calSvc.get
    const mon = calSvc.startMonday()
    const at = (week, dow, h = 12) => { const d = new Date(mon); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + week * 7 + dow, h).getTime() }
    let order = 0
    const it = (appid, name, day, more = {}) => ({ appid, name, day, order: ++order, early: false, v1: false, onWishlist: false, onList: false, owned: false, match: 0, because: null,
      tagIds: [101], release: { ts: day, display: 'date_full', soon: true, text: null }, art: { heroCapsule: null, capsule: null, header: null, portrait: null, hero: null }, ...more })
    const items = [
      it(9100101, 'Smoke Cal Monday', at(0, 0)),
      it(9100102, 'Smoke Cal Solo', at(1, 1)),
      it(9100103, 'Smoke Cal Pair A', at(1, 2)), it(9100104, 'Smoke Cal Pair B', at(1, 2)),
      ...Array.from({ length: 5 }, (_, i) => it(9100110 + i, 'Smoke Cal Busy ' + i, at(1, 3))),
      it(9100120, 'Smoke Cal Wished', at(1, 3), { onWishlist: true }),
      it(9100121, 'Smoke Cal Early', at(1, 4), { early: true, tagIds: [102] }),
      ...Array.from({ length: 6 }, (_, i) => it(9100130 + i, 'Smoke Cal Later ' + i, at(2, 0))),
      ...Array.from({ length: 10 }, (_, i) => it(9100140 + i, 'Smoke Cal Crowd ' + i, at(2, 2))),
      // More than a page of search results (SteamCalendar SEARCH_PAGE, 36) for "smoke cal".
      ...Array.from({ length: 10 }, (_, i) => it(9100160 + i, 'Smoke Cal Far ' + i, at(3, 4))),
    ]
    // The range asked for is answered (the same games): the next weeks load up to half a year and
    // stop, as with Steam's (a search with few matches has the end in view and asks for them).
    calSvc.get = async ({ from, to } = {}) => ({ from: from || mon, to: to || mon + 56 * 86400000, items, tagNames: [{ id: 101, name: 'Smoke Tag' }, { id: 102, name: 'Smoke Other Tag' }], tasteTags: [], wishlist: { state: 'ok', count: 1 }, partial: false })
    // Only the calendar's games: no feeds, picks or Steam account (Strip is checked below).
    const steam = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const real = { getPicks: steam.getPicks, getComingSoon: steam.getComingSoon, getAppAssets: steam.getAppAssets }
    steam.getPicks = async () => ({ picks: {}, sources: 0, names: [], wanted: [] })
    steam.getComingSoon = async () => ({ items: [], total: 0 })
    steam.getAppAssets = async () => ({})
    const forYouSvc = require(path.join(root, 'electron', 'services', 'steamForYou.js'))
    const realForYou = forYouSvc.forYou
    forYouSvc.forYou = async () => null
    const open = async () => {
      await ev(`localStorage.setItem('kozo:calendar:view', 'steam'); location.hash = '#/upcoming'; location.reload(); true`)
      for (let i = 0; i < 60; i++) { await sleep(120); if (await ev(`!!document.querySelector('[data-steam-weeks] [data-cap]')`).catch(() => false)) break }
      await sleep(300)
    }
    await ev(`['count', 'wish', 'tag', 'noEa', 'noOwned'].forEach(k => localStorage.removeItem('kozo:calendar:' + k)); true`)
    await open()
    const look = await ev(`(() => {
      const cell = (name) => [...document.querySelectorAll('[data-steam-weeks] [data-day]')].find(d => d.innerText.includes(name) || [...d.querySelectorAll('button[title]')].some(b => b.title === name))
      const caps = (name) => [...(cell(name)?.querySelectorAll('[data-cap]') || [])].map(c => c.dataset.cap)
      const busy = cell('Smoke Cal Wished')
      return {
        heads: [...document.querySelectorAll('[data-steam-weeks] [class*=calWeekHead] span')].map(s => s.textContent.trim()).join(','),
        solo: caps('Smoke Cal Solo'), pair: caps('Smoke Cal Pair A'), busy: caps('Smoke Cal Wished'),
        // textContent: a week off screen isn't drawn (content-visibility), and innerText skips it.
        busyMore: busy?.querySelector('[class*=calMore]')?.textContent || '',
        firstInBusy: busy?.querySelector('[data-cap] button')?.title || '',
        wishTag: /on wishlist/i.test(busy?.textContent || ''),
        monday: cell('Smoke Cal Monday') ? getComputedStyle(cell('Smoke Cal Monday')).opacity : 'none',
        hero: !!document.querySelector('[data-upcoming-hero]'), pickBar: !!document.querySelector('[data-pick]'),
        text: document.querySelector('[data-steam-weeks]')?.innerText || '',
      }
    })()`)
    check("Steam calendar: Monday to Friday, like Steam's", /^monday,tuesday,wednesday,thursday,friday$/i.test(look.heads), look.heads)
    check('Steam calendar: a day with one game shows its tall cover', look.solo.join() === 'tall', JSON.stringify(look.solo))
    check('Steam calendar: two games stack their wide covers', look.pair.join() === 'wide,wide', JSON.stringify(look.pair))
    check('Steam calendar: a busy day shows four and the rest as more', look.busy.length === 4 && /\+2 More/.test(look.busyMore), JSON.stringify([look.busy, look.busyMore]))
    check('Steam calendar: your wishlist comes first in its day, marked', look.firstInBusy === 'Smoke Cal Wished' && look.wishTag, look.firstInBusy)
    check('Steam calendar: this week\'s earlier days keep their games, not dimmed', look.monday === '1', look.monday)
    check('Steam calendar: no banner and no picks bar, Steam\'s controls instead', !look.hero && !look.pickBar && /Game count/i.test(look.text) && /Wishlisted games/i.test(look.text), JSON.stringify([look.hero, look.pickBar]))
    const total = () => ev(`Number((document.querySelector('[data-steam-weeks]')?.innerText.match(/(\\d+) games? in these weeks/) || [])[1])`)
    check('Steam calendar: every game is counted', (await total()) === items.length, String(await total()))
    await ev(`[...document.querySelectorAll('[data-cal-count] button')].find(b => b.innerText.trim() === '10').click(); true`); await sleep(300)
    check('Steam calendar: a game count of 10 keeps 10, plus your wishlist', (await total()) === 11, String(await total()))
    await ev(`[...document.querySelectorAll('[data-cal-count] button')].find(b => b.innerText.trim() === 'All').click(); true`); await sleep(300)
    check('Steam calendar: a game count of All shows every game', (await total()) === items.length, String(await total()))
    await ev(`[...document.querySelectorAll('[data-cal-wish] button')].find(b => b.innerText.trim() === 'Only').click(); true`); await sleep(300)
    check('Steam calendar: wishlisted only', (await total()) === 1, String(await total()))
    await ev(`[...document.querySelectorAll('[data-cal-wish] button')].find(b => b.innerText.trim() === 'Show').click(); true`); await sleep(200)
    await ev(`[...document.querySelectorAll('[data-cal-count] button')].find(b => b.innerText.trim() === '500').click(); true`); await sleep(200)
    await ev(`document.querySelector('[data-steam-weeks] [role=switch][aria-label="Hide Early Access"]').click(); true`); await sleep(300)
    check('Steam calendar: Early Access can be hidden', (await total()) === items.length - 1, String(await total()))
    await open()
    check('Steam calendar: the choices are remembered', (await total()) === items.length - 1 &&
      await ev(`document.querySelector('[data-steam-weeks] [role=switch][aria-label="Hide Early Access"]').getAttribute('aria-checked') === 'true'`))
    await ev(`['count', 'wish', 'tag', 'noEa', 'noOwned'].forEach(k => localStorage.removeItem('kozo:calendar:' + k)); true`)

    // The search: matches as cards by month, soonest first, not weeks of empty day boxes (the
    // maker: the search "is not the best look"); Steam's store under them; nothing found said once.
    {
      const realSearch = steam.searchGames
      let storeAnswer = async () => [
        { steam_app_id: 9100998, name: 'Smoke Store Pair Old', header_image: null, capsule: null },
        { steam_app_id: 9100999, name: 'Smoke Store Pair', header_image: null, capsule: null },
      ]
      steam.searchGames = (q, o) => storeAnswer(q, o)
      // Their dates come with the art: one out since 2014 (The Sims 4 said "Open it for its release
      // date"), one coming in 40 days.
      const prevAssets = steam.getAppAssets
      const soonTs = Date.now() + 40 * 86400000
      steam.getAppAssets = async (ids) => new Map(ids.filter(id => id === 9100998 || id === 9100999).map(id => [id, {
        header: null, capsule: null, portrait: null, hero: null, tags: [],
        release: id === 9100998 ? { ts: Date.UTC(2014, 8, 2), display: 'date_full', soon: false, text: null } : { ts: soonTs, display: 'date_full', soon: true, text: null },
      }]))
      await open()
      const type = async (q) => {
        await ev(`(() => { const el = document.querySelector('[data-upcoming-search] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(q)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
        for (let i = 0; i < 40; i++) { await sleep(100); if (await ev(`!document.querySelector('[data-upcoming-steam] .spin')`)) break }
        await sleep(700)
      }
      const look = () => ev(`(() => ({
        weeks: !!document.querySelector('[data-cal-weeks-body]') && getComputedStyle(document.querySelector('[data-cal-weeks-body]')).display !== 'none',
        cards: [...document.querySelectorAll('[data-steam-search] [data-cap] > [class*=calCapHit]')].map(b => b.title),
        months: document.querySelectorAll('[data-cal-search-month]').length,
        head: (document.querySelector('[data-steam-weeks]')?.innerText || '').slice(0, 120),
        store: document.querySelector('[data-upcoming-steam]')?.innerText || '',
        storeCards: [...document.querySelectorAll('[data-upcoming-steam] [data-cap] > [class*=calCapHit]')].map(b => b.title),
        storeWhen: [...document.querySelectorAll('[data-upcoming-steam] [data-cap]')].map(c => (c.querySelector('[class*=capWhen]')?.textContent || '') + ' | ' + (c.querySelector('[class*=capSub]')?.textContent || '')),
        controls: !!document.querySelector('[data-steam-weeks] [data-cal-controls]'),
        choices: document.querySelector('[data-cal-choices]')?.getAttribute('aria-expanded') ?? null,
        nothing: document.querySelector('[data-upcoming-nothing]')?.innerText || '',
        nomatch: !!document.querySelector('[data-upcoming-nomatch]'),
      }))()`)
      const errs = errors.length
      await type('pair')
      let r = await look()
      check('Upcoming search: matches as cards, not the weeks', !r.weeks && r.cards.join() === 'Smoke Cal Pair A,Smoke Cal Pair B' && r.months === 1 && /2 games match “pair”/.test(r.head), JSON.stringify(r))
      check("Upcoming search: Steam's store under them", /In Steam's store/i.test(r.store) && r.storeCards.join() === 'Smoke Store Pair,Smoke Store Pair Old', JSON.stringify(r))
      check("Upcoming search: the store's games say when, a game already out says Out now", /^in \d/.test(r.storeWhen[0]) && /\d{4}$/.test(r.storeWhen[0]) &&
        /^Out now \| .*2014$/.test(r.storeWhen[1]) && !/Open it for/.test(r.store), JSON.stringify(r.storeWhen))
      // The calendar's five choices fold into one button while searching, and open on a click.
      const folded = !r.controls && r.choices === 'false'
      await ev(`document.querySelector('[data-cal-choices]').click(); true`); await sleep(200)
      const opened = await look()
      await ev(`document.querySelector('[data-cal-choices]').click(); true`); await sleep(200)
      check('Upcoming search: the calendar choices fold into one button', folded && opened.controls && opened.choices === 'true' && !(await look()).controls, JSON.stringify([r.controls, r.choices, opened.controls]))
      await type('smoke cal')
      r = await look()
      check('Upcoming search: soonest first, by month, a page at a time', r.cards[0] === 'Smoke Cal Monday' && r.cards.length === 36 && r.months >= 1 && new RegExp(items.length + ' games match').test(r.head), JSON.stringify([r.cards.length, r.cards.slice(0, 3)]))
      // A hidden window draws nothing, so it never sees the end come into view (document.hidden:
      // the check passed or failed by whether the window happened to be shown): shown see-through,
      // without focus or clicks, while it scrolls.
      const wasShown = win.isVisible()
      if (!wasShown) { win.setOpacity(0); win.setIgnoreMouseEvents(true); win.showInactive(); await sleep(300) }
      for (let i = 0; i < 10 && r.cards.length < items.length; i++) {
        await ev(`(() => { const m = document.querySelector('[data-steam-search] [data-cal-more]'); let p = m?.parentElement; while (p && !/auto|scroll/.test(getComputedStyle(p).overflowY)) p = p.parentElement; (p || document.scrollingElement).scrollTop = 1e9; return true })()`); await sleep(450)
        r = await look()
      }
      if (!wasShown) { win.hide(); win.setOpacity(1); win.setIgnoreMouseEvents(false) }
      check('Upcoming search: the rest as the end nears', r.cards.length === items.length, String(r.cards.length) + ' ' + await ev(`JSON.stringify({ end: document.querySelector('[data-steam-search] [data-cal-more]')?.innerText, visibility: document.visibilityState })`))
      storeAnswer = async () => []
      await type('zzqx')
      r = await look()
      check('Upcoming search: nothing anywhere is said once', /No games match “zzqx”/.test(r.nothing) && !r.nomatch && !r.store && !r.cards.length, JSON.stringify(r))
      // Steam not answering isn't "nothing in Steam's store".
      storeAnswer = async (q, o) => { if (o?.strict) throw new Error('offline'); return [] }
      await type('zzqy')
      r = await look()
      check("Upcoming search: Steam not answering is said, not called nothing", /didn't answer/.test(r.store) && !r.nothing && r.nomatch, JSON.stringify(r))
      await type('')
      check('Upcoming search: cleared, the weeks are back', await ev(`!!document.querySelector('[data-cal-weeks-body] [data-cap]') && getComputedStyle(document.querySelector('[data-cal-weeks-body]')).display !== 'none' && !document.querySelector('[data-steam-search]')`))
      check('Upcoming search: no errors', errors.length === errs, errors.slice(errs).join(' | '))
      steam.searchGames = realSearch
      steam.getAppAssets = prevAssets
    }

    // "Now out" goes away when its game is deleted: it stayed, and its buttons acted on a row that was gone.
    {
      const row = (await ev(`window.kozo.api.gameList.add({ name: 'Smoke Now Out', steam_app_id: null, status: 'upcoming', rating: null, game_id: null })`))?.data
      const rowId = Number(row?.id ?? row)
      require(path.join(root, 'electron', 'db', 'queries', 'settings.js')).setSetting('unseen_releases', JSON.stringify([{ id: rowId, name: 'Smoke Now Out', steam_app_id: null, release_date: '2026-12-01' }]))
      await open()
      const before = await ev(`document.body.innerText.includes('Now out: Smoke Now Out')`)
      await ev(`window.kozo.api.gameList.delete(${rowId}).then(() => true)`); await sleep(300)
      const after = await ev(`document.body.innerText.includes('Now out')`)
      const left = (await ev(`window.kozo.api.releases.unseen()`))?.data
      check('Now out: a deleted game leaves the panel', rowId > 0 && before && !after && Array.isArray(left) && left.length === 0, JSON.stringify({ rowId, before, after, left }))
    }

    // Tracked: a click anywhere on a game opens it (the maker: "I can't click anywhere").
    {
      const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
      const day = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }
      const rowIds = [
        db.prepare("INSERT INTO game_list (name, steam_app_id, status, release_watch, release_date) VALUES ('Smoke Tracked Soon', 9100102, 'upcoming', 1, ?)").run(day(at(1, 1))).lastInsertRowid,
        db.prepare("INSERT INTO game_list (name, steam_app_id, status, release_watch, release_date) VALUES ('Smoke Tracked Later', 9100103, 'upcoming', 1, '2027')").run().lastInsertRowid,
      ]
      // The three buttons on top switch, by a real click (they threw once and nothing changed).
      await open()
      const tab = async (name) => {
        await ev(`[...document.querySelectorAll('[aria-label="Calendar layout"] [role=tab]')].find(b => b.innerText.trim().startsWith(${JSON.stringify(name)})).click(); true`)
        await sleep(400)
        return ev(`[...document.querySelectorAll('[aria-label="Calendar layout"] [role=tab][aria-selected=true]')].map(b => b.innerText.trim().split(/\\s/)[0]).join()`)
      }
      const errs = errors.length
      const went = [await tab('TBA'), await tab('Steam'), await tab('Tracked')]
      check('Upcoming: Steam, TBA and Tracked switch when clicked', went.join() === 'TBA,Steam,Tracked' && errors.length === errs, JSON.stringify([went, errors.slice(errs)]))
      check('Upcoming: the one picked is remembered', await ev(`localStorage.getItem('kozo:calendar:view') === 'tracked'`))
      for (let i = 0; i < 60; i++) { await sleep(120); if (await ev(`document.querySelectorAll('[data-tracked] [data-cap]').length === 2`).catch(() => false)) break }
      await sleep(300)
      // The maker's pick: the Steam capsules in a grid, grouped by when they land, a countdown on the picture.
      const probe = await ev(`(() => {
        const card = document.querySelector('[data-tracked] [data-cap]')
        if (!card) return { cards: 0 }
        const hit = (sel) => { const el = card.querySelector(sel); if (!el) return 'missing'; const r = el.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return e && card.contains(e) ? 'card' : String(e?.className || e?.tagName).slice(0, 60) }
        return { cards: document.querySelectorAll('[data-tracked] [data-cap]').length,
          groups: [...document.querySelectorAll('[data-track-group]')].map(g => g.dataset.trackGroup).join(),
          heads: [...document.querySelectorAll('[data-track-group] > :first-child')].map(h => h.textContent.trim()).join('|'),
          chip: card.querySelector('[class*=capWhen]')?.textContent || '', name: card.querySelector('[class*=capName]')?.textContent || '',
          pic: hit('[class*=calCapHit]'), caption: hit('[class*=capCaption]') }
      })()`)
      check('Tracked: every tracked game is a capsule, grouped by when it lands', probe.cards === 2 && probe.groups === 'month,later' && /^this month1\|later1$/i.test(probe.heads), JSON.stringify(probe))
      check('Tracked: the name under it and how long until it on the picture', probe.name === 'Smoke Tracked Soon' && /^in \d+ days$/.test(probe.chip), JSON.stringify(probe))
      check('Tracked: nothing covers a game', probe.pic === 'card' && probe.caption === 'card', JSON.stringify(probe))
      // No picture (these have none): the Steam mark in the middle of the picture, not at its top.
      const mark = await ev(`(() => { const e = document.querySelector('[data-tracked] [class*=coverEmpty]'); const svg = e?.querySelector('svg'); if (!svg) return null; const b = e.getBoundingClientRect(), i = svg.getBoundingClientRect(); return { dx: Math.round(i.left + i.width / 2 - b.left - b.width / 2), dy: Math.round(i.top + i.height / 2 - b.top - b.height / 2), h: Math.round(b.height) } })()`)
      check('Tracked: a game with no picture has the Steam mark in the middle', !!mark && mark.h > 40 && Math.abs(mark.dx) <= 2 && Math.abs(mark.dy) <= 2, JSON.stringify(mark))
      const opened = async (sel) => {
        await ev(`document.querySelector('[data-tracked] [data-cap] ${sel}').click(); true`)
        let ok = false
        for (let i = 0; i < 20; i++) { await sleep(100); if (await ev(`!!document.querySelector('[role=dialog]')`)) { ok = true; break } }
        await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await sleep(300)
        return ok
      }
      check('Tracked: a click on the picture opens the game', await opened('[class*=calCapHit]'))
      check('Tracked: a click on the name opens the game', await opened('[class*=capCaption]'))
      // SMOKE_SHOT_DIR=<folder>: a picture of Tracked with a few more games and real Steam art, to look at.
      if (process.env.SMOKE_SHOT_DIR) {
        const real = { 9100101: 1245620, 9100102: 1091500, 9100103: 2050650, 9100104: 1086940, 9100110: 2358720, 9100111: 1174180 }
        steam.getAppAssets = async (ids) => Object.fromEntries(ids.filter(id => real[id]).map(id => [id, { capsule: `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${real[id]}/capsule_616x353.jpg` }]))
        rowIds.push(...[['Smoke Tracked Out', 9100101, day(Date.now() - 3 * 86400000)], ['Smoke Tracked Week', 9100104, day(Date.now() + 3 * 86400000)],
          ['Smoke Tracked Year', 9100110, '2027'], ['Smoke Tracked TBA', 9100111, null]]
          .map(([n, id, d]) => db.prepare("INSERT INTO game_list (name, steam_app_id, status, release_watch, release_date) VALUES (?, ?, 'upcoming', 1, ?)").run(n, id, d).lastInsertRowid))
        // A hidden window has no picture to capture (UnknownVizError): shown see-through, without focus or clicks.
        const wasVisible = win.isVisible()
        win.setOpacity(0); win.setIgnoreMouseEvents(true); win.showInactive()
        await ev(`location.reload(); true`); await sleep(4000)
        fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'tracked.png'), (await wc.capturePage()).toPNG())
        if (!wasVisible) win.hide()
        win.setOpacity(1); win.setIgnoreMouseEvents(false)
        steam.getAppAssets = async () => ({})
      }
      db.prepare(`DELETE FROM game_list WHERE id IN (${rowIds.join(',')})`).run()
    }

    // Strip, Week and Month are gone (the maker likes the Steam view only): a saved one opens Steam's.
    await ev(`localStorage.setItem('kozo:calendar:view', 'strip'); location.hash = '#/upcoming'; location.reload(); true`)
    for (let i = 0; i < 60; i++) { await sleep(120); if (await ev(`!!document.querySelector('[data-steam-weeks]')`).catch(() => false)) break }
    const views = await ev(`[...document.querySelectorAll('[aria-label="Calendar layout"] [role=tab]')].map(b => b.innerText.trim()).join()`)
    check('Upcoming: only the Steam layout, and a saved Strip opens it', /^Steam,TBA/.test(views) && !/Strip|Week|Month/.test(views) && await ev(`!!document.querySelector('[data-steam-weeks]')`), views)
    await ev(`localStorage.setItem('kozo:calendar:view', 'steam'); localStorage.removeItem('kozo:calendar:pick'); true`)

    Object.assign(steam, real)
    forYouSvc.forYou = realForYou
    calSvc.get = realCal
    await ev(`location.hash = '#/'; location.reload(); true`)
    await sleep(800)
    check('Steam calendar: no errors', errors.length === before, errors.slice(before).join(' | '))
  }

  // SMOKE_SHOT_DIR=<folder>: Upcoming's search on Steam's real calendar and store, in the maker's
  // look (violet, Midnight, Strong and moving glow), to look at. SMOKE_SHOT_QUERIES=a,b picks the words.
  if (process.env.SMOKE_SHOT_DIR) {
    const forYouSvc = require(path.join(root, 'electron', 'services', 'steamForYou.js'))
    const realForYou = forYouSvc.forYou
    forYouSvc.forYou = async () => null
    const lookWas = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data || null)`)
    const accentWas = await ev(`window.kozo.api.settings.get('accent_color').then(r => r?.data || null)`)
    const look = { ...(lookWas ? JSON.parse(lookWas) : {}), theme: 'midnight', glow: 'strong', ambient: 'on', motion: 'heavy', cardBorder: 'accent', cardGlow: 'strong' }
    await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(JSON.stringify(look))}), window.kozo.api.settings.set('accent_color', '#a78bfa')]).then(() => true)`)
    const wasVisible = win.isVisible()
    win.setOpacity(0); win.setIgnoreMouseEvents(true); win.showInactive()
    await ev(`localStorage.setItem('kozo:calendar:view', 'steam'); location.hash = '#/upcoming'; location.reload(); true`)
    for (let i = 0; i < 150; i++) { await sleep(200); if (await ev(`!!document.querySelector('[data-steam-weeks] [data-cap]')`).catch(() => false)) break }
    await sleep(2000)
    const shot = async (name) => fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, name), (await wc.capturePage()).toPNG())
    for (const q of (process.env.SMOKE_SHOT_QUERIES || 'sim,zzqx').split(',')) {
      await ev(`(() => { const el = document.querySelector('[data-upcoming-search] input'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(q)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
      for (let i = 0; i < 60; i++) { await sleep(200); if (await ev(`!!document.querySelector('[data-upcoming-steam]') && !document.querySelector('[data-upcoming-steam] .spin')`)) break }
      await sleep(2500)
      const slug = q.replace(/\W+/g, '-')
      for (const tab of ['steam', 'tba', 'tracked']) {
        await ev(`document.querySelector('[data-upcoming-tab=${tab}]').click(); true`); await sleep(1500)
        await ev(`document.querySelector('.app-main [class*=content]')?.scrollTo(0, 0); true`); await sleep(300)
        await shot(`upcoming-search-${slug}-${tab}.png`)
        await ev(`document.querySelector('[data-upcoming-steam]')?.scrollIntoView({ block: 'start' }); true`); await sleep(1200)
        await shot(`upcoming-search-${slug}-${tab}-store.png`)
        console.log(`  shot "${q}" ${tab}: ${await ev(`[...document.querySelectorAll('[data-upcoming-tab]')].map(b => b.innerText.replace(/\\s+/g, ' ')).join(' / ')`)}`)
      }
    }
    await ev(`document.querySelector('[data-upcoming-tab=steam]').click(); true`)
    if (!wasVisible) win.hide()
    win.setOpacity(1); win.setIgnoreMouseEvents(false)
    await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(lookWas || '{}')}), window.kozo.api.settings.set('accent_color', ${JSON.stringify(accentWas || '')})]).then(() => true)`)
    forYouSvc.forYou = realForYou
    await ev(`location.hash = '#/'; location.reload(); true`); await sleep(800)
  }
  }

  // Fixes from the review, and the Play check.
  if (want('review')) {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const clock = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    const startAt = new Date(Date.now() - 6 * 3600e3), endAt = new Date(startAt.getTime() + 3 * 3600e3)
    const g = db.prepare("INSERT INTO games (name, exe_name, source, is_installed, total_playtime_seconds, completion_status) VALUES ('Smoke Paused Game', 'smokepaused.exe', 'manual', 1, 3600, 'playing')").run().lastInsertRowid
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 3600)').run(g, startAt.toISOString(), endAt.toISOString())
    await ev(`window.dispatchEvent(new CustomEvent('kozo:profile-updated')); true`)

    await go('#/activity?tab=sessions', 2000)
    const row = await ev(`[...document.querySelectorAll('.app-main *')].filter(e => e.children.length === 0 && / to /.test(e.innerText || '')).map(e => e.innerText).join(' | ')`)
    check('Sessions: the real end time, pauses and all', row.includes(`${clock(startAt)} to ${clock(endAt)}`), row.slice(0, 160))
    check('Sessions: no Windows date boxes', await ev(`document.querySelectorAll('input[type=date]').length === 0 && document.querySelectorAll('[data-date-picker]').length === 2`))
    const picked = await ev(`(async () => {
      const b = document.querySelector('[data-date-picker]')
      b.click()
      await new Promise(r => setTimeout(r, 250))
      const pop = document.querySelector('[data-date-popover]')
      if (!pop) return { open: false }
      const days = pop.querySelectorAll('[data-day]').length
      const key = new Date(); const day = key.getFullYear() + '-' + String(key.getMonth() + 1).padStart(2, '0') + '-' + String(key.getDate()).padStart(2, '0')
      pop.querySelector('[data-day="' + day + '"]').click()
      await new Promise(r => setTimeout(r, 250))
      return { open: true, days, closed: !document.querySelector('[data-date-popover]'), text: b.innerText.trim() }
    })()`)
    check('Sessions: the date box opens a month', picked.open && picked.days === 42, JSON.stringify(picked))
    check('Sessions: picking a day closes it and shows the date', picked.closed && /\d{4}/.test(picked.text), picked.text)
    await ev(`document.querySelector('[data-date-picker] [title="Clear"]')?.click(); true`); await sleep(200)
    check('Sessions: the date can be cleared', await ev(`!/\\d{4}/.test(document.querySelector('[data-date-picker]').innerText)`))

    await go('#/activity?tab=overview', 2000)
    check('Statistics: Longest sessions say when', await ev(`document.querySelectorAll('.app-main [class*=rankDate]').length > 0`))
    // All time's month bars are clickable like the days: the sections below focus on the month.
    await ev(`[...document.querySelectorAll('.app-main button')].find(b => b.innerText.trim() === 'All time')?.click(); true`); await sleep(900)
    const monthKey = new Date().toISOString().slice(0, 7)
    await ev(`document.querySelector('[data-stats-month="${monthKey}"]')?.click(); true`); await sleep(900)
    const monthPill = await ev(`document.querySelector('[data-stats-month-pill]')?.innerText || ''`)
    check('Statistics: a month bar focuses the page on that month', /\d{4}/.test(monthPill) && await ev(`/Playtime by Game ·/i.test(document.querySelector('.app-main').innerText)`), monthPill)

    await go(`#/game/${g}`, 1500)
    const status = await ev(`[...document.querySelectorAll('.app-main button')].map(b => b.innerText.trim()).find(t => /^Status:/.test(t)) || ''`)
    check('Game page: the status button says it is a status', /^Status:\s*Playing/.test(status), status)
    check('Game page: Play and the status look different', await ev(`(() => {
      const play = [...document.querySelectorAll('.app-main button')].find(b => b.innerText.trim() === 'Play')?.querySelector('svg')
      const st = [...document.querySelectorAll('.app-main button')].find(b => /^Status:/.test(b.innerText.trim()))?.querySelector('svg')
      return !!play && !!st && play.getAttribute('class') !== st.getAttribute('class')
    })()`))

    // Play Plan
    const month = new Date().toISOString().slice(0, 7)
    const rows = ['A', 'B', 'C', 'D'].map(x => db.prepare("INSERT INTO game_list (name, status, planned_month) VALUES (?, 'want_to_play', ?)").run('Smoke Plan ' + x, month).lastInsertRowid)
    await ev(`localStorage.setItem('kozo:plan:view', 'board'); location.hash = '#/'; true`); await sleep(300)
    await go('#/plan', 1500)
    check('Play Plan: three views up front', (await ev(`[...document.querySelectorAll('.app-main [role=tab]')].map(t => t.title).join()`)) === 'Timeline,Focus,Board')
    const heights = await ev(`[...document.querySelectorAll('.app-main [class*=bdCol]')].filter(e => /bdCol/.test(e.className) && e.tagName === 'SECTION').map(e => e.offsetHeight)`)
    check('Play Plan: Board columns are one height', heights.length === 3 && new Set(heights).size === 1, heights.join())
    const wall = await ev(`(async () => {
      document.querySelector('[data-plan-more] button').click()
      await new Promise(r => setTimeout(r, 200))
      const opts = [...document.querySelectorAll('[role=option]')].map(o => o.innerText.trim())
      ;[...document.querySelectorAll('[role=option]')].find(o => o.innerText.trim() === 'Wall')?.click()
      await new Promise(r => setTimeout(r, 400))
      return { opts: opts.join(), on: !!document.querySelector('.app-main [class*=wallMonth]'), label: document.querySelector('[data-plan-more]').innerText.trim() }
    })()`)
    check('Play Plan: the other views are under More views', /Wall/.test(wall.opts) && /Roadmap/.test(wall.opts) && /List/.test(wall.opts), wall.opts)
    check('Play Plan: picking one opens it and says so', wall.on && wall.label === 'Wall', wall.label)
    await ev(`localStorage.setItem('kozo:plan:view', 'timeline'); true`)
    for (const id of rows) db.prepare('DELETE FROM game_list WHERE id = ?').run(id)

    // One row, at every size
    for (const [w, h] of [[1000, 720], [1280, 800], [1440, 900]]) {
      win.setContentSize(w, h); await sleep(300)
      for (const [hash, label] of [['#/', 'Library'], ['#/game-list', 'Game List']]) {
        await go(hash, 1200)
        const t = await ev(`(() => {
          const bar = document.querySelector('.app-main [class*=toolbar]')
          const seen = [...bar.children].filter(c => c.offsetParent !== null && c.getBoundingClientRect().width > 0)
          const mid = seen.map(c => { const r = c.getBoundingClientRect(); return r.top + r.height / 2 })
          const right = Math.max(...seen.map(c => c.getBoundingClientRect().right))
          return { spread: Math.round(Math.max(...mid) - Math.min(...mid)), wide: right > bar.getBoundingClientRect().right + 1, width: Math.round(bar.clientWidth), n: seen.length }
        })()`)
        check(`${label} at ${w}: the toolbar stays on one row`, t.spread < 10 && !t.wide, JSON.stringify(t))
      }
    }
    win.setContentSize(1440, 900); await sleep(300)

    // The size slider
    await go('#/', 1200)
    const sized = await ev(`(async () => {
      const r = document.querySelector('[data-card-size]')
      if (!r) return { there: false }
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(r, String(Number(r.min) + 16))
      r.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(res => setTimeout(res, 200))
      return { there: true, min: r.min, css: document.querySelector('[style*="--zoom-grid"]')?.style.getPropertyValue('--card-min'), saved: localStorage.getItem('kozo:cardsize:library:big') }
    })()`)
    check('Library: a slider resizes the cards', sized.there && parseInt(sized.css) === Number(sized.min) + 16 && Number(sized.saved) === Number(sized.min) + 16, JSON.stringify(sized))
    await ev(`localStorage.removeItem('kozo:cardsize:library:big'); true`)

    // Edit many games at once: select two, make them favorites, then Undo.
    const bulk = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const favs = async () => ((await window.kozo.api.games.list())?.data || []).filter(g => g.is_favorite).map(g => g.id).sort().join()
      const before = await favs()
      document.querySelector('.app-main button[aria-label="Select games"]')?.click(); await wait(300)
      const cards = [...document.querySelectorAll('.app-main [data-gpnav] [data-gpclick]')].slice(0, 2)
      cards.forEach(c => c.click()); await wait(200)
      document.querySelector('[data-bulk-edit]')?.click(); await wait(400)
      const dlg = [...document.querySelectorAll('[role=dialog]')].find(d => /Edit \\d+ game/.test(d.innerText))
      if (!dlg) return { step: 'no edit window', cards: cards.length }
      const field = [...dlg.querySelectorAll('label')].find(l => l.textContent.trim() === 'Favorite')?.parentElement
      field?.querySelector('button')?.click(); await wait(250)
      ;[...document.querySelectorAll('[role=option]')].find(o => o.textContent.trim() === 'Favorite')?.click(); await wait(200)
      ;[...dlg.querySelectorAll('button')].find(b => /^Change \\d+ game/.test(b.textContent.trim()))?.click(); await wait(900)
      const after = await favs()
      const bar = document.querySelector('[data-undo-bar]')
      const barText = bar?.innerText || ''
      ;[...(bar?.querySelectorAll('button') || [])].find(b => /Undo/.test(b.textContent))?.click(); await wait(900)
      const undone = await favs()
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      ;[...document.querySelectorAll('.app-main button')].find(b => /^(Done|Cancel)$/.test(b.textContent.trim()))?.click()
      return { cards: cards.length, before, after, undone, barText }
    })()`)
    check('Edit many: two games become favorites', bulk.cards === 2 && bulk.after !== bulk.before && bulk.after.split(',').length >= 2, JSON.stringify(bulk))
    check('Edit many: Undo puts them back', bulk.undone === bulk.before && /Changed 2 games/.test(bulk.barText), JSON.stringify(bulk))


    // Play, and the watched file never starts. The process list is made up, so no real
    // program is involved; the toast is only recorded.
    const launchCheck = require(path.join(root, 'electron', 'services', 'launchCheck.js'))
    const pw = require(path.join(root, 'electron', 'services', 'processWatcher.js'))
    const overlay = require(path.join(root, 'electron', 'overlayWindow.js'))
    const gamesQ = require(path.join(root, 'electron', 'db', 'queries', 'games.js'))
    const folder = path.join(tmp, 'smoke-game')
    fs.mkdirSync(folder, { recursive: true })
    fs.writeFileSync(path.join(folder, 'smoke-real-game.exe'), 'not a real program')
    fs.writeFileSync(path.join(folder, 'UnityPlayer.dll'), '')   // an engine beside it, so it counts as a game
    const never = db.prepare("INSERT INTO games (name, exe_name, install_path, source, is_installed) VALUES ('Smoke Never Starts', 'smoke-never-starts.exe', ?, 'manual', 1)").run(folder).lastInsertRowid
    const real = { list: pw.getRunningProcesses, active: pw.isSessionActive, toast: overlay.sendLaunchMiss, local: launchCheck.delays.local }
    let running = []
    const toasts = []
    pw.getRunningProcesses = async () => running
    overlay.sendLaunchMiss = (d) => toasts.push(d)
    launchCheck.delays.local = 150
    const press = async () => {
      running = [{ name: 'smoke-already-open.exe' }, { name: 'smoke-real-game.exe' }, { name: 'smartscreen.exe' }]
      launchCheck.arm(gamesQ.getGame(never), { launched: 'spawn' })
      await sleep(550)
    }
    const card = () => ev(`document.querySelector('[data-launch-miss]')?.innerText || ''`)
    const picks = () => ev(`[...document.querySelectorAll('[data-launch-pick]')].map(b => b.dataset.launchPick).join()`)
    await press()
    check('Play check: it asks which program it is', /Which program is Smoke Never Starts/.test(await card()) && /smoke-never-starts\.exe/.test(await card()), (await card()).slice(0, 160))
    check('Play check: only the game file in its folder is offered, never a Windows program', (await picks()) === 'smoke-real-game.exe', await picks())
    await ev(`document.querySelector('[data-launch-all]').click(); true`); await sleep(200)
    check('Play check: All programs lists what is running', await ev(`!!document.querySelector('[data-launch-miss] input')`))
    await ev(`document.querySelector('[data-launch-later]').click(); true`); await sleep(200)
    check('Play check: Not now closes it', (await card()) === '')
    launchCheck.arm(gamesQ.getGame(never), { launched: 'steam' }); await sleep(350)
    check('Play check: never for Steam, which starts a game when it is ready', (await card()) === '')
    pw.isSessionActive = () => true
    await press()
    check('Play check: never while a game is being tracked', (await card()) === '')
    pw.isSessionActive = real.active
    running = [{ name: 'smoke-never-starts.exe' }]
    launchCheck.arm(gamesQ.getGame(never), { launched: 'spawn' }); await sleep(350)
    check('Play check: not when the watched file is running after all', (await card()) === '')
    await press()
    await ev(`document.querySelector('[data-launch-later]').click(); true`); await sleep(200)
    await press()
    check('Play check: after two Not nows it stops asking about this game', (await card()) === '', await card())
    db.prepare("UPDATE settings SET value = '{}' WHERE key = 'launch_miss_dismissed'").run()
    // Started outside KoZo, with a file saved that isn't in its folder: it asks too.
    running = [{ name: 'smoke-real-game.exe' }]
    const asked = await launchCheck.seenRunning(gamesQ.getGame(never), path.join(folder, 'smoke-real-game.exe')); await sleep(200)
    check('Play check: a game started outside KoZo with a wrong file saved is asked about', asked && /It's running, but KoZo is waiting for/.test(await card()) && (await picks()) === 'smoke-real-game.exe', await card())
    await ev(`document.querySelector('[data-launch-later]').click(); true`); await sleep(200)
    await press()
    await ev(`document.querySelector('[data-launch-pick="smoke-real-game.exe"]').click(); true`); await sleep(350)
    const after = gamesQ.getGame(never)
    check('Play check: picking one makes KoZo watch it', after.exe_name === 'smoke-real-game.exe' && after.install_path === folder, after.exe_name)
    check('Play check: a file that is gone is not kept as the launcher', !after.launch_file, after.launch_file)
    check('Play check: and the card goes', (await card()) === '')
    pw.getRunningProcesses = real.list; pw.isSessionActive = real.active; overlay.sendLaunchMiss = real.toast; launchCheck.delays.local = real.local
    db.prepare('DELETE FROM games WHERE id IN (?, ?)').run(never, g)
    db.prepare('DELETE FROM game_list WHERE game_id IS NULL AND name IN (?, ?)').run('Smoke Never Starts', 'Smoke Paused Game')

    // Deleting a game takes its blank card along.
    const blank = db.prepare("INSERT INTO games (name, exe_name, source) VALUES ('Smoke Blank', 'smokeblank.exe', 'manual')").run().lastInsertRowid
    const blankRow = db.prepare("INSERT INTO game_list (game_id, name, status) VALUES (?, 'Smoke Blank', 'want_to_play')").run(blank).lastInsertRowid
    const planned = db.prepare("INSERT INTO games (name, exe_name, source) VALUES ('Smoke Planned', 'smokeplanned.exe', 'manual')").run().lastInsertRowid
    const plannedRow = db.prepare("INSERT INTO game_list (game_id, name, status, planned_month) VALUES (?, 'Smoke Planned', 'want_to_play', '2030-01')").run(planned).lastInsertRowid
    await ev(`window.kozo.api.games.delete([${blank}, ${planned}])`)
    check('Delete: a blank card goes with its game', !db.prepare('SELECT id FROM game_list WHERE id = ?').get(blankRow))
    check('Delete: a row with a plan stays', !!db.prepare('SELECT id FROM game_list WHERE id = ?').get(plannedRow))
    db.prepare('DELETE FROM game_list WHERE id = ?').run(plannedRow)
    await go('#/', 600)
    check('Review fixes: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }

  // Appearance: background color, Light, Match Windows (Settings > Appearance).
  if (want('appearance')) {
    // The saved look is read before the first render (preload ui.bootLook), so a start never
    // shows the default purple look first.
    const boot = await ev(`(async () => {
      const b = window.kozo.ui.bootLook()
      const a = (await window.kozo.api.settings.get('appearance'))?.data ?? null
      const c = (await window.kozo.api.settings.get('accent_color'))?.data ?? null
      return { got: !!b, appearance: b?.appearance === a, accent: b?.accent === c }
    })()`)
    check('Appearance: the saved look and accent are there before the first render', boot.got && boot.appearance && boot.accent, JSON.stringify(boot))
    // Background color
    const lookBefore = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data ?? null)`)
    await go('#/settings?tab=appearance', 1800)
    const typeHex = (hex) => ev(`(async () => {
      const i = document.querySelector('[aria-label="Hex color"]')
      if (!i) return { missing: true, hash: location.hash, dialogs: [...document.querySelectorAll('[role=dialog]')].map(d => d.innerText.slice(0, 80)), btn: !!document.querySelector('button[aria-label="Background color"]') }
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(i, ${JSON.stringify(hex)})
      i.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 200))
      return { box: document.querySelector('button[aria-label="Background color"]')?.innerText.trim(), result: document.querySelector('[data-color-result]')?.innerText || '', bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim(), theme: document.documentElement.dataset.theme }
    })()`)
    await ev(`document.querySelector('button[aria-label="Background color"]').click(); true`); await sleep(250)
    const white = await typeHex('#ffffff'), gray = await typeHex('#808080'), black = await typeHex('#000000'), red = await typeHex('#ff0000')
    // White really is white now (it used to turn dark gray): a light KoZo.
    check('Background: white gives a white KoZo', white.box === '#FFFFFF' && white.theme === 'light' && /#FFFFFF/i.test(white.result), JSON.stringify(white))
    check('Background: every pick is a different color', new Set([white.box, gray.box, black.box, red.box]).size === 4, [white.box, gray.box, black.box, red.box].join())
    check('Background: picking a dark one switches to Custom', red.theme === 'custom', red.theme)
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`)

    // The Light theme: a white page (the window behind it is dark), and an accent dark
    // enough to read on white. Match Windows follows Windows' own app mode.
    const pickTheme = (label) => ev(`(async () => {
      const b = [...document.querySelectorAll('button[aria-pressed]')].find(x => x.textContent.trim().startsWith(${JSON.stringify(label)}))   // Match Windows also says "Dark now"
      if (!b) return null
      b.click()
      await new Promise(r => setTimeout(r, 400))
      const lum = (c) => { const m = c.match(/[\\d.]+/g).slice(0, 3).map(Number).map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)); return 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2] }
      const probe = document.createElement('span'); probe.style.color = 'var(--a)'; document.body.appendChild(probe)
      const accent = getComputedStyle(probe).color; probe.remove()
      return { theme: document.documentElement.dataset.theme || 'midnight', page: getComputedStyle(document.documentElement).backgroundColor, pageLum: lum(getComputedStyle(document.documentElement).backgroundColor), accentOnWhite: 1.05 / (lum(accent) + 0.05), prefersLight: matchMedia('(prefers-color-scheme: light)').matches }
    })()`)
    const light = await pickTheme('Light')
    check('Light theme: the page is white', !!light && light.theme === 'light' && light.pageLum > 0.8, JSON.stringify(light))
    check('Light theme: the accent reads on white', !!light && light.accentOnWhite >= 4.5, JSON.stringify(light))
    const sys = await pickTheme('Match Windows')
    check("Match Windows: follows Windows, in Windows' own colors", !!sys && sys.theme === (sys.prefersLight ? 'light' : 'windark'), JSON.stringify(sys))
    // Settings, reorganized (the maker: "a lot of the options are not organized and some of them
    // are not in their place"): Appearance is the look, Layout the sidebar and pages.
    const heads = async (tab) => { await go('#/settings?tab=' + tab, 1200); return ev(`[...document.querySelectorAll('.app-main section')].map(x => x.querySelector('span')?.textContent.trim() || '')`) }
    const look = await heads('appearance'), lay = await heads('layout'), gen = await heads('general'), trk = await heads('tracking')
    check('Settings: Appearance is only the look', ['Theme', 'Game cards', 'Animations'].every(h => look.includes(h)) && !look.includes('Sidebar') && !look.includes('Game page'), look.join('|'))
    check('Settings: full or slim sidebar is only the button by the logo', await go('#/settings?tab=layout', 1200).then(() => ev(`!document.querySelector('[data-sidebar-editor] button[aria-pressed]') && !!document.querySelector('[aria-label="Make the sidebar slim"], [aria-label="Show the full sidebar"]')`)))
    check('Settings: Layout is the sidebar, the start page and what to show, nothing else', lay.join('|') === 'Sidebar|Start page|Show or hide', lay.join('|'))
    // Fewer settings in view (the maker: "too too much for the user to handle"): the rarely
    // changed ones sit closed under More options, and the search opens them.
    check('Settings: rarely used settings are folded under More options', await (async () => {
      const folded = async (tab, title) => { await go('#/settings?tab=' + tab, 1000); return ev(`[...document.querySelectorAll('[data-more-options] [class*=sectionHeader] > span, [data-more-options] [class*=toggleLabel]')].some(x => x.textContent.trim() === ${JSON.stringify(title)}) && !document.querySelector('[data-more-options]').open`) }
      return folded('appearance', 'Background')
    })())
    check('Settings: Windows notifications, start minimized, graphics and achievement data are gone, KoZo does them by itself',
      !/Notifications|Graphics/.test(gen.join()) && !/Achievement data/.test(trk.join()) && !(await ev(`['getGpu', 'setGpu', 'setStartMinimized'].some(k => k in window.kozo.api.app)`)), gen.join('|') + ' / ' + trk.join('|'))
    await go('#/settings?tab=about', 1000)
    check('Settings: no Features tab, no Diagnostics', await ev(`![...document.querySelectorAll('nav[aria-label="Settings sections"] button')].some(b => b.innerText.trim() === 'Features') && !/Diagnostics|Test achievement tracking/.test(document.querySelector('.app-main').innerText)`))
    await go('#/settings?tab=appearance', 1000)
    check('Settings: no Scrollbars choice, no Mocha or Crimson theme, no Teal, Rose or Amber color', await ev(`(() => { const t = document.querySelector('.app-main').innerText; return !/Scrollbars/.test(t) && ![...document.querySelectorAll('button[aria-pressed]')].some(b => /^(Mocha|Crimson|Teal|Rose|Amber)$/.test(b.textContent.trim())) })()`))
    // The search: words with a typo find the setting, a click opens its tab, unfolds it and lights it up.
    await ev(`(() => { const i = document.querySelector('[data-settings-search]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'walpaper picture'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await sleep(400)
    const found = await ev(`[...document.querySelectorAll('[data-settings-result]')].map(b => b.dataset.settingsResult)`)
    check('Settings search: a typo still finds the setting', found?.[0] === 'background', JSON.stringify(found))
    await ev(`document.querySelector('[data-settings-result]')?.click(); true`); await sleep(1500)
    check('Settings search: a click opens its tab, unfolds More options and lights the setting up', await ev(`location.hash.includes('tab=appearance') && !!document.querySelector('[data-more-options]')?.open && !!document.querySelector('[data-setting-found]')`), await ev(`location.hash`))
    check('Settings: "When a game starts" is in General, not Tracking; no second Controller there', gen.includes('When a game starts') && !trk.includes('When a game starts') && !gen.includes('Controller'), gen.join('|') + ' / ' + trk.join('|'))
    const phoneTab = (await heads('phone')).join('|')
    await go('#/settings?tab=accounts', 1200)
    const conn = await ev(`document.querySelector('.app-main')?.innerText || ''`)
    check('Settings: the phone has its own tab, out of Connections', /KoZo on your phone/.test(phoneTab) && !/KoZo on your phone/.test(conn), phoneTab)

    // The sidebar's groups (the maker: "could I add more category and also have the ability to
    // change these"): add one, name it, move a tab into it; the sidebar shows it.
    await go('#/settings?tab=layout', 1200)
    const groupsBefore = await ev(`document.querySelectorAll('[data-nav-group]').length`)
    await ev(`document.querySelector('[data-nav-group-add]').click(); true`); await sleep(400)
    const typed = await ev(`(async () => {
      const inputs = [...document.querySelectorAll('[data-nav-group] input')]
      const i = inputs[inputs.length - 1]
      if (!i || document.activeElement !== i) return 'no focus'
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      set.call(i, 'Smoke Stuff'); i.dispatchEvent(new Event('input', { bubbles: true }))
      i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await new Promise(r => setTimeout(r, 300))
      // Activity is the last tab: its down arrow moves it into the new group.
      const down = document.querySelector('[data-nav-tab="/activity"] button[aria-label^="Move Activity to"]')
      if (!down) return 'no arrow'
      down.click()
      await new Promise(r => setTimeout(r, 400))
      return 'ok'
    })()`)
    const side = await ev(`(async () => ({
      heads: [...document.querySelectorAll('aside [data-sidebar-group]')].map(h => h.innerText.trim().toLowerCase()),
      saved: JSON.parse((await window.kozo.api.settings.get('appearance')).data),
    }))()`)
    const made = side.saved.navGroups?.[2]
    check('Sidebar groups: a new group, named and holding a tab, shows in the sidebar', typed === 'ok' && side.heads.join() === 'play,discover,smoke stuff' && side.saved.navGroups.length === groupsBefore + 1 && side.saved.nav.find(n => n.path === '/activity').group === made?.id, typed + ' ' + JSON.stringify({ heads: side.heads, groups: side.saved.navGroups }))
    // Right-click on a group title offers Rename and moving it.
    const menu = await ev(`(async () => {
      const h = document.querySelector('aside [data-sidebar-group]')
      h.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }))
      await new Promise(r => setTimeout(r, 300))
      const out = [...document.querySelectorAll('[role=menu] button')].map(b => b.innerText.trim())
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await new Promise(r => setTimeout(r, 200))
      return out
    })()`)
    check('Sidebar groups: right-click a title to rename or move it', menu.includes('Rename') && menu.includes('Move down') && menu.some(t => /Edit the sidebar/.test(t)), JSON.stringify(menu))
    if (made) { await ev(`document.querySelector('[data-nav-group-remove="${made.id}"]')?.click(); true`); await sleep(400) }
    const after = await ev(`(async () => JSON.parse((await window.kozo.api.settings.get('appearance')).data))()`)
    check('Sidebar groups: removing a group keeps its tabs', after.navGroups.length === 2 && after.nav.length === 8 && after.nav.find(n => n.path === '/activity').group === 'Discover', JSON.stringify(after.nav))
    await ev(`window.kozo.api.settings.set('appearance', ${JSON.stringify(lookBefore)}); location.hash = '#/'; location.reload(); true`); await sleep(2200)
  }

  if (want('narrow')) {
  // Narrow window
  win.setContentSize(1000, 720); await sleep(400)
  for (const [hash, label] of [['#/', 'Library'], ['#/plan', 'Play Plan'], ['#/finished', 'Finished'], ['#/profile', 'Profile']]) {
    await go(hash, 1200)
    const over = await ev(`(() => { const m = document.querySelector('.app-main'); return m.scrollWidth > m.clientWidth + 2 })()`)
    check(`${label} at 1000px: no sideways scroll`, !over)
  }
  win.setContentSize(1440, 900); await sleep(300)
  }

  if (want('controller')) {
  // ── Controller (the 1.5.0 bug: it stopped after a page change) ──
  win.show(); win.focus()
  await go('#/', 1200)
  await ev(`(() => {
    const pad = { connected: true, index: 0, id: 'Smoke pad', buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] }
    navigator.getGamepads = () => [pad]
    window.__pad = pad
    window.dispatchEvent(new Event('gamepadconnected'))
    window.dispatchEvent(new Event('focus'))
    return true
  })()`)
  const tap = async (i) => {
    // No synthetic focus event here: a focus event restarts polling and would
    // hide exactly the bug this section is for. Real focus is put back only if
    // something took it (KoZo ignores the pad while unfocused, by design);
    // an already focused window gets no event.
    if (!win.isFocused()) { win.focus(); await sleep(200) }
    await ev(`window.__pad.buttons[${i}].pressed = true; true`)
    await sleep(180)
    await ev(`window.__pad.buttons[${i}].pressed = false; true`)
    await sleep(700)
  }
  const hash = () => ev('location.hash')
  await tap(13)   // wakes the ring
  const h0 = await hash()
  await tap(5)    // RB
  const h1 = await hash()
  await tap(5)    // RB again: the old bug died here
  const h2 = await hash()
  check('controller: RB changes page', h1 !== h0, `${h0} -> ${h1}`)
  check('controller: still works after a page change', h2 !== h1, `${h1} -> ${h2}`)
  await tap(13)
  check('controller: ring moves on the new page', await ev(`!!document.querySelector('[data-gpfocus]')`))
  await go('#/', 1500)
  // The page and the sidebar are two areas (the maker: moving around the app was confusing; the
  // ring started on the search box, and left / right between the two lost its place).
  const ringOn = () => ev(`(() => { const f = document.querySelector('[data-gpfocus]'); return !f ? 'none' : f.closest('aside') ? 'side:' + f.getAttribute('href') : f.dataset.gameId ? 'game:' + f.dataset.gameId : 'other:' + (f.innerText || f.tagName).slice(0, 20) })()`)
  let on = await ringOn()
  if (on === 'none') { await tap(13); on = await ringOn() }
  check('controller: a page starts on its first card, not its search box', /^game:/.test(on), on)
  await tap(14)
  const sideOn = await ringOn()
  check('controller: left at the edge goes to the page you are on in the sidebar', sideOn === 'side:#/', sideOn)
  await tap(13); await tap(12); await tap(15)
  check('controller: right comes back to the same card', (await ringOn()) === on, await ringOn())
  await tap(0); await sleep(600)
  const opened = await hash()
  await tap(1); await sleep(600)
  check('controller: B from a game puts the ring back on its card', /^#\/game\//.test(opened) && (await hash()) === '#/' && (await ringOn()) === on, `${opened} -> ${await hash()} ${await ringOn()}`)
  const focusedCard = await ev(`!!document.querySelector('.app-main [data-gpnav][data-gpfocus]')`)
  check('controller: down lands on a Library card', focusedCard, await ev(`(document.querySelector('[data-gpfocus]')?.outerHTML || 'nothing focused').slice(0, 160) + ' focus=' + document.hasFocus()`))
  await tap(2)    // X
  check('controller: X opens the card menu', await ev(`!!document.querySelector('[role=menu]')`))
  await tap(1)    // B
  check('controller: B closes the menu', await ev(`!document.querySelector('[role=menu]')`))
  // Dropdowns, typing, sliders and ratings (the maker: a sort's list had no ring in it, the search
  // box brought no keyboard, and a row looked hovered with nothing on it).
  {
    const shot = async (name) => { if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, name + '.png'), (await wc.capturePage()).toPNG()) }
    const sort = () => ev(`(() => { const l = document.querySelector('[role=listbox]'); const f = document.querySelector('[data-gpfocus]'); return { open: !!l, ring: f?.textContent || f?.tagName || '', inList: !!l && !!f && l.contains(f), lit: l ? [...l.querySelectorAll('[role=option]')].filter(o => getComputedStyle(o).boxShadow !== 'none').length : 0, value: document.querySelector('.app-main button[aria-haspopup=listbox]').textContent } })()`)
    await go('#/', 800)
    // Up from the first card into the toolbar, then along it to the sort.
    await tap(12)
    for (let i = 0; i < 12 && !(await ev(`document.querySelector('[data-gpfocus]')?.getAttribute('aria-haspopup') === 'listbox'`)); i++) await tap(i < 3 ? 12 : i < 8 ? 15 : 14)
    const onSort = await ev(`document.querySelector('[data-gpfocus]')?.getAttribute('aria-haspopup') === 'listbox'`)
    const at = await hash()
    await tap(0)
    const d0 = await sort(); await shot('pad-dropdown')
    check('controller: a dropdown opens with the ring on its chosen row, one row lit', onSort && d0.inList && d0.ring === d0.value && d0.lit === 1, JSON.stringify({ onSort, d0 }))
    await tap(13)
    const d1 = await sort()
    check('controller: down stays in the dropdown', d1.inList && d1.ring !== d0.ring && d1.lit === 1, JSON.stringify(d1))
    await tap(1)
    const d2 = await sort()
    check('controller: B closes only the dropdown', !d2.open && (await hash()) === at && d2.ring === d0.value, JSON.stringify(d2))
    await tap(0); await tap(13); await tap(0)
    const d3 = await sort()
    check('controller: A picks the row, and the ring is back on the dropdown', !d3.open && d3.value === d1.ring && d3.ring === d1.ring, JSON.stringify([d1, d3]))

    const kb = () => ev(`(() => { const p = document.querySelector('[data-osk-panel]'); const f = document.querySelector('[data-gpfocus]'); return { open: !!p, inside: !!p && !!f && p.contains(f), ring: f?.textContent || f?.placeholder || '', box: document.querySelector('.app-main input[aria-label="Search games"]')?.value, cards: document.querySelectorAll('.app-main [data-game-id]').length } })()`)
    const all = (await kb()).cards
    await tap(3)
    const k0 = await kb()
    check('controller: Y on the search opens the keyboard', k0.open && k0.inside, JSON.stringify(k0))
    await tap(0); await tap(15); await tap(0)
    const k1 = await kb(); await shot('pad-keyboard')
    check('controller: the keys type, and the page filters behind them', k1.box === 'qw' && k1.cards < all, JSON.stringify([all, k1]))
    await tap(2); await tap(3); await tap(4); await tap(0)
    const k2 = await kb()
    check('controller: X deletes, Y is a space, LB is capitals', k2.box === 'q W', JSON.stringify(k2))
    await tap(2); await tap(2); await tap(2); await tap(1)
    const k3 = await kb()
    check('controller: B closes the keyboard, and the ring is on the box', !k3.open && k3.box === '' && k3.cards === all && /search/i.test(k3.ring) && (await hash()) === at, JSON.stringify(k3))
    await tap(0)
    check('controller: A on the search box opens the keyboard too', (await kb()).open)
    await tap(1)

    // Along the toolbar to the card size slider.
    for (let i = 0; i < 9 && !(await ev(`!!document.querySelector('[data-card-size][data-gpfocus]')`)); i++) await tap(15)
    const size = () => ev(`({ on: !!document.querySelector('[data-card-size][data-gpfocus]'), v: Number(document.querySelector('[data-card-size]').value) })`)
    const s0 = await size()
    await tap(0); await tap(14); await tap(14)
    const s1 = await size()
    await tap(15); await tap(15); await tap(1)
    const s2 = await size(), sAt = await hash()
    await tap(14)
    const s3 = await size()
    check('controller: A takes a slider, left and right move it, B lets it go', s0.on && s1.v < s0.v && s2.on && s2.v > s1.v && sAt === at && s3.v === s2.v && !s3.on, JSON.stringify([s0, s1, s2, s3]))

    await ev(`window.dispatchEvent(new Event('kozo:quick-search')); true`); await sleep(400)
    await tap(0)
    const q0 = await kb()
    await tap(1); await sleep(200)
    const q1 = await ev(`!!document.querySelector('[aria-label="Quick search"]')`)
    await tap(1)
    check('controller: Quick search types with the keyboard, and B closes one, then the other', q0.open && q1 && !(await ev(`!!document.querySelector('[aria-label="Quick search"]')`)), JSON.stringify([q0, q1]))

    // A on a score gives that score (it always gave 1: a controller's press has no place on the bar).
    wc.send('game:finished', { id: Number(on.slice(5)), name: 'Smoke rating' }); await sleep(600)
    const scoreAt = () => ev(`document.querySelector('[data-gpfocus][role=radio]')?.textContent || ''`)
    for (let i = 0; i < 6 && !(await scoreAt()); i++) await tap(13)
    for (let i = 0; i < 3; i++) await tap(15)
    const aimed = await scoreAt()
    await tap(0); await shot('pad-rating')
    const given = await ev(`document.querySelector('[role=radio][aria-checked=true]')?.textContent || ''`)
    await tap(1)
    check('controller: rating a game gives the score under the ring', Number(aimed) > 1 && given === aimed, `${aimed} gave ${given}`)

    // Nothing under a resting mouse looks hovered while the controller is used.
    check('controller: a resting mouse hovers nothing', await ev(`document.elementFromPoint(400, 400) === document.documentElement`))
  }
  // Big Picture: the first press moved twice, B lost your place, and B in a search left it.
  {
    const bpDb = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const was = bpDb.prepare('SELECT id, is_installed, last_played_at FROM games').all()
    // Every game on the first shelf: after the parts before this one it held a single game, and
    // Right rightly stops at a row's end (2.0.0's first run on GitHub failed on it).
    bpDb.prepare("UPDATE games SET is_installed = 1, last_played_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-' || id || ' minutes')").run()
    await go('#/big', 2500)
    let first = await ringOn()
    if (first === 'none') { await tap(13); first = await ringOn() }
    const lead = await ev(`'game:' + document.querySelector('[data-bigpicture-root] [data-gprow] [data-game-id]')?.dataset.gameId`)
    check('controller: Big Picture starts on its first game', first === lead, `${first} first ${lead}`)
    await tap(15)
    const second = await ringOn()
    await tap(0); await sleep(500)
    const inGame = await hash()
    await tap(1); await sleep(500)
    check('controller: B from a game in Big Picture goes back to its card', second !== first && /game=/.test(inGame) && (await ringOn()) === second, `${first}, ${second} -> ${inGame} -> ${await ringOn()}`)
    await tap(3); await sleep(400)
    const typing = await ev(`!!document.querySelector('[role=dialog][aria-label="Keyboard"]')`)
    await tap(1); await tap(1); await sleep(500)
    const view = await ev(`document.querySelector('[data-bigpicture-root]')?.dataset.bpView || 'left'`)
    check('controller: B out of a search stays in Big Picture', typing && view === 'home', `keyboard ${typing}, then ${view}`)
    for (const g of was) bpDb.prepare('UPDATE games SET is_installed = ? WHERE id = ?').run(g.is_installed, g.id)
    await go('#/', 1500)
  }
  // Hold B: back to the game (the maker: opened KoZo over a game and couldn't get back
  // without Alt+Tab or the mouse). A tap still goes back, on release.
  {
    await go('#/game-list', 1200)
    await go('#/statistics', 1200)
    await tap(13)
    const before = await hash()
    await tap(1)
    const afterTap = await hash()
    check('controller: a B tap still goes back a page', afterTap !== before && !win.isMinimized(), `${before} -> ${afterTap}`)
    const hints = await ev(`document.querySelector('[aria-label="Controller buttons"]')?.textContent || ''`)
    check('controller: the hint bar tells about holding B', /hold for game/i.test(hints), hints)
    if (!win.isFocused()) { win.focus(); await sleep(200) }
    await go("#/game-list", 1200); await go("#/statistics", 1200)
    const held0 = await hash()
    await ev(`window.__pad.buttons[1].pressed = true; true`)
    await sleep(1100)
    const minimized = win.isMinimized()
    const held1 = await hash()
    await ev(`window.__pad.buttons[1].pressed = false; true`)
    check('controller: holding B minimizes KoZo so the game is in front', minimized)
    check('controller: holding B never goes back a page first', held0 === held1, `${held0} -> ${held1}`)
    // Every mouse and key event from here on, for the checks below to name what switched the controller off.
    await ev(`window.__input = []; for (const t of ['mousemove', 'mousedown', 'keydown']) addEventListener(t, e => { if (e.isTrusted) window.__input.push(t === 'mousemove' ? [t, e.movementX, e.movementY] : [t]) }, true); true`)
    win.restore(); win.show(); win.focus(); await sleep(600)
    // The same from the controller helper (desktopProbe BACK), which sees the pad even when
    // the page doesn't: it minimizes too, and says so in the log.
    {
      const cw = require(path.join(root, 'electron', 'services', 'controllerWake.js'))
      const ok = cw.backToGame()
      await sleep(400)
      const logDir = path.join(tmp, 'logs')
      let logged = false
      try { logged = fs.readdirSync(logDir).some(f => /controller: B held, back to the game/.test(fs.readFileSync(path.join(logDir, f), 'utf8'))) } catch {}
      check("controller: the helper's B hold minimizes KoZo", ok && win.isMinimized())
      check('controller: and writes it in the log', logged)
      win.restore(); win.show(); win.focus(); await sleep(600)
    }
    await ev(`window.dispatchEvent(new Event('focus')); true`)
    await sleep(300)
    await go("#/game-list", 1200); await go("#/statistics", 1200)
    // The window came back under a still cursor: Windows sends mousemoves that don't move
    // (seen here: two at the same spot, movement 0). They must not turn the controller off;
    // they did, and the next press only woke the ring (1.16.0's release build failed on it).
    check('controller: a window shown again stays in controller mode', await ev(`document.documentElement.hasAttribute('data-gamepad')`), 'input since the hold: ' + JSON.stringify(await ev('window.__input')))
    const back0 = await hash()
    const stateOf = () => ev(`({ vis: document.visibilityState, docFocus: document.hasFocus(), active: document.documentElement.hasAttribute('data-gamepad'), ring: !!document.querySelector('[data-gpfocus]'), polls: window.__polls || 0, idx: window.history.state && window.history.state.idx })`)
    await ev(`(() => { window.__polls = 0; const g = navigator.getGamepads; navigator.getGamepads = () => { window.__polls++; return g() }; return true })()`)
    const stB = { ...(await stateOf()), winFocus: win.isFocused(), min: win.isMinimized() }
    await tap(1)
    const stA = { ...(await stateOf()), winFocus: win.isFocused(), min: win.isMinimized() }
    check('controller: back in KoZo, the released B does nothing extra and B works again', (await hash()) !== back0 && !win.isMinimized(), `${back0} -> ${await hash()} before ${JSON.stringify(stB)} after ${JSON.stringify(stA)}`)
    // A mouse that really moves still hands KoZo back to the mouse.
    for (const [x, y] of [[300, 300], [360, 340], [420, 380]]) { wc.sendInputEvent({ type: 'mouseMove', x, y }); await sleep(60) }
    await sleep(200)
    check('controller: moving the mouse still turns the controller ring off', !(await ev(`document.documentElement.hasAttribute('data-gamepad')`)))
  }
  }

  if (want('pick')) {
  // ── Pick for me ──
  {
    const before = errors.length
    await go('#/game-list', 1500)
    await ev(`[...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === 'Pick for me' || /Pick for me/.test(b.innerText))?.click(); true`)
    await sleep(2500)
    const txt = await ev(`document.querySelector('[role=dialog]')?.innerText || ''`)
    check('Pick for me: picks a game', /Smoke (Alpha|Beta|Gamma)/.test(txt), txt.slice(0, 120))
    check('Pick for me: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
    await escape()
  }
  }

  if (want('big')) {
  // ── Big Picture ──
  {
    const before = errors.length
    // One game with wide art, for the banner behind the posters.
    const bpDb = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const bpGame = bpDb.prepare('SELECT id FROM games WHERE is_archived = 0 AND is_hidden = 0 ORDER BY id LIMIT 1').get().id
    // The test games' folders are made up, so KoZo calls them uninstalled, and Big Picture's Home
    // shows only installed ones: installed for this part, with the check that would undo it held.
    const bpCheck = require(path.join(root, 'electron', 'services', 'installCheck.js')), bpReal = { reconcile: bpCheck.reconcile, recheckMissing: bpCheck.recheckMissing }
    bpCheck.reconcile = async () => ({ checked: 0 }); bpCheck.recheckMissing = async () => ({ found: 0, moved: 0 })
    const bpWas = bpDb.prepare('SELECT id, is_installed, banner_local_path FROM games').all()
    bpDb.prepare('UPDATE games SET is_installed = 1').run()
    const bpArt = path.join(app.getPath('userData'), 'banners', 'smoke-wide.png')
    fs.mkdirSync(path.dirname(bpArt), { recursive: true })
    fs.writeFileSync(bpArt, require('electron').nativeImage.createFromBitmap(Buffer.alloc(320 * 100 * 4, 180), { width: 320, height: 100 }).toPNG())
    bpDb.prepare('UPDATE games SET hero_local_path = ? WHERE id = ?').run(bpArt, bpGame)
    // Covers for every row: the shelf below loads and decodes its first cards before the slide.
    const bpCover = path.join(app.getPath('userData'), 'banners', 'smoke-cover.png')
    fs.writeFileSync(bpCover, require('electron').nativeImage.createFromBitmap(Buffer.alloc(100 * 150 * 4, 200), { width: 100, height: 150 }).toPNG())
    bpDb.prepare('UPDATE games SET banner_local_path = ?').run(bpCover)
    await go('#/big', 2000)
    check('Big Picture: opens without the sidebar', await ev(`!!document.querySelector('[data-bigpicture-root]') && !document.querySelector('aside')`))
    check('Big Picture: full screen', win.isFullScreen())
    check('Big Picture: shows the games', await ev(`document.querySelectorAll('[data-bigpicture-root] [data-game-id]').length >= 3`))
    const bpLook = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = document.querySelector('[data-bigpicture-root]'), main = root.querySelector('main')
      const play = !!root.querySelector('[data-bp-play]'), wide = main.scrollWidth > main.clientWidth + 1
      // Home: the rows move under the banner, which stays (a player's ask).
      const area = root.querySelector('[data-gparea]'), name = () => Math.round(root.querySelector('h1').getBoundingClientRect().top)
      // The test library's few games share one line, so there is nothing to scroll: give each row its own.
      const rows = [...area.querySelectorAll('[data-gprow]')], lines = new Set(rows.map(r => r.offsetTop)).size
      rows.forEach(r => { r.style.flexBasis = '100%' }); await wait(100)
      const before = name(); area.scrollTo(0, 400); await wait(600)
      const last = [...area.querySelectorAll('[data-gprow]')].at(-1)
      const down = { at: area.scrollTop, main: main.scrollTop, stays: name() === before, bar: root.hasAttribute('data-bp-moved'), moved: root.hasAttribute('data-bp-rows-moved'), fits: last.getBoundingClientRect().height >= last.querySelector('[data-gpnav]').offsetHeight }
      area.scrollTo(0, 0); await wait(600); rows.forEach(r => { r.style.flexBasis = '' })
      return { rows: rows.length, lines, play, wide, down, up: !root.hasAttribute('data-bp-rows-moved') }
    })()`)
    check('Big Picture: Play beside the name, nothing sideways', bpLook.play && !bpLook.wide, JSON.stringify(bpLook))
    check('Big Picture: the banner stays while the rows move under it', bpLook.down.at > 50 && bpLook.down.main === 0 && bpLook.down.stays && bpLook.down.moved && !bpLook.down.bar && bpLook.up, JSON.stringify(bpLook))
    // Down to the next shelf slides the rows up; it jumped when Windows' "Show animations"
    // was off, because native smooth scrolling follows Windows and not KoZo's own setting.
    const bpSlide = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = document.querySelector('[data-bigpicture-root]')
      const area = root.querySelector('[data-gparea]')
      const rows = [...area.querySelectorAll('[data-gprow]')]
      const names = [...root.querySelectorAll('button[aria-pressed]')]
      if (rows.length < 2 || !names[1]) return { rows: rows.length, names: names.length }
      area.scrollTop = 0
      await wait(80)
      const from = area.scrollTop, to = rows[1].offsetTop
      names[1].click()
      const seen = []
      const t0 = performance.now()
      await new Promise(res => {
        const tick = () => {
          seen.push(Math.round(area.scrollTop))
          if (performance.now() - t0 < 750) requestAnimationFrame(tick)
          else res()
        }
        requestAnimationFrame(tick)
      })
      return { rows: rows.length, names: names.length, from, to, seen, end: Math.round(area.scrollTop) }
    })()`)
    const bpSlideMids = [...new Set((bpSlide.seen || []).filter(v => v > bpSlide.from + 1 && v < bpSlide.to - 1))]
    check('Big Picture: the next shelf slides into view', bpSlide.to > bpSlide.from && bpSlideMids.length >= 2 && Math.abs(bpSlide.end - bpSlide.to) <= 2, JSON.stringify({ ...bpSlide, seen: (bpSlide.seen || []).slice(0, 12) }))
    // The shelf below is inside a clipped scroller, so loading="lazy" only started fetching it
    // during the slide (covers popped in) and a resting mouse fired mouseenter for every card
    // that passed under it, swapping the banner and its art mid-slide.
    const bpCalm = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = document.querySelector('[data-bigpicture-root]')
      const area = root.querySelector('[data-gparea]')
      const rows = [...area.querySelectorAll('[data-gprow]')]
      const names = [...root.querySelectorAll('button[aria-pressed]')]
      const hero = () => root.querySelector('h1')?.textContent || ''
      area.scrollTop = 0
      await wait(150)
      const below = [...(rows[1]?.querySelectorAll('[data-game-id] img') || [])].slice(0, 3)
      const ready = below.length > 0 && below.every(i => i.loading === 'eager' && i.complete && i.naturalWidth > 0)
      const before = hero()
      const target = [...(rows[1]?.querySelectorAll('[data-game-id]') || [])].find(c => c.querySelector('button')?.title !== before)
      names[1]?.click()
      await wait(40)
      const scrolling = root.hasAttribute('data-bp-scrolling')
      target?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      await wait(30)
      const during = hero()
      await wait(750)
      const after = hero()
      const settled = !root.hasAttribute('data-bp-scrolling')
      target?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      await wait(60)
      const hovered = hero()
      return { ready, scrolling, settled, before, during, after, hovered, target: target?.querySelector('button')?.title || null }
    })()`)
    check('Big Picture: the next shelf is loaded before it slides in', bpCalm.ready, JSON.stringify(bpCalm))
    check('Big Picture: a resting mouse does not switch the banner mid-slide, then does once the rows rest', bpCalm.scrolling && bpCalm.settled && bpCalm.during === bpCalm.before && bpCalm.after === bpCalm.before && !!bpCalm.target && bpCalm.hovered === bpCalm.target, JSON.stringify(bpCalm))
    // Pointing at a game in the Library tab: its banner comes up and stays. It faded in to full and
    // then vanished, leaving the blurred copy (the maker: "after a moment turn into a blur").
    const bpBanner = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = document.querySelector('[data-bigpicture-root]')
      const tab = (t) => [...root.querySelectorAll('nav button')].find(b => b.textContent.trim() === t)?.click()
      tab('Library'); await wait(900)
      const cards = [...root.querySelectorAll('[data-game-id]')]
      const at = (c) => c?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      at(cards.find(c => c.dataset.gameId !== '${bpGame}')); await wait(300); at(cards.find(c => c.dataset.gameId === '${bpGame}'))
      const seen = []
      for (let i = 0; i < 24; i++) { await wait(50); const b = root.querySelector('[class*=backdropImg]'); if (b) seen.push(+getComputedStyle(b).opacity) }
      const covers = [...root.querySelectorAll('[data-game-id] img')].every(i => i.decoding === 'sync')
      tab('Home'); await wait(700)
      return { peak: Math.max(...seen), end: seen.at(-1), covers }
    })()`)
    check('Big Picture: the banner of the game you point at stays', bpBanner.end > 0.2 && bpBanner.peak <= bpBanner.end + 0.02, JSON.stringify(bpBanner))
    check('Big Picture: covers are decoded with the page, never later', bpBanner.covers)
    // New art for the game on screen: the old picture goes at once, never old and then new.
    const bpArt2 = path.join(path.dirname(bpArt), 'smoke-wide-2.png')
    fs.copyFileSync(bpArt, bpArt2)
    await ev(`(() => { const root = document.querySelector('[data-bigpicture-root]'), src = () => [...root.querySelectorAll('[class*=backdropImg], [class*=backdropSoft]')].map(i => i.getAttribute('src')).join(); window.__bpEls = [...root.querySelectorAll('[class*=backdrop] img, img[class*=backdrop]')]; window.__bpSrc = src(); return true })()`)
    bpDb.prepare('UPDATE games SET hero_local_path = ?, banner_rev = COALESCE(banner_rev, 0) + 1 WHERE id = ?').run(bpArt2, bpGame)
    win.webContents.send('game:updated', bpGame); await sleep(900)
    const bpNew = await ev(`(() => { const now = [...document.querySelectorAll('[data-bigpicture-root] img[class*=backdrop]')]; return { was: window.__bpSrc.includes('smoke-wide.png'), now: now.length > 0 && now.every(i => i.src.includes('smoke-wide-2')), fresh: now.every(i => !window.__bpEls.includes(i)) } })()`)
    check('Big Picture: new art replaces the old at once', bpNew.was && bpNew.now && bpNew.fresh, JSON.stringify(bpNew))
    bpDb.prepare('UPDATE games SET hero_local_path = NULL WHERE id = ?').run(bpGame)
    // An uninstalled game is never on Home or Up next and has no Play anywhere; the Library opens on
    // Installed and shows it under All, marked.
    bpDb.prepare('UPDATE games SET is_installed = 0 WHERE id = ?').run(bpGame)
    win.webContents.send('game:updated', bpGame); await sleep(900)
    const bpAway = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = () => document.querySelector('[data-bigpicture-root]'), card = () => root().querySelector('[data-game-id="${bpGame}"]')
      const press = (t, sel = 'nav button') => [...root().querySelectorAll(sel)].find(b => b.textContent.trim() === t)?.click()
      const home = !!card()
      press('Up next'); await wait(500); const next = !!card()
      press('Library'); await wait(500); const installed = { there: !!card(), others: root().querySelectorAll('[data-game-id]').length }
      press('All', 'main button'); await wait(400); const all = card()?.innerText || ''
      card()?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); await wait(100)
      card()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 })); await wait(300)
      const menu = document.querySelector('[role=menu]')?.innerText || ''
      document.querySelector('[role=menu]')?.parentElement?.click(); await wait(300)
      press('Home'); await wait(500)
      const hero = root().querySelector('h1')?.textContent
      location.hash = '#/big?game=${bpGame}'; await wait(900)
      const screen = { play: !!root().querySelector('[data-bp-play]'), note: !!root().querySelector('[data-bp-away]'), name: root().querySelector('h1')?.textContent }
      history.back(); await wait(700); press('Library'); await wait(300); press('Installed', 'main button'); await wait(200); press('Home'); await wait(400)
      return { home, next, installed, all, menu, hero, screen }
    })()`)
    check('Big Picture: an uninstalled game is not on Home, Up next or Installed', !bpAway.home && !bpAway.next && !bpAway.installed.there && bpAway.installed.others > 0 && bpAway.hero !== bpAway.screen.name, JSON.stringify(bpAway))
    check('Big Picture: under All it says Not installed and has no Play', /Not installed/.test(bpAway.all) && /Open/.test(bpAway.menu) && !/(^|\n)Play(\n|$)/.test(bpAway.menu) && !bpAway.screen.play && bpAway.screen.note, JSON.stringify(bpAway))
    bpDb.prepare('UPDATE games SET is_installed = 1 WHERE id = ?').run(bpGame)
    win.webContents.send('game:updated', bpGame); await sleep(700)
    // Customize: the drawer changes the look at once, Escape closes only the drawer,
    // and "Back to the usual look" restores it.
    const custom = await ev(`(async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms))
      const root = () => document.querySelector('[data-bigpicture-root]')
      const pick = (t) => [...document.querySelectorAll('[data-bp-customize] button')].find(b => b.textContent.trim() === t)?.click()
      document.querySelector('[data-bp-customize-btn]')?.click(); await wait(500)
      const opened = !!document.querySelector('[data-bp-customize]')
      pick('Grid'); pick('Wide'); pick('PlayStation'); pick('Clear'); await wait(400)
      const changed = { bar: root()?.dataset.bpBar, layout: root()?.dataset.bpLayout, shape: root()?.dataset.bpShape, glyphs: document.documentElement.dataset.padGlyphs, grid: !!root()?.querySelector('[class*=grid_] [data-game-id]') }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(500)
      const closedOnly = !document.querySelector('[data-bp-customize]') && !!root()
      document.querySelector('[data-bp-customize-btn]')?.click(); await wait(400)
      ;[...document.querySelectorAll('[data-bp-customize] button')].find(b => /usual look/.test(b.textContent))?.click(); await wait(400)
      const reset = { bar: root()?.dataset.bpBar, layout: root()?.dataset.bpLayout, shape: root()?.dataset.bpShape, glyphs: document.documentElement.dataset.padGlyphs || null }
      document.querySelector('[data-bp-customize] button[aria-label="Close"]')?.click(); await wait(300)
      return { opened, changed, closedOnly, reset }
    })()`)
    check('Big Picture: Customize changes the look at once', custom.opened && custom.changed.layout === 'grid' && custom.changed.bar === 'clear' && custom.changed.shape === 'wide' && custom.changed.glyphs === 'playstation' && custom.changed.grid, JSON.stringify(custom))
    check('Big Picture: Escape closes only the Customize panel', custom.closedOnly, JSON.stringify(custom))
    check('Big Picture: back to the usual look', custom.reset.layout === 'spotlight' && custom.reset.bar === 'shaded' && custom.reset.shape === 'tall' && custom.reset.glyphs === null, JSON.stringify(custom))
    await escape(); await sleep(1200)
    check('Big Picture: Escape leaves', await ev(`!document.querySelector('[data-bigpicture-root]')`))
    check('Big Picture: back to a window', !win.isFullScreen())
    for (const g of bpWas) bpDb.prepare('UPDATE games SET is_installed = ?, banner_local_path = ? WHERE id = ?').run(g.is_installed, g.banner_local_path, g.id)
    Object.assign(bpCheck, bpReal)
    check('Big Picture: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))

    // ── Overlay: its own small page, up before the toast, and toasts still show ──
    const ow = require(path.join(root, 'electron', 'overlayWindow.js'))
    ow.warm({ show: true })
    const owin = ow.getWindow()
    const overlayErrors = []
    owin.webContents.on('console-message', (e) => { if (e.level === 'error') overlayErrors.push(String(e.message).slice(0, 200)) })
    for (let i = 0; i < 80 && (owin.webContents.isLoading() || !owin.isVisible()); i++) await sleep(100)
    check('overlay: loads its own page', /overlay\.html/.test(owin.webContents.getURL()), owin.webContents.getURL())
    check('overlay: on screen before any toast', owin.isVisible())
    ow.sendAchievements({ gameId: 0, gameName: 'Smoke Alpha', achievements: [{ display_name: 'Smoke unlock', description: 'A test', icon_url: null, xp: 25 }] })
    ow.sendSessionStarted({ gameId: 0, gameName: 'Smoke Beta', artPath: null, artUrl: null })
    await sleep(700)
    const shown = await owin.webContents.executeJavaScript('document.body.innerText', true)
    check('overlay: achievement toast shows', /Smoke unlock/.test(shown) && /\+25 XP/.test(shown), shown.slice(0, 120))
    check('overlay: session toast shows', /Smoke Beta/.test(shown), shown.slice(0, 120))
    ow.sendBreakReminder({ gameName: 'Smoke Break', playedSec: 7200, artPath: null, artUrl: null })
    ow.sendPriceFlash({ games: [{ name: 'Smoke Price', artUrl: null, priceText: '$4.99', targetText: '$5.00' }] })
    await sleep(500)
    const shown2 = await owin.webContents.executeJavaScript('document.body.innerText', true)
    check('overlay: break reminder shows', /Time for a break/i.test(shown2) && /Smoke Break/.test(shown2) && /2h 0m/.test(shown2), shown2.slice(0, 160))
    check('overlay: price alert shows', /At your price/i.test(shown2) && /Smoke Price/.test(shown2) && /\$4\.99/.test(shown2), shown2.slice(0, 160))
    const look = await owin.webContents.executeJavaScript(`(() => {
      const css = (el) => el ? getComputedStyle(el) : null
      const bar = [...document.querySelectorAll('div')].find(d => /progressFill/.test(d.className))
      const t = [...document.querySelectorAll('div')].find(d => /_toast_|toast/.test(d.className) && getComputedStyle(d).borderRadius === '8px')
      return { font: css(t)?.fontFamily || '', name: css([...document.querySelectorAll('div')].find(d => /toastName/.test(d.className)))?.fontFamily || '',
               a: getComputedStyle(document.documentElement).getPropertyValue('--a').trim(), barAnim: css(bar)?.animationName || 'none',
               body: getComputedStyle(document.body).backgroundColor }
    })()`, true)
    check('overlay: keeps its font', /DM Sans/.test(look.name), look.name)
    check('overlay: has the design tokens', look.a.length > 0, JSON.stringify(look))
    check('overlay: stays see-through', /rgba\(0, 0, 0, 0\)|transparent/.test(look.body), look.body)
    check('overlay: timer bar animates', look.barAnim !== 'none', look.barAnim)
    check('overlay: no errors', overlayErrors.length === 0, overlayErrors.join(' | '))

  }
  }

  // A game played with no launcher, then bought and installed on Steam: the same entry
  // becomes the Steam copy, keeping its hours, sessions and achievements, and its saves
  // are offered into Steam's own folder. Steam is a throwaway folder here.
  if (want('steamcopy')) {
    const before = errors.length
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const ssw = require(path.join(root, 'electron', 'services', 'steamStatsWatcher.js'))
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const realPath = ssw.getSteamPath, wasId = settings.getSetting('steam_user_id')
    const fake = require('./lib/tempDir').tempDir('kozo-steamcopy-')
    const steamRoot = path.join(fake, 'Steam'), oldDir = path.join(fake, 'Games', 'Smoke Bought')
    const steamGame = path.join(steamRoot, 'steamapps', 'common', 'Smoke Bought')
    fs.mkdirSync(path.join(steamRoot, 'steamapps'), { recursive: true })
    fs.writeFileSync(path.join(steamRoot, 'steamapps', 'appmanifest_9200001.acf'), '"AppState"\n{\n\t"appid"\t\t"9200001"\n\t"installdir"\t\t"Smoke Bought"\n}\n')
    for (const d of [steamGame, oldDir]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'SmokeBought.exe'), 'MZ') }
    ssw.getSteamPath = () => steamRoot
    settings.setSetting('steam_user_id', '76561197960265729')   // account 1, made up
    const g = db.prepare("INSERT INTO games (name, exe_name, install_path, source, is_cracked, is_installed, steam_app_id, total_playtime_seconds) VALUES ('Smoke Bought', 'SmokeBought.exe', ?, 'cracked', 1, 1, 9200001, 7200)").run(oldDir).lastInsertRowid
    db.prepare("INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, '2026-11-01T10:00:00Z', '2026-11-01T12:00:00Z', 7200)").run(g)
    const ach = db.prepare("INSERT INTO achievements (game_id, steam_api_name, display_name) VALUES (?, 'SMOKE_EARNED', 'Smoke Earned')").run(g).lastInsertRowid
    db.prepare("INSERT INTO achievement_unlocks (achievement_id, unlocked_at, source) VALUES (?, '2026-11-01T11:00:00Z', 'crack')").run(ach)
    try {
      const offer = await ev(`window.kozo.api.games.steamCopy(${g})`)
      check('Steam copy: installed on Steam, the switch is offered', offer?.ok && offer.data?.steamDir?.toLowerCase() === steamGame.toLowerCase(), JSON.stringify(offer))
      await go(`#/game/${g}`, 1800)
      check('Steam copy: the game page says so', /You have this game on Steam now/.test(await ev(`document.querySelector('[data-steam-copy-note]')?.innerText || ''`)))
      await ev(`[...document.querySelectorAll('[data-steam-copy-note] button')].find(b => /Switch to Steam/.test(b.innerText))?.click(); true`)
      await sleep(1500)
      const after = db.prepare('SELECT is_cracked, source, install_path, exe_name, total_playtime_seconds FROM games WHERE id = ?').get(g)
      check('Steam copy: the same entry is the Steam copy now', after.is_cracked === 0 && after.source === 'steam' && after.install_path.toLowerCase() === steamGame.toLowerCase() && after.exe_name === 'SmokeBought.exe', JSON.stringify(after))
      check('Steam copy: hours and sessions stay', after.total_playtime_seconds === 7200 && db.prepare('SELECT COUNT(*) c FROM sessions WHERE game_id = ?').get(g).c === 1)
      check('Steam copy: achievements earned before stay unlocked', !!db.prepare('SELECT 1 FROM achievement_unlocks WHERE achievement_id = ?').get(ach))
      check('Steam copy: the note is gone and it says what happened', !(await ev(`!!document.querySelector('[data-steam-copy-note]')`)) && /This is your Steam copy now/.test(await ev(`document.body.innerText`)))
      const cs = require(path.join(root, 'electron', 'services', 'crackSaves.js'))
      const target = cs.currentCloudFolder(db.prepare('SELECT * FROM games WHERE id = ?').get(g))
      check("Steam copy: its saves go to Steam's own folder", target === path.join(steamRoot, 'userdata', '1', '9200001', 'remote'), target)
      // Play goes through Steam: started directly, Halls of Torment said it could not
      // connect to Steam. Steam's opener is faked, so nothing starts.
      const { shell } = require('electron'), realOpen = shell.openExternal
      let opened = null
      shell.openExternal = async (u) => { opened = u }
      try { await ev(`window.kozo.api.games.launch(${g})`) } finally { shell.openExternal = realOpen }
      check('Steam copy: Play starts it through Steam', opened === 'steam://run/9200001', String(opened))
      check('Steam copy: never says crack', !/\bcrack/i.test(await ev(`document.querySelector('.app-main').innerText`)))
      await escape()
    } finally {
      ssw.getSteamPath = realPath
      settings.setSetting('steam_user_id', wasId || '')
      db.prepare('DELETE FROM games WHERE id = ?').run(g)
      try { fs.rmSync(fake, { recursive: true, force: true }) } catch {}
    }
    check('Steam copy: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }

  if (want('playthrough')) {
  // ── A second playthrough, and XP (the maker: "if I want to play a game a second time") ──
  {
    const xpSvc = require(path.join(root, 'electron', 'services', 'xp.js'))
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const gid = seeded[2]   // Smoke Gamma, finished in the seed
    const xp0 = xpSvc.computeXp()
    await go('#/game/' + gid, 2000)
    await ev(`document.querySelector('button[title="Game options"]')?.click(); true`); await sleep(300)
    check('playthrough: the game menu offers a new playthrough', await ev(`!!document.querySelector('[data-new-playthrough]')`))
    await ev(`document.querySelector('[data-new-playthrough]')?.click(); true`); await sleep(400)
    const asked = await ev(`[...document.querySelectorAll('[role=dialog] button')].map(b => b.innerText.trim()).join('|')`)
    check('playthrough: it asks first, naming playthrough 2', /Start playthrough 2/.test(asked), asked)
    check('playthrough: the first time it asks which time this is', await ev(`/2nd/.test(document.querySelector('[data-replay-number]')?.innerText || '')`))
    await ev(`[...document.querySelectorAll('[role=dialog] button')].find(b => /Start playthrough 2/.test(b.innerText))?.click(); true`); await sleep(1200)
    const g1 = db.prepare('SELECT completion_status FROM games WHERE id = ?').get(gid)
    const pts = db.prepare('SELECT number, finished_at FROM playthroughs WHERE game_id = ? ORDER BY number').all(gid)
    check('playthrough: the game is Playing again, with playthrough 1 kept as finished', g1.completion_status === 'playing' && pts.length === 2 && !!pts[0].finished_at && !pts[1].finished_at, JSON.stringify({ g1, pts }))
    check('playthrough: starting one changes no XP (the first finish still counts)', xpSvc.computeXp().totalXp === xp0.totalXp, xp0.totalXp + ' vs ' + xpSvc.computeXp().totalXp)
    check('playthrough: Undo is offered', await ev(`!!document.querySelector('[data-undo-bar]')`))
    check('playthrough: the page lists both playthroughs', /Playthrough 2[\s\S]*Playthrough 1/.test(await ev(`document.querySelector('[data-playthroughs]')?.innerText || ''`)))
    // A note on a run (the maker: "Shura ending").
    await ev(`document.querySelector('[data-pt-note-add="1"]')?.click(); true`); await sleep(300)
    await ev(`(() => { const i = document.querySelector('[data-pt-note-input="1"]'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'Shura ending'); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true })()`); await sleep(700)
    check('playthrough: a note is saved and shown', db.prepare('SELECT note FROM playthroughs WHERE game_id = ? AND number = 1').get(gid)?.note === 'Shura ending' && /Shura ending/.test(await ev(`document.querySelector('[data-playthroughs]')?.innerText || ''`)))
    // An hour and a half of play in it, then Finished: the Finished XP once more.
    const st = Date.now() + 60000
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, 5400)').run(gid, new Date(st).toISOString(), new Date(st + 5400e3).toISOString())
    await ev(`window.kozo.api.games.update(${gid}, { completion_status: 'finished' }).then(() => true)`); await sleep(600)
    await escape()   // the "rate it" window
    const xp1 = xpSvc.computeXp()
    check('playthrough: finishing it again earns the Finished XP again', xp1.replayCount === 1 && xp1.breakdown.finished - xp0.breakdown.finished === 250, JSON.stringify({ replays: xp1.replayCount, finishedXp: [xp0.breakdown.finished, xp1.breakdown.finished] }))
    check('playthrough: Recent XP shows it', xpSvc.xpHistory(50).some(e => e.type === 'replay' && e.detail === 2))
    // A third by mistake: Undo puts it all back.
    await go('#/game/' + gid, 1500)
    await ev(`document.querySelector('button[title="Game options"]')?.click(); true`); await sleep(300)
    await ev(`document.querySelector('[data-new-playthrough]')?.click(); true`); await sleep(400)
    await ev(`[...document.querySelectorAll('[role=dialog] button')].find(b => /Start playthrough 3/.test(b.innerText))?.click(); true`); await sleep(1200)
    await ev(`[...document.querySelectorAll('[data-undo-bar] button')].find(b => /Undo/.test(b.innerText))?.click(); true`); await sleep(1200)
    const g2 = db.prepare('SELECT completion_status FROM games WHERE id = ?').get(gid)
    check('playthrough: Undo takes a mistaken one back', g2.completion_status === 'finished' && db.prepare('SELECT COUNT(*) c FROM playthroughs WHERE game_id = ?').get(gid).c === 2 && xpSvc.computeXp().totalXp === xp1.totalXp, JSON.stringify(g2))
    // How XP works, from the same rules.
    await go('#/profile', 2000)
    await ev(`document.querySelector('[data-xp-how]')?.click(); true`); await sleep(500)
    const guide = await ev(`document.querySelector('[data-xp-guide]')?.innerText || ''`)
    check('playthrough: Profile explains every way to earn XP', /Ultra Rare\s*500/i.test(guide) && /new playthrough/i.test(guide) && /Milestones/i.test(guide), guide.slice(0, 200))
    await escape()
    // Rarity XP and the 100% bonus live in How XP works (checked above); the card keeps five sources.
    check('playthrough: Profile level card shows five XP sources, no rarity row', await ev(`!document.querySelector('[data-xp-rarity]') && document.querySelectorAll('[data-xp-sources] > *').length === 5`))
    // Played twice before KoZo, never in it (the maker's Sekiro): this is the 3rd time.
    const sek = await ev(`window.kozo.api.games.add({ name: 'Smoke Sekiro', exe_name: 'sekiro.exe', install_path: 'C:\\\\SmokeGames\\\\Sekiro', source: 'manual' }).then(r => r.data.id)`)
    await go('#/game/' + sek, 2000)
    await ev(`document.querySelector('button[title="Game options"]')?.click(); true`); await sleep(300)
    check('playthrough: offered for a game KoZo never saw played', await ev(`!!document.querySelector('[data-new-playthrough]')`), await ev(`location.hash + ' ' + (document.querySelector('.app-main')?.innerText || '').slice(0, 150)`))
    // Menu and item in one step, again if a background refresh of the page closed the menu first.
    for (let i = 0; i < 4 && !(await ev(`!!document.querySelector('[data-replay-number]')`)); i++) {
      await ev(`(async () => { if (!document.querySelector('[data-new-playthrough]')) { document.querySelector('button[title="Game options"]')?.click(); await new Promise(r => setTimeout(r, 250)) } document.querySelector('[data-new-playthrough]')?.click(); return true })()`); await sleep(500)
    }
    await ev(`document.querySelector('[data-replay-number] button[aria-label="One more"]')?.click(); true`); await sleep(200)
    const sekAsk = await ev(`document.querySelector('[role=dialog]')?.innerText || ''`)
    check('playthrough: 3rd time, the earlier two kept from before KoZo', /3rd/.test(sekAsk) && /Start playthrough 3/.test(sekAsk) && /Playthroughs 1 to 2 are kept as finished before KoZo/.test(sekAsk), sekAsk.slice(0, 300))
    await ev(`[...document.querySelectorAll('[role=dialog] button')].find(b => /Start playthrough 3/.test(b.innerText))?.click(); true`); await sleep(1200)
    const sekRows = db.prepare('SELECT number, before_kozo, finished_at FROM playthroughs WHERE game_id = ? ORDER BY number').all(sek)
    check('playthrough: playthroughs 1 and 2 before KoZo, 3 now', sekRows.length === 3 && sekRows[0].before_kozo === 1 && sekRows[1].before_kozo === 1 && !sekRows[2].before_kozo && !sekRows[2].finished_at, JSON.stringify(sekRows))
    check('playthrough: the card says Before KoZo', /Before KoZo/.test(await ev(`document.querySelector('[data-playthroughs]')?.innerText || ''`)))
    // Archived: its menu deletes it for good (asks first).
    await ev(`window.kozo.api.games.archive([${sek}]).then(() => true)`)
    await go('#/game/' + sek, 1800)
    await ev(`document.querySelector('button[title="Game options"]')?.click(); true`); await sleep(300)
    check('archived: the game menu offers Delete with history', await ev(`!!document.querySelector('[data-delete-archived]')`))
    await ev(`document.querySelector('[data-delete-archived]')?.click(); true`); await sleep(300)
    check('archived: it asks first', !!db.prepare('SELECT id FROM games WHERE id = ?').get(sek) && await ev(`!!document.querySelector('[data-delete-archived-yes]')`))
    await ev(`document.querySelector('[data-delete-archived-yes]')?.click(); true`); await sleep(1200)
    check('archived: deleted with its playthroughs', !db.prepare('SELECT id FROM games WHERE id = ?').get(sek) && db.prepare('SELECT COUNT(*) c FROM playthroughs WHERE game_id = ?').get(sek).c === 0)
  }
  }

  if (want('update')) {
  // ── The sidebar's Update button (the maker: show a new version on the tabs, a click updates) ──
  {
    const upd = require(path.join(root, 'electron', 'services', 'appUpdater.js'))
    const btn = () => ev(`(() => { const b = document.querySelector('[data-update-btn]'); return b ? { state: b.dataset.updateBtn, text: b.innerText } : null })()`)
    const set = async (st) => { upd.setState(st); await sleep(400) }
    await go('#/')
    await set({ state: 'idle' })
    check('update: no button while KoZo is up to date', (await btn()) === null)
    await set({ state: 'downloading', version: '9.9.9', percent: 40, wanted: false, installing: false, afterGame: false })
    let b = await btn()
    check('update: the button shows while it downloads, with the version and progress', !!b && b.state === 'downloading' && /9.9.9/.test(b.text) && /40%/.test(b.text), JSON.stringify(b))
    await ev(`document.querySelector('[data-update-btn]').click(); true`); await sleep(400)
    b = await btn()
    check('update: a click while downloading installs it when done', upd.getState().wanted === true && /Updating/.test(b?.text || ''), JSON.stringify(b))
    await set({ state: 'ready', wanted: false, percent: 100 })
    b = await btn()
    check('update: ready says Update now', !!b && b.state === 'ready' && /Update now/.test(b.text), JSON.stringify(b))
    await ev(`document.querySelector('[data-update-btn]').click(); true`); await sleep(400)
    b = await btn()
    check('update: a click when ready restarts into it', upd.getState().installing === true && /Updating/.test(b?.text || ''), JSON.stringify(b))
    // Waiting for a game: the button and the bar say so, and a click restarts now (a player pressed
    // Restart a few times while KoZo waited for a game, and nothing on screen changed).
    await set({ state: 'ready', installing: false, afterGame: true, waitingFor: 'Smoke Wait Game' })
    b = await btn()
    const bar = await ev(`(() => { const d = document.querySelector('[data-update-bar]'); return d ? { kind: d.dataset.updateBar, text: d.innerText } : null })()`)
    check('update: waiting for a game names it and offers Restart anyway', /Restart anyway/.test(b?.text || '') && /Smoke Wait Game/.test(b?.text || '') && bar?.kind === 'after-game' && /Smoke Wait Game/.test(bar.text) && /Restart anyway/.test(bar.text), JSON.stringify({ b, bar }))
    await ev(`document.querySelector('[data-update-restart]')?.click(); true`); await sleep(400)
    check('update: Restart anyway restarts now', upd.getState().installing === true && upd.getState().afterGame === false, JSON.stringify(upd.getState()))
    await set({ state: 'ready', installing: false, afterGame: false, installFailed: true })
    const failedBar = await ev(`document.querySelector('[data-update-bar]')?.innerText || ''`)
    check("update: a restart that failed says so and offers Try again", /couldn't restart/i.test(failedBar) && /Try again/.test(failedBar), failedBar)
    await set({ state: 'failed', installing: false, wanted: false, installFailed: false })
    b = await btn()
    check('update: a stopped download says try again', !!b && /Try again/i.test(b.text), JSON.stringify(b))
    await set({ state: 'idle', version: null, installing: false, wanted: false })
    check('update: gone again when there is nothing new', (await btn()) === null)
    // What's new: this version's own notes (shipped in the app), laid out, not plain text.
    await go('#/settings?tab=about', 1500)
    await ev(`document.querySelector('[data-whatsnew-open]')?.click(); true`); await sleep(1500)
    const wn = await ev(`(() => { const d = document.querySelector('[data-whatsnew]'); return d ? { items: d.querySelectorAll('[data-whatsnew-item]').length, text: d.innerText } : null })()`)
    const ver = require(path.join(root, 'package.json')).version
    check("update: What's new shows this version's notes, item by item", !!wn && wn.items >= 3 && !/Bug fixes and improvements/.test(wn.text), JSON.stringify(wn)?.slice(0, 200))
    check("update: What's new names the version", await ev(`[...document.querySelectorAll('[role=dialog]')].some(d => d.innerText.includes(${JSON.stringify(ver)}))`))
    check("update: What's new has no long dashes", !!wn && !/[\u2013\u2014]/.test(wn.text))
    await ev(`document.querySelector('[data-whatsnew-ok]')?.click(); true`); await sleep(300)
  }
  }

  if (want('suggest')) {
  // ── Smart suggestions: one corner card at a time (services/suggestions.js), the maker's ask:
  //    "when I put a game as playing ... ask me if I want to plan it for the month" ──
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const sg = require(path.join(root, 'electron', 'services', 'suggestions.js'))
    const settingsQ = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    // The seed finished Smoke Gamma, which rightly asked about the next game in the plan: start clean.
    for (const q of sg.list()) sg.answer(q.key, 'later')
    settingsQ.setSetting('suggestions', '{}'); settingsQ.setSetting('suggest_done', '[]')
    const month = sg.monthKey(), prev = sg.prevMonth(month)
    const card = () => ev(`(() => { const c = document.querySelector('[data-suggestion]'); return c ? { kind: c.dataset.suggestion, text: c.innerText } : null })()`)
    const clickIn = (sel) => ev(`(() => { const b = document.querySelector('[data-suggestion] ${sel}'); b?.click(); return !!b })()`)
    await go('#/', 1000)

    // Set Playing by hand: plan it for this month.
    const added = await ev(`window.kozo.api.games.add({ name: 'Smoke Plan Me', exe_name: 'SmokePlanMe.exe', install_path: 'C:\\\\SmokeGames\\\\Plan Me', source: 'manual' }).then(r => r?.data?.id)`)
    await ev(`window.kozo.api.games.update(${added}, { completion_status: 'playing' }).then(() => true)`); await sleep(800)
    let c = await card()
    check('suggest: setting a game Playing offers this month\'s plan', c?.kind === 'plan' && c.text.includes('Smoke Plan Me') && c.text.includes(`Plan for ${sg.monthName(month)}`), JSON.stringify(c))
    check('suggest: no long dashes', !!c && !/[\u2013\u2014]/.test(c.text))
    await clickIn('[data-suggestion-yes]'); await sleep(800)
    const planned = db.prepare('SELECT planned_month FROM game_list WHERE game_id = ?').get(added)
    check('suggest: Plan puts it in this month\'s Play Plan', planned?.planned_month === month, JSON.stringify(planned))
    check('suggest: answered, the card goes', (await card()) === null)

    // Finish a planned game: the rating window first, then the next Up next game of that month.
    const upNext = db.prepare(`SELECT id, game_id, name FROM game_list WHERE planned_month = ? AND status = 'want_to_play' AND game_id IS NOT NULL ORDER BY is_favorite DESC, display_order IS NULL, display_order, id LIMIT 1`).get(month)
    await ev(`window.kozo.api.games.update(${added}, { completion_status: 'finished' }).then(() => true)`); await sleep(900)
    const underRating = await ev(`(() => { const c = document.querySelector('[data-suggestion]'); return !!document.querySelector('[role=dialog]') && (!c || getComputedStyle(c).display === 'none') })()`)
    check('suggest: the next-game card waits for the rating window', underRating)
    await escape(); await sleep(500)
    c = await card()
    check('suggest: finishing offers the next Up next game of that month', !!upNext && c?.kind === 'next' && c.text.includes(upNext.name), JSON.stringify({ c, upNext }))
    await clickIn('[data-suggestion-yes]'); await sleep(800)
    check('suggest: Set it Playing starts it', db.prepare('SELECT completion_status FROM games WHERE id = ?').get(upNext?.game_id)?.completion_status === 'playing')
    check('suggest: starting it from the plan asks nothing more', (await card()) === null)
    if (upNext) db.prepare('UPDATE games SET completion_status = NULL WHERE id = ?').run(upNext.game_id)
    if (upNext) db.prepare(`UPDATE game_list SET status = 'want_to_play' WHERE id = ?`).run(upNext.id)

    // A new month: last month's unfinished plan. And a game left Playing for a month. Carry first.
    const carryId = db.prepare(`INSERT INTO game_list (name, status, planned_month) VALUES ('Smoke Carry Over', 'want_to_play', ?)`).run(prev).lastInsertRowid
    const doneId = db.prepare(`INSERT INTO game_list (name, status, planned_month) VALUES ('Smoke Carry Done', 'finished', ?)`).run(prev).lastInsertRowid
    const monthAgo = new Date(Date.now() - 30 * 86400000).toISOString()
    db.prepare(`UPDATE games SET completion_status = 'playing', completion_status_at = ?, last_played_at = ?, is_archived = 0, is_hidden = 0 WHERE id = ?`).run(monthAgo, monthAgo, added)
    await ev(`window.kozo.api.suggestions.check().then(() => true)`); await sleep(800)
    c = await card()
    check('suggest: a new month offers last month\'s unfinished games, not finished ones', c?.kind === 'carry' && c.text.includes('Smoke Carry Over') && !c.text.includes('Smoke Carry Done'), JSON.stringify(c))
    check('suggest: one card at a time, with how many wait', !!c && /1 of 2/.test(c.text), c?.text)
    await clickIn('[data-suggestion-yes]'); await sleep(800)
    check('suggest: Move puts them in this month', db.prepare('SELECT planned_month FROM game_list WHERE id = ?').get(carryId)?.planned_month === month &&
      db.prepare('SELECT planned_month FROM game_list WHERE id = ?').get(doneId)?.planned_month === prev)
    c = await card()
    check('suggest: a game left Playing for weeks is offered On hold', c?.kind === 'stale' && c.text.includes('Smoke Plan Me'), JSON.stringify(c))
    await clickIn('[data-suggestion-yes]'); await sleep(800)
    check('suggest: Move to On hold', db.prepare('SELECT completion_status FROM games WHERE id = ?').get(added)?.completion_status === 'on_hold')
    await ev(`document.querySelector('[data-suggestion-undo]')?.click(); true`); await sleep(800)
    check('suggest: Undo puts it back to Playing', db.prepare('SELECT completion_status FROM games WHERE id = ?').get(added)?.completion_status === 'playing')
    await ev(`window.kozo.api.suggestions.check().then(() => true)`); await sleep(500)
    check('suggest: once answered, not asked again', (await card()) === null)

    // Dropped: offered to leave the Library too, once, with Undo.
    const inLibrary = () => db.prepare('SELECT is_archived FROM games WHERE id = ?').get(added)?.is_archived ? 0 : 1
    await ev(`window.kozo.api.games.update(${added}, { completion_status: 'dropped' }).then(() => true)`); await sleep(800)
    c = await card()
    check('suggest: a dropped game is offered to leave the Library', c?.kind === 'dropped' && c.text.includes('Smoke Plan Me'), JSON.stringify(c))
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'suggest-dropped.png'), (await wc.capturePage()).toPNG())
    await ev(`window.kozo.api.games.update(${added}, { completion_status: 'on_hold' }).then(() => true)`); await sleep(800)
    check('suggest: Dropped taken back, the question goes away', (await card()) === null)
    const listRow = db.prepare('SELECT id FROM game_list WHERE game_id = ?').get(added)?.id
    await ev(`window.kozo.api.gameList.update(${listRow}, { status: 'dropped' }).then(() => true)`); await sleep(800)
    c = await card()
    check('suggest: the same from the Game List', c?.kind === 'dropped', JSON.stringify(c))
    await clickIn('[data-suggestion-yes]'); await sleep(800)
    check('suggest: Remove from Library keeps the game and its history', inLibrary() === 0 && db.prepare('SELECT completion_status FROM games WHERE id = ?').get(added)?.completion_status === 'dropped')
    await ev(`document.querySelector('[data-suggestion-undo]')?.click(); true`); await sleep(800)
    check('suggest: Undo brings it back to the Library', inLibrary() === 1 && (await card()) === null)

    // Don't ask again turns that kind off (Settings, General turns it back on).
    db.prepare(`UPDATE games SET completion_status = NULL WHERE id = ?`).run(added)
    db.prepare(`UPDATE game_list SET planned_month = NULL WHERE game_id = ?`).run(added)
    settingsQ.setSetting('suggest_done', '[]')   // this game's plan question was answered above
    await ev(`window.kozo.api.games.update(${added}, { completion_status: 'playing' }).then(() => true)`); await sleep(800)
    await clickIn('[data-suggestion-off]'); await sleep(600)
    const prefsNow = await ev(`window.kozo.api.suggestions.prefs().then(r => r.data)`)
    check('suggest: Don\'t ask again turns that kind off, and says where to turn it on', prefsNow?.plan === false && /Settings, General/.test(await ev(`document.querySelector('[data-suggestion-note]')?.innerText || ''`)), JSON.stringify(prefsNow))
    await go('#/settings?tab=general', 1200)
    check('suggest: Settings, General has one switch for suggestions', await ev(`document.querySelector('[data-settings-suggestions]')?.querySelectorAll('[role=switch]').length === 1`))
    await ev(`document.querySelector('[data-settings-suggestions] [role=switch]')?.click(); true`); await sleep(800)
    const allOff = await ev(`window.kozo.api.suggestions.prefs().then(r => r.data)`)
    await ev(`document.querySelector('[data-settings-suggestions] [role=switch]')?.click(); true`); await sleep(800)
    const allOn = await ev(`window.kozo.api.suggestions.prefs().then(r => r.data)`)
    check('suggest: the one switch turns every kind off, then every kind back on', ['plan', 'next', 'dropped', 'carry', 'stale'].every(k => allOff?.[k] === false && allOn?.[k] === true), JSON.stringify([allOff, allOn]))

    // Clean up.
    db.prepare('DELETE FROM game_list WHERE id IN (?, ?)').run(carryId, doneId)
    await ev(`window.kozo.api.games.delete(${added}).then(() => true)`)
    settingsQ.setSetting('suggestions', '{}'); settingsQ.setSetting('suggest_done', '[]')
    await go('#/', 800)
  }
  }

  if (want('uninstalled')) {
  // ── A game was uninstalled: the corner card asks what to do (the maker: Need for Speed
  //    stayed "Playing" after it was uninstalled) ──
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    uninstalledSvc.pending = realPending
    const add = (name) => ev(`window.kozo.api.games.add({ name: ${JSON.stringify(name)}, exe_name: 'x.exe', install_path: 'C:\\\\SmokeGone\\\\' + ${JSON.stringify(name)}, source: 'manual' }).then(r => r.data.id)`)
    const ids = [await add('Smoke Gone One'), await add('Smoke Gone Two'), await add('Smoke Gone Three')]
    db.prepare(`UPDATE games SET is_installed = 0, completion_status = 'playing' WHERE id IN (${ids.join(',')})`).run()
    db.prepare(`UPDATE game_list SET status = 'playing' WHERE game_id IN (${ids.join(',')})`).run()
    await require(path.join(root, 'electron', 'services', 'installCheck.js')).reconcile()
    // Every other test game counts as answered: only these three are asked here.
    const othersAsked = {}
    for (const p of realPending()) if (!ids.includes(p.id)) othersAsked[p.id] = p.install_path
    require(path.join(root, 'electron', 'db', 'queries', 'settings.js')).setSetting('uninstall_asked', JSON.stringify(othersAsked))
    const card = () => ev(`(() => { const c = document.querySelector('[data-uninstalled]'); return c ? { id: Number(c.dataset.uninstalled), text: c.innerText } : null })()`)
    await go('#/')
    await ev(`window.kozo.api.games.uninstalled().then(() => true)`)
    // installCheck sends this when it flags games; the card loads on it.
    for (const w of require('electron').BrowserWindow.getAllWindows()) w.webContents.send('uninstalled:changed', null)
    await sleep(600)
    let c = await card()
    check('uninstalled: the card asks about a game whose folder is gone', !!c && ids.includes(c.id) && /Uninstalled/i.test(c.text) && /Playing/.test(c.text), JSON.stringify(c))
    check('uninstalled: one game at a time, with how many are left', !!c && /1 of 3/.test(c.text), c?.text)
    check('uninstalled: offers a status, Remove from Library, Delete from KoZo and Keep it', !!c && /Finished/.test(c.text) && /Dropped/.test(c.text) && /Remove from Library/.test(c.text) && /Delete from KoZo/.test(c.text) && /Keep it/.test(c.text), c?.text)
    check('uninstalled: no long dashes', !!c && !/[\u2013\u2014]/.test(c.text))
    // Dropped: the game and its Game List row say Dropped, still in the Library.
    const first = c.id
    await ev(`document.querySelector('[data-uninstalled-status=dropped]').click(); true`); await sleep(700)
    const g1 = db.prepare('SELECT completion_status, is_archived FROM games WHERE id = ?').get(first)
    const l1 = db.prepare('SELECT status FROM game_list WHERE game_id = ?').get(first)
    check('uninstalled: Dropped sets the game and its Game List entry', g1.completion_status === 'dropped' && l1?.status === 'dropped' && g1.is_archived === 0, JSON.stringify([g1, l1]))
    c = await card()
    check('uninstalled: then the next game', !!c && c.id !== first && ids.includes(c.id), JSON.stringify(c))
    // Remove from Library: archived, Playing becomes On hold on both.
    const second = c.id
    await ev(`document.querySelector('[data-uninstalled-remove]').click(); true`); await sleep(700)
    const g2 = db.prepare('SELECT completion_status, is_archived FROM games WHERE id = ?').get(second)
    const l2 = db.prepare('SELECT status FROM game_list WHERE game_id = ?').get(second)
    check('uninstalled: Remove from Library archives it and Playing becomes On hold', g2.is_archived === 1 && g2.completion_status === 'on_hold' && l2?.status === 'on_hold', JSON.stringify([g2, l2]))
    // A finished game removed from the Library is still a finished game: the Finished page and
    // Your Year keep it (it vanished from there, while XP still counted it).
    db.prepare("UPDATE games SET completion_status = 'finished' WHERE id = ?").run(second)
    const fin2 = require(path.join(root, 'electron', 'db', 'queries', 'games.js')).listFinishedGames().filter(f => f.game_id === second)
    check('uninstalled: a removed finished game stays on the Finished page, once', fin2.length === 1, JSON.stringify(fin2.map(f => f.name)))
    db.prepare("UPDATE games SET completion_status = 'on_hold' WHERE id = ?").run(second)
    // Delete from KoZo asks first, then the game and its Game List entry are gone.
    c = await card()
    const third = c?.id
    await ev(`document.querySelector('[data-uninstalled-delete]').click(); true`); await sleep(300)
    c = await card()
    check('uninstalled: Delete asks first', !!c && /can't be undone/.test(c.text) && !!db.prepare('SELECT id FROM games WHERE id = ?').get(third), c?.text)
    await ev(`document.querySelector('[data-uninstalled-delete-yes]').click(); true`); await sleep(700)
    check('uninstalled: Delete removes the game and its Game List entry', !db.prepare('SELECT id FROM games WHERE id = ?').get(third) && !db.prepare('SELECT id FROM game_list WHERE game_id = ? OR name = ?').get(third, 'Smoke Gone Three'))
    check('uninstalled: no card once all are answered', (await card()) === null)
    // Asked once: a new check doesn't ask again; back on disk and gone again does.
    const svc = require(path.join(root, 'electron', 'services', 'uninstalled.js'))
    check('uninstalled: answered games are not asked again', !svc.pending().some(p => p.id === first))
    db.prepare('UPDATE games SET is_installed = 1 WHERE id = ?').run(first); svc.pending()
    db.prepare("UPDATE games SET is_installed = 0, completion_status = 'playing' WHERE id = ?").run(first)
    db.prepare("UPDATE game_list SET status = 'playing' WHERE game_id = ?").run(first)
    check('uninstalled: reinstalled and uninstalled again asks again', svc.pending().some(p => p.id === first))
    check('uninstalled: a drive that is not plugged in is not asked', svc.pickPending([{ id: 1, install_path: 'Q:\\Games\\X' }], {}, () => true).length === 0)
    await ev(`window.kozo.api.games.delete([${first}, ${second}]).then(() => true)`)
    // Deleting a game whose Game List entry stays (it has a Steam id) and says Playing asks.
    const kept = await ev(`window.kozo.api.games.add({ name: 'Smoke Kept Entry', exe_name: 'k.exe', steam_app_id: 900600, source: 'manual' }).then(r => r.data.id)`)
    db.prepare("UPDATE game_list SET status = 'playing', steam_app_id = 900600 WHERE game_id = ?").run(kept)
    const keptRow = db.prepare('SELECT id FROM game_list WHERE game_id = ?').get(kept)?.id
    await go('#/', 800)
    await ev(`window.kozo.api.games.delete([${kept}]).then(() => true)`); await sleep(800)
    const prompt = await ev(`document.querySelector('[data-kept-prompt]')?.innerText || ''`)
    check('delete: a Game List entry left on Playing is asked about', /Smoke Kept Entry/.test(prompt) && /Playing/.test(prompt) && /Dropped/.test(prompt), prompt.slice(0, 200))
    await ev(`document.querySelector('[data-kept-status=dropped]')?.click(); true`); await sleep(800)
    check('delete: the answer sets the Game List entry', db.prepare('SELECT status FROM game_list WHERE id = ?').get(keptRow)?.status === 'dropped' && await ev(`!document.querySelector('[data-kept-prompt]')`))
    await ev(`window.kozo.api.gameList.delete(${keptRow}).then(() => true)`)
    // A session under a minute takes back the Game List's Playing too (Need for Speed again).
    const statusSync = require(path.join(root, 'electron', 'services', 'statusSync.js'))
    const gid = await add('Smoke Short Play')
    db.prepare("UPDATE game_list SET status = 'want_to_play' WHERE game_id = ?").run(gid)
    const before = { last_played_at: null, first_played_at: null, completion_status: null, list_statuses: statusSync.listStatusesFor(gid) }
    statusSync.onSessionStarted(gid)
    const mid = db.prepare('SELECT status FROM game_list WHERE game_id = ?').get(gid)?.status
    statusSync.undoSessionStart(gid, before)
    const after = db.prepare('SELECT status FROM game_list WHERE game_id = ?').get(gid)?.status
    check('short session: the Game List goes back from Playing too', mid === 'playing' && after === 'want_to_play', `${mid} -> ${after}`)
    await ev(`window.kozo.api.games.delete([${gid}]).then(() => true)`)
  }
  }

  if (want('listscroll')) {
  // ── Game List: more games load as you scroll, no page numbers (the maker's ask) ──
  {
    const added = await ev(`(async () => {
      const ids = []
      for (let i = 0; i < 45; i++) {
        const r = await window.kozo.api.gameList.add({ name: 'Smoke Scroll ' + String(i).padStart(2, '0'), steam_app_id: null, status: 'want_to_play', rating: null, game_id: null })
        if (r?.ok) ids.push(r.data?.id ?? r.data)
      }
      return ids.length
    })()`)
    await go('#/plan', 300); await go('#/game-list', 1800)
    const count = () => ev(`document.querySelectorAll('.app-main [data-gpnav]').length`)
    const total = await ev(`window.kozo.api.gameList.list({ limit: 1 }).then(r => r.data.total)`)
    const first = await count()
    check('Game List scroll: starts with 20 cards', added === 45 && first === 20, `${first} of ${total}`)
    check('Game List scroll: no page numbers', await ev(`!document.querySelector('[class*=pagination]') && !!document.querySelector('[data-gamelist-more]')`))
    const toBottom = async () => {
      await ev(`(() => { const m = document.querySelector('[data-gamelist-more]'); let p = m?.parentElement; while (p && !/auto|scroll/.test(getComputedStyle(p).overflowY)) p = p.parentElement; (p || document.scrollingElement).scrollTop = 1e9; return true })()`)
      await sleep(900)
    }
    await toBottom()
    const second = await count()
    check('Game List scroll: scrolling down loads more', second > first, `${first} -> ${second}`)
    for (let i = 0; i < 4 && (await count()) < total; i++) await toBottom()
    const last = await count()
    const scrollNames = await ev(`[...document.querySelectorAll('.app-main [data-gpnav]')].map(c => (c.textContent.match(/Smoke Scroll \\d+/) || [])[0]).filter(Boolean)`)
    check('Game List scroll: reaches every game, each once', last === total && scrollNames.length === 45 && new Set(scrollNames).size === 45, `${last} of ${total}, ${scrollNames.length} test rows`)
    check('Game List scroll: nothing left to load', await ev(`!document.querySelector('[data-gamelist-more]')`))
    // Select all, before the rest has loaded: every game in the list.
    await go('#/plan', 300); await go('#/game-list', 1800)
    await ev(`[...document.querySelectorAll('button')].find(b => b.title === 'Select games')?.click(); true`); await sleep(300)
    const selBtn = await ev(`[...document.querySelectorAll('button')].find(b => /Select all/.test(b.innerText))?.innerText || ''`)
    check('Game List: Select all names every game, not the 20 loaded', new RegExp('Select all \\(' + total + '\\)').test(selBtn), selBtn)
    await ev(`[...document.querySelectorAll('button')].find(b => /Select all/.test(b.innerText))?.click(); true`); await sleep(800)
    const selText = await ev(`document.querySelector('[class*=selectionCount]')?.innerText || ''`)
    check('Game List: Select all selects every game', selText.includes(total + ' selected') && (await count()) < total, `${selText}, ${await count()} cards loaded`)
    await ev(`[...document.querySelectorAll('button')].find(b => /^\\s*Done/.test(b.innerText))?.click(); true`); await sleep(300)
    // On sale: the card says so (Discounts' last answer, stubbed).
    const dealsSvc = require(path.join(root, 'electron', 'services', 'deals.js'))
    const realSaleMap = dealsSvc.saleMap
    await ev(`window.kozo.api.gameList.add({ name: 'Smoke On Sale', steam_app_id: 900500, status: 'want_to_play', rating: null, game_id: null }).then(() => true)`)
    dealsSvc.saleMap = () => ({ 900500: { pct: 40, finalText: '$11.99', originalText: '$19.99', lowest: false } })
    await go('#/plan', 300); await go('#/game-list', 1800)
    const chip = await ev(`(() => { const c = [...document.querySelectorAll('.app-main [data-gpnav]')].find(x => x.textContent.includes('Smoke On Sale')); return c?.querySelector('[data-sale-chip]')?.innerText || '' })()`)
    check('Game List: a game you want that is on sale shows it on its card', /-40%/.test(chip) && /11\.99/.test(chip), chip)
    check('Game List: other cards have no sale chip', await ev(`document.querySelectorAll('.app-main [data-sale-chip]').length`) === 1)
    dealsSvc.saleMap = realSaleMap
    await ev(`(async () => { const rows = (await window.kozo.api.gameList.list({ limit: 500 })).data?.items || []; for (const r of rows) if (r.name === 'Smoke On Sale') await window.kozo.api.gameList.delete(r.id); return true })()`)
    await ev(`(async () => {
      const rows = (await window.kozo.api.gameList.list({ limit: 500 })).data?.items || []
      for (const r of rows) if (/^Smoke Scroll /.test(r.name)) await window.kozo.api.gameList.delete(r.id)
      return true
    })()`)
  }
  }

  if (want('lists')) {
  // ── The Genre dropdowns, the tabs in the top bar, the Game List's bar, Finished's own order and
  //    Games like's chips (the maker's list of 2026-12-13). Steam's answers are stubbed. ──
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const deals = require(path.join(root, 'electron', 'services', 'deals.js'))
    const steamApi = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const real = { getDeals: deals.getDeals, byGenre: deals.dealsByGenre, markSeen: deals.markSeen, details: deals.unseenDetails, search: steamApi.searchGames, names: steamApi.getTagNames, genre: steamApi.gamesByGenre }
    const art = (id) => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`
    const deal = (appid, name, tags, pct = 50) => ({ appid, name, tags, header: art(appid), capsule: null, score: 70, match: 10, low: null, why: ['Horror'],
      price: { pct, final: 999, finalText: '$9.99', original: 1999, originalText: '$19.99', endsAt: null }, reviews: { pct: 90, count: 1200, label: 'Very Positive' } })
    const asked = []
    steamApi.getTagNames = async () => new Map([[1667, 'Horror'], [3978, 'Survival Horror'], [29482, 'Souls-like'], [122, 'RPG']])
    steamApi.searchGames = async () => []
    steamApi.gamesByGenre = async (id, o = {}) => ({ genre: { id, name: 'Horror' }, page: o.page || 0, more: false,
      games: o.soon ? [] : [[418370, 'Smoke Village'], [268050, 'Smoke Evil']].map(([appid, name]) => ({ appid, name, pct: null, shared: ['Horror'], header: art(appid), reviews: { pct: 95, count: 9000 }, releasedAt: 1.5e12, soon: false, developers: ['Smoke'] })) })
    deals.getDeals = async () => ({ at: Date.now(), cc: 'JO', taste: ['Horror', 'Exploration'], wantedCount: 1, alerts: [],
      yours: [deal(1245620, 'Smoke Wanted Ring', ['Souls-like'])], deals: [deal(381210, 'Smoke Daylight', ['Survival Horror']), deal(1145360, 'Smoke Hades', ['Action'])] })
    deals.dealsByGenre = async (id, page) => { asked.push([id, page]); return { page, more: false, deals: [deal(739630, 'Smoke Phobia', ['Horror'], 80)] } }
    deals.markSeen = async () => true
    deals.unseenDetails = () => ({ count: 0, sales: [], reached: [] })
    const type = (sel, v) => ev(`(() => { const i = document.querySelector(${JSON.stringify(sel)}); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    const text = () => ev(`document.querySelector('.app-main').innerText`)
    // Opens a dropdown (inside `box`) and picks an option by its name; '' clears it.
    const choose = async (box, name) => {
      if (!name) return ev(`(() => { const x = document.querySelector(${JSON.stringify(box)} + ' [title="Clear"]'); x?.click(); return !!x })()`)
      await ev(`document.querySelector(${JSON.stringify(box)} + ' button[aria-haspopup=listbox]')?.click(); true`); await sleep(250)
      return ev(`(() => { const o = [...document.querySelectorAll('body > div button, body > div [role=option], body > div li')].find(x => x.textContent.trim() === ${JSON.stringify(name)}); o?.click(); return !!o })()`)
    }

    // Games with tags, hours and finish dates.
    const add = async (name, appid, tags, set = {}) => {
      const id = await ev(`window.kozo.api.games.add({ name: ${JSON.stringify(name)}, exe_name: 'x.exe', install_path: 'C:\\\\SmokeLists\\\\' + ${JSON.stringify(name)}, source: 'manual' }).then(r => r.data.id)`)
      db.prepare('UPDATE games SET steam_app_id = ?, banner_url = ? WHERE id = ?').run(appid, `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900.jpg`, id)
      db.prepare('UPDATE game_list SET steam_app_id = ?, tags = ?, banner_url = ? WHERE game_id = ?').run(appid, JSON.stringify(tags), `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appid}/library_600x900.jpg`, id)
      for (const [k, v] of Object.entries(set)) db.prepare(`UPDATE games SET ${k} = ? WHERE id = ?`).run(v, id)
      return id
    }
    const day = (n) => new Date(Date.now() - n * 86400000).toISOString()
    const scary = await add('Smoke Scary', 883710, ['Survival Horror', 'Zombies'], { total_playtime_seconds: 900000 })
    const knight = await add('Smoke Knight', 367520, ['Metroidvania', 'Souls-like'], { total_playtime_seconds: 7200 })
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, ?)').run(knight, day(2), day(1.9), 7200)
    const fin = []
    for (const [i, [n, a]] of [['Smoke Fin A', 1091500], ['Smoke Fin B', 292030], ['Smoke Fin C', 620], ['Smoke Fin D', 1174180]].entries()) fin.push(await add(n, a, ['RPG'], { completion_status: 'finished', completion_status_at: day(10 + i * 200) }))
    db.prepare(`UPDATE game_list SET status = 'finished' WHERE game_id IN (${fin.join(',')})`).run()

    // The Library has no genre or status dropdown; the Game List's Genre one. Search boxes find names only.
    await go('#/plan', 300); await go('#/', 1200)
    let t = await text()
    check('Library: no status and no genre dropdown', !/All statuses/.test(t) && !/All genres/.test(t) && await ev(`document.querySelectorAll('.app-main [class*=toolbar] button[aria-haspopup=listbox]').length === 1`))
    await type('input[aria-label="Search games"]', 'horror'); await sleep(400)
    const typed = await text()
    await type('input[aria-label="Search games"]', 'smoke kn'); await sleep(400)
    check('Library: the search finds names, not genres', !/Smoke Scary/.test(typed) && /Smoke Knight/.test(await text()))
    await type('input[aria-label="Search games"]', ''); await sleep(200)
    await go('#/game-list', 1500)
    const pickedList = await choose('[class*=toolbar]', 'Souls-like'); await sleep(1000)
    t = await text()
    check('genre: the Game List shows the games of the genre picked', pickedList && /Smoke Knight/.test(t) && !/Smoke Scary/.test(t), t.slice(0, 300))
    await choose('[class*=toolbar]', ''); await sleep(800)

    // The dropdown by keyboard (real key presses), and Escape closing only it inside a window.
    const press = async (...keys) => { for (const k of keys) { wc.focus(); wc.sendInputEvent({ type: 'keyDown', keyCode: k }); wc.sendInputEvent({ type: 'keyUp', keyCode: k }); await sleep(80) } }
    const list = () => ev(`(() => { const l = document.querySelector('[role=listbox]'); if (!l) return null; const on = l.querySelectorAll('[class*=optionOn]'); const b = on[0]?.getBoundingClientRect(), p = l.lastElementChild.getBoundingClientRect(); return { n: on.length, on: on[0]?.textContent, rows: [...l.querySelectorAll('[role=option]')].map(o => o.textContent), inView: !!b && b.top >= p.top - 1 && b.bottom <= p.bottom + 1 } })()`)
    await ev(`document.querySelector('.app-main [class*=toolbar] button[aria-haspopup=listbox]').focus(); true`)
    await press('Down'); await sleep(200)
    const k0 = await list()
    await press('Down', 'Down'); const k2 = await list()
    await press('Up', 'Up', 'Up'); const kEnd = await list()
    check('dropdown: Down opens it, the arrows move one highlight, round to the last one in view', !!k0 && k0.on === 'All genres' && k2.n === 1 && k2.on === k2.rows[2] && kEnd.on === kEnd.rows[kEnd.rows.length - 1] && kEnd.inView, JSON.stringify([k0, k2?.on, kEnd]))
    await type('[role=listbox] input', 'r'); await sleep(150)
    const kr = await list()
    await press('Down'); const kr2 = await list()
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'dropdown.png'), (await wc.capturePage()).toPNG())
    await type('[role=listbox] input', 'souls'); await sleep(150); await press('Enter'); await sleep(900)
    t = await text()
    check('dropdown: typing marks the first match, and Enter picks it', kr.on === kr.rows[1] && kr2.on === kr2.rows[2] && !(await list()) && /Smoke Knight/.test(t) && !/Smoke Scary/.test(t), JSON.stringify([kr, kr2?.on, t.slice(0, 200)]))
    await press('Down'); await sleep(150); await type('[role=listbox] input', 'zzqx'); await press('Enter')
    check('dropdown: Enter with no match picks nothing', (await list())?.n === 0)
    await press('Escape'); await sleep(150)
    check('dropdown: Escape closes it and keeps the pick', !(await list()) && /Souls-like/.test(await ev(`document.activeElement?.textContent || ''`)))
    await choose('[class*=toolbar]', ''); await sleep(600)
    await go('#/', 900)
    await ev(`document.querySelector('[aria-label="Select games"]').click(); true`); await sleep(200)
    await ev(`document.querySelector('.app-main [data-gpnav] *').click(); true`); await sleep(200)
    await ev(`document.querySelector('[data-bulk-edit]')?.click(); true`); await sleep(400)
    await ev(`document.querySelector('[role=dialog] button[aria-haspopup=listbox]').focus(); true`)
    await press('Down'); await sleep(150)
    const inDialog = await list()
    await press('Down', 'Escape'); await sleep(200)
    const kept = !(await list()) && await ev(`!!document.querySelector('[role=dialog]')`)
    await press('Escape'); await sleep(300)
    check('dropdown: inside a window Escape closes the dropdown first, then the window', !!inDialog && !inDialog.rows.includes('All') && kept && await ev(`!document.querySelector('[role=dialog]')`), JSON.stringify(inDialog))
    await ev(`[...document.querySelectorAll('.app-main button')].find(b => b.textContent.trim() === 'Done')?.click(); true`); await sleep(200)
    await go('#/game-list', 900)

    // The Library's and the Game List's bar: the search and dropdown beside the title, the buttons at the
    // right edge, however wide the window is (the maker: "if I increase the size all of them stack on the left").
    // `left`: how many stand before the free room; in a narrow window the title is hidden.
    const size = win.getContentSize()
    for (const hash of ['#/', '#/game-list']) {
    await go(hash, 900)
    for (const w of [1100, 1440, 1900, 2500]) {
      win.setContentSize(w, 900); await sleep(400)
      const b = await ev(`(() => { const bar = document.querySelector('.app-main input[aria-label="Search games"]').closest('[class*=toolbar]'); const all = [...bar.children], sp = all.findIndex(c => /spacer/.test(c.className)), wide = c => c.getBoundingClientRect().width > 0; const left = all.slice(0, sp).filter(wide).length; const k = all.filter((c, i) => i !== sp && wide(c)).map(c => c.getBoundingClientRect()); const gaps = k.slice(1).map((r, i) => Math.round(r.left - k[i].right)); const cs = getComputedStyle(bar); return { gaps, left, rows: new Set(k.map(r => Math.round((r.top + r.bottom) / 2))).size, right: Math.round(bar.getBoundingClientRect().right - parseFloat(cs.paddingRight) - k[k.length - 1].right) } })()`)
      check(`${hash === '#/' ? 'Library' : 'Game List'} bar at ${w}: one row, search by the title, buttons at the right edge`, b.left >= 2 && b.gaps.every((x, i) => i === b.left - 1 || (x >= 0 && x <= 16)) && Math.abs(b.right) <= 2 && b.rows <= 2, JSON.stringify(b))
    }
    }

    // Upcoming and Discounts: the tabs are in the bar, right of the search, at every width.
    for (const [hash, sel] of [['#/upcoming', '[data-upcoming-search]'], ['#/deals', '[data-deals-search]']]) {
      await go(hash, 1200)
      for (const w of [1000, 1440, 1900]) {
        win.setContentSize(w, 900); await sleep(350)
        const b = await ev(`(() => { const q = document.querySelector('${sel}'); const bar = q.parentElement.getBoundingClientRect(); const tl = q.parentElement.querySelector('[role=tablist]'); const a = q.getBoundingClientRect(), r = tl?.getBoundingClientRect(), before = tl?.previousElementSibling.getBoundingClientRect(); const kids = [...q.parentElement.children].map(c => c.getBoundingClientRect()).filter(x => x.width); return r ? { right: r.left >= a.right && r.left - before.right < 24 && before.left - a.right < 24, row: Math.abs((r.top + r.bottom) / 2 - (a.top + a.bottom) / 2) < 3, cut: tl.scrollWidth > tl.clientWidth + 1, over: Math.max(...kids.map(x => x.right)) > bar.right + 1, search: Math.round(a.width), h: Math.round(bar.height) } : null })()`)
        check(`${hash.slice(2)} at ${w}: tabs right of the search, on its row, whole`, !!b && b.right && b.row && !b.cut && !b.over && b.h < 70, JSON.stringify(b))
      }
    }
    win.setContentSize(size[0], size[1]); await sleep(300)
    t = await text()
    check('Discounts: no Ranked for you line and no Prices for line', /Smoke Daylight/.test(t) && !/Ranked for you/i.test(t) && !/Prices for/i.test(t))
    check('Discounts: Check now says whose prices in its tooltip', await ev(`/Jordan/.test(document.querySelector('button[aria-label="Check now"]')?.title || '')`))
    const pickedDeal = await choose('[data-deals-genre]', 'Horror'); await sleep(1200)
    t = await text()
    check('genre: Discounts shows its own horror deals and more from Steam', pickedDeal && /Horror games on sale/i.test(t) && /Smoke Daylight/.test(t) && /Smoke Phobia/.test(t) && !/Smoke Hades/.test(t) && asked.length === 1 && asked[0][0] === 1667, JSON.stringify(asked))
    await type('[data-deals-search] input', 'phobia'); await sleep(900)
    t = await text()
    const both = /Smoke Phobia/.test(t) && !/Smoke Daylight/.test(t)
    await choose('[data-deals-genre]', ''); await type('[data-deals-search] input', 'horror'); await sleep(900)
    t = await text()
    check('genre: the search narrows it by name, and alone finds names only', both && !/Smoke Daylight/.test(t) && !/Smoke Phobia/.test(t), t.slice(0, 300))
    await type('[data-deals-search] input', ''); await sleep(300)

    // Games like: chips from what was played lately, and a genre page.
    await go('#/like', 1500)
    const chips = await ev(`[...document.querySelectorAll('[data-like-seed]')].map(c => [c.innerText.trim(), c.title])`)
    check('Games like: the game played this week comes before the one with the most hours', chips[0]?.[0] === 'Smoke Knight' && /2h in the last 30 days/.test(chips[0][1]) && chips.some(c => c[0] === 'Smoke Scary'), JSON.stringify(chips))
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, ?)').run(scary, day(0.5), day(0.2), 20000)
    for (const w of require('electron').BrowserWindow.getAllWindows()) w.webContents.send('game:updated', scary)
    await sleep(800)
    check('Games like: the chips follow a new session while the page is open', await ev(`document.querySelector('[data-like-seed]')?.innerText.trim() === 'Smoke Scary'`))
    await choose('[data-like-genre]', 'Horror'); await sleep(1500)
    const genrePage = await ev(`({ hash: location.hash, head: document.querySelector('[data-like-genre-head]')?.innerText || '', cards: [...document.querySelectorAll('[data-like-card]')].map(c => c.innerText) })`)
    check('Games like: a genre opens every game in it, with no match number', /genre=1667/.test(genrePage.hash) && /Horror games/.test(genrePage.head) && genrePage.cards.length === 2 && !genrePage.cards.some(c => /null|NaN|\d%\s*$/m.test(c.split('\n')[0])), JSON.stringify(genrePage))

    // Finished: drag a card, the order is kept.
    await go('#/finished', 1200)
    const order = () => ev(`[...document.querySelectorAll('[data-finished-card]')].map(c => c.innerText.match(/Smoke Fin ([A-D])/)?.[1]).filter(Boolean).join('')`)
    check('Finished: newest first, as before', (await order()) === 'ABCD', await order())
    await ev(`(async () => { const c = (n) => [...document.querySelectorAll('[data-finished-card]')].find(x => x.innerText.includes('Smoke Fin ' + n)); const dt = new DataTransfer(); const fire = (el, type) => el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt })); const a = c('D'), b = c('A'); fire(a, 'dragstart'); await new Promise(r => setTimeout(r, 120)); fire(b, 'dragover'); fire(b, 'drop'); fire(a, 'dragend'); return true })()`); await sleep(700)
    check('Finished: a dragged card lands before the one it was dropped on, in My order', (await order()) === 'DABC' && await ev(`/sortOn/.test(document.querySelector('[data-finished-sort=mine]').className)`), await order())
    await go('#/plan', 400); await go('#/finished', 1200)
    check('Finished: your order is still there later', (await order()) === 'DABC', await order())
    await ev(`document.querySelector('[data-finished-sort=recent]').click(); true`); await sleep(300)
    check('Finished: the other sorts are as they were, and My order comes back', (await order()) === 'ABCD' && (await ev(`document.querySelector('[data-finished-sort=mine]').click(); true`), await sleep(300), await order()) === 'DABC')

    // Finished: the search, and a drag while searching keeps the hidden cards' order.
    await ev(`document.querySelector('[data-finished-sort=mine]').click(); true`)
    await type('[data-finished-search] input', 'smoke fin b'); await sleep(400)
    const one = await order()
    await type('[data-finished-search] input', 'zzqx'); await sleep(400)
    const nothing = (await order()) === '' && /No finished game matches/.test(await text())
    await type('[data-finished-search] input', ''); await sleep(300)
    check('Finished: the search finds by name, says when nothing matches, and gives the page back', one === 'B' && nothing && (await order()) === 'DABC', one)
    for (const w of [1000, 1440]) {
      win.setContentSize(w, 900); await sleep(350)
      const b = await ev(`(() => { const bar = document.querySelector('[data-finished-search]').parentElement; const k = [...bar.children].map(c => c.getBoundingClientRect()).filter(r => r.width); return { h: Math.round(bar.getBoundingClientRect().height), over: Math.max(...k.map(r => r.right)) > bar.getBoundingClientRect().right + 1, search: Math.round(k[1].width) } })()`)
      check(`Finished bar at ${w}: one row with the search`, b.h < 70 && !b.over && b.search >= 120, JSON.stringify(b))
    }
    win.setContentSize(size[0], size[1]); await sleep(300)

    // A finished game uninstalled: no card, and it isn't asked after being put back to Playing.
    uninstalledSvc.pending = realPending
    db.prepare('UPDATE games SET is_installed = 0 WHERE id = ?').run(fin[0])
    const quiet = !uninstalledSvc.pending().some(p => p.id === fin[0])
    db.prepare("UPDATE games SET completion_status = 'playing' WHERE id = ?").run(fin[0])
    check('uninstalled: a finished game is never asked about', quiet && !uninstalledSvc.pending().some(p => p.id === fin[0]))
    db.prepare("UPDATE games SET completion_status = 'finished' WHERE id = ?").run(fin[0])
    uninstalledSvc.pending = () => []

    if (process.env.SMOKE_SHOT_DIR) {
      const lookWas = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data || null)`)
      const accentWas = await ev(`window.kozo.api.settings.get('accent_color').then(r => r?.data || null)`)
      const look = { ...(lookWas ? JSON.parse(lookWas) : {}), theme: 'midnight', glow: 'strong', ambient: 'on', motion: 'heavy', gamePage: 'cinematic', cardBorder: 'accent', cardGlow: 'strong' }
      await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(JSON.stringify(look))}), window.kozo.api.settings.set('accent_color', '#a78bfa')]).then(() => true)`)
      const wasVisible = win.isVisible()
      win.setOpacity(0); win.setIgnoreMouseEvents(true); win.showInactive()
      await ev(`location.hash = '#/plan'; location.reload(); true`); await sleep(2500)
      for (const w of [1280, 1800]) {
        win.setContentSize(w, 800); await sleep(400)
        for (const [hash, name] of [['#/game-list', 'gamelist'], ['#/upcoming', 'upcoming'], ['#/deals', 'deals'], ['#/finished', 'finished'], ['#/like?genre=1667', 'genre'], ['#/', 'library']]) {
          await go(hash, 3500)
          fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, `lists-${name}-${w}.png`), (await wc.capturePage()).toPNG())
        }
      }
      win.setContentSize(size[0], size[1])
      if (!wasVisible) win.hide()
      win.setOpacity(1); win.setIgnoreMouseEvents(false)
      await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(lookWas || '{}')}), window.kozo.api.settings.set('accent_color', ${JSON.stringify(accentWas || '')})]).then(() => true)`)
    }
    await ev(`window.kozo.api.games.delete([${[scary, knight, ...fin].join(',')}]).then(() => true)`)
    db.prepare("DELETE FROM game_list WHERE name LIKE 'Smoke Scary' OR name LIKE 'Smoke Knight' OR name LIKE 'Smoke Fin _'").run()
    await ev(`localStorage.removeItem('kozo:finished:sort'); true`)
    deals.getDeals = real.getDeals; deals.dealsByGenre = real.byGenre; deals.markSeen = real.markSeen; deals.unseenDetails = real.details
    steamApi.searchGames = real.search; steamApi.getTagNames = real.names; steamApi.gamesByGenre = real.genre
    await go('#/', 600)
  }
  }

  if (want('dealsearch')) {
  // ── Discounts: a search box (the maker's ask). Deals and Steam's search are stubbed. ──
  {
    const deals = require(path.join(root, 'electron', 'services', 'deals.js'))
    const steamApi = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const realDeals = deals.getDeals, realMark = deals.markSeen, realSearch = steamApi.searchGames
    const deal = (appid, name) => ({ appid, name, header: null, capsule: null, score: 70, match: 10, low: null,
      price: { pct: 50, final: 999, finalText: '$9.99', original: 1999, originalText: '$19.99', endsAt: null }, reviews: { pct: 90, count: 1200, label: 'Very Positive' } })
    deals.getDeals = async () => ({ at: Date.now(), cc: 'US', taste: [], wantedCount: 1,
      yours: [deal(900001, 'Need for Speed™ Heat')],
      alerts: [],
      deals: [deal(900002, 'Smoke Racer Deluxe'), deal(900003, 'Quiet Farm'), deal(900004, 'Speedy Puzzle')] })
    deals.markSeen = async () => true
    // A pretend price history: two years, three sales, the last one 40 days ago (services/priceHistory.js).
    const realHistory = deals.priceHistory, realPrices = deals.gamePrices
    const ago = (d) => Date.now() - d * 86400000
    const step = (d, cents, pct = 0) => ({ at: ago(d), cents, regular: 1999, pct })
    let history = { state: 'ok', points: [step(900, 1999), step(700, 499, 75), step(690, 1999), step(300, 999, 50), step(286, 1999), step(40, 799, 60), step(30, 1999)], usPrices: false, sample: '$19.99', currency: 'USD', now: Date.now(), source: 'https://isthereanydeal.com' }
    deals.priceHistory = async () => history
    deals.gamePrices = async () => ({ cc: 'US', us: true, price: { final: 1999, original: 1999, pct: 0, finalText: '$19.99', originalText: '$19.99' }, owned: false, onList: false, lowest: null, stores: [], quick: [] })
    steamApi.searchGames = async (q) => [{ steam_app_id: 900099, name: 'Need for Speed™ Most Wanted', header_image: null, capsule: null }, { steam_app_id: 900002, name: 'Smoke Racer Deluxe', header_image: null, capsule: null }]
    await go('#/deals', 1500)
    const type = (v) => ev(`(() => { const i = document.querySelector('[data-deals-search] input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, ${JSON.stringify(v)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)
    const names = () => ev(`[...document.querySelectorAll('.app-main button[data-gpnav] [title]')].map(e => e.title).filter(x => !/^Deal score|reviews are|like the games/.test(x))`)
    check('Discounts search: the box is there', await ev(`!!document.querySelector('[data-deals-search] input')`))
    await type('speed'); await sleep(1000)
    let n = await names()
    check('Discounts search: filters the deals and your Game List by name', n.includes('Need for Speed™ Heat') && n.includes('Speedy Puzzle') && !n.includes('Quiet Farm') && !n.includes('Smoke Racer Deluxe'), n.join(' | '))
    check('Discounts search: Steam finds games with no deal here, not ones already shown', await ev(`!!document.querySelector('[data-deal-steam-hit="900099"]') && !document.querySelector('[data-deal-steam-hit="900002"]')`))
    await type('most wanted'); await sleep(1000)
    check('Discounts search: no deal matches says so and points to Steam', await ev(`!!document.querySelector('[data-deals-nomatch]') && !!document.querySelector('[data-deal-steam-hit="900099"]')`))
    await ev(`document.querySelector('[data-deal-steam-hit="900099"]').click(); true`); await sleep(800)
    check('Discounts search: a Steam hit opens on its Prices tab', await ev(`[...document.querySelectorAll('[role=dialog] [role=tab]')].some(t => t.getAttribute('aria-selected') === 'true' && /Prices/.test(t.innerText))`))
    {
      const panel = () => ev(`(() => { const p = document.querySelector('[data-price-history]'); return p && { state: p.dataset.priceHistory, text: p.innerText, line: p.querySelector('[data-price-line]')?.getAttribute('d') || '', over: p.scrollWidth > p.clientWidth + 1, zooms: [...p.querySelectorAll('[aria-pressed]')].map(b => b.innerText + (b.getAttribute('aria-pressed') === 'true' ? '*' : '')).join() } })()`)
      const zoom = async (l) => { await ev(`[...document.querySelectorAll('[data-price-history] [aria-pressed]')].find(b => b.innerText === '${l}')?.click(); true`); await sleep(250); return panel() }
      let p = await panel()
      check('Price history: a step line for the last year, with the zooms that say something', p?.state === 'ok' && p.zooms === '6m,1y*,2y,All' && (p.line.match(/V/g) || []).length === 4 && !/[LC]/.test(p.line) && !p.over, JSON.stringify(p))
      check('Price history: the lowest price of the shown time', /Lowest in a year: \$7\.99 \(60% off\)/.test(p.text), p.text)
      check('Price history: longer shows older sales and their lowest', /Lowest in 2 years: \$4\.99/.test((await zoom('2y')).text))
      const tip = await ev(`(async () => { const c = document.querySelector('[data-price-chart]'); c.focus(); const key = (k) => c.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })); key('ArrowLeft'); await new Promise(r => setTimeout(r, 120)); key('ArrowLeft'); await new Promise(r => setTimeout(r, 120)); return document.querySelector('[data-price-tip]')?.innerText || '' })()`)
      check('Price history: pointing says the day, the price and the discount', /\$7\.99/.test(tip) && /-60%/.test(tip) && /Since/.test(tip), tip)
      check('Price history: says where the prices come from', /Prices from IsThereAnyDeal/.test(p.text))
      await escape()
      history = { state: 'nokey' }
      await ev(`document.querySelector('[data-deal-steam-hit="900099"]').click(); true`); await sleep(800)
      p = await panel()
      check('Price history: with no key it points to SteamDB, asks for no key, and the prices still show', p?.state === 'nokey' && /SteamDB/.test(p.text) && !/\bkey\b/i.test(p.text) && await ev(`/Where to buy/i.test(document.querySelector('[role=dialog]').innerText)`), JSON.stringify(p))
      // Issue #62: the US store's prices say so in the title and name the price here today.
      await escape()
      history = { state: 'ok', points: [step(300, 1999), step(10, 999, 50)], usPrices: true, here: { final: 359, original: 599, pct: 40, finalText: '$3.59' }, sample: '$9.99', currency: 'USD', now: Date.now(), source: 'https://isthereanydeal.com' }
      await ev(`document.querySelector('[data-deal-steam-hit="900099"]').click(); true`); await sleep(800)
      p = await panel()
      check("Price history: US prices are named in the title, with Steam's price here now", p?.state === 'ok' && /US store/i.test(p.text) && /Here Steam asks \$3\.59 \(40% off\) now/.test(p.text), p?.text)
      // KoZo's own prices where IsThereAnyDeal has none: no IsThereAnyDeal credit then.
      await escape()
      history = { state: 'ok', points: [step(20, 599), step(3, 359, 40)], usPrices: false, own: true, since: ago(20), sample: '$3.59', currency: null, now: Date.now(), source: null }
      await ev(`document.querySelector('[data-deal-steam-hit="900099"]').click(); true`); await sleep(800)
      p = await panel()
      check("Price history: KoZo's own prices say so, and no other source", p?.state === 'ok' && /Prices KoZo saw on Steam here since/.test(p.text) && !/IsThereAnyDeal/.test(p.text) && (p.line.match(/V/g) || []).length === 1, p?.text)
    }
    deals.priceHistory = realHistory; deals.gamePrices = realPrices
    await escape()
    await type(''); await sleep(500)
    n = await names()
    check('Discounts search: clearing shows every deal again', ['Quiet Farm', 'Smoke Racer Deluxe', 'Speedy Puzzle'].every(x => n.includes(x)) && await ev(`!document.querySelector('[data-deals-steam]')`), n.join(' | '))
    // "I own this" (right-click a deal): kept in deals_owned, with Undo (services/ownedGames.js).
    {
      const ownedNow = () => require(path.join(root, 'electron', 'services', 'ownedGames.js')).marked()
      const menuText = await ev(`(async () => {
        const card = document.querySelector('[data-deal-card="900003"]')
        if (!card) return 'no card'
        card.scrollIntoView({ block: 'center' }); await new Promise(r => setTimeout(r, 250))
        const b = card.getBoundingClientRect()
        card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: b.left + b.width / 2, clientY: b.top + 40 }))
        await new Promise(r => setTimeout(r, 300))
        const item = [...document.querySelectorAll('[role=menu] button, [role=menu] [role=menuitem]')].find(x => /I own this/.test(x.innerText))
        if (!item) return 'no item: ' + (document.querySelector('[role=menu]')?.innerText || 'no menu')
        item.click(); return 'clicked'
      })()`); await sleep(800)
      const bar = await ev(`document.querySelector('[data-undo-bar]')?.innerText || ''`)
      check('Discounts: "I own this" marks the game yours and offers Undo', menuText === 'clicked' && ownedNow().includes(900003) && /Quiet Farm won't show in Discounts again/.test(bar), JSON.stringify({ menuText, owned: ownedNow(), bar }))
      await ev(`[...document.querySelectorAll('[data-undo-bar] button')].find(b => /Undo/.test(b.innerText))?.click(); true`); await sleep(800)
      check('Discounts: Undo takes "I own this" back', !ownedNow().includes(900003), JSON.stringify(ownedNow()))
    }
    // The window takes a game off the Game List too (the maker's ask), and then offers Add again.
    const listDb = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    require(path.join(root, 'electron', 'db', 'queries', 'gameList.js')).addGameListItem({ steam_app_id: 900001, name: 'Need for Speed™ Heat', status: 'want_to_play' })
    // Your Game List's sales are on the My games tab (Deals is the default).
    check('Discounts: Deals is the tab it opens on, and My games is beside it', await ev(`document.querySelector('[data-deals-tab="deals"]')?.getAttribute('aria-selected') === 'true' && !!document.querySelector('[data-deals-tab="mine"]') && !document.querySelector('[data-deals-yours]')`))
    await ev(`document.querySelector('[data-deals-tab="mine"]').click(); true`); await sleep(600)
    check('Discounts: My games shows your Game List games on sale, not the deals', await ev(`!!document.querySelector('[data-deals-yours]') && !document.querySelector('[data-deals-grid]') && location.hash.includes('tab=mine')`))
    await ev(`[...document.querySelectorAll('.app-main button[data-gpnav]')].find(b => b.innerText.includes('Need for Speed'))?.click(); true`); await sleep(1200)
    const listBtns = () => ev(`({ remove: !!document.querySelector('[role=dialog] [data-deals-remove]'), add: !!document.querySelector('[role=dialog] [data-deals-add]') })`)
    const onList = await listBtns()
    await ev(`document.querySelector('[role=dialog] [data-deals-remove]')?.click(); true`); await sleep(1000)
    const offList = await listBtns()
    const rowLeft = listDb.prepare('SELECT id FROM game_list WHERE steam_app_id = 900001').get()
    check('Discounts window: a game on your Game List can be removed from there', onList.remove && !onList.add && !rowLeft, JSON.stringify({ onList, rowLeft }))
    check('Discounts window: then it offers Add to Game List again', offList.add && !offList.remove, JSON.stringify(offList))
    await escape()
    listDb.prepare('DELETE FROM game_list WHERE steam_app_id = 900001').run()
    await ev(`document.querySelector('[data-deals-tab="deals"]')?.click(); true`); await sleep(300)
    // What the sidebar's number is about: named at the top, first in its list, and the page
    // opens where it is (the maker: "a number on the discount but I don't know what game for").
    {
      const realDetails = deals.unseenDetails
      const sendAll = (ch, v) => { for (const w of require('electron').BrowserWindow.getAllWindows()) w.webContents.send(ch, v) }
      deals.getDeals = async () => ({ at: Date.now(), cc: 'US', taste: [], wantedCount: 2,
        yours: [deal(900011, 'Smoke Old Sale'), deal(900012, 'Smoke New Sale')],
        alerts: [{ appid: 900013, name: 'Smoke Alert Game', state: 'reached', header: null, capsule: null, price: { finalText: '$4.99' }, targetText: '$5.00' }],
        deals: [deal(900002, 'Smoke Racer Deluxe')] })
      deals.unseenDetails = () => ({ count: 2, sales: [{ appid: 900012, name: 'Smoke New Sale' }], reached: [{ appid: 900013, name: 'Smoke Alert Game' }] })
      let seenCalls = 0
      deals.markSeen = async () => { seenCalls++; return true }
      await go('#/plan', 300)
      sendAll('deals:changed', 2); await sleep(600)
      const badge = await ev(`(() => { const a = document.querySelector('[data-tour="nav-deals"]'); return { href: a?.getAttribute('href') || '', title: a?.querySelector('[title]')?.title || '' } })()`)
      check('Discounts badge: the sidebar link opens My games, and its tooltip names the games', /tab=mine/.test(badge.href) && /Smoke New Sale/.test(badge.title) && /Smoke Alert Game/.test(badge.title), JSON.stringify(badge))
      await go('#/deals', 1500)
      check('Discounts: with something new it opens on My games', await ev(`document.querySelector('[data-deals-tab="mine"]')?.getAttribute('aria-selected') === 'true'`))
      const strip = await ev(`document.querySelector('[data-deals-new-strip]')?.innerText || ''`)
      check('Discounts: the new games are named at the top, the others not', /Smoke New Sale/.test(strip) && /-50%/.test(strip) && /Smoke Alert Game/.test(strip) && /At your price/.test(strip) && !/Smoke Old Sale/.test(strip), strip.split('\n').join(' | '))
      const order = await ev(`[...document.querySelectorAll('[data-deals-yours] [data-deal-card]')].map(c => c.getAttribute('data-deal-card'))`)
      check('Discounts: a new sale comes first, with its New pill', order[0] === '900012' && await ev(`!!document.querySelector('[data-deal-card="900012"] [data-deal-new]') && !document.querySelector('[data-deal-card="900011"] [data-deal-new]')`), order.join(','))
      check('Discounts: looking at My games counts as seen', seenCalls > 0)
      // SMOKE_SHOT_DIR=<folder>: pictures of it in the maker's look (violet, Midnight, Strong and
      // moving glow), with real Steam art, to look at.
      if (process.env.SMOKE_SHOT_DIR) {
        const lookWas = await ev(`window.kozo.api.settings.get('appearance').then(r => r?.data || null)`)
        const accentWas = await ev(`window.kozo.api.settings.get('accent_color').then(r => r?.data || null)`)
        const look = { ...(lookWas ? JSON.parse(lookWas) : {}), theme: 'midnight', glow: 'strong', ambient: 'on', motion: 'heavy', cardBorder: 'accent', cardGlow: 'strong' }
        await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(JSON.stringify(look))}), window.kozo.api.settings.set('accent_color', '#a78bfa')]).then(() => true)`)
        const art = (id) => `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${id}/header.jpg`
        const withArt = (g, id) => ({ ...g, header: art(id) })
        deals.getDeals = async () => ({ at: Date.now(), cc: 'US', taste: [], wantedCount: 3,
          yours: [withArt(deal(900011, 'Smoke Old Sale'), 108710), withArt(deal(900014, 'Smoke Older Sale'), 1458140), withArt(deal(900012, 'Smoke New Sale'), 1164940)],
          alerts: [{ appid: 900013, name: 'Smoke Alert Game', state: 'reached', header: art(1172710), capsule: null, price: { finalText: '$4.99' }, targetText: '$5.00' }],
          deals: [withArt(deal(900002, 'Smoke Racer Deluxe'), 548430)] })
        // A hidden window draws nothing to capture: shown see-through, without focus or clicks.
        const wasVisible = win.isVisible()
        win.setOpacity(0); win.setIgnoreMouseEvents(true); win.showInactive()
        await ev(`location.hash = '#/plan'; location.reload(); true`); await sleep(2500)
        await go('#/deals', 3500)
        fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'discounts-new-mine.png'), (await wc.capturePage()).toPNG())
        await ev(`document.querySelector('[data-deals-tab="deals"]')?.click(); true`); await sleep(1500)
        fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'discounts-new-deals.png'), (await wc.capturePage()).toPNG())
        if (!wasVisible) win.hide()
        win.setOpacity(1); win.setIgnoreMouseEvents(false)
        await ev(`Promise.all([window.kozo.api.settings.set('appearance', ${JSON.stringify(lookWas || '{}')}), window.kozo.api.settings.set('accent_color', ${JSON.stringify(accentWas || '')})]).then(() => true)`)
        await go('#/deals?tab=mine', 1200)
      }
      await ev(`document.querySelector('[data-deals-new-item="900012"]')?.click(); true`); await sleep(1000)
      check('Discounts: a game named at the top opens its window', await ev(`!!document.querySelector('[role=dialog]')`))
      await escape()
      await ev(`document.querySelector('[data-deals-tab="deals"]')?.click(); true`); await sleep(400)
      check('Discounts: on Deals the line stays, with a way to My games', await ev(`document.querySelector('[data-deals-tab="deals"]')?.getAttribute('aria-selected') === 'true' && /Show in My games/.test(document.querySelector('[data-deals-new-strip]')?.innerText || '')`))
      deals.unseenDetails = realDetails
      sendAll('deals:changed', 0); await sleep(300)
    }
    deals.getDeals = realDeals; deals.markSeen = realMark; steamApi.searchGames = realSearch
  }
  }

  if (want('endless')) {
  // ── Games like and Discounts load more as you scroll, no button (the maker's ask). Steam is
  // stubbed with made-up ids, so nothing goes online. ──
  {
    const before = errors.length
    const steamApi = require(path.join(root, 'electron', 'services', 'steamApi.js'))
    const deals = require(path.join(root, 'electron', 'services', 'deals.js'))
    const real = { similarGames: steamApi.similarGames, similarMore: steamApi.similarMore, getDeals: deals.getDeals, moreDeals: deals.moreDeals, markSeen: deals.markSeen }
    const likeGame = (appid, i) => ({ appid, name: `Smoke Like ${i}`, pct: 99 - Math.floor(i / 3), shared: ['Roguelike'], header: null, capsule: null,
      reviews: { count: 1000, pct: 90 }, release: null, releasedAt: Date.now() - i * 86400000, soon: false, developers: [] })
    let similarCalls = 0, moreCalls = 0
    steamApi.similarGames = async (id) => { similarCalls++; return { seed: { appid: id, name: 'Smoke Seed', tags: [] }, top: 1, more: true, partial: false, games: Array.from({ length: 60 }, (_, i) => likeGame(900600 + i, i)) } }
    steamApi.similarMore = async () => { moreCalls++; await sleep(300); return { more: false, games: Array.from({ length: 30 }, (_, i) => likeGame(900700 + i, 60 + i)) } }
    const scrollEnd = (sel) => ev(`(() => { const m = document.querySelector(${JSON.stringify(sel)}); let p = m?.parentElement; while (p && !/auto|scroll/.test(getComputedStyle(p).overflowY)) p = p.parentElement; (p || document.scrollingElement).scrollTop = 1e9; return !!m })()`)
    const likeIds = () => ev(`[...document.querySelectorAll('[data-like-card]')].map(c => Number(c.dataset.likeCard))`)
    await go('#/like?app=900599', 1800)
    const first = await likeIds()
    check('Games like scroll: starts with 24 cards', first.length === 24, String(first.length))
    check('Games like scroll: no Show more button', await ev(`![...document.querySelectorAll('.app-main button')].some(b => /show more/i.test(b.innerText)) && !!document.querySelector('[data-like-more]')`))
    let seen = first
    for (let i = 0; i < 14 && !(await ev(`!!document.querySelector('[data-like-end]')`)); i++) { await scrollEnd('[data-like-more]'); await sleep(450); seen = await likeIds() }
    check('Games like scroll: reaches every game, each once', seen.length === 90 && new Set(seen).size === 90, `${seen.length} cards`)
    check('Games like scroll: the cards already seen keep their places', first.every((id, i) => seen[i] === id))
    check('Games like scroll: Steam is asked once for each part', similarCalls === 1 && moreCalls === 1, `similar ${similarCalls}, more ${moreCalls}`)
    check('Games like scroll: the end says so', /That's every game like Smoke Seed/.test(await ev(`document.querySelector('[data-like-end]')?.innerText || ''`)) && await ev(`!document.querySelector('[data-like-more]')`))

    const deal = (appid, i) => ({ appid, name: `Smoke Deal ${i}`, header: null, capsule: null, score: 90 - (i % 50), match: 10, low: null, tags: [], why: [],
      price: { pct: 50, final: 999, finalText: '$9.99', original: 1999, originalText: '$19.99', endsAt: null }, reviews: { pct: 90, count: 1200, label: 'Very Positive' } })
    const base = { at: Date.now(), cc: 'US', taste: [], wantedCount: 0, yours: [], alerts: [] }
    let dealMore = 0
    const firstDeals = Array.from({ length: 50 }, (_, i) => deal(900800 + i, i))
    deals.getDeals = async () => ({ ...base, more: true, deals: firstDeals })
    deals.moreDeals = async () => { dealMore++; await sleep(300); return { ...base, more: false, deals: [...firstDeals, ...Array.from({ length: 30 }, (_, i) => deal(900900 + i, 50 + i))] } }
    deals.markSeen = async () => true
    await go('#/deals', 1800)
    const dealCount = () => ev(`document.querySelectorAll('[data-deals-grid] > *').length`)
    const d0 = await dealCount()
    check('Discounts scroll: starts with 36 deals', d0 === 36, String(d0))
    check('Discounts scroll: no Show more button', await ev(`![...document.querySelectorAll('.app-main button')].some(b => /show more/i.test(b.innerText)) && !!document.querySelector('[data-deals-more]')`))
    let dn = d0
    for (let i = 0; i < 12 && !(await ev(`!!document.querySelector('[data-deals-end]')`)); i++) { await scrollEnd('[data-deals-more]'); await sleep(450); dn = await dealCount() }
    check('Discounts scroll: the next page of sales comes in as you scroll', dn === 80 && dealMore === 1, `${dn} cards, asked ${dealMore} times`)
    check('Discounts scroll: the end says so', await ev(`!!document.querySelector('[data-deals-end]') && !document.querySelector('[data-deals-more]')`))

    Object.assign(steamApi, { similarGames: real.similarGames, similarMore: real.similarMore })
    Object.assign(deals, { getDeals: real.getDeals, moreDeals: real.moreDeals, markSeen: real.markSeen })
    await go('#/', 600)
    check('Endless lists: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('extras')) {
  // ── Badges, quick search (Ctrl+K), achievement guides, the picked-games tray (the maker's asks) ──
  {
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const gid = seeded[0]
    // Badges on the Profile: earned and locked with progress.
    await go('#/profile', 2000)
    const badges = await ev(`(() => { const c = document.querySelector('[data-badges]'); return c ? { n: c.querySelectorAll('[data-badge]').length, text: c.innerText } : null })()`)
    check('badges: the Profile shows them, earned and locked', !!badges && badges.n >= 15 && /of \d+ earned/.test(badges.text) && /100 hours club/.test(badges.text), JSON.stringify(badges)?.slice(0, 160))
    // A badge newly earned shows a toast once: a 4-hour session earns Marathon.
    const settingsQ = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const xpTracker = require(path.join(root, 'electron', 'services', 'xpTracker.js'))
    const ov = require(path.join(root, 'electron', 'overlayWindow.js'))
    const sent = []
    const realBadge = ov.sendBadge
    ov.sendBadge = (d) => sent.push(d)
    xpTracker.check({ reason: 'test' })   // records what's earned now
    const st = Date.now() - 6 * 3600e3
    db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds) VALUES (?, ?, ?, ?)').run(gid, new Date(st).toISOString(), new Date(st + 4.5 * 3600e3).toISOString(), 16200)
    xpTracker.check({ reason: 'test' })
    check('badges: a newly earned one shows a toast', sent.some(b => b.key === 'marathon'), JSON.stringify(sent))
    const again = sent.length
    xpTracker.check({ reason: 'test' })
    check('badges: and only once', sent.length === again)
    ov.sendBadge = realBadge
    check('badges: the Marathon badge is earned on the Profile', await ev(`window.kozo.api.stats.badges().then(r => r.data.list.find(b => b.key === 'marathon')?.earned === true)`))

    // Quick search: Ctrl+K, a game from the Library, Enter opens its page.
    await go('#/', 1200)
    await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })); true`); await sleep(500)
    check('quick search: Ctrl+K opens it', await ev(`!!document.querySelector('[data-quick-search] input')`))
    await ev(`(() => { const i = document.querySelector('[data-quick-search] input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'smoke alp'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await sleep(700)
    const qs = await ev(`[...document.querySelectorAll('[data-quick-search] [data-qs-kind]')].map(b => b.dataset.qsKind + ':' + b.innerText.trim()).join(' | ')`)
    check('quick search: finds the Library game', /game:Smoke Alpha/.test(qs), qs)
    await ev(`document.querySelector('[data-quick-search] input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); true`); await sleep(900)
    check('quick search: Enter opens the game page and closes', (await ev('location.hash')) === '#/game/' + gid && await ev(`!document.querySelector('[data-quick-search]')`), await ev('location.hash'))
    await ev(`document.querySelector('[data-quick-search-btn]')?.click(); true`); await sleep(400)
    await ev(`(() => { const i = document.querySelector('[data-quick-search] input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, 'discou'); i.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await sleep(500)
    check('quick search: the sidebar button opens it, and pages are found', /page:Discounts/.test(await ev(`[...document.querySelectorAll('[data-quick-search] [data-qs-kind]')].map(b => b.dataset.qsKind + ':' + b.innerText.trim()).join(' | ')`)))
    await ev(`document.querySelector('[data-quick-search] input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`); await sleep(300)
    check('quick search: Esc closes it', await ev(`!document.querySelector('[data-quick-search]')`))

    // Guide on a locked achievement.
    db.prepare("INSERT OR IGNORE INTO achievements (game_id, steam_api_name, display_name, description, global_unlock_percent) VALUES (?, 'SMOKE_LOCKED', 'Smoke Locked One', 'Do the thing', 12.5)").run(gid)
    // Its own button: the game can have other locked achievements from earlier parts (on the release machine, ACH00 came first).
    const lockedId = db.prepare("SELECT id FROM achievements WHERE game_id = ? AND steam_api_name = 'SMOKE_LOCKED'").get(gid)?.id
    await go('#/', 600)   // leave the page first: the same address again doesn't reload it
    await go('#/game/' + gid, 1800)
    await ev(`[...document.querySelectorAll('[role=tab]')].find(t => /Achievements/.test(t.innerText))?.click(); true`); await sleep(800)
    const opened = []
    const shell = require('electron').shell
    const realOpen = shell.openExternal
    shell.openExternal = async (u) => { opened.push(u) }
    check('guide: a locked achievement has a Guide button', await ev(`!!document.querySelector('[data-ach-guide="${lockedId}"]')`))
    await ev(`document.querySelector('[data-ach-guide="${lockedId}"]')?.click(); true`); await sleep(400)
    const menu = await ev(`[...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] button')].map(b => b.innerText.trim()).join(' | ')`)
    check('guide: it offers YouTube and Google', /YouTube/.test(menu) && /Google/.test(menu), menu || await ev(`document.querySelectorAll('[data-ach-guide]').length + ' guides, ' + document.querySelectorAll('[role=menu]').length + ' menus, hash ' + location.hash + ', dialogs ' + document.querySelectorAll('[role=dialog]').length`))
    await ev(`[...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] button')].find(b => /YouTube/.test(b.innerText))?.click(); true`); await sleep(400)
    shell.openExternal = realOpen
    check('guide: YouTube searches for the game and the achievement', opened.some(u => /youtube\.com\/results/.test(u) && /Smoke%20Locked%20One/.test(u)), JSON.stringify(opened))
    db.prepare("DELETE FROM achievements WHERE steam_api_name = 'SMOKE_LOCKED'").run()

    // The picked-games tray: a long name stays on one line.
    await go('#/game-list', 1500)
    await ev(`[...document.querySelectorAll('button')].find(b => /Add games/.test(b.innerText))?.click(); true`); await sleep(800)
    const chipH = await ev(`(async () => {
      const d = document.querySelector('[role=dialog]')
      const tab = [...d.querySelectorAll('button')].find(b => /Paste a list/i.test(b.innerText))
      if (!tab) return 'no paste tab'
      tab.click(); await new Promise(r => setTimeout(r, 300))
      const ta = d.querySelector('textarea'); if (!ta) return 'no textarea'
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      set.call(ta, 'Need for Speed: Most Wanted - Black Edition of a Very Long Name'); ta.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise(r => setTimeout(r, 300))
      const b = [...d.querySelectorAll('button')].find(x => /Find|Match|Add these|Look up/i.test(x.innerText)); b?.click()
      await new Promise(r => setTimeout(r, 2500))
      const chip = d.querySelector('[class*=chip] [class*=chipName]')?.parentElement
      return chip ? chip.getBoundingClientRect().height : 'no chip'
    })()`)
    check('Add to Game List: a long picked name stays on one line', typeof chipH !== 'number' || chipH <= 28, String(chipH))
    await escape()
  }
  }

  if (want('tray')) {
  // ── Tray: Windows' own menu (the KoZo popup was slow to open, the maker's call) ──
  {
    const watcher = require(path.join(root, 'electron', 'services', 'processWatcher.js'))
    const labels = (m) => (m ? m.items.map(i => i.label).filter(Boolean) : [])
    const find = (m, label) => (m ? m.items.find(i => i.label === label) : null)
    const menu = require(path.join(root, 'electron', 'tray.js')).currentMenu()
    check('tray: the menu builds', !!menu)
    check('tray: has a way into KoZo and out', labels(menu).includes('Open KoZo') && labels(menu).includes('Quit KoZo'), labels(menu).join(' | '))
    // Pause tracking, Jump back in and "Nothing played today" were taken out (the maker's call).
    check('tray: no Pause tracking, Jump back in or Nothing played today', !labels(menu).some(l => /Pause tracking|Resume tracking|Jump back in|Nothing played today/.test(l)), labels(menu).join(' | '))
    check('tray: Big Picture and Statistics are there', labels(menu).includes('Big Picture') && labels(menu).includes('Statistics'), labels(menu).join(' | '))
  }
  // In the tray KoZo lets go of what only the window's pages use (lib/trayMemory.js); each comes
  // back from its file when asked, and the pages still show.
  {
    const before = errors.length
    const deals = require(path.join(root, 'electron', 'services', 'deals.js'))
    const manifest = require(path.join(root, 'electron', 'services', 'saveManifest.js'))
    await ev(`location.hash = '#/upcoming'; true`); await sleep(2500)
    await ev(`location.hash = '#/deals'; true`); await sleep(2500)
    const was = { deals: JSON.stringify(deals.stored()?.data ?? null), games: manifest.status().games }
    // The calendar keeps its memory while its file is being saved (its first visit here asks Steam).
    const calendar = require(path.join(root, 'electron', 'services', 'steamCalendar.js'))
    let waited = 0
    while (!calendar.dropMemory() && waited < 15000) { await sleep(250); waited += 250 }
    if (waited) console.log(`  (the calendar was still being read or saved for ${waited} ms)`)
    const r = require(path.join(root, 'electron', 'lib', 'trayMemory.js')).release()
    // Discounts keeps its answer while it is asking Steam (here, offline, it can still be asking).
    check('tray memory: what only the window uses is let go', r.dropped.includes('steamApi') && r.dropped.includes('steamCalendar') && r.after <= r.before, JSON.stringify(r))
    check('tray memory: Discounts come back from their file, the same', JSON.stringify(deals.stored()?.data ?? null) === was.deals)
    check('tray memory: the save list comes back, the same', manifest.status().games === was.games, `${manifest.status().games} vs ${was.games}`)
    for (const [hash, sel] of [['#/upcoming', '[data-upcoming-tab]'], ['#/deals', '[data-deals-search]']]) {
      await ev(`location.hash = ${JSON.stringify(hash)}; true`); await sleep(3000)
      check(`tray memory: ${hash} still shows`, await ev(`!!document.querySelector(${JSON.stringify(sel)}) && (document.querySelector('.app-main')?.innerText || '').trim().length > 20`))
    }
    check('tray memory: no errors after it', errors.length === before, errors.slice(before).join(' | '))
    await ev(`location.hash = '#/'; true`); await sleep(1000)
  }
  }

  if (want('unknown')) {
  // A game that isn't in KoZo is really run (a harmless Windows program under a game's name):
  // KoZo notices it, keeps its time, asks in a card, and the time comes in once it's added.
  {
    const before = errors.length
    const { spawn } = require('child_process')
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const pw = require(path.join(root, 'electron', 'services', 'processWatcher.js'))
    const ug = require(path.join(root, 'electron', 'services', 'unknownGames.js'))
    const overlay = require(path.join(root, 'electron', 'overlayWindow.js'))
    const realSend = overlay.sendUnknownGame
    const told = []
    overlay.sendUnknownGame = (d) => told.push(d)
    // Not under Temp: nothing in a temp folder is taken for a game.
    const home = path.join(os.homedir(), `kozo-smoke-unknown-${process.pid}`)
    const dir = path.join(home, 'Smoke Forgotten', 'Binaries', 'Win64')
    const exe = 'SmokeForgotten-Win64-Shipping.exe'
    fs.mkdirSync(dir, { recursive: true })
    fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE'), path.join(dir, exe))
    const child = spawn(path.join(dir, exe), ['-n', '120', '127.0.0.1'], { stdio: 'ignore', windowsHide: true })
    const stored = () => JSON.parse(settings.getSetting(ug.SETTING) || '[]')
    const card = () => ev(`document.querySelector('[data-unknown-game]')?.innerText || ''`)
    try {
      for (let i = 0; i < 20 && !stored().length; i++) { pw.nudge(); await sleep(3000) }
      const g = stored()[0]
      check('Forgotten game: KoZo notices it and keeps when it started', g?.exe_name.toLowerCase() === exe.toLowerCase() && g.plays.length === 1, JSON.stringify(stored()))
      check('Forgotten game: the overlay says so once', told.length === 1 && told[0].exe_name.toLowerCase() === exe.toLowerCase(), JSON.stringify(told))
      child.kill(); await sleep(500)
      check('Forgotten game: no card for under a minute', (await card()) === '')
      // As if it had been played for 80 minutes.
      ug.save(); const list = stored(); list[0].plays = [{ s: Date.now() - 100 * 60000, e: Date.now() - 20 * 60000, idle: 0 }]
      settings.setSetting(ug.SETTING, JSON.stringify(list)); ug.reset()
      await ev(`location.reload(); true`); await sleep(2500)
      const text = await card()
      check('Forgotten game: the card names it and its time', /Smoke Forgotten/i.test(text) && /1h\s*20m/.test(text) && !/[–—]/.test(text), text)
      if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'unknown-card.png'), (await wc.capturePage()).toPNG())
      await ev(`document.querySelector('[data-unknown-add]')?.click(); true`); await sleep(1800)
      const add = await ev(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? { text: d.innerText, values: [...d.querySelectorAll('input')].map(i => i.value) } : null })()`)
      check('Forgotten game: Add opens Add Game with its name', !!add && add.values.some(v => /Smoke Forgotten/i.test(v)), JSON.stringify(add)?.slice(0, 300))
      await escape()
      const r = await ev(`window.kozo.api.games.add(${JSON.stringify({ name: 'Smoke Forgotten', exe_name: exe, install_path: dir, source: 'manual' })})`)
      const id = r?.data?.id
      const ses = db.prepare('SELECT * FROM sessions WHERE game_id = ?').all(id)
      const game = db.prepare('SELECT * FROM games WHERE id = ?').get(id)
      check('Forgotten game: its time comes in with it', ses.length === 1 && ses[0].duration_seconds === 4800 && game.total_playtime_seconds === 4800 && !!game.first_played_at && game.last_played_at === ses[0].ended_at, JSON.stringify({ ses, game }).slice(0, 400))
      await sleep(600)
      check('Forgotten game: the card is gone and nothing is left to bring in', (await card()) === '' && stored().length === 0)
      db.prepare('DELETE FROM sessions WHERE game_id = ?').run(id); db.prepare('DELETE FROM game_list WHERE game_id = ?').run(id); db.prepare('DELETE FROM games WHERE id = ?').run(id)

      // "Not now" waits for the next play, "Not a game" is for good.
      const put = (plays) => { settings.setSetting(ug.SETTING, JSON.stringify([{ exe_name: exe, path: path.join(dir, exe), plays, toasts: 3, hiddenAt: 0 }])); ug.reset() }
      const play = { s: Date.now() - 60 * 60000, e: Date.now() - 30 * 60000, idle: 0 }
      put([play]); await ev(`location.reload(); true`); await sleep(2500)
      await ev(`document.querySelector('[data-unknown-later]')?.click(); true`); await sleep(600)
      check('Forgotten game: Not now hides it but keeps its time', (await card()) === '' && stored()[0]?.plays.length === 1 && stored()[0].hiddenAt > 0, JSON.stringify(stored()))
      put([play]); await ev(`location.reload(); true`); await sleep(2500)
      await ev(`document.querySelector('[data-unknown-never]')?.click(); true`); await sleep(600)
      check('Forgotten game: Not a game is for good', (await card()) === '' && !stored().length && ug.isNever(path.join(dir, exe)) && ug.found(exe, path.join(dir, exe), Date.now()) === null)
      check('Forgotten game: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
    } finally {
      try { child.kill() } catch {}
      overlay.sendUnknownGame = realSend
      await sleep(500)
      try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    }
  }
  }

  if (want('report')) {
  // Settings > About > Report a problem: everything is on screen first, with who you are left out.
  {
    const before = errors.length
    const { shell, app: eapp } = require('electron')
    const logs = path.join(eapp.getPath('userData'), 'logs')
    fs.mkdirSync(logs, { recursive: true })
    fs.appendFileSync(path.join(logs, `kozo-${new Date().toISOString().slice(0, 10)}.log`),
      `[${new Date().toISOString()}] [WARN] smoke failed {"path":${JSON.stringify(path.join(os.homedir(), 'secret.txt'))},"mail":"smoke@example.com"}\n`)
    const opened = []
    const realOpen = shell.openExternal
    shell.openExternal = async (u) => { opened.push(u) }
    await go('#/settings?tab=about', 1200)
    await ev(`document.querySelector('[data-report-open]')?.click(); true`); await sleep(900)
    const win = await ev(`document.querySelector('[data-report]')?.innerText || ''`)
    const user = path.basename(os.homedir())
    check('Report: the window shows the version, Windows and the log', /KoZo \d+\.\d+/.test(win) && /Windows/.test(win) && /smoke failed/.test(win), win.slice(0, 400))
    check('Report: the Windows name and the email are taken out', !win.includes(`Users\\${user}`) && !/smoke@example/.test(win) && /<user>/.test(win) && /<email>/.test(win), win.slice(-300))
    check('Report: GitHub waits for a few words', await ev(`document.querySelector('[data-report-github]').disabled`))
    await ev(`(() => { const t = document.querySelector('#report-what'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Smoke problem'); t.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await sleep(200)
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'report.png'), (await wc.capturePage()).toPNG())
    await ev(`document.querySelector('[data-report-github]').click(); true`); await sleep(800)
    const q = opened[0] ? new URL(opened[0]) : null
    check('Report: Open on GitHub fills in a new issue and posts nothing', opened.length === 1 && q.pathname.endsWith('/issues/new') && q.searchParams.get('title') === 'Smoke problem' && !q.searchParams.get('body').includes(`Users\\${user}`), opened[0]?.slice(0, 200))
    await escape()
    await ev(`document.querySelector('[data-idea-open]')?.click(); true`); await sleep(500)
    const waits = await ev(`document.querySelector('[data-idea-github]')?.disabled === true`)
    await ev(`(() => { const t = document.querySelector('#idea-what'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(t, 'Smoke idea'); t.dispatchEvent(new Event('input', { bubbles: true })); return true })()`); await sleep(200)
    if (process.env.SMOKE_SHOT_DIR) fs.writeFileSync(path.join(process.env.SMOKE_SHOT_DIR, 'idea.png'), (await wc.capturePage()).toPNG())
    await ev(`document.querySelector('[data-idea-github]').click(); true`); await sleep(600)
    const iq = opened[1] ? new URL(opened[1]) : null
    check('Suggest a feature: waits for words, then fills in a page on GitHub, with no log', waits && opened.length === 2 && iq.pathname.endsWith('/issues/new') && iq.searchParams.get('title') === 'Idea: Smoke idea' && !/Log|Windows/.test(iq.searchParams.get('body')), opened[1]?.slice(0, 300))
    shell.openExternal = realOpen
    await escape()
    check('Report: no errors', errorsSince(before).length === 0, errorsSince(before).join(' | '))
  }
  }

  if (want('icon')) {
  // ── The icon in the accent color (appIcon.js, services/shortcutIcon.js; the maker: "the
  // logo for each color", everywhere) ──
  {
    const appIcon = require(path.join(root, 'electron', 'appIcon.js'))
    const trayMod = require(path.join(root, 'electron', 'tray.js'))
    const middle = (img) => {
      if (!img || img.isEmpty()) return null
      const { width, height } = img.getSize()
      const bmp = img.toBitmap()   // BGRA
      const i = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4
      return [bmp[i + 2], bmp[i + 1], bmp[i], bmp[i + 3]]
    }
    const near = (px, rgb) => !!px && px[3] > 200 && rgb.every((v, k) => Math.abs(px[k] - v) <= 3)
    const was = await wc.executeJavaScript(`window.kozo.api.settings.get('accent_color').then(r => r && r.data)`)
    const tSet = Date.now()
    await wc.executeJavaScript(`window.kozo.api.settings.set('accent_color', '#4ade80')`)
    const setMs = Date.now() - tSet
    check('icon: a new color reaches the window and tray', appIcon.currentIconColor() === '#4ade80', String(appIcon.currentIconColor()))
    check('icon: the tray is drawn in it', near(middle(trayMod.currentImage()), [74, 222, 128]), JSON.stringify(middle(trayMod.currentImage())))
    const t0 = Date.now(); appIcon.applyAccentIcon('#f472b6'); const ms = Date.now() - t0
    check('icon: switching color is quick (under 30 ms, nothing freezes)', ms < 30, `${ms} ms (save round trip ${setMs} ms)`)
    check('icon: a second color, pink', near(middle(trayMod.currentImage()), [244, 114, 182]), JSON.stringify(middle(trayMod.currentImage())))
    appIcon.applyAccentIcon('#ffffff')
    const white = trayMod.currentImage()
    let rim = false
    if (white) { const b = white.toBitmap(); for (let i = 0; i < b.length; i += 4) if (b[i + 3] > 60 && b[i] < 140) { rim = true; break } }
    check('icon: white gets a grey rim so it shows on a light taskbar', rim)
    // Shortcuts: a throwaway folder, never the real Desktop or Start menu.
    const { shell } = require('electron')
    const dir = path.join(tmp, 'shortcuts'); fs.mkdirSync(dir, { recursive: true })
    const ours = path.join(dir, 'KoZo.lnk'), other = path.join(dir, 'Other.lnk')
    const otherExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'notepad.exe')
    shell.writeShortcutLink(ours, 'create', { target: process.execPath })
    shell.writeShortcutLink(other, 'create', { target: otherExe })
    const sc = require(path.join(root, 'electron', 'services', 'shortcutIcon.js'))
    const changed = await sc.update('#4ade80', { dirs: [dir], exe: process.execPath })
    const read = (p) => { try { return shell.readShortcutLink(p) } catch { return {} } }
    check("icon: KoZo's shortcut points at the green icon", /kozo-4ade80\.ico$/i.test(read(ours).icon || '') && fs.existsSync(read(ours).icon || ''), read(ours).icon)
    check("icon: another program's shortcut is left alone", !read(other).icon || !/kozo-/i.test(read(other).icon), read(other).icon)
    check('icon: only one shortcut changed', changed.length === 1, changed.join(' | '))
    check('icon: done again, nothing is rewritten', (await sc.update('#4ade80', { dirs: [dir], exe: process.execPath })).length === 0)
    await sc.update('#a78bfa', { dirs: [dir], exe: process.execPath })
    check("icon: purple goes back to the program's own icon", String(read(ours).icon || '').toLowerCase() === process.execPath.toLowerCase(), read(ours).icon)
    check('icon: outside the installed app, real shortcuts are never touched', (await sc.update('#4ade80')).length === 0)
    await wc.executeJavaScript(`window.kozo.api.settings.set('accent_color', ${JSON.stringify(was || '#a78bfa')})`)
  }
  }

  // ── Moving to another PC (a player's question, issue #55): a game uninstalled, removed from the
  // Library or deleted from KoZo keeps its save backups; one .kozo file brings them to another PC,
  // where the game, added again, finds its restore points and they restore. LAST: it empties the
  // library twice (the other PC, with games of its own, then a new one).
  if (want('movepc')) {
    const before = errors.length
    const { dialog, shell } = require('electron')
    const ipc = require(path.join(root, 'electron', 'ipc.js'))
    const call = async (ch, ...a) => { const r = await ipc.invoke(ch, ...a); if (!r?.ok) throw new Error(`${ch}: ${r?.error}`); return r.data }
    const db = require(path.join(root, 'electron', 'db', 'database.js')).getDb()
    const settings = require(path.join(root, 'electron', 'db', 'queries', 'settings.js'))
    const saveBackup = require(path.join(root, 'electron', 'services', 'saveBackup.js'))
    const home = path.join(os.homedir(), `kozo-smoke-move-${process.pid}`)
    const pack = path.join(home, 'moving.kozo')
    const real = { save: dialog.showSaveDialog, open: dialog.showOpenDialog, show: shell.showItemInFolder }
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: pack })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [pack] })
    shell.showItemInFolder = () => {}
    const mk = async (name) => {
      const dir = path.join(home, name.replace(/\s+/g, ''), 'Saves'); fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, 'slot1.sav'), `${name} progress 42`)
      const g = await call('games:add', { name, exe_name: `${name.replace(/\s+/g, '')}.exe`, install_path: path.join(home, name.replace(/\s+/g, ''), 'Game'), source: 'manual' })
      db.prepare('INSERT INTO sessions (game_id, started_at, ended_at, duration_seconds, idle_seconds) VALUES (?,?,?,?,0)').run(g.id, '2026-12-01T10:00:00.000Z', '2026-12-01T12:00:00.000Z', 7200)
      await call('saves:setPaths', g.id, [dir])
      await call('saves:backup', g.id)
      return { id: g.id, name, file: path.join(dir, 'slot1.sav') }
    }
    const vaultFolders = (name) => saveBackup.folderNames().filter(n => n.toLowerCase().startsWith(name.toLowerCase()))
    const findGame = (name) => db.prepare('SELECT * FROM games WHERE name = ?').get(name)
    const restoreCheck = async (label, name, file) => {
      const id = findGame(name)?.id ?? (await call('games:add', { name, exe_name: 'x.exe', install_path: path.join(home, 'elsewhere'), source: 'manual' })).id
      // The newest restore point of the save itself (a restore also keeps a "before-restore" one).
      const list = ((await call('saves:listBackups', id)).snapshots || []).filter(x => x.reason !== 'before-restore')
      check(`move: ${label}: the game finds its restore points`, list.length >= 1, `${list.length}; folders ${vaultFolders(name).join(' | ')}`)
      if (!list.length) return
      fs.writeFileSync(file, 'ruined')
      await call('saves:restore', id, list[0].id)
      check(`move: ${label}: the save comes back`, fs.readFileSync(file, 'utf8') === `${name} progress 42`, fs.readFileSync(file, 'utf8'))
    }
    try {
      const removed = await mk('Move Removed Game')
      const deleted = await mk('Move Deleted Game')
      const kept = await mk('Move Uninstalled Game')
      await call('games:archive', [removed.id])
      check('move: Remove from Library keeps the play history', db.prepare('SELECT COUNT(*) n FROM sessions WHERE game_id = ?').get(removed.id).n === 1)
      await call('games:delete', [deleted.id])
      check('move: Delete from KoZo leaves its save backups on disk', vaultFolders(deleted.name).length === 1, vaultFolders(deleted.name).join(' | '))
      await restoreCheck('same PC, uninstalled', kept.name, kept.file)
      await restoreCheck('same PC, deleted then added again', deleted.name, deleted.file)
      await call('pack:export')
      check('move: one .kozo file is written', fs.existsSync(pack) && fs.statSync(pack).size > 0)

      // The other PC, with a library of its own: this PC's test games and backups gone, another install.
      for (const g of [removed, deleted, kept]) db.prepare('DELETE FROM games WHERE name = ?').run(g.name)
      for (const n of [...vaultFolders(removed.name), ...vaultFolders(deleted.name), ...vaultFolders(kept.name)]) fs.rmSync(path.join(saveBackup.rootPath(), n), { recursive: true, force: true })
      settings.setSetting('install_id', `smoke-other-pc-${process.pid}`)
      await call('pack:import')
      const r1 = findGame(removed.name)
      check('move: onto a PC with games of its own, a removed game comes with its history', !!r1 && db.prepare('SELECT COUNT(*) n FROM sessions WHERE game_id = ?').get(r1?.id ?? -1).n === 1, JSON.stringify(r1 && { id: r1.id, archived: r1.is_archived }))
      await restoreCheck('another PC with games, removed', removed.name, removed.file)
      await restoreCheck('another PC with games, uninstalled', kept.name, kept.file)
      await restoreCheck('another PC with games, deleted then added', deleted.name, deleted.file)

      // A new PC: nothing in KoZo yet.
      for (const t of ['achievement_unlocks', 'achievements', 'sessions', 'playthroughs', 'game_list', 'games']) { try { db.prepare(`DELETE FROM ${t}`).run() } catch {} }
      for (const n of saveBackup.folderNames()) fs.rmSync(path.join(saveBackup.rootPath(), n), { recursive: true, force: true })
      settings.setSetting('install_id', `smoke-new-pc-${process.pid}`)
      await call('pack:import')
      const r2 = findGame(removed.name)
      check('move: onto a new PC, a removed game comes with its history', !!r2 && db.prepare('SELECT COUNT(*) n FROM sessions WHERE game_id = ?').get(r2?.id ?? -1).n === 1)
      await restoreCheck('new PC, removed', removed.name, removed.file)
      await restoreCheck('new PC, uninstalled', kept.name, kept.file)
      await restoreCheck('new PC, deleted then added', deleted.name, deleted.file)
    } catch (e) {
      check('move: ran', false, e.stack || e.message)
    } finally {
      dialog.showSaveDialog = real.save; dialog.showOpenDialog = real.open; shell.showItemInFolder = real.show
      try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
    }
    check('move: no errors in the window', errors.length === before, errors.slice(before).join(' | '))
  }

  // A game starting with KoZo in the tray: the window goes at once, not a minute into the game, and
  // opened again soon after it comes back to the page it was on.
  // Last of all: the checks above hold on to the window this one replaces.
  if (want('tray')) {
    await go('#/finished', 1500)
    check('game start: a window on screen is left alone', main.unloadForGame() === false && !!main.getMainWindow())
    main.getMainWindow().hide(); await sleep(300)
    main.unloadForGame()
    check('game start: the window in the tray goes at once', !main.getMainWindow())
    await new Promise(r => main.getOrCreateMainWindow(r)); await sleep(2500)
    const again = main.getMainWindow()
    check('game start: opened again soon after, it is on the same page', !!again && /#\/finished/.test(again.webContents.getURL()), again?.webContents.getURL())
  }

  check('no renderer errors overall', errors.length === 0, errors.join(' | '))
  finish(fail ? 1 : 0)
}).catch((e) => { check('smoke test ran', false, e.stack || e.message); finish(1) })
