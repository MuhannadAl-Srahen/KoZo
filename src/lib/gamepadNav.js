// Controller navigation v2: drive all of KoZo from the couch.
//
//   D-pad / left stick : move the focus ring (cards, buttons, tabs, fields)
//   A                  : select (a text field gets focus)
//   B                  : close the open menu or dialog, else go back
//   B held             : back to your game (KoZo minimizes, Windows hands the game the screen)
//   X                  : options (the focused card's right-click menu)
//   Y                  : jump to the page's search box
//   LB / RB            : previous / next sidebar tab
//   LT / RT            : previous / next tab inside the page
//   Right stick        : scroll
//   Menu               : Settings
//
// Targets are cards carrying `data-gpnav` plus ordinary focusable controls;
// a control inside a card is skipped so each card is one stop. While a menu
// or dialog is open only its controls count. The ring is the `data-gpfocus`
// attribute (not a class: React rewrites className on re-render and would drop
// it); real mouse or keyboard input hides it and the hint bar. Polling runs
// ONLY after the first `gamepadconnected`, a controller wake combo, or the main
// process seeing the controller used while KoZo is in front (`gamepad:active`),
// and pauses while the window is hidden or unfocused.

const POLL_MS = 90
const FIRST_REPEAT_MS = 350
const REPEAT_MS = 140
const STICK_THRESHOLD = 0.55
const SCROLL_DEADZONE = 0.2
const SCROLL_SPEED = 26        // px per poll at full tilt
// Holding B this long minimizes KoZo, so the game you came from is back in front (the
// maker: opened KoZo over a game, then couldn't get back without Alt+Tab or the mouse).
// A shorter press is Back, on release, so a hold never goes back a page first.
export const B_HOLD_MS = 700

const SELECTOR = [
  '[data-gpnav]', 'button', 'a[href]', 'input:not([type="hidden"])', 'textarea', 'select',
  '[role="tab"]', '[role="radio"]', '[role="option"]', '[tabindex="0"]',
].join(',')

const B = { A: 0, B: 1, X: 2, Y: 3, LB: 4, RB: 5, LT: 6, RT: 7, VIEW: 8, MENU: 9 }

let _interval = null
let _navigate = null
let _focused = null
let _heldDir = null
let _nextRepeatAt = 0
let _prevButtons = []
let _scopeEl = null            // the menu/dialog (or null = page) targets come from
let _active = false            // controller in use: ring + hint bar shown
// Set by the first `gamepadconnected` event, which Chromium fires on a pad's
// first button press. Until then KoZo never calls navigator.getGamepads():
// calling it makes Chromium start polling every controller (virtual ones from
// Steam Input or DS4Windows included) for the rest of the session.
let _padSeen = false
let _bDownAt = 0               // when B went down (0 = not held)
let _bFired = false            // this hold already sent KoZo away

function connected() {
  try {
    return Array.from(navigator.getGamepads?.() || []).some(g => g && g.connected)
  } catch { return false }
}

// The pad to read. One controller can be listed twice (its X-input side with Chromium's
// standard layout, and its DirectInput side with its own), and reading the second one
// made every button do the wrong thing. A standard layout wins.
function pickPad() {
  const pads = Array.from(navigator.getGamepads?.() || []).filter(g => g && g.connected)
  return pads.find(g => g.mapping === 'standard') || pads[0] || null
}

// The hint bar (components/GamepadHints.jsx) follows this.
function announce() {
  const kind = !_scopeEl ? 'page' : _scopeEl.getAttribute('role') === 'menu' ? 'menu' : 'dialog'
  window.dispatchEvent(new CustomEvent('kozo:gamepad', { detail: { active: _active, scope: kind } }))
}

function setActive(on) {
  if (_active === on) return
  _active = on
  document.documentElement.toggleAttribute('data-gamepad', on)
  announce()
}

function clearFocus() {
  if (_focused) {
    _focused.removeAttribute('data-gpfocus')
    _focused = null
  }
}

