import React, { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { IconArrowBigUp, IconBackspace, IconCheck, IconSpace, IconX } from '@tabler/icons-react'
import s from './OnScreenKeyboard.module.css'

// Type with a controller, in any text field: lib/gamepadNav.js sends `kozo:pad-type` with the field
// when A or Y lands on one. It treats this as a dialog, so the ring stays on the keys; B is Done,
// and X / Y / LB press the keys marked `data-osk`. The field keeps the page's focus and gets every
// change as if it were typed, so a search filters behind the keyboard while you type.
const LETTERS = ['1234567890', 'qwertyuiop', 'asdfghjkl', "zxcvbnm-'."]
const SYMBOLS = ['1234567890', '@#$%&*()_+', '-=/\\:;!?~', `"',.[]{}<>`]

// React only hears of a change made through the element's own setter.
function setFieldValue(el, value) {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement
  Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export default function OnScreenKeyboard() {
  const [field, setField] = useState(null)
  const [text, setText] = useState('')
  const [upper, setUpper] = useState(false)
  const [symbols, setSymbols] = useState(false)
  const fieldRef = useRef(null)
  fieldRef.current = field

  // Leaving the field is what saves a rename or a note, so Done does that too.
  const done = useCallback(() => {
    fieldRef.current?.blur()
    setField(null)
  }, [])

  useEffect(() => {
    const open = (e) => {
      const el = e.detail.el
      setText(el.value)
      setUpper(false)
      setSymbols(false)
      setField(el)
    }
    window.addEventListener('kozo:pad-type', open)
    window.addEventListener('kozo:pad-type-done', done)
    return () => {
      window.removeEventListener('kozo:pad-type', open)
      window.removeEventListener('kozo:pad-type-done', done)
    }
  }, [done])

  // A real key: the person has a keyboard, and the field already has the focus.
  useEffect(() => {
    if (!field) return
    const onKey = (e) => {
      if (!e.isTrusted) return
      if (e.key === 'Escape') { e.stopImmediatePropagation(); done() } else setField(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [field, done])

  if (!field) return null

  function change(next) {
    if (!document.contains(field)) { setField(null); return }
    const value = field.maxLength > 0 ? next.slice(0, field.maxLength) : next
    setText(value)
    setFieldValue(field, value)
  }

  const label = field.getAttribute('aria-label') || field.placeholder || 'Type here'
  const shown = field.type === 'password' ? '•'.repeat(text.length) : text
  return createPortal(
    <div className={s.backdrop} onClick={done}>
      <div className={s.panel} role="dialog" aria-label="Keyboard" data-osk-panel="" onClick={e => e.stopPropagation()}>
        <div className={s.field}>
          <span className={s.text}>{shown || <span className={s.placeholder}>{label}</span>}</span>
          <span className={s.caret} />
        </div>
        <div className={s.keys}>
          {(symbols ? SYMBOLS : LETTERS).map((row, r) => (
            <div key={r} className={s.row}>
              {row.split('').map((k, i) => {
                const key = upper ? k.toUpperCase() : k
                return (
                  <button key={i} type="button" className={s.key} onClick={() => change(text + key)}
                    data-gpautofocus={r === 1 && i === 0 ? '' : undefined}>{key}</button>
                )
              })}
            </div>
          ))}
          <div className={s.row}>
            <button type="button" className={`${s.key} ${upper ? s.on : ''}`} onClick={() => setUpper(u => !u)} aria-pressed={upper} aria-label="Capital letters" data-osk="shift"><IconArrowBigUp size={20} /></button>
            <button type="button" className={`${s.key} ${s.wide} ${symbols ? s.on : ''}`} onClick={() => setSymbols(v => !v)} aria-pressed={symbols}>{symbols ? 'abc' : '#+='}</button>
            <button type="button" className={`${s.key} ${s.wide}`} onClick={() => change(text + ' ')} data-osk="space"><IconSpace size={20} /> Space</button>
            <button type="button" className={`${s.key} ${s.wide}`} onClick={() => change(text.slice(0, -1))} data-osk="delete"><IconBackspace size={20} /> Delete</button>
            <button type="button" className={`${s.key} ${s.wide}`} onClick={() => change('')}><IconX size={20} /> Clear</button>
            <button type="button" className={`${s.key} ${s.wide} ${s.done}`} onClick={done}><IconCheck size={20} /> Done</button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}
