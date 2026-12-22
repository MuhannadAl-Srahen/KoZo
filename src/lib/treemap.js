// Activity's Playtime by game as blocks, each as big as its share of the time (the maker liked
// AsukaAzure's design, with the games' covers instead of colors). Squarified layout (Bruls,
// Huizing and van Wijk): the blocks stay as close to square as the values allow, so a game
// with a small share is a small block rather than a sliver along one edge.

// values: biggest first. Returns one { x, y, w, h } per value, in the same order, filling
// width x height exactly.
export function squarify(values, width, height) {
  const out = values.map(() => ({ x: 0, y: 0, w: 0, h: 0 }))
  const total = values.reduce((a, v) => a + Math.max(0, v || 0), 0)
  if (!total || !(width > 0) || !(height > 0)) return out
  const scale = (width * height) / total
  let x = 0, y = 0, w = width, h = height
  let row = []

  // How far from square the row's worst block is, laid along a side of that length.
  const worst = (r, side) => {
    let sum = 0, max = 0, min = Infinity
    for (const it of r) { sum += it.a; if (it.a > max) max = it.a; if (it.a < min) min = it.a }
    if (!sum || !min) return Infinity
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min))
  }
  const place = (r) => {
    const sum = r.reduce((a, it) => a + it.a, 0)
    if (w >= h) {
      // A column on the left, as wide as the row's area needs.
      const cw = sum / h
      let off = y
      for (const it of r) { const ih = it.a / cw; out[it.i] = { x, y: off, w: cw, h: ih }; off += ih }
      x += cw; w -= cw
    } else {
      // A row along the top.
      const rh = sum / w
      let off = x
      for (const it of r) { const iw = it.a / rh; out[it.i] = { x: off, y, w: iw, h: rh }; off += iw }
      y += rh; h -= rh
    }
  }

  values.forEach((v, i) => {
    const it = { i, a: Math.max(0, v || 0) * scale }
    if (!it.a) return
    const side = Math.min(w, h)
    if (!row.length || worst([...row, it], side) <= worst(row, side)) row.push(it)
    else { place(row); row = [it] }
  })
  if (row.length) place(row)
  return out
}
