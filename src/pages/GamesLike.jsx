import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import {
  IconSparkles, IconSearch, IconX, IconThumbUp, IconCheck, IconPlus, IconBooks, IconListCheck, IconRefresh,
} from '@tabler/icons-react'
import SteamGameModal from '../components/game/SteamGameModal'
import EmptyState from '../components/ui/EmptyState'
import GeneratedCover from '../components/ui/GeneratedCover'
import ContextMenu from '../components/ui/ContextMenu'
import UndoBar from '../components/ui/UndoBar'
import InfoModal from '../components/ui/InfoModal'
import { storeMenuItems, alertAtLowest } from '../components/game/storeMenu'
import { CardSkeletonGrid, Skeleton } from '../components/ui/Skeleton'
import useCardZoom from '../lib/useCardZoom'
import { rankResults } from '../lib/searchRank'
import { genreTags } from '../lib/genres'
import SearchableSelect from '../components/ui/SearchableSelect'
import useSteamTags from '../lib/useSteamTags'
import { playedSeeds } from '../lib/playedSeeds'
import useNearEnd from '../lib/useNearEnd'
import { keepShown } from '../lib/endless'
import s from './GamesLike.module.css'

// Games like: pick any game (search, or one of yours) and see the games most
// like it. Ranking is steamApi.similarGames: Steam's own "More like this"
// list plus a search on the game's strongest tags, scored by shared tags,
// Steam's order and reviews. Also used by Game Detail (GamesLikeGrid). The Genre
// dropdown opens every game in one instead (`?genre=<tag id>`, steamApi.gamesByGenre).

const SHOW = [
  { key: 'released', label: 'Released' },
  { key: 'soon',     label: 'Coming soon' },
  { key: 'all',      label: 'All' },
]
const SORTS = [
  { key: 'match',   label: 'Best match' },
  { key: 'reviews', label: 'Best reviewed' },
  { key: 'newest',  label: 'Newest' },
]

// A genre has no game to compare with, so no match to sort by or show.
const GENRE_SHOW = SHOW.filter(o => o.key !== 'all')
const GENRE_SORTS = [{ key: 'match', label: 'Best' }, { key: 'reviews', label: 'Best reviewed' }, { key: 'newest', label: 'Newest' }]

// Module cache: a revisit (or the same seed on Game Detail) paints at once.
const resultCache = new Map()
// One request per game at a time: the page and its grid both ask for the same seed, and two
// requests each doubled the store calls (and the chance Steam says "slow down").
const inflight = new Map()
const moreInflight = new Map()
let ownedCache = null

export function tone(pct) { return pct >= 85 ? 'high' : pct >= 70 ? 'mid' : 'low' }
function year(g) {
  if (g.soon) return g.release?.text || 'Coming soon'
  return g.releasedAt ? String(new Date(g.releasedAt).getFullYear()) : ''
}

// What you already have: Steam ids in the Library and on the Game List.
async function loadOwned() {
  if (ownedCache) return ownedCache
  const [lib, list] = await Promise.all([
    window.kozo?.api?.games?.list?.(),
    window.kozo?.api?.gameList?.list?.({ limit: -1 }),
  ])
  const library = new Map(), listed = new Map()
  const games = lib?.ok && Array.isArray(lib.data) ? lib.data : []
  // gameList:list answers { items, total } (paged).
  const rows = list?.ok ? (Array.isArray(list.data) ? list.data : list.data?.items || []) : []
  for (const g of games) if (g.steam_app_id) library.set(Number(g.steam_app_id), g)
  for (const r of rows) if (r.steam_app_id) listed.set(Number(r.steam_app_id), r)
  ownedCache = { library, listed, games, rows }
  return ownedCache
}
export function forgetOwned() { ownedCache = null }

function askSimilar(appId) {
  if (!inflight.has(appId)) {
    inflight.set(appId, Promise.resolve(window.kozo?.api?.steam?.similar?.(appId)).finally(() => inflight.delete(appId)))
  }
  return inflight.get(appId)
}

