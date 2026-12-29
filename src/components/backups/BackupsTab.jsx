import React, { useEffect, useRef, useState } from 'react'
import {
  IconShieldCheck, IconAlertTriangle, IconDeviceDesktop, IconBrandGoogleDrive, IconRefresh, IconLoader2,
  IconExternalLink, IconChevronDown, IconHistory, IconDownload, IconFolder,
  IconArchive, IconCheck, IconCloudOff, IconFileZip, IconBrandGoogle, IconBrandDropbox, IconBrandApple, IconCloud, IconCloudUp,
  IconRestore, IconSearch, IconInfoCircle, IconAdjustments, IconDeviceDesktopUp, IconDeviceFloppy,
} from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import { DriveBlockedHint } from './DriveSetupModal'
import DriveOffer from './DriveOffer'
import { fileUrl, timeAgo } from '../../lib/utils'
import { Skeleton } from '../ui/Skeleton'
import { matchesSearch } from '../../lib/searchRank'
import st from '../../pages/Settings.module.css'
import b from './BackupsTab.module.css'

// Settings → Backups. KoZo finds every game's saves and backs them up before
// and after each session (electron/services/saveDetect.js, saveVault.js), plus
// the library itself (autoBackup). All of it lives in one "KoZo Backup" folder
// KoZo picks (backupHome.js, never Temp), and is copied to Google Drive
// (googleDrive.js) when KoZo has a Google client (defaults.js, or the maker's
// own in Connections > Advanced); without one the Drive row stays hidden. One
// file with everything (kozoPack.js) works for everyone, and so does a copy in a
// folder the user picks (backupCopy.js): their own cloud sync folder or a USB
// stick. This page shows that it's working, how to put one game's save back, where the backups
// are and how to get everything back on a new PC. It's built from the same sections, list rows
// and switch as the other Settings tabs (the maker: it "don't match the design of the KoZo
// application", and getting a save back was "a bit complicated").

const CLOUD_ICONS = { google: IconBrandGoogleDrive, dropbox: IconBrandDropbox, icloud: IconBrandApple, mega: IconCloud }

