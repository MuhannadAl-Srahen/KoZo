import React, { useEffect, useState } from 'react'
import { IconDownload, IconRefresh, IconX, IconSparkles, IconLoader2, IconAlertTriangle } from '@tabler/icons-react'
import WhatsNewModal from './WhatsNewModal'
import s from './UpdateBanner.module.css'

// Tells the user about app updates as soon as KoZo opens:
//   • a slim bar while a newer release downloads, then "Restart to update";
//   • a one-time "What's new" card the first launch after an update installed.
// State comes from electron/services/appUpdater.js (app:update / app:updateState).
// Must match `rev` in electron/preload.js.
const PRELOAD_REV = 50

export default function UpdateBanner() {
  // The UI reloaded with new code but the main process is still the old one.
  const stale = window.kozo && window.kozo.rev !== PRELOAD_REV
  const [staleHidden, setStaleHidden] = useState(false)
  const [update, setUpdate]       = useState(null)
  const [dismissed, setDismissed] = useState(false)
  const [whatsNew, setWhatsNew]   = useState(null)

  useEffect(() => {
    const api = window.kozo?.api?.app
    if (!api) return
    let alive = true
    api.updateState?.().then(res => { if (alive && res?.ok) setUpdate(res.data) })
    api.whatsNew?.().then(res => { if (alive && res?.ok && res.data) setWhatsNew(res.data) })
    const off = window.kozo.events.onAppUpdate?.((st) => { setUpdate(st); setDismissed(false) })
    return () => { alive = false; off?.() }
  }, [])

  const visible = !dismissed && (update?.state === 'downloading' || update?.state === 'ready')

  return (
    <>
      {stale && !staleHidden && (
        <div className={s.bar} role="status">
          <IconRefresh size={15} stroke={2} />
          <span className={s.text}>KoZo was updated. Quit it from the tray icon and open it again to finish.</span>
          <button className={s.close} onClick={() => setStaleHidden(true)} aria-label="Hide">
            <IconX size={14} />
          </button>
        </div>
      )}
      {visible && (
        <div className={s.bar} role="status" data-update-bar={update.installing ? 'installing' : update.afterWork ? 'after-work' : update.afterGame ? 'after-game' : update.installFailed ? 'failed' : update.state}>
          {update.installing
            ? <IconLoader2 size={15} stroke={2} className="spin" />
            : update.installFailed
              ? <IconAlertTriangle size={15} stroke={2} />
              : update.state === 'ready'
                ? <IconRefresh size={15} stroke={2} />
                : <IconDownload size={15} stroke={2} />}
          <span className={s.text}>
            {update.state !== 'ready'
              ? <>Downloading KoZo {update.version}{update.percent ? ` (${update.percent}%)` : '…'}</>
              : update.installing
                ? <>Installing KoZo {update.version}. KoZo closes and opens again by itself in a few seconds.</>
                : update.afterWork
                  ? <>KoZo {update.version} installs when KoZo is done {update.afterWork}, so nothing is cut off halfway.</>
                  : update.afterGame
                  ? <>KoZo {update.version} installs when {update.waitingFor || 'your game'} closes.</>
                  : update.installFailed
                    ? <>KoZo couldn't restart to update. It installs the next time you quit KoZo, or try again.</>
                    : <>KoZo {update.version} is ready to install.</>}
          </span>
          {update.notes && (
            <button className={s.link} onClick={() => setWhatsNew({ version: update.version, notes: update.notes, upcoming: true })}>
              What's new
            </button>
          )}
          {update.state === 'ready' && !update.installing && !update.afterWork && (
            <button className={s.primary} data-update-restart="" onClick={() => window.kozo.api.app.installUpdate({ force: !!update.afterGame })}>
              {update.afterGame ? 'Restart anyway' : update.installFailed ? 'Try again' : 'Restart now'}
            </button>
          )}
          <button className={s.close} onClick={() => setDismissed(true)} aria-label="Hide">
            <IconX size={14} />
          </button>
        </div>
      )}

      {whatsNew && (
        <WhatsNewModal version={whatsNew.version} notes={whatsNew.notes} url={whatsNew.url} upcoming={!!whatsNew.upcoming} onClose={() => setWhatsNew(null)} />
      )}
    </>
  )
}
