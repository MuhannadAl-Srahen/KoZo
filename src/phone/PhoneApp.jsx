import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  IconHome, IconLayoutGrid, IconList, IconTag, IconCalendar, IconRefresh, IconBrandSteam, IconDeviceDesktop, IconX,
  IconSettings, IconCircleCheckFilled, IconAlertTriangle, IconArrowDown,
} from '@tabler/icons-react'
import HoneycombLogo from '../components/ui/HoneycombLogo'
import { applyAccent } from '../context/AccentColorContext'
import * as api from './api'
import { pendingRows, settleOps, failedNote } from './pending'
import { loadPrefs, savePrefs, lookFor, startTab, PHONE_TABS } from './prefs'
import { Home, Library, GameList, Discounts, Upcoming } from './pages'
import { GameSheet, ListSheet, StoreSheet, AddSheet } from './sheets'
import SettingsPage from './SettingsPage'
import { Empty, SheetLeaving } from './ui'
import { timeAgo } from '../lib/utils'
import s from './phone.module.css'

// KoZo on your phone. Reads what KoZo on the PC last sent (cloud/, services/cloudSync.js)
// and queues changes for the PC. It never starts a game.

const TABS = [
  { key: 'home', label: 'Home', Icon: IconHome },
  { key: 'library', label: 'Library', Icon: IconLayoutGrid },
  { key: 'list', label: 'Game List', Icon: IconList },
  { key: 'deals', label: 'Discounts', Icon: IconTag },
  { key: 'upcoming', label: 'Upcoming', Icon: IconCalendar },
]
// While the app is open and in front: every 10 s, so a change made on the PC shows here
// within seconds (the maker: "it's not change at the same time even if I refresh").
const REFRESH_MS = 10 * 1000
const PULL_AT = 70   // px pulled down at the top of a page to refresh

const systemLight = () => !!window.matchMedia?.('(prefers-color-scheme: light)').matches

// The PC's look (the profile part) and this phone's own settings, on the page.
function applyLook(pcLook, prefs) {
  const look = lookFor(pcLook, prefs, systemLight())
  const root = document.documentElement
  root.dataset.theme = look.theme
  root.dataset.motion = look.motion
  root.style.setProperty('--text-scale', String(look.textScale))
  applyAccent(look.accent)
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', getComputedStyle(root).getPropertyValue('--bg').trim() || '#10101a')
}

// "Add to home screen", once, until put there or dismissed.
function InstallHint({ prompt, onInstall }) {
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem('kozo:installHint') === 'no' } catch { return false }
  })
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone
  if (standalone || hidden) return null
  const ios = /iPhone|iPad/i.test(navigator.userAgent)
  const close = () => { setHidden(true); try { localStorage.setItem('kozo:installHint', 'no') } catch {} }
  return (
    <div className={s.install} data-phone-install="">
      <HoneycombLogo size={22} />
      <div>
        <b>Put KoZo on your home screen</b>
        <span>{prompt ? 'It opens like an app, full screen.' : ios ? "Tap Safari's Share button, then Add to Home Screen." : "In Chrome's menu, tap Install app."}</span>
      </div>
      {prompt && <button type="button" className={s.btn} onClick={async () => { await onInstall(); close() }}>Install</button>}
      <button type="button" className={s.iconBtn} onClick={close} aria-label="Not now"><IconX size={16} /></button>
    </div>
  )
}

function SignIn() {
  return (
    <div className={s.signIn} data-phone-signin="">
      <span className={s.signInLogo}><HoneycombLogo size={64} /></span>
      <h1>KoZo on your phone</h1>
      <p>Your Game List, Discounts, Upcoming and Library, anywhere. Changes you make here reach KoZo on your PC.</p>
      <a className={s.steamBtn} href="/auth/steam?to=phone"><IconBrandSteam size={20} /> Sign in through Steam</a>
      <p className={s.muted}>Use the same Steam account you signed in with on your PC, in KoZo's Settings, Phone.</p>
      <p className={s.muted} data-phone-signin-safe="">You sign in on Steam's own page. KoZo never sees your password; Steam only tells it your public Steam ID.</p>
    </div>
  )
}