// Rows under something that stays (Big Picture's banner): the ring's row goes to the top of the
// area, whole, and the strip moves sideways only as far as it must. "nearest" moved the page a few
// pixels on the first row, so the next row's title showed up cut (a player's report).
function showInArea(el) {
  const area = el.closest('[data-gparea]')
  const row = area && el.closest('[data-gprow]')
  if (!row) return false
  const behavior = document.documentElement.dataset.motion === 'off' ? 'auto' : 'smooth'
  area.scrollTo({ top: row.offsetTop, behavior })
  const strip = el.parentElement
  const pad = parseFloat(getComputedStyle(strip).paddingLeft) || 0
  const r = el.getBoundingClientRect(), box = strip.getBoundingClientRect()
  const past = r.left < box.left + pad ? r.left - box.left - pad : r.right > box.right - pad ? r.right - box.right + pad : 0
  if (past) strip.scrollTo({ left: strip.scrollLeft + past, behavior })
  return true
}

function setFocus(el) {
  clearFocus()
  if (!el) return
  _focused = el
  el.setAttribute('data-gpfocus', '')
  if (showInArea(el)) return
  try { el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' }) } catch {}
}

// The open menu (its flyout first) or the top dialog; null for the page.
function currentScope() {
  const menus = document.querySelectorAll('[role="menu"]')
  if (menus.length) return menus[menus.length - 1]
  const dialogs = document.querySelectorAll('[role="dialog"]')
  if (dialogs.length) return dialogs[dialogs.length - 1]
  return null
}

function isShown(el) {
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false
  const r = el.getBoundingClientRect()
  if (r.width < 2 || r.height < 2) return false
  const cs = getComputedStyle(el)
  return cs.visibility !== 'hidden' && cs.display !== 'none' && cs.pointerEvents !== 'none'
}

function visibleTargets() {
  const root = _scopeEl || document
  return Array.from(root.querySelectorAll(SELECTOR)).filter(el => {
    const card = el.parentElement?.closest('[data-gpnav]')
    if (card && card !== el && root.contains(card)) return false   // one stop per card
    return isShown(el)
  })
}

// Keep the scope in step with what's open; a new menu or dialog takes the
// ring to its first control, closing one puts it back on the page.
function syncScope() {
  const scope = currentScope()
  if (scope === _scopeEl) return
  _scopeEl = scope
  announce()
  if (!_active) return
  if (scope) {
    const t = visibleTargets()
    setFocus(t.find(el => el.matches('[data-gpautofocus]')) ||
      t.find(el => el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') || t[0] || null)
  } else if (_focused && !document.contains(_focused)) {
    clearFocus()
  }
}

// Where the ring lands when nothing has it (a fresh page after LB/RB): the
// top-left control in view inside the page, not the first sidebar link.
function firstTarget(targets) {
  // A screen can name its main control (Big Picture's Play button).
  const auto = targets.find(el => el.matches('[data-gpautofocus]'))
  if (auto) return auto
  if (_scopeEl) return targets[0]
  // Big Picture: start on the first game, not on Exit in the top bar.
  if (document.querySelector('[data-bigpicture-root]')) {
    const card = targets.find(el => el.matches('[data-gpnav][data-game-id]'))
    if (card) return card
  }
  const inView = targets.filter(el => {
    if (!el.closest('.app-main, [data-bigpicture-root]')) return false
    const r = el.getBoundingClientRect()
    return r.bottom > 0 && r.top < innerHeight
  })
  if (!inView.length) return targets[0]
  return inView.reduce((best, el) => {
    const a = el.getBoundingClientRect(), b = best.getBoundingClientRect()
    return (a.top < b.top - 8 || (Math.abs(a.top - b.top) <= 8 && a.left < b.left)) ? el : best
  })
}

// Geometric nearest neighbour in `dir` from the current focus rect.
function moveFocus(dir) {
  // From outside a scrolling area, only what shows in it: rows scrolled away sit behind the banner.
  const targets = visibleTargets().filter(el => {
    const area = el.closest('[data-gparea]')
    if (!area || area.contains(_focused)) return true
    const a = area.getBoundingClientRect(), r = el.getBoundingClientRect()
    return r.bottom > a.top + 4 && r.top < a.bottom - 4
  })
  if (!targets.length) return
  if (!_focused || !document.contains(_focused) || !targets.includes(_focused)) {
    setFocus(firstTarget(targets))
    return
  }
  const from = _focused.getBoundingClientRect()
  const fx = from.left + from.width / 2
  const fy = from.top + from.height / 2

  // Prefer targets wholly past the current element's edge: centre distance
  // alone let a sidebar link just under a tall poster's middle beat the card
  // below it. Centre-only scoring stays as the fallback for overlaps.
  const pick = (strict) => {
    let best = null
    let bestScore = Infinity
    for (const el of targets) {
      if (el === _focused) continue
      const r = el.getBoundingClientRect()
      if (strict) {
        if (dir === 'down'  && r.top    < from.bottom - 4) continue
        if (dir === 'up'    && r.bottom > from.top + 4)    continue
        if (dir === 'right' && r.left   < from.right - 4)  continue
        if (dir === 'left'  && r.right  > from.left + 4)   continue
      }
      const cx = r.left + r.width / 2
      const cy = r.top + r.height / 2
      const dx = cx - fx
      const dy = cy - fy
      // Sideways drift is the distance to the target's span, not its centre:
      // a wide row straight below (Play Plan List) is 0 off, so a small
      // sidebar link next door no longer wins.
      const offX = Math.max(0, r.left - fx, fx - r.right)
      const offY = Math.max(0, r.top - fy, fy - r.bottom)
      let primary, cross
      if (dir === 'left')       { primary = -dx; cross = offY }
      else if (dir === 'right') { primary = dx;  cross = offY }
      else if (dir === 'up')    { primary = -dy; cross = offX }
      else                      { primary = dy;  cross = offX }
      if (primary < 8) continue               // must actually be in that direction
      let score = primary + cross * 2         // bias against sideways drift
      // Up / down stay in the page or in the sidebar; LB / RB and left / right
      // cross between them.
      if ((dir === 'up' || dir === 'down') && !!el.closest('aside') !== !!_focused.closest('aside')) score += 600
      if (score < bestScore) { bestScore = score; best = el }
    }
    return best
  }
  // Row-first, like a TV: up / down go to the nearest row that has something
  // within reach sideways (a lone poster starting the next row beats a wide
  // panel two rows down; a far-right button alone in a header row is passed
  // over), and left / right stay on the same line when they can.
  const REACH = 480
  const pickAligned = () => {
    const inAside = !!_focused.closest('aside')
    const vertical = dir === 'up' || dir === 'down'
    let cands = targets.filter(el => {
      if (el === _focused || !!el.closest('aside') !== inAside) return false
      const r = el.getBoundingClientRect()
      if (dir === 'down')  return r.top >= from.bottom - 4
      if (dir === 'up')    return r.bottom <= from.top + 4
      if (dir === 'right') return r.left >= from.right - 4
      return r.right <= from.left + 4
    }).map(el => {
      const r = el.getBoundingClientRect()
      const gap = dir === 'down' ? r.top - from.bottom : dir === 'up' ? from.top - r.bottom
        : dir === 'right' ? r.left - from.right : from.left - r.right
      const off = vertical ? Math.max(0, r.left - fx, fx - r.right) : Math.max(0, r.top - fy, fy - r.bottom)
      return { el, gap, off }
    })
    // Inside a vertical menu (Settings sections), stay in it until its end.
    const group = vertical && _focused.closest('nav, [role="tablist"][aria-orientation="vertical"]')
    if (group && cands.some(x => group.contains(x.el))) cands = cands.filter(x => group.contains(x.el))
    // Inside a scrolling area, up / down stay in it while it has more rows that way, whatever is
    // drawn over the ones scrolled out of sight.
    const area = vertical && _focused.closest('[data-gparea]')
    if (area && cands.some(x => area.contains(x.el))) {
      const inside = cands.filter(x => area.contains(x.el))
      const nearest = Math.min(...inside.map(x => x.gap))
      return inside.filter(x => x.gap <= nearest + 24).sort((a, b) => a.off - b.off || a.gap - b.gap)[0].el
    }
    if (!vertical) {
      const line = cands.filter(x => x.off <= 4).sort((a, b) => a.gap - b.gap)
      return line[0]?.el || null
    }
    cands.sort((a, b) => a.gap - b.gap)
    while (cands.length) {
      const nearest = cands[0].gap
      const band = cands.filter(x => x.gap <= nearest + 24).sort((a, b) => a.off - b.off || a.gap - b.gap)
      if (band[0].off <= REACH) return band[0].el
      cands = cands.filter(x => x.gap > nearest + 24)
    }
    return null
  }
  let best = pickAligned()
  // The end of a row in a scrolling area is its end: the nearest thing past it was a game in the
  // row above, so Right on the last one jumped there.
  if (!best && (dir === 'left' || dir === 'right') && _focused.closest('[data-gparea]')) return
  best = best || pick(true) || pick(false)
  if (best) { setFocus(best); return }
  // Left from a flyout with nothing further left: back to its parent menu.
  if (dir === 'left' && document.querySelectorAll('[role="menu"]').length > 1) pressEscape()
}

// A DirectInput pad (no standard layout) reports its d-pad as one "hat" axis, usually the
// 10th: -1 up, -0.43 right, 0.14 down, 0.71 left, and about 1.29 when nothing is pressed.
function hatDirection(v) {
  if (typeof v !== 'number' || v > 1.05 || v < -1.05) return null
  const steps = [[-1, 'up'], [-0.714, 'up'], [-0.428, 'right'], [-0.142, 'right'], [0.142, 'down'], [0.428, 'down'], [0.714, 'left'], [1, 'left']]
  let best = null, gap = 0.1
  for (const [at, dir] of steps) { const d = Math.abs(v - at); if (d < gap) { gap = d; best = dir } }
  return best
}

function readDirection(gp) {
  const b = gp.buttons
  // Chromium says '' for a pad without the standard layout ('standard' otherwise).
  if (gp.mapping !== '') {
    if (b[12]?.pressed) return 'up'
    if (b[13]?.pressed) return 'down'
    if (b[14]?.pressed) return 'left'
    if (b[15]?.pressed) return 'right'
  } else {
    const hat = hatDirection(gp.axes?.[9])
    if (hat) return hat
  }
  const x = gp.axes?.[0] ?? 0
  const y = gp.axes?.[1] ?? 0
  if (Math.abs(x) >= Math.abs(y)) {
    if (x <= -STICK_THRESHOLD) return 'left'
    if (x >=  STICK_THRESHOLD) return 'right'
  } else {
    if (y <= -STICK_THRESHOLD) return 'up'
    if (y >=  STICK_THRESHOLD) return 'down'
  }
  return null
}

function justPressed(gp, index) {
  return !!gp.buttons[index]?.pressed && !_prevButtons[index]
}
function justReleased(gp, index) {
  return !gp.buttons[index]?.pressed && !!_prevButtons[index]
}
// LB, RB and Menu act on release, and not at all when they were part of a
// held combo (the "open KoZo" wake combos LB + RB + Menu and View + Menu).
let _chord = false

function pressEscape() {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }))
}

