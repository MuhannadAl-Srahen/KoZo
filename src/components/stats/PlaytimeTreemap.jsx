import React, { useLayoutEffect, useRef, useState } from 'react'
import { fileUrl, formatPlaytime } from '../../lib/utils'
import { squarify } from '../../lib/treemap'
import GeneratedCover from '../ui/GeneratedCover'
import s from './PlaytimeTreemap.module.css'

// Activity's Playtime by game: one block per game, sized by its share of the time, filled with
// the game's own art (the maker liked AsukaAzure's design, "remove the colors and put the games
// covers"). A wide block gets the stored wide art when there is one, any other the cover.
// More than MAX games: the rest share one last block.
const MAX = 8
const GAP = 6

// The small copy of a cover only where the block is small too: a big block showed it soft.
function artFor(g, wide, w) {
  if (wide && g.hero_local_path) return fileUrl(g.hero_local_path, g.banner_rev)
  return fileUrl(g.banner_local_path, g.banner_rev, { card: w <= 220 }) || g.banner_url || null
}

function Tile({ item, rect, onOpen, i }) {
  const [failed, setFailed] = useState(false)
  const w = rect.w - GAP, h = rect.h - GAP
  if (w <= 0 || h <= 0) return null
  const small = Math.min(w, h)
  const tall = !item.more && w < 96 && h > w * 1.5          // a narrow block: the name runs down its side
  const tiny = !tall && (w < 72 || h < 70)                  // only the time, the name in the tooltip
  const bare = w < 44 || h < 34                             // nothing fits: the tooltip says it all
  const compact = small < 110                               // tighter edges, one line of name
  const src = !item.more && !failed ? artFor(item, w / h > 1.15, w) : null
  const style = {
    left: rect.x, top: rect.y, width: w, height: h, '--i': i,
    '--time': `${Math.round(Math.max(13, Math.min(30, small / 4.2)))}px`,
  }
  const label = item.more ? `${item.count} more games: ${formatPlaytime(item.seconds)}` : `${item.name}: ${formatPlaytime(item.seconds)}`
  const body = (
    <>
      {item.more
        ? null
        : src
          ? <img className={s.art} src={src} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} />
          : <GeneratedCover name={item.name} />}
      <span className={s.shade} aria-hidden="true" />
      {!tiny && !bare && <span className={`${s.name} ${tall ? s.nameTall : ''}`}>{item.more ? `${item.count} more` : item.name}</span>}
      {!bare && <span className={s.time}>{formatPlaytime(item.seconds)}</span>}
    </>
  )
  const cls = `${s.tile} ${compact ? s.compact : ''}`
  if (item.more) return <div className={`${cls} ${s.more}`} style={style} title={label} data-rise="">{body}</div>
  return (
    <button type="button" className={cls} style={style} title={label} aria-label={label}
      onClick={() => onOpen?.(item)} data-gpnav="" data-rise="" data-treemap-game={item.id}>
      {body}
    </button>
  )
}

export default function PlaytimeTreemap({ games, onOpen }) {
  const ref = useRef(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(([e]) => setWidth(Math.round(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const list = (games || []).filter(g => g.seconds > 0)
  const items = list.length > MAX
    ? [...list.slice(0, MAX - 1), { more: true, count: list.length - MAX + 1, seconds: list.slice(MAX - 1).reduce((a, g) => a + g.seconds, 0) }]
    : list
  // Wide windows get a taller map, never so tall it pushes everything else away.
  const height = Math.round(Math.max(190, Math.min(320, width * 0.3)))
  const rects = width ? squarify(items.map(g => g.seconds), width + GAP, height + GAP) : []

  return (
    <div ref={ref} className={s.map} style={{ height }} data-treemap="">
      {rects.map((r, i) => <Tile key={items[i].more ? 'more' : items[i].id} item={items[i]} rect={r} onOpen={onOpen} i={i} />)}
    </div>
  )
}
