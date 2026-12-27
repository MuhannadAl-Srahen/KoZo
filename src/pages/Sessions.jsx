import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  IconHistory, IconTrophy, IconDeviceGamepad2, IconClock, IconFilterOff, IconExternalLink, IconPlayerPlayFilled,
} from '@tabler/icons-react'
import { getBannerBg, formatPlaytime, fileUrl, localDayKey, fmtDate } from '../lib/utils'
import SearchableSelect from '../components/ui/SearchableSelect'
import EmptyState from '../components/ui/EmptyState'
import ContextMenu from '../components/ui/ContextMenu'
import { Skeleton, widthAt } from '../components/ui/Skeleton'
import DatePicker from '../components/ui/DatePicker'
import ActivityTools from '../components/stats/ActivityTools'
import s from './Sessions.module.css'

const PAGE_SIZE = 60

// The real end: paused time means start + played isn't when a session ended.
function sessionTimeRange(startedAt, endedAt, durationSeconds) {
  const start = new Date(startedAt)
  const end   = endedAt ? new Date(endedAt) : new Date(start.getTime() + (durationSeconds || 0) * 1000)
  const fmt   = d => fmtDate(d, { hour: '2-digit', minute: '2-digit' })
  return `${fmt(start)} to ${fmt(end)}`
}

