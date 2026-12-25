// The price history chart's arithmetic (components/game/PriceChart.jsx), pure so it can be checked
// without a window. A price holds from the day it changed until the next change, so the line is
// made of steps, never slopes: a slope would show prices the game never had.

const DAY = 86400000
export const ZOOMS = [
  { key: '6m', label: '6m', days: 183, words: '6 months' },
  { key: '1y', label: '1y', days: 365, words: 'a year' },
  { key: '2y', label: '2y', days: 731, words: '2 years' },
  { key: 'all', label: 'All', days: null, words: null },
]

// The spans on screen: { from, to, cents, regular, pct }. The price already in force when the
// window opens starts at its left edge. cents null = Steam didn't sell it then (a gap).
export function spansIn(points, from, to) {
  const out = []
  points.forEach((p, i) => {
    const end = i + 1 < points.length ? points[i + 1].at : to
    const a = Math.max(p.at, from), b = Math.min(end, to)
    if (b < a || (b === a && i + 1 < points.length)) return
    out.push({ from: a, to: b, cents: p.cents, regular: p.regular, pct: p.pct, since: p.at })
  })
  return out
}

export function windowFor(points, zoom, now) {
  const first = points[0]?.at ?? now
  const days = ZOOMS.find(z => z.key === zoom)?.days
  return { from: days ? Math.max(first, now - days * DAY) : first, to: now }
}

// Zooms that would show something the one before doesn't: a game out for 4 months needs no "2y".
export function zoomsFor(points, now) {
  const age = now - (points[0]?.at ?? now)
  return ZOOMS.filter((z, i) => z.days == null || i === 0 || age > ZOOMS[i - 1].days * DAY)
    .filter((z, _i, all) => z.days != null || age > (all[all.length - 2]?.days ?? 0) * DAY)
}

// The lowest price in the window, with the last day it began.
export function lowestIn(spans) {
  let low = null
  for (const s of spans) if (s.cents != null && (low == null || s.cents <= low.cents)) low = s
  return low
}

// Round steps for the money axis, always from zero.
export function moneyTicks(max, want = 4) {
  if (!(max > 0)) return [0]
  const raw = max / want
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(x => x >= raw) || raw
  const out = []
  for (let v = 0; v < max + step * 0.999; v += step) out.push(Math.round(v))
  return out
}

// Dates along the bottom: the first of a month or of a year, as many as there is room for.
export function dateTicks(from, to, room) {
  const months = (to - from) / (30.4 * DAY)
  const step = [1, 2, 3, 6, 12, 24, 36].find(n => months / n <= room) || 48
  const d = new Date(from)
  let m = new Date(d.getFullYear(), d.getMonth() + 1, 1)
  const out = []
  while (m.getTime() < to) {
    const idx = m.getFullYear() * 12 + m.getMonth()
    if (idx % step === 0) out.push({ at: m.getTime(), year: step >= 12 || m.getMonth() === 0 })
    m = new Date(m.getFullYear(), m.getMonth() + 1, 1)
  }
  return out
}

export function spanAt(spans, at) {
  return spans.find(s => at >= s.from && at < s.to) || spans[spans.length - 1] || null
}

// The line: across for as long as a price held, straight up or down when it changed, lifted
// over a time with no price.
export function stepPath(spans, x, y) {
  let d = '', pen = false
  for (const s of spans) {
    if (s.cents == null) { pen = false; continue }
    d += `${pen ? 'V' : `M${x(s.from).toFixed(1)} `}${y(s.cents).toFixed(1)}H${x(s.to).toFixed(1)}`
    pen = true
  }
  return d
}
// The fill under it, one closed shape per stretch with a price.
export function areaPath(spans, x, y, floor) {
  let d = '', start = null, last = null
  const close = () => { if (start != null) d += `H${x(last).toFixed(1)}V${floor}H${x(start).toFixed(1)}Z`; start = null }
  for (const s of spans) {
    if (s.cents == null) { close(); continue }
    if (start == null) { start = s.from; d += `M${x(s.from).toFixed(1)} ${floor}` }
    d += `H${x(s.from).toFixed(1)}V${y(s.cents).toFixed(1)}`
    last = s.to
  }
  close()
  return d
}
