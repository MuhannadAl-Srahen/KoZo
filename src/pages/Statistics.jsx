import React, { useState, useEffect, useCallback } from 'react'
import {
  IconTrophy, IconClock, IconHistory, IconDeviceGamepad2, IconFlame, IconLoader2, IconX,
  IconChartBar, IconEye, IconEyeOff,
} from '@tabler/icons-react'
import { formatDate, formatPlaytime, localDayKey, fmtDate } from '../lib/utils'
import { useNavigate } from 'react-router-dom'
import EmptyState from '../components/ui/EmptyState'
import CoverThumb from '../components/ui/CoverThumb'
import { Skeleton, PanelSkeleton, ChartSkeleton } from '../components/ui/Skeleton'
import s from './Statistics.module.css'

const PERIODS = [
  { key: '1d',  label: '24h' },
  { key: '7d',  label: '7 days' },
  { key: '30d', label: '30 days' },
  { key: 'all', label: 'All time' },
]

// Build the day array for the chart. Each period maps to a fixed window of daily
// columns; 'all' spans from the first data point to today (capped) so it reads as
// a real timeline without hundreds of empty bars.
function buildDays(period, data) {
  const byDay = Object.fromEntries((data || []).map(d => [d.day, d.seconds]))
  const todayMs = Date.now()

  let count
  if (period === 'all') {
    const span = data?.length
      ? Math.ceil((todayMs - new Date(data[0].day + 'T12:00:00').getTime()) / 86400000) + 1
      : 0
    count = Math.min(Math.max(span, 14), 120)
  } else {
    // 24h & 7d → one week of context; 30d → a month.
    count = period === '30d' ? 30 : 7
  }

  const result = []
  for (let i = count - 1; i >= 0; i--) {
    // Local day keys — the backend groups by DATE(started_at,'localtime').
    // Step the local calendar field, NOT the epoch: fixed 86400000 jumps only
    // guarantee distinct UTC days, so a DST transition would repeat one local
    // day (duplicate React key, doubled bar) and drop another. Noon anchoring
    // keeps every bucket inside its own day across a 23h and a 25h day.
    const d = new Date(todayMs)
    d.setHours(12, 0, 0, 0)
    d.setDate(d.getDate() - i)
    const key = localDayKey(d)
    result.push({ day: key, seconds: byDay[key] || 0 })
  }
  return result
}

