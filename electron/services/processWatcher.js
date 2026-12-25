const { BrowserWindow, powerMonitor } = require('electron')
const EventEmitter = require('events')
const { execFile } = require('child_process')
const { promisify } = require('util')
const execFileP = promisify(execFile)
const logger = require('../logger')
const sessionsQ = require('../db/queries/sessions')
const gamesQ    = require('../db/queries/games')
const settingsQ = require('../db/queries/settings')

const emitter = new EventEmitter()

const POLL_MS              = 5000
const ORPHAN_CAP_MS        = 4 * 60 * 60 * 1000
const SLEEP_GAP_MS         = 5 * 60 * 1000
// How often the in-session heartbeat persists games.last_played_at (each write
// fsyncs SQLite — see heartbeatSession for why this isn't every tick).
const HEARTBEAT_WRITE_MS   = 30 * 1000
// How long lightTick() may reuse a cached games row for the heartbeat.
const GAME_ROW_TTL_MS      = 60 * 1000

// How often to check for new unlocks while a game is running. No longer user-
// configurable — we just poll fast (30s). Cracked games are also caught instantly
// by the live file-watcher; Steam's Web API caches a fresh unlock ~1–2 min on its
// own servers, which is the only delay we can't beat. This poll + the on-launch
// and session-end syncs surface unlocks as soon as they're available.
// In-session Steam poll cadence. Steam's GetPlayerAchievements Web API caches a
// freshly-unlocked achievement server-side for a while, so the only lever we have
// is to poll often and grab it the instant the cache exposes it. 10s (vs the old
// 30s) cuts the worst-case in-app lag by ~20s; the GET is cheap (one request) and
// well under Steam's rate limits even with several games running.
const ACHIEVEMENT_SYNC_MS = 10 * 1000
// When the Steam app's local stats file for the game is being watched, unlocks
// already arrive instantly from disk, so the Web API is only a slow backstop
// (360 requests an hour per game was pure waste in that case).
const ACHIEVEMENT_SYNC_LOCAL_MS = 60 * 1000
function getAchievementSyncMs(gameId) {
  try { if (require('./steamStatsWatcher').isWatching(gameId)) return ACHIEVEMENT_SYNC_LOCAL_MS } catch {}
  return ACHIEVEMENT_SYNC_MS
}

// Runs both unlock sources for one game: Steam Web API + local crack files.
// Crack files update instantly on unlock via crackWatcher's own live chokidar
// watcher (started alongside the session — see watchGame), and crackWatcher
// also runs its own slower safety-net rescan (scanActiveSessions). So the
// crack-file half of THIS function — a synchronous fs.existsSync/readFileSync
// pass over every candidate path — only needs to run on one-off events (session
// start/end), not on the hot 10s heartbeat cadence too; doing it there on top
// of crackWatcher's own timer was pure redundant disk I/O on a hot path.
// `skipCrackScan` lets the periodic heartbeat caller opt out of that half
// while still polling Steam's Web API every 10s (network-only, no sync fs
// calls, worth keeping fast — see achievement sync docs for why).
// Reasons that will NOT resolve themselves by polling again in 10 seconds:
// the profile is private, the Steam ID is wrong, or the game genuinely has no
// achievement stats. Before this, a private profile meant six failing HTTPS
// requests a minute for the entire session, forever — noise in the log and
// pointless wakeups on the one cadence that must stay quiet. Once a game hits
// one of these, its periodic poll is parked for the rest of the session; the
// session-end sync still runs once (that's where a fixed setting is noticed).
const PERMANENT_SYNC_REASONS = new Set([
  'private', 'private_profile', 'profile_not_found', 'invalid_key',
  'no_stats_for_game', 'no_steam_id', 'no_steam_app_id', 'foreign_launcher', 'no_launcher',
])
const syncParked = new Map()   // gameId → reason

function runAchievementSync(gameId, gameName, opts = {}) {
  const { skipCrackScan = false } = opts
  const parked = syncParked.get(gameId)
  setImmediate(async () => {
    if (!parked) try {
      const { syncPlayerUnlocks } = require('./achievementSync')
      const r = await syncPlayerUnlocks(gameId)
      if (r?.added > 0) logger.info(`achievement sync: +${r.added} Steam unlock(s) for "${gameName}"`)
      else if (r?.reason && PERMANENT_SYNC_REASONS.has(r.reason)) {
        syncParked.set(gameId, r.reason)
        logger.info(`achievement sync (Steam) parked for "${gameName}" this session: ${r.reason}`)
      } else if (r?.reason) logger.debug(`achievement sync (Steam) "${gameName}": ${r.reason}`)
    } catch (e) {
      logger.warn(`achievement sync (Steam) failed for "${gameName}"`, { message: e.message })
    }
    if (skipCrackScan) return
    try {
      const { scanGameForCrackAchievements } = require('./crackWatcher')
      const r = await scanGameForCrackAchievements(gameId)
      if (r?.added > 0) logger.info(`achievement sync: +${r.added} crack unlock(s) for "${gameName}"`)
    } catch (e) {
      logger.warn(`achievement sync (crack) failed for "${gameName}"`, { message: e.message })
    }
  })
}

// Idle/AFK pause: if the OS reports no input for this many seconds, the time is
// not counted as playtime. 0 = disabled. Setting is in MINUTES.
function getIdlePauseSec() {
  try {
    const min = parseInt(settingsQ.getSetting('idle_pause_min'))
    if (Number.isFinite(min) && min > 0) return min * 60
  } catch {}
  return 0  // disabled by default
}

// Stop counting once the game has been in the background this long (seconds).
// 0 = keep counting. Short switches still count: see foregroundProbe.awaySeconds.
const DEFAULT_AWAY_PAUSE_SEC = 60
function getAwayPauseSec() {
  try {
    const sec = parseInt(settingsQ.getSetting('away_pause_sec'))
    if (Number.isFinite(sec) && sec >= 0) return sec
  } catch {}
  return DEFAULT_AWAY_PAUSE_SEC
}

// Settings > Tracking > Break reminder, in seconds. 0 = off.
function getBreakReminderSec() {
  try {
    const min = parseInt(settingsQ.getSetting('break_reminder_min'))
    if (Number.isFinite(min) && min > 0) return min * 60
  } catch {}
  return 0
}

// Games that have been the front window on this PC. A game KoZo has never matched
// doesn't pause (see foregroundProbe.awaySeconds), and this memory has to outlive a
// KoZo restart: restarted while you were in another app, it kept counting until
// you went back to the game. The setting only ever grows, one write per game.
let frontSeenGames = null
function frontSeenSet() {
  if (!frontSeenGames) {
    try { frontSeenGames = new Set(JSON.parse(settingsQ.getSetting('front_seen_games') || '[]')) }
    catch { frontSeenGames = new Set() }
  }
  return frontSeenGames
}

// Controller tracking is implied by AFK being enabled: there's no separate setting.
// Windows doesn't report gamepad input to the OS idle timer, so desktopProbe.js
// watches the gamepad too, and controller-only play isn't mistaken for being away.
function controllerTrackingOn() {
  return getIdlePauseSec() > 0
}

// Effective idle seconds = time since the most recent input from ANY tracked
// source. Always counts keyboard/mouse; also counts the gamepad when controller
// tracking is on and the probe is running (otherwise the controller is ignored).
function effectiveIdleSeconds() {
  let idle = powerMonitor.getSystemIdleTime()
  if (controllerTrackingOn()) {
    const ctrlIdle = require('./controllerInput').msSinceInput() / 1000
    idle = Math.min(idle, ctrlIdle)
  }
  return idle
}

// gameId → last achievement sync timestamp
const midSessionSyncAt = new Map()

// gameId → last in-session XP check timestamp. Playtime XP accrues while
// playing (computeXp counts live session seconds), so checking every few
// minutes lets the level-up toast pop DURING the session instead of only
// at session end.
const xpCheckAt = new Map()
const XP_CHECK_MS = 5 * 60_000

let pollTimer       = null
let lastTickAt      = Date.now()
let paused          = false

// gameId → { ticks, firstSeen }
const detectionBuffer = new Map()
// gameId → enriched session row, with `last_seen_at` (ms epoch) updated every tick
const activeSessions  = new Map()
// gameId → { game_name, started_at } for games whose process was just detected
// but whose session hasn't officially started yet (still inside the sensitivity
// window). Surfaced as an optimistic "Now Playing" so the indicator appears ~one
// poll after launch instead of waiting the full sensitivity delay.
const detectingGames  = new Map()

// exe_name collisions (two library rows sharing "game.exe") are warned once
// per exe per app run, not once per 5s tick.
const exeConflictWarned = new Set()

// ── Unknown process detection (game not in library) ──────────────────────────
// exe_name → { count, firstSeen }
const unknownExeBuffer = new Map()
// exe names we've already evaluated this session (avoid re-checking)
const evaluatedExes = new Set()

