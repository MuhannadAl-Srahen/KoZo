import React, { useEffect, useState } from 'react'
import {
  IconClock, IconTrophy, IconCalendar, IconTrash, IconCheck, IconLoader2, IconDeviceDesktop,
  IconDeviceMobile, IconLogout, IconSearch, IconStarFilled, IconBrandSteam,
} from '@tabler/icons-react'
import { formatPlaytime, timeAgo } from '../lib/utils'
import { LIST_STATUSES, LIST_STATUS_ORDER } from '../lib/cardModel'
import * as api from './api'
import { Sheet, Cover, Chip, Waiting, monthKey, monthLabel, countdown } from './ui'
import s from './phone.module.css'

// A game's Steam page. On a phone with the Steam app, Android and iOS open it in the app.
export function SteamLink({ appid }) {
  if (!appid) return null
  return (
    <a className={s.btnSteam} href={`https://store.steampowered.com/app/${appid}/`} target="_blank" rel="noopener noreferrer" data-phone-steam="">
      <IconBrandSteam size={17} /> Open on Steam
    </a>
  )
}

const nextMonths = (n = 4) => Array.from({ length: n }, (_, i) => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() + i); return monthKey(d) })

function StatusPicker({ value, onPick }) {
  return (
    <div className={s.pickRow} role="radiogroup" aria-label="Status">
      {LIST_STATUS_ORDER.map(k => (
        <button key={k} type="button" role="radio" aria-checked={value === k}
          className={`${s.pick} ${value === k ? s.pickOn : ''}`} onClick={() => onPick(k)}>
          {LIST_STATUSES[k].label}
        </button>
      ))}
    </div>
  )
}

// A Library game: what KoZo knows about it. Nothing here starts it.
export function GameSheet({ game, row, onClose, onOpenRow }) {
  if (!game) return null
  const [u, t] = game.ach || [0, 0]
  return (
    <Sheet onClose={onClose} label={game.name}>
      <div className={s.sheetHead}>
        <Cover src={game.cover} name={game.name} className={s.sheetCover} />
        <div>
          <h2 className={s.sheetTitle}>{game.name}</h2>
          {game.status && <Chip tone={game.status === 'finished' ? 'ok' : 'accent'}>{LIST_STATUSES[game.status]?.label || game.status}</Chip>}
          {game.genres?.length > 0 && <div className={s.muted}>{game.genres.slice(0, 3).join(', ')}</div>}
        </div>
      </div>
      <div className={s.facts}>
        <div><IconClock size={15} /><b>{formatPlaytime(game.seconds || 0)}</b><span>played</span></div>
        <div><IconDeviceDesktop size={15} /><b>{game.sessions}</b><span>sessions</span></div>
        <div><IconTrophy size={15} /><b>{t ? `${u}/${t}` : '—'}</b><span>achievements</span></div>
      </div>
      {t > 0 && <div className={s.bar}><span style={{ width: `${Math.round((u / t) * 100)}%` }} /></div>}
      <div className={s.sheetLines}>
        {game.last_played && <div>Last played <b>{timeAgo(game.last_played)}</b></div>}
        {game.first_played && <div>First played <b>{new Date(game.first_played).toLocaleDateString()}</b></div>}
        {row?.rating != null && <div>Your rating <b><IconStarFilled size={12} /> {row.rating}/10</b></div>}
        {game.planned_month && <div>Planned for <b>{monthLabel(game.planned_month)}</b></div>}
      </div>
      <div className={s.sheetActions}>
        {row && <button type="button" className={s.btnWide} onClick={() => onOpenRow(row)}>Change status, rating or plan</button>}
        <SteamLink appid={game.steam_app_id} />
      </div>
      <p className={s.footnote}>Games start on your PC. KoZo on your phone never starts one.</p>
    </Sheet>
  )
}

