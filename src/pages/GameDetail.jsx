import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import {
  IconChevronLeft, IconTrophy, IconLock, IconCheck, IconHistory, IconNews,
  IconDotsVertical, IconArchive, IconArrowBackUp, IconRefresh, IconEdit, IconPlayerPlayFilled,
  IconStethoscope, IconFolderOpen, IconDeviceFloppy, IconDownload,
  IconCircleCheck, IconCircleOff, IconEye, IconEyeOff, IconChevronDown,
  IconAlertTriangle, IconDeviceGamepad2,
  IconLayoutDashboard, IconSparkles, IconLayoutSidebarRight, IconMovie, IconTarget, IconChartBar,
  IconInfoCircle, IconBrandSteam, IconClock, IconRepeat, IconTrash, IconPencil, IconBook, IconBrandYoutube, IconBrandGoogle,
  IconUsers, IconLoader2,
} from '@tabler/icons-react'
import { exeLooksLikeTool, getBannerBg, getBannerIcon, formatPlaytime, formatDate, formatDateTime, fileUrl, isSteamTracked, launcherLabel, localDayKey, rarityColor, timeAgo } from '../lib/utils'
import { STATUS_META } from '../components/game/GameCard'
import AchievementModal from '../components/modals/AchievementModal'
import ContextMenu from '../components/ui/ContextMenu'
import { guideLinks, openGuide } from '../lib/achGuides'
import SessionDetail from '../components/game/SessionDetail'
import { clockTime } from '../lib/sessionDetail'
import EditGameModal from '../components/modals/EditGameModal'
import SaveManagerModal from '../components/modals/SaveManagerModal'
import InfoModal, { PrivacyHelp } from '../components/ui/InfoModal'
import { steamCheckMessage } from '../lib/steamCheck'
import EmptyState from '../components/ui/EmptyState'
import { Skeleton, PanelSkeleton } from '../components/ui/Skeleton'
import GeneratedCover from '../components/ui/GeneratedCover'
import UndoBar from '../components/ui/UndoBar'
import SteamGameModal, { StoreSections } from '../components/game/SteamGameModal'
import AchImg from '../components/ui/AchImg'
import { GamesLikeGrid } from './GamesLike'
import GameNews, { NewsHeadlines } from '../components/game/GameNews'
import VersionCheck from '../components/game/VersionCheck'
import { useAppearance } from '../context/AppearanceContext'
import { useSteamArt } from '../lib/steamArt'
import s from './GameDetail.module.css'

const STEAM_PRIVACY_URL = 'https://steamcommunity.com/my/edit/settings'

// Played this long with no launcher and not one unlock from the emulator: the Achievements tab
// says the emulator may not save them, and offers to tick them by hand.
const EMU_SILENT_SEC = 20 * 60
const STEAM_HOURS_TIP = "Steam's own count for your account. It includes play from before KoZo and on other PCs, and isn't added to KoZo's hours."

// toggleManual doesn't return the new unlock row's id, and only its presence
// decides "unlocked" — the real id arrives with the reload its game:updated
// broadcast triggers. Mirrors the sentinel AchievementModal patches with.
const OPTIMISTIC_UNLOCK_ID = -1

// ── 30-day chart (Overview, Sessions) ──────────────────────────────────────
// Local day buckets: started_at is UTC, so a prefix match would credit
// late-night play to the previous day.
function buildDays(sessions, count = 30) {
  const byDay = new Map()
  for (const x of sessions) {
    const k = localDayKey(x.started_at)
    const day = byDay.get(k) || { seconds: 0, count: 0 }
    byDay.set(k, { seconds: day.seconds + (x.duration_seconds || 0), count: day.count + 1 })
  }
  const days = []
  const today = new Date()
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const key = localDayKey(d)
    const played = byDay.get(key)
    days.push({ key, seconds: played?.seconds || 0, count: played?.count || 0, isToday: i === 0, label: d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) })
  }
  return days
}

// One bar per day. Clicking a day shows its sessions in the list under the bars.
function MonthChart({ sessions, onOpenDay, pickedDay = null }) {
  const data = buildDays(sessions)
  const max = Math.max(...data.map(d => d.seconds), 1)
  return (
    <>
      <div className={`${s.monthChart} ${pickedDay ? s.monthChartPicked : ''}`}>
        {data.map(d => {
          const fill = <span className={s.monthFill} style={{ height: `${Math.max((d.seconds / max) * 100, d.seconds > 0 ? 6 : 3)}%` }} />
          if (d.seconds === 0) return <div key={d.key} className={`${s.monthBar} ${s.monthZero}`} title={`${d.label}: no play`}>{fill}</div>
          const text = `${d.label}: ${formatPlaytime(d.seconds)}, ${d.count} ${d.count === 1 ? 'session' : 'sessions'}`
          return (
            <button key={d.key} type="button" className={`${s.monthBar} ${d.isToday ? s.monthToday : ''} ${d.key === pickedDay ? s.monthPicked : ''}`} title={text} aria-label={text}
              aria-pressed={d.key === pickedDay} data-month-day={d.key} onClick={() => onOpenDay(d.key)}>
              {fill}
            </button>
          )
        })}
      </div>
      <div className={s.monthAxis}><span>{data[0].label}</span><span>Today</span></div>
    </>
  )
}

function isUnlocked(ach) {
  return ach?.unlock_id != null || ach?.unlocked_at != null
}

// ── Achievement card ───────────────────────────────────────────────────────
// One compact line per achievement. The description used to render on every
// tile, which turned a 50-achievement game into a wall of text — it now lives
// in the row's tooltip, where it is there when you want it and silent when you
// don't.
// `other` = unlocked on a shared Steam account by someone else ({ persona, unlockedAt }); with
// `onPick` the card is in "I did these too" mode: a click ticks it instead of opening it.
// How far along a counted achievement is ("Kill 50 enemies": 31 / 50), from Steam's own files.
// On a shared account the number is the account's, so it says whose.
function AchProgress({ p }) {
  const cur = Math.min(p.cur, p.max)
  return (
    <div className={s.achProg} data-ach-progress title={p.persona ? `On ${p.persona}: the account's count, which may include other people's play` : undefined}>
      <span className={s.achProgBar}><span style={{ width: `${Math.round((cur / p.max) * 100)}%` }} /></span>
      <span className={s.achProgNum}>{cur.toLocaleString()} / {p.max.toLocaleString()}</span>
    </div>
  )
}

function AchCard({ ach, onClick, onQuickToggle, onGuide, other, onPick, picked, progress }) {
  // unlock_id is the row's existence; unlocked_at can legitimately be NULL when
  // Steam reported no date (unlocktime 0). The unlocked_at half stays as a
  // safety net for any patch that forgets the id.
  const unlocked = isUnlocked(ach)
  const hint = ach.description || (unlocked ? '' : 'Hidden achievement')

  // Rarity tint for the unlocked icon's ring — same tier cuts as rarityLabel()
  // (lib/utils.js) and the modal's badge, on the fixed --rarity-* tokens that
  // never follow the accent. No global % → the CSS falls back to the accent
  // via var(--rar, var(--a)).
  const achRarity = rarityColor(ach.global_unlock_percent)

  if (onPick) {
    return (
      <div
        className={`${s.achCard} ${s.achCardLocked} ${picked ? s.achCardPicked : ''}`}
        onClick={() => onPick(ach)} role="checkbox" aria-checked={!!picked} data-gpnav data-claim-pick={ach.id}
      >
        <span className={`${s.achPick} ${picked ? s.achPickOn : ''}`}>{picked && <IconCheck size={13} stroke={3} />}</span>
        <div className={`${s.achIcon} ${s.achIconLocked}`}>
          <AchImg src={ach.icon_url} loading="lazy" decoding="async" fallback={<IconTrophy size={20} stroke={1.4} />} />
        </div>
        <div className={s.achBody}>
          <div className={s.achName}>{ach.display_name}</div>
          {hint && <div className={s.achDesc}>{hint}</div>}
        </div>
      </div>
    )
  }

  return (
    <div
      className={`${s.achCard} ${unlocked ? '' : s.achCardLocked}`}
      onClick={() => onClick(ach)}
    >
      <div
        className={`${s.achIcon} ${unlocked ? s.achIconUnlocked : s.achIconLocked}`}
        style={unlocked && achRarity ? { '--rar': achRarity } : undefined}
      >
        <AchImg src={ach.icon_url} loading="lazy" decoding="async" fallback={<IconTrophy size={20} stroke={1.4} />} />
      </div>

      <div className={s.achBody}>
        <div className={s.achName}>{ach.display_name}</div>
        {hint && <div className={s.achDesc}>{hint}</div>}
        {unlocked && (
          <div className={s.achDate}>
            {ach.unlocked_at ? formatDate(ach.unlocked_at) : 'No date'}
          </div>
        )}
        {!unlocked && progress && <AchProgress p={progress} />}
        {!unlocked && other && (
          <div className={s.achOther} title={`Unlocked on ${other.persona || 'the shared account'}${other.unlockedAt ? ` ${formatDate(other.unlockedAt)}` : ''}, not during your play`}>
            By someone else{other.unlockedAt ? `, ${formatDate(other.unlockedAt)}` : ''}
          </div>
        )}
      </div>

      {!unlocked && onGuide && (
        <button
          type="button"
          className={s.achGuide}
          title="How to unlock it: Steam guides, YouTube or the web"
          onClick={(e) => { e.stopPropagation(); onGuide(e, ach) }}
          data-ach-guide={ach.id}
        >
          <IconBook size={13} stroke={1.8} /> Guide
        </button>
      )}

      <button
        className={`${s.achStatus} ${unlocked ? s.achStatusOn : ''}`}
        title={unlocked ? 'Mark as locked' : 'Mark as unlocked (manual)'}
        onClick={(e) => { e.stopPropagation(); onQuickToggle?.(ach) }}
      >
        {unlocked
          ? <IconCheck size={14} stroke={2.5} />
          : <IconLock  size={13} stroke={1.6} />
        }
      </button>
    </div>
  )
}

// ── Session row ────────────────────────────────────────────────────────────
// Playthroughs (db/queries/playthroughs.js): a session belongs to the playthrough it started in.
function playthroughStats(list, sessions) {
  return list.map(p => {
    const mine = sessions.filter(x => x.started_at >= p.started_at && (!p.ended_at || x.started_at < p.ended_at))
    return { ...p, seconds: mine.reduce((n, x) => n + (x.duration_seconds || 0), 0), count: mine.length }
  })
}

// 1st, 2nd, 3rd, 4th ... 11th, 12th, 13th, 21st
function ordinal(n) {
  const t = n % 100
  if (t >= 11 && t <= 13) return `${n}th`
  return `${n}${['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`
}

// "Today" and "Yesterday" read as words inside a sentence.
const dayWord = (iso) => { const d = formatDate(iso); return /^(Today|Yesterday)$/.test(d) ? d.toLowerCase() : d }

// A note on a playthrough ("Shura ending"): click to write, Enter or leaving the box saves,
// Escape cancels.
function PlaythroughNote({ gameId, p, onSaved }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(p.note || '')
  useEffect(() => { if (!editing) setText(p.note || '') }, [p.note, editing])
  // Enter saves by itself: it used to only take the focus away and let the blur save, and a box
  // that never had the focus (the window wasn't in front) saved nothing. Once per edit.
  const saved = useRef(false)
  const edit = () => { saved.current = false; setEditing(true) }
  async function save() {
    if (saved.current) return
    saved.current = true
    setEditing(false)
    if ((text || '').trim() === (p.note || '')) return
    const r = await window.kozo?.api?.games?.playthroughNote?.(gameId, p.number, text)
    if (r?.ok) onSaved?.(p.number, r.data)
  }
  if (editing) {
    return (
      <input className={s.ptNoteInput} autoFocus maxLength={80} value={text} placeholder="Shura ending, no-hit run…" aria-label={`Note for playthrough ${p.number}`}
        data-pt-note-input={p.number}
        onChange={e => setText(e.target.value)}
        onBlur={save}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); save() }
          if (e.key === 'Escape') { e.stopPropagation(); saved.current = true; setText(p.note || ''); setEditing(false) }
        }} />
    )
  }
  return p.note
    ? <button type="button" className={s.ptNote} onClick={edit} title="Edit the note" data-pt-note={p.number}><IconPencil size={11} stroke={1.8} /> {p.note}</button>
    : <button type="button" className={s.ptNoteAdd} onClick={edit} data-pt-note-add={p.number}><IconPencil size={11} stroke={1.8} /> Add a note</button>
}

