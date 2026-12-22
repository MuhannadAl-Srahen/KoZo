import React, { useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  IconEdit, IconCheck, IconX, IconClock, IconDeviceGamepad2,
  IconTrophy, IconHistory, IconFlame, IconCalendar, IconPhoto, IconStar,
  IconLoader2, IconTrash, IconCircleCheckFilled, IconChevronRight,
  IconUser, IconFlag, IconChartBar, IconCategory, IconPlus,
  IconAward,
  IconRepeat, IconTargetArrow, IconInfoCircle, IconSnowflake,
} from '@tabler/icons-react'
import { fileUrl, formatPlaytime, getBannerBg, timeAgo, localDayKey } from '../lib/utils'
import { useAccentColor } from '../context/AccentColorContext'
import ImageCropModal from '../components/modals/ImageCropModal'
import Modal from '../components/ui/Modal'
import EmptyState from '../components/ui/EmptyState'
import AchImg from '../components/ui/AchImg'
import { Skeleton } from '../components/ui/Skeleton'
import BadgesCard from '../components/BadgesCard'
import { useHeroArt } from '../lib/heroArt'
import s from './Profile.module.css'


// Banner gradient themes — pick a vibe without uploading an image.
const BANNER_STYLES = {
  accent: 'radial-gradient(120% 120% at 15% 0%, var(--ad), transparent 60%), linear-gradient(135deg, var(--surface-2), var(--bg))',
  sunset: 'linear-gradient(135deg, #f97316, #db2777 65%, #1a0f1e)',
  ocean: 'linear-gradient(135deg, #0ea5e9, #2dd4bf 65%, #0a1422)',
  aurora: 'linear-gradient(135deg, #22c55e, #a855f7 65%, #0b0b18)',
  ember: 'linear-gradient(135deg, #ef4444, #f59e0b 65%, #190f0a)',
  grape: 'linear-gradient(135deg, #7c3aed, #ec4899 65%, #140b1e)',
  forest: 'linear-gradient(135deg, #166534, #84cc16 65%, #0a0f0a)',
  mono: 'linear-gradient(135deg, #2b2b3a, #0c0c14)',
}
const BANNER_ORDER = ['accent', 'sunset', 'ocean', 'aurora', 'ember', 'grape', 'forest', 'mono']

const TITLES = ['', 'Completionist', 'Achievement Hunter', 'Collector', 'Explorer',
  'Night Owl', 'Speedrunner', 'Backlog Slayer', 'Veteran', 'Casual Gamer']

const MAX_SHOWCASE = 4

// Icon tints. Every one is a token so the palette can never drift from
// variables.css (and so the accent-driven ones follow the user's accent).
const TINT_PLAY  = 'var(--a)'
const TINT_GAMES = 'var(--green)'
const TINT_ACH   = 'var(--amber)'
const TINT_SESS  = 'var(--blue)'
const TINT_FIRE  = 'var(--orange)'

// XP per unlock by rarity: the same bands and numbers as electron/services/xp.js RARITY_XP.
const RARITY_ROWS = [
  { key: 'ultra',    name: 'Ultra Rare', xp: 500, color: 'var(--rarity-ultra)' },
  { key: 'very',     name: 'Very Rare',  xp: 250, color: 'var(--rarity-very)' },
  { key: 'rare',     name: 'Rare',       xp: 120, color: 'var(--rarity-rare)' },
  { key: 'uncommon', name: 'Uncommon',   xp: 80,  color: 'var(--rarity-uncommon)' },
  { key: 'common',   name: 'Common',     xp: 55,  color: 'var(--rarity-common)' },
]
const RARITY_BY_KEY = Object.fromEntries(RARITY_ROWS.map(r => [r.key, r]))

// A token colour can't be string-concatenated into an alpha hex, so the soft
// fill/border are mixed at paint time instead.
function tint(color, pct) {
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`
}

function initials(name) {
  const p = (name || '').trim().split(/\s+/).filter(Boolean)
  if (!p.length) return 'P'
  return (p[0][0] + (p[1]?.[0] || '')).toUpperCase()
}
function memberSince(iso) {
  if (!iso) return 'Never'
  return new Date(iso).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}
function parseIds(raw) {
  try { const a = JSON.parse(raw || '[]'); return Array.isArray(a) ? a.map(String) : [] } catch { return [] }
}

// Collapse repeated same-game session entries from the same calendar day into
// one "N sessions" row so the feed isn't spammed by short play bursts.
// Achievement/finished entries pass through untouched; newest-first preserved.
function mergeXpHistory(entries) {
  const merged = []
  const sessionKey = new Map()   // "label|YYYY-M-D" -> merged entry
  for (const e of entries) {
    if (e.type !== 'session') { merged.push(e); continue }
    const d = new Date(e.ts)
    const key = `${e.label}|${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
    const hit = sessionKey.get(key)
    if (hit) {
      hit.xp += e.xp
      hit.count += 1
      hit.totalSeconds += e.detail || 0
    } else {
      const entry = { ...e, count: 1, totalSeconds: e.detail || 0 }
      sessionKey.set(key, entry)
      merged.push(entry)
    }
  }
  return merged
}

// Cover <img> onError: if the local file is missing (e.g. right after a backup
// restore), retry once with the remote banner_url before hiding the image.
function coverError(e, remote) {
  const img = e.target
  if (remote && img.src !== remote && !img.dataset.fallbackTried) {
    img.dataset.fallbackTried = '1'
    img.src = remote
    return
  }
  img.style.display = 'none'
}

