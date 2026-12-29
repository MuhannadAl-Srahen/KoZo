// Smooth scrolling KoZo controls, not Chromium's: native scrollTo({ behavior: 'smooth' })
// follows Windows' "Show animations" setting, which is off on many PCs (the maker's
// included), so a shelf change on Big Picture's Home jumped with no slide at all.
// This eases the scroll itself and obeys KoZo's own Animations setting (html[data-motion],
// AppearanceContext): "Off" still jumps, "Soft" and "Heavy" slide.
//
// Used for Big Picture's shelf area (gamepadNav.js showInArea, pages/BigPicture.jsx
// goToShelf). One animation per element: a new target mid-slide starts from where it is.

const runs = new WeakMap()   // element -> { raf, toTop, toLeft }

const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3)

export function stopSmoothScroll(el) {
  const run = runs.get(el)
  if (run) {
    cancelAnimationFrame(run.raf)
    runs.delete(el)
  }
}

// top / left: the target scroll position (omit an axis to leave it alone).
// duration: ms, optional; the default gives a full shelf about 320 ms.
export function smoothScroll(el, { top, left, duration } = {}) {
  if (!el) return
  const maxTop = Math.max(0, el.scrollHeight - el.clientHeight)
  const maxLeft = Math.max(0, el.scrollWidth - el.clientWidth)
  const toTop = top == null ? el.scrollTop : Math.max(0, Math.min(maxTop, top))
  const toLeft = left == null ? el.scrollLeft : Math.max(0, Math.min(maxLeft, left))
  // Already sliding there (e.g. focus moved again within the same row): let it finish instead
  // of restarting the easing and stretching its tail.
  const running = runs.get(el)
  if (running && running.toTop === toTop && running.toLeft === toLeft) return
  stopSmoothScroll(el)
  const fromTop = el.scrollTop
  const fromLeft = el.scrollLeft
  const dist = Math.max(Math.abs(toTop - fromTop), Math.abs(toLeft - fromLeft))
  if (document.documentElement.dataset.motion === 'off' || dist < 1) {
    el.scrollTop = toTop
    el.scrollLeft = toLeft
    return
  }
  const ms = duration ?? Math.min(500, Math.max(260, 220 + dist * 0.35))
  const startedAt = performance.now()
  const run = { raf: 0, toTop, toLeft }
  const step = (now) => {
    // A frame's time can be from just before the start: below 0 the slide first went the wrong way.
    const p = Math.min(1, Math.max(0, (now - startedAt) / ms))
    const k = easeOutCubic(p)
    el.scrollTop = fromTop + (toTop - fromTop) * k
    el.scrollLeft = fromLeft + (toLeft - fromLeft) * k
    if (p < 1) run.raf = requestAnimationFrame(step)
    else runs.delete(el)
  }
  run.raf = requestAnimationFrame(step)
  runs.set(el, run)
}
