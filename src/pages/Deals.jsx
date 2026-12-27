import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  IconDiscount2, IconRefresh, IconThumbUp, IconTrendingDown, IconClock, IconBuildingStore, IconPlus, IconCheck,
  IconSparkles, IconListCheck, IconBrandSteam, IconBell, IconSearch, IconX, IconLoader2, IconTrash,
} from '@tabler/icons-react'
import SteamGameModal from '../components/game/SteamGameModal'
import GamePrices, { lowestLine } from '../components/game/GamePrices'
import GeneratedCover from '../components/ui/GeneratedCover'
import ContextMenu from '../components/ui/ContextMenu'
import UndoBar from '../components/ui/UndoBar'
import InfoModal from '../components/ui/InfoModal'
import { storeMenuItems, alertAtLowest } from '../components/game/storeMenu'
import EmptyState from '../components/ui/EmptyState'
import { Skeleton } from '../components/ui/Skeleton'
import useCardZoom from '../lib/useCardZoom'
import CardSizeSlider from '../components/ui/CardSizeSlider'
import { timeAgo } from '../lib/utils'
import useNearEnd from '../lib/useNearEnd'
import { keepShown } from '../lib/endless'
import { matchesSearch } from '../lib/searchRank'
import { genreTags, hasGenre } from '../lib/genres'
import SearchableSelect from '../components/ui/SearchableSelect'
import useSteamTags from '../lib/useSteamTags'
import s from './Deals.module.css'
import t from '../styles/pillTabs.module.css'

// Discount games: Steam's sales ranked for YOU (services/deals.js). Two tabs (`?tab=`): Deals
// (the default: every deal with a deal score from the discount, reviews and how close it is to
// what you play) and My games (your price alerts and your Game List games on sale). My games
// used to sit above the deals, and 63 of the maker's games pushed the deals far down the page.
// CheapShark's price history says when a price is the lowest ever (or only looks like a sale).
// A game's window has a Prices tab: other stores and a price alert. Things new since the last
// look at My games carry a New pill there, and its tab says how many.

const FILTERS = [
  { key: 'all',    label: 'All' },
  { key: 'deep',   label: '75% off or more' },
  { key: 'lowest', label: 'Lowest price ever' },
  { key: 'match',  label: 'Close to your taste' },
]
const SORTS = [
  { key: 'score',   label: 'Best for you' },
  { key: 'pct',     label: 'Biggest discount' },
  { key: 'price',   label: 'Cheapest' },
  { key: 'reviews', label: 'Best reviewed' },
  { key: 'ending',  label: 'Ending soon' },
]
// The first cards, then more each time the end comes near (the maker asked for scrolling, not a
// Show more button). When those run out, the next page of Steam's sales is asked for.
const PAGE = 36
const CHUNK = 24

let dealsCache = null   // module cache: a revisit paints at once


// Check now's tooltip says whose prices these are: the country Steam's store gives this PC
// (services/deals.js). It was a line in the bar, and the maker had no need for it.
function regionName(cc) {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(cc) || cc } catch { return cc }
}

// "24% your taste" read like something bad, and a weak match says nothing worth a line.
// 35 is where the "Close to your taste" filter starts.
function tasteWord(n) { return n >= 35 ? 'Close to your taste' : n >= 20 ? 'Near your taste' : null }
function endsIn(ts) {
  if (!ts) return null
  const ms = ts - Date.now()
  if (ms <= 0) return null
  const h = Math.floor(ms / 3600000)
  if (h < 24) return `Ends in ${Math.max(1, h)}h`
  return `Ends in ${Math.floor(h / 24)}d`
}

// Another store's price under yours, in US dollars: shown instead of Steam's (the maker's call).
// Why a game's window says you have it (deals.listState ownedHow).
const OWNED_TEXT = { library: 'In your Library', steam: 'On your Steam account', marked: 'You own it' }
const usd = (n) => `$${Number(n).toFixed(2)}`

// A card: the art with the discount (and Lowest ever, or New), then a body that holds its
// own: the name over two lines and its genres, what players think with a bar, the price big,
// and when the sale ends or why it suits you. The maker found the cut-down card "a bit small,
// like it's nothing, just a pic". No score box: the score stays the sort order, unshown, and
// the window's The sale (DealFacts) keeps the long version.
const STEAM_GENRE_NAMES = new Set(['Action', 'Adventure', 'Casual', 'Indie', 'Massively Multiplayer', 'Racing', 'RPG', 'Simulation', 'Sports', 'Strategy', 'Free to Play', 'Early Access'])
// Steam's genres, as the game's window lists them (deals.js STEAM_GENRES); an answer saved before
// they were kept picks them out of its ten tags. The window is given the same list.
function dealGenres(g) { return g?.genres || (g?.tags || []).filter(t => STEAM_GENRE_NAMES.has(t)) }
function reviewTone(pct) { return pct >= 80 ? 'good' : pct >= 70 ? 'mixed' : 'low' }
// Steam's own words and how many people said so: a bare "98%" could be 98% of a dozen people.
function shortCount(n) { return n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n) }