// B held: KoZo steps aside. Minimizing gives the screen back to the window that was in
// front before KoZo (the game); the wake combo brings KoZo back.
function backToGame() {
  window.dispatchEvent(new CustomEvent('kozo:pad-back-to-game'))
  clearFocus()
  window.kozo?.api?.app?.minimize?.()
}

function activate() {
  if (!_focused || !document.contains(_focused)) { moveFocus('down'); return }
  const tag = _focused.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') { _focused.focus(); return }
  // A card's own click target (cover button) when it marks one.
  const inner = _focused.matches('[data-gpnav]') ? _focused.querySelector('[data-gpclick]') : null
  ;(inner || _focused).click()
}

// X: the focused card's right-click menu, opened at its centre.
function openOptions() {
  const el = _focused?.closest?.('[data-gpnav]') || _focused
  if (!el || !document.contains(el)) return
  const r = el.getBoundingClientRect()
  // Events only bubble up: a card whose menu handler sits on its inner click
  // target (GameCard in Library / Game List grids) needs it dispatched there.
  const target = (el.matches('[data-gpnav]') && el.querySelector('[data-gpclick]')) || el
  target.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, button: 2,
    clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + Math.min(r.height / 2, 80)),
  }))
}

function focusSearch() {
  const box = document.querySelector('.app-main input[type="search"], .app-main input[placeholder^="Search" i], [data-bigpicture-root] input[type="search"]')
  if (box) { setFocus(box); box.focus() }
}

