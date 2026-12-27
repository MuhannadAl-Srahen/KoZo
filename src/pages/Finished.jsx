import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  IconFlag, IconStarFilled, IconClock, IconTrophy, IconPlayerPlayFilled, IconExternalLink, IconInfoCircle,
  IconBrandSteam, IconListCheck, IconDeviceGamepad2, IconPlayerPause, IconClockHour4, IconX, IconSearch,
} from '@tabler/icons-react'
import { fileUrl, formatPlaytime, formatDate } from '../lib/utils'
import GeneratedCover from '../components/ui/GeneratedCover'
import EmptyState from '../components/ui/EmptyState'
import RateGameModal from '../components/modals/RateGameModal'
import FinishedGameModal from '../components/modals/FinishedGameModal'
import ContextMenu from '../components/ui/ContextMenu'
import InfoModal from '../components/ui/InfoModal'
import useCardZoom from '../lib/useCardZoom'
import useCardCover from '../lib/useCardCover'
import CardSizeSlider from '../components/ui/CardSizeSlider'
import { Skeleton, CardSkeletonGrid } from '../components/ui/Skeleton'
import { ratingColor } from '../components/ui/RatingPicker'
import { moveTogether } from '../lib/moveTogether'
import { finishedKey, hasMyOrder, inMyOrder } from '../lib/finishedOrder'
import { matchesSearch } from '../lib/searchRank'
import s from './Finished.module.css'

// Every game you've finished, Library and Game List together, grouped by the
// year you finished it, with your 1 to 10 rating (click it to change). A card
// opens FinishedGameModal: the run's stats, rating, game page and Play again.
//
// Cards are dragged like the Game List's (the maker's ask). The first drag, in any sort, starts
// "My order" from what's on screen. It has no year headings: dragging a game into another year
// would mean changing the day it was finished.

const SORTS = [
  { key: 'mine',   label: 'My order' },
  { key: 'recent', label: 'Recently finished' },
  { key: 'rating', label: 'Highest rated' },
  { key: 'name',   label: 'A to Z' },
]

function coverOf(g, card) {
  if (g.banner_local_path) return fileUrl(g.banner_local_path, g.banner_rev, { card })
  return g.list_banner || g.banner_url || null
}

// A finished game as a trophy: the cover with your score as a big coloured
// badge (click it to rate), a medal for 100% achievements, then three fixed
// cells (playtime, achievements, finish date) and the achievement bar along
// the bottom edge. Every cell is always there, so every card is the same size.
function FinishedCard({ g, small, over, carried, drag, onRate, onOpen, onContextMenu }) {
  const [failed, setFailed] = useState(false)
  const src = coverOf(g, small)
  const score = g.rating ? Math.round(g.rating) : null
  const achPct = g.ach_total > 0 ? Math.min(100, Math.round((g.ach_unlocked / g.ach_total) * 100)) : 0
  const perfect = g.ach_total > 0 && g.ach_unlocked >= g.ach_total
  return (
    <div className={`${s.card} ${over ? s.cardOver : ''} ${carried ? s.cardCarried : ''}`} data-gpnav="" data-finished-card={finishedKey(g)} {...drag} onContextMenu={(e) => { e.preventDefault(); onContextMenu(e) }}>
      <button className={s.cover} onClick={onOpen} title={g.name} data-gpclick="">
        {src && !failed
          ? <img src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
          : <GeneratedCover name={g.name} />}
        <span className={s.shade} />
        {perfect && <span className={s.perfect}><IconTrophy size={12} stroke={2} /> 100%</span>}
        <span className={s.artInfo}>
          <span className={s.name}>{g.name}</span>
          <span className={s.finishedOn}>
            <IconFlag size={11} stroke={2} />
            {g.finished_at ? `Finished ${formatDate(g.finished_at)}` : 'Finished'}
          </span>
        </span>
      </button>
      <button
        className={`${s.score} ${score ? '' : s.scoreEmpty}`}
        style={score ? { '--score': ratingColor(score) } : undefined}
        onClick={onRate}
        title={score ? `Your rating: ${score}/10. Click to change` : 'Rate this game'}
      >
        {score ? <><strong>{score}</strong><span>/10</span></> : <><IconStarFilled size={12} /> Rate</>}
      </button>
      <div className={s.cells}>
        <span className={`${s.cell} ${g.total_playtime_seconds > 0 ? '' : s.cellEmpty}`} title="Time played">
          <IconClock size={13} stroke={1.7} />
          {g.total_playtime_seconds > 0 ? formatPlaytime(g.total_playtime_seconds) : 'No time'}
        </span>
        <span className={`${s.cell} ${g.ach_total > 0 ? '' : s.cellEmpty}`} title="Achievements">
          <IconTrophy size={13} stroke={1.7} />
          {g.ach_total > 0 ? `${g.ach_unlocked}/${g.ach_total}` : 'None'}
        </span>
      </div>
      <span className={s.achBar} aria-hidden="true"><span style={{ width: `${achPct}%` }} /></span>
    </div>
  )
}

