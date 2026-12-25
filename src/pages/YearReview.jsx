import React, { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  IconCalendarStats, IconCalendarCheck, IconChevronRight, IconClock, IconDeviceGamepad2, IconFlag, IconFlame, IconHistory,
  IconShare2, IconStarFilled, IconTrophy, IconX,
} from '@tabler/icons-react'
import AchImg from '../components/ui/AchImg'
import EmptyState from '../components/ui/EmptyState'
import { Skeleton } from '../components/ui/Skeleton'
import { ratingColor } from '../components/ui/RatingPicker'
import GeneratedCover from '../components/ui/GeneratedCover'
import FinishedGameModal from '../components/modals/FinishedGameModal'
import ShareYear from '../components/stats/ShareYear'
import { posterOf, useHeroArt } from '../lib/heroArt'
import { statsOf } from '../lib/yearCard'
import { fmtDate, formatPlaytime, rarityColor, rarityLabel } from '../lib/utils'
import s from './YearReview.module.css'

// Activity > Your year, in KoZo's own look (the maker: "it looks generic"): the game you played
// most fills the top, like a game's page; its posters are the Library's cards; a month is
// clicked like every chart in Activity and shows what you played then; the finished games are a
// shelf with their ratings. Everything comes from the database already on this PC
// (db/queries/yearReview.js). KoZo may be new to someone, so a section with nothing to say
// simply isn't there.

const MONTHS = Array.from({ length: 12 }, (_, i) => new Date(2024, i, 1))
const monthShort = (i) => fmtDate(MONTHS[i], { month: 'short' }, 'en-US')
const monthLong = (i) => fmtDate(MONTHS[i], { month: 'long' }, 'en-US')
const dayOf = (d) => fmtDate(new Date(d), { day: 'numeric', month: 'short' })
const tint = (color, pct) => `color-mix(in srgb, ${color} ${pct}%, transparent)`

let yearsCache = null
const dataCache = new Map()

function Cover({ g, className = '' }) {
  const [failed, setFailed] = useState(false)
  const src = posterOf(g)
  return (
    <span className={`${s.cover} ${className}`}>
      {src && !failed
        ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />
        : <GeneratedCover name={g.name} compact />}
    </span>
  )
}

// The top: the year's most played game behind the hours, like the cinematic game page.
function Hero({ d, isNow, onOpen }) {
  const g = d.topGames[0] || null
  const { src, wide } = useHeroArt(g)
  return (
    <section className={s.hero} data-fade="" data-year-hero>
      {src && <img key={src} src={src} alt="" className={wide ? s.heroImg : s.heroSoft} decoding="async" />}
      <span className={s.heroShade} />
      <div className={s.heroText}>
        <div className={s.heroLabel}>{isNow ? `${d.year} so far` : d.year}</div>
        <div className={s.heroValue} data-year-hours>{d.seconds > 0 ? formatPlaytime(d.seconds) : 'No play'}</div>
        {d.seconds > 0 && <div className={s.heroSub}>played{d.games > 1 ? ` in ${d.games} games` : ''}</div>}
      </div>
      {g && (
        <button type="button" className={s.heroGame} data-gpnav onClick={() => onOpen(g)}>
          <Cover g={g} className={s.heroCover} />
          <span className={s.heroGameText}>
            <span className={s.heroGameKicker}>Most played</span>
            <span className={s.heroGameName}>{g.name}</span>
            <span className={s.heroGameTime}>{formatPlaytime(g.seconds)}</span>
          </span>
          <IconChevronRight size={18} />
        </button>
      )}
    </section>
  )
}

const STAT_LOOK = {
  games: [IconDeviceGamepad2, 'var(--status-playing)'], sessions: [IconHistory, 'var(--info)'], days: [IconCalendarCheck, 'var(--a)'],
  streak: [IconFlame, 'var(--orange)'], achievements: [IconTrophy, 'var(--amber)'], finished: [IconFlag, 'var(--status-finished)'],
}
function Stats({ d }) {
  return (
    <div className={s.stats}>
      {statsOf(d).map((x, i) => {
        const [Icon, color] = STAT_LOOK[x.key]
        return (
          <div key={x.key} className={s.stat} data-rise="" style={{ '--i': i + 1 }}>
            <span className={s.statIcon} style={{ color, background: tint(color, 12), borderColor: tint(color, 24) }}><Icon size={16} stroke={1.7} /></span>
            <span className={s.statText}><b>{x.value.toLocaleString()}</b><span>{x.label}</span></span>
          </div>
        )
      })}
    </div>
  )
}