export function fmtSize(n) {
  if (!n) return '0 MB'
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(n >= 100 * 1024 ** 2 ? 0 : 1)} MB`
  return `${Math.max(1, Math.round(n / 1024))} KB`
}

const api = () => window.kozo?.api

export default function BackupsTab({ onManageSaves }) {
  const [overview, setOverview] = useState(null)
  const [storage, setStorage] = useState(null)
  const [drive, setDrive] = useState(null)
  const [auto, setAuto] = useState(true)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState(null)
  const [found, setFound] = useState([])
  const [restoreAll, setRestoreAll] = useState(false)
  const [query, setQuery] = useState('')
  const [showAll, setShowAll] = useState(false)
  const [packProgress, setPackProgress] = useState(null)
  const [moveProgress, setMoveProgress] = useState(null)   // { done, total } bytes while backups move
  const [copy, setCopy] = useState(null)       // the copy folder's status
  const [clouds, setClouds] = useState([])     // cloud folders found on this PC
  const [offPcOpen, setOffPcOpen] = useState(false)
  const [getBackOpen, setGetBackOpen] = useState(false)

  // Whether the copy folder and Google Drive have answered once (even with an error): until then
  // "Off this PC" doesn't say "Not set up", which it said for a moment to people who had set it up.
  const [placesKnown, setPlacesKnown] = useState({ copy: false, drive: false })
  const known = (k) => () => setPlacesKnown(p => (p[k] ? p : { ...p, [k]: true }))
  const loadCopy = () => Promise.resolve(api()?.backup?.copyStatus?.()).then(r => { if (r?.ok) setCopy(r.data) }).catch(() => {}).finally(known('copy'))
  // Only the newest answer counts: one asked for before a delete could arrive after it.
  const overviewAsk = useRef(0)
  const loadOverview = () => { const mine = ++overviewAsk.current; return api()?.saves?.overview?.().then(r => { if (r?.ok && mine === overviewAsk.current) setOverview(r.data) }) }
  const loadStorage = () => api()?.saves?.storage?.().then(r => { if (r?.ok) setStorage(r.data) })
  const loadDrive = () => Promise.resolve(api()?.drive?.status?.()).then(r => { if (r?.ok) setDrive(r.data) }).catch(() => {}).finally(known('drive'))

  useEffect(() => {
    loadOverview(); loadStorage(); loadDrive(); loadCopy()
    api()?.backup?.copyDetect?.().then(r => { if (r?.ok) setClouds(r.data || []) })
    api()?.saves?.getAutoBackup?.().then(r => { if (r?.ok) setAuto(!!r.data) })
    api()?.backup?.findExisting?.().then(r => { if (r?.ok) setFound(r.data.filter(f => !f.current && f.games)) })
    // Look for saves again (new games, games played since), then refresh.
    api()?.saves?.detect?.().then(() => loadOverview())
    const off = window.kozo?.events?.onDriveStatus?.((st) => setDrive(st))
    const offPack = window.kozo?.events?.onPackProgress?.((p) => setPackProgress(p))
    const offMove = window.kozo?.events?.onSavesMoveProgress?.((p) => setMoveProgress(p))
    const offCopy = window.kozo?.events?.onBackupCopyStatus?.((st) => setCopy(st))
    // Backups made or tidied while the page is open: it kept showing the numbers it opened with.
    const offSaves = window.kozo?.events?.onSavesChanged?.(() => { loadOverview(); loadStorage() })
    return () => { try { off?.(); offPack?.(); offCopy?.(); offMove?.(); offSaves?.() } catch {} }
  }, [])

  async function run(key, fn, done) {
    setBusy(key); setMsg(null)
    try {
      const r = await fn()
      if (r && r.ok === false) setMsg({ type: 'error', text: r.error || 'That did not work' })
      else if (done) {
        // A function may return nothing (a cancelled folder picker): no message.
        const text = typeof done === 'function' ? done(r?.data) : done
        if (text) setMsg({ type: 'ok', text })
      }
    } finally { setBusy(''); loadOverview(); loadStorage(); loadDrive(); loadCopy() }
  }

  // From the Off this PC window: it closes once the folder is set. A refusal
  // stays there with its reason; cancelling the folder picker changes nothing.
  async function chooseCopy(folder) {
    setBusy('copy'); setMsg(null)
    const r = await api()?.backup?.copySet?.(folder).catch(e => ({ ok: false, error: e?.message }))
    setBusy('')
    if (r?.ok === false) { setMsg({ type: 'error', text: r.error || 'That folder cannot be used' }); return }
    if (r?.data) { setMsg({ type: 'ok', text: `KoZo now keeps a copy of your backups in ${r.data}.` }); setOffPcOpen(false) }
    loadCopy()
  }
  // Google Drive asks what to add, one question at a time (DriveOffer).
  const [driveOffer, setDriveOffer] = useState(null)
  async function offerFromDrive() {
    setBusy('restoreDrive'); setMsg(null)
    const r = await api()?.drive?.offer?.({ all: true })
    setBusy('')
    setGetBackOpen(false)
    if (r?.ok === false) setMsg({ type: 'error', text: r.error || 'Google Drive did not answer.' })
    else if (r?.data?.anything) setDriveOffer(r.data)
    else setMsg({ type: 'ok', text: 'Nothing new on Google Drive. Everything there is already on this PC.' })
  }
  // From the Get everything back window: it closes when the restore has finished.
  async function getBack(fn) {
    await fn()
    setGetBackOpen(false)
  }

  // Any folder holding a backup: it stays where it is, and saves come down to this PC.
  async function restoreFromFolder() {
    const p = await api()?.dialog?.pickFolder?.()
    const dir = p?.ok ? p.data : null
    if (dir) run('folder', () => api().backup.restoreFolder(dir, { copy: true }), 'Restored. Your saves from that folder are listed above.')
  }

  async function toggleAuto(v) {
    setAuto(v)
    await api()?.saves?.setAutoBackup?.(v)
  }

  // A second click restarts the sign-in (Google's "Access blocked" page never
  // comes back), so only the newest attempt may change the UI.
  const driveTry = useRef(0)
  async function connectDrive() {
    const mine = ++driveTry.current
    setBusy('drive'); setMsg(null)
    const r = await api()?.drive?.connect?.()
    if (mine !== driveTry.current) return
    setBusy('')
    const d = r?.data
    if (d?.error && d.error !== 'superseded') setMsg({ type: 'error', text: 'Google did not finish signing in. Try again.' })
    else if (d?.email != null) setOffPcOpen(false)
    loadDrive()
  }

  // One file with everything: save it anywhere, open it on any PC.
  async function exportPack() {
    setBusy('packOut'); setMsg(null); setPackProgress(null)
    const r = await api()?.pack?.exportAll?.()
    setBusy(''); setPackProgress(null)
    if (r?.ok === false) setMsg({ type: 'error', text: r.error || 'The file could not be saved.' })
    else if (r?.data) setMsg({ type: 'ok', text: `Saved ${r.data.games} games and every save backup (${fmtSize(r.data.bytes)}). Keep the file anywhere: a USB stick, a cloud folder, an email to yourself.` })
  }
  async function importPack() {
    setBusy('packIn'); setMsg(null); setPackProgress(null)
    const r = await api()?.pack?.importAll?.()
    setBusy(''); setPackProgress(null)
    if (r?.ok === false) { setMsg({ type: 'error', text: r.error || 'That file could not be opened.' }); return }
    if (!r?.data) return
    setMsg({ type: 'ok', text: `Brought back ${r.data.data?.games ?? 0} games and their save backups.` })
    loadOverview(); loadStorage()
    if (r.data.files > 0) setRestoreAll(true)
  }

  const list = overview || []
  const withSaves = list.filter(g => g.confirmed || g.count > 0 || g.off)
  const quiet = list.filter(g => !g.confirmed && !g.count && !g.off)
  const backedUp = withSaves.filter(g => g.count > 0)
  const waiting = withSaves.filter(g => !g.count && !g.off)
  const turnedOff = withSaves.filter(g => g.off)
  const safe = backedUp.filter(g => !g.off)   // off = its old backups are kept, but it isn't protected
  const lastAt = list.map(g => g.latestAt).filter(Boolean).sort().pop()
  const lowSpace = storage?.free != null && storage.free < 2 * 1024 ** 3
  const driveProblem = drive?.connected && (drive.error || drive.last?.over)
  const copyProblem = copy?.configured && (!copy.reachable || copy.error)

  let title, sub, warn = false
  if (!auto) { title = 'Automatic backups are off'; sub = 'Turn them on so KoZo keeps your saves safe.'; warn = true }
  else if (storage?.missing) { title = "KoZo can't reach your backup folder"; sub = `New saves aren't being backed up. Plug in the drive that holds ${storage.base}, or pick another place below.`; warn = true }
  else if (lowSpace) { title = 'The backup drive is almost full'; sub = 'New backups wait until there is 2 GB free. Free some space or move the backups.'; warn = true }
  else if (!withSaves.length) { title = 'Ready'; sub = 'KoZo backs up a game\'s saves the first time you play it.' }
  else if (!safe.length && !waiting.length) { title = 'Backups are off for these games'; sub = 'Open a game below to turn its backups on again.' }
  else if (!safe.length) { title = `${waiting.length} game${waiting.length === 1 ? '' : 's'} waiting for a first backup`; sub = 'KoZo knows where the saves are, and backs them up the next time you play.' }
  else { title = `${safe.length} game${safe.length === 1 ? '' : 's'} protected`; sub = `Backed up before and after every session${lastAt ? `. Last backup ${timeAgo(lastAt)}` : ''}.${waiting.length ? ` ${waiting.length} more waiting for a first backup.` : ''}${turnedOff.length ? ` Backups are off for ${turnedOff.length}.` : ''}` }

  // Put a save back: the games with backups first (newest first), then the ones waiting for a
  // first backup. Five show, the rest behind Show all; a search finds any. Games whose backups the
  // player turned off sit closed under it (the maker: "I stop the backup but they still there").
  const ordered = safe.slice().sort((a, x) => String(x.latestAt || '').localeCompare(String(a.latestAt || ''))).concat(waiting)
  const shown = query.trim() ? [...ordered, ...turnedOff].filter(g => matchesSearch(g.name, query)) : showAll ? ordered : ordered.slice(0, 5)
  const open = (g) => onManageSaves?.({ id: g.id, name: g.name })
  const pct = (p) => (p ? ` ${Math.round((p.done / Math.max(1, p.total)) * 100)}%` : '')

  return (
    <div className={st.tabContent} data-backups="">
      {/* 1. Is it on, and is everything safe? */}
      <section className={st.section}>
        <div className={st.sectionHeader}>
          {warn ? <IconAlertTriangle size={15} stroke={1.6} /> : <IconShieldCheck size={15} stroke={1.6} />}
          <span>Automatic backups</span>
        </div>
        <div className={st.toggleList}>
          <div className={st.toggleRow} onClick={() => toggleAuto(!auto)}>
            <div className={st.toggleInfo}>
              {/* Until the saves are counted it doesn't say "Ready": it may not be. */}
              {overview || !auto || lowSpace || storage?.missing
                ? <><div className={st.toggleLabel}>{title}</div><div className={st.toggleDesc}>{sub}</div></>
                : <><Skeleton w={170} h={14} /><Skeleton w="min(360px, 90%)" h={11} style={{ marginTop: 6 }} /></>}
            </div>
            <button type="button" role="switch" aria-checked={auto} aria-label="Back up automatically"
              className={`${st.toggle} ${auto ? st.toggleOn : ''}`} onClick={e => { e.stopPropagation(); toggleAuto(!auto) }}>
              <span className={st.toggleThumb} />
            </button>
          </div>
        </div>
        {warn && overview && (
          <div className={`${st.statusLine} ${st.statusWarning}`}><IconAlertTriangle size={14} className={st.statusIcon} /><span>{sub}</span></div>
        )}
        {msg && (
          <div className={`${st.statusLine} ${msg.type === 'error' ? st.statusError : st.statusSuccess}`} data-backups-msg="">
            {msg.type === 'error' ? <IconAlertTriangle size={14} className={st.statusIcon} /> : <IconCheck size={14} className={st.statusIcon} />}
            <span>{msg.text}</span>
          </div>
        )}
      </section>

      {/* 2. Put a save back: the thing people come here for (the maker: "it's a bit complicated how
          I can retrieve the saves"). One row per game, Restore opens its restore points. */}
      <section className={st.section} data-backups-restore="">
        <div className={st.sectionHeader}><IconRestore size={15} stroke={1.6} /><span>Put a save back</span></div>
        <p className={st.sectionDesc}>Press Restore on a game. The save you have now is kept, so you can undo.</p>
        {ordered.length + turnedOff.length > 5 && (
          <div className={`${st.keyInputWrap} ${b.search} hasRing`}>
            <IconSearch size={14} className={b.searchIcon} />
            <input className={st.keyInput} placeholder="Find a game" value={query} onChange={e => setQuery(e.target.value)}
              spellCheck={false} aria-label="Find a game in your backups" />
          </div>
        )}
        {!overview ? (
          <div className={st.connList}>{[0, 1, 2].map(i => <div key={i} className={st.connRow}><Skeleton w={38} h={38} r={10} /><div className={st.connText}><Skeleton w={160} h={12} /><Skeleton w={240} h={10} style={{ marginTop: 4 }} /></div></div>)}</div>
        ) : ordered.length + turnedOff.length === 0 ? (
          <div className={`${st.statusLine} ${st.statusNeutral}`}><IconInfoCircle size={14} className={st.statusIcon} /><span>No backups yet. Play a game and KoZo finds where it saves, then backs it up before and after every session.</span></div>
        ) : (
          <div className={st.connList}>
            {shown.map(g => <GameRow key={g.id} g={g} onOpen={() => open(g)} />)}
            {query.trim() && !shown.length && <div className={`${st.statusLine} ${st.statusNeutral}`}><span>No game called "{query.trim()}" has backups.</span></div>}
          </div>
        )}
        <div className={st.keyRow}>
          {!query.trim() && ordered.length > 5 && (
            <button type="button" className={st.testBtn} onClick={() => setShowAll(v => !v)}>
              <IconChevronDown size={14} className={showAll ? b.flip : ''} /> {showAll ? 'Show fewer' : `Show all ${ordered.length} games`}
            </button>
          )}
          {backedUp.length > 1 && (
            <button type="button" className={st.testBtn} disabled={!!busy} onClick={() => setRestoreAll(true)} data-backups-restore-all=""
              title="Tick the games you want and their newest backups go back in one go. Made for a new PC. The saves there now are backed up first.">
              <IconHistory size={14} /> Put back several at once
            </button>
          )}
        </div>
        {turnedOff.length > 0 && !query.trim() && (
          <details className={b.quiet} data-backups-off="">
            <summary>Backups off ({turnedOff.length})</summary>
            <div className={st.connList}>{turnedOff.map(g => <GameRow key={g.id} g={g} quiet onOpen={() => open(g)} />)}</div>
          </details>
        )}
        {quiet.length > 0 && (
          <details className={b.quiet}>
            <summary>Not played on this PC yet ({quiet.length})</summary>
            <div className={st.connList}>{quiet.map(g => <GameRow key={g.id} g={g} quiet onOpen={() => open(g)} />)}</div>
          </details>
        )}
      </section>

      {/* 3. Where they are */}
      <section className={st.section}>
        <div className={st.sectionHeader}><IconDeviceDesktop size={15} stroke={1.6} /><span>Where they're kept</span></div>
        <div className={st.connList}>
          <div className={st.connRow}>
            <span className={st.connIcon}><IconDeviceDesktop size={20} /></span>
            <div className={st.connText}>
              <strong>This PC</strong>
              {storage ? <span className={st.connStatus} title={storage.base || ''}>{fmtSize(storage.bytes)} used{storage.free != null ? `, ${fmtSize(storage.free)} free` : ''}{storage.base ? <> in <b>{storage.base}</b></> : null}</span>
                : <Skeleton w={150} h={11} style={{ marginTop: 3 }} />}
            </div>
            <div className={st.connActions}>
              <button type="button" className={st.testBtn} title="Open the backup folder in Windows" onClick={() => storage?.base && api()?.shell?.openPath?.(storage.base)} disabled={!storage}>
                <IconExternalLink size={14} /> Open
              </button>
            </div>
          </div>
          {/* Backups an older KoZo kept elsewhere (its "sync folder"): say where, and offer to bring
              them into the backup folder. A copy between drives can pause KoZo a moment. */}
          {storage?.apart && (
            <div className={`${st.statusLine} ${st.statusWarning} ${b.noteRow}`} data-backups-apart="">
              <IconAlertTriangle size={14} className={st.statusIcon} />
              <span className={b.noteText}>They're in an older KoZo folder, not in <b>{storage.home}</b>. They're safe there; moving them keeps everything in one place.</span>
              <button type="button" className={st.testBtn} disabled={!!busy}
                onClick={() => run('moveHome', () => api().saves.moveHome(), (d) => d ? `Backups moved to ${d}.` : null)}>
                {busy === 'moveHome' ? <><IconLoader2 size={14} className="spin" /> Moving…{pct(moveProgress)}</> : <><IconFolder size={14} /> Move them</>}
              </button>
            </div>
          )}
          {/* A move runs in the background now; it froze KoZo for the whole copy before. */}
          {moveProgress && (
            <div className={`${st.statusLine} ${st.statusInfo}`} data-backups-moving="">
              <IconLoader2 size={14} className={`${st.statusIcon} spin`} />
              <span>Moving your backups{pct(moveProgress)} ({fmtSize(moveProgress.done)} of {fmtSize(moveProgress.total)}). You can keep using KoZo; nothing is deleted until each game is copied.</span>
            </div>
          )}

          {!(placesKnown.copy && placesKnown.drive) && !copy?.configured && !drive?.connected && (
            <div className={st.connRow}>
              <span className={st.connIcon}><IconCloudUp size={20} /></span>
              <div className={st.connText}><strong>Off this PC</strong><Skeleton w={250} h={11} style={{ marginTop: 3 }} /></div>
            </div>
          )}
          {placesKnown.copy && placesKnown.drive && !copy?.configured && !drive?.connected && (
            <div className={st.connRow}>
              <span className={st.connIcon}><IconCloudUp size={20} /></span>
              <div className={st.connText}>
                <strong>Off this PC</strong>
                <span className={`${st.connStatus} ${st.conn_warn}`}>{drive?.error === 'signed_out' ? 'Google signed KoZo out. Set it up again.' : 'Not set up. If this PC dies, your backups go with it.'}</span>
              </div>
              <div className={st.connActions}><button type="button" className={st.testBtn} title="Google Drive, a cloud folder or another drive" onClick={() => setOffPcOpen(true)}>Set up</button></div>
            </div>
          )}

          {copy?.configured && (
            <div className={st.connRow}>
              <span className={st.connIcon}><IconCloudUp size={20} /></span>
              <div className={st.connText}>
                <strong>Cloud folder</strong>
                <span className={`${st.connStatus} ${copyProblem ? st.conn_warn : st.conn_ok}`} title={copy.dir}>
                  {!copy.reachable ? `Can't reach ${copy.dir}. Plug it in or start its sync app.`
                    : copy.syncing ? `Copying to ${copy.dir}…`
                    : copy.error ? `Some files could not be copied to ${copy.dir}.`
                    : copy.lastAt ? `Copied ${timeAgo(copy.lastAt)} to ${copy.dir}`
                    : copy.dir}
                </span>
              </div>
              <div className={st.connActions}>
                <button type="button" className={st.testBtn} disabled={!!busy || copy.syncing}
                  onClick={() => run('copyNow', () => api().backup.copyNow(), (d) => d?.error ? null : 'Your backup copy is up to date.')}>
                  {busy === 'copyNow' || copy.syncing ? <IconLoader2 size={14} className="spin" /> : <IconRefresh size={14} />} Copy now
                </button>
              </div>
            </div>
          )}

          {drive?.connected && (
            <div className={st.connRow}>
              <span className={`${st.connIcon} ${b.driveIcon}`}><IconBrandGoogleDrive size={20} /></span>
              <div className={st.connText}>
                <strong>Google Drive</strong>
                <span className={`${st.connStatus} ${driveProblem ? st.conn_warn : st.conn_ok}`}>
                  {drive.error ? `Last copy failed: ${drive.error}`
                    : drive.syncing ? 'Copying…'
                    : drive.lastSync ? <>Copied {timeAgo(drive.lastSync)}{drive.email ? <> to <b>{drive.email}</b></> : null}</>
                    : 'Connected. The first copy starts in a moment.'}
                </span>
              </div>
              <div className={st.connActions}>
                <button type="button" className={st.testBtn} onClick={() => run('sync', () => api().drive.sync(), (d) => d?.error ? `Copy failed: ${d.error}` : 'Google Drive is up to date.')} disabled={busy === 'sync' || drive.syncing}>
                  {busy === 'sync' || drive.syncing ? <IconLoader2 size={14} className="spin" /> : <IconRefresh size={14} />} Copy now
                </button>
              </div>
            </div>
          )}
        </div>
        {drive?.last?.over && <p className={st.sectionDescQuiet}>Not every backup fits in your Google Drive space for KoZo. The newest one of every game is there.</p>}
        {drive?.last?.big?.length > 0 && <p className={st.sectionDescQuiet}>Kept on this PC only (over 2 GB): {drive.last.big.join(', ')}.</p>}
      </section>

      {/* 4. Another PC, or a new Windows */}
      <section className={st.section}>
        <div className={st.sectionHeader}><IconDeviceDesktopUp size={15} stroke={1.6} /><span>A new PC or a new Windows</span></div>
        <p className={st.sectionDesc}>Bring everything back, or carry it to another PC.</p>
        <div className={st.keyRow}>
          <button type="button" className={st.testBtn} disabled={!!busy} onClick={() => setGetBackOpen(true)}
            title="Your library, playtime and saves from Google Drive, a backup folder or a .kozo file">
            <IconHistory size={14} /> Get everything back
          </button>
          <button type="button" className={st.testBtn} disabled={!!busy} onClick={exportPack} title="Your library, playtime and every save backup in one .kozo file. Open it on any PC.">
            {busy === 'packOut' ? <IconLoader2 size={14} className="spin" /> : <IconDownload size={14} />}
            {busy === 'packOut' ? `Saving…${pct(packProgress)}` : 'Save everything to one file'}
          </button>
        </div>
      </section>

      {/* 5. Closed until wanted */}
      <details className={`${st.section} ${st.foldSection}`}>
        <summary className={st.sectionHeader}>
          <IconAdjustments size={15} stroke={1.6} /><span>More options</span>
          <IconChevronDown size={14} className={st.foldChev} />
        </summary>
        <div className={b.moreBody}>
          <Row label="Keep at most on this PC" hint="The oldest automatic backups go first when it's full. The newest of every game always stays.">
            <Seg value={String(storage?.capGb ?? 2)} onChange={async v => { await api()?.saves?.setCap?.(Number(v)); loadStorage() }}
              options={[['1', '1 GB'], ['2', '2 GB'], ['5', '5 GB'], ['0', 'No limit']]} />
          </Row>
          {drive?.connected && (
            <Row label="Google Drive space for KoZo" hint="Older backups stay on this PC when it's full.">
              <Seg value={String(drive?.budgetGb ?? 1)} onChange={async v => { await api()?.drive?.setBudget?.(Number(v)); loadDrive() }}
                options={[['0.5', '500 MB'], ['1', '1 GB'], ['2', '2 GB'], ['5', '5 GB']]} />
            </Row>
          )}
          <div className={st.keyRow}>
            <button type="button" className={st.testBtn} disabled={!!busy} title="A new backup for every game whose save changed since its last one"
              onClick={() => run('all', () => api().saves.backupAll(), (d) => `${d?.backedUp ?? 0} games backed up.`)}>
              {busy === 'all' ? <IconLoader2 size={14} className="spin" /> : <IconArchive size={14} />} Back up every game now
            </button>
            {(copy?.configured || drive?.connected) && (
              <button type="button" className={st.testBtn} disabled={!!busy} onClick={() => setOffPcOpen(true)} title="The copy that survives if this PC dies: Google Drive, a cloud folder or another drive">
                <IconCloudUp size={14} /> Change where copies go
              </button>
            )}
            <button type="button" className={st.testBtn} disabled={!!busy} title="Pick another folder or drive. The backups you have move there too."
              onClick={() => run('move', () => api().saves.moveBase(), (d) => d ? `Backups moved to ${d}.` : null)}>
              <IconFolder size={14} /> Move backups on this PC
            </button>
            {copy?.configured && (
              <button type="button" className={st.testBtn} disabled={!!busy} title="The files already in that folder stay" onClick={() => run('copyOff', () => api().backup.copyOff(), 'Stopped copying. The files already in that folder stay.')}>
                <IconCloudOff size={14} /> Stop copying to my cloud folder
              </button>
            )}
            {drive?.connected && (
              <button type="button" className={st.testBtn} title="The copy on Google Drive stays" onClick={() => run('disc', () => api().drive.disconnect(), 'Google Drive disconnected. The copy there stays.')}>
                <IconCloudOff size={14} /> Disconnect Google Drive
              </button>
            )}
          </div>
        </div>
      </details>

      {offPcOpen && (
        <Modal title="Keep a copy off this PC" icon={<IconCloudUp size={16} />} onClose={() => setOffPcOpen(false)} width={500}
          footer={<button type="button" className={ms.btnCancel} onClick={() => setOffPcOpen(false)}>Close</button>}>
          <p className={b.foldNote}>In your own storage. Pick one, and KoZo keeps it up to date.</p>
          <div className={b.actionsCol}>
            {clouds.map(c => {
              const Icon = CLOUD_ICONS[c.id] || IconCloud
              return (
                <button key={c.id} type="button" className={b.action} disabled={!!busy} onClick={() => chooseCopy(c.path)}>
                  <Icon size={18} />
                  <span><strong>{c.name}</strong><small>{c.path}</small></span>
                </button>
              )
            })}
            {drive?.configured && !drive.connected && (
              <button type="button" className={b.action} onClick={connectDrive} title={busy === 'drive' ? 'Start the sign-in again' : undefined}>
                {busy === 'drive' ? <IconLoader2 size={18} className="spin" /> : <IconBrandGoogle size={18} />}
                <span><strong>{busy === 'drive' ? 'Waiting for Google…' : 'Sign in with Google'}</strong><small>Google Drive, without installing anything</small></span>
              </button>
            )}
            <button type="button" className={b.action} disabled={!!busy && busy !== 'drive'} onClick={() => chooseCopy(null)}>
              <IconFolder size={18} />
              <span><strong>Choose a folder</strong><small>Any cloud folder, USB stick or second drive</small></span>
            </button>
          </div>
          {busy === 'drive' && <DriveBlockedHint />}
          {!clouds.length && <p className={b.foldNote} style={{ marginTop: 10 }}>Install Google Drive for Desktop, Dropbox or MEGA and its folder shows up here.</p>}
          {msg?.type === 'error' && <p className={`${b.msg} ${b.msgErr}`} style={{ marginTop: 10 }}><IconAlertTriangle size={13} /> {msg.text}</p>}
        </Modal>
      )}

      {getBackOpen && (
        <Modal title="Get everything back" icon={<IconHistory size={16} />} onClose={() => setGetBackOpen(false)} width={500}
          footer={<button type="button" className={ms.btnCancel} onClick={() => setGetBackOpen(false)} disabled={!!busy}>Close</button>}>
          <p className={b.foldNote}>After a new Windows, or on another PC. Where is your backup?</p>
          <div className={b.actionsCol}>
            {found.map(f => (
              <button key={f.path} type="button" className={b.action} disabled={!!busy}
                onClick={() => getBack(() => run('folder', () => api().backup.restoreFolder(f.path, { copy: f.kind === 'copy' }), 'Restored. Your saves from that folder are back too.'))}>
                <IconFolder size={18} />
                <span><strong title={f.path}>{f.path}</strong><small>{f.games} games{f.at ? `, saved ${timeAgo(f.at)}` : ''}</small></span>
              </button>
            ))}
            {drive?.connected && (
              <button type="button" className={b.action} disabled={!!busy} onClick={offerFromDrive} data-offer-drive>
                <IconBrandGoogleDrive size={18} />
                <span><strong>{busy === 'restoreDrive' ? 'Looking…' : 'Google Drive'}</strong><small>Asks what to add: Game List, Library, game saves</small></span>
              </button>
            )}
            <button type="button" className={b.action} disabled={!!busy} onClick={() => getBack(restoreFromFolder)}>
              <IconFolder size={18} />
              <span><strong>{busy === 'folder' ? 'Bringing it back…' : 'A folder'}</strong><small>A KoZo Backup folder in a cloud folder or on a USB stick</small></span>
            </button>
            <button type="button" className={b.action} disabled={!!busy} onClick={() => getBack(importPack)}>
              <IconFileZip size={18} />
              <span><strong>{busy === 'packIn' ? (packProgress ? `Opening… ${Math.round((packProgress.done / Math.max(1, packProgress.total)) * 100)}%` : 'Opening…') : 'A .kozo file'}</strong><small>The one file you saved</small></span>
            </button>
          </div>
          <div className={b.modalLinks}>
            {backedUp.length > 0 && <button type="button" className={b.linkBtn} disabled={!!busy} onClick={() => { setGetBackOpen(false); setRestoreAll(true) }}>Put saves back from this PC's backups</button>}
            <button type="button" className={b.linkBtn} disabled={!!busy} onClick={() => getBack(() => run('file', () => api().backup.import(), (d) => d ? `Restored ${d.games} games and ${d.sessions} sessions.` : null))}>Open an older library file (.json)</button>
          </div>
        </Modal>
      )}

      {restoreAll && <RestoreAllModal onClose={() => { setRestoreAll(false); loadOverview() }} />}
      {driveOffer && <DriveOffer offer={driveOffer} onClose={() => { setDriveOffer(null); loadOverview(); loadStorage() }} />}
    </div>
  )
}