function cycleSidebar(step) {
  // Big Picture has its own tabs (Home / Library / Up next) and no sidebar.
  if (document.documentElement.hasAttribute('data-bigpicture')) {
    window.dispatchEvent(new CustomEvent('kozo:bp-tab', { detail: { step } }))
    clearFocus()
    return
  }
  const links = Array.from(document.querySelectorAll('aside a[data-tour^="nav-"]'))
    .filter(a => a.dataset.tour !== 'nav-settings' && isShown(a))
  if (!links.length) return
  const cur = links.findIndex(a => a.classList.contains('active') || a.getAttribute('aria-current') === 'page')
  const next = links[(Math.max(0, cur) + step + links.length) % links.length]
  next.click()
  clearFocus()
}

function cycleInPageTabs(step) {
  const lists = Array.from(document.querySelectorAll('.app-main [role="tablist"]')).filter(isShown)
  const list = lists[0]
  if (!list) return
  const tabs = Array.from(list.querySelectorAll('[role="tab"]')).filter(isShown)
  if (!tabs.length) return
  const cur = tabs.findIndex(t => t.getAttribute('aria-selected') === 'true')
  const next = tabs[(Math.max(0, cur) + step + tabs.length) % tabs.length]
  next.click()
  setFocus(next)
}

function scrollable(n) {
  return n.scrollHeight > n.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(n).overflowY)
}

