import React, { useMemo, useState } from 'react'
import { IconBrandGoogleDrive, IconCheck, IconLoader2, IconListDetails, IconLayoutGrid, IconDeviceFloppy } from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import { formatPlaytime, timeAgo } from '../../lib/utils'
import { LIST_STATUSES } from '../../lib/cardModel'
import s from './DriveOffer.module.css'

// After a Google sign-in, when the account holds another PC's backup: three questions, one
// after another. Game List, then Library, then game saves. One with nothing new is skipped,
// and closing the window stops them. Nothing on this PC is removed, and a game already here
// is never added twice (services/libraryMerge).
//
// Each question says what the thing is, then lists every game it would bring, each with a tick
// (the maker: "if I remove like 30 games and it tells me to add them, how can I know their
// names?"). What is left out, or answered with No, is not offered again by itself; Backups > Get
// everything back still lists it, unticked. The saves download in the
// background: the window moves on at once and a bar at the top shows how far it is
// (DriveRestoreBar). Before, a 1.5 GB download held this window open with no way to hide it.

const games = (n) => (n === 1 ? '1 game' : `${n} games`)
export function sizeText(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
const sum = (items, field) => items.reduce((n, i) => n + (i[field] || 0), 0)
const achievements = (n) => (n === 1 ? '1 achievement' : `${n} achievements`)
const dayOf = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

// Each question: its items, the small text beside a name (detail), and what its button says for
// the ticked ones (yes; ready = there is something to add, warn = why it can't).
function questionsFor(offer) {
  const who = offer.pcs?.length > 1 ? 'your other PCs' : (offer.pcs?.[0]?.name || 'your other PC')
  const out = []
  const { list, library, saves } = offer
  if (list?.fresh > 0) {
    out.push({
      key: 'list', Icon: IconListDetails, items: list.items,
      title: `Add these to your Game List?`,
      what: `From the Game List on ${who}. They are not on this PC.`,
      detail: (i) => LIST_STATUSES[i.status]?.label || '',
      yes: (on) => `Add ${games(on.length)}`,
      ready: (on) => on.length > 0,
    })
  }
  if (library && (library.fresh > 0 || library.sessions > 0 || library.unlocks > 0)) {
    // What it adds to games already here comes with any yes.
    const rest = { seconds: library.seconds - sum(library.items, 'seconds'), unlocks: library.unlocks - sum(library.items, 'unlocks'), sessions: library.sessions - sum(library.items, 'sessions') }
    const extra = [rest.seconds > 0 && `${formatPlaytime(rest.seconds)} of playtime`, rest.unlocks > 0 && achievements(rest.unlocks)].filter(Boolean).join(' and ')
    const hasRest = rest.sessions > 0 || rest.unlocks > 0
    out.push({
      key: 'library', Icon: IconLayoutGrid, items: library.items,
      title: library.fresh > 0 ? 'Add these to your Library?' : 'Add your hours from there?',
      what: library.fresh > 0 ? `Games you played on ${who}, with their hours and achievements.` : `You played games you have here on ${who} too.`,
      after: hasRest ? `${library.fresh > 0 ? 'Also adds' : 'Adds'} ${extra || 'details'} to games you already have.` : null,
      detail: (i) => [i.played > 0 && formatPlaytime(i.played), i.unlocks > 0 && achievements(i.unlocks)].filter(Boolean).join(' · '),
      yes: (on) => (on.length ? `Add ${games(on.length)}` : 'Add the hours'),
      ready: (on) => on.length > 0 || hasRest,
    })
  }
  if (saves?.games > 0 && !offer.downloading) {
    out.push({
      key: 'saves', Icon: IconDeviceFloppy, items: saves.items,
      title: 'Download these save backups?',
      what: 'Copies of your progress, kept on Google Drive.',
      after: 'Your current saves are not touched. You put a backup back yourself in Settings, Backups.',
      detail: (i) => [i.at && dayOf(i.at), i.points === 1 ? '1 backup' : `${i.points} backups`, sizeText(i.bytes)].filter(Boolean).join(' · '),
      note: (i) => (i.here ? 'this PC has other backups of it' : ''),
      yes: (on) => (on.length ? `Download ${sizeText(sum(on, 'bytes'))}` : 'Download'),
      ready: (on) => on.length > 0 && (saves.room == null || sum(on, 'bytes') <= saves.room),
      warn: (on) => (saves.room != null && sum(on, 'bytes') > saves.room ? 'Not enough free space on this PC. Untick some.' : null),
    })
  }
  return out
}

// Long enough to need a search box.
const FIND_FROM = 12
function PickList({ question, off, setOff }) {
  const [find, setFind] = useState('')
  const { items } = question
  const q = find.trim().toLowerCase()
  const shown = q ? items.filter(i => i.name.toLowerCase().includes(q)) : items
  const allOn = shown.every(i => !off.has(i.key))
  const change = (keys, on) => setOff(o => { const n = new Set(o); for (const k of keys) { if (on) n.delete(k); else n.add(k) } return n })
  return (
    <div className={s.pick}>
      <div className={s.pickHead}>
        <span>{items.length - items.filter(i => off.has(i.key)).length} of {items.length} chosen</span>
        {items.length > 1 && (
          <button type="button" className={s.link} onClick={() => change(shown.map(i => i.key), !allOn)} data-offer-all>{allOn ? 'Select none' : 'Select all'}</button>
        )}
      </div>
      {items.length >= FIND_FROM && <input type="search" className={s.find} placeholder="Find a game" aria-label="Find a game" value={find} onChange={e => setFind(e.target.value)} />}
      <div className={s.rows}>
        {shown.map(i => {
          const small = [i.removed && 'you removed it or left it out before', question.note?.(i)].filter(Boolean).join(', ')
          return (
            <label key={i.key} className={s.row} data-offer-item={i.name}>
              <input type="checkbox" checked={!off.has(i.key)} onChange={e => change([i.key], e.target.checked)} />
              <span className={s.name}>{i.name}{small && <small>{small}</small>}</span>
              <span className={s.detail}>{question.detail(i)}</span>
            </label>
          )
        })}
        {!shown.length && <p className={s.note}>No game with that name.</p>}
      </div>
    </div>
  )
}

export default function DriveOffer({ offer, onClose }) {
  const questions = useMemo(() => questionsFor(offer), [offer])
  const [index, setIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [added, setAdded] = useState([])
  // The unticked ones. A game removed or left out before starts unticked.
  const [off, setOff] = useState(() => new Set(questions[0]?.items.filter(i => i.removed).map(i => i.key)))

  const question = questions[index]
  const on = question ? question.items.filter(i => !off.has(i.key)) : []
  const warn = question?.warn?.(on)
  // Pages keep their own caches, so a change shows after a reload.
  const changed = added.some(a => a.key !== 'saves')
  const finish = () => { if (changed) window.location.reload(); else onClose() }

  function next(list = added) {
    if (index + 1 < questions.length) {
      setOff(new Set(questions[index + 1].items.filter(i => i.removed).map(i => i.key)))
      setIndex(index + 1)
      return
    }
    if (list.length) setIndex(questions.length)
    else onClose()
  }

  function no() {
    window.kozo?.api?.drive?.declineOffer?.(question.key)
    next()
  }

  async function yes() {
    setBusy(true); setError(null)
    const r = await window.kozo?.api?.drive?.applyOffer?.({ step: question.key, keys: on.map(i => i.key), restoreLook: !!offer.emptyHere })
    setBusy(false)
    if (!r?.ok) { setError(r?.error || "That didn't work. Nothing was changed."); return }
    const d = r.data || {}
    let line = null
    if (question.key === 'list') line = `Game List: ${games(d.list?.fresh ?? 0)} added.`
    if (question.key === 'library') line = `Library: ${games(d.library?.fresh ?? 0)} added${d.library?.seconds > 0 ? `, with ${formatPlaytime(d.library.seconds)} of playtime` : ''}.`
    if (question.key === 'saves') line = `Game saves: ${sizeText(sum(on, 'bytes'))} downloading in the background. The bar at the top shows how far it is.`
    const list = line ? [...added, { key: question.key, line }] : added
    setAdded(list)
    next(list)
  }

  const saved = offer.pcs?.[0]?.at ? `Saved ${timeAgo(offer.pcs[0].at)}.` : null
  const Icon = question?.Icon

  return (
    <Modal title={question ? 'Your other PC' : 'All done'} icon={<IconBrandGoogleDrive size={16} />} width={540}
      onClose={() => { if (!busy) finish() }}
      footer={question
        ? (
          <>
            <button type="button" className={ms.btnCancel} disabled={busy} onClick={no} title="KoZo won't ask about these again. You can still get them in Settings, Backups, Get everything back." data-offer-no>No</button>
            <button type="button" className={ms.btnPrimary} disabled={busy || !question.ready(on)} onClick={yes} data-offer-yes>
              {busy ? <><IconLoader2 size={14} className="spin" /> Adding…</> : question.yes(on)}
            </button>
          </>
        )
        : <button type="button" className={ms.btnPrimary} onClick={finish} data-offer-done><IconCheck size={14} /> {changed ? 'Open my library' : 'Close'}</button>}>
      <div className={s.body} data-drive-offer={question?.key || 'done'}>
        {question ? (
          <>
            {questions.length > 1 && <p className={s.count}>Question {index + 1} of {questions.length}</p>}
            <h3 className={s.title}>{question.title}</h3>
            <p className={s.what}>{Icon && <Icon size={15} stroke={1.8} />}<span>{question.what}</span></p>
            {question.items.length > 0 && <PickList key={question.key} question={question} off={off} setOff={setOff} />}
            {question.after && <p className={s.text}>{question.after}</p>}
            {warn && <p className={s.warn}>{warn}</p>}
            {index === 0 && <p className={s.note}>{saved} What you leave out won't be offered again.</p>}
            {error && <p className={s.warn}>{error}</p>}
          </>
        ) : (
          <ul className={s.done}>{added.map(a => <li key={a.key}><IconCheck size={14} /> {a.line}</li>)}</ul>
        )}
      </div>
    </Modal>
  )
}
