import React, { useEffect, useState } from 'react'
import {
  IconArrowLeft, IconDeviceDesktop, IconDeviceMobile, IconLogout, IconTrash, IconCheck, IconPalette,
  IconSparkles, IconHome, IconRefresh, IconCloud, IconInfoCircle, IconDownload, IconBrandSteam, IconDevices,
  IconLoader2,
} from '@tabler/icons-react'
import HoneycombLogo from '../components/ui/HoneycombLogo'
import * as api from './api'
import { timeAgo } from '../lib/utils'
import { artSrc } from './ui'
import s from './phone.module.css'

// KoZo on your phone > Settings: this phone's look and behaviour (prefs.js, kept on the phone),
// your PC, the phones and PCs signed in, what is kept online, and Sign out / Delete the online
// copy said plainly. It slides in from the right; the phone's Back button closes it.

const ACCENTS = ['#a78bfa', '#60a5fa', '#f87171', '#4ade80', '#fbbf24', '#f472b6', '#2dd4bf', '#fb923c', '#818cf8', '#a3e635', '#38bdf8', '#ffffff']
const ago = (t) => timeAgo(new Date(t).toISOString())

function Choice({ value, options, onChange, label }) {
  return (
    <div className={s.choiceRow} role="radiogroup" aria-label={label}>
      {options.map(o => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value}
          className={`${s.choice} ${value === o.value ? s.choiceOn : ''}`} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

function Switch({ on, onChange, label, sub }) {
  return (
    <button type="button" role="switch" aria-checked={on} className={s.setRow} onClick={() => onChange(!on)}>
      <span className={s.setRowText}><b>{label}</b>{sub && <span>{sub}</span>}</span>
      <span className={`${s.switch} ${on ? s.switchOn : ''}`}><span /></span>
    </button>
  )
}

function Group({ icon, title, children, note }) {
  return (
    <section className={s.setGroup}>
      <h2 className={s.h2}>{icon}{title}</h2>
      <div className={s.setCard}>{children}</div>
      {note && <p className={s.setNote}>{note}</p>}
    </section>
  )
}

export default function SettingsPage({ leaving, prefs, setPrefs, profile, meInfo, syncedAt, onClose, onSync, syncing, onSignedOut, installPrompt, onInstall }) {
  const [devices, setDevices] = useState(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(null)
  const [err, setErr] = useState(null)
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone
  const ios = /iPhone|iPad/i.test(navigator.userAgent)
  const loadDevices = () => api.devices().then(setDevices).catch(() => setDevices([]))
  useEffect(() => { loadDevices() }, [])
  const pcOn = meInfo?.pcSeen && Date.now() - meInfo.pcSeen < 3 * 60e3
  const set = (patch) => setPrefs(p => ({ ...p, ...patch }))

  async function signOut() {
    setBusy('out'); setErr(null)
    try { await api.signOut() } catch {}
    setBusy(null); onSignedOut()
  }
  async function deleteAll() {
    setBusy('delete'); setErr(null)
    try { await api.deleteAccount(); onSignedOut() } catch (e) { setErr(e.message || 'That did not work. Try again.') }
    setBusy(null)
  }

  return (
    <div className={`${s.panel} ${leaving ? s.panelLeaving : ''}`} role="dialog" aria-modal="true" aria-label="Settings" data-phone-settings="">
      <header className={s.top}>
        <button type="button" className={s.iconBtn} onClick={onClose} aria-label="Back"><IconArrowLeft size={20} /></button>
        <h1 className={s.topTitle}>Settings</h1>
      </header>
      <div className={s.panelBody}>
        <div className={`${s.card} ${s.meCard}`}>
          <span className={s.meFace}>{artSrc(profile?.avatar) ? <img src={artSrc(profile.avatar)} alt="" /> : (profile?.name || 'K').slice(0, 1)}</span>
          <div className={s.meText}>
            <b>{profile?.name || 'Your account'}</b>
            <span>{profile?.tier ? `Level ${profile.level} · ${profile.tier}` : 'Signed in through Steam'}</span>
            <span className={s.meSteam}><IconBrandSteam size={13} /> Signed in through Steam</span>
          </div>
        </div>

        <Group icon={<IconDeviceDesktop size={14} />} title="Your PC"
          note="Changes you make here wait online until KoZo on your PC takes them: within seconds while it runs, or the next time it starts.">
          <div className={s.setRow} data-phone-pc="">
            <span className={`${s.pcDot} ${pcOn ? s.pcDotOn : ''}`} />
            <span className={s.setRowText}>
              <b>{pcOn ? 'KoZo on your PC is on' : 'KoZo on your PC is off'}</b>
              <span>{meInfo?.pcSeen ? `Last seen ${ago(meInfo.pcSeen)}` : 'Not seen yet'}{syncedAt ? ` · this phone refreshed ${ago(syncedAt)}` : ''}</span>
            </span>
          </div>
          <button type="button" className={s.setRow} onClick={onSync} disabled={syncing} data-phone-sync-now="">
            <span className={s.setRowText}><b>Refresh now</b><span>Get what your PC sent last, and send your changes.</span></span>
            <IconRefresh size={18} className={syncing ? 'spin' : ''} />
          </button>
        </Group>

        <Group icon={<IconPalette size={14} />} title="Look">
          <div className={s.setBlock}>
            <span className={s.setLabel}>Theme</span>
            <Choice label="Theme" value={prefs.theme} onChange={v => set({ theme: v })}
              options={[{ value: 'pc', label: 'Same as my PC' }, { value: 'system', label: 'Match my phone' }, { value: 'dark', label: 'Dark' }, { value: 'oled', label: 'Black' }, { value: 'light', label: 'Light' }]} />
          </div>
          <div className={s.setBlock}>
            <span className={s.setLabel}>Color</span>
            <div className={s.swatches} role="radiogroup" aria-label="Color">
              <button type="button" role="radio" aria-checked={prefs.accent === 'pc'} className={`${s.choice} ${prefs.accent === 'pc' ? s.choiceOn : ''}`} onClick={() => set({ accent: 'pc' })}>Same as my PC</button>
              {ACCENTS.map(c => (
                <button key={c} type="button" role="radio" aria-checked={prefs.accent === c} aria-label={c}
                  className={`${s.swatch} ${prefs.accent === c ? s.swatchOn : ''}`} style={{ '--sw': c }} onClick={() => set({ accent: c })}>
                  {prefs.accent === c && <IconCheck size={14} stroke={3} />}
                </button>
              ))}
            </div>
          </div>
          <div className={s.setBlock}>
            <span className={s.setLabel}>Text size</span>
            <Choice label="Text size" value={prefs.text} onChange={v => set({ text: v })} options={[{ value: 'normal', label: 'Normal' }, { value: 'large', label: 'Large' }]} />
          </div>
        </Group>

        <Group icon={<IconSparkles size={14} />} title="Animations"
          note={prefs.motion === 'full' ? 'Pages slide, cards rise in one after another, sheets spring up and buttons press in.'
            : prefs.motion === 'soft' ? 'Pages and cards fade in, with less movement.' : 'Nothing moves. Everything shows at once.'}>
          <div className={s.setBlock}>
            <Choice label="Animations" value={prefs.motion} onChange={v => set({ motion: v })} options={[{ value: 'full', label: 'Full' }, { value: 'soft', label: 'Soft' }, { value: 'off', label: 'Off' }]} />
          </div>
        </Group>

        <Group icon={<IconHome size={14} />} title="App">
          <div className={s.setBlock}>
            <span className={s.setLabel}>Open on</span>
            <Choice label="Open on" value={prefs.start} onChange={v => set({ start: v })}
              options={[{ value: 'last', label: 'Where I left off' }, { value: 'home', label: 'Home' }, { value: 'library', label: 'Library' }, { value: 'list', label: 'Game List' }, { value: 'deals', label: 'Discounts' }, { value: 'upcoming', label: 'Upcoming' }]} />
          </div>
          <Switch on={prefs.autoRefresh} onChange={v => set({ autoRefresh: v })} label="Refresh by itself" sub="Every 10 seconds while the app is open, so a change on your PC shows here within seconds." />
          {'vibrate' in navigator && <Switch on={prefs.haptics} onChange={v => set({ haptics: v })} label="Buzz on Save" sub="A short buzz when a change is saved." />}
          {!standalone && (
            <div className={s.setRow}>
              <IconDownload size={18} />
              <span className={s.setRowText}>
                <b>Put KoZo on your home screen</b>
                <span>{installPrompt ? 'It opens like an app, full screen.' : ios ? "In Safari, tap the Share button, then Add to Home Screen." : "In Chrome's menu, tap Install app (or Add to Home screen)."}</span>
              </span>
              {installPrompt && <button type="button" className={s.btn} onClick={onInstall}>Install</button>}
            </div>
          )}
        </Group>

        <Group icon={<IconDevices size={14} />} title="Signed in" note="Remove a phone or PC you don't use any more. It has to sign in again.">
          {devices == null ? <div className={s.setRow}><span className={s.muted}>Loading…</span></div>
            : devices.map(d => (
              <div key={d.id} className={s.setRow} data-phone-device={d.kind}>
                {d.kind === 'pc' ? <IconDeviceDesktop size={18} /> : <IconDeviceMobile size={18} />}
                <span className={s.setRowText}><b>{d.name}{d.current ? ' (this phone)' : ''}</b><span>{d.last_seen ? `seen ${ago(d.last_seen)}` : ''}</span></span>
                {!d.current && <button type="button" className={s.btnGhost} onClick={async () => { await api.removeDevice(d.id).catch(() => {}); loadDevices() }}>Remove</button>}
              </div>
            ))}
        </Group>

        <Group icon={<IconCloud size={14} />} title="Your data online">
          <div className={s.setBlock}>
            <p className={s.setText}>
              So this works while your PC is off, KoZo keeps a copy online under your Steam account: your Steam name and
              picture, game names, hours, achievement counts and covers, your Game List, and Discounts and Upcoming as your
              PC last saw them. Never your folders, files, game saves or other Steam accounts.
            </p>
          </div>
          <button type="button" className={s.setRow} onClick={signOut} disabled={!!busy} data-phone-signout="">
            <IconLogout size={18} />
            <span className={s.setRowText}><b>Sign out of this phone</b><span>Only this phone. Your PC and the online copy stay as they are.</span></span>
          </button>
          <div className={s.setBlock}>
            {!confirm
              ? <button type="button" className={s.btnDanger} onClick={() => setConfirm(true)} data-phone-delete=""><IconTrash size={15} /> Delete the online copy</button>
              : (
                <div className={s.confirmBox}>
                  <b>Delete the online copy?</b>
                  <span>Every phone and PC is signed out. Nothing on your PC changes.</span>
                  <div className={s.confirmBtns}>
                    <button type="button" className={s.btnDanger} onClick={deleteAll} disabled={!!busy}>{busy === 'delete' ? <IconLoader2 size={15} className="spin" /> : <IconTrash size={15} />} Delete</button>
                    <button type="button" className={s.btnGhost} onClick={() => setConfirm(false)}>Cancel</button>
                  </div>
                </div>
              )}
            <p className={s.setText}>
              Removes that copy and signs out every phone and PC. Your games, hours, Game List and backups on your PC all
              stay. Sign in again on your PC any time and KoZo sends it all again.
            </p>
            {err && <p className={s.warnText}>{err}</p>}
          </div>
        </Group>

        <Group icon={<IconInfoCircle size={14} />} title="About">
          <div className={s.setRow}>
            <HoneycombLogo size={22} />
            <span className={s.setRowText}><b>KoZo on your phone</b><span>Version of {new Date(__PHONE_BUILD__).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })}. It never starts a game.</span></span>
          </div>
          <a className={s.setRow} href="https://kozoapp.cloud/privacy.html" target="_blank" rel="noreferrer">
            <span className={s.setRowText}><b>Privacy</b><span>What KoZo keeps, and where</span></span>
          </a>
          <a className={s.setRow} href="https://kozoapp.cloud" target="_blank" rel="noreferrer">
            <span className={s.setRowText}><b>KoZo for Windows</b><span>kozoapp.cloud</span></span>
          </a>
        </Group>
      </div>
    </div>
  )
}
