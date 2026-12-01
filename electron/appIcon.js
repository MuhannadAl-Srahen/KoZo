'use strict'

// Programmatic KoZo honeycomb icon (7 pointy-top hexagons), the same shape as the
// in-app HoneycombLogo. Used for the window/taskbar icon, the tray icon and KoZo's own
// shortcuts (services/shortcutIcon.js), drawn in the accent color the player picked
// (the maker: "the logo for each color"). The installer and the program file's own
// icon (build/icon.png) stay purple: Windows reads those from the exe.

const zlib = require('zlib')

const PURPLE = '#a78bfa'

// ── Minimal PNG encoder ──────────────────────────────────────────────────────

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

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6  // 8-bit RGBA
  const stride = size * 4 + 1
  const rows = Buffer.alloc(size * stride)
  for (let y = 0; y < size; y++) rgba.copy(rows, y * stride + 1, y * size * 4, (y + 1) * size * 4)
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(rows, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// ── The shape: an alpha mask, 3×3 supersampled ───────────────────────────────
// The shape never depends on the color, so only this slow part is cached; coloring a
// mask takes milliseconds, so changing color never stalls KoZo.

const S = 9, VIS = 7.7
const W = S * Math.sqrt(3)
const CENTERS = [
  [0, 0], [-W, 0], [W, 0],
  [-W / 2, -S * 1.5], [W / 2, -S * 1.5],
  [-W / 2,  S * 1.5], [W / 2,  S * 1.5],
]

// `vis` is the hexes' radius: the rim mask (pale colors) is drawn a little larger at the
// same scale, so it shows as a thin edge around each hex.
function makeMask(size, vis = VIS) {
  const hexes = CENTERS.map(([cx, cy]) =>
    Array.from({ length: 6 }, (_, i) => {
      const a = -Math.PI / 2 + i * (Math.PI / 3)
      return [cx + vis * Math.cos(a), cy + vis * Math.sin(a)]
    })
  )
  const scale = (size * 0.92) / (2 * (W + VIS))
  const c = size / 2
  function inHex(verts, px, py) {
    let hit = false
    for (let i = 0, j = 5; i < 6; j = i++) {
      const [xi, yi] = verts[i]; const [xj, yj] = verts[j]
      if (((yi > py) !== (yj > py)) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) hit = !hit
    }
    return hit
  }
  const SS = 3
  const mask = Buffer.alloc(size * size, 0)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let cover = 0
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const lx = ((x + (sx + 0.5) / SS) - c) / scale
          const ly = ((y + (sy + 0.5) / SS) - c) / scale
          if (hexes.some(h => inHex(h, lx, ly))) cover++
        }
      }
      if (cover) mask[y * size + x] = Math.round((cover / (SS * SS)) * 255)
    }
  }
  return mask
}

// Each mask is drawn once per profile and kept in <userData>/icon-cache (drawing all
// sizes took about 0.3 s, scripts/perf-check.js). Bump MASK_VERSION when the shape changes.
const MASK_VERSION = 1
const RIM_VIS = 8.35
const maskCache = new Map()
function cacheDir() {
  try { return require('path').join(require('electron').app.getPath('userData'), 'icon-cache') } catch { return null }
}
function maskFor(size, rim = false) {
  const key = `${size}${rim ? '-rim' : ''}`
  if (maskCache.has(key)) return maskCache.get(key)
  const fs = require('fs'), path = require('path')
  const dir = cacheDir()
  const file = dir && path.join(dir, `honeycomb-mask-v${MASK_VERSION}-${key}.bin`)
  let mask = null
  if (file) { try { mask = fs.readFileSync(file) } catch {} }
  if (!mask || mask.length !== size * size) {
    mask = makeMask(size, rim ? RIM_VIS : VIS)
    if (file) { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, mask) } catch {} }
  }
  maskCache.set(key, mask)
  return mask
}

// ── The color ────────────────────────────────────────────────────────────────

function hsl(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min
  const l = (max + min) / 2
  const s = d === 0 ? 0 : (l > 0.5 ? d / (2 - max - min) : d / (max + min))
  let h = 0
  if (d !== 0) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6
    else if (max === g) h = ((b - r) / d + 2) / 6
    else h = ((r - g) / d + 4) / 6
  }
  return { h, s, l }
}

function fromHsl(h, s, l) {
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const f = (t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1
    if (t < 1 / 6) return p + (q - p) * 6 * t
    if (t < 1 / 2) return q
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6
    return p
  }
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map(v => Math.round(v * 255))
}

