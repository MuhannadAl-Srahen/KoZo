import React, { useEffect, useState } from 'react'
import {
  IconAward, IconDiamond, IconTrophy, IconStars, IconCrown, IconCircleCheck, IconChecklist, IconFlag,
  IconFlag3, IconRepeat, IconCalendarCheck, IconCompass, IconClockHour4, IconHourglass, IconRun,
  IconFlame, IconBolt, IconMoon,
} from '@tabler/icons-react'
import s from './BadgesCard.module.css'

// Profile badges (services/badges.js): KoZo's own trophies. The maker asked for "First Ultra
// Rare", "100 hours club", "Finished 10 games", then for them to look good: each is a medal
// in bronze, silver or gold by how hard it is, earned ones struck in metal, the rest an
// empty outline whose ring fills as you get closer.
const ICONS = {
  'first-ultra': IconDiamond, 'ultra-10': IconCrown, 'ach-100': IconTrophy, 'ach-500': IconStars, 'ach-1000': IconAward,
  'perfect-1': IconCircleCheck, 'perfect-5': IconChecklist, 'finish-1': IconFlag, 'finish-10': IconFlag3, 'finish-25': IconFlag3,
  replay: IconRepeat, planner: IconCalendarCheck, explorer: IconCompass, 'club-100': IconClockHour4, 'hours-500': IconHourglass,
  marathon: IconRun, 'streak-7': IconFlame, 'streak-30': IconBolt, 'night-owl': IconMoon,
}
const GOLD = new Set(['ultra-10', 'ach-1000', 'finish-25', 'perfect-5', 'hours-500', 'streak-30'])
const SILVER = new Set(['first-ultra', 'ach-500', 'finish-10', 'perfect-1', 'explorer', 'club-100'])
const metalOf = (key) => GOLD.has(key) ? 'gold' : SILVER.has(key) ? 'silver' : 'bronze'
const METAL_RANK = { gold: 0, silver: 1, bronze: 2 }
const GROUPS = ['Achievements', 'Games', 'Time']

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
  // Per group: earned first (gold before bronze), then the closest to being earned.
  const groups = GROUPS.map(name => ({
    name,
    list: data.list.filter(b => (b.group || 'Time') === name).sort((a, b) =>
      (b.earned - a.earned) || (a.earned ? METAL_RANK[metalOf(a.key)] - METAL_RANK[metalOf(b.key)] : b.have / b.need - a.have / a.need)),
  })).filter(g => g.list.length)

  return (
    <div className={s.card} data-badges="">
      <div className={s.head}>
        <span className={s.title}>Badges</span>
        <span className={s.note}>{data.earned} of {data.total} earned</span>
      </div>
      {groups.map(g => (
        <div key={g.name} className={s.group}>
          <div className={s.groupName}>{g.name}</div>
          <div className={s.grid}>
            {g.list.map(b => {
              const Icon = ICONS[b.key] || IconAward
              const pct = Math.round((b.have / b.need) * 100)
              return (
                <div key={b.key} className={`${s.badge} ${b.earned ? s.earned : s.locked}`} data-metal={metalOf(b.key)}
                  title={b.desc} data-badge={b.key} data-earned={b.earned ? '1' : '0'}>
                  <span className={s.medal} style={b.earned ? undefined : { '--p': pct }}>
                    <span className={s.face}><Icon size={22} stroke={1.8} /></span>
                  </span>
                  <b className={s.name}>{b.name}</b>
                  <span className={s.desc}>{b.desc}</span>
                  {!b.earned && b.need > 1 && <span className={s.count}>{b.have.toLocaleString()} / {b.need.toLocaleString()}</span>}
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
