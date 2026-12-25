import React, { useEffect, useMemo, useState } from 'react'
import qrcode from 'qrcode-generator'
import {
  IconCopy, IconCheck, IconRefresh, IconTrash, IconLogout, IconDeviceMobile, IconDeviceDesktop, IconLoader2,
  IconBrandSteam, IconQrcode, IconCloud, IconDevices,
} from '@tabler/icons-react'
import { timeAgo } from '../../lib/utils'
import { Skeleton } from '../ui/Skeleton'
import s from './PhoneSyncPanel.module.css'

// Settings > Phone: KoZo on your phone (services/cloudSync.js, the service and phone app in
// cloud/ and src/phone/). Signed out: what it is and Sign in through Steam. Signed in: how to
// open it on a phone (the link and its QR code), the PCs and phones signed in, and what is kept
// online, with Sign out and Delete the online copy said plainly (the maker asked "what does
// delete my online data mean?"). It used to be a row and a panel inside Connections.

const cloud = () => window.kozo?.api?.cloud

export function usePhoneSync() {
  const [status, setStatus] = useState(null)
  const [signing, setSigning] = useState(false)
  const [msg, setMsg] = useState(null)
  useEffect(() => {
    let live = true
    cloud()?.status?.().then(r => { if (live && r?.ok) setStatus(r.data) })
    const off = window.kozo?.events?.onCloudChanged?.(st => { if (live && st) setStatus(st) })
    return () => { live = false; off?.() }
  }, [])
  async function signIn() {
    setSigning(true); setMsg(null)
    const r = await cloud()?.signIn?.()
    setSigning(false)
    if (r?.ok && r.data?.steamId) {
      const st = await cloud().status()
      if (st?.ok) setStatus(st.data)
    } else if (r?.data?.error !== 'superseded') {
      setMsg(r?.data?.error === 'timeout' ? 'The Steam sign-in timed out. Try again.' : 'KoZo could not sign in. Try again.')
    }
  }
  return { status, setStatus, signing, signIn, msg }
}

// A QR code drawn as one SVG path (black on white, so every phone camera reads it).
function Qr({ text }) {
  const { n, d } = useMemo(() => {
    const q = qrcode(0, 'M')
    q.addData(text)
    q.make()
    const size = q.getModuleCount()
    let path = ''
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (q.isDark(r, c)) path += `M${c} ${r}h1v1h-1z`
    return { n: size, d: path }
  }, [text])
  return (
    <svg className={s.qr} viewBox={`-3 -3 ${n + 6} ${n + 6}`} role="img" aria-label="QR code for KoZo on your phone" data-phone-qr="">
      <rect x="-3" y="-3" width={n + 6} height={n + 6} fill="#fff" />
      <path d={d} fill="#000" shapeRendering="crispEdges" />
    </svg>
  )
}

const ago = (t) => timeAgo(new Date(t).toISOString())

