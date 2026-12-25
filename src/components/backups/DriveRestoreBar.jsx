import React, { useEffect, useState } from 'react'
import { IconBrandGoogleDrive, IconCheck, IconAlertTriangle, IconX } from '@tabler/icons-react'
import { sizeText } from './DriveOffer'
import s from '../layout/UpdateBanner.module.css'

// The game saves coming down from Google Drive, in the background (ipc.js startDriveRestore).
// A thin bar at the top that never blocks the page; X hides it for this run, and the download
// goes on. KoZo waits for it before restarting into an update, and carries on after a restart.
export default function DriveRestoreBar() {
  const [st, setSt] = useState(null)
  const [hidden, setHidden] = useState(false)

  useEffect(() => {
    let alive = true
    window.kozo?.api?.drive?.restoreState?.().then(r => { if (alive && r?.ok) setSt(r.data) })
    const off = window.kozo?.events?.onDriveRestoreProgress?.((d) => setSt(d))
    return () => { alive = false; off?.() }
  }, [])
  // A finished download says so for a moment, then the bar leaves by itself.
  useEffect(() => {
    if (!st?.finished) return
    const t = setTimeout(() => { setSt(null); window.kozo?.api?.drive?.restoreDismiss?.() }, 8000)
    return () => clearTimeout(t)
  }, [st?.finished])

  if (!st || hidden) return null
  const pct = st.bytes > 0 ? Math.min(100, Math.floor((st.bytesDone / st.bytes) * 100)) : (st.total ? Math.floor((st.done / st.total) * 100) : 0)
  const dismiss = () => { setSt(null); window.kozo?.api?.drive?.restoreDismiss?.() }

  return (
    <div className={s.bar} role="status" data-drive-restore={st.running ? 'running' : st.error ? 'failed' : 'done'}>
      {st.running ? <IconBrandGoogleDrive size={15} stroke={1.8} /> : st.error ? <IconAlertTriangle size={15} stroke={2} /> : <IconCheck size={15} stroke={2} />}
      <span className={s.text}>
        {st.running
          ? <>Downloading your game saves from Google Drive: {pct}%{st.bytes ? `, ${sizeText(st.bytesDone)} of ${sizeText(st.bytes)}` : ''}. Keep using KoZo, nothing waits for it.</>
          : st.error
            ? <>The save download stopped: {st.error} What's already here is kept.</>
            : <>Your game saves are here: backups for {st.games === 1 ? '1 game' : `${st.games || 0} games`}. Put one back from Settings, Backups.</>}
      </span>
      {st.error && <button type="button" className={s.primary} onClick={() => window.kozo?.api?.drive?.restoreRetry?.()} data-drive-restore-retry>Try again</button>}
      {st.running && <span className={s.progress} aria-hidden="true"><span style={{ width: `${Math.max(2, pct)}%` }} /></span>}
      <button type="button" className={s.close} onClick={() => (st.running ? setHidden(true) : dismiss())} aria-label="Hide" title={st.running ? 'Hide. The download goes on.' : 'Close'} data-drive-restore-hide>
        <IconX size={14} />
      </button>
    </div>
  )
}
