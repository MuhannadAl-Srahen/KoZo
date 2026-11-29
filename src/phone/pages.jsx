import React, { useMemo, useState } from 'react'
import {
  IconFlame, IconSnowflake, IconClock, IconDeviceGamepad2, IconCircleCheckFilled, IconTrophy, IconPlus,
  IconCalendar, IconTag, IconBell, IconStarFilled, IconDeviceDesktop,
} from '@tabler/icons-react'
import { formatPlaytime, timeAgo } from '../lib/utils'
import { matchesSearch } from '../lib/searchRank'
import { tabOf } from '../lib/libraryTabs'
import { LIST_STATUSES, LIST_STATUS_ORDER } from '../lib/cardModel'
import { Cover, Chip, Waiting, Empty, Tabs, Search, LevelRing, artSrc, countdown, monthKey, monthLabel } from './ui'
import s from './phone.module.css'

const hours = (sec) => formatPlaytime(sec || 0)

// ── Home ──────────────────────────────────────────────────────────────────────
export function Home({ profile, now, library, onOpenGame }) {
  if (!profile) return null
  const byId = new Map((library?.games || []).map(g => [g.id, g]))
  const playing = now?.playing?.[0]
  const last = now?.last
  const t = profile.totals || {}
  return (
    <div className={s.page} data-phone-page="home">
      <section className={`${s.card} ${s.hero}`}>
        <LevelRing level={profile.level} progress={profile.progress} />
        <div className={s.heroText}>
          <div className={s.who}>
            {artSrc(profile.avatar) && <img className={s.avatar} src={artSrc(profile.avatar)} alt="" />}
            <div>
              <div className={s.name}>{profile.name}</div>
              <div className={s.tier}>{profile.tier}</div>
            </div>
          </div>
          <div className={s.xpLine}><b>{(profile.toNextLevel || 0).toLocaleString()} XP</b> to Level {profile.level + 1}</div>
          <div className={s.bar}><span style={{ width: `${profile.progress || 0}%` }} /></div>
          <div className={s.streak}>
            <span><IconFlame size={15} /> {profile.streak}d streak</span>
            <span className={s.muted}>best {profile.bestStreak}d</span>
            <span className={s.freeze}><IconSnowflake size={14} /> {profile.freezes}</span>
          </div>
        </div>
      </section>

      {(playing || last) && (
        <button type="button" className={`${s.card} ${s.nowCard}`} onClick={() => onOpenGame(byId.get(playing?.gameId ?? last?.gameId))}>
          <Cover src={byId.get(playing?.gameId ?? last?.gameId)?.cover} name={playing?.name || last?.name} className={s.nowCover} />
          <div>
            <div className={s.kicker}>{playing ? <><span className={s.liveDot} /> Playing on your PC</> : 'Last played'}</div>
            <div className={s.nowName}>{playing?.name || last?.name}</div>
            <div className={s.muted}>{playing ? (playing.started_at ? `Since ${new Date(playing.started_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '') : timeAgo(last.at)}</div>
          </div>
        </button>
      )}

      <section className={s.stats}>
        <div className={s.stat}><IconClock size={16} /><b>{hours(t.seconds)}</b><span>Played</span></div>
        <div className={s.stat}><IconDeviceGamepad2 size={16} /><b>{t.games || 0}</b><span>Games</span></div>
        <div className={s.stat}><IconCircleCheckFilled size={16} /><b>{t.finished || 0}</b><span>Finished</span></div>
        <div className={s.stat}><IconTrophy size={16} /><b>{(t.achievements || 0).toLocaleString()}</b><span>Achievements</span></div>
      </section>

      {profile.recent?.length > 0 && (
        <section className={s.section}>
          <h2 className={s.h2}>Recent sessions</h2>
          <div className={s.rows}>
            {profile.recent.map((r, i) => (
              <button key={i} type="button" className={s.row} onClick={() => onOpenGame(byId.get(r.gameId))}>
                <Cover src={byId.get(r.gameId)?.cover} name={r.name} className={s.rowThumb} />
                <div className={s.rowText}><b>{r.name}</b><span>{timeAgo(r.started_at)}</span></div>
                <span className={s.rowEnd}>{hours(r.seconds)}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {profile.badges?.length > 0 && (
        <section className={s.section}>
          <h2 className={s.h2}>Badges <span className={s.count}>{profile.badges.filter(b => b.earned).length} of {profile.badges.length}</span></h2>
          <div className={s.badges}>
            {profile.badges.filter(b => b.earned).map(b => <Chip key={b.key} tone="accent">{b.name}</Chip>)}
          </div>
        </section>
      )}
    </div>
  )
}

// ── Library (read only: nothing here starts a game) ──────────────────────────
const LIB_TABS = [['current', 'Current'], ['on_hold', 'On hold'], ['finished', 'Finished'], ['dropped', 'Dropped']]
export function Library({ library, onOpenGame }) {
  const [tab, setTab] = useState('current')
  const [q, setQ] = useState('')
  const games = library?.games || []
  const tabOfGame = (g) => tabOf({ completion_status: g.status })
  const counts = Object.fromEntries(LIB_TABS.map(([k]) => [k, games.filter(g => tabOfGame(g) === k).length]))
  const shown = games.filter(g => (q ? matchesSearch(g.name, q) : tabOfGame(g) === tab))
  return (
    <div className={s.page} data-phone-page="library">
      <Search value={q} onChange={setQ} placeholder="Search your library" />
      {!q && <Tabs label="Library" value={tab} onChange={setTab} items={LIB_TABS.filter(([k]) => k === 'current' || counts[k]).map(([key, label]) => ({ key, label, count: counts[key] }))} />}
      {shown.length === 0
        ? <Empty icon={<IconDeviceGamepad2 size={28} />} title={q ? `No games match "${q}"` : 'Nothing here'} />
        : (
          <div className={s.grid}>
            {shown.map(g => (
              <button key={g.id} type="button" className={s.gameCard} onClick={() => onOpenGame(g)} data-phone-game="">
                <Cover src={g.cover} name={g.name} />
                <div className={s.cardName}>{g.name}</div>
                <div className={s.cardMeta}>
                  <span><IconClock size={12} /> {hours(g.seconds)}</span>
                  {g.ach?.[1] > 0 && <span><IconTrophy size={12} /> {g.ach[0]}/{g.ach[1]}</span>}
                </div>
              </button>
            ))}
          </div>
        )}
    </div>
  )
}

// ── Game List ────────────────────────────────────────────────────────────────
export function GameList({ rows, sales, onOpenRow, onAdd }) {
  const [tab, setTab] = useState('want_to_play')
  const [q, setQ] = useState('')
  const counts = Object.fromEntries(LIST_STATUS_ORDER.map(k => [k, rows.filter(r => r.status === k).length]))
  const shown = rows.filter(r => (q ? matchesSearch(r.name, q) : r.status === tab))
  return (
    <div className={s.page} data-phone-page="list">
      <Search value={q} onChange={setQ} placeholder="Search your Game List" />
      {!q && <Tabs label="Game List" value={tab} onChange={setTab} items={LIST_STATUS_ORDER.filter(k => k === 'want_to_play' || counts[k]).map(key => ({ key, label: LIST_STATUSES[key].label, count: counts[key] }))} />}
      {shown.length === 0
        ? <Empty icon={<IconPlus size={28} />} title={q ? `No games match "${q}"` : 'Nothing here yet'} text="Add a game from Steam with the + button." />
        : (
          <div className={s.grid}>
            {shown.map(r => {
              const sale = r.steam_app_id ? sales.get(r.steam_app_id) : null
              return (
                <button key={r.id} type="button" className={s.gameCard} onClick={() => onOpenRow(r)} data-phone-row="">
                  <Cover src={r.art} name={r.name} />
                  {sale && <span className={s.saleBadge}>-{sale.price.pct}% <b>{sale.price.finalText}</b></span>}
                  <div className={s.cardName}>{r.name}</div>
                  <div className={s.cardMeta}>
                    {r.waiting ? <Waiting /> : <>
                      {r.rating != null && <span><IconStarFilled size={11} /> {r.rating}/10</span>}
                      {r.planned_month && <span><IconCalendar size={12} /> {monthLabel(r.planned_month)}</span>}
                      {r.alert && <span><IconBell size={12} /> alert</span>}
                    </>}
                  </div>
                </button>
              )
            })}
          </div>
        )}
      <button type="button" className={s.fab} onClick={onAdd} aria-label="Add a game" data-phone-add=""><IconPlus size={24} /></button>
    </div>
  )
}

// ── Discounts (the PC's last answer) ─────────────────────────────────────────
export function Discounts({ deals, rows, onOpenStore, onOpenRow }) {
  const [tab, setTab] = useState('deals')
  const mine = (deals?.yours?.length || 0) + (deals?.alerts?.length || 0)
  const byApp = new Map(rows.filter(r => r.steam_app_id).map(r => [r.steam_app_id, r]))
  if (!deals?.at) return <div className={s.page}><Empty icon={<IconTag size={28} />} title="No prices yet" text="Open Discounts on your PC once; its prices come here." /></div>
  const card = (d) => (
    <button key={d.appid} type="button" className={s.dealCard} onClick={() => onOpenStore({ appid: d.appid, name: d.name, art: d.header || d.capsule })} data-phone-deal="">
      <Cover src={d.header || d.capsule} name={d.name} wide />
      <div className={s.dealBody}>
        <div className={s.cardName}>{d.name}</div>
        <div className={s.price}>
          {d.price?.pct > 0 && <span className={s.pct}>-{d.price.pct}%</span>}
          {d.price?.originalText && d.price?.pct > 0 && <s>{d.price.originalText}</s>}
          <b>{d.price?.finalText}</b>
        </div>
        <div className={s.cardMeta}>
          {d.low === 'lowest' && <Chip tone="ok">Lowest ever</Chip>}
          {d.reviews?.label && <span>{d.reviews.label}</span>}
          {byApp.has(d.appid) && <span>On your Game List</span>}
        </div>
      </div>
    </button>
  )
  return (
    <div className={s.page} data-phone-page="deals">
      <div className={s.note}>Prices for {deals.cc || 'your store'} · updated {timeAgo(new Date(deals.at).toISOString())}</div>
      <Tabs label="Discounts" value={tab} onChange={setTab} items={[{ key: 'deals', label: 'Deals', count: deals.deals?.length || 0 }, { key: 'mine', label: 'My games', count: mine }]} />
      {tab === 'deals'
        ? <div className={s.dealGrid}>{(deals.deals || []).map(card)}</div>
        : (
          <>
            {deals.alerts?.length > 0 && (
              <section className={s.section}>
                <h2 className={s.h2}>Price alerts</h2>
                <div className={s.rows}>
                  {deals.alerts.map(a => (
                    <button key={a.appid} type="button" className={s.row} onClick={() => byApp.get(a.appid) ? onOpenRow(byApp.get(a.appid)) : onOpenStore({ appid: a.appid, name: a.name, art: a.header })}>
                      <Cover src={a.header} name={a.name} className={s.rowThumbWide} wide />
                      <div className={s.rowText}><b>{a.name}</b><span>Now {a.price?.finalText || '?'}{a.targetText ? `, your alert is ${a.targetText}` : ''}</span></div>
                      {a.hit && <Chip tone="ok">Reached</Chip>}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {deals.yours?.length > 0 && (
              <section className={s.section}>
                <h2 className={s.h2}>On your Game List</h2>
                <div className={s.dealGrid}>{deals.yours.map(card)}</div>
              </section>
            )}
            {!mine && <Empty icon={<IconBell size={28} />} title="None of your games are on sale" text="Games you want and price alerts show here." />}
          </>
        )}
    </div>
  )
}

// ── Upcoming ─────────────────────────────────────────────────────────────────
export function Upcoming({ upcoming, rows, onOpenRow, onOpenStore }) {
  const [tab, setTab] = useState('tracked')
  const tracked = rows.filter(r => r.track || r.status === 'upcoming')
  const groups = useMemo(() => {
    const out = { now: [], soon: [], later: [], tba: [] }
    for (const r of tracked) {
      const t = Date.parse(r.release_date || '')
      if (!Number.isFinite(t)) out.tba.push(r)
      else if (t <= Date.now()) out.now.push(r)
      else if (t - Date.now() < 31 * 864e5) out.soon.push(r)
      else out.later.push(r)
    }
    for (const k of ['soon', 'later']) out[k].sort((a, b) => Date.parse(a.release_date) - Date.parse(b.release_date))
    return out
  }, [tracked])
  const days = useMemo(() => {
    const m = new Map()
    for (const it of upcoming?.calendar?.items || []) {
      if (it.day < Date.now() - 864e5) continue
      const key = new Date(it.day).toDateString()
      if (!m.has(key)) m.set(key, { day: it.day, items: [] })
      m.get(key).items.push(it)
    }
    return [...m.values()].sort((a, b) => a.day - b.day)
  }, [upcoming])
  const card = (r) => {
    const c = countdown(r.release_date)
    return (
      <button key={r.id} type="button" className={s.gameCard} onClick={() => onOpenRow(r)}>
        <Cover src={r.art} name={r.name} />
        {c && <span className={`${s.chipOnArt} ${c.tone ? s['chipOnArt_' + c.tone] : ''}`}>{c.text}</span>}
        <div className={s.cardName}>{r.name}</div>
        <div className={s.cardMeta}>{r.waiting ? <Waiting /> : <span>{r.release_date || 'Date not announced'}</span>}</div>
      </button>
    )
  }
  const group = (title, list) => list.length > 0 && (
    <section className={s.section} key={title}>
      <h2 className={s.h2}>{title} <span className={s.count}>{list.length}</span></h2>
      <div className={s.grid}>{list.map(card)}</div>
    </section>
  )
  return (
    <div className={s.page} data-phone-page="upcoming">
      <Tabs label="Upcoming" value={tab} onChange={setTab} items={[{ key: 'tracked', label: 'Tracked', count: tracked.length }, { key: 'steam', label: 'Steam' }]} />
      {tab === 'tracked'
        ? (tracked.length === 0
          ? <Empty icon={<IconCalendar size={28} />} title="You aren't tracking any releases" text="Track a game from Steam's calendar, or add one as Upcoming." />
          : <>{group('Out now', groups.now)}{group('This month', groups.soon)}{group('Later', groups.later)}{group('Date not announced', groups.tba)}</>)
        : (days.length === 0
          ? <Empty icon={<IconDeviceDesktop size={28} />} title="No calendar yet" text="Open Upcoming on your PC once; Steam's calendar comes here." />
          : days.map(d => (
            // Steam's calendar as the PC last saw it: each day's games as Steam's own capsules,
            // the most wanted first. A tap shows the game, with Add and Open on Steam.
            <section key={d.day} className={s.section}>
              <h2 className={s.h2}>{new Date(d.day).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })} <span className={s.count}>{d.items.length}</span></h2>
              <div className={s.calGrid}>
                {d.items.map(it => {
                  const listed = it.onList || rows.some(r => r.steam_app_id === it.appid)
                  return (
                    <button key={it.appid} type="button" className={s.calCard} data-phone-cal=""
                      onClick={() => onOpenStore({ appid: it.appid, name: it.name, art: it.capsule || it.portrait, release: new Date(it.day).toDateString() })}>
                      <Cover src={it.capsule || it.portrait} name={it.name} wide />
                      {(listed || it.onWishlist || it.v1) && (
                        <span className={`${s.chipOnArt} ${listed ? s.chipOnArt_accent : ''}`}>{listed ? 'On your list' : it.onWishlist ? 'Wishlisted' : '1.0'}</span>
                      )}
                      <div className={s.cardName}>{it.name}</div>
                    </button>
                  )
                })}
              </div>
            </section>
          )))}
    </div>
  )
}

export { monthKey }