// A Game List row: status, the month to play it, the rating, then Save (the maker: "there
// is no save button"). Remove asks first. Its Steam page opens in the Steam app.
export function ListSheet({ row, onClose, onChange }) {
  const [confirm, setConfirm] = useState(false)
  const [draft, setDraft] = useState(() => ({ status: row?.status || 'want_to_play', month: row?.planned_month || null, rating: row?.rating ?? null }))
  if (!row) return null
  const months = nextMonths()
  if (draft.month && !months.includes(draft.month)) months.unshift(draft.month)
  const c = countdown(row.release_date)
  const ref = row.id
  const statusChanged = draft.status !== row.status
  const ratingChanged = (draft.rating ?? null) !== (row.rating ?? null)
  const monthChanged = (draft.month || null) !== (row.planned_month || null)
  const dirty = statusChanged || ratingChanged || monthChanged
  const save = () => {
    const fields = {}
    if (statusChanged) fields.status = draft.status
    if (ratingChanged) fields.rating = draft.rating
    if (Object.keys(fields).length) onChange('list.update', { id: ref, fields })
    if (monthChanged) onChange('list.plan', { id: ref, month: draft.month })
    onClose()
  }
  return (
    <Sheet onClose={onClose} label={row.name}>
      <div className={s.sheetHead}>
        <Cover src={row.art} name={row.name} className={s.sheetCover} />
        <div>
          <h2 className={s.sheetTitle}>{row.name}</h2>
          {row.waiting && <Waiting />}
          {row.release_date && <div className={s.muted}>{row.release_date}{c ? ` · ${c.text}` : ''}</div>}
          <SteamLink appid={row.steam_app_id} />
        </div>
      </div>

      <h3 className={s.h3}>Status</h3>
      <StatusPicker value={draft.status} onPick={(k) => setDraft(d => ({ ...d, status: k }))} />

      <h3 className={s.h3}><IconCalendar size={14} /> Play it in</h3>
      <div className={s.pickRow}>
        {months.map(m => (
          <button key={m} type="button" className={`${s.pick} ${draft.month === m ? s.pickOn : ''}`} onClick={() => setDraft(d => ({ ...d, month: d.month === m ? null : m }))}>{monthLabel(m)}</button>
        ))}
        <button type="button" className={`${s.pick} ${!draft.month ? s.pickOn : ''}`} onClick={() => setDraft(d => ({ ...d, month: null }))}>Not planned</button>
      </div>

      <h3 className={s.h3}><IconStarFilled size={13} /> Rating</h3>
      <div className={s.ratingRow}>
        {Array.from({ length: 10 }, (_, i) => i + 1).map(n => (
          <button key={n} type="button" className={`${s.rate} ${draft.rating === n ? s.rateOn : ''}`} onClick={() => setDraft(d => ({ ...d, rating: d.rating === n ? null : n }))}>{n}</button>
        ))}
      </div>

      <div className={s.saveBar}>
        <button type="button" className={s.btnWide} disabled={!dirty} onClick={save} data-phone-save="">
          <IconCheck size={16} /> {dirty ? 'Save' : 'No changes'}
        </button>
      </div>

      <div className={s.sheetFoot}>
        {!confirm
          ? <button type="button" className={s.btnDanger} onClick={() => setConfirm(true)}><IconTrash size={14} /> Remove from Game List</button>
          : <span className={s.confirm}>Remove {row.name}? <button type="button" className={s.btnDanger} onClick={() => { onChange('list.remove', { id: ref }); onClose() }}>Remove</button><button type="button" className={s.btnGhost} onClick={() => setConfirm(false)}>Cancel</button></span>}
      </div>
    </Sheet>
  )
}

