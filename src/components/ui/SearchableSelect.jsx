import React, { useState, useRef, useEffect, useId } from 'react'
import { createPortal } from 'react-dom'
import { IconCheck, IconChevronDown, IconSearch, IconX } from '@tabler/icons-react'
import s from './SearchableSelect.module.css'

export default function SearchableSelect({
  value, onChange, options, placeholder = 'All', width = 180, searchable = true,
  clearable = true,   // false for a sort: there is no "nothing" to clear to
}) {
  const [open, setOpen]       = useState(false)
  const [query, setQuery]     = useState('')
  const [pos, setPos]         = useState(null)
  const wrapRef               = useRef(null)
  const triggerRef            = useRef(null)
  const dropdownRef           = useRef(null)
  const inp                   = useRef(null)
  const listId                = useId()
  const [active, setActive]   = useState(0)     // the highlighted row
  // The highlight shows once a key or the mouse moved it. Shown from the start, the chosen row looked
  // hovered with the mouse somewhere else.
  const [marked, setMarked]   = useState(false)
  const byKey                 = useRef(false)   // moved by a key, so the list scrolls along

  const selected = options.find(o => String(o.value) === String(value))
  const filtered = (searchable && query.trim())
    ? options.filter(o => o.label.toLowerCase().includes(query.toLowerCase()))
    : options
  // A choice that can't be empty (a sort) has no placeholder row: it read "Sort by" or "All"
  // among the real options and picking it did nothing useful.
  const first = clearable ? 1 : 0
  const rows = clearable ? [{ value: '', label: placeholder }, ...filtered] : filtered

  // Keys while open: arrows move the highlight, Enter picks it, Escape and Tab close. Caught
  // before anything else sees them, or Escape would close the window the dropdown sits in too.
  const onKeyRef = useRef(null)
  onKeyRef.current = (e) => {
    const take = () => { e.preventDefault(); e.stopImmediatePropagation() }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      take()
      byKey.current = true
      setMarked(true)
      const n = rows.length
      if (e.key === 'ArrowDown') setActive(i => (i + 1 >= n ? 0 : i + 1))
      else setActive(i => (i <= 0 || i > n ? n - 1 : i - 1))
    } else if ((e.key === 'Enter' && !e.isComposing) || (e.key === ' ' && !searchable)) {
      take()
      if (rows[active]) { select(rows[active].value); triggerRef.current?.focus() }
    } else if (e.key === 'Escape') {
      take()
      setOpen(false); setQuery(''); triggerRef.current?.focus()
    } else if (e.key === 'Tab') {
      setOpen(false); setQuery(''); triggerRef.current?.focus()
    }
  }
  useEffect(() => {
    if (!open) return
    const onKey = (e) => onKeyRef.current(e)
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [open])
  useEffect(() => {
    if (!open || !byKey.current) return
    byKey.current = false
    document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' })
  }, [open, active, listId])

  const selectedRow = () => Math.max(0, options.findIndex(o => String(o.value) === String(value)) + first)
  function search(v) {
    setQuery(v)
    setMarked(true)
    byKey.current = true
    setActive(v.trim() ? first : selectedRow())   // the first match, so Enter picks it
  }

  useEffect(() => {
    // Not with a controller: its ring starts on the chosen row, and A on this box opens the keyboard.
    if (open && searchable && !document.documentElement.hasAttribute('data-gamepad')) setTimeout(() => inp.current?.focus(), 10)
  }, [open, searchable])

  // Close on outside click — checks both trigger wrapper AND portal dropdown
  useEffect(() => {
    function onDown(e) {
      const inWrap = wrapRef.current?.contains(e.target)
      const inDrop = dropdownRef.current?.contains(e.target)
      if (!inWrap && !inDrop) { setOpen(false); setQuery('') }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  function handleTrigger(e) {
    if (triggerRef.current) {
      const r = triggerRef.current.getBoundingClientRect()
      // Open upward if there's more space above than below
      const below = window.innerHeight - r.bottom
      const above = r.top
      const openUp = below < 220 && above > below
      setPos({
        left: r.left,
        width: r.width,
        top: openUp ? undefined : r.bottom + 4,
        bottom: openUp ? window.innerHeight - r.top + 4 : undefined,
      })
    }
    if (!open) { byKey.current = true; setActive(selectedRow()); setMarked(!e.detail) }   // detail: a mouse click's count, 0 from a key
    setOpen(v => !v)
    if (open) setQuery('')
  }

  function select(val) {
    onChange(val)
    setOpen(false)
    setQuery('')
  }

  return (
    <div ref={wrapRef} className={s.wrap} style={{ width }}>
      <button
        ref={triggerRef}
        className={`${s.trigger} ${open ? s.triggerOpen : ''}`}
        onClick={handleTrigger}
        onKeyDown={e => { if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); handleTrigger(e) } }}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className={s.triggerLabel} title={selected ? selected.label : placeholder}>
          {selected ? selected.label : <span className={s.triggerPlaceholder}>{placeholder}</span>}
        </span>
        {clearable && value && value !== '' ? (
          <span
            className={s.clear}
            onMouseDown={e => { e.preventDefault(); e.stopPropagation() }}
            onClick={e => { e.preventDefault(); e.stopPropagation(); setOpen(false); setQuery(''); onChange('') }}
            title="Clear"
          >
            <IconX size={11} stroke={2} />
          </span>
        ) : (
          <IconChevronDown size={12} stroke={1.8} className={`${s.chevron} ${open ? s.chevronOpen : ''}`} />
        )}
      </button>

      {open && pos && createPortal(
        <div
          ref={dropdownRef}
          role="listbox"
          data-gpdropdown=""   // lib/gamepadNav.js keeps the ring in here while it's open
          id={listId}
          className={s.dropdown}
          // Only what the measurement pass computes lives inline. The stacking
          // level is CSS (var(--z-popover)) — an inline zIndex here used to
          // shadow it and made the stylesheet's value unreadable/untunable.
          style={{
            position: 'fixed',
            left: pos.left,
            width: Math.max(pos.width, 150),
            top: pos.top,
            bottom: pos.bottom,
          }}
        >
          {/* No hasRing here: the input is auto-focused the moment the dropdown
              opens, so a focus rectangle around this row always renders — its
              offset edges read as a stray line across the dropdown. The open
              dropdown itself is the focus signal. */}
          {searchable && (
            <div className={s.searchRow}>
              <IconSearch size={13} stroke={1.6} className={s.searchIcon} />
              <input
                ref={inp}
                className={s.searchInput}
                placeholder="Search…"
                value={query}
                onChange={e => search(e.target.value)}
                role="combobox" aria-expanded="true" aria-controls={listId} aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
              />
            </div>
          )}
          <div className={s.list}>
            {rows.map((o, i) => {
              const chosen = clearable && i === 0 ? !value : String(o.value) === String(value)
              return (
                <div
                  key={o.value}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={chosen}
                  className={`${s.option} ${chosen ? s.optionActive : ''} ${marked && i === active ? s.optionOn : ''}`}
                  onClick={() => select(o.value)}
                  // A list scrolled by a key slides under a still mouse, which must not take the highlight.
                  onMouseMove={e => { if (e.movementX || e.movementY) { setActive(i); setMarked(true) } }}
                  title={o.label}
                >
                  <span className={s.optionLabel}>{o.label}</span>
                  {chosen && <IconCheck size={14} stroke={2.2} className={s.optionCheck} />}
                </div>
              )
            })}
            {filtered.length === 0 && <div className={s.noResults}>No results</div>}
          </div>
        </div>,
        document.body
      )}
    </div>
  )
}
