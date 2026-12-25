import React, { useEffect, useState } from 'react'
import {
  IconAward, IconDiamond, IconTrophy, IconStars, IconCrown, IconCircleCheck, IconChecklist, IconFlag,
  IconFlag3, IconRepeat, IconCalendarCheck, IconCompass, IconClockHour4, IconHourglass, IconRun,
  IconFlame, IconBolt, IconMoon,
} from '@tabler/icons-react'
import s from './BadgesCard.module.css'

// Profile badges (services/badges.js): KoZo's own trophies. Drawn like the rest of the Profile:
// tiles like Recent XP's, and a hexagon from KoZo's own logo in your accent color instead of
// metal medals (the maker didn't like those: they looked like nothing else in KoZo). The harder
// the badge, the more color its hexagon has. The ones left to earn come after, closest first.
const ICONS = {
  'first-ultra': IconDiamond, 'ultra-10': IconCrown, 'ach-100': IconTrophy, 'ach-500': IconStars, 'ach-1000': IconAward,
  'perfect-1': IconCircleCheck, 'perfect-5': IconChecklist, 'finish-1': IconFlag, 'finish-10': IconFlag3, 'finish-25': IconFlag3,
  replay: IconRepeat, planner: IconCalendarCheck, explorer: IconCompass, 'club-100': IconClockHour4, 'hours-500': IconHourglass,
  marathon: IconRun, 'streak-7': IconFlame, 'streak-30': IconBolt, 'night-owl': IconMoon,
}
const HARD = new Set(['ultra-10', 'ach-1000', 'finish-25', 'perfect-5', 'hours-500', 'streak-30'])
const MEDIUM = new Set(['first-ultra', 'ach-500', 'finish-10', 'perfect-1', 'explorer', 'club-100'])
const tierOf = (key) => HARD.has(key) ? 3 : MEDIUM.has(key) ? 2 : 1

function Emblem({ Icon }) {
  return (
    <span className={s.emblem} aria-hidden="true">
      <svg viewBox="0 0 48 52"><polygon points="24,3 44,14.5 44,37.5 24,49 4,37.5 4,14.5" /></svg>
      <Icon size={20} stroke={1.8} />
    </span>
  )
}

// How many share a row on a wide window: four, or three when four would leave one alone at the end.
const perRow = (n) => (n % 4 === 1 && n % 3 !== 1 ? 3 : 4)

let cache = null

export default function BadgesCard() {
  const [data, setData] = useState(cache)

  useEffect(() => {
    let alive = true
    const load = () => window.kozo?.api?.stats?.badges?.().then(r => { if (alive && r?.ok) { cache = r.data; setData(r.data) } })
    load()
    const ev = window.kozo?.events
    const offs = [ev?.onBadgeEarned?.(load), ev?.onAchievementUnlocked?.(load), ev?.onGameUpdated?.(load)]
    return () => { alive = false; for (const off of offs) { try { off?.() } catch {} } }
  }, [])

  if (!data?.list?.length) return null
  const earned = data.list.filter(b => b.earned).sort((a, b) => tierOf(b.key) - tierOf(a.key))
  const left = data.list.filter(b => !b.earned).sort((a, b) => b.have / b.need - a.have / a.need)

  return (
    <div className={s.card} data-badges="">
      <div className={s.head}>
        <span className={s.title}><IconAward size={14} stroke={1.8} /> Badges</span>
        <span className={s.note}>{data.earned} of {data.total} earned</span>
      </div>
      {earned.length > 0 && (
        <div className={s.grid} style={{ '--per': perRow(earned.length) }}>
          {earned.map(b => (
            <div key={b.key} className={s.badge} data-tier={tierOf(b.key)} title={b.desc} data-badge={b.key} data-earned="1">
              <Emblem Icon={ICONS[b.key] || IconAward} />
              <span className={s.text}>
                <b className={s.name}>{b.name}</b>
                <span className={s.desc}>{b.desc}</span>
              </span>
            </div>
          ))}
        </div>
      )}
      {left.length > 0 && <>
        <div className={s.groupName}>Still to earn</div>
        <div className={s.grid} style={{ '--per': perRow(left.length) }}>
          {left.map(b => (
            <div key={b.key} className={`${s.badge} ${s.locked}`} title={b.desc} data-badge={b.key} data-earned="0">
              <Emblem Icon={ICONS[b.key] || IconAward} />
              <span className={s.text}>
                <span className={s.line}>
                  <b className={s.name}>{b.name}</b>
                  {b.need > 1 && <span className={s.count}>{b.have.toLocaleString()} / {b.need.toLocaleString()}</span>}
                </span>
                <span className={s.desc}>{b.desc}</span>
                {b.need > 1 && <span className={s.bar}><i style={{ width: `${Math.round((b.have / b.need) * 100)}%` }} /></span>}
              </span>
            </div>
          ))}
        </div>
      </>}
    </div>
  )
}