// Quick reject — these are NEVER games. Saves expensive PowerShell path lookups.
const HARD_DENY = new Set([
  'svchost.exe','csrss.exe','winlogon.exe','dwm.exe','lsass.exe','services.exe',
  'smss.exe','wininit.exe','explorer.exe','taskhostw.exe','runtimebroker.exe',
  'sihost.exe','ctfmon.exe','dllhost.exe','conhost.exe','fontdrvhost.exe',
  'audiodg.exe','spoolsv.exe','searchindexer.exe','searchhost.exe',
  'msmpeng.exe','wuauclt.exe','msiexec.exe','regsvr32.exe','rundll32.exe',
  'system','registry','memory compression','idle',
  // Windows starts these for a permission prompt or a crash, so they turn up right after Play.
  'smartscreen.exe','consent.exe','werfault.exe','applicationframehost.exe',
  'shellexperiencehost.exe','startmenuexperiencehost.exe','textinputhost.exe','lockapp.exe',
  'securityhealthservice.exe','securityhealthsystray.exe','wmiprvse.exe','backgroundtaskhost.exe',
  'systemsettings.exe','taskmgr.exe',
  'powershell.exe','pwsh.exe','cmd.exe','bash.exe','wsl.exe',
  'chrome.exe','msedge.exe','firefox.exe','opera.exe','brave.exe',
  'code.exe','cursor.exe','node.exe','electron.exe','claude.exe',
  'kozo.exe',
  // Unity / Unreal engine crash handlers and helpers
  'unitycrashhandler.exe','unitycrashhandler64.exe',
  'crashreportclient.exe','crashreporterclient.exe',
  // Anti-cheat services (run alongside games, not the game)
  'easyanticheat.exe','easyanticheat_eos.exe',
  'beservice.exe','beservice_x64.exe',
  // Wallpaper Engine (lives in steamapps\common but is not a game)
  'wallpaper32.exe','wallpaper64.exe','ui32.exe','ui64.exe',
  'webwallpaper32.exe','webwallpaper64.exe','wallpaperservice32_c.exe',
  // Store launcher helpers
  'epicwebhelper.exe','originclientservice.exe','origincrashdump.exe',
  'gameoverlayrenderer.exe','gameoverlayrenderer64.exe','gameoverlayui.exe',
  'steamwebhelper.exe','steam_monitor.exe',
  // Other non-game processes that live in game folders
  'vcredist_x64.exe','vcredist_x86.exe','vc_redist.x64.exe','vc_redist.x86.exe',
  'dotnetfx.exe','dotnet.exe','directx_jun2010_redist.exe',
  'physxextensions.exe',
])

// Folder patterns that strongly indicate a game install location.
// Path comparison is case-insensitive with normalised separators.
const GAME_PATH_HINTS = [
  '\\steamapps\\common\\',
  '\\steamlibrary\\',
  '\\epic games\\',
  '\\gog galaxy\\games\\',
  '\\gog games\\',
  '\\ea games\\', '\\ea desktop\\',
  '\\ubisoft\\games\\', '\\ubisoft game launcher\\games\\',
  '\\xboxgames\\',
  '\\amazon games\\',
  '\\battle.net\\',
  '\\rockstar games\\',
  '\\bethesda.net launcher\\games\\',
  '\\riot games\\',
  '\\my games\\',
]

// Paths that DEFINITELY aren't games even if some other hint matches.
const NON_GAME_PATH_HINTS = [
  '\\wallpaper_engine\\',
  '\\windows\\', '\\system32\\', '\\syswow64\\',
  '\\windowsapps\\', '\\microsoft\\edge', '\\microsoft\\onedrive',
  '\\common files\\',
  '\\appdata\\local\\microsoft\\',
  '\\appdata\\local\\programs\\microsoft',
  '\\appdata\\local\\programs\\python',
  '\\appdata\\local\\programs\\cursor',
  '\\appdata\\local\\anthropic',
  '\\nvidia corporation\\', '\\program files\\nvidia',
  '\\program files\\common files\\',
  '\\drivers\\', '\\amd\\catalyst\\', '\\intel\\driver',
  '\\realtek\\', '\\dell\\', '\\hp\\', '\\asus\\', '\\lenovo\\',
  '\\python', '\\miniconda', '\\anaconda',
  '\\steam\\bin\\', '\\steam.exe',  // the launcher itself
]

// Windows, drivers, editors: never a game, whatever the file loads.
function isNonGamePath(exePath) {
  const p = String(exePath || '').toLowerCase().replace(/\//g, '\\')
  return NON_GAME_PATH_HINTS.some(s => p.includes(s))
}

function looksLikeGamePath(exePath) {
  if (!exePath || typeof exePath !== 'string') return false
  const p = exePath.toLowerCase().replace(/\//g, '\\')

  if (NON_GAME_PATH_HINTS.some(s => p.includes(s))) return false
  if (GAME_PATH_HINTS.some(s => p.includes(s))) return true

  // Also accept a path component literally called "Games" / "Game" / "GameLibrary"
  const parts = p.split('\\')
  if (parts.includes('games') || parts.includes('gamelibrary')) return true

  return false
}

// Look up the executable paths of running processes by name — batched, one
// PowerShell spawn resolves every never-before-seen exe name in a single
// tick instead of one spawn per exe. Spawning a process is the expensive part
// (see the fastlist.exe comment above lightTick); doing it once per candidate
// name, sequentially, could mean a dozen spawns back to back right after a
// game's launcher/helper processes all start up at once.
const pathCache = new Map()  // exe_lower → path (only positives cached forever)
async function getProcessPathsBatch(exeNames) {
  const results = new Map()  // exe_lower (with .exe) → path
  if (!exeNames.length) return results
  // The names go in as data (an environment variable, split on '|', which no file name
  // holds), never pasted into the command: a name with a quote, curly ones included,
  // could otherwise run a command.
  const names = exeNames.map(n => n.replace(/\.exe$/i, '')).filter(n => n && !n.includes('|'))
  if (!names.length) return results
  // Split with .Split, not -split '\\|': written with one backslash in this template, the text
  // reached PowerShell as '|', an empty pattern, and every lookup failed from 1.16.2 to 1.16.4,
  // so no forgotten game was ever noticed. A name that has closed since isn't a failure (exit 0);
  // a command that can't run is (exit 2).
  const ps = "try { Get-Process -Name $env:KOZO_NAMES.Split('|') -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object Name,Path | ConvertTo-Json -Compress; exit 0 } catch { exit 2 }"
  try {
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 5000, windowsHide: true, maxBuffer: 512 * 1024, env: { ...process.env, KOZO_NAMES: names.join('|') } })
    const raw = stdout.trim()
    if (!raw) return results
    let arr = JSON.parse(raw)
    if (!Array.isArray(arr)) arr = [arr]
    for (const item of arr) {
      const key = `${(item.Name || '').toLowerCase()}.exe`
      if (item.Path && !results.has(key)) {
        results.set(key, item.Path)
        pathCache.set(key, item.Path)
      }
    }
  } catch {
    // Distinguish "lookup FAILED" (timeout, AV interference, truncated output)
    // from "these processes have no path": the caller must not treat a failed
    // batch as an authoritative no-path answer, or a transient hiccup
    // permanently blacklists a real game from unknown-exe detection.
    return null
  }
  return results
}

// evaluatedExes persistence — without this, every app restart re-evaluates
// (and re-spawns PowerShell for) every non-game exe already running on the
// machine, all over again. Loaded once in start(), saved debounced whenever
// new entries are added.
// v2: the first list (`pw_evaluated_exes`) also held games that were offered once or sat outside
// a known games folder, so everything is looked at once more.
const EVALUATED_EXES_SETTING = 'pw_evaluated_exes_v2'
// Looked at, but only for this run: a name many games share, and a file inside a Library game's
// folder. Dropped when the program closes, so its next start is looked at again.
const evaluatedThisRun = new Set()
// Windows gave no path for these (a game run as administrator, a service). The desktop probe can
// say it once one of them is the app in front.
const noPathExes = new Set()
let saveEvaluatedTimer = null
function loadEvaluatedExes() {
  try {
    const raw = settingsQ.getSetting(EVALUATED_EXES_SETTING)
    if (raw) for (const name of JSON.parse(raw)) evaluatedExes.add(name)
    else require('../db/database').getDb().prepare("DELETE FROM settings WHERE key = 'pw_evaluated_exes'").run()
  } catch {}
}
function scheduleSaveEvaluatedExes() {
  if (saveEvaluatedTimer) return
  saveEvaluatedTimer = setTimeout(() => {
    saveEvaluatedTimer = null
    try { settingsQ.setSetting(EVALUATED_EXES_SETTING, JSON.stringify([...evaluatedExes])) } catch {}
  }, 5000)
}

function sendToRenderer(channel, data) {
  BrowserWindow.getAllWindows().forEach(w => {
    if (!w.isDestroyed()) w.webContents.send(channel, data)
  })
}

// How long a game must keep running before its session starts. 5 s: a session under a
// minute is dropped anyway (endSession) and undoSessionStart puts its status back, so a
// longer wait only made "Now Playing" late. The old keys (`detection_sensitivity`, 10 on
// the maker's PC, and the 15 s `detection_sensitivity_seconds`) had no control left in
// Settings, so they are no longer read.
const DEFAULT_CONFIRM_SEC = 5
function getSensitivitySeconds() {
  const parsed = parseInt(settingsQ.getSetting('detect_confirm_sec'))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONFIRM_SEC
}
// Unknown programs (the "is this a game?" prompt) keep the old 15 s: that one should
// never ask about an installer seen for a moment.
const UNKNOWN_CONFIRM_MS = 15000