// Right stick: scroll the open dialog, else the panel around the ring, else
// the first scrolling panel of the page.
function scrollBy(dy) {
  let el = null
  if (_scopeEl) el = scrollable(_scopeEl) ? _scopeEl : Array.from(_scopeEl.querySelectorAll('*')).find(scrollable)
  if (!el) {
    let p = _focused?.parentElement
    while (p && p !== document.body) { if (scrollable(p)) { el = p; break } p = p.parentElement }
  }
  if (!el) el = Array.from(document.querySelectorAll('.app-main *')).find(scrollable)
  el?.scrollBy({ top: dy })
}

function poll() {
  const gp = pickPad()
  if (!gp) return
  syncScope()

  // The focused control went away (a new screen): land on its main control.
  if (_active && _focused && !document.contains(_focused)) {
    const auto = visibleTargets().find(el => el.matches('[data-gpautofocus]'))
    if (auto) setFocus(auto)
  }

  const pressedAny = gp.buttons.some(b => b?.pressed) || (gp.axes || []).some(a => Math.abs(a) > STICK_THRESHOLD)
  if (pressedAny && !_active) {
    setActive(true)
    if (!_focused) { _prevButtons = gp.buttons.map(x => !!x?.pressed); moveFocus('down'); return }
  }

  // Directional movement with hold-repeat.
  const dir = readDirection(gp)
  const now = Date.now()
  if (dir) {
    if (dir !== _heldDir) {
      _heldDir = dir
      moveFocus(dir)
      _nextRepeatAt = now + FIRST_REPEAT_MS
    } else if (now >= _nextRepeatAt) {
      moveFocus(dir)
      _nextRepeatAt = now + REPEAT_MS
    }
  } else {
    _heldDir = null
  }

  const ry = gp.axes?.[3] ?? 0
  if (Math.abs(ry) > SCROLL_DEADZONE) scrollBy(ry * SCROLL_SPEED)

  if (justPressed(gp, B.A)) activate()
  if (justPressed(gp, B.B)) { _bDownAt = now; _bFired = false }
  if (_bDownAt && !_bFired && gp.buttons[B.B]?.pressed && now - _bDownAt >= B_HOLD_MS) {
    _bFired = true
    backToGame()
  }
  if (justReleased(gp, B.B)) {
    if (_bDownAt && !_bFired) {
      if (_scopeEl) pressEscape()
      else { _navigate?.(-1); clearFocus() }
    }
    _bDownAt = 0; _bFired = false
  }
  if (justPressed(gp, B.X)) openOptions()
  if (justPressed(gp, B.Y) && !_scopeEl) focusSearch()
  const held = (i) => !!gp.buttons[i]?.pressed
  const heldCount = [B.LB, B.RB, B.MENU, B.VIEW].filter(held).length
  if (heldCount >= 2) _chord = true
  if (!_scopeEl) {
    if (justReleased(gp, B.LB) && !_chord) cycleSidebar(-1)
    if (justReleased(gp, B.RB) && !_chord) cycleSidebar(1)
    if (justPressed(gp, B.LT)) cycleInPageTabs(-1)
    if (justPressed(gp, B.RT)) cycleInPageTabs(1)
    if (justReleased(gp, B.MENU) && !_chord) { _navigate?.('/settings'); clearFocus() }
  }
  if (heldCount === 0) _chord = false

  _prevButtons = gp.buttons.map(x => !!x?.pressed)
}

function startPolling() {
  if (_interval) return
  _interval = setInterval(poll, POLL_MS)
}

function stopPolling() {
  clearInterval(_interval)
  _interval = null
  _prevButtons = []
  _heldDir = null
  _bDownAt = 0
  _bFired = false
}

export function isGamepadActive() { return _active }