// One game in Put a save back: its cover, when it was last backed up, and Restore.
function GameRow({ g, quiet, onOpen }) {
  const [broken, setBroken] = useState(false)
  const art = !broken && (g.art ? fileUrl(g.art) : g.artUrl)
  return (
    <div className={`${st.connRow} ${b.gameRow} ${quiet ? b.gameQuiet : ''}`} onClick={onOpen} data-gpnav="" data-backup-game={g.id}>
      <span className={`${st.connIcon} ${b.art}`}>{art ? <img src={art} alt="" loading="lazy" onError={() => setBroken(true)} /> : <IconDeviceFloppy size={18} />}</span>
      <div className={st.connText}>
        <strong>{g.name}</strong>
        <span className={`${st.connStatus} ${g.count && !g.off ? st.conn_ok : ''}`}>
          {g.off ? `Backups off${g.count ? ` · ${g.count} kept` : ''}`
            : quiet ? 'No save on this PC yet'
            : g.count ? `Last backup ${timeAgo(g.latestAt)} · ${g.count} backup${g.count === 1 ? '' : 's'} · ${fmtSize(g.bytes)}`
            : 'Saves found. KoZo backs them up when you play.'}
        </span>
      </div>
      <div className={st.connActions}>
        <button type="button" className={st.testBtn} title={g.count ? 'See its backups and put one back' : 'Where its saves are, and its backups on or off'} onClick={e => { e.stopPropagation(); onOpen() }}>
          {g.count ? <><IconRestore size={14} /> Restore</> : <><IconFolder size={14} /> Saves</>}
        </button>
      </div>
    </div>
  )
}

