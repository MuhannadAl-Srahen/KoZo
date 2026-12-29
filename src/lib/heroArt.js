import { useEffect, useState } from 'react'
import { fileUrl } from './utils'

// A game's pictures, shared by Big Picture and Your year.

// The upright cover. `card`: the small copy, for a card (lib/useCardCover.js).
export function posterOf(g, { card = false } = {}) {
  if (g?.banner_local_path) return fileUrl(g.banner_local_path, g.banner_rev, { card })
  return g?.banner_url || null
}

// The stored wide art. With its revision: Steam's is rewritten at the same path.
export const heroOf = (g) => (g?.hero_local_path ? fileUrl(g.hero_local_path, g.banner_rev) : null)

// Wide art for a backdrop: the stored hero, else Steam's (asked once per game and remembered),
// else the poster with wide: false, to be blurred so it doesn't look stretched.
const steamHero = new Map()
// Steam's own banner is kept 1920 wide, soft on a bigger screen. `sharp` (Big Picture) asks for the
// 3840 one after a short rest on the game, so scrolling past games downloads nothing, and hands it
// over once it is ready to draw, only when it is the same picture: after a cover change it showed
// the old banner and then the new one. Art the player picked (a time in its name) is never replaced.
const STEAM_FILE = /[\\/]\d+_hero\.jpg$/
const REST_MS = 400
const sharpHero = new Map()   // stored address → the sharper one, null = this copy is already the best
const loaded = async (src, cors) => { const img = new Image(); if (cors) img.crossOrigin = 'anonymous'; img.src = src; await img.decode(); return img }
// `tiny`: the stored picture as 32 x 10 dots, B G R A (steamApi.currentHero).
function looksLike(img, tiny) {
  const c = document.createElement('canvas')
  c.width = 32; c.height = 10
  const ctx = c.getContext('2d')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(img, 0, 0, 32, 10)
  const d = ctx.getImageData(0, 0, 32, 10).data
  let sum = 0
  for (let i = 0; i < d.length; i += 4) sum += Math.abs(d[i] - tiny[i + 2]) + Math.abs(d[i + 1] - tiny[i + 1]) + Math.abs(d[i + 2] - tiny[i])
  return tiny.length === d.length && sum / (d.length * 0.75) < 12
}
async function findSharper(g) {
  if ((await loaded(heroOf(g))).naturalWidth > 2000) return null
  const res = await window.kozo?.api?.steam?.currentHero?.(g.id)
  if (!res?.ok) throw new Error(res?.error)
  const { sharp, tiny } = res.data || {}
  return sharp && looksLike(await loaded(sharp, true), tiny) ? sharp : null
}
export function useHeroArt(g, { sharp = false } = {}) {
  const [, bump] = useState(0)
  const id = g?.steam_app_id
  const stored = heroOf(g)
  const wantSharp = sharp && !!id && STEAM_FILE.test(g?.hero_local_path || '') && window.innerWidth * (window.devicePixelRatio || 1) > 2000
  useEffect(() => {
    if (!wantSharp || sharpHero.has(stored)) return
    let alive = true
    const t = setTimeout(() => {
      findSharper(g).then(src => { sharpHero.set(stored, src); if (alive && src) bump(n => n + 1) }).catch(() => {})   // offline: the stored one stays
    }, REST_MS)
    return () => { alive = false; clearTimeout(t) }
  }, [g?.id, stored, wantSharp])
  useEffect(() => {
    if (!g || g.hero_local_path || !id || steamHero.has(id)) return
    let alive = true
    steamHero.set(id, null)
    window.kozo?.api?.steam?.appAssets?.([id]).then(res => {
      const a = res?.ok ? res.data?.[id] : null
      steamHero.set(id, a?.hero2x || a?.hero || a?.header2x || a?.header || null)
      if (alive) bump(n => n + 1)
    }).catch(() => {})
    return () => { alive = false }
  }, [g?.id, id])
  if (!g) return { src: null, wide: false }
  if (wantSharp && sharpHero.get(stored)) return { src: sharpHero.get(stored), wide: true }
  if (stored) return { src: stored, wide: true }
  if (id && steamHero.get(id)) return { src: steamHero.get(id), wide: true }
  return { src: posterOf(g), wide: false }
}