async function getRunningProcesses() {
  // ps-list is pure ESM since v8 — must be loaded via dynamic import() from CJS.
  const mod = await import('ps-list')
  const fn = typeof mod === 'function' ? mod : (mod.default || mod.psList)
  // The poll chain only reschedules after a tick resolves, so a hung helper
  // (fastlist.exe blocked by AV) would stop tracking for the rest of the run.
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('process list timed out')), PS_LIST_TIMEOUT_MS)
  })
  try { return await Promise.race([fn(), timeout]) }
  finally { clearTimeout(timer) }
}
const PS_LIST_TIMEOUT_MS = 15000

// Cross-platform "is this PID still alive" check with no process spawn — signal
// 0 is the documented way to test existence (works on Windows too, via libuv).
// This is what lets lightTick() avoid ps-list's helper-process spawn on most
// ticks (see below).
//
// 'unknown' = EPERM. On Windows libuv opens the process asking for terminate rights,
// which a game running as administrator refuses, so it says EPERM while the game runs
// AND after it has exited if anything still holds a handle to it. That used to count as
// alive, so such a session (Onimusha, NFS Heat with run as admin) only ended at the next
// full scan, a minute or two after quitting. The desktop probe's exit report (X) covers
// it now; without the probe, an unknown answer makes the full scan come sooner.
function pidState(pid) {
  if (!pid) return 'dead'
  try { process.kill(pid, 0); return 'alive' }
  catch (e) { return e.code === 'EPERM' ? 'unknown' : 'dead' }
}

// Gap > sleep threshold → the OS was suspended. Don't count the suspended
// period as playtime. Forcefully end every active session at the timestamp
// we last confirmed the game was running. Shared by tick() and lightTick().
// Returns true if it fired (caller should bail out of the rest of the tick).
function capSessionsForSleepGap(gapMs, prevTickAt) {
  if (gapMs <= SLEEP_GAP_MS) return false
  logger.warn('processWatcher: long gap detected, capping active sessions', { gapMs })
  for (const [gameId, session] of activeSessions) {
    const lastSeenMs = session.last_seen_at || prevTickAt
    endSession(gameId, session, new Date(lastSeenMs).toISOString())
  }
  detectionBuffer.clear()
  return true
}

// Per-tick heartbeat for a game with an already-active session: idle/AFK
// accounting, last_played_at, and the periodic achievement/XP checks. Shared
// by the full tick() (fresh ps-list every time) and lightTick() (PID-liveness
// only, no spawn) so the two poll paths can't drift out of sync.
function heartbeatSession(game, session, gapMs, now) {
  session.last_seen_at = now

  // Idle/AFK: if there's been no input (keyboard/mouse, plus gamepad when
  // controller tracking is on) beyond the threshold, count this tick's
  // elapsed time as idle (subtracted from playtime when the session ends).
  const idleThresh = getIdlePauseSec()
  const idleNowSec = idleThresh > 0 ? effectiveIdleSeconds() : 0
  const isAfkNow   = idleThresh > 0 && idleNowSec >= idleThresh
  // Switched to another app: there IS input, so AFK can't see this one.
  const fgProbe    = require('./foregroundProbe')
  const seenBefore = frontSeenSet()
  if (seenBefore.has(game.id)) session._seenInFront = true
  const awayNowSec = fgProbe.awaySeconds(session, game, fgProbe.current(now), getAwayPauseSec(), now)
  if (session._seenInFront && !seenBefore.has(game.id)) {
    seenBefore.add(game.id)
    try { settingsQ.setSetting('front_seen_games', JSON.stringify([...seenBefore])) } catch {}
  }
  const isIdleNow  = isAfkNow || awayNowSec > 0
  if (isIdleNow) {
    let add = Math.round(gapMs / 1000)
    // The tick that first flags AFK also takes back the quiet minutes before
    // the threshold was reached: all of the time since the last input is
    // away time, not just the part after the threshold. Before this, every
    // AFK spell credited the threshold (5 min by default) as playtime.
    if (!session.idle) add = Math.max(add, isAfkNow ? Math.round(idleNowSec) : 0, awayNowSec)
    const elapsedSec = Math.floor((now - new Date(session.started_at).getTime()) / 1000)
    const total = (session.idle_seconds || 0) + add
    session.idle_seconds = Number.isFinite(elapsedSec) ? Math.min(Math.max(0, elapsedSec), total) : total
  }
  // Broadcast idle state EVERY tick while idle (not just on transitions):
  // the renderer computes the live timer as now − started_at − idle_seconds,
  // so a stale idle_seconds would keep the visible counter climbing during
  // AFK even though the recorded time is correct. Fresh values each tick
  // make the timer visibly freeze. One transition event fires on wake too.
  const wasIdle = !!session.idle
  if (wasIdle !== isIdleNow) {
    session.idle = isIdleNow
    logger.info(`Session ${isIdleNow ? (isAfkNow ? 'idle (AFK)' : 'in the background') + ' — pausing playtime' : 'active again'}`, { gameId: game.id })
  }
  if (isIdleNow || wasIdle !== isIdleNow) {
    sendToRenderer('session:idle', { gameId: game.id, idle: isIdleNow, idle_seconds: session.idle_seconds || 0 })
  }

  // Break reminder: time actually played, the same sum the live timer shows.
  const everySec = getBreakReminderSec()
  if (everySec > 0 || session._break) {
    const startedMs = new Date(session.started_at).getTime()
    const activeSec = Number.isFinite(startedMs) ? Math.floor((now - startedMs) / 1000) - (session.idle_seconds || 0) : 0
    const step = require('./breakReminder').breakDue({ activeSec, everySec, paused: isIdleNow, state: session._break || null })
    session._break = step.state
    if (step.due) {
      try {
        require('../overlayWindow').sendBreakReminder({
          gameName: game.name, playedSec: activeSec,
          artPath: game.banner_local_path || null, artUrl: game.banner_url || null,
        })
      } catch (e) { logger.warn('processWatcher: break reminder failed', { message: e.message }) }
    }
  }

  // Persist the heartbeat, but not every tick — each UPDATE fsyncs the DB, and
  // doing that every 5s while the game may be streaming assets from the same
  // disk is needless I/O on a hot path. 30s granularity only matters if KoZo
  // itself hard-crashes mid-session (orphan capping falls back to this value);
  // a clean quit keeps sessions open and resumes them exactly (§ resolveOrphanSessions).
  if (now - (session._lastHeartbeatWriteAt || 0) >= HEARTBEAT_WRITE_MS) {
    session._lastHeartbeatWriteAt = now
    try {
      const db = require('../db/database').getDb()
      db.prepare('UPDATE games SET last_played_at = ? WHERE id = ?')
        .run(new Date(now).toISOString(), game.id)
      // Persist idle onto the OPEN row on the same throttle. idle_seconds used
      // to live only in memory until endSession, so services/xp.js counted a
      // live session's full wall clock — walk away for an hour and XP climbed
      // by 60, sometimes crossing a level and firing a celebration that
      // silently reverted the moment the session ended and the idle time was
      // finally subtracted. It also means a crash no longer loses the idle.
      db.prepare('UPDATE sessions SET idle_seconds = ? WHERE id = ?')
        .run(Math.round(session.idle_seconds || 0), session.id)
    } catch {}
  }

  // Periodic achievement sync — Steam Web API only (see runAchievementSync
  // for why the crack-file half is skipped here: crackWatcher's own live
  // watch + safety-net timer already cover it without duplicating the
  // sync-fs-I/O pass on this hot cadence).
  const lastSync = midSessionSyncAt.get(game.id) || 0
  if (now - lastSync >= getAchievementSyncMs(game.id)) {
    midSessionSyncAt.set(game.id, now)
    runAchievementSync(game.id, game.name, { skipCrackScan: true })
  }

  // Periodic XP check — level-ups from accumulated playtime toast mid-session.
  const lastXp = xpCheckAt.get(game.id) || 0
  if (now - lastXp >= XP_CHECK_MS) {
    xpCheckAt.set(game.id, now)
    try {
      require('./xpTracker').check({
        reason: 'session_tick',
        gameName: game.name,
        artPath: game.banner_local_path || game.hero_local_path || null,
        artUrl: game.banner_url || null,
        // Detect a level-up mid-session, but leave the XP total for the
        // session-end summary to report in full.
        consumeGain: false,
      })
    } catch {}
  }
}

// Cheap heartbeat for ticks between full scans (see FULL_SCAN_EVERY_TICKS):
// no ps-list call at all, just a free PID-liveness check per already-tracked
// session. This is the fix for games stuttering every ~5s while KoZo runs —
// ps-list spawns a helper process (fastlist.exe) to enumerate every running
// process, and creating a process (plus AV real-time scanning it) is enough
// to visibly hitch a fullscreen game's frame pacing on a regular cadence.
// Only known-active sessions are touched here; detecting brand-new games or
// unknown processes still happens on the periodic full tick().
async function lightTick() {
  if (paused) return
  const now        = Date.now()
  const prevTickAt = lastTickAt
  const gapMs      = now - prevTickAt
  lastTickAt       = now

  if (capSessionsForSleepGap(gapMs, prevTickAt)) return

  for (const [gameId, session] of [...activeSessions]) {
    const state = pidState(session.pid)
    if (state === 'dead') {
      // A full scan decides: a game that restarted under a new process (a launcher stub
      // handing over to the real exe) keeps its session there instead of ending it.
      logger.info('processWatcher: game process gone', { gameId, pid: session.pid })
      requestScan(0)
      return
    }
    session._pidUnknown = state === 'unknown'
    // The heartbeat only reads name/art off the row, which never changes
    // mid-session in practice — cache it briefly instead of re-reading every
    // 5s tick. The full tick() below always passes a fresh row.
    let game = session._gameRow
    if (!game || now - (session._gameRowAt || 0) >= GAME_ROW_TTL_MS) {
      game = gamesQ.getGame(gameId)
      if (!game) continue
      session._gameRow = game
      session._gameRowAt = now
    }
    heartbeatSession(game, session, gapMs, now)
  }

  // Starts or stops the desktop probe as settings turn its features on and off.
  require('./desktopProbe').refresh()
}

