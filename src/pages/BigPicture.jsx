import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  IconPlayerPlayFilled, IconX, IconClock, IconTrophy, IconDice5, IconCalendar, IconSearch, IconStarFilled,
  IconArrowLeft, IconLoader2, IconCheck, IconHistory, IconDeviceGamepad2, IconHeart, IconExternalLink, IconInfoCircle,
  IconAdjustments, IconDots,
} from '@tabler/icons-react'
import { formatPlaytime, timeAgo, parseGenres, formatDateTime } from '../lib/utils'
import GeneratedCover from '../components/ui/GeneratedCover'
import HoneycombLogo from '../components/ui/HoneycombLogo'
import ContextMenu from '../components/ui/ContextMenu'
import InfoModal from '../components/ui/InfoModal'
import PickForMeModal from '../components/modals/PickForMeModal'
import RateGameModal from '../components/modals/RateGameModal'
import AchImg from '../components/ui/AchImg'
import { ratingColor } from '../components/ui/RatingPicker'
import { setZoomLock, useAppearance, DEFAULT_BIG_PICTURE } from '../context/AppearanceContext'
import BigPictureCustomize from '../components/bigpicture/BigPictureCustomize'
import { heroOf, posterOf, useHeroArt } from '../lib/heroArt'
import useCardCover from '../lib/useCardCover'
import { smoothScroll } from '../lib/smoothScroll'
import s from './BigPicture.module.css'

// Big Picture: KoZo full screen for the couch and the TV.
// - Tabs Home / Library / Up next (LB / RB on a controller), and a search (Y).
// - Home: the focused game's art fills the screen, with one shelf of covers under it at a time:
//   Continue playing, Up next (+ Pick for me), Favorites, Recently added (up / down, the wheel or
//   their names). Customize > Layout has rows of covers and a grid instead.
// - A (or a click) on a game opens its own screen (/big?game=<id>): big art,
//   Play, rating, achievements and recent sessions. B goes back.
// - Play shows "Starting…" until KoZo sees the game running, then gets out of
//   the way (minimizes). When that session ends, KoZo comes back to the front
//   with a "Session done" card.
// It renders without the sidebar (see App.jsx) and keeps the window full screen.

const TABS = [
  { key: 'home',    label: 'Home' },
  { key: 'library', label: 'Library' },
  { key: 'next',    label: 'Up next' },
]
const START_WAIT_MS = 20000
const WHEEL_REST_MS = 350   // one turn of the wheel, one shelf
// At least this many cards at the start of the current and neighbouring Home shelves load
// before a slide. They are inside a clipped scroller, so loading="lazy" only starts fetching
// them once the row moves into view, and covers popped in during the motion. The Home layout
// raises this to what fits the screen (a 4K TV shows more than 10 across).
const PRELOAD_CARDS = 10
// Pointer focus waits this long after the last scroll frame of the rows.
const SCROLL_IDLE_MS = 90
// Only touch a data flag when it changes: setting it on every animation frame invalidated styles.
function setFlag(el, name, on) {
  if (el && el.hasAttribute(name) !== on) el.toggleAttribute(name, on)
}
// The page is laid out for 1600 x 900 and grows with a bigger screen: its sizes stop at a most, so
// on a 1440p or 4K screen the text and buttons came out desktop-sized.
const tvZoom = (w, h) => 0.85 * Math.max(1, Math.min(w / 1600, h / 900))
// On this PC right now (installCheck keeps it true). Home and Up next show only these, and Play is
// never offered for another (the maker: 34 of 42 games here were uninstalled, each with a Play button).
const isHere = (g) => g.is_installed !== 0
const LIBRARY_KEY = 'kozo:bp:library'   // 'all', else installed only

// Customize > Covers > Wide: the game's stored wide art, else its cover.
// decoding="sync", never "async": every game you point at draws its 4K banner, and after about 14
// Chromium drops decoded covers to make room. Async ones were decoded later and never painted
// again, so covers went blank until you left the page (18 of 32 hovers; none with sync).
function Poster({ g, wide = false, small = false, eager = false }) {
  const [failed, setFailed] = useState(false)
  const imgRef = useRef(null)
  const src = wide && g.hero_local_path ? heroOf(g) : posterOf(g, { card: small })
  // Decode the shelf about to slide in ahead of time, so the first frame of the slide doesn't
  // decode a screenful of covers itself (the images are still decoding="sync" at paint).
  useEffect(() => {
    if (!eager || !src) return
    imgRef.current?.decode?.().catch(() => {})
  }, [eager, src])
  return src && !failed
    ? <img ref={imgRef} src={src} alt="" loading={eager ? 'eager' : 'lazy'} decoding="sync" onError={() => setFailed(true)} />
    : <GeneratedCover name={g.name} />
}

function Clock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15000)
    return () => clearInterval(t)
  }, [])
  return <span className={s.clock}>{now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
}