// A game with its place in the year, or in the month picked.
function TopCard({ g, place, max, i, onOpen }) {
  return (
    <button type="button" className={s.top} data-gpnav data-rise="" data-year-game={g.id} style={{ '--i': i }} onClick={() => onOpen(g)} title={g.name}>
      <Cover g={g} className={s.topCover} />
      <span className={s.topShade} />
      <span className={s.topPlace}>{place}</span>
      <span className={s.topText}>
        <span className={s.topName}>{g.name}</span>
        <span className={s.topTime}><IconClock size={12} stroke={2} /> {formatPlaytime(g.seconds)} · {g.sessions} {g.sessions === 1 ? 'session' : 'sessions'}</span>
      </span>
      <span className={s.topBar}><span style={{ width: `${Math.max(4, Math.round((g.seconds / max) * 100))}%` }} /></span>
    </button>
  )
}

// One series, so one color and no legend. The top month is labeled, the others on hover; under
// each month the game played most in it. A month is a button, as in the rest of Activity.
function Months({ d, month, onPick }) {
  const max = Math.max(...d.months, 1)
  return (
    <div className={s.months} data-year-months>
      {d.months.map((secs, i) => {
        const pct = secs > 0 ? Math.max(3, Math.round((secs / max) * 100)) : 0
        const top = d.monthGames?.[i]?.[0]
        const on = month === i
        return (
          <button key={i} type="button" className={`${s.col} ${on ? s.colOn : ''} ${month != null && !on ? s.colOff : ''}`} disabled={!secs} data-gpnav={secs ? '' : undefined}
            aria-pressed={on} aria-label={`${monthLong(i)}: ${secs > 0 ? formatPlaytime(secs) : 'no play'}`}
            title={secs > 0 ? `${monthLong(i)}: ${formatPlaytime(secs)}${top ? `, mostly ${top.name}` : ''}` : undefined} onClick={() => onPick(on ? null : i)}>
            <span className={s.barArea}>
              {secs > 0 && <span className={`${s.barLabel} ${d.busiestMonth === i + 1 ? s.barLabelTop : ''}`} style={{ bottom: `calc(${pct}% + 5px)` }}>{formatPlaytime(secs)}</span>}
              {secs > 0 && <span className={s.bar} data-grow="y" style={{ height: `${pct}%`, '--i': i }} />}
            </span>
            <span className={s.axis}>{monthShort(i)}</span>
            {top ? <Cover g={top} className={s.monthCover} /> : <span className={s.monthNone} />}
          </button>
        )
      })}
    </div>
  )
}

// A moment of the year over the game it happened in.
function Moment({ g, Icon, label, value, sub, i, onOpen, children, color }) {
  const { src, wide } = useHeroArt(g || null)
  const Tag = g?.id ? 'button' : 'div'
  return (
    <Tag type={g?.id ? 'button' : undefined} className={s.moment} data-gpnav={g?.id ? '' : undefined} data-rise="" style={{ '--i': i }} onClick={g?.id ? () => onOpen(g) : undefined}>
      {src && <img src={src} alt="" className={wide ? s.momentImg : s.momentSoft} loading="lazy" decoding="async" />}
      <span className={s.momentShade} />
      <span className={s.momentLabel}><Icon size={14} /> {label}</span>
      <span className={s.momentBody}>
        {children}
        <span className={s.momentText}>
          <span className={s.momentValue} style={color ? { color } : undefined} title={String(value)}>{value}</span>
          <span className={s.momentSub} title={sub}>{sub}</span>
        </span>
      </span>
    </Tag>
  )
}

