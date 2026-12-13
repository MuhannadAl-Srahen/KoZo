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
export function useHeroArt(g) {
  const [, bump] = useState(0)
  const id = g?.steam_app_id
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
  if (g.hero_local_path) return { src: fileUrl(g.hero_local_path), wide: true }
  if (id && steamHero.get(id)) return { src: steamHero.get(id), wide: true }
  return { src: posterOf(g), wide: false }
}