export default function PhoneTab() {
  const phone = usePhoneSync()
  const st = phone.status
  const link = st?.url || ''
  const shown = link.replace(/^https?:\/\//, '')
  const [devices, setDevices] = useState(null)
  const [copied, setCopied] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [busy, setBusy] = useState(null)
  const [msg, setMsg] = useState(null)

  async function loadDevices() {
    const r = await cloud()?.devices?.()
    setDevices(r?.ok ? r.data : [])
  }
  useEffect(() => { if (st?.signedIn) loadDevices() }, [st?.signedIn, st?.syncedAt])

  async function run(name, fn) {
    setBusy(name); setMsg(null)
    const r = await fn()
    setBusy(null)
    if (r && !r.ok) setMsg(r.error || 'That did not work. Try again.')
    else if (r?.data?.signedIn !== undefined) phone.setStatus(r.data)
    return r
  }
  function copy() {
    navigator.clipboard?.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800) }).catch(() => {})
  }
  const phones = (devices || []).filter(d => d.kind !== 'pc').length

  return (
    <div className={s.tab}>
      <section className={s.section} data-phone-settings="">
        <div className={s.head}>
          <IconDeviceMobile size={15} stroke={1.6} />
          <span>KoZo on your phone</span>
          {st && <span className={`${s.pill} ${st.signedIn ? (st.error ? s.pillWarn : s.pillOn) : ''}`}>{st.signedIn ? (st.error ? 'Can\'t reach it' : 'On') : 'Off'}</span>}
        </div>
        <p className={s.desc}>
          Your Game List, Discounts, Upcoming and Library on your phone, anywhere. It doesn't need the same Wi-Fi, and
          this PC can be off. Change a game's status or add a game on the phone, and KoZo on this PC takes it within
          seconds while it runs, or the next time it starts. A phone never starts a game.
        </p>
        {!st ? <Skeleton w={320} h={36} />
          : !st.signedIn ? (
            <div className={s.signIn}>
              <button type="button" className={s.steamBtn} onClick={phone.signIn} data-phone-signin="" title={phone.signing ? 'Start the sign-in again' : undefined}>
                {phone.signing ? <><IconLoader2 size={15} className="spin" /> Waiting for Steam…</> : <><IconBrandSteam size={16} /> Sign in through Steam</>}
              </button>
              <span className={s.quiet}>Steam's own sign-in page opens in your browser. Use the account you play on; your phone signs in with the same one. KoZo never sees your password; Steam only tells it your public Steam ID.</span>
              {phone.msg && <span className={s.warn}>{phone.msg}</span>}
            </div>
          ) : (
            <div className={s.statusRow} data-phone-status="">
              <span className={`${s.dot} ${st.error ? s.dotWarn : ''}`} />
              <span className={s.statusText}>
                {st.error ? "Can't reach KoZo's phone service right now. KoZo tries again by itself."
                  : <>Synced {st.syncedAt ? ago(st.syncedAt) : 'not yet'}{st.appliedToday ? <> · <b>{st.appliedToday}</b> change{st.appliedToday === 1 ? '' : 's'} from your phone today</> : null}</>}
              </span>
              <button type="button" className={s.btn} disabled={!!busy} onClick={() => run('sync', () => cloud().syncNow())} data-phone-sync="">
                {busy === 'sync' ? <IconLoader2 size={13} className="spin" /> : <IconRefresh size={13} />} Sync now
              </button>
            </div>
          )}
      </section>

      {st?.signedIn && (
        <section className={s.section} data-phone-panel="">
          <div className={s.head}><IconQrcode size={15} stroke={1.6} /><span>Open it on your phone</span></div>
          <div className={s.setup}>
            {link && <Qr text={link} />}
            <ol className={s.steps}>
              <li>
                <span>Scan this with your phone's camera, or open <b>{shown}</b> in Chrome or Safari.</span>
                <button type="button" className={s.btn} onClick={copy}>
                  {copied ? <><IconCheck size={13} /> Copied</> : <><IconCopy size={13} /> Copy link</>}
                </button>
              </li>
              <li><span>Sign in through Steam with the same account as this PC.</span></li>
              <li><span>Put it on your home screen so it opens like an app. Android: Chrome's menu, Install app. iPhone: Safari's Share button, Add to Home Screen.</span></li>
            </ol>
          </div>
        </section>
      )}

      {st?.signedIn && (
        <section className={s.section}>
          <div className={s.head}><IconDevices size={15} stroke={1.6} /><span>Signed in</span></div>
          <p className={s.desc}>Every PC and phone signed in to your account. Remove one you don't use any more: it has to sign in again.</p>
          <div className={s.devices}>
            {devices == null ? [0, 1].map(i => <Skeleton key={i} h={36} />)
              : devices.map(d => (
                <div key={d.id} className={s.device} data-phone-device={d.kind}>
                  {d.kind === 'pc' ? <IconDeviceDesktop size={16} stroke={1.6} /> : <IconDeviceMobile size={16} stroke={1.6} />}
                  <span className={s.deviceName}>{d.name}{d.current ? <em> (this PC)</em> : null}</span>
                  <span className={s.muted}>{d.last_seen ? `seen ${ago(d.last_seen)}` : ''}</span>
                  {!d.current && (
                    <button type="button" className={s.btnGhost} disabled={busy === d.id}
                      onClick={async () => { await run(d.id, () => cloud().removeDevice(d.id)); loadDevices() }}>
                      Remove
                    </button>
                  )}
                </div>
              ))}
            {devices && !phones && <div className={s.muted}>No phone yet. Open the link above on your phone to add one.</div>}
          </div>
        </section>
      )}

      {st?.signedIn && (
        <section className={s.section} data-phone-online="">
          <div className={s.head}><IconCloud size={15} stroke={1.6} /><span>Your data online</span></div>
          <p className={s.desc}>
            So your phone works while this PC is off, KoZo keeps a copy online on its phone service, under your Steam
            account: your Steam name and picture, game names, hours, achievement counts and covers, your Game List, and
            Discounts and Upcoming as this PC last saw them. Never your folders, files, game saves or other Steam accounts.
          </p>
          <div className={s.choices}>
            <div className={s.choice}>
              <button type="button" className={s.btn} disabled={!!busy} onClick={() => run('out', () => cloud().signOut())} data-phone-signout="">
                <IconLogout size={13} /> Sign out of this PC
              </button>
              <span className={s.quiet}>This PC stops sending and taking changes. The online copy stays, so your phone keeps working with what it has.</span>
            </div>
            <div className={s.choice}>
              {!confirmDelete
                ? <button type="button" className={s.btnDanger} disabled={!!busy} onClick={() => setConfirmDelete(true)} data-phone-delete=""><IconTrash size={13} /> Delete the online copy</button>
                : (
                  <span className={s.confirm} data-phone-delete-confirm="">
                    <button type="button" className={s.btnDanger} disabled={!!busy} onClick={() => run('delete', () => cloud().deleteAll())}>
                      {busy === 'delete' ? <IconLoader2 size={13} className="spin" /> : <IconTrash size={13} />} Yes, delete it
                    </button>
                    <button type="button" className={s.btnGhost} onClick={() => setConfirmDelete(false)}>Cancel</button>
                  </span>
                )}
              <span className={s.quiet}>
                Removes that copy and signs out every phone and PC. Nothing on this PC changes: your games, hours, Game List and
                backups all stay. Sign in again any time and KoZo sends it all again.
              </span>
            </div>
          </div>
          {(msg || st?.error) && <div className={s.warn}>{msg || `Could not reach KoZo's phone service: ${st.error}`}</div>}
        </section>
      )}
    </div>
  )
}