export function useSimilar(appId) {
  const [state, setState] = useState(() => (appId && resultCache.get(appId)) || null)
  const [error, setError] = useState(null)
  const [moreBusy, setMoreBusy] = useState(false)
  const [moreError, setMoreError] = useState(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    setError(null); setMoreError(null)
    if (!appId) { setState(null); return }
    const hit = resultCache.get(appId)
    setState(hit || null)
    if (hit) return
    let alive = true
    askSimilar(appId).then(res => {
      if (!alive) return
      if (res?.ok) { resultCache.set(appId, res.data); setState(res.data) }
      else setError(res?.error || 'Steam did not answer. Try again in a moment.')
    })
    return () => { alive = false }
  }, [appId, attempt])

  // The second batch, once: what Steam lists beside the closest matches, and more searches.
  const loadMore = useCallback(async () => {
    const cur = resultCache.get(appId)
    if (!appId || !cur?.more) return
    if (!moreInflight.has(appId)) {
      moreInflight.set(appId, Promise.resolve(window.kozo?.api?.steam?.similarMore?.(appId)).finally(() => moreInflight.delete(appId)))
    }
    setMoreBusy(true); setMoreError(null)
    const res = await moreInflight.get(appId)
    setMoreBusy(false)
    const now = resultCache.get(appId)
    if (!now) return
    if (!res?.ok) { setMoreError(res?.error || 'Steam did not answer.'); return }
    if (res.data?.error) setMoreError(res.data.error)
    const have = new Set(now.games.map(g => g.appid))
    const next = { ...now, games: [...now.games, ...(res.data?.games || []).filter(g => !have.has(g.appid))], more: !!res.data?.more }
    resultCache.set(appId, next)
    setState(next)
  }, [appId])

  const retry = useCallback(() => { resultCache.delete(appId); setAttempt(n => n + 1) }, [appId])
  return { data: state, error, loading: !!appId && !state && !error, loadMore, moreBusy, moreError, retry }
}

// Every game in a genre, in the shape useSimilar gives: a page of Steam's lists at a time.
const genreLists = new Map()   // "tag:soon" -> { genre, games, page, more }
function useGenre(tagId, soon) {
  const key = tagId ? `${tagId}:${soon ? 1 : 0}` : null
  const [, redraw] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const keyRef = useRef(null)
  keyRef.current = key
  const busyRef = useRef(null)
  const data = (key && genreLists.get(key)) || null

  // Up to three rounds: a page can hold few games the tag really describes.
  const loadMore = useCallback(async () => {
    if (!key || busyRef.current === key) return
    const at = genreLists.get(key)
    if (at && !at.more) return
    busyRef.current = key; setBusy(true); setError(null)
    let list = at || { games: [], page: 0, more: true }
    let failed = null, added = 0
    for (let round = 0; round < 3 && list.more && added < 12; round++) {
      const res = await window.kozo?.api?.steam?.byGenre?.(tagId, { soon, page: list.page })
      if (!res?.ok) { failed = res?.error || 'Steam did not answer. Try again in a moment.'; break }
      const have = new Set(list.games.map(g => g.appid))
      const fresh = res.data.games.filter(g => !have.has(g.appid))
      added += fresh.length
      list = { genre: res.data.genre, games: [...list.games, ...fresh], page: list.page + 1, more: res.data.more }
    }
    if (list.genre) genreLists.set(key, list)
    if (busyRef.current === key) busyRef.current = null
    if (keyRef.current !== key) return
    setBusy(false); setError(failed); redraw(n => n + 1)
  }, [key, tagId, soon])

  useEffect(() => { setError(null); setBusy(false); if (key && !genreLists.has(key)) loadMore() }, [key, loadMore])
  return { data, error: data ? null : error, loading: !!key && !data && !error, loadMore, moreBusy: busy, moreError: data ? error : null, retry: loadMore }
}