function DealCard({ g, i, isNew, onOpen, onMenu }) {
  const ends = endsIn(g.price.endsAt)
  const taste = g.why?.length ? `You play ${g.why[0]}` : tasteWord(g.match)
  const tags = dealGenres(g).slice(0, 3)
  const was = g.elsewhere ? g.price.finalText : (g.price.originalText && g.price.original > g.price.final ? g.price.originalText : null)
  return (
    <button type="button" className={`${s.card} ${isNew ? s.cardNew : ''}`} data-gpnav onClick={() => onOpen(g)} style={{ '--i': Math.min(i, 18) }}
      onContextMenu={onMenu ? (e) => { e.preventDefault(); onMenu(e, g) } : undefined} data-deal-card={g.appid}>
      <div className={s.art}>
        {(g.header || g.capsule) && <img src={g.header || g.capsule} alt="" loading="lazy" decoding="async" />}
        <span className={s.pct}>-{g.price.pct}%</span>
        {isNew
          ? <span className={s.newTag} data-deal-new>New</span>
          : g.low === 'lowest' && <span className={s.lowTag} data-deal-lowest><IconTrendingDown size={12} stroke={2.2} /> Lowest ever</span>}
      </div>
      <div className={s.body}>
        <div className={s.head}>
          <span className={s.name} title={g.name}>{g.name}</span>
          {tags.length > 0 && <span className={s.tags}>{tags.map(t => <span key={t} className={s.tag}>{t}</span>)}</span>}
        </div>
        <div className={s.deal}>
          {g.reviews?.count > 0
            ? <span className={s.reviews} data-tone={reviewTone(g.reviews.pct)} title={`${g.reviews.pct}% of ${g.reviews.count.toLocaleString()} reviews are positive`}>
              <b>{g.reviews.label || `${g.reviews.pct}%`}</b>
              <small>{g.reviews.pct}% of {shortCount(g.reviews.count)} reviews</small>
            </span>
            : <span className={s.reviews} />}
          <span className={s.prices}>
            {was && <s className={s.was} title={g.elsewhere ? "Steam's price" : undefined}>{was}</s>}
            {g.elsewhere
              ? <b className={s.now} title={`${g.elsewhere.store}'s price (the store's US price, through CheapShark)`} data-deal-cheaper>{usd(g.elsewhere.price)}</b>
              : <b className={s.now}>{g.price.finalText}</b>}
            {g.elsewhere && <small className={s.storeTag} title={`${g.elsewhere.store}'s price, ${g.elsewhere.save}% under Steam`}>at {g.elsewhere.store}</small>}
          </span>
        </div>
        {(ends || taste || (isNew && g.low === 'lowest')) && (
          <div className={s.foot}>
            {isNew && g.low === 'lowest' && <span className={s.footLow} data-deal-lowest><IconTrendingDown size={13} /> Lowest ever</span>}
            {ends && <span><IconClock size={13} /> {ends}</span>}
            {taste && <span><IconSparkles size={13} /> {taste}</span>}
          </div>
        )}
      </div>
    </button>
  )
}

// The rest of what was on a card, at the top of the game's window: one line each, only
// the ones that say something.
function DealFacts({ g, us }) {
  if (!g?.price) return null
  const rows = []
  const ends = endsIn(g.price.endsAt)
  if (ends) rows.push([IconClock, ends.replace('Ends in', 'The sale ends in')])
  if (g.low === 'lowest') rows.push([IconTrendingDown, 'This is its lowest price ever.'])
  else if (g.low === 'near') rows.push([IconTrendingDown, 'Close to its lowest price ever.'])
  else if (g.low === 'above') rows.push([IconTrendingDown, 'It has been cheaper before.'])
  const low = lowestLine(g.lowest, g.lowestDate, us)
  if (low) rows.push([IconTrendingDown, low])
  if (g.elsewhere) rows.push([IconBuildingStore, `${usd(g.elsewhere.price)} at ${g.elsewhere.store}, ${g.elsewhere.save}% under Steam (the store's US price).`])
  const taste = tasteWord(g.match)
  if (g.why?.length) rows.push([IconSparkles, `Here because you play ${g.why.join(', ')}.`])
  else if (taste) rows.push([IconSparkles, `${taste}: ${g.match}% like the games you play most.`])
  if (g.reviews?.count > 0) rows.push([IconThumbUp, `${g.reviews.pct}% of ${g.reviews.count.toLocaleString()} reviews are positive.`])
  if (!rows.length) return null
  return (
    <div className={s.dealFacts} data-deal-facts>
      <div className={s.dealFactsHead}>
        <b>-{g.price.pct}%</b>
        {g.price.originalText && g.price.original > g.price.final && <s>{g.price.originalText}</s>}
        <span>{g.price.finalText}</span>
      </div>
      {rows.map(([Icon, text], k) => <div key={k} className={s.dealFact}><Icon size={14} /> {text}</div>)}
    </div>
  )
}

function alertText(a) {
  if (a.state === 'currency') {
    return a.convertText
      ? `Set for the US store. Here the same sale is about ${a.convertText}.`
      : 'Set in another currency. Open it to set it again.'
  }
  if (!a.price) return 'Steam gave no price just now.'
  return `Now ${a.price.finalText}, your alert is ${a.targetText}`
}