function YearSkeleton() {
  return (
    <div className={s.stack} aria-busy="true" aria-label="Loading">
      <section className={s.hero}>
        <span className={s.heroShade} />
        <div className={s.heroText}>
          <Skeleton w={110} h={12} /><Skeleton w={240} h={58} style={{ margin: '10px 0 8px' }} /><Skeleton w={130} h={13} />
        </div>
        <div className={`${s.heroGame} ${s.heroGameSk}`}><Skeleton w={50} h={75} r={6} /><span className={s.heroGameText}><Skeleton w={70} h={10} /><Skeleton w={130} h={14} style={{ margin: '6px 0' }} /><Skeleton w={44} h={11} /></span></div>
      </section>
      <div className={s.stats}>
        {[0, 1, 2, 3, 4, 5].map(i => <div key={i} className={s.stat}><Skeleton w={34} h={34} r={8} /><span className={s.statText}><Skeleton w={44} h={16} /><Skeleton w={68} h={10} style={{ marginTop: 6 }} /></span></div>)}
      </div>
      <section>
        <div className={s.sectionHead}><h2>Most played</h2></div>
        <div className={s.tops}>{[0, 1, 2, 3, 4].map(i => <Skeleton key={i} w="100%" h="auto" r={12} style={{ aspectRatio: '2 / 3' }} />)}</div>
      </section>
    </div>
  )
}