// The results grid with its filters, shared by this page and Game Detail.
export function GamesLikeGrid({ appId = null, genreId = null, pageKey = 'like', compact = false }) {
  const [show, setShow] = useState('released')
  const similar = useSimilar(genreId ? null : appId)
  const byGenre = useGenre(genreId, show === 'soon')
  const { data, error, loading, loadMore, moreBusy, moreError, retry } = genreId ? byGenre : similar
  // Shown a chunk at a time, more as the end of the list comes near.
  const CHUNK = compact ? 12 : 24
  const [shown, setShown] = useState(CHUNK)
  const [owned, setOwned] = useState(ownedCache)
  const [sort, setSort] = useState('match')
  const [hideOwned, setHideOwned] = useState(false)
  const [open, setOpen] = useState(null)
  const [added, setAdded] = useState(() => new Set())
  const [adding, setAdding] = useState(null)
  // Right-click on a card (components/game/storeMenu.js), and what "Tell me at its lowest price" did.
  const navigate = useNavigate()
  const [menu, setMenu] = useState(null)        // { x, y, g }
  const [undo, setUndo] = useState(null)
  const [menuError, setMenuError] = useState(null)
  const zoomStyle = useCardZoom(pageKey, 'grid', { grid: 230 }, { min: 170, max: 420 })

  useEffect(() => { loadOwned().then(setOwned) }, [])

  const filtered = useMemo(() => {
    let list = data?.games || []
    if (show === 'released') list = list.filter(g => !g.soon)
    else if (show === 'soon') list = list.filter(g => g.soon)
    if (hideOwned && owned) list = list.filter(g => !owned.library.has(g.appid) && !owned.listed.has(g.appid) && !added.has(g.appid))
    if (sort === 'reviews') list = [...list].sort((a, b) => (b.reviews?.pct || 0) - (a.reviews?.pct || 0) || (b.reviews?.count || 0) - (a.reviews?.count || 0))
    else if (sort === 'newest') list = [...list].sort((a, b) => (b.releasedAt || 9e15) - (a.releasedAt || 9e15))
    return list
  }, [data, show, sort, hideOwned, owned, added])

  // The cards on screen keep their places when the second batch arrives (lib/endless.js);
  // a new filter or sort starts over from the top.
  const orderRef = useRef([])
  const filterKey = `${genreId ? `genre:${genreId}` : appId}|${show}|${sort}|${hideOwned}`
  const keyRef = useRef(filterKey)
  if (keyRef.current !== filterKey) { keyRef.current = filterKey; orderRef.current = [] }
  useEffect(() => { setShown(CHUNK) }, [filterKey, CHUNK])
  const games = useMemo(() => keepShown(orderRef.current, filtered), [filtered, filterKey])
  const visible = games.slice(0, shown)
  useLayoutEffect(() => { orderRef.current = visible.map(g => g.appid) })

  const more = !!data?.more
  const onReach = useCallback(() => {
    if (shown < games.length) setShown(n => n + CHUNK)
    else if (more && !moreBusy) loadMore()
  }, [shown, games.length, more, moreBusy, loadMore, CHUNK])
  // Ask for the second batch a little early, so a scroll rarely waits for Steam.
  useEffect(() => {
    if (more && !moreBusy && !moreError && games.length - shown <= CHUNK) loadMore()
  }, [more, moreBusy, moreError, games.length, shown, CHUNK, loadMore])
  const endRef = useRef(null)
  const atEnd = shown >= games.length && !more
  useNearEnd(endRef, onReach, { enabled: !!data && !atEnd, key: `${shown}:${games.length}:${more}` })

  async function addToList(g) {
    setAdding(g.appid)
    const res = await window.kozo?.api?.gameList?.add?.({
      steam_app_id: g.appid, name: g.name, banner_url: g.portrait2x || g.portrait || null,
      status: g.soon ? 'upcoming' : 'want_to_play', rating: null, game_id: null,
    })
    setAdding(null)
    if (res?.ok) { setAdded(a => new Set(a).add(g.appid)); forgetOwned() }
  }

  async function removeFromList(g) {
    const res = await window.kozo?.api?.deals?.removeFromList?.(g.appid)
    if (res?.ok) {
      setAdded(a => { const n = new Set(a); n.delete(g.appid); return n })
      forgetOwned()
      loadOwned().then(setOwned)
    }
  }
  async function alertLowest(g) {
    const r = await alertAtLowest(g)
    if (r.error) setMenuError(r.error)
    else { setUndo(r.undo); setAdded(a => new Set(a).add(g.appid)); forgetOwned() }
  }

  function badge(g) {
    if (owned?.library.has(g.appid)) return { Icon: IconBooks, text: 'In Library' }
    if (owned?.listed.has(g.appid) || added.has(g.appid)) return { Icon: IconListCheck, text: 'On Game List' }
    return null
  }

  if (error) return <EmptyState Icon={IconSparkles} title="Couldn't load similar games" desc={error}
    action={{ label: 'Try again', Icon: IconRefresh, onClick: retry }} />

  return (
    <div className={s.results}>
      <div className={s.filters}>
        <div className={s.seg} role="tablist" aria-label="Show">
          {(genreId ? GENRE_SHOW : SHOW).map(o => (
            <button key={o.key} type="button" role="tab" aria-selected={show === o.key}
              className={`${s.segBtn} ${show === o.key ? s.segOn : ''}`} onClick={() => setShow(o.key)}>{o.label}</button>
          ))}
        </div>
        <div className={s.seg} role="tablist" aria-label="Sort">
          {(genreId ? GENRE_SORTS : SORTS).map(o => (
            <button key={o.key} type="button" role="tab" aria-selected={sort === o.key}
              className={`${s.segBtn} ${sort === o.key ? s.segOn : ''}`} onClick={() => setSort(o.key)}>{o.label}</button>
          ))}
        </div>
        <label className={s.toggle}>
          <input type="checkbox" checked={hideOwned} onChange={e => setHideOwned(e.target.checked)} />
          <span className={s.toggleBox}>{hideOwned && <IconCheck size={11} stroke={3} />}</span>
          Hide games I have
        </label>
      </div>

      {loading || (games.length === 0 && more) ? (
        <CardSkeletonGrid gridClassName={s.grid} count={compact ? 6 : 12} portrait={false} />
      ) : games.length === 0 ? (
        <EmptyState Icon={IconSparkles} title="Nothing here"
          desc={show === 'soon' ? (genreId ? 'No upcoming games in this genre right now.' : 'No upcoming games like this one right now.') : 'Try another filter.'} />
      ) : (
        <div className={s.grid} style={zoomStyle} data-like-grid>
          {visible.map((g, i) => {
            const b = badge(g)
            return (
              <button key={g.appid} type="button" className={s.card} data-gpnav onClick={() => setOpen(g)}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, g }) }}
                data-like-card={g.appid} style={{ '--i': Math.min(i % CHUNK, 8) }}>
                <div className={s.art}>
                  {g.header || g.capsule ? <img src={g.header || g.capsule} alt="" loading="lazy" decoding="async" /> : null}
                  {g.pct != null && <span className={`${s.match} ${s['match_' + tone(g.pct)]}`}>{g.pct}%</span>}
                  {b && <span className={s.owned}><b.Icon size={12} /> {b.text}</span>}
                </div>
                <div className={s.body}>
                  <div className={s.name} title={g.name}>{g.name}</div>
                  <div className={s.meta}>
                    {g.reviews?.count > 0 && (
                      <span className={s.reviews} title={`${g.reviews.count.toLocaleString()} reviews`}>
                        <IconThumbUp size={12} /> {g.reviews.pct}%
                      </span>
                    )}
                    <span>{year(g)}</span>
                    {g.developers?.[0] && <span className={s.dev}>{g.developers[0]}</span>}
                  </div>
                  {g.shared.length > 0 && (
                    <div className={s.tags}>{g.shared.slice(0, 3).map(t => <span key={t} className={s.tag}>{t}</span>)}</div>
                  )}
                </div>
              </button>
            )
          })}
        </div>
      )}

      {/* The end of the list: more comes in as it nears, a skeleton while Steam answers. */}
      {!!data && games.length > 0 && !atEnd && (
        <div ref={endRef} className={s.loadMore} data-like-more>
          {shown >= games.length && moreBusy && <CardSkeletonGrid gridClassName={s.grid} count={compact ? 3 : 4} portrait={false} />}
          {shown >= games.length && moreError && !moreBusy && (
            <button type="button" className={s.moreRetry} onClick={loadMore}><IconRefresh size={14} /> {moreError} Try again</button>
          )}
        </div>
      )}
      {!!data && games.length > 0 && atEnd && (
        <p className={s.endLine} data-like-end>
          {genreId ? `That's every ${show === 'soon' ? 'upcoming ' : ''}${data.genre?.name || ''} game KoZo found.`
            : `${show === 'soon' ? "That's every upcoming game" : "That's every game"} like ${data.seed?.name || 'this one'} KoZo found.`}
        </p>
      )}

      {open && (
        <SteamGameModal
          appId={open.appid}
          name={open.name}
          release={open.soon ? open.release?.text : null}
          art={{ header: open.header, header2x: open.header2x, capsule: open.capsule }}
          match={open.pct == null ? null : { pct: open.pct, tone: tone(open.pct), reason: open.shared.length ? `Shares ${open.shared.slice(0, 4).join(', ')} with ${data?.seed?.name || 'this game'}` : null }}
          onClose={() => setOpen(null)}
          actions={badge(open) ? (
            <span className={s.addedNote}><IconCheck size={14} /> {badge(open).text}</span>
          ) : (
            <button type="button" className={s.addBtn} disabled={adding === open.appid} onClick={() => addToList(open)}>
              <IconPlus size={14} /> {adding === open.appid ? 'Adding...' : 'Add to Game List'}
            </button>
          )}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          header={{ cover: menu.g.portrait || menu.g.capsule || menu.g.header || null, name: menu.g.name, sub: menu.g.soon ? (menu.g.release?.text || 'Coming soon') : menu.g.pct == null ? (data?.genre?.name || '') : `${menu.g.pct}% like ${data?.seed?.name || 'this game'}` }}
          items={storeMenuItems(menu.g, {
            onOpen: (g) => setOpen(g),
            onList: !!(owned?.listed.has(menu.g.appid) || added.has(menu.g.appid)),
            onAdd: owned?.library.has(menu.g.appid) ? null : addToList,
            onRemove: owned?.library.has(menu.g.appid) ? null : removeFromList,
            onAlert: menu.g.soon || owned?.library.has(menu.g.appid) ? null : alertLowest,
            onLike: Number(menu.g.appid) === Number(appId) ? null : (g) => navigate(`/like?app=${g.appid}`),
          })}
        />
      )}
      <UndoBar undo={undo} onDone={() => setUndo(null)} />
      {menuError && <InfoModal variant="error" title="Couldn't set the alert" message={menuError} onClose={() => setMenuError(null)} />}
    </div>
  )
}

