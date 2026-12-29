import React, { useState, useEffect, useRef } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import {
  IconSearch,
  IconLayoutGrid,
  IconList,
  IconCalendar,
  IconSparkles,
  IconDiscount2,
  IconCalendarEvent,
  IconFlag,
  IconChartBar,
  IconSettings, IconDeviceTv, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand,
  IconDownload, IconLoader2, IconRefresh, IconPencil, IconArrowUp, IconArrowDown, IconTrash, IconEyeOff,
  IconFolderPlus, IconFolder, IconAdjustments,
} from '@tabler/icons-react'
import HoneycombLogo from '../ui/HoneycombLogo'
import { fileUrl } from '../../lib/utils'
import { useAppearance } from '../../context/AppearanceContext'
import { sidebarRows, moveTabTo, groupNav, addGroup, renameGroup, moveGroup, removeGroup, newGroupId, GROUP_NAME_MAX, MAX_GROUPS } from '../../lib/navGroups'
import ContextMenu from '../ui/ContextMenu'
import s from './Sidebar.module.css'

function initials(name) {
  const parts = (name || '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return 'P'
  return (parts[0][0] + (parts[1]?.[0] || '')).toUpperCase()
}

// What the Update button says, from appUpdater's state (pure, so the words stay in one place).
// Null = no button: KoZo is up to date (or the check hasn't found anything).
export function updateLabel(u) {
  if (!u || !['downloading', 'ready', 'failed'].includes(u.state)) return null
  const v = u.version ? `KoZo ${u.version}` : 'The new version'
  const pct = u.state === 'downloading' && u.percent ? `${u.percent}%` : ''
  if (u.installing) return { title: 'Updating', sub: 'KoZo restarts by itself', busy: true }
  // Waiting for a game, but a click restarts now: a button that did nothing was the complaint.
  // Waiting for save work a restart would cut off (the save download, a move): no click helps.
  if (u.afterWork) return { title: 'Update waiting', sub: `Installs when KoZo is done ${u.afterWork}`, busy: true }
  if (u.afterGame) return { title: 'Restart anyway', sub: `Waiting for ${u.waitingFor || 'your game'} to close` }
  if (u.installFailed) return { title: 'Update now', sub: "Couldn't restart. Try again" }
  if (u.state === 'ready') return { title: 'Update now', sub: `${v} is ready` }
  if (u.state === 'failed') return { title: 'Update KoZo', sub: 'Download stopped. Try again' }
  if (u.wanted) return { title: 'Updating', sub: pct ? `Downloading ${pct}` : 'Downloading', busy: true, percent: u.percent || 0 }
  return { title: u.version ? `Update to ${u.version}` : 'Update KoZo', sub: pct ? `Downloading ${pct}` : 'Downloading', percent: u.percent || 0 }
}

// Shown only when a newer KoZo exists. One click updates: restart now when it's downloaded,
// or the moment the download is done (after the game, if one is running).
function UpdateButton() {
  const [u, setU] = useState(null)
  useEffect(() => {
    const api = window.kozo?.api?.app
    if (!api) return
    let alive = true
    api.updateState?.().then(r => { if (alive && r?.ok) setU(r.data) })
    const off = window.kozo.events.onAppUpdate?.((st) => setU(st))
    return () => { alive = false; off?.() }
  }, [])
  const label = updateLabel(u)
  if (!label) return null
  const Icon = label.busy ? IconLoader2 : u.state === 'ready' ? IconRefresh : IconDownload
  return (
    <button
      type="button"
      data-gpnav=""
      data-update-btn={u.state}
      className={`${s.updateBtn} ${u.state === 'ready' ? s.updateReady : ''}`}
      title={`${label.title}: ${label.sub}`}
      onClick={() => { if (!u.installing && !u.afterWork) window.kozo.api.app.installUpdate?.({ force: !!u.afterGame }) }}
    >
      <span className={s.updateIcon}><Icon size={16} stroke={1.9} className={label.busy ? 'spin' : undefined} /></span>
      <span className={s.updateText}>
        <span className={s.updateTitle}>{label.title}</span>
        <span className={s.updateSub}>{label.sub}</span>
      </span>
      {u.state === 'downloading' && <span className={s.updateBar} style={{ width: `${Math.max(3, u.percent || 0)}%` }} />}
    </button>
  )
}

export const NAV_ITEMS = [
  { path: '/',              label: 'Library',      Icon: IconLayoutGrid },
  { path: '/game-list',     label: 'Game List',    Icon: IconList },
  { path: '/plan',          label: 'Play Plan',    Icon: IconCalendarEvent },
  { path: '/finished',      label: 'Finished',     Icon: IconFlag },
  { path: '/upcoming',      label: 'Upcoming',     Icon: IconCalendar },
  { path: '/like',          label: 'Games like',   Icon: IconSparkles },
  { path: '/deals',         label: 'Discounts',    Icon: IconDiscount2 },
  // Statistics, Sessions and Achievements live together under Activity.
  { path: '/activity',      label: 'Activity',     Icon: IconChartBar },
]

// A title over each group's first tab. The groups (PLAY, DISCOVER and any the user adds) and
// which tab is in which come from Settings > Layout or this sidebar's right-click menu
// (lib/navGroups.js), so the titles stay with any order.

// A group's title being renamed in place: Enter or leaving it saves, Escape cancels.
function GroupNameInput({ name, onDone }) {
  const ref = useRef(null)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  return (
    <input
      ref={ref}
      className={s.groupInput}
      defaultValue={name}
      maxLength={GROUP_NAME_MAX}
      aria-label="Group name"
      data-sidebar-group-input=""
      onKeyDown={e => {
        if (e.key === 'Enter') { e.preventDefault(); onDone(e.currentTarget.value) }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onDone(null) }
      }}
      onBlur={e => onDone(e.currentTarget.value)}
    />
  )
}