async function tick() {
  if (paused) return

  const now           = Date.now()
  const prevTickAt    = lastTickAt
  const gapMs         = now - prevTickAt
  lastTickAt          = now

  if (capSessionsForSleepGap(gapMs, prevTickAt)) return

  let procList
  try {
    procList = await getRunningProcesses()
  } catch (err) {
    logger.error('processWatcher: ps-list failed', { message: err.message })
    return
  }

  const runningExes     = new Set(procList.map(p => (p.name || '').toLowerCase()))
  // First-seen PID per exe name — lets lightTick() confirm liveness later
  // without spawning anything (see isPidAlive).
  const procByName      = new Map()
  const nameByPid       = new Map()
  for (const p of procList) {
    const n = (p.name || '').toLowerCase()
    if (n && !procByName.has(n)) procByName.set(n, p)
    if (p.pid) nameByPid.set(p.pid, n)
  }
  const games           = gamesQ.listGames()
  const knownGameIds    = new Set(games.map(g => g.id))
  const sensitivitySecs = getSensitivitySeconds()
  // Sensitivity is a DURATION, not a sighting count: at the 20s idle cadence a
  // sighting count of ceil(15/20) = 1 meant the very first sighting started a
  // session, so a launcher stub or an instantly-crashing exe logged real
  // playtime. Gate on elapsed time since first sighting instead, and still
  // require a second confirming sighting (detection flips the poll to 5s, so
  // that costs nothing extra).
  const sensitivityMs   = sensitivitySecs * 1000

  // ── Track registered games ─────────────────────────────────────────────────
  // exe_name has no UNIQUE constraint, and repacks love generic names
  // ("game.exe", "start.exe") — two library rows sharing an exe would BOTH
  // match one running process and each log a full parallel session (double
  // playtime, two Now Playing cards). First game to claim an exe this tick —
  // or the one already mid-session/mid-detection with it — owns it.
  const exeClaimedBy = new Map()   // exeLower → gameId
  for (const [gid, sess] of activeSessions) {
    const e = (sess.exe_name || '').toLowerCase()
    if (e && !exeClaimedBy.has(e)) exeClaimedBy.set(e, gid)
  }
  for (const game of games) {
    if (detectingGames.has(game.id)) {
      const e = (game.exe_name || '').toLowerCase()
      if (e && !exeClaimedBy.has(e)) exeClaimedBy.set(e, game.id)
    }
  }

  for (const game of games) {
    const exeLower   = (game.exe_name || '').toLowerCase()
    if (!exeLower) continue   // defensive — empty exe must not match every empty process name
    const isRunning  = runningExes.has(exeLower)
    const hasSession = activeSessions.has(game.id)

    if (isRunning && !hasSession) {
      const owner = exeClaimedBy.get(exeLower)
      if (owner != null && owner !== game.id) {
        if (!exeConflictWarned.has(exeLower)) {
          exeConflictWarned.add(exeLower)
          logger.warn(`Two library games share exe "${exeLower}" — sessions are credited to game ${owner} only`)
        }
        continue
      }
      exeClaimedBy.set(exeLower, game.id)
      const buf = detectionBuffer.get(game.id) || { ticks: 0, firstSeen: now }
      buf.ticks++
      detectionBuffer.set(game.id, buf)

      // Optimistic "Now Playing": flag the game live on first detection so the
      // sidebar card + cover LIVE badge appear ~one poll after launch instead of
      // waiting out the whole sensitivity window. The real session still starts
      // below once sensitivity is satisfied (this only affects the indicator).
      if (!detectingGames.has(game.id)) {
        detectingGames.set(game.id, { game_name: game.name, started_at: new Date(now).toISOString() })
        sendToRenderer('session:detected', { gameId: game.id })
        // Pre-warm the overlay window NOW — one poll after the exe appears,
        // i.e. while the game is still on its loading screens. Creating the
        // overlay's renderer process at toast time (session start) was a
        // visible frame hitch in the running game: a process spawn + bundle
        // load + GPU surface init on the hot path (§perf invariant).
        // warm(), not getOrCreate(): it also arms the idle teardown so a
        // launch that never becomes a session can't leak the renderer. `show`
        // moves the window's first appearance to the loading screens too.
        // Settings > General > "Hide KoZo in the tray when a game starts" (off by default). A
        // Play from KoZo nudges the scan, so this lands a couple of seconds after the press; a
        // game started anywhere else counts too. Big Picture minimizes after its own Play.
        // To the tray, not the taskbar (the maker's ask, 2026-12-15): a minimized window stays
        // loaded the whole game (its page about 90 MB during Path of Exile 2 in Task Manager),
        // a hidden one is unloaded 60 s later (main.js) and opens again from the tray.
        if (settingsQ.getSetting('minimize_on_play') === '1') {
          try {
            const win = require('../main').getMainWindow()
            if (win && !win.isDestroyed() && win.isVisible()) win.hide()
          } catch {}
        }
        // In the tray (just now, or already): its window and what it drew go first, then the
        // overlay starts, half a second later when the graphics process is a new one.
        let fresh = false
        try { fresh = require('../main').unloadForGame() } catch {}
        const warm = () => { try { require('../overlayWindow').warm({ show: true }) } catch {} }
        if (fresh) setTimeout(warm, 500)
        else warm()
        // Cracked game → attach the live achievement file watcher NOW (~one poll
        // after the exe appears) instead of after the sensitivity window, so an
        // unlock in the opening seconds still surfaces instantly. Idempotent —
        // the session-start call below becomes a no-op.
        if (game.is_cracked === 1) {
          try { require('./crackWatcher').watchGame(game.id) } catch {}
        }
      }

      if (buf.ticks >= 2 && now - buf.firstSeen >= sensitivityMs) {
        // How the game was, in case this turns out to be under a minute and is thrown away.
        const before = { last_played_at: game.last_played_at, first_played_at: game.first_played_at, completion_status: game.completion_status }
        try { before.list_statuses = require('./statusSync').listStatusesFor(game.id) } catch {}
        const session = sessionsQ.resumeOrStartSession(game.id)
        const pid = procByName.get(exeLower)?.pid || null
        // A merged session carries the idle time already excluded from its first
        // leg — endSession recomputes duration from the raw timestamps.
        const enriched = { ...session, game_name: game.name, exe_name: game.exe_name, last_seen_at: now, idle_seconds: session.prev_excluded || 0, pid }
        enriched.before = before
        activeSessions.set(game.id, enriched)
        detectionBuffer.delete(game.id)
        detectingGames.delete(game.id)
        logger.info('Session started', { gameId: game.id, name: game.name })
        try { require('../lib/memoryLog').afterGameStart() } catch {}
        sendToRenderer('session:started', enriched)
        try { require('./notifications').notifySessionStarted({ gameName: game.name }) } catch {}
        // Save backup before playing, for games started outside KoZo (one
        // started from KoZo got it in doLaunch; this one then finds no change).
        setImmediate(() => { try { require('./autoSaveBackup').beforePlay(game, { confirmedOnly: true }) } catch {} })
        try {
          require('../overlayWindow').sendSessionStarted({
            gameName: game.name,
            gameId: game.id,
            artPath: game.banner_local_path || game.hero_local_path || null,
            artUrl: game.banner_url || null,
          })
        } catch {}
        // Auto-mark 'playing' (only from no-status/on-hold — never un-finishes).
        try { require('./statusSync').onSessionStarted(game.id) } catch {}
        // Playing an archived game brings it back to the Library.
        if (game.is_archived === 1) {
          try { gamesQ.updateGame(game.id, { is_archived: 0 }); sendToRenderer('game:updated', game.id) } catch {}
        }
        // Running proves it is here: a game started right after installing it stayed dimmed with
        // LIVE on its card for the whole session, because the install check waits for games to end.
        if (game.is_installed === 0 && game.install_path) {
          require('fs').promises.access(game.install_path).then(() => {
            gamesQ.updateGame(game.id, { is_installed: 1 })
            sendToRenderer('game:updated', game.id)
            sendToRenderer('uninstalled:changed', null)
          }).catch(() => {})
        }
        emitter.emit('change')

        // Sync achievements right away so anything unlocked before/at launch shows
        // immediately, then again on the interval below.
        midSessionSyncAt.set(game.id, now)
        runAchievementSync(game.id, game.name)

        // Cracked game → start a live file watcher so unlocks appear instantly
        // (crack files hit disk the moment you unlock; no Steam API cache lag).
        if (game.is_cracked === 1) {
          try { require('./crackWatcher').watchGame(game.id) } catch {}
        } else if (game.steam_app_id) {
          // Steam game → watch the Steam client's local stats file so unlocks
          // show instantly instead of waiting out the Web API's server cache.
          try { require('./steamStatsWatcher').watchGame(game.id, session.id) } catch {}
        }
      }

    } else if (isRunning && hasSession) {
      // Heartbeat: keep `last_seen_at` fresh so an unexpected crash / sleep
      // still records playtime up to the last successful poll. Also refresh
      // the tracked PID (matched by exe name from this tick's real scan) so
      // lightTick()'s liveness check stays correct even if the game restarted
      // under a new PID without an intervening session end.
      const s = activeSessions.get(game.id)
      // Keep the process the probe is watching while it still runs as this exe; a game
      // with several processes of one name must not hop between them every scan.
      const keep = s.pid && nameByPid.get(s.pid) === exeLower
      const pid = keep ? s.pid : (procByName.get(exeLower)?.pid || s.pid)
      if (pid !== s.pid) { s.pid = pid; s._pidUnknown = false; s._probeBlind = false }
      s._gameRow = game            // this scan already read a fresh row
      s._gameRowAt = now
      heartbeatSession(game, s, gapMs, now)

    } else if (!isRunning && hasSession) {
      endSession(game.id, activeSessions.get(game.id))

    } else if (!isRunning) {
      detectionBuffer.delete(game.id)
      // Game closed before its session officially started — clear the optimistic
      // "Now Playing" so the indicator doesn't linger, and drop the crack watcher
      // attached at detection (a real session's watcher is detached in endSession;
      // this branch only runs when there is no session).
      if (detectingGames.delete(game.id)) {
        sendToRenderer('session:undetected', { gameId: game.id })
        try { require('./crackWatcher').unwatchGame(game.id) } catch {}
      }
    }
  }

  // Clean up sessions whose game has been removed from the library mid-session.
  for (const [gameId, session] of activeSessions) {
    if (!knownGameIds.has(gameId)) {
      logger.info('Ending orphaned session — game no longer in library', { gameId })
      endSession(gameId, session, new Date(session.last_seen_at || now).toISOString())
    }
  }

  // Same for a game deleted while it was still mid-detection: the per-game loop
  // above only walks games that still exist, so its entry would never be cleared
  // and isSessionActive() would stay true forever, stranding every deferred job.
  let clearedDetecting = false
  for (const gameId of [...detectingGames.keys()]) {
    if (knownGameIds.has(gameId)) continue
    detectingGames.delete(gameId)
    detectionBuffer.delete(gameId)
    clearedDetecting = true
    sendToRenderer('session:undetected', { gameId })
    try { require('./crackWatcher').unwatchGame(gameId) } catch {}
  }
  if (clearedDetecting && activeSessions.size === 0 && detectingGames.size === 0) emitter.emit('idle')

  // The probe watches for these exes starting and for the sessions' processes exiting.
  try { require('./desktopProbe').setWatchNames(games.map(g => g.exe_name)) } catch {}
  syncProbeWatch()

  // Starts or stops the desktop probe as settings turn its features on and off.
  require('./desktopProbe').refresh()

  // ── Detect unknown game-like processes (not in library) ────────────────────
  const gameExeLower = new Set(games.map(g => (g.exe_name || '').toLowerCase()))
  const candidates   = []
  const unknown      = require('./unknownGames')

  // A forgotten game that is in the Library by now gets its earlier plays, and the ones still
  // missing get this scan's time.
  unknown.claim(games)
  const { handled, began } = unknown.observe({
    now, running: new Set([...runningExes].filter(n => !gameExeLower.has(n))),
    idleSec: effectiveIdleSeconds(), idleAfter: getIdlePauseSec(),
  })
  for (const g of began) announceUnknown(unknown, g)
  const front = require('./foregroundProbe').current(now)
  if (front?.path && noPathExes.delete(front.name)) evaluatedThisRun.delete(front.name)

  for (const proc of procList) {
    const name = (proc.name || '').toLowerCase()
    if (!name.endsWith('.exe'))   continue
    if (HARD_DENY.has(name))      continue
    // Crash reporters and engine helper processes are never the game itself
    if (/crash(handler|reporter|report|dump)/i.test(name)) continue
    if (gameExeLower.has(name))   continue
    if (evaluatedExes.has(name) || evaluatedThisRun.has(name) || handled.has(name)) continue

    const buf = unknownExeBuffer.get(name) || { count: 0, firstSeen: now }
    buf.count++
    unknownExeBuffer.set(name, buf)
    // Same duration-not-sighting-count rule as game detection above, so a
    // one-off installer seen on a single idle scan is never marked evaluated.
    if (buf.count >= 2 && now - buf.firstSeen >= UNKNOWN_CONFIRM_MS) candidates.push(proc)
  }

  // Check candidate paths via ONE batched PowerShell call (never one spawn per
  // exe — see getProcessPathsBatch). Deferred entirely while a session is
  // active OR a launch is mid-detection: this is background bookkeeping, not
  // detection of the game already playing, so it can wait for the next idle
  // full scan rather than spawn a process on top of a launching/running game
  // (perf invariant — nothing on the hot in-session cadence may spawn a
  // process; isSessionActive() counts detectingGames too, because a launch is
  // exactly when the machine is busiest). Left-alone candidates simply stay in
  // unknownExeBuffer and get re-evaluated once the session ends.
  if (candidates.length && !isSessionActive()) {
    const pathsByName = await getProcessPathsBatch(candidates.map(p => p.name || ''))
    // null = the batch lookup itself FAILED (PowerShell timeout, AV block,
    // truncated JSON) — not "these processes have no path". Marking the exes
    // evaluated on that would permanently blacklist a real game from
    // unknown-game detection (persisted across restarts). Leave everything
    // buffered and try again on the next idle scan instead.
    if (pathsByName !== null) {
      const { sameGameFolder } = require('./pcScanner')
      const breathe = require('../lib/yieldEvery').yieldEvery()
      for (const proc of candidates) {
        const name = (proc.name || '').toLowerCase()
        const since = unknownExeBuffer.get(name)?.firstSeen || now
        unknownExeBuffer.delete(name)

        const exePath = pathsByName.get(name) || (front?.name === name && front.path) || null
        // Another program of a game KoZo has (its launcher, a tool): not a forgotten game.
        const ofLibrary = exePath && games.some(g => g.install_path && sameGameFolder(g.install_path, exePath.replace(/\\[^\\]+$/, '')))
        const signs = exePath && !ofLibrary && !isNonGamePath(exePath) && !unknown.isNever(exePath)
          ? await unknown.inspect(exePath, looksLikeGamePath(exePath)) : null
        if (signs) {
          evaluatedThisRun.add(name)
          logger.info(`Unknown game detected: ${proc.name} @ ${exePath} (${signs})`)
          announceUnknown(unknown, unknown.found(proc.name || name, exePath, since, now))
        } else {
          if (!exePath) noPathExes.add(name)
          if (!exePath || ofLibrary || unknown.isGenericExe(name)) evaluatedThisRun.add(name)
          else evaluatedExes.add(name)
          logger.debug(`Rejected as non-game: ${proc.name} @ ${exePath || '(no path)'}`)
        }
        await breathe()
      }
      scheduleSaveEvaluatedExes()
    }
  }

  // Clean up buffer for processes that stopped running
  for (const [name] of unknownExeBuffer) {
    if (!runningExes.has(name)) unknownExeBuffer.delete(name)
  }
  for (const name of evaluatedThisRun) if (!runningExes.has(name)) { evaluatedThisRun.delete(name); noPathExes.delete(name) }
}