// A Steam game (from Discounts, the calendar or a search): its page and price now.
export function StoreSheet({ game, row, cc, onClose, onAdd, onOpenRow }) {
  const [app, setApp] = useState(null)
  const [err, setErr] = useState(null)
  const [status, setStatus] = useState(game?.release ? 'upcoming' : 'want_to_play')
  useEffect(() => {
    if (!game?.appid) return
    let live = true
    api.steamApp(game.appid, cc).then(a => { if (live) setApp(a || false) }).catch(e => { if (live) setErr(e.message) })
    return () => { live = false }
  }, [game?.appid])
  if (!game) return null
  const p = app?.price
  return (
    <Sheet onClose={onClose} label={game.name}>
      <Cover src={app?.header_image || game.art} name={game.name} wide className={s.sheetBanner} />
      <h2 className={s.sheetTitle}>{app?.name || game.name}</h2>
      {app === null && !err && <div className={s.muted}><IconLoader2 size={13} className="spin" /> Asking Steam…</div>}
      {err && <div className={s.muted}>Steam didn't answer. Try again in a moment.</div>}
      {app && (
        <>
          <div className={s.price}>
            {p?.pct > 0 && <span className={s.pct}>-{p.pct}%</span>}
            {p?.pct > 0 && <s>{p.initialText}</s>}
            <b>{app.free ? 'Free' : p?.finalText || (app.release?.soon ? 'Not out yet' : 'No price here')}</b>
          </div>
          {app.release?.text && <div className={s.muted}>{app.release.soon ? 'Coming ' : 'Released '}{app.release.text}</div>}
          {app.genres?.length > 0 && <div className={s.badges}>{app.genres.slice(0, 4).map(g => <Chip key={g}>{g}</Chip>)}</div>}
          {app.description && <p className={s.desc}>{app.description}</p>}
        </>
      )}
      <SteamLink appid={game.appid} />
      {row
        ? <button type="button" className={s.btnWide} onClick={() => onOpenRow(row)}><IconCheck size={15} /> On your Game List: change it</button>
        : (
          <>
            <h3 className={s.h3}>Add to your Game List as</h3>
            <StatusPicker value={status} onPick={setStatus} />
            <button type="button" className={s.btnWide} data-phone-add-confirm="" onClick={() => {
              onAdd({ name: app?.name || game.name, steam_app_id: game.appid, status, banner_url: app?.header_image || (game.art?.startsWith('https://') ? game.art : null), release_date: app?.release?.text || game.release || null, genres: app?.genres || [] })
              onClose()
            }}>Add to Game List</button>
          </>
        )}
    </Sheet>
  )
}

// Find a game on Steam and add it.
export function AddSheet({ rows, onClose, onOpenStore }) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (q.trim().length < 2) { setHits(null); return }
    let live = true
    setBusy(true)
    const t = setTimeout(() => {
      api.searchSteam(q.trim()).then(r => { if (live) setHits(r) }).catch(() => { if (live) setHits([]) }).finally(() => { if (live) setBusy(false) })
    }, 350)
    return () => { live = false; clearTimeout(t) }
  }, [q])
  const listed = new Set(rows.filter(r => r.steam_app_id).map(r => r.steam_app_id))
  return (
    <Sheet onClose={onClose} label="Add a game">
      <h2 className={s.sheetTitle}>Add a game</h2>
      <label className={s.search}>
        <IconSearch size={16} />
        <input autoFocus type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Search Steam" enterKeyHint="search" data-phone-search="" />
      </label>
      {busy && <div className={s.muted}><IconLoader2 size={13} className="spin" /> Searching Steam…</div>}
      {hits && hits.length === 0 && !busy && <div className={s.muted}>Steam has no game by that name.</div>}
      <div className={s.rows}>
        {(hits || []).map(h => (
          <button key={h.steam_app_id} type="button" className={s.row} data-phone-hit="" onClick={() => onOpenStore({ appid: h.steam_app_id, name: h.name, art: h.header_image || h.capsule })}>
            <Cover src={h.capsule || h.header_image} name={h.name} className={s.rowThumbWide} wide />
            <div className={s.rowText}><b>{h.name}</b>{listed.has(h.steam_app_id) && <span>On your Game List</span>}</div>
          </button>
        ))}
      </div>
    </Sheet>
  )
}

// The account: which Steam account, the PCs and phones signed in, sign out, delete.