function PlaythroughsCard({ gameId, list, sessions, onNote }) {
  const rows = playthroughStats(list, sessions).reverse()
  return (
    <div className={s.card} data-playthroughs="">
      <div className={s.cardHead}><IconRepeat size={14} /> Playthroughs</div>
      <div className={s.ptList}>
        {rows.map(p => (
          <div key={p.number} className={s.ptRow}>
            <div className={s.ptMain}>
              <span className={s.ptName}>Playthrough {p.number}</span>
              {p.current && !p.finished_at && <span className={s.ptBadge}>Now</span>}
              {p.finished_at && <span className={`${s.ptBadge} ${s.ptDone}`}>Finished</span>}
            </div>
            <span className={s.ptTime}>{p.before_kozo ? '' : p.seconds ? formatPlaytime(p.seconds) : '0m'}</span>
            <span className={s.ptMeta}>
              {p.before_kozo ? 'Before KoZo' : <>
                {p.ended_at ? `${dayWord(p.started_at)} to ${dayWord(p.ended_at)}` : `Since ${dayWord(p.started_at)}`}
                {p.count ? `, ${p.count} session${p.count === 1 ? '' : 's'}` : ''}
                {p.finished_at ? `, finished ${dayWord(p.finished_at)}` : ''}
              </>}
            </span>
            <PlaythroughNote gameId={gameId} p={p} onSaved={onNote} />
          </div>
        ))}
      </div>
    </div>
  )
}

function SessionRow({ session, maxDuration, open = false, onOpen }) {
  const widthPct = maxDuration > 0
    ? Math.max((session.duration_seconds / maxDuration) * 100, 2)
    : 2

  return (
    <button type="button" className={`${s.sessionRow} ${open ? s.sessionRowOpen : ''}`} aria-expanded={open} data-session-row={session.id} onClick={() => onOpen(session)}>
      <span className={s.sessionDate} title={formatDateTime(session.started_at)}>
        {formatDate(session.started_at)}
      </span>
      <span className={s.sessionTime}>
        {clockTime(session.started_at)}
      </span>
      <span className={s.sessionDurBar} title={formatPlaytime(session.duration_seconds)}>
        <span className={s.sessionDurFill} style={{ width: `${widthPct}%` }} />
      </span>
      <span className={s.sessionDuration}>{formatPlaytime(session.duration_seconds)}</span>
      {session.achievements_unlocked > 0 ? (
        <span className={s.sessionAchs} title={`${session.achievements_unlocked} achievements unlocked this session`}>
          <IconTrophy size={11} stroke={1.5} />
          {session.achievements_unlocked}
        </span>
      ) : <span className={s.sessionAchs} aria-hidden="true" />}   {/* an empty one keeps the columns in line */}
    </button>
  )
}

