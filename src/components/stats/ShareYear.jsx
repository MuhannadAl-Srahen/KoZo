import React, { useEffect, useRef, useState } from 'react'
import { IconCheck, IconCopy, IconDeviceFloppy, IconShare2 } from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import GeneratedCover from '../ui/GeneratedCover'
import HoneycombLogo from '../ui/HoneycombLogo'
import { posterOf, useHeroArt } from '../../lib/heroArt'
import { statsOf, wallGames, wallPlan } from '../../lib/yearCard'
import { fmtDate, formatPlaytime } from '../../lib/utils'
import s from './ShareYear.module.css'

// Your year as a picture. A fixed design rather than a capture of the page: it is laid out at its
// real size (1200 wide, 1080 for a story) and only drawn smaller to fit the window, so it comes out
// the same whatever the window or the UI scale. Posters are always whole (a player's ask, issue 51).

const STYLES = [
  { key: 'posters', name: 'Posters', w: 1200, h: 675 },
  { key: 'cinematic', name: 'Cinematic', w: 1200, h: 675 },
  { key: 'wall', name: 'Wall', w: 1200 },
  { key: 'stats', name: 'Numbers', w: 1200, h: 675 },
  { key: 'story', name: 'Story', w: 1080, h: 1920 },
]
const KEY = 'kozo:year:share'
const savedStyle = () => { try { const k = localStorage.getItem(KEY); return STYLES.some(x => x.key === k) ? k : 'posters' } catch { return 'posters' } }

// A whole 2:3 poster. Art of another shape is shown whole too, over a blur of itself.
function Poster({ g }) {
  const src = posterOf(g)
  const [state, setState] = useState(null)   // 'odd' | 'failed'
  return (
    <div className={s.poster} data-share-poster>
      {src && state !== 'failed' ? (
        <>
          {state === 'odd' && <img className={s.posterBack} src={src} alt="" />}
          <img className={s.posterImg} src={src} alt="" onError={() => setState('failed')}
            onLoad={e => { const r = e.target.naturalWidth / e.target.naturalHeight; if (Math.abs(r - 2 / 3) > 0.02) setState('odd') }} />
        </>
      ) : <GeneratedCover name={g.name} />}
    </div>
  )
}

const Brand = ({ d, isNow }) => (
  <div className={s.brand}><HoneycombLogo size={40} /><b>KoZo</b><span>{d.year}{isNow ? ' so far' : ''}</span></div>
)
const Hours = ({ d }) => (
  <div className={s.hours}><b>{d.seconds > 0 ? formatPlaytime(d.seconds) : d.achievements || d.finished.length}</b>
    <span>{d.seconds > 0 ? 'played' : d.achievements ? 'achievements' : 'games finished'}</span></div>
)
const Numbers = ({ d, max = 6 }) => (
  <div className={s.numbers}>{statsOf(d).slice(0, max).map(x => <div key={x.key}><b>{x.value.toLocaleString()}</b><span>{x.label}</span></div>)}</div>
)
function Backdrop({ g, soft }) {
  const { src, wide } = useHeroArt(g)
  return src ? <img className={wide && !soft ? s.backImg : s.backSoft} src={src} alt="" /> : null
}

