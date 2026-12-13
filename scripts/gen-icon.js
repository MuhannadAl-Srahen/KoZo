'use strict'

// Generates build/icon.png (256×256 KoZo honeycomb) which electron-builder
// converts into the Windows app + installer icon. Pure Node — no electron — so
// it can run during the build. Run: `node scripts/gen-icon.js`.

const fs   = require('fs')
const path = require('path')
const zlib = require('zlib')

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c
  }
  return t
})()

function crc32(buf) {
  let c = 0xFFFFFFFF
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

function pngChunk(type, data) {
  const t    = Buffer.from(type, 'ascii')
  const body = Buffer.concat([t, data])
  const len  = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const crc  = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, t, data, crc])
}

// `background` [r, g, b] fills the square (the phone's home-screen icons, which must not be
// see-through), and `fill` is how much of it the honeycomb takes (a phone crops the edges).
function makeHoneycombPng(size, { background = null, fill = 0.92, color = [167, 139, 250] } = {}) {
  const [r, g, b] = color   // #a78bfa unless asked
  const pixels = Buffer.alloc(size * size * 4, 0)
  if (background) for (let i = 0; i < size * size; i++) pixels.set([...background, 255], i * 4)

  const S = 9, VIS = 7.7
  const W = S * Math.sqrt(3)
  const centers = [
    [0, 0], [-W, 0], [W, 0],
    [-W / 2, -S * 1.5], [W / 2, -S * 1.5],
    [-W / 2,  S * 1.5], [W / 2,  S * 1.5],
  ]
  const hexes = centers.map(([cx, cy]) =>
    Array.from({ length: 6 }, (_, i) => {
      const a = -Math.PI / 2 + i * (Math.PI / 3)
      return [cx + VIS * Math.cos(a), cy + VIS * Math.sin(a)]
    })
  )

  const halfExtent = W + VIS
  const scale = (size * fill) / (2 * halfExtent)
  const cxp = size / 2, cyp = size / 2

  function inHex(verts, px, py) {
    let hit = false
    for (let i = 0, j = 5; i < 6; j = i++) {
      const [xi, yi] = verts[i]; const [xj, yj] = verts[j]
      if (((yi > py) !== (yj > py)) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) hit = !hit
    }
    return hit
  }

  const SS = 4
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let cover = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const lx = ((x + (sx + 0.5) / SS) - cxp) / scale
          const ly = ((y + (sy + 0.5) / SS) - cyp) / scale
          if (hexes.some(h => inHex(h, lx, ly))) cover++
        }
      }
      if (cover > 0) {
        const i = (y * size + x) * 4
        const a = cover / (SS * SS)
        if (background) {
          pixels[i] = Math.round(r * a + background[0] * (1 - a)); pixels[i + 1] = Math.round(g * a + background[1] * (1 - a)); pixels[i + 2] = Math.round(b * a + background[2] * (1 - a))
        } else {
          pixels[i] = r; pixels[i + 1] = g; pixels[i + 2] = b
          pixels[i + 3] = Math.round(a * 255)
        }
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6

  const rows = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0
    pixels.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4)
  }

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

module.exports = { makeHoneycombPng }

// Run directly (npm run build): the app icon. Required (vite.phone.config.js): just the drawing.
if (require.main === module) {
  const outDir = path.join(__dirname, '..', 'build')
  fs.mkdirSync(outDir, { recursive: true })
  const out = path.join(outDir, 'icon.png')
  fs.writeFileSync(out, makeHoneycombPng(256))
  console.log('Wrote', out)
}