// ── Main component ─────────────────────────────────────────────────────────
export default function GameDetail() {
  const { id }       = useParams()
  const navigate     = useNavigate()
  const [game, setGame]             = useState(null)
  const [achievements, setAch]      = useState([])
  const [sessions, setSessions]     = useState([])
  const [tab, setTab]               = useState('overview')
  const { prefs, setPrefs }         = useAppearance()
  const [coverFailed, setCoverFailed] = useState(false)
  const [showStore, setShowStore]   = useState(false)
  const [store, setStore]           = useState(undefined)   // undefined = loading, null = none
  const [reviews, setReviews]       = useState(null)
  const [isLive, setIsLive]         = useState(false)
  const [selectedAch, setSelectedAch] = useState(null)
  // Played on a shared (rented) Steam account: what someone else unlocked there first. Steam keeps
  // one unlock per account, so it never showed those to you (steamAccounts.othersOnAccount).
  const [others, setOthers]           = useState(() => new Map())   // achievement id -> { persona, unlockedAt }
  const [progress, setProgress]       = useState(() => new Map())   // achievement id -> { cur, max, persona }
  const [claimPick, setClaimPick]     = useState(null)              // null, or the Set ticked in "I did these too"
  const [pickScope, setPickScope]     = useState('others')          // which section is ticking: 'others' or 'locked'
  useEffect(() => { setClaimPick(null) }, [id])                     // another game's page: nothing ticked
  const [claimBusy, setClaimBusy]     = useState(false)
  const [guideMenu, setGuideMenu] = useState(null)   // { x, y, ach }: where to find how to unlock it
  const [pickedDay, setPickedDay]   = useState(null)   // the chart bar picked: the list under the bars shows that day
  const [openSessionId, setOpenSessionId] = useState(null)
  const [copyVersion, setCopyVersion] = useState(null)
  const [loading, setLoading]       = useState(true)
  const [menuOpen, setMenuOpen]     = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting]     = useState(false)
  const [showEdit, setShowEdit]     = useState(false)
  const [showSaveManager, setShowSaveManager] = useState(false)
  // Playing it again: the list, the "start one?" question, and its Undo.
  const [playthroughs, setPlaythroughs] = useState([])
  const [askReplay, setAskReplay] = useState(false)
  const [replayNumber, setReplayNumber] = useState(null)   // "which time is this", first start only
  const [replayUndo, setReplayUndo] = useState(null)
  const [importing, setImporting]       = useState(false)
  const [refreshing, setRefreshing]     = useState(false)
  const [crackScanning, setCrackScanning] = useState(false)
  const [imgBust, setImgBust]           = useState(0)
  const [info, setInfo]                 = useState(null)
  const [crackScanInfo, setCrackScanInfo] = useState(null)
  const menuRef                     = useRef(null)
  const [statusMenuOpen, setStatusMenuOpen] = useState(false)
  const statusMenuRef               = useRef(null)
  const [syncPrivacyError, setSyncPrivacyError] = useState(null)

  // Notes were removed from this page at the user's request. The
  // DB column and games:update path still accept `notes`, so nothing is lost
  // if the surface ever comes back.

  // Per-game reset. The route has no key, so /game/A → /game/B (the tray's
  // now-playing item does exactly that) reuses this instance with only `id`
  // changing — reset per-game state so game A never renders under game B's URL.
  // idRef is the CURRENT id readable from inside an async callback that was
  // started under the previous one, so a late resolve can bail instead of
  // writing the old game's data into the new game's page.
  const idRef = useRef(id)
  useEffect(() => {
    idRef.current = id
    setLoading(true)
    setPickedDay(null)
    setOpenSessionId(null)
  }, [id])

  // The version of this copy, and whether Steam has moved on (services/gameVersion.js).
  useEffect(() => {
    if (!game?.id) return
    let alive = true
    setCopyVersion(null)
    window.kozo?.api?.games?.version?.(game.id).then(res => { if (alive && res?.ok) setCopyVersion(res.data) })
    return () => { alive = false }
  }, [game?.id, game?.install_path, game?.exe_name, game?.steam_app_id])

  // Progress left in an old crack's save folder after an update (services/crackSaves.js).
  const [progressOffer, setProgressOffer] = useState(null)
  useEffect(() => {
    if (!game?.id || !(game?.is_cracked || game?.source === 'steam')) { setProgressOffer(null); return }
    let alive = true
    window.kozo?.api?.saves?.progressOffer?.(game.id).then(res => { if (alive) setProgressOffer(res?.ok ? res.data || null : null) })
    return () => { alive = false }
  }, [game?.id, game?.install_path, game?.exe_name, game?.launch_file, game?.is_cracked, game?.source])

  // Installed on Steam now (services/steamCopy.js): offer to make this the Steam copy.
  const [steamCopy, setSteamCopy] = useState(null)
  useEffect(() => {
    if (!game?.id || !game?.is_cracked || !game?.steam_app_id) { setSteamCopy(null); return }
    let alive = true
    window.kozo?.api?.games?.steamCopy?.(game.id).then(res => { if (alive) setSteamCopy(res?.ok ? res.data || null : null) })
    return () => { alive = false }
  }, [game?.id, game?.is_cracked, game?.steam_app_id, game?.install_path])

  // Automatic achievement sync — fires silently once per page visit so nobody
  // ever has to press a sync button. Live sessions are already covered by the
  // file watchers + periodic sync; this catches unlocks earned while KoZo was
  // closed or before the watchers attached.
  const autoSyncedRef = useRef(null)
  useEffect(() => {
    if (loading || !game?.id || autoSyncedRef.current === game.id) return
    const myId = game.id
    autoSyncedRef.current = myId
    ;(async () => {
      try {
        if (game.is_cracked) {
          const res = await window.kozo?.api?.crack?.scanGame?.(myId)
          // Report what the scan found. This used to live in a SECOND effect
          // that re-fetched the game and ran the very same scan 800ms later —
          // so opening any cracked game did the whole install-tree walk and
          // forced Steam schema fetch twice.
          if (res?.ok && (res.data?.added > 0 || res.data?.hits?.length > 0)) {
            if (Number(idRef.current) !== myId) return
            const sources = [...new Set((res.data.hits || []).map(h => h.source))]
            setCrackScanInfo({ added: res.data.added, sources })
          }
        } else if (game.steam_app_id) {
          await window.kozo?.api?.steam?.refresh?.(myId)
        }
        // Navigating A → B mid-await left this awaiting call holding game A's
        // `load`, which then wrote A's data over B's page.
        if (Number(idRef.current) !== myId) return
        load()   // reflect anything the sync found
      } catch { /* silent, manual sync in the menu surfaces errors */ }
    })()
  }, [loading, game?.id])

  // Hours Steam counted before KoZo, on an account the player said is theirs (steamAccounts.hoursFor).
  const [steamHours, setSteamHours] = useState(null)
  const loadSteamHours = useCallback(async () => {
    const r = await window.kozo?.api?.steam?.hoursFor?.(Number(id))
    return r?.ok ? r.data : null
  }, [id])
  useEffect(() => {
    let alive = true
    setSteamHours(null)
    if (game?.id === Number(id) && game.steam_app_id) loadSteamHours().then(h => { if (alive) setSteamHours(h) })
    return () => { alive = false }
  }, [loadSteamHours, id, game?.id, game?.steam_app_id, game?.total_playtime_seconds])
  async function answerSteamAccount(mine) {
    const a = window.kozo.api.steam
    await (mine ? a.useAccount(steamHours.steamId) : a.setAccountMode(steamHours.steamId, 'shared'))
    setSteamHours(await loadSteamHours())
  }

  const load = useCallback(async () => {
    if (!window.kozo?.api || !id) return
    const [gRes, aRes, sRes, activeRes, privRes, ptRes, othersRes, progRes] = await Promise.all([
      window.kozo.api.games.get(Number(id)),
      window.kozo.api.achievements.listForGame(Number(id)),
      window.kozo.api.sessions.getForGame(Number(id)),
      window.kozo.api.sessions.active(),
      window.kozo.api.steam?.lastSyncError?.(Number(id)),
      window.kozo.api.games.playthroughs?.(Number(id)),
      window.kozo.api.achievements.othersOnAccount?.(Number(id)),
      window.kozo.api.achievements.progress?.(Number(id)),
    ])
    setPlaythroughs(ptRes?.ok ? (ptRes.data || []) : [])
    setOthers(new Map((othersRes?.ok ? othersRes.data || [] : []).map(o => [o.achievementId, o])))
    setProgress(new Map((progRes?.ok ? progRes.data || [] : []).map(p => [p.achievementId, p])))
    if (gRes?.ok) setGame(gRes.data)
    if (aRes?.ok) setAch(aRes.data ?? [])
    if (sRes?.ok) setSessions(sRes.data ?? [])
    if (activeRes?.ok) {
      setIsLive((activeRes.data ?? []).some(s => s.gameId === Number(id)))
    }
    setSyncPrivacyError(privRes?.ok ? privRes.data : null)
    setLoading(false)
  }, [id])

  useEffect(() => {
    load()
    if (!window.kozo?.events) return
    // Unsubscribe THIS page's own listeners only — removeAll() is window-wide
    // and would tear down the always-mounted Sidebar's listeners too.
    const offs = [
      window.kozo.events.onSessionStarted(() => load()),
      window.kozo.events.onSessionEnded(()   => load()),
      window.kozo.events.onSessionDiscarded?.(() => load()),
      // Reload when an achievement syncs in (live, during a session) so the page
      // catches new unlocks without a manual refresh.
      window.kozo.events.onGameUpdated(() => load()),
      window.kozo.events.onAchievementUnlocked(() => load()),
    ]
    return () => { for (const off of offs) off?.() }
  }, [load])

  // (The crack auto-scan lives in the autoSync effect above — it used to be
  // duplicated here behind an 800ms timer, running the same install-tree walk
  // and forced Steam schema fetch a second time on every cracked game's page.)

  // Close the menu if user clicks outside
  useEffect(() => {
    function onClickOutside(e) {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false)
        setConfirmDelete(false)
      }
      if (statusMenuRef.current && !statusMenuRef.current.contains(e.target)) {
        setStatusMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', onClickOutside)
    return () => document.removeEventListener('mousedown', onClickOutside)
  }, [])

  // Hero art source ladder: cached local hero → Steam's CDN hero → the generated
  // placeholder icon. Held in state rather than by mutating the <img> element,
  // because the blurred-fill pair means TWO elements share one source.
  // banner_rev moves whenever a file at the same path is rewritten; without it the page keeps
  // showing the picture it already loaded.
  const bust = ((game?.banner_rev || 0) + imgBust) || undefined
  const heroCdnUrl = game?.steam_app_id
    ? `https://cdn.akamai.steamstatic.com/steam/apps/${game.steam_app_id}/library_hero.jpg`
    : null
  // Newer Steam titles keep their hero under a hashed path the classic CDN URL
  // misses — look the real one up (steam:appAssets) as the next rung.
  const [hashedHero, setHashedHero] = useState(null)
  const artAppId = game?.steam_app_id || game?.manual_appid || null
  // The developer's own news. Only asked for when a page opens (cached 3 hours).
  const [news, setNews] = useState(undefined)   // undefined = loading
  const [newsOpen, setNewsOpen] = useState(null)
  useEffect(() => {
    setNews(undefined)
    setNewsOpen(null)
    if (!artAppId) return
    let alive = true
    window.kozo?.api?.steam?.news?.(artAppId).then(res => { if (alive) setNews(res?.ok ? (res.data || []) : []) })
    return () => { alive = false }
  }, [artAppId])
  useEffect(() => {
    setHashedHero(null)
    if (!artAppId) return
    let alive = true
    window.kozo?.api?.steam?.appAssets?.([artAppId]).then(res => {
      if (alive && res?.ok) setHashedHero(res.data?.[artAppId]?.hero2x || res.data?.[artAppId]?.hero || null)
    })
    return () => { alive = false }
  }, [artAppId])
  const steamArt = useSteamArt(artAppId)
  useEffect(() => { setCoverFailed(false) }, [id, game?.banner_local_path, game?.banner_rev])
  // The Steam store facts for Overview's "About the game".
  useEffect(() => {
    setStore(artAppId ? undefined : null); setReviews(null)
    if (!artAppId) return
    let alive = true
    window.kozo?.api?.steam?.storeDetails?.(artAppId).then(res => { if (alive) setStore(res?.ok && res.data ? res.data : null) })
    window.kozo?.api?.steam?.reviews?.(artAppId).then(res => { if (alive && res?.ok) setReviews(res.data) })
    return () => { alive = false }
  }, [artAppId])

  const heroSources = !game ? [] : [
    game.hero_local_path ? fileUrl(game.hero_local_path, bust) : null,
    heroCdnUrl,
    hashedHero,
    game.hero_local_path ? null : fileUrl(game.banner_local_path, bust),
    game.banner_url || null,
  ].filter((u, i, all) => u && all.indexOf(u) === i)
  const heroKey = heroSources.join('|')
  const [heroStage, setHeroStage] = useState(0)
  useEffect(() => { setHeroStage(0) }, [heroKey])
  const heroUrl = heroSources[heroStage] || null
  // The blurred fill behind the hero only matters when the hero is narrow
  // portrait art standing in for a missing wide banner. A real hero fills the
  // area itself, so decoding and blurring a second 4K copy was wasted work.
  const heroIsFallback = !!heroUrl && !!game && (heroUrl === fileUrl(game.banner_local_path, bust) || heroUrl === game.banner_url)
  function handleHeroError() {
    setHeroStage(st => st + 1)
  }

  // Remove from the Library: keep the history (archive, restorable) or delete
  // the game with its playtime, sessions and achievements.
  async function handleDelete(withHistory = false) {
    if (!confirmDelete) { setConfirmDelete(true); return }
    setDeleting(true)
    if (withHistory) await window.kozo?.api?.games?.delete(Number(id))
    else await window.kozo?.api?.games?.archive([Number(id)])
    navigate('/')
  }

  async function handleRestore() {
    setMenuOpen(false)
    await window.kozo?.api?.games?.unarchive([Number(id)])
    await load()
  }

  // Automatically find this game on Steam by name and import its achievement list
  // (no App ID typing). Unlocks are then hand-ticked by clicking each achievement.
  async function handleAutoImport() {
    setImporting(true); setMenuOpen(false)
    const res = await window.kozo?.api?.achievements?.autoImport(Number(id))
    setImporting(false)
    const d = res?.data
    if (res?.ok && d?.count > 0) {
      await load()
      setInfo({ variant: 'success', title: `Imported ${d.count} achievements`,
        message: 'Click any achievement to mark it as unlocked.' })
    } else if (d?.reason === 'no_match') {
      setInfo({ variant: 'error', title: 'Not found on Steam',
        message: `KoZo couldn't confidently match "${game.name}" to a Steam game to import its achievements.` })
    } else if (d?.reason === 'no_schema') {
      setInfo({ variant: 'error', title: 'No achievements',
        message: 'Steam lists no achievements for this game (common for unreleased titles).' })
    } else {
      setInfo({ variant: 'error', title: 'Import failed',
        message: res?.error || d?.error || (d?.reason ? `Import failed (${d.reason}).` : 'Unknown error.') })
    }
  }

  // Set the game's status (Playing/Finished/Dropped/On hold, or null to clear).
  // Finishing awards XP via the 'finished games' pillar in stats:xp; the change
  // is mirrored onto any linked Game List entry by statusSync in the backend.
  async function setStatus(status) {
    if (!game) return
    setStatusMenuOpen(false)
    await window.kozo?.api?.games?.update(Number(id), { completion_status: status })
    await load()
    // Finished opens the rating window (App.jsx, game:finished), which says it counts toward XP.
    // A "Marked as finished" box stacked on top of it looked bad.
  }

  // Hide/unhide from the Library grid. Time, achievements, and XP keep counting.
  async function toggleHidden() {
    if (!game) return
    setMenuOpen(false)
    await window.kozo?.api?.games?.update(Number(id), { is_hidden: game.is_hidden ? 0 : 1 })
    await load()
  }

  // An update switched this game's crack, and its progress is still in the old
  // crack's save folder (services/crackSaves.js): ask before the game starts
  // without it. Either answer is remembered for this folder.
  async function handleLaunch() {
    const offer = progressOffer
    if (!offer) return launchNow()
    setInfo({
      variant: 'warning',
      title: 'Bring your progress first?',
      message: offer.crack === 'Steam'
        ? `Your progress from ${formatDateTime(offer.createdAt)} is in your old copy's save folder, so the Steam copy would start without it.`
        : `${game?.name || 'This game'} keeps its saves in a new place since an update. Your progress from ${formatDateTime(offer.createdAt)} is in the old place, so the game would start without it.`,
      actions: [
        { label: 'Bring it over and play', variant: 'primary', onClick: async () => { setInfo(null); if (await bringProgress(true)) launchNow() } },
        { label: 'Play without it', variant: 'secondary', onClick: () => { setInfo(null); dismissProgress(); launchNow() } },
      ],
    })
  }

  async function bringProgress(quiet = false) {
    const offer = progressOffer
    if (!offer) return false
    const r = await window.kozo?.api?.saves?.bringProgress?.(Number(id), offer.id)
    if (!r?.ok) {
      setInfo({ variant: 'error', title: 'Your progress was not moved', message: r?.error || 'Unknown error.' })
      return false
    }
    setProgressOffer(null)
    if (!quiet) {
      setInfo({ variant: 'success', title: 'Progress brought over',
        message: `Your progress from ${formatDateTime(offer.createdAt)} is in the game's new save folder. What was there before is kept in its older backups.` })
    }
    return true
  }

  async function switchToSteam() {
    const r = await window.kozo?.api?.games?.switchToSteam?.(Number(id))
    if (!r?.ok) { setInfo({ variant: 'error', title: 'Could not switch to Steam', message: r?.error || 'Unknown error.' }); return }
    setSteamCopy(null)
    await load()
    setInfo({ variant: 'success', title: 'This is your Steam copy now',
      message: 'Play goes through Steam, and Steam\'s achievements are read from now on. Your hours, sessions and the achievements you earned before all stay. If the game asks, bring your progress over below; if Steam asks which save to keep, pick the one on this PC.' })
  }
  async function dismissSteamCopy() {
    setSteamCopy(null)
    await window.kozo?.api?.games?.dismissSteamCopy?.(Number(id))
  }

  async function dismissProgress() {
    setProgressOffer(null)
    await window.kozo?.api?.saves?.dismissOffer?.(Number(id))
  }

  // An update installed beside the old copy instead of over it (services/gameVersion.js).
  async function useNewCopy() {
    const file = copyVersion?.newerCopy?.file
    if (!file) return
    const r = await window.kozo?.api?.games?.useCopy?.(Number(id), file)
    if (!r?.ok) { setInfo({ variant: 'error', title: 'Could not switch', message: r?.error || 'Unknown error.' }); return }
    await load()
  }

  async function launchNow() {
    const res = await window.kozo?.api?.games?.launch(Number(id))
    if (!res?.ok) {
      setInfo({
        variant: 'error', title: 'Could not launch',
        message: res?.error || 'Unknown error.',
      })
    } else if (res?.data?.warning) {
      setInfo({ variant: 'warning', title: game?.name || 'Launched', message: res.data.warning })
    }
  }

  // "Check achievements" for Steam-tracked games — sync first (schema + unlocks),
  // THEN diagnose so the report reflects what the sync just imported. One modal.
  async function handleSteamCheck() {
    if (!game?.steam_app_id) return
    setRefreshing(true)
    const res = await window.kozo?.api?.steam?.refresh(Number(id))
    const diagRes = await window.kozo?.api?.steam?.diagnose?.(Number(id))
    setImgBust(Date.now())
    await load()
    setRefreshing(false)

    const d = res?.ok ? (res.data || {}) : {}
    const diag = diagRes?.ok ? (diagRes.data || {}) : null

    // Steam's website refused this game. That is a privacy problem only for the user's own
    // private account; otherwise the game is on another account, and the Steam app on this PC
    // has (or will have) its unlocks (lib/steamCheck.js).
    const refused = steamCheckMessage({ name: game.name, refresh: d, diag })
    if (refused) {
      const closeInfo = () => setInfo(null)
      setInfo({
        variant: refused.variant,
        title: refused.title,
        message: refused.message,
        lines: refused.lines,
        children: refused.privacyHelp
          ? <PrivacyHelp persona={d.account?.persona} openSteamPrivacy={() => window.kozo?.api?.shell?.openExternal(STEAM_PRIVACY_URL)} />
          : null,
        actions: refused.accountsButton ? [
          { label: 'Steam accounts', variant: 'secondary', onClick: () => { closeInfo(); navigate('/settings?tab=accounts&steam=accounts') } },
          { label: 'OK', variant: 'primary', onClick: closeInfo },
        ] : undefined,
      })
      return
    }

    if (!res?.ok) {
      setInfo({ variant: 'error', title: 'Achievement check failed', message: res?.error || 'Unknown error.' })
      return
    }

    // A schema of 0 with no unlocks means Steam has no achievements for this game
    // (common for unreleased / early-access titles) — say so instead of a vague
    // "up to date", which reads like something went wrong.
    if (!d.achievementCount && !d.playerUnlocksAdded && !d.crackUnlocksAdded) {
      setInfo({
        variant: 'info',
        title: `No achievements for "${game.name}"`,
        message: 'Steam lists no achievements for this game yet (common for unreleased or early-access titles). Playtime and sessions are still tracked.',
      })
      return
    }

    const lines = []
    if (d.achievementCount)   lines.push(`${d.achievementCount} achievements in schema`)
    if (d.playerUnlocksAdded) lines.push(`${d.playerUnlocksAdded} new Steam unlock${d.playerUnlocksAdded === 1 ? '' : 's'} imported`)
    if (d.crackUnlocksAdded)  lines.push(`${d.crackUnlocksAdded} new emulator unlock${d.crackUnlocksAdded === 1 ? '' : 's'} imported`)
    if (d.schemaSkipped)      lines.push('Steam had no achievement list for it. The emulator file scan still ran.')
    if (diag && !diag.error) {
      lines.push(`Unlocks Steam reports for you: ${diag.steam_unlocks ?? 0}`)
      lines.push(`Stored in KoZo: ${diag.local_unlocked ?? 0} / ${diag.local_total ?? 0}`)
    }
    let variant = d.crackUnlocksAdded > 0 || d.playerUnlocksAdded > 0 ? 'success' : 'info'
    if (diag) {
      if (diag.error === 'no_stats_for_game') {
        lines.push('This game has no Steam achievements at all.')
      } else if (diag.error === 'invalid_key') {
        variant = 'error'
        lines.push('Steam rejected your Web API key. Check it in Settings, Connections, Advanced.')
      } else if (diag.error) {
        variant = 'error'
        lines.push(`Steam error: ${diag.error}`)
      } else if (diag.steam_unlocks > diag.local_unlocked) {
        lines.push('Steam still reports more unlocks than KoZo stored. Its recent-unlock cache can lag a minute or two; check again shortly.')
      } else {
        if (variant === 'info') variant = 'success'
        lines.push('KoZo is up to date with Steam.')
      }
    }
    if (lines.length === 0) lines.push('Everything is already up to date.')
    setInfo({ variant, title: `Achievement check: "${game.name}"`, lines })
  }

  // "Check achievements" — scan crack files, then explain in plain language what
  // was found (emulator, appids, per-file unlock counts) and what to do about it.
  async function handleCrackFiles() {
    setCrackScanning(true)
    const [scanRes, diagRes] = await Promise.all([
      window.kozo?.api?.crack?.scanGame?.(Number(id)),
      window.kozo?.api?.crack?.diagnose?.(Number(id)),
    ])
    setCrackScanning(false)

    const scan = scanRes?.ok  ? scanRes.data  : {}
    const diag = diagRes?.ok  ? diagRes.data  : {}

    // Always reload — even with no new unlocks, the check may have just
    // imported the achievement LIST (keyless schema fetch) for the first time.
    await load()
    if (scan.added > 0) {
      const sources = [...new Set((scan.hits || []).map(h => h.source))]
      setCrackScanInfo({ added: scan.added, sources })
    }

    const lines = []
    if (diag.emulator)      lines.push(`Emulator detected: ${diag.emulator}`)
    if (diag.storedAppId)   lines.push(`AppID KoZo uses: ${diag.storedAppId}`)
    if (diag.configAppIds?.length && diag.mismatch) {
      lines.push(`AppID in the game's own config: ${diag.configAppIds.join(', ')}`)
    }
    if (diag.crackDir)      lines.push(`Save folder KoZo watches: ${diag.crackDir}`)
    // What each file holds, in words: "0 unlocks readable" for a stats file or an empty list read
    // as if KoZo had failed to understand it.
    const holds = (c) => c.kind === 'unlocks' ? `${c.parsedUnlockCount} unlock${c.parsedUnlockCount === 1 ? '' : 's'}`
      : c.kind === 'locked' ? (c.filledByKoZo ? 'the achievement list KoZo filled in, nothing unlocked yet' : 'achievements, none unlocked yet')
      : c.kind === 'empty' ? 'no achievements yet (only the header)'
      : c.kind === 'stats' ? 'game stats, not achievements'
      : `${c.parsedUnlockCount} unlocks readable`
    for (const c of (diag.candidates || [])) {
      lines.push(`${c.source}: ${c.path}: ${holds(c)}`)
    }
    const startPicking = { label: 'Mark the ones I got', variant: 'primary', onClick: () => { setInfo(null); setPickScope('locked'); setClaimPick(new Set()) } }

    if (scan.added > 0) {
      setInfo({
        variant: 'success',
        title: `${scan.added} new achievement${scan.added === 1 ? '' : 's'} imported`,
        lines,
      })
      return
    }

    switch (diag.verdict) {
      case 'ok':
        setInfo({
          variant: 'info',
          title: 'Achievement files found, already up to date',
          lines,
        })
        break

      case 'emu-not-persisting': {
        const emu = diag.emulator || 'This game\'s emulator'
        setInfo({
          variant: 'warning',
          title: 'No achievement saved yet',
          message: `${emu} made its achievements file but hasn't written an unlock to it. If the game showed you achievements, this emulator doesn't save them, so KoZo can't see them. Tick the ones you got.`,
          lines,
          actions: [startPicking, { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) }],
        })
        break
      }

      case 'nothing-yet':
        setInfo({
          variant: 'info',
          title: 'No achievement unlocked yet',
          message: 'KoZo reads this game\'s achievement file and it holds no unlock yet. The next one you earn shows up here the moment the emulator saves it.',
          lines,
        })
        break

      // RUNE's list was empty or missed some: some games then never save an unlock (Achievement Watcher Next issue 246).
      case 'rune-filled': {
        const count = diag.runeFilled?.[0]?.count
        setInfo({
          variant: 'success',
          title: 'Achievement tracking fixed for this game',
          message: `RUNE's achievement list for this game was missing achievements, and some games then never save those unlocks. KoZo added them${count ? ` (${count}, all locked)` : ''} and kept the old file beside it. From your next play, every unlock is saved and shows here. Achievements you earned before this weren't saved by the game: tick the ones you got.`,
          lines,
          actions: [startPicking, { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) }],
        })
        break
      }

      case 'rune-empty-running':
        setInfo({
          variant: 'warning',
          title: 'Close the game, then check again',
          message: 'RUNE\'s achievement list for this game is empty, and some games then never save an unlock. KoZo fills it in while the game is closed, because RUNE writes the file again when the game exits. It does this by itself after your session.',
          lines,
        })
        break

      case 'rune-empty-no-list':
        setInfo({
          variant: 'warning',
          title: 'KoZo needs this game\'s achievement list first',
          message: 'RUNE\'s achievement list for this game is empty, and some games then never save an unlock. KoZo fills it in from the game\'s achievement list on Steam, which it couldn\'t get yet. Check the AppID (Edit game), then check again.',
          lines,
        })
        break

      case 'unreadable-format': {
        const emu = diag.emulator || 'This game\'s emulator'
        setInfo({
          variant: 'warning',
          title: 'KoZo can\'t read this emulator\'s file yet',
          message: `${emu} is saving to a file KoZo doesn't know how to read yet. Use Report a problem in Settings > About so it can be added, and tick the achievements you got meanwhile.`,
          lines,
          actions: [startPicking, { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) }],
        })
        break
      }

      case 'appid-mismatch': {
        const suggested = diag.configAppIds?.[0]
        setInfo({
          variant: 'warning',
          title: 'AppID mismatch: KoZo may be watching the wrong folder',
          message: `The game's own config says AppID ${diag.configAppIds.join(', ')}, but KoZo is using ${diag.storedAppId ?? 'none'}. Emulator save folders are named after the config AppID.`,
          lines,
          actions: suggested ? [
            {
              label: `Use AppID ${suggested} and rescan`,
              variant: 'primary',
              onClick: async () => {
                setInfo(null)
                // Write to whichever column the resolver actually reads.
                // crackWatcher takes `steam_app_id || manual_appid`, so setting
                // manual_appid on a game that already has a steam_app_id was a
                // no-op — the button reported success and changed nothing.
                await window.kozo?.api?.games?.update(Number(id), game?.steam_app_id
                  ? { steam_app_id: Number(suggested) }
                  : { manual_appid: Number(suggested) })
                await load()
                handleCrackFiles()
              },
            },
            { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) },
          ] : undefined,
        })
        break
      }

      case 'no-schema':
        // Unlocks parse fine but there's no achievement list to match them to —
        // falling into "no files found" here would be actively misleading.
        setInfo({
          variant: 'warning',
          title: 'Unlocks found, but no achievement list to match them against',
          message: 'The emulator is saving unlocks, but KoZo couldn\'t fetch this game\'s achievement list from Steam yet. Check the AppID (Edit game), then run this check again.',
          lines,
        })
        break

      case 'crack-no-ach-config':
        // Goldberg without steam_settings\achievements.json never tracks a
        // single unlock — and KoZo can repair that in one click.
        setInfo({
          variant: 'warning',
          title: 'This game\'s emulator has achievements turned off',
          message: 'The Goldberg emulator in this game ships without an achievements list (steam_settings\\achievements.json is missing), so the game never tracks or saves ANY unlock, no matter how long you play. KoZo can write the list into the game\'s folder so tracking starts working. Unlocks from earlier sessions can\'t be recovered (the emulator never recorded them), mark those manually below.',
          lines,
          actions: [
            {
              label: 'Enable achievement tracking',
              variant: 'primary',
              onClick: async () => {
                setInfo(null)
                const r = await window.kozo?.api?.crack?.enableAchievements?.(Number(id))
                if (r?.ok && r.data?.ok) {
                  setInfo({
                    variant: 'success',
                    title: `Achievement tracking enabled (${r.data.count} achievements)`,
                    message: 'Restart the game. From the next launch the emulator will save every unlock, and KoZo will show it instantly.',
                  })
                } else {
                  const reason = r?.data?.reason
                  setInfo({
                    variant: 'error',
                    title: 'Could not enable tracking',
                    message: r?.data?.error || r?.error ||
                      (reason === 'no_schema'   ? 'KoZo couldn\'t fetch this game\'s achievement list from Steam to write into the game\'s folder.'
                     : reason === 'no_goldberg' ? 'Couldn\'t find the emulator\'s folder inside the game\'s install path.'
                     : 'Unknown error.'),
                  })
                }
              },
            },
            { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) },
          ],
        })
        break

      case 'gfwl':
        setInfo({
          variant: 'warning',
          title: 'This is the Games for Windows LIVE version',
          message: 'KoZo found xlive.dll in the install folder, this build predates Steam achievements entirely (its achievements lived in the long-dead GFWL service), so NO tool can read unlocks from it. To get automatic tracking you\'d need the Complete Edition build with a Steam emulator. The achievement list is loaded, but there is no automatic unlock source for this build, mark achievements manually by clicking one below.',
          lines,
        })
        break

      case 'no-emulator':
        setInfo({
          variant: 'warning',
          title: 'No Steam emulator found in this game\'s folder',
          message: 'KoZo checked the install folder (configs AND dlls) and found no Steam emulator at all, so this copy doesn\'t produce unlock files anywhere (some, like this one, use their own launcher\'s stats system instead of Steam). The achievement list is loaded, but there is no automatic unlock source for this build, mark achievements manually by clicking one below. If the game DOES show achievement popups in-game, play a bit and run this check again, the deep scan will catch any file the emulator writes under this game\'s AppID.',
          lines,
        })
        break

      case 'emu-silent':
        setInfo({
          variant: 'warning',
          title: 'This copy doesn\'t save its achievements',
          message: `Everything is set up right: the emulator is there, it has the game's achievement list, and KoZo watches its save folder. But in ${formatPlaytime(diag.playedSinceList)} of play since then it hasn't written one achievement to this PC, so there is nothing for KoZo to read. Tick the ones you got. If it ever does save one, KoZo adds it by itself.`,
          lines,
          actions: [startPicking, { label: 'Close', variant: 'secondary', onClick: () => setInfo(null) }],
        })
        break

      default:   // 'no-files'
        setInfo({
          variant: 'warning',
          title: 'No emulator achievement files found yet',
          message: diag.installPath
            ? 'Most emulators create their achievements file only after your first unlock in-game. KoZo also deep-scanned every save folder on this PC for this game\'s AppID and found nothing yet. Play a bit, unlock something, then check again. If the game shows popups but nothing ever appears here, the emulator may not save unlocks at all, you can always mark achievements manually (click one below).'
            : 'No install path set. Edit the game → Browse to the .exe. The install path is needed to find the game\'s emulator and its save files.',
          lines,
        })
    }
  }

  // Ticked by hand, then added as yours: "I did these too" (unlocked on the shared account by
  // someone else) or "Mark the ones I got" (an emulator that saves no achievements).
  async function claimPicked() {
    if (!claimPick?.size) return
    setClaimBusy(true)
    await window.kozo?.api?.achievements?.claim?.(Number(id), [...claimPick])
    setClaimBusy(false)
    setClaimPick(null)
    load()
  }
  function togglePick(ach) {
    setClaimPick(prev => { const n = new Set(prev || []); if (n.has(ach.id)) n.delete(ach.id); else n.add(ach.id); return n })
  }

  // One-click manual unlock toggle on an achievement row (checkmark/lock icon).
  // Routes through toggleManual so unlocking fires the toast/notification/XP flow.
  async function quickToggleAch(ach) {
    const res = await window.kozo?.api?.achievements?.toggleManual?.(ach.id)
    if (!res?.ok) return
    setAch(prev => prev.map(a => a.id === ach.id
      ? { ...a,
          unlock_id: res.data.unlocked ? (a.unlock_id ?? OPTIMISTIC_UNLOCK_ID) : null,
          unlocked_at: res.data.unlocked ? res.data.unlocked_at : null,
          unlock_source: res.data.unlocked ? 'manual' : null }
      : a))
  }

  async function handleOpenFolder() {
    setMenuOpen(false)
    const res = await window.kozo?.api?.shell?.openPath(game.install_path)
    if (!res?.ok) {
      setInfo({
        variant: 'error', title: 'Could not open folder',
        message: res?.error || `Windows couldn't open "${game.install_path}" . The folder may have been moved or deleted.`,
      })
    }
  }

  // Loading: the page's own layout in either look (the art, the cover and name, the buttons, the
  // tabs, the content and the side panel), shimmering, with Back already working. It was a blank
  // band and six grey lines.
  if (loading) {
    const skLayout = prefs.gamePage === 'cinematic' ? 'cinematic' : 'store'
    const head = (
      <>
        <Skeleton w="min(440px, 70%)" h={38} />
        <div className={s.chipRow}><Skeleton w={66} h={22} r={11} /><Skeleton w={86} h={22} r={11} /><Skeleton w={58} h={22} r={11} /></div>
        <div className={s.actions}><Skeleton w={120} h={44} r={22} /><Skeleton w={152} h={44} r={22} /><Skeleton w={44} h={44} r="50%" /></div>
      </>
    )
    const card = (lines, w) => (
      <div className={s.card}>
        <Skeleton w={w} h={12} style={{ marginBottom: 16 }} />
        <PanelSkeleton lines={lines} />
      </div>
    )
    return (
      <div className={s.page} data-layout={skLayout} aria-busy="true" aria-label="Loading">
        <div className={s.scroll}>
          <div className={s.hero}>
            <div className={s.heroArt}><Skeleton w="100%" h="100%" r={0} /></div>
            <div className={`${s.frame} ${s.topBar}`} data-gpbar="">
              <button className={s.backBtn} onClick={() => navigate('/')} title="Back to Library">
                <IconChevronLeft size={15} stroke={2} />
                Library
              </button>
            </div>
            {skLayout === 'cinematic' && <div className={`${s.frame} ${s.cineInfo}`}>{head}</div>}
          </div>
          {skLayout === 'store' && (
            <div className={`${s.frame} ${s.storeHead}`}>
              <div className={s.cover}><Skeleton w="100%" h="100%" r={0} /></div>
              <div className={s.headText}>{head}</div>
            </div>
          )}
          <div className={s.frame}>
            <div className={s.tabs}>
              <span className={s.tabsBg} aria-hidden="true" />
              <Skeleton w={112} h={34} r={17} /><Skeleton w={150} h={34} r={17} /><Skeleton w={110} h={34} r={17} />
            </div>
            <div className={s.body}>
              <div className={s.main}>
                <div className={s.overview}>{card(4, 130)}{card(4, 110)}</div>
              </div>
              {skLayout === 'store' && (
                <aside className={s.side}>
                  <div className={s.card}>
                    <Skeleton w={90} h={12} style={{ marginBottom: 14 }} />
                    <Skeleton w={130} h={30} />
                    <Skeleton w={96} h={11} style={{ margin: '8px 0 16px' }} />
                    <PanelSkeleton lines={3} />
                  </div>
                </aside>
              )}
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (!game) {
    return (
      <div className={s.page}>
        <div className={s.content}>
          <div className={s.contentInner}>
            <EmptyState
              Icon={IconDeviceGamepad2}
              title="Game not found"
              desc="This game is no longer in your library, it may have been removed."
              action={{ label: 'Back to Library', Icon: IconChevronLeft, onClick: () => navigate('/') }}
            />
          </div>
        </div>
      </div>
    )
  }

  const Icon         = getBannerIcon(game.name)
  const bannerBg     = getBannerBg(game.id)
  // Steam achievement UI only for games genuinely tracked via the Steam API — a
  // foreign-launcher game (Xbox/Epic/GOG…) never shows Steam sync, even if it
  // happens to carry a stray steam_app_id.
  const steamTracked = isSteamTracked(game)
  const unlocked     = achievements.filter(isUnlocked).length
  const total        = achievements.length
  const pct          = total > 0 ? Math.round((unlocked / total) * 100) : 0
  const maxDuration  = Math.max(...sessions.map(s => s.duration_seconds || 0), 1)
  const status       = STATUS_META[game.completion_status]
  const layout       = prefs.gamePage === 'cinematic' ? 'cinematic' : 'store'
  let genres = []
  try { genres = JSON.parse(game.genres || '[]') } catch {}
  const coverUrl = !coverFailed && (game.banner_local_path ? fileUrl(game.banner_local_path, bust) : (game.banner_url || steamArt?.portrait || null))
  const totalSecs = sessions.reduce((a, x) => a + (x.duration_seconds || 0), 0)
  const avgSession = sessions.length ? Math.round(totalSecs / sessions.length) : 0
  // Overview: the newest unlocks, and the locked ones most players have (the
  // likeliest next), plus the last 30 days of play.
  const recentUnlocks = achievements.filter(a => isUnlocked(a) && a.unlocked_at)
    .sort((a, b) => String(b.unlocked_at).localeCompare(String(a.unlocked_at))).slice(0, 5)
  const nextUp = achievements.filter(a => !isUnlocked(a) && a.global_unlock_percent != null)
    .sort((a, b) => b.global_unlock_percent - a.global_unlock_percent).slice(0, 5)
  const monthStart = Date.now() - 30 * 86400000
  // The list under the bars is on the Sessions tab, so a bar or a row elsewhere goes there.
  // A bar narrows the list to that day, the same bar again shows every session. Nothing
  // opens by itself, also on a day with one session (the maker's call): only a click on a
  // row opens what happened in it, right under it. A row doesn't narrow the list: a session
  // older than 30 days has no bar to go back with.
  const pickDay = (key) => {
    const off = tab === 'sessions' && pickedDay === key
    setPickedDay(off ? null : key)
    setOpenSessionId(null)
    setTab('sessions')
  }
  const toggleSession = (session) => {
    if (tab !== 'sessions') setPickedDay(null)
    setOpenSessionId(cur => (tab === 'sessions' && cur === session.id ? null : session.id))
    setTab('sessions')
  }
  const pickedSessions = pickedDay ? sessions.filter(x => localDayKey(x.started_at) === pickedDay) : []
  const listedSessions = pickedSessions.length ? pickedSessions : sessions
  const monthSecs = sessions.filter(x => new Date(x.started_at).getTime() >= monthStart).reduce((a, x) => a + (x.duration_seconds || 0), 0)

  // "New" = after the last time you finished playing. Never played: nothing is new.
  const lastEnded = sessions.reduce((m, x) => Math.max(m, x.ended_at ? new Date(x.ended_at).getTime() : 0), 0)
  const newNews = lastEnded ? (news || []).filter(n => n.date > lastEnded) : []

  const TABS = [
    { key: 'overview', label: 'Overview', Icon: IconLayoutDashboard },
    { key: 'achievements', label: 'Achievements', Icon: IconTrophy, count: total > 0 ? `${unlocked}/${total}` : null },
    { key: 'sessions', label: 'Sessions', Icon: IconHistory, count: sessions.length || null },
    artAppId && news?.length !== 0 && { key: 'news', label: 'News', Icon: IconNews, count: newNews.length || null },
    artAppId && store !== null && { key: 'about', label: 'About', Icon: IconInfoCircle },
    artAppId && { key: 'like', label: 'Games like this', Icon: IconSparkles },
  ].filter(Boolean)
  const shownTab = TABS.some(t => t.key === tab) ? tab : 'overview'

  // The watched file is a tool or an installer, and it has never logged a session.
  // Or there's no game file at all: KoZo won't use a wrong one for want of anything better.
  const noGameFile = !!game.is_installed && !game.exe_name && !game.launch_file && !game.launch_uri && !game.steam_app_id
  const exeNote = (noGameFile || (!!game.is_installed && sessions.length === 0 && exeLooksLikeTool(game.exe_name))) && (
    <p className={s.exeNote} data-exe-note>
      <IconAlertTriangle size={14} stroke={1.8} className={s.exeNoteIcon} />
      {noGameFile
        ? <span>KoZo found no game file for this game, so it can't start it or track your play. If your antivirus removed the file, restore it, or reinstall the game.</span>
        : <span>KoZo is watching <b>{game.exe_name}</b>, which looks like a tool or installer, not the game, so your play won't be tracked.</span>}
      <button type="button" className={s.exeNoteBtn} onClick={() => setShowEdit(true)}>Choose the exe</button>
    </p>
  )
  const copyNote = copyVersion?.newerCopy && (
    <p className={s.exeNote} data-copy-note>
      <IconAlertTriangle size={14} stroke={1.8} className={s.exeNoteIcon} />
      <span>A newer copy of this game was installed on {new Date(copyVersion.newerCopy.installedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}. Play still starts the old one.</span>
      <button type="button" className={s.exeNoteBtn} onClick={useNewCopy}>Use the new copy</button>
    </p>
  )
  const progressNote = progressOffer && (
    <p className={s.exeNote} data-progress-note>
      <IconAlertTriangle size={14} stroke={1.8} className={s.exeNoteIcon} />
      <span>{progressOffer.crack === 'Steam'
        ? <>Your progress from {formatDateTime(progressOffer.createdAt)} is in your old copy's save folder. Bring it into Steam's, before you play the Steam copy.</>
        : <>This game keeps its saves in a new place since an update. Your progress from {formatDateTime(progressOffer.createdAt)} is still in the old place.</>}</span>
      <button type="button" className={s.exeNoteBtn} onClick={() => bringProgress()}>Bring it over</button>
      <button type="button" className={s.exeNoteBtn} onClick={dismissProgress}>Not now</button>
    </p>
  )
  const steamNote = steamCopy && (
    <p className={s.exeNote} data-steam-copy-note>
      <IconBrandSteam size={14} stroke={1.8} className={s.exeNoteIcon} />
      <span>You have this game on Steam now. Switch to your Steam copy: Play goes through Steam and its achievements are read, and your hours, sessions and achievements stay.</span>
      <button type="button" className={s.exeNoteBtn} onClick={switchToSteam}>Switch to Steam</button>
      <button type="button" className={s.exeNoteBtn} onClick={dismissSteamCopy}>Not now</button>
    </p>
  )
  // The only Steam account on the PC, never confirmed: it may be a rented one, so ask once.
  const hoursNote = steamHours?.state === 'ask' && (
    <p className={s.exeNote} data-steam-hours-ask>
      <IconBrandSteam size={14} stroke={1.8} className={s.exeNoteIcon} />
      <span>Steam counted {formatPlaytime(steamHours.minutes * 60)} of this game on {steamHours.persona ? <b>{steamHours.persona}</b> : "this PC's Steam account"}. Is that your own account, or a rented or shared one?</span>
      <button type="button" className={s.exeNoteBtn} onClick={() => answerSteamAccount(true)}>It's mine</button>
      <button type="button" className={s.exeNoteBtn} onClick={() => answerSteamAccount(false)}>Rented or shared</button>
    </p>
  )
  const chips = (
    <div className={s.chipRow}>
      {genres.slice(0, 5).map(g => <span key={g} className={s.genreChip} title={g}>{g}</span>)}
      {!!game.is_cracked && (
        <span className={s.crackBadge}>
          No launcher
          {crackScanInfo?.sources?.length > 0 && <span className={s.crackBadgeSource}> · {crackScanInfo.sources.join(', ')}</span>}
        </span>
      )}
      {copyVersion && (
        // The tag opens a window that says how KoZo knows, with Check again, the patch notes
        // and SteamDB (components/game/VersionCheck.jsx).
        <VersionCheck v={copyVersion}
          onCheck={async () => { const r = await window.kozo?.api?.games?.version?.(game.id, { force: true }); if (r?.ok && r.data) setCopyVersion(r.data) }}
          onNews={TABS.some(t => t.key === 'news') ? () => setTab('news') : null} />
      )}
    </div>
  )

  const actions = (
    <div className={s.actions}>
      {!!game.is_installed && !isLive && (
        <button onClick={handleLaunch} title={`Launch ${game.name}`} className={s.playBig} data-gpautofocus>
          <IconPlayerPlayFilled size={17} />
          Play
        </button>
      )}
      {isLive && <span className={s.livePill}><span className={s.liveDot} /> Playing now</span>}
      {!game.is_installed && !isLive && <span className={s.notInstalled}>Not installed on this PC</span>}

      {/* Status picker: Playing / Finished / Dropped / On hold, synced with the Game List */}
      <div className={s.statusWrap} ref={statusMenuRef}>
        <button
          onClick={() => setStatusMenuOpen(v => !v)}
          title={status ? `Status: ${status.label}. Click to change` : 'Set a status for this game (finishing earns XP)'}
          className={`${s.statusBtn} ${game.completion_status === 'finished' ? s.statusBtnFinished : status ? s.statusBtnSet : ''}`}
          style={status ? { '--st': status.color } : undefined}
        >
          {status ? <status.Icon size={15} /> : <IconCircleCheck size={15} />}
          {status ? <span><span className={s.statusKey}>Status:</span> {status.label}</span> : 'Set status'}
          <IconChevronDown size={13} stroke={2} />
        </button>
        {statusMenuOpen && (
          <div className={s.statusDropdown}>
            {Object.entries(STATUS_META).map(([key, st]) => (
              <button key={key} className={s.menuItem} onClick={() => setStatus(game.completion_status === key ? null : key)}>
                <st.Icon size={14} style={{ color: st.color }} />
                {st.label}
                {game.completion_status === key && <IconCheck size={13} stroke={2} style={{ marginLeft: 'auto' }} />}
              </button>
            ))}
            {game.completion_status && (
              <button className={s.menuItem} onClick={() => setStatus(null)}>
                <IconCircleOff size={14} />
                Clear status
              </button>
            )}
          </div>
        )}
      </div>

      {/* Game options menu */}
      <div className={s.gameMenu} ref={menuRef}>
        <button className={s.menuTrigger} onClick={() => { setMenuOpen(v => !v); setConfirmDelete(false) }} title="Game options">
          <IconDotsVertical size={17} stroke={1.8} />
        </button>
        {menuOpen && (
          <div className={s.menuDropdown}>
            <button className={s.menuItem} onClick={() => { setShowEdit(true); setMenuOpen(false) }}>
              <IconEdit size={14} stroke={1.6} />
              Edit game
            </button>
            {/* Auto-import achievement list, for launchers KoZo can't auto-track */}
            {!steamTracked && !game.is_cracked && (
              <button className={`${s.menuItem} ${importing ? s.menuItemBusy : ''}`} onClick={handleAutoImport} aria-busy={importing || undefined}>
                <IconDownload size={14} stroke={1.6} />
                {importing ? 'Importing…' : (total > 0 ? 'Re-import achievements' : 'Import achievements from Steam')}
              </button>
            )}
            {/* ONE combined check: syncs for new unlocks AND shows the
                diagnostic report, via the right pipeline for the game type. */}
            {(steamTracked || !!game.is_cracked) && (
              <button
                className={`${s.menuItem} ${(crackScanning || refreshing) ? s.menuItemBusy : ''}`}
                onClick={() => { setMenuOpen(false); (game.is_cracked ? handleCrackFiles : handleSteamCheck)() }}
                aria-busy={(crackScanning || refreshing) || undefined}
              >
                <IconStethoscope size={14} stroke={1.6} />
                {(crackScanning || refreshing) ? 'Checking…' : 'Check achievements'}
              </button>
            )}
            <button className={s.menuItem} onClick={() => { setMenuOpen(false); setShowSaveManager(true) }}>
              <IconDeviceFloppy size={14} stroke={1.6} />
              Save files &amp; backup
            </button>
            {!game.is_archived && (
              <button className={s.menuItem} onClick={() => { setMenuOpen(false); setReplayNumber(null); setAskReplay(true) }} data-new-playthrough="">
                <IconRepeat size={14} stroke={1.6} />
                Start a new playthrough
              </button>
            )}
            {!!game.install_path && (
              <button className={s.menuItem} onClick={handleOpenFolder}>
                <IconFolderOpen size={14} stroke={1.6} />
                Open game folder
              </button>
            )}
            <button className={s.menuItem} onClick={toggleHidden}>
              {game.is_hidden ? <IconEye size={14} stroke={1.6} /> : <IconEyeOff size={14} stroke={1.6} />}
              {game.is_hidden ? 'Unhide from library' : 'Hide from library'}
            </button>
            {game.is_archived ? (<>
              <button className={s.menuItem} onClick={handleRestore}>
                <IconArrowBackUp size={14} stroke={1.6} />
                Restore to Library
              </button>
              {!confirmDelete ? (
                <button className={s.menuItem} onClick={() => setConfirmDelete(true)} data-delete-archived="">
                  <IconTrash size={14} stroke={1.6} />
                  Delete with history
                </button>
              ) : (
                <div className={s.menuConfirm}>
                  <div className={s.menuConfirmText}>Delete "{game.name}" with its hours, sessions and achievements? This can't be undone.</div>
                  <div className={s.menuConfirmBtns}>
                    <button className={s.menuCancelBtn} onClick={() => setConfirmDelete(false)} disabled={deleting}>Cancel</button>
                    <button className={`${s.menuDeleteBtn} ${deleting ? s.menuItemBusy : ''}`} onClick={() => handleDelete(true)} aria-busy={deleting || undefined} data-delete-archived-yes="">
                      {deleting ? 'Deleting…' : 'Delete'}
                    </button>
                  </div>
                </div>
              )}
            </>) : !confirmDelete ? (
              <button className={s.menuItem} onClick={() => setConfirmDelete(true)}>
                <IconArchive size={14} stroke={1.6} />
                Remove from Library
              </button>
            ) : (
              <div className={s.menuConfirm}>
                <div className={s.menuConfirmText}>Remove "{game.name}" from the Library?</div>
                <div className={s.menuConfirmBtns}>
                  <button className={s.menuCancelBtn} onClick={() => setConfirmDelete(false)} disabled={deleting}>Cancel</button>
                  <button className={s.menuCancelBtn} onClick={() => handleDelete(false)} disabled={deleting}>Keep history</button>
                  <button className={`${s.menuDeleteBtn} ${deleting ? s.menuItemBusy : ''}`} onClick={() => handleDelete(true)} aria-busy={deleting || undefined}>
                    {deleting ? 'Removing…' : 'Delete with history'}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )

  const statBits = [
    game.total_playtime_seconds ? <><b>{formatPlaytime(game.total_playtime_seconds)}</b> played</> : <>Not played yet</>,
    steamHours?.state === 'mine' && <span title={STEAM_HOURS_TIP} data-steam-hours><b>{formatPlaytime(steamHours.minutes * 60)}</b> on Steam</span>,
    total > 0 && <><b>{unlocked}/{total}</b> achievements</>,
    sessions.length > 0 && <><b>{sessions.length}</b> {sessions.length === 1 ? 'session' : 'sessions'}</>,
    game.last_played_at && <>last played <b>{timeAgo(game.last_played_at)}</b></>,
  ].filter(Boolean)

  const RING = 2 * Math.PI * 24

  return (
    <div className={s.page} data-layout={layout}>
      <div className={s.scroll}>
        {/* ── Art ── */}
        <div className={s.hero}>
          <div className={s.heroArt} style={{ background: bannerBg }}>
            <Icon size={72} stroke={1} className={s.heroIcon} />
            {heroUrl && (
              <React.Fragment key={heroUrl}>
                {heroIsFallback && (
                  <img src={heroUrl} className={s.heroBlur} alt="" aria-hidden="true" decoding="async" onError={handleHeroError} />
                )}
                <img src={heroUrl} className={s.heroImg} alt="" decoding="async" onError={handleHeroError} />
              </React.Fragment>
            )}
            <div className={s.heroScrim} />
          </div>

          <div className={`${s.frame} ${s.topBar}`} data-gpbar="">
            <button className={s.backBtn} onClick={() => navigate('/')} title="Back to Library">
              <IconChevronLeft size={15} stroke={2} />
              Library
            </button>
            {(refreshing || crackScanning || importing) && (
              <span className={s.heroSyncing} title="Syncing achievements…">
                <IconRefresh size={13} className="spin" />
              </span>
            )}
            <div className={s.topSpacer} />
            {/* Which layout this page uses (also Settings > Appearance > Game page). */}
            <div className={s.layoutSwitch} role="radiogroup" aria-label="Page layout">
              <button type="button" role="radio" aria-checked={layout === 'store'} title="Store layout: cover, side panel"
                className={`${s.layoutBtn} ${layout === 'store' ? s.layoutOn : ''}`} onClick={() => setPrefs({ gamePage: 'store' })}>
                <IconLayoutSidebarRight size={14} /> Store
              </button>
              <button type="button" role="radio" aria-checked={layout === 'cinematic'} title="Cinematic layout: big art"
                className={`${s.layoutBtn} ${layout === 'cinematic' ? s.layoutOn : ''}`} onClick={() => setPrefs({ gamePage: 'cinematic' })}>
                <IconMovie size={14} /> Cinematic
              </button>
            </div>
          </div>

          {layout === 'cinematic' && (
            <div className={`${s.frame} ${s.cineInfo}`}>
              <div className={s.gameName} title={game.name}>{game.name}</div>
              {chips}
              {exeNote}{steamNote}{copyNote}{progressNote}{hoursNote}
              <div className={s.statLine}>
                {statBits.map((b, i) => <React.Fragment key={i}>{i > 0 && <span className={s.dot} />}<span>{b}</span></React.Fragment>)}
              </div>
              {actions}
            </div>
          )}
        </div>

        {layout === 'store' && (
          <div className={`${s.frame} ${s.storeHead}`}>
            <div className={s.cover}>
              {coverUrl
                ? <img src={coverUrl} alt="" onError={() => setCoverFailed(true)} />
                : <GeneratedCover name={game.name} />}
            </div>
            <div className={s.headText}>
              <div className={s.gameName} title={game.name}>{game.name}</div>
              {chips}
              {exeNote}{steamNote}{copyNote}{progressNote}{hoursNote}
              {actions}
            </div>
          </div>
        )}

        <div className={s.frame}>
          {/* Tabs (sticky while the page scrolls) */}
          <div className={s.tabs}><span className={s.tabsBg} aria-hidden="true" /><div className={s.tabsScroll} role="tablist">
            {TABS.map(t => (
              <button key={t.key} role="tab" aria-selected={shownTab === t.key}
                className={`${s.tab} ${shownTab === t.key ? s.tabActive : ''}`} onClick={() => setTab(t.key)}>
                <t.Icon size={15} stroke={1.6} />
                {t.label}
                {t.count != null && <span className={s.tabCount}>{t.count}</span>}
              </button>
            ))}
          </div></div>

          <div className={s.body}>
            {/* Tab content (keyed, so switching tabs plays the same entrance) */}
            <div key={shownTab} className={`${s.main} ${s.tabView}`}>
              {shownTab === 'overview' && (
                <div className={s.overview}>
                  {playthroughs.length > 1 && <PlaythroughsCard gameId={game.id} list={playthroughs} sessions={sessions} onNote={(n, note) => setPlaythroughs(l => l.map(x => x.number === n ? { ...x, note } : x))} />}
                  {newNews.length > 0 && (
                    <div className={`${s.card} ${s.wide}`}>
                      <div className={s.cardHead}>
                        <IconNews size={14} /> Since you last played
                        <span className={s.cardHeadSpacer} />
                        <button type="button" className={s.linkBtn} onClick={() => { setNewsOpen(null); setTab('news') }}>All news</button>
                      </div>
                      <NewsHeadlines items={newNews.slice(0, 3)} onOpen={(id) => { setNewsOpen(id); setTab('news') }} />
                    </div>
                  )}
                  {total > 0 && (
                    <div className={s.card}>
                      <div className={s.cardHead}>
                        <IconTrophy size={14} /> Recent unlocks
                        <span className={s.cardHeadSpacer} />
                        <button type="button" className={s.linkBtn} onClick={() => setTab('achievements')}>All {total}</button>
                      </div>
                      {recentUnlocks.length === 0
                        ? <p className={s.muted}>Nothing unlocked yet. They show up here the moment you earn one.</p>
                        : (
                          <div className={s.miniList}>
                            {recentUnlocks.map(a => (
                              <button key={a.id} type="button" className={s.miniAch} onClick={() => setSelectedAch(a)}>
                                <span className={s.miniIcon}><AchImg src={a.icon_url} loading="lazy" fallback={<IconTrophy size={16} />} /></span>
                                <span className={s.miniText}>
                                  <span className={s.miniName}>{a.display_name}</span>
                                  <span className={s.miniSub}>{a.unlocked_at ? timeAgo(a.unlocked_at) : 'Unlocked'}</span>
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                    </div>
                  )}

                  {nextUp.length > 0 && (
                    <div className={s.card}>
                      <div className={s.cardHead}><IconTarget size={14} /> Next to unlock</div>
                      <div className={s.miniList}>
                        {nextUp.map(a => (
                          <button key={a.id} type="button" className={s.miniAch} onClick={() => setSelectedAch(a)}>
                            <span className={`${s.miniIcon} ${s.miniLocked}`}><AchImg src={a.icon_url} loading="lazy" fallback={<IconLock size={16} />} /></span>
                            <span className={s.miniText}>
                              <span className={s.miniName}>{a.display_name}</span>
                              <span className={s.miniSub}>{a.description || 'Hidden achievement'}</span>
                            </span>
                            {a.global_unlock_percent != null && (
                              <span className={s.miniPct} style={{ '--rar': rarityColor(a.global_unlock_percent) || undefined }}
                                title="Players who have it">{Number(a.global_unlock_percent).toFixed(1)}%</span>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className={s.card}>
                    <div className={s.cardHead}>
                      <IconChartBar size={14} /> Last 30 days
                      <span className={s.cardHeadSpacer} />
                      <span className={s.monthTotal}>{monthSecs ? formatPlaytime(monthSecs) : 'No play'}</span>
                    </div>
                    {monthSecs ? <MonthChart sessions={sessions} onOpenDay={pickDay} /> : <p className={s.muted}>No play in the last 30 days.{game.last_played_at ? ` Last played ${timeAgo(game.last_played_at)}.` : ''}</p>}
                  </div>

                  <div className={s.card}>
                    <div className={s.cardHead}>
                      <IconHistory size={14} /> Recent sessions
                      <span className={s.cardHeadSpacer} />
                      {sessions.length > 3 && <button type="button" className={s.linkBtn} onClick={() => setTab('sessions')}>All {sessions.length}</button>}
                    </div>
                    {sessions.length === 0
                      ? <p className={s.muted}>KoZo logs one automatically the next time you play.</p>
                      : <div className={s.sessionList}>{sessions.slice(0, 3).map(x => <SessionRow key={x.id} session={x} maxDuration={maxDuration} onOpen={toggleSession} />)}</div>}
                  </div>

                  {artAppId && store !== null && (
                    <div className={`${s.card} ${s.wide}`}>
                      <div className={s.cardHead}>
                        <IconInfoCircle size={14} /> About the game
                        <span className={s.cardHeadSpacer} />
                        {store && <button type="button" className={s.linkBtn} onClick={() => setShowStore(true)}>Store details, trailers</button>}
                      </div>
                      {store === undefined ? <PanelSkeleton lines={3} /> : (
                        <div className={s.about}>
                          <div>
                            {store.description && <p className={s.aboutText}>{store.description}</p>}
                            <button type="button" className={s.ghostBtn} onClick={() => setShowStore(true)}><IconBrandSteam size={14} /> More about the game</button>
                          </div>
                          <div className={s.aboutFacts}>
                            {store.developers?.length > 0 && <div className={s.factRow}><span>Developer</span><span title={store.developers.join(', ')}>{store.developers.join(', ')}</span></div>}
                            {store.publishers?.length > 0 && <div className={s.factRow}><span>Publisher</span><span title={store.publishers.join(', ')}>{store.publishers.join(', ')}</span></div>}
                            {store.release_date && <div className={s.factRow}><span>Released</span><span>{store.release_date}</span></div>}
                            {reviews?.total > 0 && <div className={s.factRow}><span>Reviews</span><span>{reviews.label}, {Math.round((reviews.positive / reviews.total) * 100)}%</span></div>}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {shownTab === 'achievements' && (
                <>
                  {syncPrivacyError && total > 0 && (
                    <div className={s.privacyBanner}>
                      <IconAlertTriangle size={15} stroke={1.8} className={s.privacyIcon} />
                      <div>
                        {syncPrivacyError === 'profile_not_found'
                          ? 'Your Steam profile could not be read. Check your Steam account in Settings, Connections.'
                          : 'Steam won\'t return unlocks for this game over the web, usually because it isn\'t owned on your Steam account (Steam reports that as "profile is not public" either way), or because your profile\'s Game details are private. KoZo still reads unlocks from the Steam app on this PC, so this only costs you Steam\'s unlock dates.'}
                      </div>
                    </div>
                  )}

                  {total === 0 ? (
                    game.is_cracked ? (
                      <EmptyState Icon={IconTrophy} title="No achievements yet" desc="They appear here as soon as the emulator writes your first unlock to disk." />
                    ) : steamTracked ? (
                      <EmptyState Icon={IconTrophy} title="No achievements found" desc={'Run "Check achievements" from the ⋮ menu to pull this game\'s list from Steam.'} />
                    ) : (
                      <EmptyState
                        Icon={IconTrophy}
                        title="No achievements imported"
                        desc={`${launcherLabel(game.source)} unlocks can't be read automatically, but KoZo can pull the achievement list from Steam so you can tick off the ones you've earned.`}
                        action={{ label: importing ? 'Importing…' : 'Import achievements from Steam', Icon: IconDownload, onClick: handleAutoImport }}
                      />
                    )
                  ) : (
                    // Split rather than one long mixed list: what you have earned and
                    // what is left are two different questions.
                    (() => {
                      const unlockedAchs = achievements.filter(isUnlocked)
                      // Locked for you but unlocked on the shared account by someone else: their own
                      // section, so you can tick the ones you've done (a boss, a story moment).
                      const otherAchs    = achievements.filter(a => !isUnlocked(a) && others.has(a.id))
                      const lockedAchs   = achievements.filter(a => !isUnlocked(a) && !others.has(a.id))
                      const card = (a) => <AchCard key={a.id} ach={a} other={others.get(a.id)} progress={progress.get(a.id)} onClick={setSelectedAch} onQuickToggle={quickToggleAch} onGuide={(e, ach) => setGuideMenu({ x: e.clientX, y: e.clientY, ach })} />
                      const section = (label, list) => list.length > 0 && (
                        <div className={s.achSection}>
                          <div className={s.achSectionHead}>{label}<span className={s.achSectionCount}>{list.length}</span></div>
                          <div className={s.achGrid}>{list.map(card)}</div>
                        </div>
                      )
                      const persona = others.get(otherAchs[0]?.id)?.persona
                      // A game with no launcher, played a while, and not one unlock from its emulator:
                      // some emulators never save achievements (Dead Space's: nothing on the PC holds
                      // them), so say so instead of a silent 0 of 47, and let them be ticked.
                      const emuSilent = !!game.is_cracked && unlockedAchs.length === 0 && (game.total_playtime_seconds || 0) >= EMU_SILENT_SEC
                      // The ticking, for whichever section started it.
                      const picking = (scope) => claimPick && pickScope === scope
                      const pickActions = (scope, label, extra) => (
                        picking(scope) ? (
                          <span className={s.othersActions}>
                            <button type="button" className={s.othersBtn} onClick={() => setClaimPick(null)} disabled={claimBusy}>Cancel</button>
                            <button type="button" className={`${s.othersBtn} ${s.othersBtnPrimary}`} data-claim onClick={claimPicked} disabled={claimBusy || !claimPick.size}>
                              {claimBusy ? <IconLoader2 size={13} className="spin" /> : <IconCheck size={13} stroke={2.5} />} {claimPick.size ? `Add ${claimPick.size}` : 'Tick some'}
                            </button>
                          </span>
                        ) : (
                          <span className={s.othersActions}>
                            {extra}
                            <button type="button" className={`${s.othersBtn} ${s.othersBtnPrimary}`} data-claim-start onClick={() => { setPickScope(scope); setClaimPick(new Set()) }}>
                              <IconCheck size={13} stroke={2.5} /> {label}
                            </button>
                          </span>
                        )
                      )
                      const cards = (scope, list) => picking(scope)
                        ? list.map(a => <AchCard key={a.id} ach={a} onPick={togglePick} picked={claimPick.has(a.id)} />)
                        : list.map(card)
                      return <>
                        {section('Unlocked', unlockedAchs)}
                        {otherAchs.length > 0 && (
                          <div className={s.achSection} data-ach-others>
                            <div className={s.achSectionHead}>
                              Unlocked by someone else{persona ? ` on ${persona}` : ''}<span className={s.achSectionCount}>{otherAchs.length}</span>
                            </div>
                            <div className={s.othersNote}>
                              <IconUsers size={15} stroke={1.8} className={s.othersNoteIcon} />
                              <span>
                                You play this on a shared Steam account. Someone else unlocked these there before you got to them, and Steam keeps one unlock per account, so it never showed them to you. Tick the ones you've done.
                              </span>
                              {pickActions('others', 'I did these too')}
                            </div>
                            <div className={s.achGrid}>{cards('others', otherAchs)}</div>
                          </div>
                        )}
                        {(emuSilent || picking('locked')) && lockedAchs.length > 0 ? (
                          <div className={s.achSection} data-ach-silent={emuSilent ? '' : undefined} data-ach-picking={picking('locked') ? '' : undefined}>
                            <div className={s.achSectionHead}>Locked<span className={s.achSectionCount}>{lockedAchs.length}</span></div>
                            <div className={s.othersNote}>
                              <IconInfoCircle size={15} stroke={1.8} className={s.othersNoteIcon} />
                              <span>
                                {emuSilent
                                  ? `In ${formatPlaytime(game.total_playtime_seconds)} of play, this game's emulator hasn't saved a single achievement to this PC. If the game showed you some, its emulator doesn't save them, so KoZo can't see them. Tick the ones you've earned.`
                                  : 'Tick the ones you earned that the emulator never saved. They count as yours from today.'}
                              </span>
                              {pickActions('locked', 'Mark the ones I got', (
                                <button type="button" className={s.othersBtn} onClick={handleCrackFiles} disabled={crackScanning}>
                                  {crackScanning ? <IconLoader2 size={13} className="spin" /> : null} Check achievements
                                </button>
                              ))}
                            </div>
                            <div className={s.achGrid}>{cards('locked', lockedAchs)}</div>
                          </div>
                        ) : section(otherAchs.length ? 'Locked on the account too' : 'Locked', lockedAchs)}
                      </>
                    })()
                  )}
                </>
              )}

              {shownTab === 'sessions' && (
                sessions.length === 0 ? (
                  <EmptyState Icon={IconHistory} title="No sessions recorded" desc="KoZo logs one automatically the next time you play this game." />
                ) : (
                  <>
                    <div className={s.card} style={{ marginBottom: 'var(--sp-12)' }}>
                      <div className={s.cardHead}>
                        <IconChartBar size={14} /> Last 30 days
                        <span className={s.cardHeadSpacer} />
                        <span className={s.monthTotal}>{monthSecs ? formatPlaytime(monthSecs) : 'No play'}</span>
                      </div>
                      {monthSecs ? <MonthChart sessions={sessions} onOpenDay={pickDay} pickedDay={pickedSessions.length ? pickedDay : null} /> : <p className={s.muted}>No play in the last 30 days.{game.last_played_at ? ` Last played ${timeAgo(game.last_played_at)}.` : ''}</p>}
                    </div>
                    <div className={s.sessionList}>
                      {listedSessions.map(session => (
                        <React.Fragment key={session.id}>
                          <SessionRow session={session} maxDuration={maxDuration} open={openSessionId === session.id} onOpen={toggleSession} />
                          {openSessionId === session.id && <SessionDetail session={session} achievements={achievements} onOpenAchievement={setSelectedAch} />}
                        </React.Fragment>
                      ))}
                    </div>
                  </>
                )
              )}

              {shownTab === 'news' && <GameNews items={news} lastEnded={lastEnded} openId={newsOpen} />}

              {shownTab === 'about' && (
                <div className={s.aboutTab}>
                  <StoreSections details={store} reviews={reviews} cardClass={s.card} headClass={s.cardHead} />
                  {store && (
                    <button type="button" className={s.ghostBtn} onClick={() => setShowStore(true)}><IconBrandSteam size={14} /> Trailers and screenshots</button>
                  )}
                </div>
              )}

              {shownTab === 'like' && <GamesLikeGrid appId={artAppId} pageKey="gameLike" compact />}
            </div>

            {layout === 'store' && (
              <aside className={s.side}>
                <div className={s.card}>
                  <div className={s.cardHead}><IconClock size={14} /> Your stats</div>
                  <div className={s.bigStat}>
                    <span className={s.bigValue}>{game.total_playtime_seconds ? formatPlaytime(game.total_playtime_seconds) : '0m'}</span>
                    <span className={s.bigLabel}>{steamHours?.state === 'mine' ? 'counted by KoZo' : 'played in total'}</span>
                  </div>
                  {steamHours?.state === 'mine' && <div className={s.factRow} title={STEAM_HOURS_TIP} data-steam-hours><span>On Steam</span><span>{formatPlaytime(steamHours.minutes * 60)}</span></div>}
                  {total > 0 && (
                    <div className={s.ringRow} title={`${unlocked} of ${total} achievements unlocked`}>
                      <svg className={s.ring} viewBox="0 0 56 56" aria-hidden="true">
                        <circle className={s.ringTrack} cx="28" cy="28" r="24" />
                        <circle className={s.ringFill} cx="28" cy="28" r="24" strokeDasharray={RING} strokeDashoffset={RING * (1 - pct / 100)} />
                      </svg>
                      <div className={s.ringText}>
                        <b>{unlocked}/{total}</b>
                        <span>{pct}% of the achievements</span>
                      </div>
                    </div>
                  )}
                  {playthroughs.length > 1 && (() => {
                    const cur = playthroughStats(playthroughs, sessions).at(-1)
                    return <div className={s.factRow}><span>Playthrough {cur.number}</span><span>{cur.seconds ? formatPlaytime(cur.seconds) : 'Just started'}</span></div>
                  })()}
                  <div className={s.factRow}><span>Sessions</span><span>{sessions.length || 'None'}</span></div>
                  {avgSession > 0 && <div className={s.factRow}><span>Average session</span><span>{formatPlaytime(avgSession)}</span></div>}
                  <div className={s.factRow}><span>Last played</span><span>{game.last_played_at ? timeAgo(game.last_played_at) : 'Never'}</span></div>
                  {game.first_played_at && <div className={s.factRow}><span>First played</span><span>{formatDate(game.first_played_at)}</span></div>}
                </div>

                <div className={s.card}>
                  <div className={s.cardHead}><IconDeviceGamepad2 size={14} /> Game info</div>
                  <div className={s.factRow}><span>Launcher</span><span>{game.is_cracked ? 'No launcher' : launcherLabel(game.source)}</span></div>
                  <div className={s.factRow}><span>On this PC</span><span>{game.is_installed ? 'Installed' : 'Not installed'}</span></div>
                  {!!game.install_path && <div className={s.factRow}><span>Folder</span><button type="button" className={s.factBtn} onClick={handleOpenFolder} title={game.install_path}>Open folder</button></div>}
                  {artAppId && <div className={s.factRow}><span>Steam</span><button type="button" className={s.factBtn} onClick={() => window.kozo?.api?.shell?.openExternal(`https://store.steampowered.com/app/${artAppId}`)}>Store page</button></div>}
                  {game.created_at && <div className={s.factRow}><span>Added</span><span>{formatDate(game.created_at)}</span></div>}
                </div>
              </aside>
            )}
          </div>
        </div>
      </div>

      {showStore && artAppId && (
        <SteamGameModal appId={artAppId} name={game.name} art={{ hero: steamArt?.hero, hero2x: steamArt?.hero2x, capsule: steamArt?.capsule, header: steamArt?.header, header2x: steamArt?.header2x }} onClose={() => setShowStore(false)} />
      )}

      {guideMenu && (
        <ContextMenu
          x={guideMenu.x}
          y={guideMenu.y}
          onClose={() => setGuideMenu(null)}
          header={{ name: guideMenu.ach.display_name, sub: 'How to unlock it' }}
          items={guideLinks(game, guideMenu.ach).map(g => ({
            label: g.label,
            Icon: g.key === 'steam' ? IconBrandSteam : g.key === 'youtube' ? IconBrandYoutube : IconBrandGoogle,
            onClick: () => openGuide(g.url),
          }))}
        />
      )}

      {selectedAch && (
        <AchievementModal
          achievement={selectedAch}
          game={game}
          other={others.get(selectedAch.id) || null}
          progress={progress.get(selectedAch.id) || null}
          onClose={() => setSelectedAch(null)}
          onToggle={(updated) => {
            // The modal already patches unlock_id (the truth) and unlocked_at
            // (display-only, legitimately null) — take its row as-is so the two
            // surfaces can't disagree about what's unlocked.
            setAch(prev => prev.map(a => a.id === updated.id ? updated : a))
            setSelectedAch(updated)
          }}
        />
      )}

      {showEdit && (
        <EditGameModal
          game={game}
          onClose={() => setShowEdit(false)}
          onSaved={(updated) => {
            if (updated) setGame(updated)
            load()
          }}
        />
      )}

      {askReplay && (() => {
        // The first time, it can say which time this is: Sekiro played twice before KoZo, now the third.
        const first = playthroughs.length === 0
        const tracked = sessions.length > 0 || game.completion_status === 'finished'
        const next = first ? (replayNumber ?? 2) : Math.max(1, ...playthroughs.map(p => p.number)) + 1
        const earlier = first ? (tracked ? next - 2 : next - 1) : 0
        return (
          <InfoModal
            variant="info"
            title="Play it again?"
            message={`This starts playthrough ${next} of ${game.name}.`}
            lines={[
              'Your hours, sessions and achievements all stay.',
              'The game goes back to Playing, and its page shows this playthrough\'s time from now on.',
              'Finish it to earn the Finished XP again, once you\'ve played an hour of it.',
              ...(earlier > 0 ? [`${earlier === 1 ? 'Playthrough 1 is' : `Playthroughs 1 to ${earlier} are`} kept as finished before KoZo, with no hours.`] : []),
            ]}
            onClose={() => setAskReplay(false)}
            actions={[
              { label: 'Not now', variant: 'secondary', onClick: () => setAskReplay(false) },
              { label: `Start playthrough ${next}`, variant: 'primary', icon: <IconRepeat size={14} />, onClick: async () => {
                setAskReplay(false)
                const r = await window.kozo.api.games.newPlaythrough(game.id, first ? { number: next } : {})
                if (r?.ok) {
                  const undo = r.data
                  setReplayUndo({ text: `Playthrough ${undo.number} started.`, run: async () => { await window.kozo.api.games.undoPlaythrough(game.id, undo); load() } })
                  load()
                }
              } },
            ]}
          >
            {first && (
              <div className={s.ptAsk} data-replay-number="">
                <span>Which time is this?</span>
                <div className={s.ptStepper}>
                  <button type="button" aria-label="One less" disabled={next <= 2} onClick={() => setReplayNumber(Math.max(2, next - 1))}>−</button>
                  <b>{ordinal(next)}</b>
                  <button type="button" aria-label="One more" disabled={next >= 20} onClick={() => setReplayNumber(Math.min(20, next + 1))}>+</button>
                </div>
              </div>
            )}
          </InfoModal>
        )
      })()}
      <UndoBar undo={replayUndo} onDone={() => setReplayUndo(null)} />

      {showSaveManager && (
        <SaveManagerModal game={game} onClose={() => setShowSaveManager(false)} />
      )}

      {info && (
        <InfoModal
          variant={info.variant}
          title={info.title}
          message={info.message}
          lines={info.lines}
          actions={info.actions}
          onClose={() => setInfo(null)}
        >
          {info.children}
        </InfoModal>
      )}
    </div>
  )
}