function Row({ label, hint, children }) {
  return (
    <div className={b.row}>
      <div className={b.rowText}><strong>{label}</strong>{hint && <small>{hint}</small>}</div>
      {children}
    </div>
  )
}
function Seg({ value, onChange, options }) {
  return (
    <div className={b.seg} role="radiogroup">
      {options.map(([v, l]) => (
        <button key={v} type="button" role="radio" aria-checked={value === v} className={value === v ? b.segOn : ''} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  )
}

function RestoreAllModal({ onClose }) {
  const [rows, setRows] = useState(null)
  const [pick, setPick] = useState(new Set())
  const [state, setState] = useState('idle')
  const [result, setResult] = useState(null)
  useEffect(() => {
    api()?.saves?.restorePlan?.().then(r => {
      if (!r?.ok) { setRows([]); return }
      setRows(r.data)
      // Missing here = surely wanted back; the rest the user ticks.
      setPick(new Set(r.data.filter(x => !x.hasSaveHere).map(x => x.id)))
    })
  }, [])
  const toggle = (id) => setPick(p => { const n = new Set(p); n.has(id) ? n.delete(id) : n.add(id); return n })
  async function go() {
    setState('working')
    const items = rows.filter(r => pick.has(r.id)).map(r => ({ id: r.id, snapshot: r.snapshot }))
    const r = await api()?.saves?.restoreMany?.(items)
    setResult(r?.ok ? r.data : [])
    setState('done')
  }
  const failed = (result || []).filter(r => !r.ok)
  return (
    <Modal title="Put saves back" icon={<IconHistory size={16} />} onClose={onClose} width={560}
      footer={state === 'done'
        ? <button type="button" className={ms.btnPrimary} onClick={onClose}>Done</button>
        : <>
            <button type="button" className={ms.btnCancel} onClick={onClose}>Cancel</button>
            <button type="button" className={ms.btnPrimary} onClick={go} disabled={!pick.size || state === 'working'}>
              {state === 'working' ? <><IconLoader2 size={14} className="spin" /> Restoring…</> : <><IconDownload size={14} /> Restore {pick.size || ''}</>}
            </button>
          </>}>
      {state === 'done' ? (
        <p className={b.foldNote}>
          {result.length - failed.length} restored.{failed.length ? ` ${failed.length} could not be restored (is the game running?).` : ''} Each game's save from before is kept in its older backups.
        </p>
      ) : (
        <>
          <p className={b.foldNote}>Each game gets its newest backup back. The save you have now is kept too, so nothing is lost.</p>
          {!rows ? <p className={b.foldNote}>Loading…</p> : (
            <div className={b.pickList}>
              {rows.map(r => (
                <label key={r.id} className={b.pickRow}>
                  <input type="checkbox" checked={pick.has(r.id)} onChange={() => toggle(r.id)} />
                  <span className={b.gameText}><strong>{r.name}</strong><small>Backup from {new Date(r.createdAt).toLocaleString()}{r.hasSaveHere ? ' · this PC has a save too' : ' · no save on this PC'}</small></span>
                </label>
              ))}
            </div>
          )}
        </>
      )}
    </Modal>
  )
}
