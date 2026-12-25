import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import GeneratedCover from '../components/ui/GeneratedCover'
import s from './phone.module.css'

// Small pieces the phone pages share.

// A picture KoZo sent ('img:<sha1>', served by the phone service) or a Steam address.
export function artSrc(v) {
  if (!v) return null
  if (v.startsWith('img:')) return `/v1/img/${v.slice(4)}`
  return /^https:\/\//.test(v) ? v : null
}

// A cover shimmers until its picture arrives, then the picture fades in.
export function Cover({ src, name, className = '', wide = false }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const url = artSrc(src)
  useEffect(() => { setFailed(false); setLoaded(false) }, [url])
  return (
    <div className={`${s.cover} ${wide ? s.coverWide : ''} ${url && !failed && !loaded ? s.coverLoading : ''} ${className}`}>
      {url && !failed
        ? <img src={url} alt="" loading="lazy" decoding="async" className={loaded ? s.imgOn : s.imgOff}
            onLoad={() => setLoaded(true)} onError={() => setFailed(true)}
            ref={el => { if (el?.complete && el.naturalWidth && !loaded) setLoaded(true) }} />
        : <GeneratedCover name={name || ''} compact />}
    </div>
  )
}

export function Chip({ children, tone, className = '' }) {
  return <span className={`${s.chip} ${tone ? s['chip_' + tone] : ''} ${className}`}>{children}</span>
}

export function Waiting() { return <span className={s.waiting}>Waiting for your PC</span> }

export function Empty({ icon, title, text, children }) {
  return (
    <div className={s.empty}>
      {icon}
      <strong>{title}</strong>
      {text && <p>{text}</p>}
      {children}
    </div>
  )
}

export function Tabs({ value, onChange, items, label }) {
  return (
    <div className={s.tabs} role="tablist" aria-label={label}>
      {items.map(t => (
        <button key={t.key} type="button" role="tab" aria-selected={value === t.key}
          className={`${s.tab} ${value === t.key ? s.tabOn : ''}`} onClick={() => onChange(t.key)}>
          {t.label}{t.count != null && <span className={s.tabCount}>{t.count}</span>}
        </button>
      ))}
    </div>
  )
}

export function Search({ value, onChange, placeholder }) {
  return (
    <label className={s.search}>
      <input type="search" value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)}
        autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="search" />
    </label>
  )
}

// The ring fills up from empty when Home opens (styles: ringFill, from --c).
export function LevelRing({ level, progress }) {
  const R = 52, C = 2 * Math.PI * R
  return (
    <div className={s.ring}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r={R} className={s.ringTrack} />
        <circle cx="60" cy="60" r={R} className={s.ringFill} strokeDasharray={C} style={{ '--c': C }} strokeDashoffset={C * (1 - Math.min(100, progress || 0) / 100)} />
      </svg>
      <div className={s.ringText}><b>{level}</b><span>LEVEL</span></div>
    </div>
  )
}

// True while the open sheet slides away (PhoneApp keeps it a moment after closing).
export const SheetLeaving = createContext(false)

// A bottom sheet: springs up, the page behind dims, closes on the backdrop, Escape, or a swipe
// down from its top (it follows the finger; let go past 110 px and it closes). The phone's Back
// button is handled once, in PhoneApp (one history entry for any sheet, so opening one sheet
// from another doesn't close the new one); PhoneApp also slides it out (SheetLeaving).
export function Sheet({ onClose, children, label }) {
  const ref = useRef(null)
  const leaving = useContext(SheetLeaving)
  const [drag, setDrag] = useState(0)
  const start = useRef(null)
  function touchStart(e) {
    const el = ref.current
    start.current = el && el.scrollTop <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null
  }
  function touchMove(e) {
    if (start.current == null) return
    const d = e.touches[0].clientY - start.current
    if (d > 0 && ref.current.scrollTop <= 0) setDrag(d)
    else if (drag) setDrag(0)
  }
  function touchEnd() {
    if (start.current == null) return
    start.current = null
    if (drag > 110) onClose()
    else setDrag(0)
  }
  useEffect(() => {
    const key = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', key)
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', key)
      document.body.style.overflow = prev
    }
  }, [onClose])
  return (
    <div className={`${s.sheetWrap} ${leaving ? s.sheetLeaving : ''}`} role="dialog" aria-modal="true" aria-label={label}>
      <div className={s.sheetBackdrop} onClick={onClose} style={drag && !leaving ? { opacity: Math.max(0.2, 1 - drag / 400) } : undefined} />
      <div className={`${s.sheet} ${drag && !leaving ? s.sheetDragging : ''}`} ref={ref}
        style={drag && !leaving ? { transform: `translateY(${drag}px)` } : undefined}
        onTouchStart={touchStart} onTouchMove={touchMove} onTouchEnd={touchEnd} onTouchCancel={touchEnd}>
        <div className={s.sheetGrip} />
        {children}
      </div>
    </div>
  )
}

export function monthKey(d = new Date()) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` }
export function monthLabel(key) {
  const [y, m] = String(key).split('-').map(Number)
  if (!y || !m) return ''
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: 'long', year: new Date().getFullYear() === y ? undefined : 'numeric' })
}

// "Out now" / "in 3 days" / "Dec 4" from a Steam release text, or null.
export function countdown(release) {
  const t = Date.parse(release || '')
  if (!Number.isFinite(t)) return null
  const days = Math.ceil((t - Date.now()) / 864e5)
  if (days <= 0) return { text: 'Out now', tone: 'ok' }
  if (days === 1) return { text: 'Tomorrow', tone: 'accent' }
  if (days <= 7) return { text: `In ${days} days`, tone: 'accent' }
  if (days <= 60) return { text: `In ${Math.round(days / 7)} weeks`, tone: null }
  return { text: `In ${Math.round(days / 30)} months`, tone: null }
}