// Pure: the color the icon is drawn in. A missing or broken value is KoZo's purple; a
// very dark color is lifted to the same 42% lightness the app's accent gets
// (AccentColorContext ensureMinContrast) so it still shows on a dark taskbar; a pale one
// (white, pale grey: the same rule as isPale) gets a grey rim so it shows on a light one.
function iconColor(hex) {
  let v = typeof hex === 'string' ? hex.trim().toLowerCase() : ''
  if (/^#[0-9a-f]{3}$/.test(v)) v = '#' + [...v.slice(1)].map(c => c + c).join('')
  if (!/^#[0-9a-f]{6}$/.test(v)) v = PURPLE
  const { h, s, l } = hsl(v)
  let rgb = [1, 3, 5].map(i => parseInt(v.slice(i, i + 2), 16))
  if (l < 0.38) rgb = fromHsl(h, s, 0.42)
  const rim = l > 0.8 && s < 0.15
  return { hex: v, rgb, rim, isDefault: v === PURPLE }
}

const RIM_RGB = [92, 92, 104]

// Pure: an RGBA buffer of the mask filled with the color (the rim under it when given).
function paint(size, mask, rgb, rimMask = null) {
  const out = Buffer.alloc(size * size * 4, 0)
  for (let i = 0; i < size * size; i++) {
    const a = mask[i] / 255
    const ra = rimMask ? (rimMask[i] / 255) * (1 - a) : 0
    const oa = a + ra
    if (oa <= 0) continue
    const o = i * 4
    for (let k = 0; k < 3; k++) out[o + k] = Math.round((rgb[k] * a + RIM_RGB[k] * ra) / oa)
    out[o + 3] = Math.round(oa * 255)
  }
  return out
}

const pngCache = new Map()
// A PNG of the honeycomb at `size` px in the icon color for `hex`.
function honeycombPng(size, hex) {
  const c = iconColor(hex)
  const key = `${c.hex}-${size}`
  if (pngCache.has(key)) return pngCache.get(key)
  const buf = encodePng(size, paint(size, maskFor(size), c.rgb, c.rim ? maskFor(size, true) : null))
  if (pngCache.size > 40) pngCache.clear()
  pngCache.set(key, buf)
  return buf
}

// The old export (purple at `size`), kept for scripts that drew the icon directly.
function makeHoneycombPng(size) { return encodePng(size, paint(size, makeMask(size), iconColor(PURPLE).rgb)) }

// ── Windows .ico (PNG entries), for KoZo's shortcuts ─────────────────────────

const ICO_SIZES = [16, 32, 48, 256]
// Pure: an .ico file holding the given PNGs ({size, png}).
function encodeIco(entries) {
  const head = Buffer.alloc(6)
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(entries.length, 4)
  let offset = 6 + 16 * entries.length
  const dir = entries.map(({ size, png }) => {
    const e = Buffer.alloc(16)
    e[0] = size >= 256 ? 0 : size; e[1] = size >= 256 ? 0 : size
    e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6)
    e.writeUInt32LE(png.length, 8); e.writeUInt32LE(offset, 12)
    offset += png.length
    return e
  })
  return Buffer.concat([head, ...dir, ...entries.map(e => e.png)])
}

// Writes icon-cache/kozo-<color>.ico once and returns its path (null if it can't). Each
// color has its own name because Windows caches a shortcut's icon by its path.
function icoFor(hex) {
  const fs = require('fs'), path = require('path')
  const dir = cacheDir()
  if (!dir) return null
  const file = path.join(dir, `kozo-${iconColor(hex).hex.slice(1)}.ico`)
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, encodeIco(ICO_SIZES.map(size => ({ size, png: honeycombPng(size, hex) }))))
    }
    return file
  } catch { return null }
}

// ── nativeImages ─────────────────────────────────────────────────────────────

function image(sizes, hex) {
  const { nativeImage } = require('electron')
  const img = nativeImage.createFromBuffer(honeycombPng(sizes[0][0], hex), { scaleFactor: sizes[0][1] })
  for (const [size, scaleFactor] of sizes.slice(1)) {
    try { img.addRepresentation({ scaleFactor, buffer: honeycombPng(size, hex) }) } catch {}
  }
  return img
}

let current = null
function savedAccent() {
  try { return require('./db/queries/settings').getSetting('accent_color') || null } catch { return null }
}

// The small tray icon, and the window / taskbar icon. Without a color: the saved accent.
function getTrayImage(hex) {
  const c = hex === undefined ? savedAccent() : hex
  current = iconColor(c).hex
  return image([[32, 1.0], [64, 2.0], [16, 0.5]], c)
}
function getWindowImage(hex) {
  const c = hex === undefined ? savedAccent() : hex
  current = iconColor(c).hex
  return image([[256, 1.0], [64, 1.0], [128, 1.0]], c)
}

// After the accent changes (ipc settings:set): the window and the tray now, KoZo's own
// shortcuts in the background (installed app only). Returns how long the icons took.
function applyAccentIcon(hex) {
  const t0 = Date.now()
  try {
    const win = require('./main').getMainWindow()
    if (win && !win.isDestroyed()) win.setIcon(getWindowImage(hex))
  } catch {}
  try { require('./tray').setIcon(getTrayImage(hex)) } catch {}
  current = iconColor(hex).hex
  const ms = Date.now() - t0
  setTimeout(() => { try { require('./services/shortcutIcon').update(hex) } catch {} }, 0)
  return ms
}

function currentIconColor() { return current }

module.exports = {
  makeHoneycombPng, getTrayImage, getWindowImage, applyAccentIcon, currentIconColor,
  iconColor, honeycombPng, encodeIco, icoFor, makeMask, paint, encodePng, PURPLE,
}