// A year of play, Monday-first columns, for the profile heatmap. `daily` is
// stats.dailyActivity ([{ day: 'YYYY-MM-DD' local, seconds }]).
const HEAT_WEEKS = 52
// The two date formats, made once: toLocaleDateString builds a new formatter on every call, and
// the heatmap's 364 labels took about 70 ms of each Profile visit in the development build.
const HEAT_MONTH = new Intl.DateTimeFormat(undefined, { month: 'short' })
const HEAT_LABEL = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
// Built once per answer and day, so a revisit (the page cache paints the same stats) costs nothing.
let heatMemo = null
function heatmapFor(daily) {
  const today = localDayKey(new Date())
  if (heatMemo && heatMemo.daily === daily && heatMemo.today === today) return heatMemo.heat
  heatMemo = { daily, today, heat: buildHeatmap(daily) }
  return heatMemo.heat
}
function buildHeatmap(daily) {
  const byDay = new Map((daily || []).map(d => [d.day, d.seconds || 0]))
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const start = new Date(today)
  start.setDate(start.getDate() - ((today.getDay() + 6) % 7) - (HEAT_WEEKS - 1) * 7)
  const weeks = []
  let total = 0, daysPlayed = 0, lastMonth = -1
  for (let w = 0; w < HEAT_WEEKS; w++) {
    const days = []
    let month = null
    for (let d = 0; d < 7; d++) {
      const dt = new Date(start); dt.setDate(start.getDate() + w * 7 + d)
      const future = dt > today
      const seconds = future ? 0 : (byDay.get(localDayKey(dt)) || 0)
      if (seconds) { total += seconds; daysPlayed++ }
      if (d === 0 && dt.getMonth() !== lastMonth) { month = HEAT_MONTH.format(dt); lastMonth = dt.getMonth() }
      const level = !seconds ? 0 : seconds < 1800 ? 1 : seconds < 3600 ? 2 : seconds < 7200 ? 3 : 4
      days.push({ seconds, level, future, date: new Date(dt), label: HEAT_LABEL.format(dt) })
    }
    weeks.push({ month, days })
  }
  // The first column's month when the next month starts within three weeks: both labels
  // drew over each other.
  const next = weeks.findIndex((w, i) => i > 0 && w.month)
  if (weeks[0]?.month && next > 0 && next < 3) weeks[0].month = null
  return { weeks, total, daysPlayed }
}