function Card({ style, d, isNow }) {
  const tops = d.topGames.length ? d.topGames : d.finished
  const first = tops[0] || null
  const brand = <Brand d={d} isNow={isNow} />
  if (style === 'cinematic') return (
    <>
      <Backdrop g={first} /><span className={s.cineShade} />
      {brand}
      <div className={s.cineBottom}>
        <div className={s.cineText}>
          <Hours d={d} />
          {first && d.seconds > 0 && <p>Most played: <b>{first.name}</b></p>}
          <Numbers d={d} max={4} />
        </div>
        {tops.length > 1 && <div className={s.cinePosters}>{tops.slice(0, 3).map((g, i) => <Poster key={g.id || i} g={g} />)}</div>}
      </div>
    </>
  )
  if (style === 'wall') {
    const all = wallGames(d)
    const { cols, count } = wallPlan(all.length)
    return (
      <>
        <div className={s.wallHead}>{brand}<Hours d={d} /></div>
        {count > 0 && (
          <div className={s.wallGrid} style={{ gridTemplateColumns: `repeat(${cols}, 1fr)` }}>
            {all.slice(0, count).map((g, i) => <Poster key={i} g={g} />)}
          </div>
        )}
        <Numbers d={d} />
      </>
    )
  }
  if (style === 'stats') {
    const max = Math.max(...d.months, 1)
    return (
      <>
        <span className={s.glow} />
        {brand}
        <div className={s.statsMain}><Hours d={d} /><Numbers d={d} /></div>
        {d.seconds > 0 && (
          <div className={s.bars}>
            {d.months.map((m, i) => (
              <div key={i}>
                <span className={s.barBox}>
                  <i className={d.busiestMonth === i + 1 ? s.barTop : ''} style={{ height: m > 0 ? `${Math.max(4, (m / max) * 100)}%` : 3, opacity: m > 0 ? undefined : 0.3 }} />
                </span>
                <em>{fmtDate(new Date(2024, i, 1), { month: 'short' }, 'en-US')}</em>
              </div>
            ))}
          </div>
        )}
      </>
    )
  }
  if (style === 'story') return (
    <>
      <Backdrop g={first} soft /><span className={s.storyShade} />
      {brand}
      {first && (
        <div className={s.storyFirst}>
          <Poster g={first} /><b>{first.name}</b>
          <span>{d.seconds > 0 ? `Most played, ${formatPlaytime(first.seconds)}` : 'Finished'}</span>
        </div>
      )}
      <Hours d={d} />
      <Numbers d={d} />
      {tops.length > 1 && <div className={s.storyMore}>{tops.slice(1, 5).map((g, i) => <Poster key={g.id || i} g={g} />)}</div>}
    </>
  )
  return (
    <>
      <span className={s.glow} />
      <div className={s.postersText}>{brand}<Hours d={d} /><Numbers d={d} /></div>
      <div className={s.postersRow}>
        {tops.slice(0, 3).map((g, i) => (
          <div key={g.id || i} className={s.named}><Poster g={g} /><b>{g.name}</b><span>{g.seconds > 0 ? formatPlaytime(g.seconds) : 'Finished'}</span></div>
        ))}
      </div>
    </>
  )
}

export default function ShareYear({ d, isNow, onClose }) {
  const frame = useRef(null), stage = useRef(null), card = useRef(null)
  const [style, setStyle] = useState(savedStyle)
  const [state, setState] = useState(null)   // { busy } | { done } | { error }
  const [box, setBox] = useState({ w: 700, h: 400, card: 675 })
  const look = STYLES.find(x => x.key === style)
  const height = look.h || box.card
  const scale = Math.min(box.w / look.w, box.h / height, 1)

  useEffect(() => {
    const measure = () => setBox({
      w: stage.current?.clientWidth || 700,
      h: Math.max(220, window.innerHeight - 290),
      card: card.current?.offsetHeight || 675,
    })
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(stage.current)
    ro.observe(card.current)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  }, [style])

  function pick(k) { setStyle(k); setState(null); try { localStorage.setItem(KEY, k) } catch {} }

  async function take(action) {
    setState({ busy: action })
    const r = frame.current?.getBoundingClientRect()
    const zoom = window.kozo?.ui?.getZoom?.() || 1
    const res = await window.kozo?.api?.stats?.captureCard?.(
      r && { x: r.left * zoom, y: r.top * zoom, width: r.width * zoom, height: r.height * zoom, out: look.w, outHeight: height },
      action, d.year,
    )
    if (!res?.ok) setState({ error: res?.error || 'Could not make the picture.' })
    else if (res.data?.canceled) setState(null)
    else setState({ done: action })
  }

  return (
    <Modal
      title="Share your year"
      icon={<IconShare2 size={17} stroke={1.6} />}
      onClose={onClose}
      width={880}
      footer={
        <div className={s.footer}>
          {state?.done && <span className={s.done}><IconCheck size={14} /> {state.done === 'copy' ? 'Copied. Paste it anywhere.' : 'Saved.'}</span>}
          {state?.error && <span className={s.error}>{state.error}</span>}
          <div className={s.spacer} />
          <button className={ms.btnCancel} onClick={onClose}>Close</button>
          <button className={ms.btnGhost} disabled={!!state?.busy} onClick={() => take('copy')}><IconCopy size={14} /> Copy image</button>
          <button className={ms.btnPrimary} disabled={!!state?.busy} onClick={() => take('save')}><IconDeviceFloppy size={14} /> Save image</button>
        </div>
      }
    >
      <div className={s.styles} role="group" aria-label="Style">
        {STYLES.map(x => (
          <button key={x.key} type="button" data-gpnav aria-pressed={x.key === style} data-share-style={x.key}
            className={`${s.styleBtn} ${x.key === style ? s.styleOn : ''}`} onClick={() => pick(x.key)}>{x.name}</button>
        ))}
      </div>
      <div ref={stage} className={s.stage}>
        <div ref={frame} className={s.frame} data-share-card={style} style={{ width: Math.floor(look.w * scale), height: Math.floor(height * scale) }}>
          <div ref={card} className={`${s.card} ${s[style]}`} style={{ width: look.w, height: look.h, transform: `scale(${scale})` }}>
            <Card key={style} style={style} d={d} isNow={isNow} />
          </div>
        </div>
      </div>
    </Modal>
  )
}