export function initGamepadNav({ navigate, onBigPicture }) {
  _navigate = navigate

  const onConnect = () => { _padSeen = true; if (document.visibilityState === 'visible') startPolling() }
  const onDisconnect = () => { if (!connected()) { stopPolling(); clearFocus(); setActive(false); _padSeen = false } }
  // Real mouse or keyboard input hides the ring and the hint bar. Our own
  // synthetic Escape / contextmenu events are untrusted and don't count.
  const onHumanInput = (e) => { if (!e.isTrusted) return; clearFocus(); setActive(false) }
  // Chromium sends a trusted "fake" mousemove whenever the page scrolls or
  // reflows under a still cursor (which moving the ring does), so only a real
  // movement of a few pixels counts.
  // A window that appears under the cursor (shown again after B held, restored, woken by the
  // controller) gets trusted mousemoves of its own: measured, [1, 1] then [0, 0] on a 125%
  // display with the mouse untouched, and more if the mouse moved while KoZo was away. They
  // turned the controller off, so the next button press only woke the ring (1.16.0's release
  // build failed on it). For a moment after the window comes back, moves don't count.
  const SHOWN_GRACE_MS = 600
  let lastX = null, lastY = null, shownAt = 0
  const onMouseMove = (e) => {
    const moved = lastX == null || Math.abs(e.screenX - lastX) + Math.abs(e.screenY - lastY) > 3
    lastX = e.screenX; lastY = e.screenY
    if (moved && Date.now() - shownAt > SHOWN_GRACE_MS) onHumanInput(e)
  }
  // The window is very often hidden behind a fullscreen game while a
  // controller stays connected; no reason to poll for navigation nobody can
  // see. Pause on hide/blur, resume on show/focus (only if a pad is there).
  const onHidden = () => stopPolling()
  // A pad seen once keeps polling on every return to the window, even before Chromium
  // lists it again (it lists a pad only after a button press with the window in front).
  const onVisible = () => {
    shownAt = Date.now()
    if (!_padSeen) return
    // A button still held from before the switch must not fire again.
    const gp = pickPad()
    startPolling()
    if (gp) _prevButtons = gp.buttons.map(x => !!x?.pressed)
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') onVisible()
    else onHidden()
  }
  // The wake combo held while KoZo was in the tray (main process): the pad is
  // certainly there, so start driving at once. It comes as an event, and the page also
  // asks for it once loaded (a window created by the wake can miss the event), so the
  // second one within a few seconds is ignored.
  let lastWakeAt = 0
  const onWake = (info) => {
    if (Date.now() - lastWakeAt < 3000) return
    lastWakeAt = Date.now()
    shownAt = Date.now()
    _padSeen = true
    if (info?.bigPicture) onBigPicture?.()
    startPolling()
    setActive(true)
    setTimeout(() => { if (!_focused) moveFocus('down') }, 300)
  }
  const offWake = window.kozo?.events?.onGamepadWake?.(onWake)
  window.kozo?.api?.controller?.takeWake?.().then(r => { if (r?.ok && r.data) onWake(r.data) }).catch(() => {})
  // The main process saw the controller being used while KoZo is in front (desktop probe):
  // start polling now instead of waiting for Chromium's first gamepadconnected.
  const offActive = window.kozo?.events?.onGamepadActive?.(() => {
    _padSeen = true
    if (document.visibilityState === 'visible') startPolling()
  })

  window.addEventListener('gamepadconnected', onConnect)
  window.addEventListener('gamepaddisconnected', onDisconnect)
  window.addEventListener('mousemove', onMouseMove, { passive: true })
  window.addEventListener('mousedown', onHumanInput, { passive: true })
  window.addEventListener('keydown', onHumanInput, { passive: true })
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('blur', onHidden)
  window.addEventListener('focus', onVisible)
  // A pad already in use (a reload, or setup running again) gets no new
  // gamepadconnected event, so pick polling back up here.
  if (_padSeen && connected() && document.visibilityState === 'visible') startPolling()

  return () => {
    stopPolling()
    clearFocus()
    _navigate = null
    offWake?.()
    offActive?.()
    window.removeEventListener('gamepadconnected', onConnect)
    window.removeEventListener('gamepaddisconnected', onDisconnect)
    window.removeEventListener('mousemove', onMouseMove)
    window.removeEventListener('mousedown', onHumanInput)
    window.removeEventListener('keydown', onHumanInput)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('blur', onHidden)
    window.removeEventListener('focus', onVisible)
  }
}