// One day of play, from the heatmap: every game played (time, sessions) and
// the achievements unlocked that day.
function DayModal({ date, onClose }) {
  const navigate = useNavigate()
  const [data, setData] = useState(null)
  useEffect(() => {
    const from = new Date(date); from.setHours(0, 0, 0, 0)
    const to = new Date(from); to.setDate(to.getDate() + 1)
    Promise.all([
      window.kozo?.api?.sessions?.list?.({ from: from.toISOString(), to: new Date(to.getTime() - 1).toISOString() }),
      window.kozo?.api?.achievements?.listAll?.({ status: 'unlocked', unlockedFrom: from.toISOString(), unlockedTo: to.toISOString(), sort: 'recent' }),
    ]).then(([sRes, aRes]) => {
      const sessions = sRes?.ok ? sRes.data || [] : []
      const byGame = new Map()
      for (const x of sessions) {
        const g = byGame.get(x.game_id) || { id: x.game_id, name: x.game_name, cover: x.banner_local_path ? fileUrl(x.banner_local_path) : x.banner_url, seconds: 0, sessions: [] }
        g.seconds += x.duration_seconds || 0
        g.sessions.push(x)
        byGame.set(x.game_id, g)
      }
      setData({
        games: [...byGame.values()].sort((a, b) => b.seconds - a.seconds),
        total: sessions.reduce((a, x) => a + (x.duration_seconds || 0), 0),
        achievements: aRes?.ok ? aRes.data || [] : [],
      })
    })
  }, [date])
  const time = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return (
    <Modal title={date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
      icon={<IconCalendar size={17} stroke={1.6} />} onClose={onClose} width={620}>
      {!data ? <div className={s.dayLoading}><IconLoader2 size={16} className="spin" /> Loading…</div> : (
        <div className={s.dayBody}>
          <div className={s.dayStats}>
            <div><strong>{formatPlaytime(data.total)}</strong><span>played</span></div>
            <div><strong>{data.games.length}</strong><span>game{data.games.length === 1 ? '' : 's'}</span></div>
            <div><strong>{data.achievements.length}</strong><span>achievement{data.achievements.length === 1 ? '' : 's'}</span></div>
          </div>
          {data.games.map(g => (
            <button key={g.id} type="button" className={s.dayGame} onClick={() => { onClose(); navigate(`/game/${g.id}`) }}>
              <span className={s.dayCover} style={{ background: getBannerBg(g.id) }}>{g.cover && <img src={g.cover} alt="" />}</span>
              <span className={s.dayGameText}>
                <strong>{g.name}</strong>
                <span>{g.sessions.map(x => `${time(x.started_at)} to ${time(x.ended_at)}`).join(' · ')}</span>
              </span>
              <span className={s.dayGameTime}>{formatPlaytime(g.seconds)}</span>
            </button>
          ))}
          {data.achievements.length > 0 && (
            <>
              <div className={s.dayHead}><IconTrophy size={14} /> Unlocked this day</div>
              <div className={s.dayAchs}>
                {data.achievements.map(a => (
                  <div key={a.unlock_id || a.id} className={s.dayAch}>
                    <AchImg src={a.icon_url} fallback={<span className={s.dayAchBlank} />} />
                    <span className={s.dayGameText}>
                      <strong>{a.display_name}</strong>
                      <span>{a.game_name} · {time(a.unlocked_at)}</span>
                    </span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </Modal>
  )
}

// Compact "when" for XP history rows: "2m ago", "3h ago", "Yesterday", "Jun 12".
const XP_EVENT_META = {
  session: { Icon: IconClock, color: TINT_PLAY, verb: 'Played' },
  achievement: { Icon: IconTrophy, color: TINT_ACH, verb: 'Unlocked' },
  finished: { Icon: IconCircleCheckFilled, color: TINT_GAMES, verb: 'Finished' },
  replay: { Icon: IconRepeat, color: TINT_GAMES, verb: 'Finished again' },
}

// "3 reached": hour milestones, games played an hour or more, games finished on plan.
function milestoneSub(m) {
  const n = (m?.hours || 0) + (m?.explored || 0) + (m?.onPlan || 0)
  return n ? `${n} reached` : 'none yet'
}

// The one-time repair of the last short break in the play streak (services/xp.js
// repairCandidate). The maker: "if I miss a day streak is there a way that I can get it back".
function StreakRepair({ days, onDone }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const when = days.map(d => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })).join(' and ')
  async function repair() {
    setBusy(true); setError(null)
    const r = await window.kozo?.api?.stats?.repairStreak?.()
    setBusy(false)
    if (r?.ok) onDone?.()
    else setError(r?.error || "Couldn't repair the streak.")
  }
  return (
    <div className={s.streakRepair} data-streak-repair>
      <IconSnowflake size={18} stroke={1.7} className={s.streakRepairIcon} />
      <div className={s.streakRepairText}>
        <strong>You missed {when}.</strong>
        <span>Use your one-time streak repair: {days.length === 1 ? 'that day counts' : 'those days count'} as frozen and your streak joins back up. It adds no XP for the missed {days.length === 1 ? 'day' : 'days'} themselves.</span>
        {error && <span className={s.streakRepairError}>{error}</span>}
      </div>
      <button type="button" className={s.streakRepairBtn} onClick={repair} disabled={busy}>
        {busy ? <IconLoader2 size={14} className="spin" /> : <IconSnowflake size={14} stroke={1.8} />} Repair my streak
      </button>
    </div>
  )
}

// Every way to earn XP, from electron/services/xp.js RULES, so it can't drift from the math.
function XpGuide({ rules, onClose }) {
  const rows = [
    { Icon: IconClock, color: TINT_PLAY, title: 'Play', text: `${rules.perHour} XP for every hour you play.` },
    { Icon: IconTrophy, color: TINT_ACH, title: 'Unlock achievements', text: 'Worth more the rarer they are:', rarity: true },
    { Icon: IconAward, color: 'var(--rarity-ultra)', title: '100% a game', text: `Unlock every achievement in a game: ${rules.perfect.perAchievement} XP for each one it has (${rules.perfect.min} to ${rules.perfect.max.toLocaleString()}).` },
    { Icon: IconCircleCheckFilled, color: TINT_GAMES, title: 'Finish a game', text: `${rules.finish} XP when you mark a game Finished.` },
    { Icon: IconRepeat, color: TINT_GAMES, title: 'Play it again', text: `Start a new playthrough from the game's page and finish it: another ${rules.finish} XP, once you've played at least ${rules.replayMinHours} hour${rules.replayMinHours === 1 ? '' : 's'} of it.` },
    { Icon: IconTargetArrow, color: TINT_SESS, title: 'Milestones', text: `Hours in one game: ${rules.hourMilestones.map(m => `${m.hours}h +${m.xp}`).join(', ')}. Every game you play for an hour: +${rules.explored}. A game finished in the month Play Plan had it for: +${rules.onPlan}.` },
    { Icon: IconFlame, color: TINT_FIRE, title: 'Streaks', text: `${rules.streakDay} XP for each day of your longest run of days played in a row.` },
    { Icon: IconSnowflake, color: 'var(--info)', title: 'Streak freezes', text: 'Every 7 days played in a row earns a freeze (you can hold 2). Miss a day and a freeze keeps your streak going by itself; a frozen day adds no XP of its own. Once, you can also repair a short break from your Profile.' },
  ]
  return (
    <Modal title="How XP works" icon={<IconInfoCircle size={17} stroke={1.6} />} width={560} onClose={onClose}>
      <div className={s.xpGuide} data-xp-guide="">
        {rows.map(r => (
          <div key={r.title} className={s.xpGuideRow}>
            <r.Icon size={17} stroke={1.7} style={{ color: r.color }} />
            <div>
              <div className={s.xpGuideTitle}>{r.title}</div>
              <div className={s.xpGuideText}>{r.text}</div>
              {r.rarity && (
                <div className={s.xpGuideRarity}>
                  {rules.rarity.map(b => (
                    <span key={b.key} className={s.xpGuideChip} style={{ '--rar': (RARITY_BY_KEY[b.key] || {}).color }}>
                      {b.name} <b>{b.xp}</b>
                    </span>
                  ))}
                  <span className={s.xpGuideChip} style={{ '--rar': 'var(--text-muted)' }}>Rarity unknown <b>{rules.unknownRarity}</b></span>
                </div>
              )}
            </div>
          </div>
        ))}
        <p className={s.xpGuideFoot}>Each level needs 100 XP more than the one before.</p>
      </div>
    </Modal>
  )
}

// One compact Recent-XP entry card — shared by the profile grid and the
// full-history modal so they always look identical.
function XpEntryCard({ entry }) {
  const meta = XP_EVENT_META[entry.type] || XP_EVENT_META.session
  const rarity = entry.type === 'achievement' ? RARITY_BY_KEY[entry.detail] : null
  const sub = [timeAgo(entry.ts)]
  if (rarity) sub.unshift(rarity.name)
  if (entry.type === 'replay' && entry.detail) sub.unshift(`Playthrough ${entry.detail}`)
  if (entry.type === 'session') {
    if (entry.count > 1) sub.push(`${entry.count} sessions`)
    if (entry.totalSeconds) sub.push(formatPlaytime(entry.totalSeconds))
  }
  const title = `${meta.verb} ${entry.label}`
  const subText = sub.join(' · ')
  return (
    <div className={s.xpEntry}>
      <meta.Icon size={15} stroke={1.8} style={{ color: rarity ? rarity.color : meta.color, flexShrink: 0 }} />
      <div className={s.xpEntryInfo}>
        <div className={s.xpEntryTitle} title={title}>{title}</div>
        <div className={s.xpEntrySub} title={subText}>{subText}</div>
      </div>
      <span className={s.xpEntryXp}>+{entry.xp}</span>
    </div>
  )
}

// Fixed-height stand-in for the XP hero. It composes the real card's class, so
// the page is exactly as tall before XP resolves as after — the old code moved
// everything below it by 44px the moment the number arrived.
function XpCardGhost() {
  return (
    <div className={s.xpCardGhost} aria-hidden="true">
      <div className={s.xpHero}>
        <Skeleton w={120} h={120} r="50%" />
        <div className={s.xpGhostInfo}>
          <Skeleton w={150} h={20} />
          <Skeleton w={110} h={12} />
          <Skeleton w="100%" h={9} r="var(--r-sm)" />
        </div>
      </div>
      <div className={s.xpBreakdown}>
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} h={52} r="var(--r-input)" />
        ))}
      </div>
    </div>
  )
}

// Module-level cache of the last loaded profile so navigating back to /profile
// renders instantly from memory and refreshes in the background — instead of
// flashing the full-page loading spinner on every visit.
let profileCache = null

export default function Profile() {
  const navigate = useNavigate()
  const { accent, setAccent, presets } = useAccentColor()

  const [loading, setLoading] = useState(!profileCache)
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)

  const [name, setName] = useState(profileCache?.name ?? 'Player')
  const [tagline, setTagline] = useState(profileCache?.tagline ?? '')
  const [title, setTitle] = useState(profileCache?.title ?? '')
  const [avatar, setAvatar] = useState(profileCache?.avatar ?? '')
  const [banner, setBanner] = useState(profileCache?.banner ?? '')
  const [bannerStyle, setBannerStyle] = useState(profileCache?.bannerStyle ?? 'accent')
  const [showcase, setShowcase] = useState(profileCache?.showcase ?? [])     // array of game-id strings
  const [createdAt, setCreatedAt] = useState(profileCache?.createdAt ?? '')
  const [draft, setDraft] = useState(null)

  const [stats, setStats] = useState(profileCache?.stats ?? null)
  const [games, setGames] = useState(profileCache?.games ?? [])
  const [imgBust, setImgBust] = useState(0)
  const [crop, setCrop] = useState(null)   // { src, kind, setter }
  const [xp, setXp] = useState(profileCache?.xp ?? null)
  const [xpHistory, setXpHistory] = useState(profileCache?.xpHistory ?? [])
  const [xpModalOpen, setXpModalOpen] = useState(false)
  const [xpHowOpen, setXpHowOpen] = useState(false)
  const [dayOpen, setDayOpen] = useState(null)   // Date of the heatmap day being shown

  const load = useCallback(async () => {
    if (!window.kozo?.api) return
    const [allRes, statsRes, gamesRes, xpRes, xpHistRes] = await Promise.all([
      window.kozo.api.settings.getAll(),
      window.kozo.api.stats.get('all'),
      window.kozo.api.games.list(),
      window.kozo.api.stats.xp(),
      window.kozo.api.stats.xpHistory?.(30),
    ])
    const d = allRes?.ok ? allRes.data : {}
    setName(d.profile_name || 'Player')
    setTagline(d.profile_tagline || '')
    setTitle(d.profile_title || '')
    setAvatar(d.profile_avatar_path || '')
    setBanner(d.profile_banner_path || '')
    setBannerStyle(d.profile_banner_style || 'accent')
    // Migrate the old single-favorite key into the showcase list.
    let ids = parseIds(d.profile_showcase_ids)
    if (!ids.length && d.profile_favorite_game_id) ids = [String(d.profile_favorite_game_id)]
    let created = d.profile_created_at
    if (!created) { created = new Date().toISOString(); await window.kozo.api.settings.set('profile_created_at', created) }
    setCreatedAt(created)
    const st = statsRes?.ok ? statsRes.data : (profileCache?.stats ?? null)
    const gm = gamesRes?.ok ? (gamesRes.data || []) : (profileCache?.games ?? [])
    // Drop stale ids of deleted games — ghosts silently ate showcase slots
    // (the cap counted them, so a visible 3/4 refused a fourth pick).
    ids = ids.filter(sid => gm.some(g => String(g.id) === sid))
    setShowcase(ids)
    const xpv = xpRes?.ok ? xpRes.data : (profileCache?.xp ?? null)
    const xph = xpHistRes?.ok ? (xpHistRes.data || []) : (profileCache?.xpHistory ?? [])
    setStats(st); setGames(gm); setXp(xpv); setXpHistory(xph)
    profileCache = {
      name: d.profile_name || 'Player', tagline: d.profile_tagline || '', title: d.profile_title || '',
      avatar: d.profile_avatar_path || '', banner: d.profile_banner_path || '',
      bannerStyle: d.profile_banner_style || 'accent', showcase: ids, createdAt: created,
      stats: st, games: gm, xp: xpv, xpHistory: xph,
    }
    setLoading(false)
  }, [])

  useEffect(() => { load() }, [load])

  // Live-refresh the XP/stats portions when gameplay data changes (an achievement
  // unlocks, a session ends, a game is marked finished) so the level ring, streak
  // and pillar XP stay real-time instead of only updating on a page revisit. Only
  // the stats are re-pulled (not the editable profile fields), and never mid-edit.
  const refreshStats = useCallback(async () => {
    if (!window.kozo?.api || editing) return
    const [statsRes, gamesRes, xpRes, xpHistRes] = await Promise.all([
      window.kozo.api.stats.get('all'),
      window.kozo.api.games.list(),
      window.kozo.api.stats.xp(),
      window.kozo.api.stats.xpHistory?.(30),
    ])
    if (statsRes?.ok) { setStats(statsRes.data); if (profileCache) profileCache.stats = statsRes.data }
    if (gamesRes?.ok) { setGames(gamesRes.data || []); if (profileCache) profileCache.games = gamesRes.data || [] }
    if (xpRes?.ok) { setXp(xpRes.data); if (profileCache) profileCache.xp = xpRes.data }
    if (xpHistRes?.ok) { setXpHistory(xpHistRes.data || []); if (profileCache) profileCache.xpHistory = xpHistRes.data || [] }
  }, [editing])

  useEffect(() => {
    if (!window.kozo?.events) return
    // Unsubscribe THIS page's own listeners only — removeAll() is window-wide
    // and would tear down the always-mounted Sidebar's listeners too.
    const offs = [
      window.kozo.events.onGameUpdated(refreshStats),
      window.kozo.events.onAchievementUnlocked?.(refreshStats),
      window.kozo.events.onSessionEnded(refreshStats),
    ]
    return () => { for (const off of offs) off?.() }
  }, [refreshStats])

  function startEdit() {
    setDraft({ name, tagline, title, avatar, banner, bannerStyle, showcase: [...showcase] })
    setEditing(true)
  }
  function cancelEdit() {
    if (draft) {
      setName(draft.name); setTagline(draft.tagline); setTitle(draft.title)
      setAvatar(draft.avatar); setBanner(draft.banner); setBannerStyle(draft.bannerStyle)
      setShowcase(draft.showcase)
    }
    setDraft(null); setEditing(false)
  }
  async function saveEdit() {
    if (saving) return
    setSaving(true)
    const api = window.kozo.api.settings
    await Promise.all([
      api.set('profile_name', name.trim() || 'Player'),
      api.set('profile_tagline', tagline.trim()),
      api.set('profile_title', title),
      api.set('profile_avatar_path', avatar || ''),
      api.set('profile_banner_path', banner || ''),
      api.set('profile_banner_style', bannerStyle || 'accent'),
      api.set('profile_showcase_ids', JSON.stringify(showcase)),
    ])
    setSaving(false); setEditing(false); setDraft(null); setImgBust(Date.now())
    // The Sidebar profile chip listens for this — never drop it.
    window.dispatchEvent(new Event('kozo:profile-updated'))
  }

  // Pick → crop → save. Opens the native file dialog (returns raw bytes as a
  // data: URL so the crop canvas isn't tainted), then shows the crop modal.
  async function chooseImage(kind, setter) {
    const res = await window.kozo?.api?.dialog?.pickImageData?.()
    if (res?.ok && res.data?.dataUrl) setCrop({ src: res.data.dataUrl, kind, setter })
  }

  function toggleShowcase(id) {
    const sid = String(id)
    setShowcase(prev => {
      if (prev.includes(sid)) return prev.filter(x => x !== sid)
      if (prev.length >= MAX_SHOWCASE) return prev   // cap reached
      return [...prev, sid]
    })
  }

  // The banner with no picture of your own: the first pinned game's art, else the most played
  // game's (the maker's review: a big dark box with nothing in it). The art carries the page.
  const heroGame = showcase.map(id => games.find(g => String(g.id) === id)).find(Boolean)
    || (stats?.topGames?.[0] ? games.find(g => g.id === stats.topGames[0].id) : null)
    || null
  const heroArt = useHeroArt(heroGame)

  // First load: the real skeleton, toolbar included, laid out like the page.
  if (loading) {
    return (
      <div className={s.page}>
        <div className={s.toolbar}>
          <div className={s.toolbarIdentity}>
            {avatar
              ? <img className={s.toolbarAvatar} src={fileUrl(avatar)} alt="" />
              : <span className={`${s.toolbarAvatar} ${s.toolbarAvatarEmpty}`}><IconUser size={12} stroke={1.8} /></span>}
            <span className={s.toolbarName}>{name}</span>
          </div>
        </div>
        <div className={s.scroll}>
          <div className={s.body}>
            <div className={s.hero}>
              <div className={s.heroGradient} style={{ background: BANNER_STYLES.accent }} />
              <div className={s.heroShade} />
            </div>
            <div className={s.statGrid}>
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className={s.statCard}>
                  <Skeleton w={90} h={11} />
                  <Skeleton w={70} h={20} style={{ marginTop: 6 }} />
                </div>
              ))}
            </div>
            <div className={s.columns}>
              <div className={s.colMain}><XpCardGhost /></div>
              <div className={s.colSide}><Skeleton h={220} r="var(--r-card)" /></div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  const playSec = stats?.playtime?.seconds ?? 0
  const sessions = stats?.sessionCount?.count ?? 0
  const unlocked = stats?.achievementCounts?.unlocked ?? 0
  const longest = stats?.longestSessions?.[0]?.duration_seconds ?? 0
  const finishedCount = xp?.finishedCount ?? 0

  const avatarSrc = avatar ? fileUrl(avatar, imgBust || undefined) : null
  const showcaseGames = showcase.map(id => games.find(g => String(g.id) === id)).filter(Boolean)
  const gameById = new Map(games.map(g => [g.id, g]))
  const coverOf = (g) => (g?.banner_local_path ? fileUrl(g.banner_local_path, imgBust || undefined) : g?.banner_url) || null

  const STAT_CARDS = [
    { Icon: IconClock, label: 'Played', value: formatPlaytime(playSec), color: TINT_PLAY },
    { Icon: IconDeviceGamepad2, label: 'Games', value: games.length, color: TINT_GAMES },
    { Icon: IconFlag, label: 'Finished', value: finishedCount, color: TINT_GAMES },
    { Icon: IconTrophy, label: 'Achievements', value: unlocked, color: TINT_ACH },
    { Icon: IconHistory, label: 'Sessions', value: sessions, color: TINT_SESS },
    { Icon: IconFlame, label: 'Longest session', value: longest ? formatPlaytime(longest) : 'None yet', color: TINT_FIRE },
  ]

  const heroBg = banner ? undefined : (BANNER_STYLES[bannerStyle] || BANNER_STYLES.accent)
  const bannerSrc = banner ? fileUrl(banner, imgBust || undefined) : null
  // No uploaded banner: the game art above (wide art sharp, a cover blurred behind the gradient).
  const showcaseArt = !banner ? heroArt.src : null
  // Nothing pinned yet: the showcase shows your most played games instead of an empty box.
  const autoShowcase = showcaseGames.length ? [] : (stats?.topGames || []).slice(0, MAX_SHOWCASE).map(t => gameById.get(t.id)).filter(Boolean)
  const shelfGames = showcaseGames.length ? showcaseGames : autoShowcase

  // Top genres: library genres weighted by playtime, drawn as bars.
  const genreSeconds = {}
  for (const g of games) {
    let gs = []
    try { gs = JSON.parse(g.genres || '[]') } catch { }
    for (const name of gs) {
      genreSeconds[name] = (genreSeconds[name] || 0) + (g.total_playtime_seconds || 0) + 1
    }
  }
  const topGenres = Object.entries(genreSeconds).sort((a, b) => b[1] - a[1]).slice(0, 6)
  const genreMax = topGenres[0]?.[1] || 1

  const topGames = (stats?.topGames || []).slice(0, 5)
  const topMax = topGames[0]?.seconds || 1
  const heat = heatmapFor(stats?.dailyActivity)
  const entries = mergeXpHistory(xpHistory)

  return (
    <div className={s.page}>
      <div className={s.toolbar}>
        {/* Identity cluster instead of a bare "Profile" label (user request):
            avatar, name, level — the toolbar mirrors who the page is about. */}
        <div className={s.toolbarIdentity}>
          {avatarSrc
            ? <img className={s.toolbarAvatar} src={avatarSrc} alt="" />
            : <span className={`${s.toolbarAvatar} ${s.toolbarAvatarEmpty}`}><IconUser size={12} stroke={1.8} /></span>}
          <span className={s.toolbarName}>{name}</span>
          {xp && <span className={s.toolbarLvl}>LVL {xp.level}</span>}
        </div>
        <div className={s.toolbarSpacer} />
        {!editing
          ? <button className={s.editBtn} onClick={startEdit}>
            <IconEdit size={14} stroke={1.8} /> Edit profile
          </button>
          : <>
            <button className={s.cancelBtn} onClick={cancelEdit}>
              <IconX size={14} stroke={2} /> Cancel
            </button>
            <button
              className={`${s.saveBtn} ${saving ? s.saveBtnBusy : ''}`}
              onClick={saveEdit}
              aria-busy={saving || undefined}
            >
              {saving
                ? <IconLoader2 size={14} stroke={1.8} className="spin" />
                : <IconCheck size={14} stroke={2.2} />} Save
            </button>
          </>}
      </div>

      <div className={s.scroll}>
        <div className={s.body}>
          {/* Hero card: banner art, avatar and who you are */}
          <div className={s.hero}>
            {bannerSrc
              ? <>
                <img src={bannerSrc} className={s.heroBlur} alt="" aria-hidden="true" decoding="async" onError={e => { e.target.style.display = 'none' }} />
                <img src={bannerSrc} className={s.heroImg} alt="" decoding="async" onError={e => { e.target.style.display = 'none' }} />
              </>
              : showcaseArt && heroArt.wide
                ? <img src={showcaseArt} className={s.heroImg} alt="" aria-hidden="true" decoding="async" data-profile-hero-art=""
                  onError={e => coverError(e, heroGame?.banner_url)} />
                : <>
                  {showcaseArt && (
                    <img src={showcaseArt} className={s.heroBlur} alt="" aria-hidden="true" decoding="async"
                      onError={e => coverError(e, heroGame?.banner_url)} />
                  )}
                  <div className={`${s.heroGradient} ${showcaseArt ? s.heroGradientOverArt : ''}`} style={{ background: heroBg }} />
                </>}
            <div className={s.heroShade} />

            {/* Banner art controls stay on the hero: they only exist in edit
                mode and they act on the artwork directly underneath them. */}
            {editing && (
              <div className={s.bannerControls}>
                <button className={s.bannerBtn} onClick={() => chooseImage('banner', setBanner)}>
                  <IconPhoto size={13} stroke={1.8} /> Upload image
                </button>
                {banner && (
                  <button className={s.bannerBtn} onClick={() => setBanner('')}>
                    <IconTrash size={13} stroke={1.8} /> Remove
                  </button>
                )}
                {!banner && (
                  <div className={s.bannerStyles}>
                    {BANNER_ORDER.map(k => (
                      <button key={k} type="button" title={k}
                        aria-label={`${k} banner style`}
                        aria-pressed={bannerStyle === k}
                        className={`${s.bannerSwatch} ${bannerStyle === k ? s.bannerSwatchOn : ''}`}
                        style={{ background: BANNER_STYLES[k] }}
                        onClick={() => setBannerStyle(k)} />
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className={s.heroBottom}>
              <div className={s.avatarWrap}>
                <div className={s.avatar} style={{ background: avatarSrc ? 'transparent' : 'linear-gradient(135deg, var(--a), var(--ab))' }}>
                  {avatarSrc
                    ? <img src={avatarSrc} alt="" decoding="async" onError={e => { e.target.style.display = 'none' }} />
                    : <span className={s.avatarInitials}>{initials(name)}</span>}
                </div>
                {xp && !editing && <span className={s.avatarLvl} title={`Level ${xp.level}`}>{xp.level}</span>}
                {editing && (
                  <button className={s.avatarPick} title="Change avatar" aria-label="Change avatar" onClick={() => chooseImage('avatar', setAvatar)}>
                    <IconPhoto size={13} stroke={1.9} />
                  </button>
                )}
                {editing && avatar && (
                  <button className={s.avatarClear} title="Remove avatar" aria-label="Remove avatar" onClick={() => setAvatar('')}>
                    <IconX size={11} stroke={2.4} />
                  </button>
                )}
              </div>

              <div className={s.identity}>
                <div className={s.nameRow}>
                  {editing
                    ? <input className={s.nameInput} value={name} maxLength={32} onChange={e => setName(e.target.value)} placeholder="Your name" aria-label="Profile name" />
                    : <div className={s.name} title={name}>{name}</div>}
                  {!editing && title && <span className={s.titlePill}>{title}</span>}
                </div>
                {editing
                  ? <input className={s.taglineInput} value={tagline} maxLength={80} onChange={e => setTagline(e.target.value)} placeholder="Add a tagline…" aria-label="Profile tagline" />
                  : (tagline ? <div className={s.tagline}>{tagline}</div> : null)}
                {!editing && (
                  <div className={s.heroMeta}>
                    {xp && <span className={s.heroTier}>{xp.tier}</span>}
                    <span><IconCalendar size={12} stroke={1.8} /> Since {memberSince(createdAt)}</span>
                    {xp?.currentStreak > 0 && <span><IconFlame size={12} stroke={1.8} style={{ color: TINT_FIRE }} /> {xp.currentStreak} day streak</span>}
                    {xp?.streakFreezes > 0 && <span title="Streak freezes: a missed day uses one and the streak goes on"><IconSnowflake size={12} stroke={1.8} style={{ color: 'var(--info)' }} /> {xp.streakFreezes} freeze{xp.streakFreezes === 1 ? '' : 's'}</span>}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Everything you can change, together, while editing */}
          {editing && (
            <div className={s.editPanel}>
              <div className={s.editRow}>
                <span className={s.editLabel}>Title</span>
                <div className={s.titleOptions}>
                  {TITLES.map(t => (
                    <button key={t || 'none'} type="button"
                      aria-pressed={title === t}
                      className={`${s.titleOpt} ${title === t ? s.titleOptOn : ''}`}
                      onClick={() => setTitle(t)}>
                      {t || 'None'}
                    </button>
                  ))}
                </div>
              </div>
              <div className={s.editRow}>
                <span className={s.editLabel}>Accent</span>
                <div className={s.accentRow}>
                  {presets.map(p => (
                    <button key={p.value}
                      className={`${s.accentDot} ${accent === p.value ? s.accentDotActive : ''}`}
                      style={{ '--dot': p.value }} onClick={() => setAccent(p.value)}
                      title={p.label} aria-label={p.label} aria-pressed={accent === p.value}>
                      {accent === p.value && <IconCheck size={11} stroke={3} />}
                    </button>
                  ))}
                </div>
              </div>
              <div className={s.editRowTop}>
                <span className={s.editLabel}>Showcase <span className={s.editHint}>{showcase.length} of {MAX_SHOWCASE}</span></span>
                {games.length
                  ? <div className={s.picker}>
                    {games.map(g => {
                      const sid = String(g.id)
                      const idx = showcase.indexOf(sid)
                      const on = idx !== -1
                      const src = coverOf(g)
                      return (
                        <button type="button" key={g.id}
                          aria-pressed={on}
                          className={`${s.pickCard} ${on ? s.pickCardOn : ''}`}
                          onClick={() => toggleShowcase(g.id)} title={g.name}>
                          <div className={s.pickBanner} style={{ background: getBannerBg(g.id) }}>
                            {src
                              ? <img src={src} className={s.pickImg} alt="" loading="lazy" decoding="async" onError={e => coverError(e, g.banner_url)} />
                              : <IconDeviceGamepad2 size={20} stroke={1.1} style={{ color: 'var(--on-art-muted)' }} />}
                            {on && <span className={s.pickOrder}>{idx + 1}</span>}
                          </div>
                          <div className={s.pickName} title={g.name}>{g.name}</div>
                        </button>
                      )
                    })}
                  </div>
                  : <div className={s.editHint}>Add games to your Library first.</div>}
              </div>
            </div>
          )}

          {/* Stat strip: one even row */}
          <div className={s.statGrid}>
            {STAT_CARDS.map(({ Icon, label, value }, i) => (
              <div key={label} className={s.statCard} data-rise="" style={{ '--i': i }}>
                <div className={s.statLabel}><Icon size={14} stroke={1.8} /> {label}</div>
                <div className={s.statValue} title={String(value)}>{value}</div>
              </div>
            ))}
          </div>

          <div className={s.columns}>
            <div className={s.colMain}>
              {/* XP / Level: the single progression system */}
              {!xp ? <XpCardGhost /> : (() => {
                const R = 52, C = 2 * Math.PI * R
                const dash = C * Math.min(1, (xp.progress || 0) / 100)
                return (
                  <div className={s.xpCard} data-fade="">
                    <div className={s.xpHero}>
                      <div className={s.xpRing}>
                        <svg width="120" height="120" viewBox="0 0 120 120">
                          {/* stop-color lives in the CSS module so both stops
                              re-derive from var(--a) when the accent changes. */}
                          <defs>
                            <linearGradient id="xpRingGrad" x1="0" y1="0" x2="1" y2="1">
                              <stop offset="0%" className={s.xpGradStart} />
                              <stop offset="100%" className={s.xpGradEnd} />
                            </linearGradient>
                          </defs>
                          <circle cx="60" cy="60" r={R} className={s.xpRingTrack} />
                          <circle cx="60" cy="60" r={R} className={s.xpRingFill}
                            strokeDasharray={`${dash} ${C}`} strokeLinecap="round"
                            transform="rotate(-90 60 60)" />
                        </svg>
                        <div className={s.xpRingInner}>
                          <span className={s.xpRingLvl}>{xp.level}</span>
                          <span className={s.xpRingWord}>LEVEL</span>
                        </div>
                      </div>

                      <div className={s.xpHeroInfo}>
                        <div className={s.xpTier}>{xp.tier}</div>
                        <div className={s.xpTotal}>
                          {xp.totalXp.toLocaleString()} XP earned
                          {xp.rules && (
                            <button type="button" className={s.xpHowBtn} onClick={() => setXpHowOpen(true)} data-xp-how="">
                              <IconInfoCircle size={13} stroke={1.8} /> How XP works
                            </button>
                          )}
                        </div>
                        <div className={s.xpHook}>
                          <strong>{(xp.toNextLevel ?? 0).toLocaleString()} XP</strong> to Level {xp.level + 1}
                          {/* Every level has its own name: the next one is what this level up brings. */}
                          {xp.nextTier && (
                            <span className={s.xpHookTier} data-xp-next-name="">
                              <IconChevronRight size={12} stroke={2} />
                              {xp.nextTier.name}
                            </span>
                          )}
                        </div>
                        <div className={s.xpBarTrack}><div className={s.xpBarFill} data-grow="x" style={{ width: `${xp.progress}%` }} /></div>
                      </div>

                      <div className={s.xpStreaks}>
                        <div className={s.xpStreak} title="Days played in a row right now">
                          <IconFlame size={16} stroke={1.8} style={{ color: xp.currentStreak > 0 ? TINT_FIRE : 'var(--text-muted)' }} />
                          <span><strong>{xp.currentStreak}</strong>d</span>
                        </div>
                        <div className={s.xpStreakSub}>streak</div>
                        <div className={s.xpStreakSub}>best {xp.longestStreak}d</div>
                        <div className={s.xpFreeze} data-streak-freezes
                          title={`Streak freezes held: a missed day uses one and the streak goes on. ${xp.freezeToNext ?? 7} more day${(xp.freezeToNext ?? 7) === 1 ? '' : 's'} in a row earn${(xp.freezeToNext ?? 7) === 1 ? 's' : ''} the next (you can hold 2).`}>
                          <IconSnowflake size={12} stroke={1.8} /> {xp.streakFreezes ?? 0}
                        </div>
                      </div>
                    </div>

                    {xp.streakRepair?.length > 0 && <StreakRepair days={xp.streakRepair} onDone={refreshStats} />}

                    {/* Five sources. The 100% bonus has no tile of its own (the maker: "remove this
                        one"); it is counted in Achievements so the tiles still add up to the total,
                        and How XP works explains it, like each rarity's XP. */}
                    <div className={s.xpBreakdown} data-xp-sources="">
                      {[
                        { Icon: IconClock, label: 'Playtime', value: xp.breakdown.playtime, color: TINT_PLAY, sub: `${xp.playDays} days played` },
                        { Icon: IconTrophy, label: 'Achievements', value: xp.breakdown.achievements + (xp.breakdown.perfect || 0), color: TINT_ACH, sub: `${xp.unlockCount} unlocked`,
                          tip: xp.breakdown.perfect ? `Includes +${xp.breakdown.perfect.toLocaleString()} for ${xp.perfectCount} game${xp.perfectCount === 1 ? '' : 's'} at 100%` : undefined },
                        { Icon: IconCircleCheckFilled, label: 'Finished', value: xp.breakdown.finished, color: TINT_GAMES, sub: `${xp.finishedCount} game${xp.finishedCount === 1 ? '' : 's'}${xp.replayCount ? `, ${xp.replayCount} again` : ''}` },
                        { Icon: IconTargetArrow, label: 'Milestones', value: xp.breakdown.milestones || 0, color: TINT_SESS, sub: milestoneSub(xp.milestones) },
                        { Icon: IconFlame, label: 'Streaks', value: xp.breakdown.streak, color: TINT_FIRE, sub: `best ${xp.longestStreak}d` },
                      ].map((b, i) => (
                        <div key={b.label} className={s.xpSource} data-rise="" style={{ '--i': i + 1 }} title={b.tip}>
                          <span className={s.xpSourceVal}>+{b.value.toLocaleString()}</span>
                          <span className={s.xpSourceLabel} title={b.label}>{b.label}</span>
                          <span className={s.xpSourceSub} title={b.sub}>{b.sub}</span>
                        </div>
                      ))}
                    </div>

                  </div>
                )
              })()}

              {/* Play heatmap: the last 52 weeks, one square per day */}
              <div className={s.card} data-rise="panel" style={{ '--i': 3 }}>
                <div className={s.cardHead}>
                  <span className={s.cardTitle}><IconChartBar size={14} stroke={1.8} /> Last 12 months</span>
                  <span className={s.cardNote}>{heat.daysPlayed} {heat.daysPlayed === 1 ? 'day' : 'days'} played · {formatPlaytime(heat.total)}</span>
                </div>
                <div className={s.heatMonths} style={{ '--weeks': heat.weeks.length }}>
                  {heat.weeks.map((w, i) => <span key={i}>{w.month || ''}</span>)}
                </div>
                {/* data-still: the days are controller targets, but only the card comes in (364 squares each
                    played the card entrance). */}
                <div className={s.heat} style={{ '--weeks': heat.weeks.length }} data-still="">
                  {heat.weeks.flatMap((w, wi) => w.days.map((d, di) => (d.seconds ? (
                    <button key={`${wi}-${di}`} type="button"
                      className={`${s.heatCell} ${s.heatBtn}`}
                      data-l={d.level} data-gpnav=""
                      onClick={() => setDayOpen(d.date)}
                      title={`${d.label}: ${formatPlaytime(d.seconds)}. Click for details`}
                      aria-label={`${d.label}: ${formatPlaytime(d.seconds)}`} />
                  ) : (
                    <span key={`${wi}-${di}`}
                      className={`${s.heatCell} ${d.future ? s.heatFuture : ''}`}
                      data-l={d.level}
                      title={d.future ? undefined : `${d.label}: no play`} />
                  ))))}
                </div>
                <div className={s.heatLegend}>
                  Less
                  {[0, 1, 2, 3, 4].map(l => <span key={l} className={s.heatCell} data-l={l} />)}
                  More
                </div>
              </div>

            </div>

            <div className={s.colSide}>
              {/* Showcase: four slots, the first is the favorite */}
              <div className={s.card} data-fade="">
                <div className={s.cardHead}>
                  <span className={s.cardTitle}><IconStar size={14} stroke={1.8} /> {showcaseGames.length ? 'Showcase' : 'Most played'}</span>
                  {!showcaseGames.length && shelfGames.length > 0 && (
                    <button type="button" className={s.cardLink} onClick={startEdit} data-showcase-pick="">Pin your own</button>
                  )}
                </div>
                {shelfGames.length
                  ? <div className={s.shelf} data-showcase={showcaseGames.length ? 'pinned' : 'auto'}>
                    {Array.from({ length: showcaseGames.length ? MAX_SHOWCASE : shelfGames.length }, (_, i) => {
                      const g = shelfGames[i]
                      if (!g) return <button key={`empty-${i}`} type="button" className={s.shelfEmpty} onClick={startEdit} aria-label="Pin a game"><IconPlus size={16} stroke={1.8} /></button>
                      const src = coverOf(g)
                      return (
                        <div key={g.id} className={s.shelfCard} onClick={() => navigate(`/game/${g.id}`)} title={g.name} data-gpnav="">
                          <div className={s.shelfBanner} style={{ background: getBannerBg(g.id) }}>
                            {src
                              ? <img src={src} className={s.shelfImg} alt="" loading="lazy" decoding="async" onError={e => coverError(e, g.banner_url)} />
                              : <IconDeviceGamepad2 size={22} stroke={1.1} style={{ color: 'var(--on-art-muted)' }} />}
                            {i === 0 && showcaseGames.length > 0 && <div className={s.favTag} title="Favorite"><IconStar size={10} stroke={2} /></div>}
                            <div className={s.shelfInfo}>
                              <div className={s.shelfName}>{g.name}</div>
                              <div className={s.shelfMeta}>{formatPlaytime(g.total_playtime_seconds)}</div>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                  : <EmptyState
                    size="sm"
                    Icon={IconStar}
                    title="No games pinned yet"
                    desc={`Pin up to ${MAX_SHOWCASE} favorites and they'll headline your profile.`}
                    action={{ label: 'Edit profile', onClick: startEdit, Icon: IconEdit }}
                  />}
              </div>

              {/* Most played: top 5 by time, with a bar each. Not twice: with nothing pinned, the
                  showcase above already is your most played. */}
              {topGames.length > 0 && showcaseGames.length > 0 && (
                <div className={s.card} data-fade="">
                  <div className={s.cardHead}>
                    <span className={s.cardTitle}><IconDeviceGamepad2 size={14} stroke={1.8} /> Most played</span>
                  </div>
                  <div className={s.topList}>
                    {topGames.map((t, i) => {
                      const g = gameById.get(t.id)
                      const src = t.banner_local_path ? fileUrl(t.banner_local_path, imgBust || undefined) : g?.banner_url
                      return (
                        <div key={t.id} className={s.topRow} onClick={() => navigate(`/game/${t.id}`)} data-gpnav="">
                          <span className={s.topRank}>{i + 1}</span>
                          <div className={s.topCover} style={{ background: getBannerBg(t.id) }}>
                            {src && <img src={src} alt="" loading="lazy" decoding="async" onError={e => coverError(e, g?.banner_url)} />}
                          </div>
                          <div className={s.topInfo}>
                            <div className={s.topLine}>
                              <span className={s.topName} title={t.name}>{t.name}</span>
                              <span className={s.topTime}>{formatPlaytime(t.seconds)}</span>
                            </div>
                            <div className={s.bar}><div className={s.barFill} data-grow="x" style={{ width: `${Math.max(4, (t.seconds / topMax) * 100)}%`, '--i': i }} /></div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {/* Top genres: what you actually play, weighted by playtime */}
              {topGenres.length > 0 && (
                <div className={s.card} data-rise="panel" style={{ '--i': 5 }}>
                  <div className={s.cardHead}>
                    <span className={s.cardTitle}><IconCategory size={14} stroke={1.8} /> Top genres</span>
                  </div>
                  <div className={s.genreList}>
                    {topGenres.map(([gName, sec], i) => (
                      <div key={gName} className={s.genreRow}>
                        <span className={s.genreName}>{gName}</span>
                        <div className={s.bar}><div className={s.barFill} data-grow="x" style={{ width: `${Math.max(4, (sec / genreMax) * 100)}%`, '--i': i }} /></div>
                        <span className={s.genreTime}>{formatPlaytime(sec)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Recent XP: same-day sessions merged per game. In the right column, which stood
                  empty beside the heatmap and this list (the maker's screenshot). */}
              {entries.length > 0 && (
                <div className={s.card} data-rise="panel" style={{ '--i': 4 }}>
                  <div className={s.cardHead}>
                    <span className={s.cardTitle}><IconHistory size={14} stroke={1.8} /> Recent XP</span>
                    {entries.length > 6 && (
                      <button className={s.cardLink} onClick={() => setXpModalOpen(true)}>Show all ({entries.length})</button>
                    )}
                  </div>
                  <div className={s.xpHistoryGrid}>
                    {entries.slice(0, 6).map((e, i) => (
                      <XpEntryCard key={`${e.type}-${e.ts}-${i}`} entry={e} />
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          <BadgesCard />
        </div>
      </div>

      {dayOpen && <DayModal date={dayOpen} onClose={() => setDayOpen(null)} />}
      {crop && (
        <ImageCropModal
          src={crop.src}
          kind={crop.kind}
          title={crop.kind === 'banner' ? 'Adjust banner' : 'Adjust avatar'}
          onCancel={() => setCrop(null)}
          onDone={(path) => { crop.setter(path); setImgBust(Date.now()); setCrop(null) }}
        />
      )}

      {xpHowOpen && xp?.rules && <XpGuide rules={xp.rules} onClose={() => setXpHowOpen(false)} />}

      {xpModalOpen && (
        <Modal title="Recent XP" icon={<IconHistory size={17} stroke={1.6} />} width={640} onClose={() => setXpModalOpen(false)}>
          <div className={s.modalScroll}>
            <div className={s.xpHistoryGrid}>
              {entries.map((e, i) => (
                <XpEntryCard key={`${e.type}-${e.ts}-${i}`} entry={e} />
              ))}
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