// All-time view → one bar PER MONTH (trailing 12 months) so the axis reads as
// real month names (Jan, Feb, …) instead of a sea of day bars.
function buildMonths(data) {
  const byMonth = {}
  for (const d of (data || [])) {
    const key = (d.day || '').slice(0, 7)   // YYYY-MM
    if (key) byMonth[key] = (byMonth[key] || 0) + (d.seconds || 0)
  }
  const now = new Date()
  const result = []
  for (let i = 11; i >= 0; i--) {
    const dt = new Date(now.getFullYear(), now.getMonth() - i, 1)
    const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`
    result.push({ key, monthIdx: dt.getMonth(), year: dt.getFullYear(), seconds: byMonth[key] || 0 })
  }
  return result
}

const WEEKDAY_2 = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']
const WEEKDAY_1 = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const MONTHS    = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const DOW       = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// 30 one-letter labels at 10px is mush. Label every Nth column instead, anchored
// on the LAST column so today always carries a label.
const LABEL_EVERY = { '30d': 5 }

function prettyDay(key) {
  const d = new Date(key + 'T12:00:00')
  return `${DOW[d.getDay()]}, ${fmtDate(d, { month: 'short', day: 'numeric' })}`
}
function prettyShort(key) {
  const d = new Date(key + 'T12:00:00')
  return fmtDate(d, { weekday: 'short', month: 'short', day: 'numeric' })
}

// Daily bars (7d / 30d / all). Clicking a bar selects that day so the sections
// below re-scope to it. Hover/selection highlight the BAR itself, not a box.
// Label mode is by PERIOD so it's predictable: 7d → 2-letter weekday on every bar,
// 30d → 1-letter weekday every 5th bar, all → month abbrev per month bar.
function DailyChart({ data, period, selectedDay, onSelectDay, selectedMonth, onSelectMonth }) {
  // All-time → monthly bars so the axis shows month names. A month is clickable like a day
  // (the maker wanted the bars clickable like the game page's): the sections below focus on it.
  if (period === 'all') {
    const months = buildMonths(data)
    const maxSec  = Math.max(...months.map(m => m.seconds), 1)
    const curKey  = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`
    return (
      <div className={s.chartWrap}>
        <div className={s.chart}>
          {months.map((m, mi) => {
            const pct     = m.seconds > 0 ? Math.max((m.seconds / maxSec) * 100, 6) : 0
            const hasData = m.seconds > 0
            const isNow   = m.key === curKey
            const isSel   = m.key === selectedMonth
            return (
              <button type="button" key={m.key} className={s.chartCol} aria-pressed={isSel} data-stats-month={m.key}
                title={`${MONTHS[m.monthIdx]} ${m.year}: ${m.seconds ? formatPlaytime(m.seconds) : 'No activity'}`}
                onClick={() => onSelectMonth(isSel ? null : m.key)}>
                <div className={s.chartBarArea}>
                  <div className={[s.chartBar, hasData ? '' : s.chartBarEmpty, isNow ? s.chartBarToday : '', isSel ? s.chartBarSel : ''].join(' ')}
                    data-grow="y" style={{ height: hasData ? `${pct}%` : undefined, '--i': mi }} />
                </div>
                <div className={`${s.chartLabel} ${isNow ? s.chartLabelToday : ''} ${isSel ? s.chartLabelSel : ''}`}>{MONTHS[m.monthIdx]}</div>
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  const days      = buildDays(period, data)
  const maxSec    = Math.max(...days.map(d => d.seconds), 1)
  const today     = localDayKey()
  const labelMode = period === '30d' ? 'wd1' : 'wd2'
  const every     = LABEL_EVERY[period] || 1

  return (
    <div className={s.chartWrap}>
      <div className={s.chart}>
        {days.map((d, idx) => {
          const dt      = new Date(d.day + 'T12:00:00')
          const pct     = d.seconds > 0 ? Math.max((d.seconds / maxSec) * 100, 6) : 0
          const isToday = d.day === today
          const isSel   = d.day === selectedDay
          const hasData = d.seconds > 0
          // Count back from the end so the anchors land on today, then every
          // 5th day before it — a readable axis instead of 30 crushed glyphs.
          const isAnchor = (days.length - 1 - idx) % every === 0

          const label = !isAnchor
            ? ''
            : labelMode === 'wd1' ? WEEKDAY_1[dt.getDay()] : WEEKDAY_2[dt.getDay()]

          return (
            <button
              type="button"
              key={d.day}
              className={s.chartCol}
              aria-pressed={isSel}
              title={`${prettyDay(d.day)}: ${d.seconds ? formatPlaytime(d.seconds) : 'No activity'}`}
              onClick={() => onSelectDay(isSel ? null : d.day)}
            >
              <div className={s.chartBarArea}>
                <div
                  className={[
                    s.chartBar,
                    hasData ? '' : s.chartBarEmpty,
                    isToday ? s.chartBarToday : '',
                    isSel ? s.chartBarSel : '',
                  ].join(' ')}
                  data-grow="y" style={{ height: hasData ? `${pct}%` : undefined, '--i': idx }}
                />
              </div>
              <div className={`${s.chartLabel} ${isToday ? s.chartLabelToday : ''} ${isSel ? s.chartLabelSel : ''}`}>
                {label}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

const HOUR_LABELS = { 0: '12am', 6: '6am', 12: '12pm', 18: '6pm', 23: '11pm' }
function fmtHour(h) {
  const am = h < 12
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}${am ? 'am' : 'pm'}`
}
function hourSeconds(data, hour) {
  return (data || []).find(d => d.hour === hour)?.seconds || 0
}

// 24h view → real hour-by-hour bars of today (not a single lonely day bar).
// Bars are clickable like the daily view; clicking highlights an hour (caption
// shows in the section header).
function HourlyChart({ data, selectedHour, onSelectHour }) {
  const byHour  = Object.fromEntries((data || []).map(d => [d.hour, d.seconds]))
  const hours   = Array.from({ length: 24 }, (_, h) => ({ hour: h, seconds: byHour[h] || 0 }))
  const maxSec  = Math.max(...hours.map(h => h.seconds), 1)
  const nowHour = new Date().getHours()

  return (
    <div className={s.chartWrap}>
      <div className={s.chart}>
        {hours.map(h => {
          const pct     = h.seconds > 0 ? Math.max((h.seconds / maxSec) * 100, 6) : 0
          const hasData = h.seconds > 0
          const isNow   = h.hour === nowHour
          const isSel   = h.hour === selectedHour
          return (
            <button
              type="button"
              key={h.hour}
              className={s.chartCol}
              aria-pressed={isSel}
              title={`${fmtHour(h.hour)}: ${h.seconds ? formatPlaytime(h.seconds) : 'No activity'}`}
              onClick={() => onSelectHour(isSel ? null : h.hour)}
            >
              <div className={s.chartBarArea}>
                <div
                  className={[s.chartBar, hasData ? '' : s.chartBarEmpty, isNow ? s.chartBarToday : '', isSel ? s.chartBarSel : ''].join(' ')}
                  data-grow="y" style={{ height: hasData ? `${pct}%` : undefined, '--i': h.hour }}
                />
              </div>
              <div className={`${s.chartLabel} ${isNow ? s.chartLabelToday : ''} ${isSel ? s.chartLabelSel : ''}`}>
                {HOUR_LABELS[h.hour] || ''}
              </div>
            </button>
          )
        })}
      </div>
    </div>
  )
}

// ── Loading ghost ─────────────────────────────────────────────────────────────
// Mirrors the real layout so the first paint has the page's final shape and
// nothing jumps when the data arrives.
function StatsGhost() {
  return (
    <div className={s.content}>
      <div className={s.inner}>
        <div className={s.highlights}>
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className={s.hlCard}>
              <Skeleton w={40} h={40} r="var(--r-card)" />
              <div className={s.ghostBody}>
                <Skeleton w="62%" h={18} />
                <Skeleton w="44%" h={10} />
              </div>
            </div>
          ))}
        </div>

        <div className={s.section}>
          <div className={s.ghostHead}><Skeleton w={110} h={10} /></div>
          <ChartSkeleton bars={24} height={140} />
        </div>

        <div className={s.section}>
          <div className={s.ghostHead}><Skeleton w={140} h={10} /></div>
          <PanelSkeleton lines={5} />
        </div>

        <div className={s.bottomGrid}>
          {[0, 1].map(i => (
            <div key={i} className={s.section}>
              <div className={s.ghostHead}><Skeleton w={130} h={10} /></div>
              <PanelSkeleton lines={4} />
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

// ── Main ──────────────────────────────────────────────────────────────────────

const EMPTY_DETAIL = { games: [], achievements: [], sessions: [] }

export default function Statistics() {
  const navigate = useNavigate()
  const [period, setPeriod]   = useState('7d')
  const [stats, setStats]     = useState(null)
  const [loading, setLoading] = useState(true)   // true only before first data arrives
  const [fetching, setFetching] = useState(false) // true during period-switch reloads
  const [selectedDay, setSelectedDay] = useState(null)
  const [dayDetail, setDayDetail] = useState(null)
  const [dayLoading, setDayLoading] = useState(false)
  const [selectedHour, setSelectedHour] = useState(null)   // 24h view
  const [selectedMonth, setSelectedMonth] = useState(null) // All time view: 'YYYY-MM'
  const [monthDetail, setMonthDetail] = useState(null)
  const [monthLoading, setMonthLoading] = useState(false)
  const [hourDetail, setHourDetail] = useState(null)
  const [hourLoading, setHourLoading] = useState(false)
  // Games hidden from the Library are excluded by default so these numbers
  // reconcile with what the Library actually shows. Remembered per browser
  // since it's a view preference, not data.
  const [includeHidden, setIncludeHidden] = useState(() => {
    try { return localStorage.getItem('kozo:stats-include-hidden') === '1' } catch { return false }
  })

  const load = useCallback(async (p, hidden = includeHidden) => {
    if (!window.kozo?.api) return
    // First ever load → show loading placeholder
    // Subsequent loads (period switch) → keep old data visible, show subtle spinner
    if (!stats) setLoading(true)
    else setFetching(true)

    const res = await window.kozo.api.stats.get(p, hidden)
    if (res?.ok) setStats(res.data)
    setLoading(false)
    setFetching(false)
  }, [stats, includeHidden])

  useEffect(() => { load('7d') }, [])

  function toggleHidden() {
    const next = !includeHidden
    setIncludeHidden(next)
    try { localStorage.setItem('kozo:stats-include-hidden', next ? '1' : '0') } catch {}
    // Drill-downs re-fetch on their own effects; the period data does not.
    load(period, next)
  }

  // Fetch the per-day breakdown whenever a bar is selected. A failed read must
  // still resolve to an EMPTY detail, not null — the panels treat a null detail
  // as "still loading" and would spin forever.
  useEffect(() => {
    if (!selectedDay) { setDayDetail(null); return }
    let cancelled = false
    setDayLoading(true)
    Promise.resolve(window.kozo?.api?.stats?.dayActivity?.(selectedDay, includeHidden))
      .then(res => {
        if (cancelled) return
        setDayDetail(res?.ok ? res.data : EMPTY_DETAIL)
        setDayLoading(false)
      })
      .catch(() => { if (!cancelled) { setDayDetail(EMPTY_DETAIL); setDayLoading(false) } })
    return () => { cancelled = true }
  }, [selectedDay, includeHidden])

  // The same for a month bar (All time).
  useEffect(() => {
    if (!selectedMonth) { setMonthDetail(null); return }
    let cancelled = false
    setMonthLoading(true)
    Promise.resolve(window.kozo?.api?.stats?.monthActivity?.(selectedMonth, includeHidden))
      .then(res => {
        if (cancelled) return
        setMonthDetail(res?.ok ? res.data : EMPTY_DETAIL)
        setMonthLoading(false)
      })
      .catch(() => { if (!cancelled) { setMonthDetail(EMPTY_DETAIL); setMonthLoading(false) } })
    return () => { cancelled = true }
  }, [selectedMonth, includeHidden])

  // Fetch the per-hour breakdown whenever an hour bar is selected (24h view).
  useEffect(() => {
    if (selectedHour == null) { setHourDetail(null); return }
    let cancelled = false
    setHourLoading(true)
    Promise.resolve(window.kozo?.api?.stats?.hourActivity?.(selectedHour, includeHidden))
      .then(res => {
        if (cancelled) return
        setHourDetail(res?.ok ? res.data : EMPTY_DETAIL)
        setHourLoading(false)
      })
      .catch(() => { if (!cancelled) { setHourDetail(EMPTY_DETAIL); setHourLoading(false) } })
    return () => { cancelled = true }
  }, [selectedHour, includeHidden])

  function handlePeriod(p) { setPeriod(p); setSelectedDay(null); setSelectedHour(null); setSelectedMonth(null); load(p) }

  const playtime    = stats?.playtime?.seconds ?? 0
  const sessions    = stats?.sessionCount?.count ?? 0
  const achUnlocked = stats?.achievementCounts?.unlocked ?? 0
  const avgSession  = sessions > 0 ? Math.floor(playtime / sessions) : 0
  const gamesCount  = stats?.gamesPlayedCount?.count ?? 0

  const HIGHLIGHTS = [
    { Icon: IconClock,          label: 'Playtime',     value: formatPlaytime(playtime),              color: 'var(--a)' },
    { Icon: IconHistory,        label: 'Sessions',     value: sessions,                                     color: 'var(--info)' },
    { Icon: IconTrophy,         label: 'Unlocked',     value: achUnlocked,                                  color: 'var(--warning)' },
    { Icon: IconDeviceGamepad2, label: 'Games played', value: gamesCount,                                   color: 'var(--success)' },
    { Icon: IconFlame,          label: 'Avg session',  value: avgSession ? formatPlaytime(avgSession) : '0m', color: 'var(--status-onhold)' },
  ]

  // When a day is selected (daily views only) the three lower panels re-scope to
  // that day; otherwise they show the whole period. This replaces the old inline
  // scroll panel — the data lands in the sections the user already reads.
  const dayScoped    = !!selectedDay && period !== '1d'
  const hourScoped   = period === '1d' && selectedHour != null
  const monthScoped  = period === 'all' && !!selectedMonth
  const scoped       = dayScoped || hourScoped || monthScoped
  const detail       = dayScoped ? dayDetail : monthScoped ? monthDetail : hourDetail
  const scopeLoadingNow = scoped && ((dayScoped ? dayLoading : monthScoped ? monthLoading : hourLoading) || !detail)
  const monthName = (key) => fmtDate(new Date(`${key}-15T12:00:00`), { month: 'long', year: 'numeric' })
  const scopeSuffix  = dayScoped
    ? ` · ${prettyShort(selectedDay)}`
    : monthScoped ? ` · ${monthName(selectedMonth)}`
    : hourScoped ? ` · ${fmtHour(selectedHour)} to ${fmtHour((selectedHour + 1) % 24)}` : ''
  const topGames  = scoped ? (detail?.games || [])        : (stats?.topGames || [])
  const recentAch = scoped ? (detail?.achievements || []) : (stats?.recentAchievements || [])
  const longest   = scoped ? (detail?.sessions || [])     : (stats?.longestSessions || [])

  return (
    <div className={s.page}>
      <div className={s.toolbar}>
        <h1 className={s.pageTitle}>Statistics</h1>
        <div className={s.spacer} />
        {fetching && (
          <IconLoader2 size={15} stroke={1.8} className="spin" style={{ color: 'var(--text-muted)' }} />
        )}
        <button
          type="button"
          className={`${s.periodBtn} ${includeHidden ? s.periodBtnActive : s.periodBtnIdle}`}
          aria-pressed={includeHidden}
          onClick={toggleHidden}
          title={includeHidden
            ? 'Counting games you hid from the Library'
            : 'Games hidden from the Library are not counted'}
          style={{ marginRight: 8, display: 'inline-flex', alignItems: 'center', gap: 5 }}
        >
          {includeHidden ? <IconEye size={13} stroke={1.7} /> : <IconEyeOff size={13} stroke={1.7} />}
          Hidden
        </button>
        <div className={s.periodBtns}>
          {PERIODS.map(p => (
            <button
              type="button"
              key={p.key}
              className={`${s.periodBtn} ${period === p.key ? s.periodBtnActive : s.periodBtnIdle}`}
              aria-pressed={period === p.key}
              onClick={() => handlePeriod(p.key)}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {loading && <StatsGhost />}

      {!loading && (
        <div className={s.content}>
          <div className={s.inner}>
            {/* The period's numbers in one row: no boxes, no icons, no colors (the maker's
                "made by AI" review: a tile per number, each with its own colored icon). */}
            <div className={s.highlights}>
              {HIGHLIGHTS.map(({ label, value }, i) => (
                <div key={label} className={s.hlCard} data-rise="" style={{ '--i': i }}>
                  <div className={s.hlValue} title={`${label}: ${value}`}>{value}</div>
                  <div className={s.hlLabel} title={label}>{label}</div>
                </div>
              ))}
            </div>

            {/* Activity chart — hourly for 24h, daily otherwise */}
            <div className={s.section} data-rise="panel" style={{ '--i': 3 }}>
              <div className={s.sectionHead}>
                <div className={s.sectionTitle}>{period === '1d' ? "Today's Activity" : period === 'all' ? 'Monthly Activity' : 'Daily Activity'}</div>
                {monthScoped && (
                  <button type="button" className={s.dayPill} onClick={() => setSelectedMonth(null)} data-stats-month-pill>
                    {monthName(selectedMonth)}{monthDetail?.totalSeconds ? ` · ${formatPlaytime(monthDetail.totalSeconds)}` : ''}
                    <IconX size={12} stroke={2.2} />
                  </button>
                )}
                {period === 'all' && !monthScoped && (
                  <span className={s.sectionHint}>Click a month to focus it</span>
                )}
                {dayScoped && (
                  <button type="button" className={s.dayPill} onClick={() => setSelectedDay(null)}>
                    {prettyDay(selectedDay)}
                    <IconX size={12} stroke={2.2} />
                  </button>
                )}
                {period === '1d' && selectedHour != null && (
                  <button type="button" className={s.dayPill} onClick={() => setSelectedHour(null)}>
                    {fmtHour(selectedHour)} to {fmtHour((selectedHour + 1) % 24)} · {hourSeconds(stats?.hourlyActivity, selectedHour) ? formatPlaytime(hourSeconds(stats?.hourlyActivity, selectedHour)) : 'No activity'}
                    <IconX size={12} stroke={2.2} />
                  </button>
                )}
                {period === '1d' && selectedHour == null && (
                  <span className={s.sectionHint}>Click an hour</span>
                )}
                {period !== '1d' && period !== 'all' && !dayScoped && (
                  <span className={s.sectionHint}>Click a day to focus it</span>
                )}
              </div>
              {period === '1d'
                ? <HourlyChart data={stats?.hourlyActivity} selectedHour={selectedHour} onSelectHour={setSelectedHour} />
                : <DailyChart
                    data={stats?.dailyActivity}
                    period={period}
                    selectedDay={selectedDay}
                    onSelectDay={setSelectedDay}
                    selectedMonth={selectedMonth}
                    onSelectMonth={setSelectedMonth}
                  />}
            </div>

            {/* Playtime by Game — full width with rank + bar combined */}
            <div className={s.section} data-rise="panel" style={{ '--i': 4 }}>
              <div className={s.sectionTitle}>Playtime by Game{scopeSuffix}</div>
              {scopeLoadingNow
                ? <PanelSkeleton lines={5} />
                : !(topGames.length)
                  ? <EmptyState
                      size="sm"
                      Icon={IconChartBar}
                      title={scoped ? 'No playtime in this window' : 'No playtime this period'}
                      desc={scoped ? 'Pick another bar, or clear the selection to see the whole period.' : 'Play a game and it will show up here.'}
                    />
                  : (() => {
                      const max = Math.max(...topGames.map(g => g.seconds), 1)
                      return (
                        <div className={s.hbars}>
                          {topGames.map((g, i) => (
                            <button type="button" key={g.id} className={s.hbar} onClick={() => navigate(`/game/${g.id}`)} title={`Open ${g.name}`}>
                              <CoverThumb path={g.banner_local_path} url={g.banner_url} name={g.name} width={34} />
                              <div className={s.hbarMain}>
                                <div className={s.hbarMeta}>
                                  <span className={s.hbarName}>{g.name}</span>
                                  <span className={`${s.hbarTime} ${i === 0 ? s.hbarTimeTop : ''}`}>{formatPlaytime(g.seconds)}</span>
                                </div>
                                <div className={s.hbarTrack}>
                                  <div className={`${s.hbarFill} ${i === 0 ? s.hbarFillTop : ''}`} data-grow="x" style={{ width: `${(g.seconds / max) * 100}%`, '--i': i }} />
                                </div>
                              </div>
                            </button>
                          ))}
                        </div>
                      )
                    })()
              }
            </div>

            {/* Achievements + Sessions — scoped to the selected day, else the period */}
            <div className={s.bottomGrid}>
              <div className={s.section} data-rise="panel" style={{ '--i': 5 }}>
                <div className={s.sectionTitle}>{scoped ? 'Achievements Unlocked' : 'Recent Achievements'}{scopeSuffix}</div>
                {scopeLoadingNow
                  ? <PanelSkeleton lines={4} />
                  : !(recentAch.length)
                    ? <EmptyState
                        size="sm"
                        Icon={IconTrophy}
                        title={scoped ? 'No unlocks in this window' : 'No unlocks this period'}
                      />
                    : (
                      <div className={s.achList}>
                        {recentAch.map(a => (
                          <div key={`${a.game_name}-${a.display_name}-${a.unlocked_at}`} className={s.achRow}>
                            <div className={s.achThumb}>
                              {a.icon_url
                                ? <img src={a.icon_url} alt="" loading="lazy" decoding="async" onError={e => { e.target.style.display = 'none' }} />
                                : <IconTrophy size={14} stroke={1.5} style={{ color: 'var(--a)' }} />
                              }
                            </div>
                            <div className={s.achBody}>
                              <div className={s.achName} title={a.display_name}>{a.display_name}</div>
                              <div className={s.achGame} title={a.game_name}>{a.game_name}</div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )
                }
              </div>

              <div className={s.section} data-rise="panel" style={{ '--i': 6 }}>
                <div className={s.sectionTitle}>Longest Sessions{scopeSuffix}</div>
                {scopeLoadingNow
                  ? <PanelSkeleton lines={4} />
                  : !(longest.length)
                    ? <EmptyState
                        size="sm"
                        Icon={IconHistory}
                        title={scoped ? 'No sessions in this window' : 'No sessions this period'}
                      />
                    : longest.map(sess => (
                        <div key={sess.id} className={s.rankRow}>
                          <CoverThumb path={sess.banner_local_path} url={sess.banner_url} name={sess.game_name} width={24} />
                          <span className={s.rankName} title={sess.game_name}>{sess.game_name}</span>
                          {sess.started_at && <span className={s.rankDate}>{formatDate(sess.started_at)}</span>}
                          <span className={s.rankVal}>{formatPlaytime(sess.duration_seconds)}</span>
                        </div>
                      ))
                }
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