// A search hit's picture. Steam's own capsule link always exists; the guessed
// header.jpg answers 404 for newer games, so it's only the second try.
function HitArt({ game }) {
  const sources = [game.capsule, game.header_image].filter(Boolean)
  const [step, setStep] = useState(0)
  if (step >= sources.length) return <div className={s.hitBlank}><GeneratedCover name={game.name} compact /></div>
  return <img src={sources[step]} alt="" onError={() => setStep(n => n + 1)} />
}

export default function GamesLike() {
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const genreId = Number(params.get('genre')) || null
  const appId = genreId ? null : Number(params.get('app')) || null
  const tags = useSteamTags()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState([])
  const [searching, setSearching] = useState(false)
  const [owned, setOwned] = useState(ownedCache)
  const { data } = useSimilar(appId)
  const timer = useRef(null)

  // What you play changes while KoZo is open, so it is read again on every visit and after a
  // session; it used to be read once per run.
  const [lately, setLately] = useState(null)
  useEffect(() => {
    let alive = true
    const read = () => {
      forgetOwned()
      loadOwned().then(o => { if (alive) setOwned(o) })
      Promise.resolve(window.kozo?.api?.games?.playedLately?.()).then(r => { if (alive) setLately(r?.ok ? r.data || [] : []) })
    }
    read()
    const off = window.kozo?.events?.onGameUpdated?.(read)
    return () => { alive = false; off?.() }
  }, [])

  // Steam search as you type (the same ranking as Add Game).
  useEffect(() => {
    clearTimeout(timer.current)
    const q = query.trim()
    if (q.length < 2) { setHits([]); setSearching(false); return }
    setSearching(true)
    timer.current = setTimeout(async () => {
      const res = await window.kozo?.api?.steam?.search?.(q)
      const list = res?.ok ? (res.data || []) : []
      setHits(rankResults(q, list, []).filter(r => r.kind === 'steam').map(r => r.game).slice(0, 8))
      setSearching(false)
    }, 300)
    return () => clearTimeout(timer.current)
  }, [query])

  function pick(id) {
    setQuery(''); setHits([])
    setParams({ app: String(id) })
  }
  function pickGenre(id) {
    setQuery(''); setHits([])
    setParams(id ? { genre: String(id) } : {})
  }
  const genres = genreTags(tags)
  const genreName = genreId ? tags.find(x => x.id === genreId)?.name || null : null

  // Quick picks: what you play now, then what you finished or loved (lib/playedSeeds.js).
  const seeds = useMemo(() => {
    if (!owned || !lately) return []
    return playedSeeds({ games: owned.games, rows: owned.rows, lately })
  }, [owned, lately])

  const seed = data?.seed
  return (
    <div className={s.page}>
      <div className={s.toolbar} data-gpbar="">
        <h1 className={s.pageTitle}><IconSparkles size={16} stroke={1.7} /> Games like</h1>
        <div className={s.searchWrap}>
          <IconSearch size={15} className={s.searchIcon} />
          <input className={s.search} value={query} onChange={e => setQuery(e.target.value)}
            placeholder="Search any game, for example Sekiro" spellCheck={false} />
          {query && <button type="button" className={s.clear} onClick={() => setQuery('')} aria-label="Clear"><IconX size={14} /></button>}
          {(hits.length > 0 || searching) && (
            <div className={s.hits}>
              {searching && hits.length === 0 && <div className={s.hitMuted}>Searching...</div>}
              {hits.map(h => (
                <button key={h.steam_app_id} type="button" className={s.hit} onClick={() => pick(h.steam_app_id)}>
                  <HitArt game={h} />
                  <span>{h.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        {genres.length > 0 && (
          <div className={s.genrePick} data-like-genre title="Every game in a genre, the best first">
            <SearchableSelect value={genreId} onChange={v => pickGenre(Number(v) || null)} placeholder="Browse a genre" width="100%"
              options={genres.map(g => ({ value: g.id, label: g.name }))} />
          </div>
        )}
      </div>

      <div className={s.content}>
        {seeds.length > 0 && (
          <div className={s.seeds}>
            <span className={s.seedsLabel}>Because you played</span>
            {seeds.map(x => (
              <button key={x.id} type="button" data-gpnav data-like-seed={x.id} title={x.why} className={`${s.seedChip} ${appId === x.id ? s.seedOn : ''}`} onClick={() => pick(x.id)}>{x.name}</button>
            ))}
          </div>
        )}

        {genreId ? (
          <>
            <div className={s.seedCard} key={`genre${genreId}`} data-like-genre-head>
              <div className={s.seedText}>
                <div className={s.seedKicker}>Genre</div>
                <div className={s.seedName}>{genreName ? `${genreName} games` : <Skeleton w={180} h={24} />}</div>
                <div className={s.genreNote}>The games Steam's players tag this way most, the best liked and best known first.</div>
              </div>
            </div>
            <GamesLikeGrid key={genreId} genreId={genreId} />
          </>
        ) : !appId ? (          <EmptyState Icon={IconSparkles} title="Find games like the ones you love"
            desc="Search any game, or pick one of yours above. KoZo ranks the games that play most like it, with the reasons." />
        ) : (
          <>
            {seed && (
              <div className={s.seedCard} key={seed.appid}>
                {seed.header && <img className={s.seedArt} src={seed.header} alt="" />}
                <div className={s.seedText}>
                  <div className={s.seedKicker}>Games like</div>
                  <div className={s.seedName}>{seed.name}</div>
                  <div className={s.tags}>{seed.tags.slice(0, 6).map(t => <span key={t} className={s.tag}>{t}</span>)}</div>
                </div>
                {owned?.library.has(seed.appid) && (
                  <button type="button" className={s.ghostBtn} onClick={() => navigate(`/game/${owned.library.get(seed.appid).id}`)}>Open game</button>
                )}
              </div>
            )}
            <GamesLikeGrid appId={appId} />
          </>
        )}
      </div>
    </div>
  )
}