// `first`: where the controller ring lands when the screen opens (lib/gamepadNav.js).
// Memoized with Row: changing shelf only moves the rows, so 50 cards aren't redrawn mid-slide.
const Card = React.memo(function Card({ g, live, wide, small, first, eager, onOpen, onHoverGame, onFocusGame, onMenu }) {
  const away = !isHere(g) && !live
  return (
    <div className={`${s.card} ${away ? s.cardOff : ''}`} data-gpnav="" data-game-id={g.id} data-away={away ? '' : undefined} data-gpautofocus={first ? '' : undefined}
      onMouseEnter={() => onHoverGame?.(g)}
      onContextMenu={(e) => { e.preventDefault(); onMenu(e, g) }}>
      <button type="button" className={s.cardBtn} data-gpclick="" onClick={() => onOpen(g)} onFocus={() => onFocusGame?.(g)} title={g.name}>
        <span className={s.cardArt}>
          <Poster g={g} wide={wide} small={small} eager={eager} />
          {live && <span className={s.cardLive}><span className={s.liveDot} /> Playing</span>}
          {away && <span className={s.cardAway}>Not installed</span>}
        </span>
        <span className={s.cardName}>{g.name}</span>
      </button>
    </div>
  )
})

// A row only as wide as its games: two short ones share a line (BigPicture.module.css .rows).
// `named` false: the shelf names above the row say it (ShelfNames).
const Row = React.memo(function Row({ title, Icon, games, lead, named = true, first = false, eagerCount = 0, ...cardProps }) {
  return (
    <section className={s.row} data-gprow="" aria-label={title}>
      {named && <h2 className={s.rowTitle}><Icon size={22} /> {title}</h2>}
      <div className={s.rowScroll}>
        {lead}
        {games.map((g, i) => <Card key={g.id} g={g} live={cardProps.liveIds?.has(g.id)} first={first && i === 0} eager={i < eagerCount} {...cardProps} />)}
      </div>
    </section>
  )
})

// The shelves by name, the one on screen lit. A controller changes shelf with up / down.
function ShelfNames({ shelves, at, onPick }) {
  return (
    <div className={s.shelfNames}>
      {shelves.map(({ title }, i) => (
        <button key={title} type="button" className={`${s.shelfName} ${i === at ? s.shelfOn : ''}`} aria-pressed={i === at} onClick={() => onPick(i)}>{title}</button>
      ))}
    </div>
  )
}