function dayLabel(dateStr) {
  const y = new Date()
  y.setDate(y.getDate() - 1)          // setDate, not -86400000: DST-safe
  const today     = localDayKey()
  const yesterday = localDayKey(y)
  if (dateStr === today)     return 'Today'
  if (dateStr === yesterday) return 'Yesterday'
  const d = new Date(dateStr + 'T12:00:00')
  const isThisYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleDateString([], isThisYear
    ? { weekday: 'long', month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' })
}

// Blurred-fill thumbnail: the cover is CONTAINED over a blurred copy of itself,
// so a landscape header and a 2:3 portrait both sit in the same box uncropped.
// Local file first, remote banner_url as the fallback (e.g. right after a backup
// restore, when the cached file is gone but the URL still resolves).
function SessionThumb({ session }) {
  const chain = [
    session.banner_local_path ? fileUrl(session.banner_local_path) : null,
    session.banner_url || null,
  ].filter(Boolean)

  const [step, setStep] = useState(0)
  const src = chain[step] || null
  // Both <img>s carry the same src, so a broken image fires onError twice for
  // the same URL. Without this guard the second one would skip the remote
  // fallback entirely and blank a thumbnail that would have loaded.
  const handledRef = useRef(null)

  function handleError() {
    if (handledRef.current === src) return
    handledRef.current = src
    setStep(i => i + 1)
  }

  return (
    <div className={s.thumb} style={{ background: getBannerBg(session.game_id) }}>
      <IconDeviceGamepad2 size={16} stroke={1.4} style={{ color: 'var(--on-art-muted)', zIndex: 0 }} />
      {src && (
        <>
          <img className={s.thumbBlur} src={src} alt="" aria-hidden="true"
            loading="lazy" decoding="async" onError={handleError} />
          <img className={s.thumbImg} src={src} alt="" loading="lazy" decoding="async" onError={handleError} />
        </>
      )}
    </div>
  )
}

export default function Sessions() {
  const navigate = useNavigate()
  const [menu, setMenu]           = useState(null)   // right-click: { x, y, session }
  const [sessions, setSessions]   = useState([])
  const [games, setGames]         = useState([])
  const [gameId, setGameId]       = useState('')
  const [fromDate, setFromDate]   = useState('')
  const [toDate, setToDate]       = useState('')
  const [offset, setOffset]       = useState(0)
  const [hasMore, setHasMore]     = useState(false)
  const [loading, setLoading]     = useState(true)

  async function loadGames() {
    const res = await window.kozo?.api?.games?.list()
    if (res?.ok) setGames(res.data ?? [])
  }

  const load = useCallback(async (reset = true, gId = gameId, from = fromDate, to = toDate) => {
    if (!window.kozo?.api) return
    setLoading(true)
    const currentOffset = reset ? 0 : offset
    const filters = { limit: PAGE_SIZE + 1, offset: currentOffset }
    if (gId)  filters.gameId = Number(gId)
    // The date inputs are LOCAL days; started_at is a UTC ISO string compared
    // lexicographically in SQL, so send UTC instants for the local day bounds.
    if (from) filters.from = new Date(from + 'T00:00:00').toISOString()
    if (to)   filters.to = new Date(to + 'T23:59:59.999').toISOString()
    const res = await window.kozo.api.sessions.list(filters)
    if (res?.ok) {
      const all  = res.data ?? []
      const more = all.length > PAGE_SIZE
      const items = more ? all.slice(0, PAGE_SIZE) : all
      if (reset) { setSessions(items); setOffset(items.length) }
      else       { setSessions(prev => [...prev, ...items]); setOffset(prev => prev + items.length) }
      setHasMore(more)
    }
    setLoading(false)
  }, [gameId, fromDate, toDate, offset])

  useEffect(() => { loadGames(); load(true, '', '', '') }, [])

  function handleGameFilter(v) { setGameId(v);    setOffset(0); load(true, v, fromDate, toDate) }
  function handleFromDate(v)   { setFromDate(v);  setOffset(0); load(true, gameId, v, toDate) }
  function handleToDate(v)     { setToDate(v);    setOffset(0); load(true, gameId, fromDate, v) }

  const filtered = !!(gameId || fromDate || toDate)

  function clearFilters() {
    setGameId(''); setFromDate(''); setToDate(''); setOffset(0)
    load(true, '', '', '')
  }

  // Summary stats
  const totalPlaytime = sessions.reduce((a, s) => a + (s.duration_seconds || 0), 0)
  const totalAchs     = sessions.reduce((a, s) => a + (s.achievements_unlocked || 0), 0)

  // Group by date
  const groups = sessions.reduce((acc, session) => {
    const day = localDayKey(session.started_at)
    if (!acc[day]) acc[day] = []
    acc[day].push(session)
    return acc
  }, {})
  const sortedDays = Object.keys(groups).sort((a, b) => b.localeCompare(a))

  return (
    <div className={s.page}>
      <ActivityTools>
        <div className={s.filters}>
          {/* The wrapper exists only to carry the focus ring around the whole
              control — the trigger inside draws its own border. */}
          <div className={`${s.selectWrap} hasRing`}>
            <SearchableSelect
              value={gameId}
              onChange={handleGameFilter}
              placeholder="All games"
              width={170}
              options={games.map(g => ({ value: String(g.id), label: g.name }))}
            />
          </div>
          <DatePicker value={fromDate} onChange={handleFromDate} label="Sessions from date" placeholder="From" max={toDate} />
          {/* Decorative: each field names its own end of the range, so the
              separator carries no meaning of its own and is hidden from AT. */}
          <span className={s.dateSep} aria-hidden="true">to</span>
          <DatePicker value={toDate} onChange={handleToDate} label="Sessions to date" placeholder="To" min={fromDate} />
        </div>
      </ActivityTools>

      <div className={s.content}>
        <div className={s.inner}>
          {/* Summary strip */}
          {sessions.length > 0 && (
            <div className={s.summaryStrip}>
              <div className={s.summaryItem}>
                <span className={s.summaryValue}>{sessions.length}{hasMore ? '+' : ''}</span>
                <span className={s.summaryLabel}>{sessions.length === 1 && !hasMore ? 'session' : 'sessions'}</span>
              </div>
              <div className={s.summaryDivider} />
              <div className={s.summaryItem}>
                <span className={s.summaryValue}>{formatPlaytime(totalPlaytime)}</span>
                <span className={s.summaryLabel}>total playtime</span>
              </div>
              {totalAchs > 0 && (
                <>
                  <div className={s.summaryDivider} />
                  <div className={s.summaryItem}>
                    <span className={s.summaryValue}>{totalAchs}</span>
                    <span className={s.summaryLabel}>{totalAchs === 1 ? 'achievement' : 'achievements'}</span>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Loading: the summary strip and days of session rows, in the real boxes. */}
          {loading && sessions.length === 0 && (
            <div aria-busy="true" aria-label="Loading">
              <div className={s.summaryStrip}>
                {[0, 1, 2].map(i => (
                  <React.Fragment key={i}>
                    {i > 0 && <div className={s.summaryDivider} />}
                    <div className={s.summaryItem}><Skeleton w={widthAt([36, 64, 28], i)} h={20} /><Skeleton w={widthAt([56, 84, 72], i)} h={10} /></div>
                  </React.Fragment>
                ))}
              </div>
              {[3, 2, 2].map((count, gi) => (
                <div key={gi} className={s.dayGroup}>
                  <div className={s.dayHeader}><Skeleton w={gi ? 150 : 56} h={11} /><Skeleton w={48} h={13} /></div>
                  <div className={s.dayRows}>
                    {Array.from({ length: count }, (_, i) => (
                      <div key={i} className={s.sessionRow}>
                        <Skeleton w={42} h={63} r="var(--r-md)" />
                        <div className={s.sessionInfo}>
                          <Skeleton w={widthAt(['34%', '26%', '40%'], gi + i)} h={14} style={{ marginBottom: 7 }} />
                          <Skeleton w={widthAt(['16%', '13%', '18%'], i)} h={11} />
                        </div>
                        <Skeleton w={58} h={14} />
                        <Skeleton w={30} h={14} />
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {!loading && sessions.length === 0 && (
            <EmptyState
              Icon={IconHistory}
              title="No sessions found"
              desc={filtered
                ? 'No sessions match the current filters.'
                : 'Sessions are recorded automatically when KoZo detects a game running.'}
              action={filtered ? { label: 'Clear filters', onClick: clearFilters, Icon: IconFilterOff } : undefined}
            />
          )}

          {/* Timeline groups */}
          {(() => { let n = 0; return sortedDays.map(day => {
            const daySessions = groups[day]
            const dayPlaytime = daySessions.reduce((a, x) => a + (x.duration_seconds || 0), 0)
            return (
              <div key={day} className={s.dayGroup}>
                <div className={s.dayHeader}>
                  <span className={s.dayLabel}>{dayLabel(day)}</span>
                  <span className={s.dayTotal}>{formatPlaytime(dayPlaytime)}</span>
                </div>

                <div className={s.dayRows}>
                  {daySessions.map(session => { const i = n++; return (
                    <div key={session.id} className={s.sessionRow} data-rise={i < 16 ? '' : undefined} style={i < 16 ? { '--i': i } : undefined} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, session }) }}>
                      <SessionThumb session={session} />

                      {/* Game + time range */}
                      <div className={s.sessionInfo}>
                        <div className={s.sessionGame} title={session.game_name}>{session.game_name}</div>
                        <div className={s.sessionTime}>{sessionTimeRange(session.started_at, session.ended_at, session.duration_seconds)}</div>
                      </div>

                      {/* Duration */}
                      <div className={s.sessionDur} title="Session length">
                        <IconClock size={12} stroke={1.5} />
                        {formatPlaytime(session.duration_seconds)}
                      </div>

                      {/* Achievements */}
                      <div
                        className={`${s.sessionAch} ${session.achievements_unlocked > 0 ? s.sessionAchHas : ''}`}
                        title={`${session.achievements_unlocked || 0} achievement${session.achievements_unlocked === 1 ? '' : 's'} unlocked`}
                      >
                        <IconTrophy size={12} stroke={1.5} />
                        {session.achievements_unlocked > 0 ? session.achievements_unlocked : 0}
                      </div>
                    </div>
                  ) })}
                </div>
              </div>
            )
          }) })()}

          {hasMore && (
            <div className={s.loadMore}>
              <button
                type="button"
                className={`${s.loadMoreBtn} ${loading ? s.loadMoreBtnBusy : ''}`}
                aria-busy={loading}
                onClick={() => load(false)}
              >
                {loading ? 'Loading…' : 'Load more'}
              </button>
            </div>
          )}
        </div>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          header={{
            cover: menu.session.banner_local_path ? fileUrl(menu.session.banner_local_path) : (menu.session.banner_url || null),
            name: menu.session.game_name,
            sub: sessionTimeRange(menu.session.started_at, menu.session.duration_seconds),
          }}
          items={[
            { label: 'Play', Icon: IconPlayerPlayFilled, color: 'var(--a)', onClick: () => window.kozo?.api?.games?.launch?.(menu.session.game_id) },
            { label: 'Open game page', Icon: IconExternalLink, onClick: () => navigate(`/game/${menu.session.game_id}`) },
            { label: 'Only this game', Icon: IconDeviceGamepad2, onClick: () => setGameId(String(menu.session.game_id)) },
          ]}
        />
      )}
    </div>
  )
}
