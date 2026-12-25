import React, { useMemo, useState } from 'react'
import { IconBrandGoogleDrive, IconCheck, IconLoader2, IconListDetails, IconLayoutGrid, IconDeviceFloppy } from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import { formatPlaytime, timeAgo } from '../../lib/utils'
import s from './DriveOffer.module.css'

// After a Google sign-in, when the account holds another PC's backup: three questions, one
// after another. Game List, then Library, then game saves. One with nothing new is skipped,
// and closing the window stops them. Nothing on this PC is removed, and a game already here
// is never added twice (services/libraryMerge).
//
// Each question says what the thing is before what it adds, with a few of the games by name
// (the maker: "be more descriptive of what they are for"). The saves download in the
// background: the window moves on at once and a bar at the top shows how far it is
// (DriveRestoreBar). Before, a 1.5 GB download held this window open with no way to hide it.

const games = (n) => (n === 1 ? '1 game' : `${n} games`)
export function sizeText(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}
const like = (names, fresh) => {
  if (!names?.length) return ''
  const shown = names.join(', ')
  return fresh > names.length ? `, like ${shown}` : `: ${shown}`
}

function questionsFor(offer) {
  const who = offer.pcs?.length > 1 ? 'your other PCs' : (offer.pcs?.[0]?.name || 'your other PC')
  const out = []
  const { list, library, saves } = offer
  if (list?.fresh > 0) {
    out.push({
      key: 'list', Icon: IconListDetails,
      title: `Add the Game List from ${who}?`,
      what: 'The Game List is the games you want to play, are waiting for or have rated, with your monthly plans and price alerts.',
      text: `${games(list.total)} on it, ${list.fresh} not on this PC${like(list.names, list.fresh)}. Games you already have won't be added twice.`,
      yes: `Yes, add ${games(list.fresh)}`,
    })
  }
  if (library && (library.fresh > 0 || library.sessions > 0 || library.unlocks > 0)) {
    const extra = [library.seconds > 0 && `${formatPlaytime(library.seconds)} of playtime`, library.unlocks > 0 && (library.unlocks === 1 ? '1 achievement' : `${library.unlocks} achievements`)].filter(Boolean).join(' and ')
    out.push({
      key: 'library', Icon: IconLayoutGrid,
      title: `Add the Library from ${who}?`,
      what: 'The Library is the games you played, with their hours, sessions and achievements. They count toward your level, streaks and Your Year here too.',
      text: library.fresh > 0
        ? `${games(library.total)}, ${library.fresh} not on this PC${like(library.names, library.fresh)}.${extra ? ` This adds ${extra}.` : ''}`
        : `No new games, but it adds ${extra || 'details'} to games you have here.`,
      after: library.fresh > 0 ? "Games that aren't installed here are added as not installed, and KoZo won't ask you about them." : null,
      yes: library.fresh > 0 ? `Yes, add ${games(library.fresh)}` : 'Yes, add it',
    })
  }
  if (saves?.games > 0 && !offer.downloading) {
    out.push({
      key: 'saves', Icon: IconDeviceFloppy,
      title: 'Add the game saves from Google Drive?',
      what: 'Copies of your progress in each game, which KoZo backed up to Google Drive.',
      text: `Backups for ${games(saves.games)}, ${sizeText(saves.bytes)}. They download in the background: you can close this and keep using KoZo, and a bar at the top shows how far it is.`,
      after: 'They are kept as backups: your current saves stay until you put one back (Settings, Backups).',
      warn: saves.enough ? null : `This PC needs ${sizeText(saves.needs)} free for that.`,
      yes: `Yes, download ${sizeText(saves.bytes)}`,
    })
  }
  return out
}

export default function DriveOffer({ offer, onClose }) {
  const questions = useMemo(() => questionsFor(offer), [offer])
  const [index, setIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [added, setAdded] = useState([])

  const question = questions[index]
  // Pages keep their own caches, so a change shows after a reload.
  const changed = added.some(a => a.key !== 'saves')
  const finish = () => { if (changed) window.location.reload(); else onClose() }

  function next(list = added) {
    if (index + 1 < questions.length) { setIndex(index + 1); return }
    if (list.length) setIndex(questions.length)
    else onClose()
  }

  async function yes() {
    setBusy(true); setError(null)
    const r = await window.kozo?.api?.drive?.applyOffer?.({ step: question.key, restoreLook: !!offer.emptyHere })
    setBusy(false)
    if (!r?.ok) { setError(r?.error || "That didn't work. Nothing was changed."); return }
    const d = r.data || {}
    let line = null
    if (question.key === 'list') line = `Game List: ${games(d.list?.fresh ?? 0)} added.`
    if (question.key === 'library') line = `Library: ${games(d.library?.fresh ?? 0)} added${d.library?.seconds > 0 ? `, with ${formatPlaytime(d.library.seconds)} of playtime` : ''}.`
    if (question.key === 'saves') line = `Game saves: ${sizeText(offer.saves.bytes)} downloading in the background. The bar at the top shows how far it is.`
    const list = line ? [...added, { key: question.key, line }] : added
    setAdded(list)
    next(list)
  }

  const saved = offer.pcs?.[0]?.at ? `Saved ${timeAgo(offer.pcs[0].at)}.` : null
  const Icon = question?.Icon

  return (
    <Modal title={question ? 'Your other PC' : 'All done'} icon={<IconBrandGoogleDrive size={16} />} width={500}
      onClose={() => { if (!busy) finish() }}
      footer={question
        ? (
          <>
            <button type="button" className={ms.btnCancel} disabled={busy} onClick={() => next()} data-offer-no>No</button>
            <button type="button" className={ms.btnPrimary} disabled={busy || !!question.warn} onClick={yes} data-offer-yes>
              {busy ? <><IconLoader2 size={14} className="spin" /> Adding…</> : question.yes}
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
            <p className={s.text}>{question.text}</p>
            {question.after && <p className={s.text}>{question.after}</p>}
            {question.warn && <p className={s.warn}>{question.warn}</p>}
            {index === 0 && <p className={s.note}>{saved} Nothing on this PC gets removed.</p>}
            {error && <p className={s.warn}>{error}</p>}
          </>
        ) : (
          <ul className={s.done}>{added.map(a => <li key={a.key}><IconCheck size={14} /> {a.line}</li>)}</ul>
        )}
      </div>
    </Modal>
  )
}