// The game's own screen inside Big Picture.
function GameScreen({ g, live, liveMin, onPlay, onRate, onMenu }) {
  const [ach, setAch] = useState(null)
  const [sessions, setSessions] = useState(null)
  useEffect(() => {
    let alive = true
    window.kozo?.api?.achievements?.listForGame?.(g.id).then(r => { if (alive) setAch(r?.ok ? r.data || [] : []) })
    window.kozo?.api?.sessions?.getForGame?.(g.id).then(r => { if (alive) setSessions(r?.ok ? (r.data || []).slice(0, 5) : []) })
    return () => { alive = false }
  }, [g.id, g.total_playtime_seconds])
  const genres = parseGenres(g).slice(0, 4)
  const total = ach?.length || 0
  const unlocked = (ach || []).filter(a => a.unlocked_at)
  const pct = total ? Math.round((unlocked.length / total) * 100) : 0
  const recent = [...unlocked].sort((a, b) => new Date(b.unlocked_at) - new Date(a.unlocked_at)).slice(0, 4)
  // Next to unlock: the most common locked ones first (easiest wins).
  const next = (ach || []).filter(a => !a.unlocked_at && !a.is_hidden)
    .sort((a, b) => (b.global_unlock_percent || 0) - (a.global_unlock_percent || 0)).slice(0, 4)
  const score = g.rating ? Math.round(g.rating) : null
  const here = isHere(g) || live

  return (
    <div className={s.game} key={g.id}>
      <div className={s.gameTop}>
        <div className={s.gameCover}><Poster g={g} /></div>
        <div className={s.gameInfo}>
          {live && <span className={s.livePill}><span className={s.liveDot} /> Playing now{liveMin ? `, ${liveMin} min` : ''}</span>}
          <h1 className={s.gameName}>{g.name}</h1>
          {genres.length > 0 && <div className={s.heroGenres}>{genres.join('  ·  ')}</div>}
          <div className={s.heroMeta}>
            <span><IconClock size={20} /> {g.total_playtime_seconds > 0 ? formatPlaytime(g.total_playtime_seconds) : 'Not played yet'}</span>
            {g.last_played_at && <span><IconCalendar size={20} /> {timeAgo(g.last_played_at)}</span>}
            {total > 0 && (
              <span className={s.heroAch}>
                <IconTrophy size={20} /> {unlocked.length}/{total}
                <span className={s.heroAchBar}><span style={{ width: `${pct}%` }} /></span>
              </span>
            )}
          </div>
          <div className={s.heroActions}>
            {here
              ? (
                <button type="button" className={s.playBtn} onClick={() => onPlay(g)} disabled={!!live} data-gpautofocus="" data-bp-play>
                  <IconPlayerPlayFilled size={26} /> {live ? 'Playing' : 'Play'}
                </button>
              )
              : <span className={s.awayNote} data-bp-away>Not installed on this PC</span>}
            <button type="button" className={s.ghostBtn} onClick={() => onRate(g)} data-gpautofocus={here ? undefined : ''}>
              {score
                ? <><IconStarFilled size={20} style={{ color: ratingColor(score) }} /> {score}/10</>
                : <><IconStarFilled size={20} /> Rate</>}
            </button>
            <button type="button" className={s.ghostBtn} onClick={(e) => onMenu(e, g)}><IconDots size={20} /> Options</button>
          </div>
        </div>
      </div>

      <div className={s.gamePanels}>
        {total > 0 && (
          <section className={s.panel}>
            <h2 className={s.panelTitle}><IconTrophy size={22} /> Achievements <span className={s.panelCount}>{pct}%</span></h2>
            {next.length > 0 && <div className={s.panelSub}>Up next to unlock</div>}
            <div className={s.achList}>
              {next.map(a => (
                <div key={a.id} className={s.ach} data-gpnav="">
                  <AchImg src={a.icon_url || a.icon_locked_url} className={s.achIconLocked} fallback={<span className={s.achIconBlank} />} />
                  <span className={s.achText}>
                    <span className={s.achName}>{a.display_name}</span>
                    <span className={s.achSub}>{a.global_unlock_percent != null ? `${a.global_unlock_percent.toFixed(1)}% of players have it` : a.description || ''}</span>
                  </span>
                </div>
              ))}
            </div>
            {recent.length > 0 && <div className={s.panelSub}>Recently unlocked</div>}
            <div className={s.achList}>
              {recent.map(a => (
                <div key={a.id} className={s.ach} data-gpnav="">
                  <AchImg src={a.icon_url} fallback={<span className={s.achIconBlank} />} />
                  <span className={s.achText}>
                    <span className={s.achName}>{a.display_name}</span>
                    <span className={s.achSub}>{timeAgo(a.unlocked_at)}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>
        )}
        <section className={s.panel}>
          <h2 className={s.panelTitle}><IconHistory size={22} /> Recent sessions</h2>
          {sessions === null ? null : sessions.length ? (
            <div className={s.sessList}>
              {sessions.map(x => (
                <div key={x.id} className={s.sess} data-gpnav="">
                  <span className={s.sessWhen}>{formatDateTime(x.started_at)}</span>
                  <span className={s.sessDur}>{formatPlaytime(x.duration_seconds || 0)}</span>
                  {x.achievements_unlocked > 0 && <span className={s.sessAch}><IconTrophy size={16} /> {x.achievements_unlocked}</span>}
                </div>
              ))}
            </div>
          ) : <div className={s.panelEmpty}>No sessions yet.{here ? ' Press Play to start one.' : ''}</div>}
        </section>
      </div>
    </div>
  )
}

// Full-screen card while a game starts.
function Launching({ g, stage, onCancel }) {
  const { src } = useHeroArt(g)
  return (
    <div className={s.overlay} role="dialog" aria-label={`Starting ${g.name}`}>
      {src && <img className={s.overlayArt} src={src} alt="" />}
      <div className={s.overlayShade} />
      <div className={s.overlayBody}>
        <div className={s.overlayCover}><Poster g={g} /></div>
        <div className={s.overlayText}>
          {stage === 'starting'
            ? <><IconLoader2 size={36} className="spin" /><span className={s.overlayTitle}>Starting {g.name}</span><span className={s.overlaySub}>KoZo starts tracking as soon as the game is running.</span></>
            : <><IconLoader2 size={36} className="spin" /><span className={s.overlayTitle}>Still waiting for {g.name}</span><span className={s.overlaySub}>Some games take a moment, or open a launcher first.</span></>}
          <button type="button" className={s.ghostBtn} onClick={onCancel} data-gpautofocus="">
            <IconArrowLeft size={20} /> Back
          </button>
        </div>
      </div>
    </div>
  )
}

// Shown when a game started from Big Picture closes.
function SessionDone({ done, onClose, onPlay, onRate }) {
  const { g, seconds, achievements } = done
  const { src } = useHeroArt(g)
  return (
    <div className={s.overlay} role="dialog" aria-label="Session done">
      {src && <img className={s.overlayArt} src={src} alt="" />}
      <div className={s.overlayShade} />
      <div className={s.overlayBody}>
        <div className={s.overlayCover}><Poster g={g} /></div>
        <div className={s.overlayText}>
          <span className={s.doneKicker}><IconCheck size={20} /> Session done</span>
          <span className={s.overlayTitle}>{g.name}</span>
          <div className={s.doneStats}>
            <span className={s.doneStat}><strong>{formatPlaytime(seconds || 0)}</strong> played</span>
            <span className={s.doneStat}><strong>{achievements || 0}</strong> achievement{achievements === 1 ? '' : 's'}</span>
            <span className={s.doneStat}><strong>{formatPlaytime(g.total_playtime_seconds || 0)}</strong> in total</span>
          </div>
          <div className={s.heroActions}>
            <button type="button" className={s.playBtn} onClick={onClose} data-gpautofocus=""><IconCheck size={24} /> Done</button>
            <button type="button" className={s.ghostBtn} onClick={() => onPlay(g)}><IconPlayerPlayFilled size={20} /> Play again</button>
            <button type="button" className={s.ghostBtn} onClick={() => onRate(g)}><IconStarFilled size={20} /> Rate</button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function BigPicture() {
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const openId = Number(params.get('game')) || null
  const [games, setGames] = useState(null)
  const [upNextIds, setUpNextIds] = useState([])
  const [ratings, setRatings] = useState({})   // game id → rating (Game List row)
  const [level, setLevel] = useState(null)
  const [focusGame, setFocus] = useState(null)
  const [tab, setTab] = useState('home')
  const [shelfAt, setShelfAt] = useState(0)   // Home's shelf on screen (the art layout)
  const shelfAtRef = useRef(0)
  const [preloadShelf, setPreloadShelf] = useState(null)   // shelf picked by name, loaded before it arrives
  const [preloadCards, setPreloadCards] = useState(PRELOAD_CARDS)   // cards per shelf that fit the screen
  const scrollingRowsRef = useRef(false)
  const scrollIdleRef = useRef(0)
  const rowsRef = useRef(null)
  // Its own size, whatever the app's UI scale (zoomed again by that, the page overflowed).
  useEffect(() => { setZoomLock(tvZoom); return () => setZoomLock(null) }, [])
  const [query, setQuery] = useState('')
  const [installedOnly, setInstalledOnly] = useState(() => { try { return localStorage.getItem(LIBRARY_KEY) !== 'all' } catch { return true } })
  const pickLibrary = (only) => { setInstalledOnly(only); try { localStorage.setItem(LIBRARY_KEY, only ? 'installed' : 'all') } catch {} }
  const [ctx, setCtx] = useState(null)
  const [msg, setMsg] = useState(null)
  const [picking, setPicking] = useState(false)
  const [rating, setRating] = useState(null)
  const [launch, setLaunch] = useState(null)   // { g, stage: 'starting' | 'waiting' }
  const [done, setDone] = useState(null)       // { g, seconds, achievements }
  const [live, setLive] = useState([])         // running sessions
  const launchedRef = useRef(new Set())        // games started from here
  const launchRef = useRef(null)
  launchRef.current = launch
  const rootRef = useRef(null)
  const searchRef = useRef(null)

  // Full screen while open; back to a normal window on the way out.
  useEffect(() => {
    document.documentElement.setAttribute('data-bigpicture', '')
    window.kozo?.api?.app?.setFullScreen?.(true)
    return () => {
      document.documentElement.removeAttribute('data-bigpicture')
      window.kozo?.api?.app?.setFullScreen?.(false)
    }
  }, [])

  async function load() {
    const [gRes, lRes, aRes, xRes] = await Promise.all([
      window.kozo?.api?.games?.list?.(),
      window.kozo?.api?.gameList?.list?.({ status: 'want_to_play', limit: 500 }),
      window.kozo?.api?.gameList?.list?.({ limit: 5000 }),
      window.kozo?.api?.stats?.xp?.(),
    ])
    const list = (gRes?.ok ? gRes.data || [] : []).filter(g => !g.is_archived && !g.is_hidden)
    const rows = lRes?.ok ? (lRes.data?.items || lRes.data || []) : []
    const all = aRes?.ok ? (aRes.data?.items || aRes.data || []) : []
    const rate = {}
    for (const r of all) if (r.game_id && r.rating) rate[r.game_id] = r.rating
    setRatings(rate)
    setGames(list.map(g => ({ ...g, rating: rate[g.id] || null })))
    setUpNextIds(rows.map(r => r.game_id).filter(Boolean))
    if (xRes?.ok) setLevel(xRes.data?.level ?? null)
  }
  useEffect(() => {
    load()
    const off = window.kozo?.events?.onGameUpdated?.(() => load())
    return () => off?.()
  }, [])

  // What's running right now, and the launch / session-done flow.
  useEffect(() => {
    const refresh = () => window.kozo?.api?.sessions?.active?.().then(r => setLive(r?.ok ? (r.data || []) : []))
    refresh()
    const running = (gameId) => {
      refresh()
      const l = launchRef.current
      if (l && Number(gameId) === l.g.id) {
        setLaunch(null)
        window.kozo?.api?.app?.minimize?.()   // the game gets the screen
      }
    }
    const offs = [
      window.kozo?.events?.onSessionStarted?.((x) => running(x?.game_id)),
      window.kozo?.events?.onSessionDetected?.((x) => running(x?.gameId)),
      window.kozo?.events?.onSessionUndetected?.(refresh),
      window.kozo?.events?.onSessionDiscarded?.(refresh),
      window.kozo?.events?.onSessionEnded?.(({ session } = {}) => {
        refresh()
        load()
        const id = Number(session?.game_id)
        if (!id || !launchedRef.current.has(id)) return
        launchedRef.current.delete(id)
        window.kozo?.api?.app?.bringToFront?.()
        setGames(cur => {
          const g = (cur || []).find(x => x.id === id)
          // The list still holds the playtime from before this session.
          if (g) setDone({ g: { ...g, total_playtime_seconds: (g.total_playtime_seconds || 0) + (session.duration_seconds || 0) }, seconds: session.duration_seconds, achievements: session.achievements_unlocked })
          return cur
        })
      }),
    ]
    const t = setInterval(refresh, 30000)
    return () => { offs.forEach(o => o?.()); clearInterval(t) }
  }, [])
  const liveIds = useMemo(() => new Set(live.map(x => x.gameId ?? x.game_id)), [live])

  // Starting… turns into "still waiting" when the game takes a while.
  useEffect(() => {
    if (launch?.stage !== 'starting') return
    const t = setTimeout(() => setLaunch(l => (l ? { ...l, stage: 'waiting' } : l)), START_WAIT_MS)
    return () => clearTimeout(t)
  }, [launch?.g?.id, launch?.stage])

  const rows = useMemo(() => {
    const every = games || []
    const byId = new Map(every.map(g => [g.id, g]))
    const list = every.filter(g => isHere(g) || liveIds.has(g.id))
    const recent = list.filter(g => g.last_played_at)
      .sort((a, b) => new Date(b.last_played_at) - new Date(a.last_played_at)).slice(0, 14)
    const hereIds = new Set(list.map(g => g.id))
    const upNext = upNextIds.filter(id => hereIds.has(id)).map(id => byId.get(id))
    // Not the ones Continue playing already shows: both rows were often the same games.
    const inRecent = new Set(recent.map(g => g.id))
    const added = list.filter(g => !inRecent.has(g.id)).sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)).slice(0, 14)
    const favorites = list.filter(g => g.is_favorite)
    const all = [...every].sort((a, b) => a.name.localeCompare(b.name))
    return { recent, upNext, added, favorites, all, byId, here: all.filter(g => hereIds.has(g.id)) }
  }, [games, upNextIds, liveIds])
  rowsRef.current = rows

  const q = query.trim().toLowerCase()
  const found = (list) => (q ? list.filter(g => g.name.toLowerCase().includes(q)) : list)
  const libraryList = found(installedOnly ? rows.here : rows.all)
  const awayCount = installedOnly ? found(rows.all).length - libraryList.length : 0
  const opened = openId ? rows.byId.get(openId) : null

  // The hero follows the controller ring too (gamepadNav sets data-gpfocus).
  useEffect(() => {
    const root = rootRef.current
    if (!root || !games) return
    const byId = new Map(games.map(g => [String(g.id), g]))
    const mo = new MutationObserver(() => {
      const el = root.querySelector('[data-gpfocus][data-game-id]')
      if (el) setFocus(byId.get(el.dataset.gameId) || null)
    })
    mo.observe(root, { subtree: true, attributes: true, attributeFilter: ['data-gpfocus'] })
    return () => mo.disconnect()
  }, [games])
  useEffect(() => {
    if (!focusGame && games?.length) setFocus(rows.recent[0] || rows.here[0] || rows.all[0])
  }, [games])

  // LB / RB switch tabs (lib/gamepadNav.js sends kozo:bp-tab in Big Picture).
  useEffect(() => {
    const on = (e) => {
      if (openId) return
      setTab(t => TABS[(TABS.findIndex(x => x.key === t) + (e.detail?.step || 1) + TABS.length) % TABS.length].key)
    }
    window.addEventListener('kozo:bp-tab', on)
    return () => window.removeEventListener('kozo:bp-tab', on)
  }, [openId])
  // B on another tab (or in a search) goes to Home first: it used to leave Big Picture at once.
  useEffect(() => {
    if (openId || tab === 'home') return
    const on = (e) => { e.preventDefault(); setQuery(''); setTab('home') }
    window.addEventListener('kozo:pad-back', on)
    return () => window.removeEventListener('kozo:pad-back', on)
  }, [openId, tab])
  // A new tab or screen starts at its top.
  useEffect(() => {
    rootRef.current?.querySelector(`.${s.main}`)?.scrollTo({ top: 0 })
    rootRef.current?.removeAttribute('data-bp-rows-moved')
    rootRef.current?.removeAttribute('data-bp-scrolling')
    clearTimeout(scrollIdleRef.current)
    scrollingRowsRef.current = false
    shelfAtRef.current = 0
    setShelfAt(0)
    setPreloadShelf(null)
  }, [tab, openId])
  useEffect(() => () => clearTimeout(scrollIdleRef.current), [])

  // The pointer rests over the rows while they slide: the cards move under it, so mouseenter
  // fired for every one passing by, swapping the hero art and text on each one (and loading
  // the 4K art of cards nobody stopped on). Keep pointer focus still during the motion, and
  // once the rows rest, point at the one really under the pointer.
  function markRowsScrolling() {
    scrollingRowsRef.current = true
    setFlag(rootRef.current, 'data-bp-scrolling', true)
    clearTimeout(scrollIdleRef.current)
    scrollIdleRef.current = setTimeout(() => {
      scrollingRowsRef.current = false
      setFlag(rootRef.current, 'data-bp-scrolling', false)
      const hovered = rootRef.current?.querySelector(`.${s.card}:hover`)
      const g = hovered ? rowsRef.current?.byId.get(Number(hovered.dataset.gameId)) : null
      if (g) setFocus(g)
    }, SCROLL_IDLE_MS)
  }
  const hoverGame = useCallback((g) => {
    if (!scrollingRowsRef.current) setFocus(g)
  }, [])

  // Attributes, not state: they only change how the page is drawn. `moved` softens the cut under the
  // bar, `scrolled` (the game's name is mostly gone) dims the sharp art.
  function onMainScroll(e) {
    const { scrollTop, clientHeight } = e.currentTarget
    const root = rootRef.current
    setFlag(root, 'data-bp-moved', scrollTop > 4)
    setFlag(root, 'data-bp-scrolled', scrollTop > clientHeight * 0.2)
  }

  // Home: the banner stays and only the rows move under it, so every game you point at shows its
  // name, hours and achievements there (a player's ask; the rows used to push it off the screen).
  function onRowsScroll(e) {
    const { scrollTop, clientHeight } = e.currentTarget
    setFlag(rootRef.current, 'data-bp-rows-moved', scrollTop > 4)
    markRowsScrolling()
    // One render per shelf crossed, not one per frame of the slide.
    const at = Math.round(scrollTop / clientHeight)
    if (at !== shelfAtRef.current) {
      shelfAtRef.current = at
      setShelfAt(at)
      setPreloadShelf(cur => (cur === at ? null : cur))
    }
  }
  const goToShelf = (i) => {
    const area = rootRef.current?.querySelector('[data-gparea]')
    if (!area) return
    if (i !== shelfAtRef.current) setPreloadShelf(i)
    markRowsScrolling()
    const row = area.querySelectorAll('[data-gprow]')[i]
    smoothScroll(area, { top: row ? row.offsetTop : i * area.clientHeight })
  }
  // The wheel over the banner moves the rows too; with one shelf on screen it turns to the next one.
  const wheelAt = useRef(0)
  function onHomeWheel(e) {
    if (bp.layout === 'spotlight') {
      const now = Date.now()
      if (Math.abs(e.deltaY) < 4 || e.shiftKey || now - wheelAt.current < WHEEL_REST_MS) return
      wheelAt.current = now
      goToShelf(Math.max(0, Math.min(shelves.length - 1, shelfAt + Math.sign(e.deltaY))))
    } else if (!e.target.closest('[data-gparea]')) {
      rootRef.current?.querySelector('[data-gparea]')?.scrollBy({ top: e.deltaY })
    }
  }

  function exit() {
    if ((window.history.state?.idx ?? 0) > 0) navigate(-1)
    else navigate('/')
  }
  const openGame = useCallback((g) => navigate(`/big?game=${g.id}`), [navigate])
  const closeGame = () => navigate(-1)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.querySelector('[role="dialog"], [role="menu"]')) return
      if (document.activeElement === searchRef.current && query) { setQuery(''); return }
      if (openId) closeGame()
      else exit()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openId, query])

  async function play(g) {
    if (!g) return
    const now = rows.byId.get(g.id) || g
    if (!isHere(now)) {
      setDone(null)
      setMsg({ variant: 'warning', title: now.name, message: "This game isn't installed on this PC. Install it again and it comes back here by itself." })
      return
    }
    setDone(null)
    setLaunch({ g, stage: 'starting' })
    launchedRef.current.add(g.id)
    const res = await window.kozo?.api?.games?.launch?.(g.id)
    if (!res?.ok) {
      setLaunch(null)
      launchedRef.current.delete(g.id)
      setMsg({ variant: 'error', title: "Couldn't start the game", message: res?.error || 'KoZo could not start this game.' })
    } else if (res.data?.warning) {
      setMsg({ variant: 'warning', title: g.name, message: res.data.warning })
    }
  }

  // Customize (components/bigpicture/BigPictureCustomize.jsx): saved in appearance.bigPicture.
  const { prefs: look } = useAppearance()
  const bp = { ...DEFAULT_BIG_PICTURE, ...(look.bigPicture || {}) }
  const [customizing, setCustomizing] = useState(false)
  const menuFor = useCallback((e, g) => setCtx({ x: e.clientX || window.innerWidth / 2, y: e.clientY || window.innerHeight / 2, g }), [])
  const smallCovers = useCardCover(rootRef, `.${s.card}`, [tab, openId, games?.length, bp.size, bp.layout, bp.shape])
  const cardProps = useMemo(() => ({
    onOpen: openGame, onHoverGame: hoverGame, onFocusGame: setFocus, onMenu: menuFor, liveIds, wide: bp.shape === 'wide', small: smallCovers,
  }), [openGame, hoverGame, menuFor, liveIds, bp.shape, smallCovers])

  // How many cards are across the screen: every one of them on the shelf about to slide in
  // loads and decodes before the motion, whatever the TV's size.
  useLayoutEffect(() => {
    const box = rootRef.current
    if (!box || bp.layout !== 'spotlight') return
    const measure = () => {
      const area = box.querySelector('[data-gparea]')
      const card = area?.querySelector(`.${s.row} .${s.card}`)
      const w = card?.offsetWidth
      if (!area || !w) return
      const strip = card.closest(`.${s.rowScroll}`) || area
      const cs = getComputedStyle(strip)
      const gap = parseFloat(cs.columnGap) || 0
      const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
      const fit = Math.ceil((area.clientWidth - pad + gap) / (w + gap)) + 1
      setPreloadCards(Math.max(PRELOAD_CARDS, Math.min(24, fit)))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [tab, openId, games?.length, bp.size, bp.layout, bp.shape])

  const pickTile = useMemo(() => (
    <div className={`${s.card} ${s.pickCard}`} data-gpnav="">
      <button type="button" className={s.cardBtn} data-gpclick="" onClick={() => setPicking(true)}>
        <span className={s.cardArt}>
          <span className={s.pickInner}>
            <IconDice5 size={52} stroke={1.4} />
            <span className={s.pickLabel}>Pick for me</span>
          </span>
        </span>
        <span className={s.cardName}>KoZo chooses your next game</span>
      </button>
    </div>
  ), [])

  const shelves = [
    { title: 'Continue playing', Icon: IconDeviceGamepad2, games: rows.recent },
    { title: 'Up next', Icon: IconCalendar, games: rows.upNext, lead: pickTile },
    { title: 'Favorites', Icon: IconHeart, games: rows.favorites },
    { title: 'Recently added', Icon: IconHistory, games: rows.added },
  ].filter(x => x.games.length || x.lead)
  const oneShelf = bp.layout === 'spotlight'
  const eagerShelves = new Set([shelfAt - 1, shelfAt, shelfAt + 1])
  if (preloadShelf != null) {
    // A shelf picked by name: everything on the way there (and the target) is ready before it passes.
    const a = Math.min(shelfAt, preloadShelf), b = Math.max(shelfAt, preloadShelf)
    for (let i = a; i <= b; i++) eagerShelves.add(i)
  }

  // The game in the banner, as it is now. Home never stays on one that isn't here (pointed at in
  // the Library tab, or uninstalled meanwhile).
  const pointed = focusGame && (rows.byId.get(focusGame.id) || focusGame)
  const focus = tab !== 'home' || (pointed && (isHere(pointed) || liveIds.has(pointed.id))) ? pointed : rows.recent[0] || rows.here[0] || null
  const shown = opened || focus
  const { src: art, wide } = useHeroArt(shown, { sharp: true })
  // New art for the same game is a new picture, never the old one until the new has loaded.
  const artKey = shown && [shown.id, shown.hero_local_path || shown.banner_local_path, shown.banner_rev].join('-')
  const ach = focus?._total > 0 ? `${focus._unlocked ?? 0}/${focus._total}` : null
  const achPct = focus?._total > 0 ? Math.round(((focus._unlocked ?? 0) / focus._total) * 100) : 0
  const genres = focus ? parseGenres(focus).slice(0, 3) : []
  const liveOf = (g) => g && live.find(x => (x.gameId ?? x.game_id) === g.id)
  const minutesOf = (x) => (x?.started_at ? Math.max(1, Math.round((Date.now() - new Date(x.started_at).getTime()) / 60000)) : null)
  const focusLive = liveOf(focus)

  return (
    <div className={s.root} ref={rootRef} data-bigpicture-root="" data-bp-view={opened ? 'game' : tab}
      data-bp-layout={bp.layout} data-bp-shape={bp.shape} data-bp-size={bp.size} data-bp-corners={bp.corners} data-bp-bg={bp.bg} data-bp-bar={bp.bar}
      style={{ '--bp-focus': bp.focus || undefined, '--bp-darken': String(bp.darken / 100), '--bp-blur': `${bp.blur}px` }}>
      <div className={s.backdrop} aria-hidden="true">
        {/* The art twice: blurred and dark over the whole screen (the rows sit on its colors), and
            sharp at the top, behind the game's name, dimmed once you scroll into the rows. */}
        {art && <img key={`soft-${artKey}`} src={art} alt="" className={s.backdropSoft} />}
        {art && wide && <img key={artKey} src={art} alt="" className={s.backdropImg} />}
        <div className={s.backdropShade} />
      </div>

      <header className={s.top}>
        {opened ? (
          <button type="button" className={s.backBtn} onClick={closeGame} title="Back (B or Escape)">
            <IconArrowLeft size={22} /> Back
          </button>
        ) : (
          <span className={s.brand}><HoneycombLogo size={30} /> KoZo</span>
        )}
        {!opened && (
          <nav className={s.tabs} aria-label="Big Picture sections">
            {TABS.map(t => (
              <button key={t.key} type="button" className={`${s.tab} ${tab === t.key ? s.tabOn : ''}`} onClick={() => setTab(t.key)}
                aria-current={tab === t.key ? 'page' : undefined}>
                {t.label}
              </button>
            ))}
          </nav>
        )}
        <span className={s.topSpacer} />
        {!opened && (
          <label className={s.search}>
            <IconSearch size={20} />
            <input ref={searchRef} type="search" placeholder="Search games" value={query}
              onChange={e => { setQuery(e.target.value); if (e.target.value) setTab('library') }} aria-label="Search games"
              // With a controller the on-screen keyboard opens over it: what it finds is on the Library tab.
              onFocus={() => { if (document.documentElement.hasAttribute('data-gamepad')) setTab('library') }} />
          </label>
        )}
        {level != null && <span className={s.level}>Level {level}</span>}
        <Clock />
        {!opened && (
          <button type="button" className={s.exitBtn} onClick={() => setCustomizing(true)} title="Customize Big Picture" data-bp-customize-btn>
            <IconAdjustments size={20} stroke={2} /> Customize
          </button>
        )}
        <button type="button" className={s.exitBtn} onClick={exit} title="Leave Big Picture">
          <IconX size={20} stroke={2} /> Exit
        </button>
      </header>

      <main className={s.main} onScroll={onMainScroll}>
       <div key={opened ? `game-${opened.id}` : tab} className={s.view}>
        {opened ? (
          <GameScreen g={opened} live={!!liveOf(opened)} liveMin={minutesOf(liveOf(opened))} onPlay={play} onRate={setRating} onMenu={menuFor} />
        ) : tab === 'home' ? (
          <div className={s.home} onWheel={onHomeWheel}>
            <section className={s.hero}>
              {focus ? (
                <div key={focus.id} className={s.heroRow}>
                  <div className={s.heroInfo}>
                    {focusLive && <span className={s.livePill}><span className={s.liveDot} /> Playing now{minutesOf(focusLive) ? `, ${minutesOf(focusLive)} min` : ''}</span>}
                    <h1 className={s.heroName}>{focus.name}</h1>
                    {genres.length > 0 && <div className={s.heroGenres}>{genres.join('  ·  ')}</div>}
                    <div className={s.heroMeta}>
                      <span><IconClock size={18} /> {focus.total_playtime_seconds > 0 ? formatPlaytime(focus.total_playtime_seconds) : 'Not played yet'}</span>
                      {focus.last_played_at && <span><IconCalendar size={18} /> {timeAgo(focus.last_played_at)}</span>}
                      {ach && (
                        <span className={s.heroAch}>
                          <IconTrophy size={18} /> {ach}
                          <span className={s.heroAchBar}><span style={{ width: `${achPct}%` }} /></span>
                        </span>
                      )}
                      {focus.rating && <span><IconStarFilled size={18} style={{ color: ratingColor(Math.round(focus.rating)) }} /> {Math.round(focus.rating)}/10</span>}
                    </div>
                    <div className={s.heroActions}>
                      <button type="button" className={s.playBtn} onClick={() => play(focus)} disabled={!!focusLive} data-bp-play>
                        <IconPlayerPlayFilled size={22} /> {focusLive ? 'Playing' : 'Play'}
                      </button>
                      <button type="button" className={s.ghostBtn} onClick={() => openGame(focus)}><IconInfoCircle size={20} /> Details</button>
                    </div>
                  </div>
                </div>
              ) : games && games.length === 0 ? (
                <h1 className={s.heroName}>Your Library is empty</h1>
              ) : games ? (
                <div className={s.heroInfo}>
                  <h1 className={s.heroName}>No games installed</h1>
                  <div className={s.heroMeta}><span>The games you played before are in the Library tab, under All.</span></div>
                </div>
              ) : null}
            </section>
            {oneShelf && <ShelfNames shelves={shelves} at={Math.min(shelfAt, shelves.length - 1)} onPick={goToShelf} />}
            <div className={s.rowsArea} data-gparea="" onScroll={onRowsScroll}>
            {bp.layout === 'grid' ? (
              <div className={s.grid}>
                {pickTile}
                {rows.here.map((g, i) => <Card key={g.id} g={g} live={liveIds.has(g.id)} first={i === 0} {...cardProps} />)}
              </div>
            ) : (
              <div className={s.rows}>
                {shelves.map((shelf, i) => <Row key={shelf.title} {...shelf} named={!oneShelf} first={i === 0} eagerCount={oneShelf && eagerShelves.has(i) ? preloadCards : 0} {...cardProps} />)}
              </div>
            )}
            </div>
          </div>
        ) : (
          <div className={s.gridPage}>
            <div className={s.gridHead}>
              <h2 className={s.gridTitle}>{tab === 'next' ? 'Up next' : q ? `Results for "${query.trim()}"` : 'Library'}</h2>
              <span className={s.gridCount}>{tab === 'next' ? rows.upNext.length : libraryList.length} games</span>
              {tab === 'library' && (
                <div className={s.chips}>
                  <button type="button" className={`${s.chip} ${installedOnly ? s.chipOn : ''}`} onClick={() => pickLibrary(true)} aria-pressed={installedOnly}>Installed</button>
                  <button type="button" className={`${s.chip} ${!installedOnly ? s.chipOn : ''}`} onClick={() => pickLibrary(false)} aria-pressed={!installedOnly}>All</button>
                </div>
              )}
            </div>
            <div className={s.grid}>
              {tab === 'next' && pickTile}
              {(tab === 'next' ? rows.upNext : libraryList).map((g, i) => <Card key={g.id} g={g} live={liveIds.has(g.id)} first={i === 0} {...cardProps} />)}
            </div>
            {tab === 'library' && !libraryList.length && (
              <div className={s.panelEmpty}>
                {awayCount > 0 ? `${awayCount} ${awayCount === 1 ? "game isn't" : "games aren't"} installed. Press All to see ${awayCount === 1 ? 'it' : 'them'}.` : 'No games match.'}
              </div>
            )}
          </div>
        )}
       </div>
      </main>

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          header={{ cover: posterOf(ctx.g), name: ctx.g.name, sub: ctx.g.total_playtime_seconds > 0 ? formatPlaytime(ctx.g.total_playtime_seconds) : 'Not played yet' }}
          items={[
            isHere(ctx.g) && !liveIds.has(ctx.g.id) && { label: 'Play', Icon: IconPlayerPlayFilled, color: 'var(--a)', onClick: () => play(ctx.g) },
            !opened && { label: 'Open', Icon: IconInfoCircle, onClick: () => openGame(ctx.g) },
            { label: ctx.g.rating ? `Change rating (${Math.round(ctx.g.rating)}/10)` : 'Rate…', Icon: IconStarFilled, color: '#fbbf24', onClick: () => setRating(ctx.g) },
            { divider: true },
            { label: 'Open on the desktop', Icon: IconExternalLink, onClick: () => navigate(`/game/${ctx.g.id}`) },
          ]}
        />
      )}
      {launch && <Launching g={launch.g} stage={launch.stage} onCancel={() => { launchedRef.current.delete(launch.g.id); setLaunch(null) }} />}
      {done && !launch && <SessionDone done={done} onClose={() => setDone(null)} onPlay={play} onRate={(g) => { setDone(null); setRating(g) }} />}
      {picking && <PickForMeModal onClose={() => setPicking(false)} onChanged={load} />}
      {rating && (
        <RateGameModal
          game={{ gameId: rating.id, name: rating.name, coverUrl: posterOf(rating), rating: ratings[rating.id] || null }}
          onClose={() => { setRating(null); load() }}
        />
      )}
      {msg && <InfoModal {...msg} onClose={() => setMsg(null)} />}
      {customizing && <BigPictureCustomize onClose={() => setCustomizing(false)} />}
    </div>
  )
}