// The overlay message, on a game's first few plays. The card in KoZo's window keeps asking.
function announceUnknown(unknown, entry) {
  const data = unknown.takeToast(entry)
  if (data) emitter.emit('unknownProcess', data)
}

function endSession(gameId, session, forcedEndAt) {
  if (!activeSessions.has(gameId)) return  // idempotent — guard against double-end
  activeSessions.delete(gameId)
  syncProbeWatch()
  detectionBuffer.delete(gameId)
  midSessionSyncAt.delete(gameId)
  xpCheckAt.delete(gameId)
  // Un-park the Steam poll: a parked reason (private profile, wrong ID) is
  // usually fixed between sessions, and the session-end sync below is exactly
  // where we want to find out.
  syncParked.delete(gameId)
  // The emulator file watcher stays a few seconds more for a last write (crackWatcher.finishGame).
  try { require('./crackWatcher').finishGame(gameId) } catch {}
  try { require('./steamStatsWatcher').unwatchGame(gameId) } catch {}

  // Idle/AFK seconds accumulated during the session are NOT playtime.
  const idleSec = Math.max(0, Math.floor(session.idle_seconds || 0))
  const db = require('../db/database').getDb()

  let ended
  if (forcedEndAt) {
    const startMs = new Date(session.started_at).getTime()
    const endMs   = new Date(forcedEndAt).getTime()
    // Forced end must never go backwards in time.
    const safeEndMs = Math.max(endMs, startMs)
    const safeEndIso = new Date(safeEndMs).toISOString()
    const durationSeconds = Math.max(0, Math.floor((safeEndMs - startMs) / 1000) - idleSec)

    db.prepare('UPDATE sessions SET ended_at=?, duration_seconds=? WHERE id=?')
      .run(safeEndIso, durationSeconds, session.id)
    db.prepare(`
      UPDATE games
      SET total_playtime_seconds = total_playtime_seconds + ?,
          last_played_at = ?
      WHERE id = ?
    `).run(durationSeconds, safeEndIso, session.game_id)
    ended = { ...session, ended_at: safeEndIso, duration_seconds: durationSeconds }
  } else {
    ended = sessionsQ.endSession(session.id)
    // Subtract idle time that sessionsQ.endSession counted from the raw timestamps.
    if (ended && idleSec > 0) {
      const newDur = Math.max(0, (ended.duration_seconds || 0) - idleSec)
      const delta  = (ended.duration_seconds || 0) - newDur
      db.prepare('UPDATE sessions SET duration_seconds=? WHERE id=?').run(newDur, session.id)
      db.prepare('UPDATE games SET total_playtime_seconds=MAX(0,total_playtime_seconds-?) WHERE id=?').run(delta, session.game_id)
      ended.duration_seconds = newDur
      logger.info(`Excluded ${idleSec}s idle from "${session.game_name || session.game_id}" session`)
    }
  }

  // Under a minute isn't a play session (a launcher flash, a crash on start):
  // drop it with its playtime, and skip the toast, XP check and notification.
  if (ended && (ended.duration_seconds == null || ended.duration_seconds < sessionsQ.MIN_SESSION_SEC)) {
    require('../db/database').getDb()
      .prepare('DELETE FROM sessions WHERE id=?').run(session.id)
    require('../db/database').getDb()
      .prepare('UPDATE games SET total_playtime_seconds=MAX(0,total_playtime_seconds-?) WHERE id=?')
      .run(ended.duration_seconds || 0, session.game_id)
    logger.debug('Dropped short session', { id: session.id, duration: ended?.duration_seconds })
    try { require('./statusSync').undoSessionStart(session.game_id, session.before) } catch {}
    sendToRenderer('session:discarded', { gameId: session.game_id })
    emitter.emit('change')
    // Still an end — deferred jobs must be released even for a dropped session,
    // otherwise a stray short launch would strand them until the next real one.
    if (activeSessions.size === 0) emitter.emit('idle')
    return
  }

  const game = gamesQ.getGame(session.game_id)
  logger.info('Session ended', { gameId: session.game_id, duration: ended?.duration_seconds })
  try { require('./autoBackup').markDirty() } catch {}
  // Auto-snapshot this game's save files (no-op unless the user enabled it).
  try { require('./autoSaveBackup').backupGameAfterSession(game, ended || session) } catch {}
  sendToRenderer('session:ended', { session: ended, game_name: game?.name })
  // The session made it Playing (statusSync.onSessionStarted, quietly): now that it was a real
  // session, offer to plan it for this month (services/suggestions.js).
  if (game?.completion_status === 'playing' && session.before && session.before.completion_status !== 'playing') {
    try { require('./suggestions').askPlan({ gameId: game.id }) } catch {}
  }
  try {
    require('./notifications').notifySessionEnded({
      gameName: game?.name || 'Game',
      durationSeconds: ended?.duration_seconds || 0,
    })
  } catch {}
  emitter.emit('change')
  // Nothing is playing any more — release every job that was deferred to keep
  // the in-session cadence quiet (crack deep scans, the app-data backup flush,
  // the cracked-library catch-up sweep). See isSessionActive().
  if (activeSessions.size === 0) emitter.emit('idle')

  // XP check: award the session's XP visibly. Shows a "+N XP" summary in the
  // overlay (with a near-level nudge when close), and fires the level-up toast
  // from inside xpTracker if this session pushed the player over a boundary.
  try {
    const xp = require('./xpTracker').check({
      reason: 'session_end',
      gameName: game?.name,
      artPath: game?.banner_local_path || game?.hero_local_path || null,
      artUrl: game?.banner_url || null,
    })
    if (xp && xp.gained > 0) {
      require('../overlayWindow').sendSessionEnded({
        gameName: game?.name || 'Game',
        artPath: game?.banner_local_path || game?.hero_local_path || null,
        artUrl: game?.banner_url || null,
        durationSeconds: ended?.duration_seconds || 0,
        gainedXp: xp.gained,
        xpParts: xp.parts || null,
        level: xp.level,
        leveledUp: xp.leveledUp,
        // Nudge only when the next level is genuinely close — not spam.
        toNextLevel: xp.toNextLevel <= 100 ? xp.toNextLevel : null,
      })
    }
  } catch {}

  // Trigger post-session achievement sync for Steam games. Steam's Web API caches
  // recently-unlocked achievements server-side, so an unlock from the final minutes
  // of play is often not visible the instant you quit. Sync immediately, then retry
  // on a tightening schedule over the next few minutes to catch them as soon as the
  // cache clears (instead of making the user wait until the next launch). Each retry
  // is a no-op once everything is already synced, so the extra calls are cheap.
  if (game?.steam_app_id) {
    const endedSession = ended
    const gid = session.game_id
    // Local Steam stats FIRST — the client writes the unlock to disk within
    // seconds, so this catches the last minutes of play immediately and works
    // even when the Web API can't (private profile, no key). The Web API pass
    // below is then reconciliation: it backfills Steam's real unlock times.
    setImmediate(() => {
      require('./steamStatsWatcher').scanGameOnce(gid, endedSession?.id).catch(() => {})
    })
    // One after another, and no more once Steam's answer can't change (no achievements
    // for this game, a private profile): Feeding Frenzy 2 asked six times per session.
    const RETRY_AT_SEC = [0, 20, 45, 90, 150, 240]
    const runSync = async (i) => {
      let r = null
      try { r = await require('./achievementSync').syncAfterSession(gid, endedSession?.id) } catch {}
      if (r?.error && PERMANENT_SYNC_REASONS.has(r.error)) return
      if (i + 1 < RETRY_AT_SEC.length) setTimeout(() => runSync(i + 1), (RETRY_AT_SEC[i + 1] - RETRY_AT_SEC[i]) * 1000)
    }
    setImmediate(() => runSync(0))
  }
}