function formatSessionTime(startedAt, idleSeconds = 0) {
  // Show real played time = wall time minus AFK idle, so the counter reflects
  // what actually gets credited (and visibly stops climbing while you're away).
  const diff = Math.max(0, Math.floor((Date.now() - new Date(startedAt)) / 1000) - (idleSeconds || 0))
  const h = Math.floor(diff / 3600)
  const m = Math.floor((diff % 3600) / 60)
  const sec = diff % 60
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
  return `${m}:${String(sec).padStart(2, '0')}`
}

// The Now Playing timer ticks on its own, so only these few characters redraw each second
// instead of the whole sidebar. Every second while the window is in front, nothing while
// it's hidden or behind a game (html[data-inactive], App.jsx), and still while away.
function LiveElapsed({ startedAt, idleSeconds, idle }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (idle) return
    const id = setInterval(() => {
      if (!document.documentElement.hasAttribute('data-inactive')) setTick(t => t + 1)
    }, 1000)
    return () => clearInterval(id)
  }, [idle, startedAt])
  return formatSessionTime(startedAt, idleSeconds)
}

export default function Sidebar() {
  // Tab order and hidden tabs come from Settings → Appearance.
  const { prefs, setPrefs } = useAppearance()
  const navigate = useNavigate()
  const groups = prefs.navGroups
  const navItems = sidebarRows(prefs.nav, groups, NAV_ITEMS)
  const rail = prefs.sidebar === 'rail'
  // Right-click on a tab or a group title: { x, y, path?, group }.
  const [menu, setMenu] = useState(null)
  const [renaming, setRenaming] = useState(null)   // a group id
  const editSidebar = () => navigate('/settings?tab=layout')
  function finishRename(id, value) {
    setRenaming(null)
    if (value != null) setPrefs(p => ({ ...p, navGroups: renameGroup(p.navGroups, id, value) }))
  }
  function menuItems() {
    if (!menu) return []
    const g = groups.find(x => x.id === menu.group)
    const gi = groups.findIndex(x => x.id === menu.group)
    const others = groups.filter(x => x.id !== menu.group)
    const edit = { label: 'Edit the sidebar…', Icon: IconAdjustments, onClick: editSidebar }
    if (menu.path) {
      const item = NAV_ITEMS.find(i => i.path === menu.path)
      const moveTo = (id) => setPrefs(p => {
        const count = groupNav(p.nav, p.navGroups).filter(n => n.group === id).length
        return { ...p, nav: moveTabTo(p.nav, p.navGroups, menu.path, id, count) }
      })
      return [
        { section: item?.label || 'Tab' },
        { label: 'Move to', Icon: IconFolder, sub: [
          ...others.map(x => ({ label: x.name, onClick: () => moveTo(x.id) })),
          groups.length < MAX_GROUPS && { label: 'A new group', Icon: IconFolderPlus, onClick: () => {
            const id = newGroupId()
            setPrefs(p => {
              const r = addGroup(p.navGroups, '', id)
              return r.id ? { ...p, navGroups: r.groups, nav: moveTabTo(p.nav, r.groups, menu.path, r.id, 0) } : p
            })
            if (!rail) setRenaming(id)
            else editSidebar()
          } },
        ] },
        menu.path !== '/' && { label: `Hide ${item?.label || 'this tab'}`, Icon: IconEyeOff, onClick: () => setPrefs(p => ({ ...p, nav: p.nav.map(n => (n.path === menu.path ? { ...n, hidden: true } : n)) })) },
        { divider: true },
        g && !rail && { label: `Rename ${g.name}`, Icon: IconPencil, onClick: () => setRenaming(g.id) },
        edit,
      ]
    }
    if (!g) return [edit]
    return [
      { section: g.name },
      !rail && { label: 'Rename', Icon: IconPencil, onClick: () => setRenaming(g.id) },
      { label: 'Move up', Icon: IconArrowUp, disabled: gi === 0, onClick: () => setPrefs(p => ({ ...p, navGroups: moveGroup(p.navGroups, g.id, -1) })) },
      { label: 'Move down', Icon: IconArrowDown, disabled: gi === groups.length - 1, onClick: () => setPrefs(p => ({ ...p, navGroups: moveGroup(p.navGroups, g.id, 1) })) },
      groups.length > 1 && { label: 'Remove this group', Icon: IconTrash, danger: true,
        confirm: `Remove? Its tabs go to ${(groups[gi - 1] || groups[gi + 1]).name}`,
        onClick: () => setPrefs(p => { const r = removeGroup(p.nav, p.navGroups, g.id); return { ...p, nav: r.nav, navGroups: r.groups } }) },
      { divider: true },
      edit,
    ]
  }
  const [activeSession, setActiveSession] = useState(null)
  const [profile, setProfile] = useState({ name: 'Player', avatar: '' })
  // Tracked games released but not yet acknowledged → badge on "Upcoming".
  const [newReleases, setNewReleases] = useState(0)
  useEffect(() => {
    let alive = true
    window.kozo?.api?.releases?.unseen?.().then(res => { if (alive && res?.ok) setNewReleases((res.data || []).length) })
    const off = window.kozo?.events?.onReleasesChanged?.((list) => setNewReleases((list || []).length))
    return () => { alive = false; off?.() }
  }, [])
  // Game List games newly on sale and price alerts reached (services/deals.js) → badge on
  // "Discounts". Its tooltip names them: the maker saw "a number on the discount but I don't
  // know what game for".
  const [newDeals, setNewDeals] = useState(0)
  const [dealNames, setDealNames] = useState(null)
  useEffect(() => {
    let alive = true
    const load = () => window.kozo?.api?.deals?.unseenDetails?.().then(res => {
      if (!alive || !res?.ok) return
      setNewDeals(res.data.count || 0)
      setDealNames(res.data)
    })
    load()
    const off = window.kozo?.events?.onDealsChanged?.((n) => { setNewDeals(Number(n) || 0); load() })
    return () => { alive = false; off?.() }
  }, [])
  const dealsTitle = (() => {
    const list = (arr) => arr.slice(0, 6).map(g => g.name).join(', ') + (arr.length > 6 ? ` and ${arr.length - 6} more` : '')
    const parts = []
    if (dealNames?.reached?.length) parts.push(`At your price: ${list(dealNames.reached)}`)
    if (dealNames?.sales?.length) parts.push(`New on sale from your Game List: ${list(dealNames.sales)}`)
    return parts.join('\n') || `${newDeals} new on Discounts`
  })()
  const [xp, setXp] = useState(null)
  const location = useLocation()

  // Live level progress on the profile chip. Levelling takes tens of hours at
  // higher levels, so the level-up toast alone made the whole XP system feel
  // dead between celebrations — this keeps progress visible all the time.
  //
  // NOTE: the XP-moving events (session:ended, game:updated) are already
  // subscribed by the session effect below, so the refresh is triggered FROM
  // that effect via this ref rather than duplicating the subscriptions.
  const refreshXp = useRef(() => {})
  useEffect(() => {
    let cancelled = false
    const run = async () => {
      const res = await window.kozo?.api?.stats?.xp?.()
      if (!cancelled && res?.ok) setXp(res.data)
    }
    refreshXp.current = run
    run()
    window.addEventListener('kozo:profile-updated', run)
    return () => {
      cancelled = true
      refreshXp.current = () => {}
      window.removeEventListener('kozo:profile-updated', run)
    }
  }, [])

  // Load the profile chip (name + avatar) and refresh when the Profile page saves.
  useEffect(() => {
    let cancelled = false
    async function refresh() {
      if (!window.kozo?.api?.settings) return
      const res = await window.kozo.api.settings.getAll()
      if (cancelled || !res?.ok) return
      setProfile({
        name: res.data?.profile_name || 'Player',
        avatar: res.data?.profile_avatar_path || '',
        bust: Date.now(),
      })
    }
    refresh()
    window.addEventListener('kozo:profile-updated', refresh)
    return () => { cancelled = true; window.removeEventListener('kozo:profile-updated', refresh) }
  }, [])

  // Refresh active session from the source of truth: the watcher's
  // in-memory active-session map exposed via IPC. We do this on mount, on
  // every session event, and whenever the window becomes visible again — that
  // last one is a safety net for drift while hidden (e.g. a game removed
  // mid-session) without running a poll every 15s forever, hidden or not.
  useEffect(() => {
    if (!window.kozo?.api?.sessions?.active) return
    let cancelled = false
    async function refresh() {
      const res = await window.kozo.api.sessions.active()
      if (cancelled) return
      const first = res?.ok ? (res.data?.[0] ?? null) : null
      setActiveSession(first || null)
      refreshXp.current()   // same events move XP — see refreshXp above
    }
    refresh()
    const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
    document.addEventListener('visibilitychange', onVisible)
    const offs = []
    if (window.kozo?.events) {
      offs.push(
        window.kozo.events.onSessionStarted(() => refresh()),
        window.kozo.events.onSessionEnded(() => refresh()),
        // A session too short to keep ends with this event, not session:ended.
        window.kozo.events.onSessionDiscarded?.(() => refresh()),
        window.kozo.events.onGameUpdated(() => refresh()),
        // Optimistic "Now Playing" — appears ~one poll after launch.
        window.kozo.events.onSessionDetected?.(() => refresh()),
        window.kozo.events.onSessionUndetected?.(() => refresh()),
        // Live AFK transitions: flip the card to "Away" the instant it happens.
        window.kozo.events.onSessionIdle?.(({ gameId, idle, idle_seconds }) => {
          setActiveSession(prev =>
            prev && prev.gameId === gameId ? { ...prev, idle, idle_seconds } : prev)
        }),
      )
    }
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', onVisible)
      for (const off of offs) off?.()
    }
  }, [])


  // The running game's art for the Now Playing card.
  const [playingArt, setPlayingArt] = useState(null)
  useEffect(() => {
    const id = activeSession?.gameId
    if (!id) { setPlayingArt(null); return }
    let alive = true
    window.kozo?.api?.games?.get?.(id).then(r => {
      const g = r?.ok ? r.data : null
      if (!alive || !g) return
      setPlayingArt(g.hero_local_path ? fileUrl(g.hero_local_path, g.banner_rev) : g.banner_local_path ? fileUrl(g.banner_local_path, g.banner_rev) : g.banner_url || null)
    })
    return () => { alive = false }
  }, [activeSession?.gameId])

  return (
    <aside className={`${s.sidebar} ${rail ? s.rail : ''}`}>
     <div className={s.panel}>
      {/* Logo */}
      <div className={s.logoArea}>
        <HoneycombLogo size={28} />
        <div className={s.logoText}>
          <span className={s.appName}>KoZo</span>
        </div>
        {/* Full and slim sidebar, one click. The only place for it. */}
        <button
          type="button"
          className={s.collapseBtn}
          onClick={() => setPrefs({ sidebar: rail ? 'full' : 'rail' })}
          title={rail ? 'Show the full sidebar' : 'Make the sidebar slim'}
          aria-label={rail ? 'Show the full sidebar' : 'Make the sidebar slim'}
        >
          {rail ? <IconLayoutSidebarLeftExpand size={17} stroke={1.7} /> : <IconLayoutSidebarLeftCollapse size={17} stroke={1.7} />}
        </button>
      </div>

      {/* Quick search (components/layout/QuickSearch.jsx), also Ctrl+K anywhere. */}
      <button
        type="button"
        className={s.searchBtn}
        data-gpnav=""
        data-quick-search-btn=""
        title="Search your games, Game List, pages and Steam (Ctrl+K)"
        aria-label="Search everything"
        onClick={() => window.dispatchEvent(new CustomEvent('kozo:quick-search'))}
      >
        <IconSearch size={15} stroke={1.8} />
        <span className={s.searchText}>Search</span>
        <kbd className={s.searchKbd}>Ctrl K</kbd>
      </button>

      {/* Navigation */}
      <nav className={s.nav}>
        {navItems.map(({ path, label, Icon, head, group }) => (
          <React.Fragment key={path}>
            {head != null && (renaming === group && !rail
              ? <GroupNameInput name={head} onDone={(v) => finishRename(group, v)} />
              : <div className={s.groupHead} data-sidebar-group={group} title={rail ? head : 'Right-click to rename or move this group'}
                  onContextMenu={e => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, group }) }}
                  onDoubleClick={() => !rail && setRenaming(group)}>{head}</div>)}
            <NavLink
              onContextMenu={e => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, path, group }) }}
              // With something new on Discounts, straight to My games, where it is.
              to={path === '/deals' && newDeals > 0 ? '/deals?tab=mine' : path}
              end={path === '/'}
              data-gpnav=""
              data-tour={`nav-${path === '/' ? 'library' : path.slice(1)}`}
              title={rail ? label : undefined}
              className={({ isActive }) => `${s.navItem} ${isActive ? s.navItemActive : ''}`}
            >
              <span className={s.navIcon}>
                <Icon size={17} stroke={1.7} />
              </span>
              <span className={s.navLabel}>{label}</span>
              {path === '/upcoming' && newReleases > 0 && (
                <span className={s.navBadge} title={`${newReleases} tracked game${newReleases !== 1 ? 's' : ''} just released`}>{newReleases}</span>
              )}
              {path === '/deals' && newDeals > 0 && (
                <span className={s.navBadge} title={dealsTitle}>{newDeals}</span>
              )}
            </NavLink>
          </React.Fragment>
        ))}
      </nav>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems()} onClose={() => setMenu(null)} />}

      {/* Bottom */}
      <div className={s.bottomArea}>
        <UpdateButton />
        {activeSession && (
          <NavLink
            to={`/game/${activeSession.gameId}`}
            data-gpnav=""
            title={activeSession.game_name}
            className={`${s.nowPlaying} ${activeSession.idle ? s.nowPlayingIdle : ''}`}
          >
            {playingArt && <img className={s.nowPlayingArt} src={playingArt} alt="" />}
            <span className={s.nowPlayingShade} />
            <span className={s.nowPlayingBody}>
              <span className={s.nowPlayingHeader}>
                <span className={`${s.liveDot} ${activeSession.idle ? s.liveDotIdle : ''}`} />
                <span className={s.navLabel}>{activeSession.idle ? 'Away, paused' : activeSession.pending ? 'Starting' : 'Now playing'}</span>
              </span>
              <span className={s.nowPlayingName}>{activeSession.game_name}</span>
              <span className={s.nowPlayingElapsed}>
                <LiveElapsed startedAt={activeSession.started_at} idleSeconds={activeSession.idle_seconds} idle={!!activeSession.idle} />
              </span>
            </span>
          </NavLink>
        )}

        <NavLink
          to="/profile"
          data-gpnav=""
          data-tour="nav-profile"
          className={({ isActive }) => `${s.profileChip} ${isActive ? s.profileChipActive : ''}`}
        >
          {/* The ring around the avatar is the progress to the next level. */}
          <span className={s.avatarRing} style={{ '--xp': `${xp?.progress ?? 0}%` }}
            title={xp ? `${xp.toNextLevel.toLocaleString()} XP to level ${xp.level + 1}` : undefined}>
            <span className={s.profileAvatar}>
              {profile.avatar
                ? <img src={fileUrl(profile.avatar, profile.bust)} alt="" onError={e => { e.target.style.display = 'none' }} />
                : <span className={s.profileInitials}>{initials(profile.name)}</span>}
            </span>
            {xp && <span className={s.levelBadge}>{xp.level}</span>}
          </span>
          <span className={s.profileMeta}>
            <span className={s.profileName} title={profile.name}>{profile.name}</span>
            <span className={s.profileTier}>{xp ? `${xp.tier} · ${Math.round(xp.progress)}%` : 'View profile'}</span>
          </span>
        </NavLink>

        <div className={s.footRow}>
          <NavLink
            to="/big"
            data-gpnav=""
            className={s.footBtn}
            title="Big Picture: full screen for the TV and the controller (or hold the controller shortcut from Settings > Shortcuts)"
          >
            <IconDeviceTv size={17} stroke={1.7} />
            <span className={s.navLabel}>Big Picture</span>
          </NavLink>
          <NavLink
            to="/settings"
            data-gpnav=""
            data-tour="nav-settings"
            title="Settings"
            className={({ isActive }) => `${s.footBtn} ${s.footIcon} ${isActive ? s.footBtnActive : ''}`}
          >
            <IconSettings size={17} stroke={1.7} />
          </NavLink>
        </div>
      </div>
     </div>
    </aside>
  )
}