// One price alert. Two fixes sit beside it when it can never fire: a price below anything
// Steam sells it for (the old "lowest ever" came from any store, a key shop's bundle price),
// and an alert set in the US store's dollars on a PC that buys elsewhere.
function AlertRow({ a, us, isNew, onOpen, onFix }) {
  const low = lowestLine(a.lowest, a.lowestDate, us)
  const art = a.header || a.capsule
  const [busy, setBusy] = useState(false)
  const fixCents = a.fix ?? a.convert ?? null
  async function fix() {
    setBusy(true)
    try { await onFix(a, fixCents) } finally { setBusy(false) }
  }
  return (
    <div className={`${s.alertRow} ${a.state === 'reached' ? s.alertReached : ''}`} data-gpnav data-deal-alert={a.appid}>
      <button type="button" className={s.alertMain} data-gpclick onClick={() => onOpen(a)}>
        <span className={s.alertArt}>
          {art ? <img src={art} alt="" loading="lazy" decoding="async" /> : <GeneratedCover name={a.name} compact />}
        </span>
        <span className={s.alertBody}>
          <span className={s.alertTop}>
            <span className={s.alertName} title={a.name}>{a.name}</span>
            {isNew && <span className={`${s.badge} ${s.badgeNew}`}>New</span>}
            {a.state === 'reached' && <span className={`${s.badge} ${s.badgeLow}`}><IconCheck size={12} /> At your price</span>}
          </span>
          <span className={s.alertLine}>{alertText(a)}</span>
          {a.fix != null
            ? <span className={s.alertWarn}>Steam never goes that low: its sales stop at about 90% off.</span>
            : low && <span className={s.alertLow}>{low}</span>}
        </span>
      </button>
      {fixCents != null && (
        <button type="button" className={s.alertFix} disabled={busy} onClick={fix} data-deal-alert-fix>
          {busy ? <IconLoader2 size={13} className="spin" /> : null} Set to {a.fix != null ? a.fixText : a.convertText}
        </button>
      )}
    </div>
  )
}

// A Steam search hit with no deal on this page: its window opens on the Prices tab.
function SteamHitRow({ h, onOpen }) {
  const [art, setArt] = useState(h.header_image || h.capsule)
  return (
    <button type="button" className={s.alertRow} data-gpnav data-deal-steam-hit={h.steam_app_id} onClick={() => onOpen(h)}>
      <span className={s.alertArt}>
        {art ? <img src={art} alt="" loading="lazy" decoding="async" onError={() => setArt(art !== h.capsule ? h.capsule : null)} /> : <GeneratedCover name={h.name} compact />}
      </span>
      <span className={s.alertBody}>
        <span className={s.alertTop}><span className={s.alertName} title={h.name}>{h.name}</span></span>
        <span className={s.alertLine}>Its price now, the lowest ever and a price alert</span>
      </span>
    </button>
  )
}

function DealsSkeleton({ count = 9 }) {
  return (
    <div className={s.grid}>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className={s.skelCard}>
          <div className={s.skelArt}><Skeleton w="100%" h="100%" r={0} /></div>
          <div className={s.body}>
            <div className={s.head}><Skeleton w="72%" h={15} /><span className={s.tags}><Skeleton w={52} h={18} r={9} /><Skeleton w={64} h={18} r={9} /></span></div>
            <div className={s.deal}><span className={s.reviews}><Skeleton w="60%" h={12} /><Skeleton w="45%" h={10} /></span><Skeleton w={64} h={24} /></div>
            <div className={s.foot}><Skeleton w={90} h={11} /></div>
          </div>
        </div>
      ))}
    </div>
  )
}