// Adaptive polling: every process-list read spawns a helper process on Windows,
// so ticking at full speed 24/7 wastes CPU. Poll fast only while a session is
// live (precise playtime/AFK) or a launch is being confirmed; idle KoZo relaxes
// — detection latency is bounded by the sensitivity window (default 15s) anyway.
const POLL_IDLE_MS = 20000
// After 10 quiet minutes (no session, no launch being confirmed) the idle scan
// relaxes further. Each scan spawns fastlist.exe, ~4,300 times a day at 20s.
// A launch is still caught well inside a minute; the next session, detection
// or nudge() (window shown) brings the fast cadence straight back.
const POLL_DEEP_IDLE_MS = 45000
const DEEP_IDLE_AFTER_MS = 10 * 60 * 1000
let lastActivityAt = Date.now()

// While a session is already active, only 1 tick in this many does the real
// ps-list scan (spawns fastlist.exe) — the rest use lightTick()'s free PID
// check instead. This is the actual fix for games stuttering periodically
// while KoZo runs: repeatedly spawning a process every 5s (plus AV scanning
// it) was enough to hitch a fullscreen game's frame pacing on that cadence.
// The schedule stays on POLL_MS so AFK/heartbeat timing is unaffected — only
// the expensive scan itself is throttled.
//
// 12 (= every 60s at the 5s schedule) rather than 4 (= 20s) — 20s was still
// frequent enough to be a noticeable, regular hitch. The real scan's only two
// jobs during an active session are (a) noticing a SECOND game launched while
// the first is still playing, and (b) re-resolving the tracked PID if the
// game's process restarted under a new PID without an intervening session end
// (e.g. a launcher stub that spawns the real game exe as a child) — both are
// rare, and (b)'s worst case is a session ending up to 60s early (lightTick
// sees the old PID die) followed by a fresh detection once the real scan
// catches the new PID — `resumeOrStartSession`'s 3-min reopen window merges
// that gap back into one continuous session either way.
const FULL_SCAN_EVERY_TICKS = 12
let ticksSinceFullScan = 0

// Generation token for the poll chain. nudge() can land while a tick callback
// is IN FLIGHT (its timer has already fired, so clearTimeout is a no-op on the
// stale handle) — without the token, the in-flight callback's trailing
// reschedule and the nudge's timer would each spawn a self-perpetuating chain,
// permanently doubling every poll (and its fastlist.exe spawns). Whoever bumps
// the token owns the chain; a superseded callback neither ticks nor
// reschedules, and a superseded in-flight callback's trailing reschedule is
// skipped so it can't clobber the nudge's pending bring-forward timer.
let tickGen = 0

// Without the probe's exit report, a session whose process answers EPERM (a game run as
// administrator) can't be checked by the free PID test, so the full scan comes every
// 3rd tick (15 s) for it instead of every 12th.
const FULL_SCAN_EVERY_TICKS_BLIND = 3
function sessionsNeedScans() {
  let probe = false
  try { probe = require('./desktopProbe').isRunning() } catch {}
  for (const s of activeSessions.values()) {
    if (s._pidUnknown && (!probe || s._probeBlind)) return true
  }
  return false
}