export default function Finished() {
  const [games, setGames] = useState(null)
  const [sort, setSort] = useState(() => localStorage.getItem('kozo:finished:sort') || 'recent')
  const [rating, setRating] = useState(null)   // game being rated
  const [summary, setSummary] = useState(null) // game whose popup is open
  const [ctx, setCtx] = useState(null)
  const [launchError, setLaunchError] = useState(null)
  const [query, setQuery] = useState('')
  const navigate = useNavigate()
  const zoomStyle = useCardZoom('finished', 'grid', { grid: 200 }, { min: 140, max: 380 })   // Ctrl + mouse wheel

  async function load() {
    const r = await window.kozo?.api?.games?.finished?.()
    setGames(r?.ok ? r.data || [] : [])
  }
  useEffect(() => {
    load()
    const off = window.kozo?.events?.onGameUpdated?.(() => load())
    return () => off?.()
  }, [])

  const groups = useMemo(() => {
    const list = [...(games || [])]
    const t = (g) => (g.finished_at ? new Date(g.finished_at).getTime() : 0)
    if (sort === 'mine') return [{ key: 'all', label: null, games: inMyOrder(list) }]
    if (sort === 'rating') list.sort((a, b) => (b.rating ?? -1) - (a.rating ?? -1) || t(b) - t(a))
    else if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name))
    else list.sort((a, b) => t(b) - t(a))
    if (sort !== 'recent') return [{ key: 'all', label: null, games: list }]
    const byYear = new Map()
    for (const g of list) {
      const y = g.finished_at ? String(new Date(g.finished_at).getFullYear()) : 'Earlier'
      if (!byYear.has(y)) byYear.set(y, [])
      byYear.get(y).push(g)
    }
    return [...byYear.entries()].map(([key, gs]) => ({ key, label: key, games: gs }))
  }, [games, sort])
  // The search only hides cards: `groups` stays whole, so a drag while searching keeps the rest
  // of the order.
  const searching = !!query.trim()
  const contentRef = useRef(null)
  const smallCovers = useCardCover(contentRef, '[data-finished-card]', [zoomStyle?.['--card-min'], games?.length, searching])
  const shownGroups = useMemo(() => (!searching ? groups
    : groups.map(g => ({ ...g, games: g.games.filter(x => matchesSearch(x.name, query)) })).filter(g => g.games.length)), [groups, query, searching])

  // ── Drag and drop: onto a card, landing where the Game List's would (lib/moveTogether.js) ──
  const dragRef = useRef(null)
  const [overKey, setOverKey] = useState(null)
  const [carriedKey, setCarriedKey] = useState(null)
  const endDrag = () => { dragRef.current = null; setOverKey(null); setCarriedKey(null) }
  async function dropOn(target) {
    const moved = dragRef.current
    endDrag()
    if (moved == null) return
    const all = groups.flatMap(x => x.games)
    const order = moveTogether(all.map(finishedKey), [moved], target, moved)
    if (!order) return
    const byKey = new Map(all.map(g => [finishedKey(g), g]))
    const next = order.map((k, i) => ({ ...byKey.get(k), finished_order: i }))
    setGames(next)
    pickSort('mine')
    const r = await window.kozo?.api?.games?.orderFinished?.(next.map(g => ({ game_id: g.game_id, list_id: g.list_id })))
    if (!r?.ok) load()
  }
  const dragProps = (key) => ({
    draggable: true,
    onDragStart: (e) => {
      dragRef.current = key
      e.dataTransfer.setData('text/plain', key)
      e.dataTransfer.effectAllowed = 'move'
      setCarriedKey(key)
    },
    onDragOver: (e) => { if (dragRef.current == null) return; e.preventDefault(); setOverKey(key) },
    onDragLeave: () => setOverKey(k => (k === key ? null : k)),
    onDrop: (e) => { e.preventDefault(); dropOn(key) },
    onDragEnd: endDrag,
  })

  const rated = (games || []).filter(g => g.rating)
  const avg = rated.length ? (rated.reduce((a, g) => a + g.rating, 0) / rated.length).toFixed(1) : null

  function rateOf(g) {
    return { gameId: g.game_id, listId: g.list_id, name: g.name, coverPath: g.banner_local_path, coverUrl: g.list_banner || g.banner_url, rating: g.rating }
  }

  // Moving a game out of Finished: Library games change their own status
  // (statusSync mirrors it to the Game List), list-only rows change the row.
  async function setStatus(g, status) {
    if (g.game_id) await window.kozo?.api?.games?.update?.(g.game_id, { completion_status: status === 'want_to_play' ? null : status })
    if (g.list_id && (!g.game_id || status === 'want_to_play')) await window.kozo?.api?.gameList?.update?.(g.list_id, { status })
    load()
  }

  async function play(g) {
    const res = await window.kozo?.api?.games?.launch?.(g.game_id)
    if (!res?.ok) setLaunchError(res?.error || 'KoZo could not start this game.')
  }

  function menuFor(g) {
    return [
      g.game_id && { label: 'Play again', Icon: IconPlayerPlayFilled, color: 'var(--a)', onClick: () => play(g) },
      g.game_id && { label: 'Open game page', Icon: IconExternalLink, onClick: () => navigate(`/game/${g.game_id}`) },
      { label: 'Details', Icon: IconInfoCircle, onClick: () => setSummary(g) },
      { label: g.rating ? `Change rating (${Math.round(g.rating)}/10)` : 'Rate it…', Icon: IconStarFilled, color: '#fbbf24', onClick: () => setRating(rateOf(g)) },
      { label: 'Move out of Finished', Icon: IconListCheck, sub: [
        { label: 'Playing', Icon: IconDeviceGamepad2, color: 'var(--status-playing)', onClick: () => setStatus(g, 'playing') },
        { label: 'On hold', Icon: IconPlayerPause, color: 'var(--status-onhold)', onClick: () => setStatus(g, 'on_hold') },
        { label: 'Want to play', Icon: IconClockHour4, color: 'var(--a)', onClick: () => setStatus(g, 'want_to_play') },
        { label: 'Dropped', Icon: IconX, color: 'var(--status-dropped)', onClick: () => setStatus(g, 'dropped') },
      ] },
      g.steam_app_id && { divider: true },
      g.steam_app_id && { label: 'Steam page', Icon: IconBrandSteam, onClick: () => window.kozo?.api?.shell?.openExternal?.(`https://store.steampowered.com/app/${g.steam_app_id}`) },
    ]
  }

  function pickSort(k) { setSort(k); try { localStorage.setItem('kozo:finished:sort', k) } catch {} }

  return (
    <div className={s.page}>
      <div className={s.toolbar} data-gpbar="">
        <h1 className={s.pageTitle}><IconFlag size={16} stroke={1.7} /> Finished</h1>
        {games?.length > 0 && (
          <div className={`${s.searchBox} hasRing`} data-finished-search>
            <IconSearch size={13} stroke={1.6} className={s.searchIcon} />
            <input className={s.searchInput} placeholder="Search…" aria-label="Search finished games" value={query}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery('') } }} />
            {query && <button type="button" className={s.searchClear} onClick={() => setQuery('')} aria-label="Clear search"><IconX size={12} stroke={2} /></button>}
          </div>
        )}
        {games && <span className={s.count}>{searching ? shownGroups.reduce((n, g) => n + g.games.length, 0) : games.length}</span>}
        {avg && <span className={s.avg}><IconStarFilled size={12} /> {avg} average</span>}
        <div className={s.spacer} />
        <CardSizeSlider pageKey="finished" view="grid" defaults={{ grid: 200 }} opts={{ min: 140, max: 380 }} />
        <div className={s.sorts} role="radiogroup" aria-label="Sort">
          {SORTS.map(o => (
            <button key={o.key} data-finished-sort={o.key} title={o.key === 'mine' ? (hasMyOrder(games) ? 'The order you dragged the cards into' : 'Drag a card onto another to make your own order') : undefined} className={`${s.sortBtn} ${sort === o.key ? s.sortOn : ''}`} onClick={() => pickSort(o.key)}>{o.label}</button>
          ))}
        </div>
      </div>

      <div className={s.content} ref={contentRef}>
        {/* Loading: a year heading and cover cards, where the real ones go (it was a blank page). */}
        {games === null && (
          <section className={s.section}>
            <div className={s.sectionHead}><Skeleton w={64} h={20} /></div>
            <CardSkeletonGrid gridClassName={s.grid} style={zoomStyle} count={8} />
          </section>
        )}
        {games && games.length === 0 && (
          <EmptyState Icon={IconFlag} title="No finished games yet"
            desc="Mark a game as Finished in the Library or the Game List and it shows up here with your rating." />
        )}
        {games?.length > 0 && searching && shownGroups.length === 0 && (
          <EmptyState Icon={IconSearch} title={`No finished game matches "${query.trim()}"`} desc="Check the spelling, or clear the search."
            action={{ label: 'Clear search', Icon: IconX, onClick: () => setQuery('') }} />
        )}
        {shownGroups.map(gr => (
          <section key={gr.key} className={s.section}>
            {gr.label && (
              <div className={s.sectionHead}>
                <span className={s.sectionTitle}>{gr.label}</span>
                <span className={s.sectionCount}>{gr.games.length}</span>
              </div>
            )}
            <div className={s.grid} style={zoomStyle}>
              {gr.games.map(g => (
                <FinishedCard
                  key={finishedKey(g)}
                  g={g}
                  small={smallCovers}
                  over={overKey === finishedKey(g) && carriedKey !== finishedKey(g)}
                  carried={carriedKey === finishedKey(g)}
                  drag={dragProps(finishedKey(g))}
                  onOpen={() => setSummary(g)}
                  onRate={() => setRating(rateOf(g))}
                  onContextMenu={(e) => setCtx({ x: e.clientX, y: e.clientY, g })}
                />
              ))}
            </div>
          </section>
        ))}
      </div>

      {ctx && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          onClose={() => setCtx(null)}
          header={{
            cover: coverOf(ctx.g),
            name: ctx.g.name,
            sub: [ctx.g.rating ? `${Math.round(ctx.g.rating)}/10` : 'Not rated', ctx.g.finished_at && `Finished ${formatDate(ctx.g.finished_at)}`].filter(Boolean).join(' · '),
          }}
          items={menuFor(ctx.g)}
        />
      )}
      {launchError && <InfoModal variant="error" title="Couldn't start the game" message={launchError} onClose={() => setLaunchError(null)} />}
      {summary && <FinishedGameModal g={summary} onClose={() => setSummary(null)} onChanged={load} />}
      {rating && <RateGameModal game={rating} onClose={() => { setRating(null); load() }} />}
    </div>
  )
}