// Pull down at the top of a page to refresh: the arrow follows the finger, turns into a
// spinner past PULL_AT and the page refreshes on release.
function usePullToRefresh(onRefresh, enabled) {
  const [pull, setPull] = useState(0)
  const start = useRef(null)
  useEffect(() => {
    if (!enabled) return
    const down = (e) => { start.current = window.scrollY <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null }
    const move = (e) => {
      if (start.current == null) return
      const d = e.touches[0].clientY - start.current
      if (d <= 0 || window.scrollY > 0) { setPull(0); return }
      setPull(Math.min(120, d * 0.55))
    }
    const up = () => {
      if (start.current == null) return
      start.current = null
      setPull(p => { if (p >= PULL_AT) onRefresh(); return 0 })
    }
    window.addEventListener('touchstart', down, { passive: true })
    window.addEventListener('touchmove', move, { passive: true })
    window.addEventListener('touchend', up)
    window.addEventListener('touchcancel', up)
    return () => {
      window.removeEventListener('touchstart', down)
      window.removeEventListener('touchmove', move)
      window.removeEventListener('touchend', up)
      window.removeEventListener('touchcancel', up)
    }
  }, [onRefresh, enabled])
  return pull
}

export default function PhoneApp() {
  const [meInfo, setMeInfo] = useState(undefined)          // undefined = checking, null = signed out
  const [parts, setParts] = useState(null)
  const [ops, setOps] = useState([])
  const [prefs, setPrefsState] = useState(loadPrefs)
  const [tab, setTabState] = useState(() => { let last = null; try { last = localStorage.getItem('kozo:tab') } catch {} return startTab(loadPrefs(), last) })
  const [dir, setDir] = useState(0)                         // which way the page slides in
  const [sheet, setSheet] = useState(null)                  // { kind, ... }
  const [settingsOpen, setSettingsOpen] = useState(false)   // false | true | 'leaving'
  const [syncing, setSyncing] = useState(false)
  const [syncedAt, setSyncedAt] = useState(null)
  const [offline, setOffline] = useState(false)
  const [toast, setToast] = useState(null)                 // { text, tone, id }
  const [installPrompt, setInstallPrompt] = useState(null)
  const opsRef = useRef(ops)
  opsRef.current = ops
  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const pcLook = useRef(null)

  const setPrefs = useCallback((fn) => {
    setPrefsState(prev => {
      const next = typeof fn === 'function' ? fn(prev) : { ...prev, ...fn }
      savePrefs(next)
      applyLook(pcLook.current, next)
      return next
    })
  }, [])

  const flash = useCallback((text, tone = 'ok') => {
    const id = Date.now()
    setToast({ text, tone, id })
    setTimeout(() => setToast(t => (t?.id === id ? null : t)), tone === 'ok' ? 2600 : 6000)
  }, [])

  // The look at once (before any answer), and again when the phone's light or dark changes.
  useEffect(() => {
    applyLook(null, prefsRef.current)
    const mq = window.matchMedia?.('(prefers-color-scheme: light)')
    const on = () => applyLook(pcLook.current, prefsRef.current)
    mq?.addEventListener?.('change', on)
    const install = (e) => { e.preventDefault(); setInstallPrompt(e) }
    window.addEventListener('beforeinstallprompt', install)
    return () => { mq?.removeEventListener?.('change', on); window.removeEventListener('beforeinstallprompt', install) }
  }, [])
  const install = useCallback(async () => {
    if (!installPrompt) return
    installPrompt.prompt()
    await installPrompt.userChoice.catch(() => {})
    setInstallPrompt(null)
  }, [installPrompt])

  const takeLook = (p) => {
    const look = p?.profile?.data?.look
    if (look) { pcLook.current = look; applyLook(look, prefsRef.current) }
  }

  // What the phone kept from last time shows at once.
  useEffect(() => {
    Promise.all([api.load('parts'), api.load('ops', [])]).then(([p, o]) => {
      if (p) setParts(p)
      setOps(o || [])
      takeLook(p)
    })
  }, [])

  const keepOps = useCallback(async (next) => { setOps(next); await api.save('ops', next) }, [])

  const meAt = useRef(0)
  const sync = useCallback(async (force = false) => {
    setSyncing(true)
    try {
      if (force || Date.now() - meAt.current > 60e3) {
        const info = await api.me()
        setMeInfo(info)
        meAt.current = Date.now()
      }
      let next = opsRef.current
      next = await api.sendOps(next)
      next = await api.checkOps(next)
      const fresh = await api.refreshParts(await api.load('parts'))
      setParts(fresh)
      takeLook(fresh)
      const before = next
      next = settleOps(next, fresh?.list?.updated_at)
      const failed = before.filter(o => !o.done && next.find(n => n.id === o.id)?.done && failedNote(o))
      if (failed.length) flash(failedNote(failed[0]), 'warn')
      await keepOps(next)
      setOffline(false)
      setSyncedAt(Date.now())
    } catch (e) {
      if (e.status === 401) { setMeInfo(null) } else { setOffline(true); setMeInfo(m => m === undefined ? false : m) }
    } finally { setSyncing(false) }
  }, [keepOps, flash])

  useEffect(() => {
    sync()
    const t = setInterval(() => { if (document.visibilityState === 'visible' && prefsRef.current.autoRefresh) sync() }, REFRESH_MS)
    const vis = () => { if (document.visibilityState === 'visible') sync() }
    document.addEventListener('visibilitychange', vis)
    window.addEventListener('online', vis)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); window.removeEventListener('online', vis) }
  }, [sync])

  const tabRef = useRef(tab)
  tabRef.current = tab
  // The page slides in from the side of the tab tapped; the tab you're on scrolls to the top.
  const setTab = useCallback((t) => {
    const prev = tabRef.current
    if (prev === t) { window.scrollTo({ top: 0, behavior: 'smooth' }); return }
    setDir(PHONE_TABS.indexOf(t) > PHONE_TABS.indexOf(prev) ? 1 : -1)
    setTabState(t)
  }, [])
  useEffect(() => { try { localStorage.setItem('kozo:tab', tab) } catch {} ; window.scrollTo(0, 0) }, [tab])

  // Sheets and Settings: one history entry while either is open, so the phone's Back button
  // closes the top one.
  // Closing slides them out first (unless Animations is Off), then they go.
  const layers = useRef({ sheet: false, settings: false })
  layers.current = { sheet: !!sheet && !sheet.leaving, settings: settingsOpen === true }
  const animate = () => prefsRef.current.motion !== 'off'
  const sheetTimer = useRef(null)
  const dropSheet = useCallback(() => {
    if (!animate()) { setSheet(null); return }
    setSheet(v => (v ? { ...v, leaving: true } : v))
    clearTimeout(sheetTimer.current)
    sheetTimer.current = setTimeout(() => setSheet(v => (v?.leaving ? null : v)), 220)
  }, [])
  const dropSettings = useCallback(() => {
    if (!animate()) { setSettingsOpen(false); return }
    setSettingsOpen(o => (o ? 'leaving' : o))
    setTimeout(() => setSettingsOpen(o => (o === 'leaving' ? false : o)), 240)
  }, [])
  const openSheet = useCallback((v) => {
    if (!history.state?.layer) history.pushState({ layer: true }, '')
    setSheet(v)
  }, [])
  const closeSheet = useCallback(() => {
    if (history.state?.layer && !layers.current.settings) history.back()   // popstate drops it
    else dropSheet()
  }, [dropSheet])
  const openSettings = useCallback(() => {
    if (!history.state?.layer) history.pushState({ layer: true }, '')
    setSettingsOpen(true)
  }, [])
  const closeSettings = useCallback(() => {
    if (history.state?.layer && !layers.current.sheet) history.back()
    else dropSettings()
  }, [dropSettings])
  useEffect(() => {
    const pop = () => {
      if (layers.current.sheet) {
        dropSheet()
        if (layers.current.settings) history.pushState({ layer: true }, '')   // Settings is still open
      } else dropSettings()
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [dropSheet, dropSettings])

  // A change: shown at once, kept on the phone, then sent.
  const change = useCallback(async (type, payload) => {
    const op = api.newOp(type, payload)
    const next = [...opsRef.current, op]
    await keepOps(next)
    flash(type === 'list.add' ? 'Added. On its way to your PC.' : type === 'list.remove' ? 'Removed. On its way to your PC.' : 'Saved. On its way to your PC.')
    if (prefsRef.current.haptics) { try { navigator.vibrate?.(18) } catch {} }
    try { await keepOps(await api.sendOps(next)) } catch { setOffline(true) }
  }, [keepOps, flash])

  const pull = usePullToRefresh(useCallback(() => sync(true), [sync]), !sheet && !settingsOpen && meInfo !== null)

  const profile = parts?.profile?.data || null
  const library = parts?.library?.data || null
  const deals = parts?.deals?.data || null
  const rows = useMemo(() => pendingRows(parts?.list?.data?.rows || [], ops), [parts?.list, ops])
  const sales = useMemo(() => new Map((deals?.yours || []).filter(d => d.price?.pct > 0).map(d => [d.appid, d])), [deals])
  const rowByApp = (appid) => rows.find(r => r.steam_app_id === appid) || null
  const rowByGame = (gid) => rows.find(r => r.game_id === gid) || null
  const waitingCount = ops.filter(o => !o.done).length

  if (meInfo === undefined && !parts) return <div className={s.boot}><span className={s.bootLogo}><HoneycombLogo size={56} /></span></div>
  if (meInfo === null) return <SignIn />

  const openRow = (r) => openSheet({ kind: 'row', id: r.id })
  const openGame = (g) => g && openSheet({ kind: 'game', id: g.id })
  const openStore = (g) => openSheet({ kind: 'store', game: g })
  const sheetRow = sheet?.kind === 'row' ? rows.find(r => String(r.id) === String(sheet.id)) : null
  const title = TABS.find(t => t.key === tab)?.label
  const tabIndex = Math.max(0, TABS.findIndex(t => t.key === tab))

  return (
    <div className={s.app}>
      <header className={s.top}>
        <HoneycombLogo size={24} />
        <h1 className={s.topTitle} key={tab}>{tab === 'home' ? 'KoZo' : title}</h1>
        <span className={s.topSpacer} />
        <button type="button" className={s.iconBtn} onClick={() => sync(true)} aria-label="Refresh" data-phone-refresh="">
          <IconRefresh size={19} className={syncing ? 'spin' : ''} />
        </button>
        <button type="button" className={s.iconBtn} onClick={openSettings} aria-label="Settings" data-phone-settings-btn="">
          <IconSettings size={20} />
        </button>
      </header>

      {pull > 0 && (
        <div className={s.pull} style={{ '--pull': `${pull}px` }} aria-hidden="true">
          <span className={`${s.pullDot} ${pull >= PULL_AT ? s.pullReady : ''}`} style={{ transform: `rotate(${pull * 3}deg)` }}>
            {pull >= PULL_AT ? <IconRefresh size={18} /> : <IconArrowDown size={18} />}
          </span>
        </div>
      )}

      {waitingCount > 0 && !offline && (
        <div className={s.waitBar} data-phone-waiting="">
          <IconDeviceDesktop size={16} />
          <div>
            <b>{waitingCount} change{waitingCount === 1 ? '' : 's'} on the way to your PC</b>
            <span>{meInfo?.pcSeen && Date.now() - meInfo.pcSeen < 3 * 60e3
              ? 'KoZo on your PC is on: it takes them within a few seconds.'
              : `They reach your PC the next time KoZo runs there${meInfo?.pcSeen ? ` (last seen ${timeAgo(new Date(meInfo.pcSeen).toISOString())})` : ''}.`}</span>
          </div>
        </div>
      )}
      {offline && <div className={s.offline}>Offline. Showing what your PC last sent{waitingCount ? '; your changes will be sent when you are back online' : ''}.</div>}

      <main className={s.main}>
        <InstallHint prompt={installPrompt} onInstall={install} />
        <div key={tab} className={s.pageIn} style={{ '--dir': dir }} data-phone-view={tab}>
          {!parts?.profile
            ? <Empty icon={<IconDeviceDesktop size={30} />} title="Waiting for your PC"
                text="Open KoZo on your PC and sign in with the same Steam account: Settings, Phone." />
            : tab === 'home' ? <Home profile={profile} now={parts?.now?.data} library={library} onOpenGame={openGame} />
            : tab === 'library' ? <Library library={library} onOpenGame={openGame} />
            : tab === 'list' ? <GameList rows={rows} sales={sales} onOpenRow={openRow} onAdd={() => openSheet({ kind: 'add' })} />
            : tab === 'deals' ? <Discounts deals={deals} rows={rows} onOpenStore={openStore} onOpenRow={openRow} />
            : <Upcoming upcoming={parts?.upcoming?.data} rows={rows} onOpenRow={openRow} onOpenStore={openStore} />}
        </div>
      </main>

      {toast && (
        <button type="button" key={toast.id} className={`${s.toast} ${toast.tone === 'warn' ? s.toastWarn : ''}`} onClick={() => setToast(null)} data-phone-toast="">
          {toast.tone === 'warn' ? <IconAlertTriangle size={18} /> : <IconCircleCheckFilled size={18} className={s.toastCheck} />}
          <span>{toast.text}</span>
        </button>
      )}

      <nav className={s.nav} aria-label="KoZo" style={{ '--tab': tabIndex }}>
        <span className={s.navPill} aria-hidden="true" />
        {TABS.map(t => (
          <button key={t.key} type="button" className={`${s.navBtn} ${tab === t.key ? s.navOn : ''}`} aria-current={tab === t.key ? 'page' : undefined} onClick={() => setTab(t.key)} data-phone-tab={t.key}>
            <t.Icon size={22} stroke={1.7} />
            <span>{t.label}</span>
          </button>
        ))}
      </nav>

      <SheetLeaving.Provider value={!!sheet?.leaving}>
      {sheet?.kind === 'game' && <GameSheet game={library?.games?.find(g => g.id === sheet.id)} row={rowByGame(sheet.id)} onClose={closeSheet} onOpenRow={openRow} />}
      {sheet?.kind === 'row' && sheetRow && <ListSheet key={sheetRow.id} row={sheetRow} onClose={closeSheet} onChange={change} />}
      {sheet?.kind === 'store' && <StoreSheet game={sheet.game} row={rowByApp(sheet.game.appid)} cc={deals?.cc} onClose={closeSheet} onOpenRow={openRow} onAdd={(p) => change('list.add', p)} />}
      {sheet?.kind === 'add' && <AddSheet rows={rows} onClose={closeSheet} onOpenStore={openStore} />}
      </SheetLeaving.Provider>
      {settingsOpen && (
        <SettingsPage leaving={settingsOpen === 'leaving'} prefs={prefs} setPrefs={setPrefs} profile={profile} meInfo={meInfo} syncedAt={syncedAt}
          onClose={closeSettings} onSync={() => sync(true)} syncing={syncing} installPrompt={installPrompt} onInstall={install}
          onSignedOut={() => { setSettingsOpen(false); setMeInfo(null); api.save('parts', null); api.save('ops', []); setParts(null); setOps([]) }} />
      )}
    </div>
  )
}
