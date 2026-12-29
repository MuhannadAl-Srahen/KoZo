import React, { useState, useEffect } from 'react'
import {
  IconDeviceFloppy, IconFolderOpen, IconArchive, IconRestore, IconTrash, IconLoader2,
  IconAlertTriangle, IconCheck, IconX, IconFolderPlus, IconEye, IconArrowBackUp,
} from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import Switch from '../ui/Switch'
import { timeAgo } from '../../lib/utils'
import s from './SaveManagerModal.module.css'

// One game's save backups (services/saveVault.js). What people open it for comes first: the last
// backup and one Restore, then a plain yes, then Undo. The rest is closed until asked for (the
// maker, twice: getting a save back is "kind hard, make it simpler"): older backups, and the save
// folder, which KoZo finds by itself (the known-locations list first, then a folder-name search).

export function fmtBytes(b) {
  if (!b) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB']
  let i = 0, n = b
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`
}

const REASONS = {
  'before-play': 'before playing', 'after-play': 'after playing', 'manual': 'made by you',
  'before-restore': 'your save before a restore', 'before-steam': 'before Steam', 'auto': 'automatic',
}

function dayLabel(iso) {
  const d = new Date(iso), today = new Date()
  const y = new Date(today); y.setDate(today.getDate() - 1)
  if (d.toDateString() === today.toDateString()) return 'Today'
  if (d.toDateString() === y.toDateString()) return 'Yesterday'
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', year: d.getFullYear() !== today.getFullYear() ? 'numeric' : undefined })
}

const whenLabel = (iso) => `${dayLabel(iso)}, ${new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
const backups = (n) => `${n} backup${n === 1 ? '' : 's'}`

export default function SaveManagerModal({ game, onClose }) {
  const [found, setFound]       = useState(null)   // { locations, confirmed }
  const [snaps, setSnaps]       = useState(null)
  const [bytes, setBytes]       = useState(0)
  const [editing, setEditing]   = useState(false)
  const [picked, setPicked]     = useState(new Set())
  const [busy, setBusy]         = useState('')
  const [msg, setMsg]           = useState(null)    // { type: 'ok'|'err', text }
  const [restoreOf, setRestoreOf] = useState(null)  // { id, diff }
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [folderOpen, setFolderOpen] = useState(false)
  const [undo, setUndo] = useState(null)            // the "Before a restore" point a restore just made

  async function loadAll() {
    const [loc, bk] = await Promise.all([
      window.kozo?.api?.saves?.find(game.id),
      window.kozo?.api?.saves?.listBackups(game.id),
    ])
    const f = loc?.ok ? loc.data : { locations: [], confirmed: [] }
    setFound(f)
    const list = bk?.ok ? bk.data.snapshots : []
    setSnaps(list)
    setBytes(bk?.ok ? bk.data.bytes : 0)
    if (!f.confirmed.length) {
      setEditing(true)
      if (!f.off && !list.length) setFolderOpen(true)   // nothing else to show: this is what's missing
      // Pre-tick the known location(s), else the best candidate.
      const known = f.locations.filter(l => l.known).map(l => l.path)
      setPicked(new Set(known.length ? known : f.locations.slice(0, 1).map(l => l.path)))
    }
    return list
  }
  useEffect(() => {
    loadAll()
    window.addEventListener('focus', loadAll)
    return () => window.removeEventListener('focus', loadAll)
  }, [])

  // This game's automatic backups. Turning them off deletes nothing by itself: it asks what to do
  // with the ones there are (keep them, or delete them here and on Google Drive, asked twice).
  const [ask, setAsk] = useState(null)   // null | 'keep' | 'sure'
  async function setOff(off) {
    setMsg(null); setAsk(null)
    const res = await window.kozo?.api?.saves?.setOff(game.id, off)
    if (!res?.ok) { setMsg({ type: 'err', text: res?.error || 'Could not change that' }); return }
    setFound(f => ({ ...f, off }))
    if (off && snaps?.length) setAsk('keep')
  }
  async function deleteAll() {
    setBusy('all'); setMsg(null)
    const res = await window.kozo?.api?.saves?.deleteAll(game.id)
    setBusy(''); setAsk(null); setUndo(null); setRestoreOf(null)
    if (res?.ok) setMsg({ type: 'ok', text: "Backups deleted, on Google Drive too. Your save in the game is untouched." })
    else setMsg({ type: 'err', text: res?.error || 'Could not delete them' })
    loadAll()
  }

  async function savePaths(paths) {
    const res = await window.kozo?.api?.saves?.setPaths(game.id, paths)
    if (res?.ok) { setEditing(false); setMsg({ type: 'ok', text: 'Saved. Backups use this folder now.' }); loadAll() }
    else setMsg({ type: 'err', text: res?.error || 'Could not save that' })
  }
  async function addFolder() {
    const res = await window.kozo?.api?.dialog?.pickFolder?.()
    const dir = res?.ok ? res.data : null
    if (!dir) return
    setPicked(p => new Set([...p, dir]))
    setFound(f => ({ ...f, locations: [{ path: dir, source: 'Chosen by you', files: null }, ...f.locations.filter(l => l.path !== dir)] }))
  }

  async function doBackup() {
    setBusy('backup'); setMsg(null)
    const res = await window.kozo?.api?.saves?.backup(game.id)
    setBusy('')
    if (res?.ok) { setMsg({ type: 'ok', text: `Backed up ${res.data.files} file${res.data.files === 1 ? '' : 's'}.` }); loadAll() }
    else setMsg({ type: 'err', text: res?.error || 'Backup failed' })
  }

  async function askRestore(id) {
    setRestoreOf({ id, diff: null }); setConfirmDelete(null)
    const res = await window.kozo?.api?.saves?.compare(game.id, id)
    setRestoreOf(r => (r?.id === id ? { id, diff: res?.ok ? res.data : { error: res?.error } } : r))
  }
  async function doRestore(id, { isUndo = false } = {}) {
    setBusy('rs:' + id); setMsg(null)
    const res = await window.kozo?.api?.saves?.restore(game.id, id)
    setBusy(''); setRestoreOf(null)
    if (!res?.ok) { setMsg({ type: 'err', text: res?.error || 'Restore failed' }); return }
    const list = await loadAll()
    if (isUndo) { setUndo(null); setMsg({ type: 'ok', text: 'Undone. Your save is back to how it was before the restore.' }); return }
    // The save that was there a moment ago: the newest "Before a restore" point.
    const before = (list || []).find(x => x.reason === 'before-restore')
    setUndo(before?.id || null)
    setMsg({ type: 'ok', text: 'Save restored. Start the game to play from it.' })
  }

  // One plain sentence, then yes. Under the last backup and under any older one.
  function restoreBox(b) {
    if (restoreOf?.id !== b.id) return null
    const { diff } = restoreOf
    const same = diff && !diff.error && diff.changed + diff.missing + diff.extra === 0
    return (
      <div className={s.restoreBox}>
        {!diff ? <span><IconLoader2 size={13} className="spin" /> Checking your save…</span>
          : diff.error ? <span>{diff.error}</span>
          : same ? <span>Your save is already the same as this backup.</span>
          : <span>Close the game first. Your save goes back to <strong>{whenLabel(b.createdAt)}</strong>. The one you have now is kept, so you can undo.</span>}
        <span className={s.spacer} />
        <button className={s.ghostBtn} onClick={() => setRestoreOf(null)}>{same ? 'OK' : 'Cancel'}</button>
        {!same && (
          <button className={s.confirmBtn} disabled={!diff || diff.error || busy === 'rs:' + b.id} onClick={() => doRestore(b.id)} data-restore-confirm="">
            {busy === 'rs:' + b.id ? <IconLoader2 size={13} className="spin" /> : <IconRestore size={13} />} Yes, restore
          </button>
        )}
      </div>
    )
  }
  async function doDelete(id) {
    setBusy('del:' + id)
    await window.kozo?.api?.saves?.deleteBackup(game.id, id)
    setBusy(''); setConfirmDelete(null)
    loadAll()
  }

  const confirmed = found?.confirmed || []
  // The newest real backup: a "Before a restore" copy is what Undo is for, not what to restore.
  const newest = (snaps || []).find(x => x.reason !== 'before-restore') || snaps?.[0] || null
  const older = (snaps || []).filter(x => x.id !== newest?.id)

  return (
    <Modal
      title={`Saves: ${game.name}`}
      icon={<IconDeviceFloppy size={17} stroke={1.6} />}
      onClose={onClose}
      width={720}
      footer={
        <div className={s.footer}>
          <span className={s.footNote}>{snaps?.length ? `${backups(snaps.length)} · ${fmtBytes(bytes)}` : ''}</span>
          <button className={ms.btnCancel} onClick={onClose}>Close</button>
          <button className={newest ? ms.btnCancel : ms.btnPrimary} title="Save a copy of how this game's save is right now" onClick={doBackup} disabled={!confirmed.length || busy === 'backup'}>
            {busy === 'backup' ? <IconLoader2 size={14} className="spin" /> : <IconArchive size={14} />} Back up now
          </button>
        </div>
      }
    >
      {msg && (
        <div className={`${s.banner} ${msg.type === 'ok' ? s.bannerOk : s.bannerErr}`}>
          {msg.type === 'ok' ? <IconCheck size={14} stroke={2.5} /> : <IconAlertTriangle size={14} stroke={2} />}
          <span>{msg.text}</span>
          {msg.type === 'ok' && undo && (
            <button className={s.ghostBtn} disabled={!!busy} onClick={() => doRestore(undo, { isUndo: true })} data-restore-undo="">
              {busy === 'rs:' + undo ? <IconLoader2 size={13} className="spin" /> : <IconArrowBackUp size={13} />} Undo
            </button>
          )}
        </div>
      )}

      {/* The last backup, one click away. */}
      {newest && (
        <div className={s.newestWrap}>
          <div className={s.newest} data-restore-newest="">
            <div className={s.newestText}>
              <span>Last backup</span>
              <strong>{whenLabel(newest.createdAt)}</strong>
            </div>
            {restoreOf?.id !== newest.id && <button className={ms.btnPrimary} onClick={() => askRestore(newest.id)}><IconRestore size={14} /> Restore</button>}
          </div>
          {restoreBox(newest)}
        </div>
      )}
      {snaps?.length === 0 && (
        <div className={s.empty}>{found?.off ? 'No backups, and they are off for this game.' : confirmed.length ? 'No backups yet. Play the game, or press Back up now.' : 'No backups yet. Play the game once on this PC and KoZo starts backing it up.'}</div>
      )}

      {older.length > 0 && (
        <details className={s.fold} data-older-backups="">
          <summary>Older backups ({older.length})</summary>
          <div className={s.list}>
            {older.map(b => (
              <div key={b.id} className={s.snapWrap}>
                <div className={s.row}>
                  <div className={s.rowInfo}>
                    <strong className={s.when}>{whenLabel(b.createdAt)}</strong>
                    <div className={s.meta}>{b.label || REASONS[b.reason] || REASONS.manual}</div>
                  </div>
                  {confirmDelete === b.id ? (
                    <>
                      <button className={s.ghostBtn} onClick={() => setConfirmDelete(null)}>Cancel</button>
                      <button className={s.dangerBtn} disabled={busy === 'del:' + b.id} onClick={() => doDelete(b.id)}><IconTrash size={13} /> Delete</button>
                    </>
                  ) : (
                    <>
                      <button className={s.iconBtn} title="See its files (opens a copy)" aria-label="See its files" onClick={() => window.kozo?.api?.saves?.exportSnapshot(game.id, b.id)}><IconEye size={14} /></button>
                      <button className={s.iconBtn} title="Delete this backup" aria-label="Delete this backup" onClick={() => { setConfirmDelete(b.id); setRestoreOf(null) }}><IconTrash size={14} /></button>
                      <button className={s.ghostBtn} onClick={() => askRestore(b.id)}><IconRestore size={13} /> Restore</button>
                    </>
                  )}
                </div>
                {restoreBox(b)}
              </div>
            ))}
          </div>
        </details>
      )}

      {/* This game's backups, on or off. */}
      {found && (
        <div className={s.offWrap} data-save-backups={found.off ? 'off' : 'on'}>
          <div className={s.row}>
            <div className={s.rowInfo}>
              <strong className={s.offTitle}>Back up this game's saves</strong>
              <div className={s.meta}>{found.off
                ? 'Off. Playtime and achievements still count.'
                : 'Before and after you play.'}</div>
            </div>
            {found.off && !ask && snaps?.length > 0 && <button className={s.ghostBtn} onClick={() => setAsk('sure')}><IconTrash size={13} /> Delete its backups</button>}
            <Switch checked={!found.off} onChange={on => setOff(!on)} label="Back up this game's saves" />
          </div>
          {ask && snaps?.length > 0 && (
            <div className={s.restoreBox} data-save-backups-ask={ask}>
              <span>{ask === 'keep'
                ? `Backups are off now. Keep the ${backups(snaps.length)} you have?`
                : `Delete ${backups(snaps.length)} from this PC, your second copy and Google Drive? This can't be undone. Your save in the game stays.`}</span>
              <span className={s.spacer} />
              {ask === 'keep' ? (
                <>
                  <button className={s.ghostBtn} onClick={() => setAsk('sure')}>Delete them</button>
                  <button className={s.primaryBtn} onClick={() => setAsk(null)}><IconCheck size={13} /> Keep them</button>
                </>
              ) : (
                <>
                  <button className={s.ghostBtn} onClick={() => setAsk(null)}>Cancel</button>
                  <button className={s.dangerBtn} disabled={busy === 'all'} onClick={deleteAll}>{busy === 'all' ? <IconLoader2 size={13} className="spin" /> : <IconTrash size={13} />} Delete all</button>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Where the saves are */}
      <details className={s.fold} open={folderOpen} onToggle={e => setFolderOpen(e.currentTarget.open)} data-save-folder="">
      <summary>{found && !confirmed.length ? 'Save folder: not found yet' : 'Save folder'}
        {!editing && folderOpen && confirmed.length > 0 && <button className={s.linkBtn} onClick={e => { e.preventDefault(); setEditing(true); setPicked(new Set(confirmed)) }}>Change</button>}
      </summary>
      {found === null ? (
        <div className={s.loading}><IconLoader2 size={16} className="spin" /> Looking for the save folder…</div>
      ) : !editing ? (
        <div className={s.list}>
          {confirmed.map(p => (
            <div key={p} className={`${s.row} ${s.rowConfirmed}`}>
              <IconCheck size={15} className={s.okIcon} />
              <div className={s.rowInfo}><div className={s.path}>{p}</div></div>
              <button className={s.iconBtn} title="Open in Explorer" onClick={() => window.kozo?.api?.shell?.openPath?.(p)}><IconFolderOpen size={14} /></button>
            </div>
          ))}
        </div>
      ) : (
        <>
          <p className={s.hint}>
            {found.locations.length
              ? "Folders that may hold this game's saves. Tick the right one only if you want to set it by hand."
              : "KoZo hasn't seen this game save on this PC yet. It finds the folder by itself the first time you play here."}
          </p>
          <div className={s.list}>
            {found.locations.length === 0 && <div className={s.empty}>No save folder found. Add it yourself below.</div>}
            {found.locations.map(loc => (
              <label key={loc.path} className={`${s.row} ${s.rowPick} ${picked.has(loc.path) ? s.rowPicked : ''}`}>
                <input type="checkbox" checked={picked.has(loc.path)}
                  onChange={() => setPicked(p => { const n = new Set(p); n.has(loc.path) ? n.delete(loc.path) : n.add(loc.path); return n })} />
                <div className={s.rowInfo}>
                  <div className={s.path}>{loc.path}</div>
                  <div className={s.meta}>
                    {loc.known ? <span className={s.tagGreen}>Known save location</span> : <span>{loc.source}</span>}
                    {loc.files != null && <span>{loc.files} file{loc.files === 1 ? '' : 's'}</span>}
                    {loc.modifiedAt && <span>changed {timeAgo(loc.modifiedAt)}</span>}
                  </div>
                </div>
                <button type="button" className={s.iconBtn} title="Open in Explorer" onClick={(e) => { e.preventDefault(); window.kozo?.api?.shell?.openPath?.(loc.path) }}><IconFolderOpen size={14} /></button>
              </label>
            ))}
          </div>
          <div className={s.editBar}>
            <button className={s.ghostBtn} onClick={addFolder}><IconFolderPlus size={14} /> Add a folder</button>
            <span className={s.spacer} />
            {confirmed.length > 0 && <button className={s.ghostBtn} onClick={() => setEditing(false)}><IconX size={14} /> Cancel</button>}
            <button className={s.primaryBtn} disabled={!picked.size} onClick={() => savePaths([...picked])}>
              <IconCheck size={14} /> Use {picked.size > 1 ? `these ${picked.size} folders` : 'this folder'}
            </button>
          </div>
        </>
      )}
      </details>
    </Modal>
  )
}