export default function YearReview() {
  const navigate = useNavigate()
  const thisYear = new Date().getFullYear()
  const [years, setYears] = useState(yearsCache || [thisYear])
  const [year, setYear] = useState(thisYear)
  const [data, setData] = useState(dataCache.get(thisYear) || null)
  const [month, setMonth] = useState(null)      // the month the posters are of, 0 to 11
  const [sharing, setSharing] = useState(false)
  const [finished, setFinished] = useState(null)   // the finished game whose window is open

  useEffect(() => {
    window.kozo?.api?.stats?.years?.().then((res) => {
      if (res?.ok && res.data?.length) { yearsCache = res.data; setYears(res.data) }
    })
  }, [])

  const wanted = useRef(null)   // an answer for a year no longer open is kept, not shown
  function load(y) {
    wanted.current = y
    window.kozo?.api?.stats?.year?.(y).then((res) => {
      if (!res?.ok) return
      dataCache.set(y, res.data)
      if (wanted.current === y) setData(res.data)
    })
  }
  useEffect(() => {
    setMonth(null)
    setData(dataCache.get(year) || null)
    load(year)
    return () => { wanted.current = null }
  }, [year])

  const isNow = year === thisYear
  const d = data?.year === year ? data : null
  const hasAnything = d && (d.seconds > 0 || d.achievements > 0 || d.finished.length > 0)
  const tops = d ? (month != null ? d.monthGames?.[month] || [] : d.topGames) : []
  const open = (g) => navigate(`/game/${g.id}`)
  // The Finished page's own window needs the whole row, so it's read when asked for.
  async function openFinished(g) {
    const r = await window.kozo?.api?.games?.finished?.()
    const row = (r?.ok ? r.data || [] : []).find(x => (g.id ? x.game_id === g.id : x.list_id === g.list_id))
    if (row) setFinished(row)
  }

  const moments = !d ? [] : [
    d.longestSession && { key: 'session', g: d.longestSession, Icon: IconClock, label: 'Longest session', value: formatPlaytime(d.longestSession.seconds), sub: `${d.longestSession.game_name}, ${dayOf(d.longestSession.started_at)}` },
    d.rarest && { key: 'rarest', g: d.rarest, Icon: IconTrophy, label: 'Rarest achievement', value: d.rarest.display_name, color: rarityColor(d.rarest.percent),
      sub: `${rarityLabel(d.rarest.percent)}, ${Number(d.rarest.percent).toFixed(1)}% of players`, icon: d.rarest.icon_url },
    d.bestRated && { key: 'rated', g: d.bestRated, Icon: IconStarFilled, label: 'Best rated', value: `${Math.round(d.bestRated.rating)} out of 10`, color: ratingColor(Math.round(d.bestRated.rating)), sub: d.bestRated.name },
  ].filter(Boolean)

  return (
    <div className={s.page}>
      <div className={s.toolbar}>
        <h1 className={s.pageTitle}><IconCalendarStats size={16} stroke={1.7} /> Your year</h1>
        {years.length > 1 && (
          <div className={s.seg} role="group" aria-label="Year">
            {years.map(y => (
              <button key={y} type="button" data-gpnav aria-pressed={y === year}
                className={`${s.segBtn} ${y === year ? s.segOn : ''}`} onClick={() => setYear(y)}>{y}</button>
            ))}
          </div>
        )}
        <div className={s.spacer} />
        {hasAnything && (
          <button type="button" className={s.shareBtn} data-gpnav onClick={() => setSharing(true)}>
            <IconShare2 size={14} /> Share
          </button>
        )}
      </div>

      <div className={s.content}>
        <div className={s.inner}>
          {!d ? <YearSkeleton /> : !hasAnything ? (
            <EmptyState
              Icon={IconCalendarStats}
              title={isNow ? `Nothing in ${year} yet` : `Nothing in ${year}`}
              desc={isNow ? 'Play something and it starts filling up here.' : 'KoZo has no play or achievements from that year.'}
            />
          ) : (
            <div className={s.stack}>
              <Hero d={d} isNow={isNow} onOpen={open} />
              <Stats d={d} />

              {d.seconds > 0 && (
                <section className={s.panel} data-rise="panel" style={{ '--i': 3 }}>
                  <div className={s.sectionHead}>
                    <h2>Month by month</h2>
                    <span className={s.hint}>Click a month to see what you played in it</span>
                  </div>
                  <Months d={d} month={month} onPick={setMonth} />
                </section>
              )}

              {d.topGames.length > 0 && (
                <section data-year-top>
                  <div className={s.sectionHead}>
                    <h2>{month != null ? `Most played in ${monthLong(month)}` : 'Most played'}</h2>
                    {month != null && <button type="button" className={s.whole} data-gpnav onClick={() => setMonth(null)}><IconX size={13} /> Whole year</button>}
                  </div>
                  <div className={s.tops} key={month ?? 'year'}>
                    {tops.map((g, i) => <TopCard key={g.id} g={g} place={i + 1} i={i} max={tops[0].seconds || 1} onOpen={open} />)}
                  </div>
                </section>
              )}

              {moments.length > 0 && (
                <section>
                  <div className={s.sectionHead}><h2>Moments</h2></div>
                  <div className={s.moments}>
                    {moments.map(({ key, icon, ...m }, i) => (
                      <Moment key={key} {...m} i={i} onOpen={open}>
                        {icon && <AchImg className={s.rareIcon} src={icon} alt="" fallback={null} />}
                      </Moment>
                    ))}
                  </div>
                </section>
              )}

              {d.finished.length > 0 && (
                <section data-year-finished>
                  <div className={s.sectionHead}>
                    <h2>Finished</h2><span className={s.count}>{d.finished.length}</span>
                    <span className={s.spacer} />
                    <button type="button" className={s.whole} data-gpnav onClick={() => navigate('/finished')}>All finished games <IconChevronRight size={13} /></button>
                  </div>
                  <div className={s.shelf}>
                    {d.finished.map((g, i) => (
                      <button key={`${g.id || 'l'}${g.list_id}${i}`} type="button" className={s.done} data-gpnav data-rise={i < 10 ? '' : undefined} style={{ '--i': i }} title={g.name} onClick={() => openFinished(g)}>
                        <Cover g={g} className={s.doneCover} />
                        {g.rating && <span className={s.score} style={{ '--score': ratingColor(Math.round(g.rating)) }}>{Math.round(g.rating)}<small>/10</small></span>}
                        <span className={s.doneName}>{g.name}</span>
                        <span className={s.doneDay}>{dayOf(g.finished_at)}</span>
                      </button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>

      {sharing && d && <ShareYear d={d} isNow={isNow} onClose={() => setSharing(false)} />}
      {finished && <FinishedGameModal g={finished} onClose={() => setFinished(null)} onChanged={() => load(year)} />}
    </div>
  )
}