// When the next tick should come. A launch being confirmed gets its tick at the moment
// its confirmation time is up, not at the next 5 s step.
function nextDelay(now = Date.now()) {
  const busy = activeSessions.size > 0 || detectingGames.size > 0
  if (busy) lastActivityAt = now
  if (!busy) return now - lastActivityAt > DEEP_IDLE_AFTER_MS ? POLL_DEEP_IDLE_MS : POLL_IDLE_MS
  if (detectionBuffer.size) {
    const confirmMs = getSensitivitySeconds() * 1000
    let due = Infinity
    for (const b of detectionBuffer.values()) due = Math.min(due, b.firstSeen + confirmMs)
    // Overdue (only a full scan confirms, and one is coming): the normal pace, never a burst.
    const wait = due - now + 50
    if (Number.isFinite(due) && wait > 0) return Math.max(250, Math.min(POLL_MS, wait))
  }
  return POLL_MS
}

// One full scan at a time: the probe's reports, a nudge and the regular schedule can
// all ask for one, and two scans must never interleave.
let scanInFlight = null
async function fullScan() {
  while (scanInFlight) { try { await scanInFlight } catch {} }
  ticksSinceFullScan = 0
  const p = tick()
  scanInFlight = p
  try { await p } finally { if (scanInFlight === p) scanInFlight = null }
}

function scheduleNextTick() {
  // Fast cadence while a session is live OR a launch is mid-confirmation
  // (detectingGames non-empty) — a just-launched game still gets checked at
  // 5s so its session starts on time even though full idle scans back off.
  const delay = nextDelay()
  const gen = ++tickGen
  clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    if (gen !== tickGen) return   // superseded by a nudge or a newer schedule
    try {
      const every = sessionsNeedScans() ? FULL_SCAN_EVERY_TICKS_BLIND : FULL_SCAN_EVERY_TICKS
      // A launch being confirmed (a second game while one plays) needs the full scan: the light
      // tick only checks the running sessions, and the confirming tick would find nothing.
      const useLight = activeSessions.size > 0 && detectionBuffer.size === 0 && ticksSinceFullScan < every - 1
      // Timed and named while it runs (lib/slowJob.js), so a freeze in a tick says so.
      const slowJob = require('../lib/slowJob')
      if (useLight) {
        ticksSinceFullScan++
        await slowJob.track('watcher: light tick', slowJob.time('watcher: light tick', () => lightTick()))
      } else {
        await slowJob.track('watcher: full scan', slowJob.time('watcher: full scan', () => fullScan()))
      }
    } catch (err) {
      logger.error('processWatcher tick error', { message: err.message })
    }
    // Single choke point for releasing deferred work: a detection can end
    // without an endSession (launcher stub, crash on launch, sleep-wake), and
    // those paths used to leave idle jobs queued forever. A Map size check, so
    // it costs nothing on the in-session cadence.
    if (deferredJobs.size && !isSessionActive()) emitter.emit('idle')
    // A tick with nothing playing: cheap chores may ride on it (the install recheck, main.js).
    if (!isSessionActive()) emitter.emit('idleTick')
    if (gen === tickGen) scheduleNextTick()
  }, delay)
}

// Bring the next full scan forward — called right after the user hits Play.
// Without it a launch from inside KoZo can wait out the whole 20s idle poll
// before "Now Playing" lights up, which reads as the app not noticing.
function nudge() { requestScan(2000) }

// A full scan after `delayMs`, replacing whatever tick was pending. Used by nudge() and by
// the desktop probe's reports.
function requestScan(delayMs = 0) {
  lastActivityAt = Date.now()   // back to the normal idle cadence
  if (!pollTimer || paused) return
  const gen = ++tickGen   // supersede whatever is pending OR in flight
  clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    if (gen !== tickGen) return
    // This IS the full scan, so the counter restarts here (fullScan) — leaving it high
    // made the next scheduled tick spawn fastlist.exe again seconds later, right while
    // the freshly-launched game is loading.
    try { await fullScan() } catch (err) { logger.error('processWatcher scan error', { message: err.message }) }
    if (gen === tickGen) scheduleNextTick()
  }, delayMs)
}

// Tell the desktop probe which processes to watch for an exit.
function syncProbeWatch() {
  try { require('./desktopProbe').setWatchPids([...activeSessions.values()].map(s => s.pid).filter(Boolean)) } catch {}
}

// The probe saw a library game's exe start (desktopProbe `S`). A game already in a
// session only started another process of itself: its exit report covers that.
function onProcessSeen(exe) {
  if (paused) return
  const name = String(exe || '').toLowerCase()
  for (const s of activeSessions.values()) {
    if (String(s.exe_name || '').toLowerCase() === name) return
  }
  logger.info('processWatcher: game started', { exe: name })
  requestScan(300)
}

// The probe saw a watched process exit (desktopProbe `X`). The scan ends the session, or
// moves it to the game's next process if the game is still running under another one.
function onProcessExit(pid) {
  if (paused) return
  for (const [gameId, s] of activeSessions) {
    if (s.pid === pid) {
      logger.info('processWatcher: game process exited', { gameId, pid })
      requestScan(0)
      return
    }
  }
}

// The probe can't open this session's process (desktopProbe `U`): the scans must notice its end.
function onProcessUnwatchable(pid) {
  for (const s of activeSessions.values()) if (s.pid === pid) s._probeBlind = true
}

function start() {
  if (pollTimer) return
  lastTickAt = Date.now()
  loadEvaluatedExes()

  // Resolve sessions left open by a previous quit/crash based on whether the
  // game is running RIGHT NOW (not a fixed time window) — see below.
  resolveOrphanSessions().catch(e => logger.warn('resolveOrphanSessions failed', { message: e.message }))

  scheduleNextTick()
  logger.info('processWatcher started (adaptive polling)')
}

// On startup, deal with sessions that are still open in the DB (KoZo was quit or
// crashed while a game was running). For each:
//   • game STILL running  → resume it in-memory as ONE continuous session, so
//     "quit KoZo while playing, restart later" never splits into two sessions.
//   • game NOT running     → it closed while KoZo was off; cap the session at the
//     last heartbeat we recorded (games.last_played_at), never counting unobserved time.
async function resolveOrphanSessions() {
  const orphans = sessionsQ.getActiveSessions()   // ended_at IS NULL (+ game_name, exe_name)
  if (!orphans.length) return

  let running = new Set()
  let procByName = new Map()
  try {
    const procList = await getRunningProcesses()
    running = new Set(procList.map(p => (p.name || '').toLowerCase()))
    for (const p of procList) {
      const n = (p.name || '').toLowerCase()
      if (n && !procByName.has(n)) procByName.set(n, p)
    }
  } catch (e) {
    logger.warn('resolveOrphanSessions: process list failed', { message: e.message })
  }

  const db  = require('../db/database').getDb()
  const now = Date.now()

  for (const orphan of orphans) {
    if (activeSessions.has(orphan.game_id)) continue
    const exe = (orphan.exe_name || '').toLowerCase()
    const game      = gamesQ.getGame(orphan.game_id)
    const startMs   = new Date(orphan.started_at).getTime()
    // The last moment we OBSERVED the game running. Everything after it is
    // unobserved: KoZo was off, so it is not playtime we can honestly claim.
    const beatMs    = Math.max(startMs, game?.last_played_at ? new Date(game.last_played_at).getTime() : startMs)

    try {
      if (exe && running.has(exe)) {
        // Still running → resume as ONE continuous session (keeps original
        // started_at) so "quit KoZo while playing, reopen later" never splits.
        // A matching exe name does not prove it is the SAME run though — the
        // player may have quit and relaunched hours later — so the unobserved
        // gap is seeded as idle and endSession subtracts it from the credit.
        const gapSec = Math.max(0, Math.floor((now - beatMs) / 1000))
        activeSessions.set(orphan.game_id, {
          ...orphan,
          game_name: orphan.game_name,
          exe_name: orphan.exe_name,
          last_seen_at: now,
          // Idle already persisted on the row (AFK + any merged-leg exclusion)
          // stays excluded on top of the unobserved gap.
          idle_seconds: gapSec + Math.max(0, orphan.idle_seconds || 0),
          pid: procByName.get(exe)?.pid || null,
        })
        midSessionSyncAt.set(orphan.game_id, now)
        try { require('./crackWatcher').watchGame(orphan.game_id) } catch {}
        try { require('./steamStatsWatcher').watchGame(orphan.game_id, orphan.id) } catch {}
        logger.info(`Resumed open session for "${orphan.game_name}" — still running after KoZo restart`, { unobservedGapSec: gapSec })
      } else {
        // Not running → cap at the last heartbeat (the game closed while KoZo was off).
        // The heartbeat persists idle_seconds so a crash doesn't re-credit AFK time.
        const dur         = Math.max(0, Math.floor((beatMs - startMs) / 1000) - Math.max(0, orphan.idle_seconds || 0))
        const endIso      = new Date(beatMs).toISOString()
        db.prepare('UPDATE sessions SET ended_at = ?, duration_seconds = ? WHERE id = ?').run(endIso, dur, orphan.id)
        db.prepare('UPDATE games SET total_playtime_seconds = total_playtime_seconds + ? WHERE id = ?').run(dur, orphan.game_id)
        if (dur < sessionsQ.MIN_SESSION_SEC) {
          db.prepare('DELETE FROM sessions WHERE id = ?').run(orphan.id)
          db.prepare('UPDATE games SET total_playtime_seconds = MAX(0, total_playtime_seconds - ?) WHERE id = ?').run(dur, orphan.game_id)
        }
        logger.info(`Capped orphan session for "${orphan.game_name}" at ${dur}s (game not running)`)
        // The game closed while KoZo was off, so no after-play backup ran: take it now, looking
        // for the folders it wrote to up to now. The maker's Need for Speed Heat saved for an hour
        // after KoZo went down and none of it was backed up.
        if (game) { try { require('./autoSaveBackup').backupGameAfterSession(game, { started_at: orphan.started_at, ended_at: new Date().toISOString() }) } catch {} }
      }
    } catch (e) {
      // One bad row must not strand the rest.
      logger.warn(`resolveOrphanSessions: could not resolve session ${orphan.id}`, { message: e.message })
    }
  }
}

