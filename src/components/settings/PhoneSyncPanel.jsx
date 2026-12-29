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
// cloud/ and src/phone/). Signed out: one button. Signed in: the QR code and three short steps,
// the PCs and phones signed in, Sign out and Delete the online copy. One line of text a thing and
// the rest on hover (the maker: "it's just a lot of text, straight to the point"); what Delete
// does is said when it is pressed.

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
        {!st ? <Skeleton w={320} h={36} />
          : !st.signedIn ? (
            <div className={s.signIn}>
              <button type="button" className={s.steamBtn} onClick={phone.signIn} data-phone-signin=""
                title={phone.signing ? 'Start the sign-in again' : "Steam's own page opens in your browser. KoZo never sees your password, only your public Steam ID."}>
                {phone.signing ? <><IconLoader2 size={15} className="spin" /> Waiting for Steam…</> : <><IconBrandSteam size={16} /> Sign in through Steam</>}
              </button>
              <span className={s.quiet}>Use the Steam account you play on.</span>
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
                <span>Scan it, or open <b>{shown}</b></span>
                <button type="button" className={s.btn} onClick={copy}>
                  {copied ? <><IconCheck size={13} /> Copied</> : <><IconCopy size={13} /> Copy link</>}
                </button>
              </li>
              <li><span>Sign in with the same Steam account</span></li>
              <li><span title="It then opens like any other app">Add it to your home screen<small className={s.how}>Android: menu, Install app. iPhone: Share, Add to Home Screen.</small></span></li>
            </ol>
          </div>
        </section>
      )}

      {st?.signedIn && (
        <section className={s.section}>
          <div className={s.head}><IconDevices size={15} stroke={1.6} /><span>Signed in</span></div>
          <div className={s.devices}>
            {devices == null ? [0, 1].map(i => <Skeleton key={i} h={36} />)
              : devices.map(d => (
                <div key={d.id} className={s.device} data-phone-device={d.kind}>
                  {d.kind === 'pc' ? <IconDeviceDesktop size={16} stroke={1.6} /> : <IconDeviceMobile size={16} stroke={1.6} />}
                  <span className={s.deviceName}>{d.name}{d.current ? <em> (this PC)</em> : null}</span>
                  <span className={s.muted}>{d.last_seen ? `seen ${ago(d.last_seen)}` : ''}</span>
                  {!d.current && (
                    <button type="button" className={s.btnGhost} disabled={busy === d.id} title="It has to sign in again to come back"
                      onClick={async () => { await run(d.id, () => cloud().removeDevice(d.id)); loadDevices() }}>
                      Remove
                    </button>
                  )}
                </div>
              ))}
            {devices && !phones && <div className={s.muted}>No phone yet.</div>}
          </div>
        </section>
      )}

      {st?.signedIn && (
        <section className={s.section} data-phone-online="">
          <div className={s.head}><IconCloud size={15} stroke={1.6} /><span>Your data online</span></div>
          <p className={s.desc} title="Your Steam name and picture, game names, hours, achievement counts and covers, your Game List, and Discounts and Upcoming as this PC last saw them. Never your folders or other Steam accounts.">
            Game names, hours and achievements, so the phone works with this PC off. Never your files or saves.
          </p>
          {confirmDelete ? (
            <div className={s.confirm} data-phone-delete-confirm="">
              <span className={s.quiet}>Signs out every phone and PC. Nothing on this PC is deleted.</span>
              <button type="button" className={s.btnDanger} disabled={!!busy} onClick={() => run('delete', () => cloud().deleteAll())}>
                {busy === 'delete' ? <IconLoader2 size={13} className="spin" /> : <IconTrash size={13} />} Yes, delete it
              </button>
              <button type="button" className={s.btnGhost} onClick={() => setConfirmDelete(false)}>Cancel</button>
            </div>
          ) : (
            <div className={s.confirm}>
              <button type="button" className={s.btn} disabled={!!busy} onClick={() => run('out', () => cloud().signOut())} data-phone-signout=""
                title="This PC stops syncing. The online copy stays, so your phone keeps working with what it has.">
                <IconLogout size={13} /> Sign out of this PC
              </button>
              <button type="button" className={s.btnDanger} disabled={!!busy} onClick={() => setConfirmDelete(true)} data-phone-delete=""
                title="Takes your data off KoZo's phone service. Nothing on this PC is deleted.">
                <IconTrash size={13} /> Delete the online copy
              </button>
            </div>
          )}
          {(msg || st?.error) && <div className={s.warn}>{msg || `Could not reach KoZo's phone service: ${st.error}`}</div>}
        </section>
      )}
    </div>
  )
}
