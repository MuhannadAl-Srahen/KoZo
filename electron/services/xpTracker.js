const logger = require('../logger')

// ── Level-up / XP-gain detection ─────────────────────────────────────────────
// XP itself is always derived on read (services/xp.js) — this module just
// remembers the last total/level seen (settings table) and diffs after every
// XP-earning event (session end, achievement unlock, game finished). A level-up
// fires ONE overlay toast + ONE in-app broadcast; the "+N XP" gain is returned
// to the caller (processWatcher shows it in the session-end overlay summary).

function settingsQ() { return require('../db/queries/settings') }

function readLast() {
  try {
    const total = parseInt(settingsQ().getSetting('xp_last_total'))
    const level = parseInt(settingsQ().getSetting('xp_last_level'))
    return {
      total: Number.isFinite(total) ? total : null,
      level: Number.isFinite(level) ? level : null,
    }
  } catch { return { total: null, level: null } }
}

function writeLast(total, level, parts) {
  try {
    settingsQ().setSetting('xp_last_total', String(total))
    settingsQ().setSetting('xp_last_level', String(level))
    if (parts) settingsQ().setSetting('xp_last_parts', JSON.stringify(parts))
  } catch {}
}
// The parts of the total last written (xp.js parts), so a gain can be explained. Null before the
// first write with parts (an older version wrote only the total).
function readLastParts() {
  try { const v = JSON.parse(settingsQ().getSetting('xp_last_parts') || 'null'); return v && typeof v === 'object' ? v : null } catch { return null }
}

// Advance ONLY the level baseline, leaving the XP total where it was. Used by
// the mid-session poll: it must still mark a level-up as seen (so the toast
// fires once, not every 5 minutes), but must not consume the accumulated gain.
function writeLevelOnly(level) {
  try { settingsQ().setSetting('xp_last_level', String(level)) } catch {}
}

function broadcast(channel, payload) {
  try {
    const { BrowserWindow } = require('electron')
    for (const w of BrowserWindow.getAllWindows()) {
      if (!w.isDestroyed()) w.webContents.send(channel, payload)
    }
  } catch {}
}

/**
 * Recompute XP, diff against the last-seen values, persist, and notify on
 * level-up. Returns { gained, totalXp, level, tier, leveledUp, toNextLevel,
 * nextTier } for the caller. `reason` is for logs; `gameName` flavors the toast.
 */
function check(opts = {}) {
  return require('../lib/slowJob').time('XP check', () => checkNow(opts))
}
function checkNow({ reason = 'unknown', gameName = null, artPath = null, artUrl = null, consumeGain = true } = {}) {
  let xp
  try { xp = require('./xp').computeXp() } catch (e) {
    logger.warn('xpTracker: computeXp failed', { message: e.message })
    return null
  }

  const last = readLast()
  const lastParts = readLastParts()
  // `consumeGain: false` advances only the level baseline. The mid-session poll
  // runs every 5 minutes and used to rewrite xp_last_total each time, so by the
  // time endSession asked for the session's XP the baseline was at most five
  // minutes old: a two-hour session reported "+3 XP". Worse, idle time is
  // subtracted from the row only at session end, so the total could fall below
  // the baseline, `gained` clamped to 0, and the summary toast never appeared.
  if (consumeGain || last.total == null || last.level == null) writeLast(xp.totalXp, xp.level, xp.parts)
  else writeLevelOnly(xp.level)

  // Badges earned since the last look (services/badges.js): one toast each, at most three.
  try {
    const fresh = require('./badges').newlyEarned(xp)
    for (const b of fresh.slice(0, 3)) {
      logger.info(`Badge earned: ${b.name}`, { reason })
      try { require('../overlayWindow').sendBadge({ key: b.key, name: b.name, desc: b.desc, gameName, artPath, artUrl }) } catch {}
      broadcast('badge:earned', { key: b.key, name: b.name })
    }
  } catch (e) { logger.warn('xpTracker: badges failed', { message: e.message }) }

  // First run ever — establish the baseline silently (no retroactive toasts).
  if (last.total == null || last.level == null) {
    return { gained: 0, totalXp: xp.totalXp, level: xp.level, tier: xp.tier, leveledUp: false, toNextLevel: xp.toNextLevel, nextTier: xp.nextTier }
  }

  const gained = Math.max(0, xp.totalXp - last.total)
  const leveledUp = xp.level > last.level

  if (leveledUp) {
    const payload = {
      level: xp.level,
      previousLevel: last.level,
      tier: xp.tier,
      totalXp: xp.totalXp,
      toNextLevel: xp.toNextLevel,
      gameName,
      artPath,
      artUrl,
    }
    logger.info(`Level up! ${last.level} → ${xp.level} (${xp.tier})`, { reason })
    try { require('../overlayWindow').sendLevelUp(payload) } catch {}
    broadcast('xp:levelup', payload)
  }

  // What the gain was made of ("+23 for playing", "+50 first hour in this game"), only when the
  // parts add up to it (a baseline from before parts were kept can't be split).
  let parts = null
  try {
    const p = require('./xp').gainParts(lastParts, xp.parts)
    if (p && p.reduce((sum, x) => sum + x.xp, 0) === gained) parts = p
  } catch {}
  return { gained, parts, totalXp: xp.totalXp, level: xp.level, tier: xp.tier, leveledUp, toNextLevel: xp.toNextLevel, nextTier: xp.nextTier }
}

// XP changed without anything being earned now (another PC's library came in): move the
// baseline silently, or the next session would report all of it, with a level-up toast.
function rebase() {
  try {
    const xp = require('./xp').computeXp()
    writeLast(xp.totalXp, xp.level, xp.parts)
    require('./badges').markAllSeen(xp)
  } catch (e) {
    logger.warn('xpTracker: rebase failed', { message: e.message })
  }
}

module.exports = { check, rebase }