function stop() {
  tickGen++   // an in-flight tick must not reschedule itself after stop
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
  try { require('./steamStatsWatcher').unwatchAll() } catch {}
  // Leave active sessions OPEN in the DB (do NOT finalize). On next start,
  // resolveOrphanSessions() resumes them if the game is still running, or caps
  // them at the last heartbeat if it isn't. This is what keeps "quit KoZo while
  // playing → restart" a single continuous session. The heartbeat has already
  // kept games.last_played_at fresh, so the cap point is accurate.
  activeSessions.clear()
  detectionBuffer.clear()
  detectingGames.clear()
  midSessionSyncAt.clear()
  ticksSinceFullScan = 0
  try { require('./unknownGames').save() } catch {}
  logger.info('processWatcher stopped (open sessions left for resume)')
}

// Pausing ends live sessions now — ticks stop while paused, so an open session
// would otherwise be credited the whole paused span when it finally ended.
// Resuming within the merge window reopens the same row with the gap excluded.
function pause() {
  paused = true
  for (const [gameId, session] of [...activeSessions]) {
    try { endSession(gameId, session) } catch (e) { logger.warn('pause: endSession failed', { message: e.message }) }
  }
  detectionBuffer.clear()
  if (detectingGames.size) {
    for (const gameId of detectingGames.keys()) sendToRenderer('session:undetected', { gameId })
    detectingGames.clear()
  }
  emitter.emit('change')
}
function resume() { paused = false }

function getActiveSessions() { return activeSessions }
function getDetectingGames() { return detectingGames }
function isPaused() { return paused }
function onChange(cb)         { emitter.on('change', cb) }
function onUnknownProcess(cb) { emitter.on('unknownProcess', cb) }

// ── The "nothing expensive while a game runs" invariant ──────────────────────
// A game is playing (or is one poll away from starting) → the main process must
// not spawn a process, walk a directory tree synchronously, or do a blocking
// write. Every background job asks this before running and defers to onIdle()
// if it's true. Detecting games count: a launch is exactly when the machine is
// busiest (shader compilation, asset streaming), and it's the moment the user
// described as laggy.
function isSessionActive() {
  return activeSessions.size > 0 || detectingGames.size > 0
}

// Fires when the last active session ends. Deferred jobs subscribe here.
function onIdle(cb) { emitter.on('idle', cb) }
function onIdleTick(cb) { emitter.on('idleTick', cb) }
// The connected Steam account changed: what was parked for the old one may work now.
function clearSyncParking() { syncParked.clear() }

// Run `fn` now if nothing is playing, otherwise once the last session ends.
// Coalesced: queuing the same job repeatedly during a session runs it once.
const deferredJobs = new Map()   // key → fn
// Its part before the first await is timed; an async job is also named while it goes on, so a
// freeze in its later steps says which job it was (lib/slowJob.js).
function runIdleJob(key, fn) {
  const slowJob = require('../lib/slowJob')
  const out = slowJob.time(`idle job: ${key}`, fn)
  slowJob.track(`idle job: ${key}`, out)
  return out
}
// For a test that failed: the jobs waiting for the game to end.
function deferredKeys() { return [...deferredJobs.keys()] }
function runWhenIdle(key, fn) {
  if (!isSessionActive()) { runIdleJob(key, fn); return }
  deferredJobs.set(key, fn)
}
// Released one at a time, a few seconds apart, starting 20s after the game
// closed: running them all in the same instant the game was unloading (crack
// scans, backups, the catch-up sweep) made the whole PC stutter on exit.
const IDLE_START_MS = 20000
const IDLE_GAP_MS = 4000
let draining = false
function drainDeferred() {
  if (draining) return
  draining = true
  const step = () => {
    if (isSessionActive() || !deferredJobs.size) { draining = false; return }
    const [key, fn] = deferredJobs.entries().next().value
    deferredJobs.delete(key)
    try { runIdleJob(key, fn) } catch (e) { logger.warn(`deferred job "${key}" failed`, { message: e.message }) }
    setTimeout(step, IDLE_GAP_MS)
  }
  setTimeout(step, IDLE_START_MS)
}
emitter.on('idle', () => { if (deferredJobs.size) drainDeferred() })

/**
 * Returns all running .exe processes with their disk paths.
 * Used by AddGame/EditGame "Pick running" feature so the user
 * can identify the exact exe name without guessing.
 *
 * Filters out hard-deny system processes. Sorts game-y paths first.
 */
// Everyday apps and dev tools that show up while a game runs but never are
// one: the "Pick a running game" list files them under "Other apps".
const EVERYDAY_APPS = new Set([
  'excel.exe','winword.exe','powerpnt.exe','outlook.exe','onenote.exe','msaccess.exe','teams.exe','ms-teams.exe',
  'discord.exe','slack.exe','spotify.exe','zoom.exe','skype.exe','telegram.exe','whatsapp.exe','signal.exe',
  'obs64.exe','obs32.exe','vlc.exe','mpc-hc64.exe','potplayermini64.exe','audacity.exe',
  'notepad.exe','notepad++.exe','sublime_text.exe','idea64.exe','pycharm64.exe','devenv.exe','rider64.exe',
  'bun.exe','deno.exe','vite.exe','concurrently.exe','esbuild.exe','git.exe','gh.exe','docker desktop.exe','docker.exe',
  'steam.exe','steamwebhelper.exe','epicgameslauncher.exe','galaxyclient.exe','eadesktop.exe','battle.net.exe','ubisoftconnect.exe','upc.exe',
  'msiafterburner.exe','rtss.exe','nvcontainer.exe','radeonsoftware.exe','armourycrate.exe',
  'taskmgr.exe','processhacker.exe','systeminformer.exe','everything.exe','7zfm.exe','winrar.exe','qbittorrent.exe',
  'photoshop.exe','figma.exe','blender.exe','obsidian.exe','notion.exe','postman.exe','wallpaper64.exe','wallpaper32.exe',
])
const APP_PATH_HINTS = [
  '\\node_modules\\', '\\.bun\\', '\\nodejs\\', '\\microsoft office\\', '\\program files\\git\\',
  '\\appdata\\local\\programs\\', '\\appdata\\local\\discord', '\\docker\\',
]

async function listRunningProcesses() {
  // MainWindowHandle: background helpers (build tools, services) have no
  // window, and a game always has one.
  const ps = `Get-Process | Where-Object { $_.Path } | Select-Object Name, Path, @{n='W';e={[int64]$_.MainWindowHandle}} | ConvertTo-Json -Compress`
  try {
    const { stdout } = await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 8000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
    const raw = stdout.trim()
    if (!raw) return []
    let arr = JSON.parse(raw)
    if (!Array.isArray(arr)) arr = [arr]

    const seen = new Set()
    const results = []
    for (const item of arr) {
      const name = (item.Name || '') + '.exe'
      const key  = name.toLowerCase()
      if (seen.has(key)) continue
      if (HARD_DENY.has(key)) continue
      const path = item.Path || ''
      const lowerPath = path.toLowerCase().replace(/\//g, '\\')
      if (NON_GAME_PATH_HINTS.some(s => lowerPath.includes(s))) continue
      seen.add(key)
      const likely = looksLikeGamePath(path)
      const app = !likely && (EVERYDAY_APPS.has(key) || APP_PATH_HINTS.some(s => lowerPath.includes(s)) || !item.W)
      results.push({
        exe_name: name,
        install_path: path.replace(/\\[^\\]+$/, ''),  // strip the exe filename
        is_likely_game: likely,
        kind: likely ? 'game' : app ? 'app' : 'maybe',
      })
    }
    // Likely games first, then other windowed programs, then everyday apps.
    const rank = { game: 0, maybe: 1, app: 2 }
    results.sort((a, b) => (rank[a.kind] - rank[b.kind]) || a.exe_name.localeCompare(b.exe_name))
    return results
  } catch (e) {
    logger.warn('listRunningProcesses failed', { message: e.message })
    return []
  }
}

module.exports = {
  start, stop, pause, resume, nudge, onProcessSeen, onProcessExit, onProcessUnwatchable, nextDelay,
  getActiveSessions, getDetectingGames, isPaused,
  isSessionActive, onIdle, onIdleTick, runWhenIdle, deferredKeys, clearSyncParking,
  onChange, onUnknownProcess,
  listRunningProcesses, getRunningProcesses, getProcessPathsBatch, HARD_DENY,
  looksLikeGamePath, isNonGamePath,
}