export default function Deals() {
  const [data, setData] = useState(dealsCache)
  const [error, setError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const [filter, setFilter] = useState('all')
  const [sort, setSort] = useState('score')
  const [shown, setShown] = useState(PAGE)
  const [open, setOpen] = useState(null)
  const [openTab, setOpenTab] = useState('overview')
  const navigate = useNavigate()
  // Right-click on a card (components/game/storeMenu.js), and what "Tell me at its lowest price" did.
  const [menu, setMenu] = useState(null)        // { x, y, g }
  const [undo, setUndo] = useState(null)
  const [menuError, setMenuError] = useState(null)
  // The open game's place on the Game List (deals:listState): its window offers Add, or Remove.
  const [listInfo, setListInfo] = useState(null)   // { appid, onList, owned }
  const [listBusy, setListBusy] = useState(null)   // 'add' | 'remove' | null
  // Search: filters every section by name, and looks the name up on Steam too, so a game
  // that isn't on sale here can still be opened for its price and an alert.
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState(null)        // null = not searched; [] = nothing on Steam
  const [hitsBusy, setHitsBusy] = useState(false)
  // The Genre dropdown in the bar ("Horror"), for both tabs: every sale Steam has in it, a page at a time
  // (deals:byGenre), beside the deals already here that match.
  const genres = genreTags(useSteamTags())
  const [genreId, setGenreId] = useState(null)
  const genre = genres.find(g => g.id === genreId) || null
  const [genreDeals, setGenreDeals] = useState(null)   // { id, deals, page, more }
  const [genreBusy, setGenreBusy] = useState(false)
  const searchRef = useRef(null)
  const zoomStyle = useCardZoom('deals', 'grid', { grid: 260 }, { min: 200, max: 440 })
  // Deals | My games. In the address (?tab=mine) so a notification can open My games.
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'mine' ? 'mine' : 'deals'
  // A tab asked for (the address, a click) is kept; otherwise the page opens on My games when
  // something there is new, since that's what the sidebar's number is about.
  const choseTab = useRef(!!params.get('tab'))
  const setTab = (k) => { choseTab.current = true; setParams(k === 'mine' ? { tab: 'mine' } : {}, { replace: true }) }
  // What is new since the last look at My games (deals:unseenDetails): named at the top of the
  // page, first in its list, with a New pill. The maker saw "a number on the discount but I
  // don't know what game for": the page opened on Deals, and the new game was one card among
  // 30 in My games with a small pill. My games counts as seen once it's shown, not when the
  // page opens, and what arrives while the page is open joins what was new at its opening.
  const [fresh, setFresh] = useState(null)       // { sales: Set, reached: Set }
  const [mineViewed, setMineViewed] = useState(false)
  // setParams changes with the address, and the loading effect below must run once.
  const setParamsRef = useRef(setParams)
  setParamsRef.current = setParams
  const addFresh = useCallback((d) => {
    setFresh(prev => ({
      sales: new Set([...(prev?.sales || []), ...(d?.sales || []).map(g => Number(g.appid))]),
      reached: new Set([...(prev?.reached || []), ...(d?.reached || []).map(g => Number(g.appid))]),
    }))
    if (d?.count > 0 && !choseTab.current) { choseTab.current = true; setParamsRef.current({ tab: 'mine' }, { replace: true }) }
  }, [])

  function load(force = false) {
    if (force) setRefreshing(true)
    return window.kozo?.api?.deals?.list?.({ force }).then(res => {
      setRefreshing(false)
      if (res?.ok) { dealsCache = res.data; setData(res.data); setError(null) }
      else if (!dealsCache) setError(res?.error || 'Steam did not answer. Try again in a moment.')
    })
  }

  useEffect(() => {
    let alive = true
    const details = () => Promise.resolve(window.kozo?.api?.deals?.unseenDetails?.())
      .then(r => (r?.ok ? r.data : null), () => null)
    // What the sidebar counted, at once (the stored answer), and again once the prices are in.
    details().then(d => { if (alive) addFresh(d) })
    load().then(details).then(d => { if (alive) addFresh(d) })
    // New prices while the page is open: what's new in them is added before they're shown,
    // so looking at My games never marks a sale seen that was never called new.
    const off = window.kozo?.events?.onDealsUpdated?.((d) => {
      details().then(n => { if (!alive) return; addFresh(n); dealsCache = d; setData(d) })
    })
    return () => { alive = false; try { off?.() } catch {} }
  }, [addFresh])
  useEffect(() => {
    if (tab !== 'mine' || !fresh || !data) return
    setMineViewed(true)
    window.kozo?.api?.deals?.markSeen?.()
  }, [tab, fresh, data])

  const sorted = useMemo(() => {
    let list = data?.deals || []
    if (genre && genreDeals?.id === genre.id) {
      const have = new Set(list.map(g => Number(g.appid)))
      list = [...list, ...genreDeals.deals.filter(g => !have.has(Number(g.appid)))]
    }
    if (genre) list = list.filter(g => hasGenre(g, genre.name))
    if (filter === 'deep') list = list.filter(g => g.price.pct >= 75)
    else if (filter === 'lowest') list = list.filter(g => g.low === 'lowest')
    else if (filter === 'match') list = list.filter(g => g.match >= 35)
    const by = {
      score: (a, b) => b.score - a.score,
      pct: (a, b) => b.price.pct - a.price.pct || b.score - a.score,
      price: (a, b) => a.price.final - b.price.final,
      reviews: (a, b) => (b.reviews?.pct || 0) - (a.reviews?.pct || 0) || (b.reviews?.count || 0) - (a.reviews?.count || 0),
      ending: (a, b) => (a.price.endsAt || 9e15) - (b.price.endsAt || 9e15),
    }[sort]
    if (query.trim()) list = list.filter(g => matchesSearch(g.name, query))
    return [...list].sort(by)
  }, [data, filter, sort, query, genre?.id, genreDeals])

  // Cards already on screen keep their places when a new page of sales arrives; a new filter,
  // sort or search starts from the top.
  const orderRef = useRef([])
  const viewKey = `${filter}|${sort}|${query}|${genre?.id || ''}`
  const viewRef = useRef(viewKey)
  if (viewRef.current !== viewKey) { viewRef.current = viewKey; orderRef.current = [] }
  const deals = useMemo(() => keepShown(orderRef.current, sorted), [sorted, viewKey])
  const visibleDeals = deals.slice(0, shown)
  useLayoutEffect(() => { orderRef.current = visibleDeals.map(g => g.appid) })
  const [moreBusy, setMoreBusy] = useState(false)
  const [moreError, setMoreError] = useState(null)
  // A sparse filter (Lowest price ever) can find nothing new on page after page: once a page
  // added nothing to what this view shows, stop asking until the view changes.
  const [moreStopped, setMoreStopped] = useState(false)
  useEffect(() => { setShown(PAGE); setMoreStopped(false); setMoreError(null) }, [filter, sort, query, genre?.id])

  const searching0 = !!query.trim()
  const genreMore = !!genre && (genreBusy || genreDeals?.id !== genre.id || genreDeals.more)
  const canFetch = genre ? !searching0 && genreMore : !searching0 && !!data?.more && !moreStopped
  // The next page of a genre's sales. Up to three rounds: a page can hold few good ones.
  const genreRef = useRef(null)
  genreRef.current = genre?.id ?? null
  const fetchGenre = useCallback(async (id, from = 0, kept = []) => {
    setGenreBusy(true); setMoreError(null)
    let page = from, deals = kept, more = true, failed = null, added = 0
    for (let round = 0; round < 3 && more && added < 12 && !failed; round++) {
      const res = await window.kozo?.api?.deals?.byGenre?.(id, page)
      if (genreRef.current !== id) return   // another genre by now
      if (!res?.ok) { failed = res?.error || 'Steam did not answer.'; break }
      const have = new Set(deals.map(g => Number(g.appid)))
      const fresh = res.data.deals.filter(g => !have.has(Number(g.appid)))
      deals = [...deals, ...fresh]; added += fresh.length; more = res.data.more; page++
    }
    setGenreBusy(false)
    setGenreDeals({ id, deals, page, more })
    if (failed) setMoreError(failed)
  }, [])
  useEffect(() => {
    setGenreDeals(null); setGenreBusy(false)
    if (!genre) return
    fetchGenre(genre.id)
  }, [genre?.id, fetchGenre])

  const fetchMore = useCallback(async () => {
    if (genre) {
      if (!genreBusy) fetchGenre(genre.id, genreDeals?.id === genre.id ? genreDeals.page : 0, genreDeals?.id === genre.id ? genreDeals.deals : [])
      return
    }
    if (moreBusy) return
    setMoreBusy(true); setMoreError(null)
    const before = deals.length
    const res = await window.kozo?.api?.deals?.more?.()
    setMoreBusy(false)
    if (!res?.ok) { setMoreError(res?.error || 'Steam did not answer.'); return }
    if (res.data?.error) setMoreError(res.data.error)
    dealsCache = { ...(dealsCache || {}), ...res.data }
    setData(dealsCache)
    // How many of the new ones this view shows: the next render tells; compared by count.
    pendingCheck.current = before
  }, [moreBusy, deals.length, genre?.id, genreBusy, genreDeals, fetchGenre])
  // A genre with a sparse filter on can show nothing from its first pages: ask for the next.
  useEffect(() => {
    if (genre && deals.length === 0 && canFetch && !genreBusy && !moreError && genreDeals?.id === genre.id) fetchMore()
  }, [genre?.id, deals.length, canFetch, genreBusy, moreError, genreDeals, fetchMore])
  const pendingCheck = useRef(null)
  useEffect(() => {
    if (pendingCheck.current == null) return
    if (deals.length <= pendingCheck.current) setMoreStopped(true)
    pendingCheck.current = null
  }, [deals.length, data])
  const onReach = useCallback(() => {
    if (shown < deals.length) setShown(n => n + CHUNK)
    else if (canFetch && !moreError) fetchMore()
  }, [shown, deals.length, canFetch, moreError, fetchMore])
  const endRef = useRef(null)
  const dealsEnd = shown >= deals.length && !canFetch
  useNearEnd(endRef, onReach, { enabled: !!data && deals.length > 0 && !dealsEnd, key: `${shown}:${deals.length}:${canFetch}:${genreBusy}` })

  // Steam's own search, a moment after typing stops.
  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) { setHits(null); setHitsBusy(false); return }
    let alive = true
    setHitsBusy(true)
    const t = setTimeout(async () => {
      const res = await window.kozo?.api?.steam?.search?.(q)
      if (!alive) return
      setHitsBusy(false)
      setHits(res?.ok ? (res.data || []) : [])
    }, 350)
    return () => { alive = false; clearTimeout(t) }
  }, [query])

  const refreshListInfo = useCallback((appid) => {
    window.kozo?.api?.deals?.listState?.(appid).then(r => { if (r?.ok) setListInfo({ appid, ...r.data }) })
  }, [])
  useEffect(() => { setListInfo(null); if (open?.appid) refreshListInfo(open.appid) }, [open?.appid, refreshListInfo])

  // Both update the page by themselves: the main process sends deals:updated with the list as it is now.
  async function addToList(g) {
    setListBusy('add')
    await window.kozo?.api?.gameList?.add?.({ steam_app_id: g.appid, name: g.name, banner_url: g.portrait2x || g.portrait || null, status: 'want_to_play', rating: null, game_id: null })
    setListBusy(null)
    refreshListInfo(g.appid)
  }
  async function removeFromList(g) {
    setListBusy('remove')
    const res = await window.kozo?.api?.deals?.removeFromList?.(g.appid)
    setListBusy(null)
    if (res?.ok) setListInfo({ appid: g.appid, ...res.data })
    else refreshListInfo(g.appid)
  }

  function openWindow(g, tab = 'overview') { setOpenTab(tab); setOpen(g) }
  const openMenu = useCallback((e, g) => setMenu({ x: e.clientX, y: e.clientY, g }), [])
  async function alertLowest(g) {
    const r = await alertAtLowest(g, () => load())
    if (r.error) setMenuError(r.error)
    else setUndo(r.undo)
  }
  // "I own this": hidden from Discounts from now on, with Undo (deals:markOwned; ownedGames.js).
  async function markOwned(g, owned = true) {
    const r = await window.kozo?.api?.deals?.markOwned?.(g.appid, owned)
    if (!r?.ok) { setMenuError(r?.error || "KoZo couldn't save that."); return }
    if (open && Number(open.appid) === Number(g.appid)) setListInfo({ appid: g.appid, ...r.data })
    load()
    if (owned) setUndo({ text: `${g.name} won't show in Discounts again.`, run: () => markOwned(g, false) })
  }
  // An alert's one-click fix (AlertRow): the main process sends deals:updated afterwards.
  async function fixAlert(a, cents) {
    const r = await window.kozo?.api?.deals?.setTarget?.(a.appid, cents)
    if (!r?.ok) setMenuError(r?.error || "Couldn't change the alert.")
  }

  const searching = !!query.trim()
  const isNewSale = (g) => !!fresh?.sales.has(Number(g.appid))
  const isNewAlert = (a) => !!fresh?.reached.has(Number(a.appid))
  // New ones first, in the order Steam's answer gave the rest.
  const newFirst = (list, isNew) => [...list.filter(isNew), ...list.filter(x => !isNew(x))]
  const inGenre = (g) => !genre || hasGenre(g, genre.name)
  const yours = newFirst((data?.yours || []).filter(g => matchesSearch(g.name, query) && inGenre(g)), isNewSale)
  const us = data?.cc === 'US'
  const alerts = newFirst((data?.alerts || []).filter(a => matchesSearch(a.name, query) && inGenre(a)), isNewAlert)
  // Steam hits that aren't already a card or an alert on this page.
  const listed = new Set([...(data?.deals || []), ...(genreDeals?.deals || []), ...(data?.yours || []), ...(data?.alerts || [])].map(g => Number(g.appid)))
  const steamHits = (hits || []).filter(h => !listed.has(Number(h.steam_app_id))).slice(0, 8)
  const reachedCount = alerts.filter(a => a.state === 'reached').length
  const newMine = mineViewed ? 0 : (fresh ? yours.filter(isNewSale).length + alerts.filter(isNewAlert).length : 0)
  // The same games by name, for the line at the top of the page.
  const newOnes = [
    ...alerts.filter(isNewAlert).map(a => ({ key: `a${a.appid}`, appid: a.appid, name: a.name, what: 'At your price', open: () => openWindow({ ...a, mine: true }, 'prices') })),
    ...yours.filter(isNewSale).map(g => ({ key: `s${g.appid}`, appid: g.appid, name: g.name, what: `-${g.price.pct}%`, open: () => openWindow(g) })),
  ]
  // While searching every section shows (a match can be in either tab); the tabs count matches.
  const showDeals = searching || tab === 'deals'
  const showMine = searching || tab === 'mine'
  const tabs = [
    { key: 'deals', label: 'Deals', Icon: IconDiscount2, count: data ? deals.length : null },
    { key: 'mine', label: 'My games', Icon: IconListCheck, count: data ? yours.length + alerts.length : null, fresh: newMine },
  ]
  return (
    <div className={s.page}>
      <div className={s.toolbar} data-gpbar="">
        <h1 className={s.pageTitle}><IconDiscount2 size={16} stroke={1.7} /> Discounts</h1>
        <div className={`${s.searchBox} hasRing`} data-deals-search>
          <IconSearch size={13} stroke={1.6} className={s.searchIcon} />
          <input
            ref={searchRef}
            className={s.searchInput}
            placeholder="Search a game…" aria-label="Search discounts"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery('') } }}
          />
          {query && (
            <button type="button" className={s.searchClear} onClick={() => { setQuery(''); searchRef.current?.focus() }} aria-label="Clear search">
              <IconX size={12} stroke={2} />
            </button>
          )}
        </div>
        {genres.length > 0 && (
          <div className={s.genrePick} data-deals-genre>
            <SearchableSelect value={genreId} onChange={v => setGenreId(Number(v) || null)} placeholder="All genres" width="100%"
              options={genres.map(g => ({ value: g.id, label: g.name }))} />
          </div>
        )}
        <div className={`${t.tabs} ${t.inBar}`} role="tablist" aria-label="Discounts">
          {tabs.map(x => (
            <button key={x.key} type="button" role="tab" aria-selected={tab === x.key} data-deals-tab={x.key}
              title={searching ? 'While you search, matches from both tabs show' : undefined}
              className={`${t.tab} ${tab === x.key ? t.tabOn : ''} ${searching && x.count === 0 ? t.tabNone : ''}`}
              onClick={() => setTab(x.key)}>
              <x.Icon size={14} stroke={1.7} /> {x.label}
              {x.count != null && <span className={t.tabCount}>{x.count}</span>}
              {x.fresh > 0 && <span className={t.tabNew} title={`${x.fresh} new since you last looked`}>{x.fresh} new</span>}
            </button>
          ))}
        </div>
        <div className={s.spacer} />
        <CardSizeSlider pageKey="deals" view="grid" defaults={{ grid: 260 }} opts={{ min: 200, max: 440 }} />
        <button type="button" className={s.ghostBtn} onClick={() => load(true)} disabled={refreshing} aria-label="Check now"
          title={data?.at ? `Check the prices again. Now: prices for ${regionName(data.cc)}, checked ${timeAgo(data.at)}` : 'Check the prices again'}>
          <IconRefresh size={14} className={refreshing ? 'spin' : ''} /> <span className={s.btnLabel}>{refreshing ? 'Checking…' : 'Check now'}</span>
        </button>
      </div>

      <div className={s.content}>
        {!searching && newOnes.length > 0 && (
          <div className={s.newStrip} data-deals-new-strip>
            <span className={s.newStripHead}><IconBell size={15} /> New since you last looked</span>
            {newOnes.map(n => (
              <button key={n.key} type="button" className={s.newChip} data-gpnav data-deals-new-item={n.appid} onClick={n.open} title={n.name}>
                <span className={s.newChipName}>{n.name}</span>
                <span className={s.newChipWhat}>{n.what}</span>
              </button>
            ))}
            {tab !== 'mine' && (
              <button type="button" className={s.ghostBtn} data-gpnav onClick={() => setTab('mine')}>
                <IconListCheck size={14} /> Show in My games
              </button>
            )}
          </div>
        )}
        {error && !data ? (
          <EmptyState Icon={IconDiscount2} title="Couldn't load the sales" desc={error} action={{ label: 'Try again', Icon: IconRefresh, onClick: () => load(true) }} />
        ) : (
          <>
            {showMine && alerts.length > 0 && (
              <section className={s.section} data-deals-alerts>
                <div className={s.sectionHead}>
                  <IconBell size={15} /> Price alerts
                  <span className={s.count}>{reachedCount > 0 ? `${reachedCount} at your price` : alerts.length}</span>
                </div>
                <div className={s.alerts}>
                  {alerts.map(a => <AlertRow key={a.appid} a={a} us={us} isNew={isNewAlert(a)} onFix={fixAlert} onOpen={(x) => openWindow({ ...x, mine: true }, 'prices')} />)}
                </div>
              </section>
            )}

            {/* Your Game List games on sale: the reason to open this page. While searching, only with a match. */}
            {showMine && (!searching || yours.length > 0) && <section className={s.section} data-deals-yours>
              <div className={s.sectionHead}>
                <IconListCheck size={15} /> On your Game List
                {yours.length > 0 && <span className={s.count}>{yours.length} on sale</span>}
              </div>
              {!data ? <DealsSkeleton count={3} /> : yours.length === 0 ? (
                <p className={s.quiet}>
                  {genre && data.yours?.length ? `None of your games on sale is in ${genre.name}.` : data.wantedCount
                    ? `None of the ${data.wantedCount} games you want is on sale right now. KoZo checks every few hours and puts a badge on Discounts when one is.`
                    : 'Add games you want to your Game List (Want to play) and KoZo tells you the moment one goes on sale.'}
                </p>
              ) : (
                <div className={s.grid} style={zoomStyle}>
                  {yours.map((g, i) => <DealCard key={g.appid} g={g} i={i} isNew={isNewSale(g)} onOpen={openWindow} onMenu={openMenu} />)}
                </div>
              )}
            </section>}

            {showDeals && <section className={s.section}>
              <div className={s.sectionHead}>
                <IconDiscount2 size={15} /> {genre ? `${genre.name} games on sale` : 'Best deals for you'}
                {data && <span className={s.count}>{deals.length}{canFetch ? '+' : ''}</span>}
              </div>
              <div className={s.filters}>
                <div className={s.seg}>
                  {FILTERS.map(f => (
                    <button key={f.key} type="button" className={`${s.segBtn} ${filter === f.key ? s.segOn : ''}`} onClick={() => setFilter(f.key)}>{f.label}</button>
                  ))}
                </div>
                <div className={s.seg}>
                  {SORTS.map(f => (
                    <button key={f.key} type="button" className={`${s.segBtn} ${sort === f.key ? s.segOn : ''}`} onClick={() => setSort(f.key)}>{f.label}</button>
                  ))}
                </div>
              </div>
              {!data || (genre && deals.length === 0 && (genreBusy || canFetch) && !moreError) ? <DealsSkeleton /> : deals.length === 0 ? (
                searching
                  ? <p className={s.quiet} data-deals-nomatch>No game on sale here matches “{query.trim()}”.{moreError ? ` ${moreError}` : ''}{steamHits.length ? ' Steam has it below: open it for its price.' : ''}</p>
                  : <EmptyState Icon={IconDiscount2} title="Nothing matches" desc={moreError || 'Try another filter.'}
                      action={genre && moreError ? { label: 'Try again', Icon: IconRefresh, onClick: () => fetchMore() } : undefined} />
              ) : (
                <>
                  <div className={s.grid} style={zoomStyle} data-deals-grid>
                    {visibleDeals.map((g, i) => <DealCard key={g.appid} g={g} i={Math.min(i % CHUNK, 8)} onOpen={openWindow} onMenu={openMenu} />)}
                  </div>
                  {!dealsEnd && (
                    <div ref={endRef} className={s.loadMore} data-deals-more>
                      {shown >= deals.length && (moreBusy || genreBusy) && <DealsSkeleton count={3} />}
                      {shown >= deals.length && moreError && !moreBusy && !genreBusy && (
                        <button type="button" className={s.moreRetry} onClick={() => { setMoreError(null); fetchMore() }}>
                          <IconRefresh size={14} /> {moreError} Try again
                        </button>
                      )}
                    </div>
                  )}
                  {dealsEnd && !searching0 && !genre && (
                    <p className={s.endLine} data-deals-end>That's every deal for now. KoZo checks again every few hours.</p>
                  )}
                </>
              )}
            </section>}

            {searching && (hitsBusy || hits) && (
              <section className={s.section} data-deals-steam>
                <div className={s.sectionHead}>
                  <IconBrandSteam size={15} /> On Steam
                  {hitsBusy && <IconLoader2 size={13} className="spin" />}
                </div>
                {steamHits.length > 0 ? (
                  <div className={s.alerts}>
                    {steamHits.map(h => (
                      <SteamHitRow key={h.steam_app_id} h={h} onOpen={(x) => openWindow({ appid: x.steam_app_id, name: x.name, header: x.header_image, capsule: x.capsule }, 'prices')} />
                    ))}
                  </div>
                ) : !hitsBusy && (
                  <p className={s.quiet}>Steam found nothing else for “{query.trim()}”.</p>
                )}
              </section>
            )}
          </>
        )}
      </div>

      {open && (
        <SteamGameModal
          appId={open.appid}
          name={open.name}
          genres={dealGenres(open)}
          art={{ header: open.header, header2x: open.header2x, capsule: open.capsule }}
          onClose={() => setOpen(null)}
          tab={openTab}
          onTab={setOpenTab}
          overviewTop={<DealFacts g={open} us={us} />}
          extraTab={{
            key: 'prices',
            label: 'Prices',
            node: <GamePrices appId={open.appid} name={open.name} banner={open.portrait} onAlertChanged={() => refreshListInfo(open.appid)} />,
          }}
          actions={<>
            {(() => {
              // Until Steam's answer about the list comes back, the card's own section says it.
              const info = listInfo?.appid === open.appid ? listInfo : null
              if (info?.owned) return <>
                <span className={s.addedNote}><IconCheck size={14} /> {OWNED_TEXT[info.ownedHow] || 'You own it'}</span>
                {info.ownedHow === 'marked' && (
                  <button type="button" className={s.ghostBtn} data-deals-unown onClick={() => markOwned(open, false)} title="Show it in Discounts again">I don't own it</button>
                )}
              </>
              if (info ? info.onList : open.mine) return <>
                <span className={s.addedNote}><IconCheck size={14} /> On your Game List</span>
                <button type="button" className={s.ghostBtn} data-deals-remove disabled={!!listBusy} onClick={() => removeFromList(open)} title="Take it off your Game List (and its price alert)">
                  {listBusy === 'remove' ? <IconLoader2 size={14} className="spin" /> : <IconTrash size={14} />} {listBusy === 'remove' ? 'Removing…' : 'Remove'}
                </button>
              </>
              return <button type="button" className={s.ghostBtn} data-deals-add disabled={!!listBusy} onClick={() => addToList(open)}>
                {listBusy === 'add' ? <IconLoader2 size={14} className="spin" /> : <IconPlus size={14} />} {listBusy === 'add' ? 'Adding…' : 'Add to Game List'}
              </button>
            })()}
            {open.elsewhere && (
              <button type="button" className={s.buyBtn} title={`${open.elsewhere.store}'s price (the store's US price, through CheapShark)`}
                onClick={() => window.kozo?.api?.shell?.openExternal?.(open.elsewhere.url)} data-deal-buy-cheaper>
                <IconBuildingStore size={14} /> {usd(open.elsewhere.price)} at {open.elsewhere.store}
              </button>
            )}
            <button type="button" className={open.elsewhere ? s.ghostBtn : s.buyBtn} onClick={() => window.kozo?.api?.shell?.openExternal?.(`https://store.steampowered.com/app/${open.appid}`)}>
              <IconBrandSteam size={14} /> {open.price ? `${open.price.finalText} on Steam` : 'On Steam'}
            </button>
          </>}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          header={{ cover: menu.g.portrait || menu.g.capsule || null, name: menu.g.name, sub: menu.g.price?.finalText ? `${menu.g.price.finalText} on Steam` : null }}
          items={storeMenuItems(menu.g, {
            onOpen: (g) => openWindow(g),
            onList: !!menu.g.mine,
            onAdd: (g) => addToList(g),
            onRemove: (g) => removeFromList(g),
            alertSet: (data?.alerts || []).some(a => Number(a.appid) === Number(menu.g.appid)),
            onAlert: alertLowest,
            onUnalert: async (g) => { await window.kozo?.api?.deals?.setTarget?.(g.appid, null); load() },
            onLike: (g) => navigate(`/like?app=${g.appid}`),
            onOwn: (g) => markOwned(g, true),
            cheaper: menu.g.elsewhere,
          })}
        />
      )}
      <UndoBar undo={undo} onDone={() => setUndo(null)} />
      {menuError && <InfoModal variant="error" title="Something went wrong" message={menuError} onClose={() => setMenuError(null)} />}
    </div>
  )
}
