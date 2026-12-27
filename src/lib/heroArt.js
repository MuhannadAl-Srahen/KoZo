import { useEffect, useState } from 'react'
import { fileUrl } from './utils'

// A game's pictures, shared by Big Picture and Your year.

// The upright cover. `card`: the small copy, for a card (lib/useCardCover.js).
export function posterOf(g, { card = false } = {}) {
  if (g?.banner_local_path) return fileUrl(g.banner_local_path, g.banner_rev, { card })
  return g?.banner_url || null
}

// Wide art for a backdrop: the stored hero, else Steam's (asked once per game and remembered),
// else the poster with wide: false, to be blurred so it doesn't look stretched.
const steamHero = new Map()
// Steam's own banner is kept 1920 wide, soft on a bigger screen. `sharp` (Big Picture) asks for the
// 3840 one after a short rest on the game, so scrolling past games downloads nothing, and hands it
// over once it is ready to draw. Art the player picked (a time in its name) is never replaced.
const STEAM_FILE = /[\\/]\d+_hero\.jpg$/
const REST_MS = 400
const sharpHero = new Map()   // appid → the sharper address, null = this copy is already the best
const loaded = async (src) => { const img = new Image(); img.src = src; await img.decode(); return img }
async function findSharper(g) {
  if ((await loaded(fileUrl(g.hero_local_path))).naturalWidth > 2000) return null
  const res = await window.kozo?.api?.steam?.appAssets?.([g.steam_app_id])
  const src = res?.ok ? res.data?.[g.steam_app_id]?.hero2x : null
  if (src) await loaded(src)
  return src || null
}
export function useHeroArt(g, { sharp = false } = {}) {
  const [, bump] = useState(0)
  const id = g?.steam_app_id
  const stored = g?.hero_local_path
  const wantSharp = sharp && !!id && STEAM_FILE.test(stored || '') && window.innerWidth * (window.devicePixelRatio || 1) > 2000
  useEffect(() => {
    if (!wantSharp || sharpHero.has(id)) return
    let alive = true
    const t = setTimeout(() => {
      findSharper(g).then(src => { sharpHero.set(id, src); if (alive && src) bump(n => n + 1) }).catch(() => {})   // offline: the stored one stays
    }, REST_MS)
    return () => { alive = false; clearTimeout(t) }
  }, [g?.id, id, wantSharp])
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
  if (wantSharp && sharpHero.get(id)) return { src: sharpHero.get(id), wide: true }
  if (g.hero_local_path) return { src: fileUrl(g.hero_local_path), wide: true }
  if (id && steamHero.get(id)) return { src: steamHero.get(id), wide: true }
  return { src: posterOf(g), wide: false }
}
