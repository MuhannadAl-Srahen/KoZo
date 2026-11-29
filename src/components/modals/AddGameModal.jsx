import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  IconSearch, IconPlus, IconCheck, IconAlertTriangle,
  IconDeviceGamepad2, IconCrosshair, IconFolderOpen, IconX,
} from '@tabler/icons-react'
import Modal, { modalStyles as ms } from '../ui/Modal'
import RunningProcessPicker from '../ui/RunningProcessPicker'
import LauncherNote from '../ui/LauncherNote'
import ImageCropModal from './ImageCropModal'
import {
  detectLauncherFromPath, deriveGameNameFromPath, exeLooksUnrelated, isHelperExe,
  KNOWN_SYSTEM_EXES, getBannerBg,
} from '../../lib/utils'
import { rankResults } from '../../lib/searchRank'
import s from './AddGameModal.module.css'


// Detect official vs cracked from install path. Known store paths = official.
const OFFICIAL_PATH_HINTS = [
  'steamapps\\common\\', 'steamapps/common/',
  '\\epic games\\', '/epic games/',
  '\\gog games\\', '/gog games/', '\\gog galaxy\\', '/gog galaxy/',
  '\\windowsapps\\', '/windowsapps/',          // Xbox / Microsoft Store
  '\\ubisoft game launcher\\', '\\ubisoft connect\\',
  '\\origin games\\', '/origin games/',
  '\\ea games\\', '/ea games/',
  '\\battle.net\\', '\\battlenet\\',
  '\\riot games\\', '/riot games/',
  '\\rockstar games\\', '/rockstar games/',
]

function detectOfficialFromPath(filePath) {
  if (!filePath) return null
  const lower = filePath.toLowerCase()
  return OFFICIAL_PATH_HINTS.some(h => lower.includes(h)) ? 'official' : 'cracked'
}

function debounce(fn, ms) {
  let t
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms) }
}


// Sharp appid header.jpg first; if it 404s (new/unreleased title) fall back to
// the hashed capsule from search, then to the icon.
function artChain(game) {
  return [game.header_image, game.capsule].filter(Boolean)
}
function bestArt(game) {
  return artChain(game)[0] || null
}
function bannerError(e, game) {
  const img = e.target
  const chain = artChain(game)
  const step = parseInt(img.dataset.step || '0', 10) + 1
  if (step < chain.length) {
    img.dataset.step = String(step)
    img.src = chain[step]
  } else {
    img.style.display = 'none'
  }
}

export default function AddGameModal({ onClose, onAdded, prefillExe, prefillInstallPath }) {
  // dialog:pickExe hands back path.dirname(exe), whose leaf is often a
  // structural folder ("…\007 First Light\Retail"). Taking it verbatim named
  // that game "Retail"; deriveGameNameFromPath climbs out to the real title.
  const initialQuery = deriveGameNameFromPath(prefillInstallPath)

  const [query, setQuery]         = useState(initialQuery)
  const [results, setResults]     = useState([])
  const [searching, setSearching] = useState(false)
  const [selected, setSelected]   = useState(null)
  const [isManual, setIsManual]   = useState(!!prefillExe && !initialQuery)

  const [name, setName]               = useState(initialQuery)
  const [exeName, setExeName]         = useState(prefillExe || '')
  const [installPath, setInstallPath] = useState(prefillInstallPath || '')
  const [launchFile, setLaunchFile]   = useState('')   // .bat / shortcut Play runs
  const [candidates, setCandidates]   = useState([])
  const [bannerPath, setBannerPath]   = useState('')
  const [cropSrc, setCropSrc]         = useState(null)   // data: URL pending crop
  const [isCracked, setIsCracked]     = useState(0)
  const [source, setSource]           = useState(() => detectLauncherFromPath(prefillInstallPath) || 'manual')
  const [saving, setSaving]           = useState(false)
  const [errors, setErrors]           = useState({})
  const [exeWarn, setExeWarn]         = useState(false)
  const [dupWarn, setDupWarn]         = useState(false)   // false, or the game already in KoZo
  // The same game added another way (Scan PC, no Steam id), found by its folder or name:
  // { game, by }. Adding the Steam version offers to make that entry the Steam game.
  const [same, setSame]               = useState(null)
  const [addAnyway, setAddAnyway]     = useState(false)
  const [showPicker, setShowPicker]   = useState(false)
  // Games that aren't on Steam, found on SteamGridDB (needs the user's key).
  const [sgdbResults, setSgdbResults] = useState([])
  const [sgdbPick, setSgdbPick]       = useState(null)   // { sgdb_id, name, cover, thumb }
  const [hasSgdbKey, setHasSgdbKey]   = useState(true)
  useEffect(() => {
    window.kozo?.api?.settings?.get?.('steamgriddb_key').then(r => setHasSgdbKey(!!(r?.ok && r.data)))
  }, [])

  // Steam search is a network call — a slow earlier response must not
  // overwrite a newer one, so only the latest request's result is applied.
  const searchSeq = useRef(0)
  const doSearch = useCallback(
    debounce(async (q) => {
      const seq = ++searchSeq.current
      if (!q.trim() || q.length < 2) { setResults([]); setSgdbResults([]); setSearching(false); return }
      setSearching(true)
      const [res, sg] = await Promise.all([
        window.kozo?.api?.steam?.search(q),
        window.kozo?.api?.sgdb?.searchGames?.(q).catch(() => null),
      ])
      if (seq !== searchSeq.current) return
      setSearching(false)
      const steam = res?.ok ? (res.data || []) : []
      setResults(steam)
      // Only the ones Steam didn't already return.
      setSgdbResults(sg?.ok ? (sg.data || []) : [])
    }, 400),
    []
  )

  useEffect(() => { doSearch(query) }, [query])

  function clearSelection() {
    setSelected(null)
    setSgdbPick(null)
    setIsManual(false)
    setName('')
    setBannerPath('')
    setIsCracked(0)
    setSource(detectLauncherFromPath(prefillInstallPath) || 'manual')
    setErrors({})
    setDupWarn(false)
    setSame(null)
    setAddAnyway(false)
    if (!prefillExe)         setExeName('')
    if (!prefillInstallPath) setInstallPath('')
  }

  function handleQueryChange(val) {
    if (selected || isManual) clearSelection()
    setQuery(val)
  }

  function pickGame(game) {
    setSelected(game)
    setIsManual(false)
    setName(game.name || '')
    setIsCracked(0)
    setSource('steam')
    setBannerPath('')
    setErrors({})
    setDupWarn(false)
    setSame(null)
    setAddAnyway(false)
    // Deliberately NOT guessed. This used to invent the executable from the
    // title — "Hollow Knight" became "hollowknigh.exe" (truncated at 12 chars)
    // — and processWatcher matches sessions purely on exe name, so the game
    // silently never tracked a single minute. A wrong name is worse than none:
    // it also looks plausible enough to pass the mismatch check below.
    // A Steam game still launches via steam://run/<appid> without it.
    if (!prefillExe) setExeName('')
    if (!prefillInstallPath) setInstallPath('')
  }

  // A game that isn't on Steam, picked from SteamGridDB: it's added like a
  // manual game, and its cover comes along.
  function pickSgdb(hit) {
    pickManual()
    setName(hit.name)
    setSgdbPick(hit)
  }

  function pickManual() {
    setSelected(null)
    setSgdbPick(null)
    setIsManual(true)
    setName(query.trim())
    setBannerPath('')
    setSource(detectLauncherFromPath(installPath) || 'manual')
    setErrors({})
    setDupWarn(false)
    setSame(null)
    setAddAnyway(false)
    if (!prefillExe) setExeName('')
    if (!prefillInstallPath) setInstallPath('')
  }

  function onExeChange(val) {
    setExeName(val)
    setExeWarn(KNOWN_SYSTEM_EXES.has(val.toLowerCase().trim()))
  }

  // Advisory only. Nothing else in KoZo ever checks that a game is pointed at
  // its OWN executable, so a wrong pick here silently credits another game's
  // playtime forever. Derived rather than set alongside every exe change so it
  // also re-evaluates when the user edits the name.
  const mismatch = useMemo(() => {
    const exe = exeName.trim()
    if (!exe || !name.trim()) return null
    if (isHelperExe(exe)) return 'helper'
    if (exeLooksUnrelated(name, installPath, exe)) return 'unrelated'
    return null
  }, [name, exeName, installPath])

  // The game KoZo already has for this: by Steam id, by folder or by name (games:findSame), or
  // null. A removed one (archived) is offered back instead of a dead end ("I removed it, installed
  // it again, and can't add it").
  async function findSame() {
    const r = await window.kozo?.api?.games?.findSame?.({
      steam_app_id: selected?.steam_app_id ?? null,
      name: typeof name === 'string' ? name.trim() : '',
      install_path: typeof installPath === 'string' ? installPath.trim() : '',
    })
    return r?.ok ? r.data : null
  }

  // The scanned entry becomes the Steam game: no second copy (the maker's God of War Ragnarok).
  async function useSteamFor(game) {
    setSaving(true)
    const safeTrim = (v) => (typeof v === 'string' ? v.trim() : '')
    const r = await window.kozo?.api?.games?.linkSteam?.(game.id, {
      steam_app_id: selected.steam_app_id,
      name: safeTrim(name) || selected.name,
      exe_name: safeTrim(exeName),
      install_path: safeTrim(installPath),
      capsule: selected?.capsule || null,
    })
    setSaving(false)
    if (r?.ok && r.data) {
      if (launchFile) await window.kozo?.api?.games?.update?.(game.id, { launch_file: launchFile })
      onAdded?.(r.data)
      onClose()
    } else setErrors({ save: r?.error || 'Could not update the game. Try again.' })
  }

  async function bringBack(game) {
    setSaving(true)
    const patch = { is_archived: 0 }
    const dir = typeof installPath === 'string' ? installPath.trim() : ''
    const exe = typeof exeName === 'string' ? exeName.trim() : ''
    if (dir) { patch.install_path = dir; patch.is_installed = 1 }
    if (exe && exe.toLowerCase().endsWith('.exe')) patch.exe_name = exe
    await window.kozo?.api?.games?.update(game.id, patch)
    setSaving(false)
    onAdded?.(game)
  }

  async function handleSave(opts) {
    const force = opts?.force === true || addAnyway
    const newErrors = {}
    if (!name.trim())    newErrors.name = 'Game name is required'
    // A Steam game launches through steam://run/<appid>, so the exe is only
    // needed for playtime tracking — don't block the add on it (the hint below
    // says what is lost). Everything else still needs it to launch at all.
    if (!exeName.trim() && !selected?.steam_app_id) newErrors.exeName = 'Executable name is required'
    if (exeName.trim() && !exeName.toLowerCase().trim().endsWith('.exe')) newErrors.exeName = 'Must end in .exe'
    if (Object.keys(newErrors).length) { setErrors(newErrors); return }

    setSaving(true)
    try {
      const found = await findSame()
      if (found?.by === 'steam') { setDupWarn(found.game); setSaving(false); return }
      if (found && !force) { setSame(found); setSaving(false); return }

      const safeTrim = (v) => (typeof v === 'string' ? v.trim() : '')
      const res = await window.kozo?.api?.games?.add({
        steam_app_id: selected?.steam_app_id ?? null,
        name: safeTrim(name),
        exe_name: safeTrim(exeName),
        install_path: safeTrim(installPath) || null,
        // Library cards are portrait (2:3) → store the portrait cover. games:add
        // downloads a hi-res local copy; `capsule_fallback` lets it grab the
        // hashed capsule for new titles that have no portrait yet.
        // A SteamGridDB pick shows its remote cover right away; the local copy
        // is downloaded in the background.
        banner_url: selected?.steam_app_id
          ? `https://cdn.akamai.steamstatic.com/steam/apps/${selected.steam_app_id}/library_600x900_2x.jpg`
          : (sgdbPick?.cover || null),
        capsule_fallback: selected?.capsule || null,
        sgdb_id: sgdbPick?.sgdb_id ?? null,
        sgdb_cover: sgdbPick?.cover ?? null,
        banner_local_path: safeTrim(bannerPath) || null,
        source: selected?.steam_app_id ? 'steam' : source,
        is_installed: 1,
        is_cracked: isCracked,
      })

      setSaving(false)
      if (res?.ok) {
        if (launchFile && res.data?.id) await window.kozo?.api?.games?.update?.(res.data.id, { launch_file: launchFile })
        onAdded?.(res.data)
        onClose()
      } else {
        setErrors({ save: res?.error || 'Failed to add game' })
      }
    } catch (e) {
      setSaving(false)
      setErrors({ save: e?.message || 'Something went wrong' })
    }
  }

  const showForm = selected || isManual
  // Mirrors handleSave: a Steam game launches via steam://, so its exe is optional.
  const canSave  = name.trim() && (exeName.trim() || selected?.steam_app_id)
  // Only show results list when there's a query and no selection yet
  const showResults = !showForm && query.length >= 2

  // One result row per source; rankResults decides the order.
  const steamRow = (game) => (
    <div
      key={game.steam_app_id}
      className={s.resultItem}
      onClick={() => pickGame(game)}
    >
      <div className={s.resultIcon} style={{ background: getBannerBg(game.steam_app_id) }}>
        {bestArt(game)
          ? <img src={bestArt(game)} alt="" onError={e => bannerError(e, game)} />
          : <IconDeviceGamepad2 size={18} stroke={1.3} style={{ color: 'rgba(255,255,255,0.15)' }} />
        }
      </div>
      <div className={s.resultInfo}>
        <div className={s.resultName}>{game.name}</div>
        <div className={s.resultMeta}>Steam · App {game.steam_app_id}</div>
      </div>
    </div>
  )
  const sgdbRow = (hit) => (
    <div key={`sgdb-${hit.sgdb_id}`} className={s.resultItem} onClick={() => pickSgdb(hit)}>
      <div className={`${s.resultIcon} ${s.resultIconPortrait}`} style={{ background: getBannerBg(hit.sgdb_id) }}>
        {hit.thumb
          ? <img src={hit.thumb} alt="" onError={e => { e.target.style.display = 'none' }} />
          : <IconDeviceGamepad2 size={18} stroke={1.3} style={{ color: 'rgba(255,255,255,0.15)' }} />}
      </div>
      <div className={s.resultInfo}>
        <div className={s.resultName}>{hit.name}</div>
        <div className={s.resultMeta}>{hit.year ? `${hit.year} · ` : ''}Not on Steam, cover from SteamGridDB</div>
      </div>
    </div>
  )

  return (
   <>
    <Modal
      title="Add Game to Library"
      icon={<IconDeviceGamepad2 size={17} stroke={1.6} />}
      onClose={onClose}
      width={540}
      footer={
        <>
          <button className={ms.btnCancel} onClick={onClose}>Cancel</button>
          <button
            className={ms.btnPrimary}
            onClick={handleSave}
            disabled={!showForm || !canSave || saving}
          >
            <IconPlus size={14} stroke={2} style={{ marginRight: 4 }} />
            {saving ? 'Adding…' : 'Add to Library'}
          </button>
        </>
      }
    >
      {/* Search / selected chip */}
      {!showForm ? (
        <div className={`${s.searchRow} hasRing`}>
          <IconSearch size={15} stroke={1.6} className={s.searchIcon} />
          <input
            className={s.searchInput}
            placeholder="Search Steam or type a game name…"
            value={query}
            onChange={e => handleQueryChange(e.target.value)}
            autoFocus
          />
        </div>
      ) : (
        <div className={s.selectedChip}>
          {sgdbPick?.thumb && (
            <div className={s.selectedThumb}><img src={sgdbPick.thumb} alt="" /></div>
          )}
          {selected && (
            <div className={s.selectedThumb} style={{ background: getBannerBg(selected.steam_app_id) }}>
              {bestArt(selected)
                ? <img src={bestArt(selected)} alt="" onError={e => bannerError(e, selected)} />
                : <IconDeviceGamepad2 size={14} stroke={1.4} style={{ color: 'rgba(255,255,255,0.3)' }} />
              }
            </div>
          )}
          <span className={s.selectedChipName}>{name || query}</span>
          {selected && <span className={s.selectedChipMeta}>Steam · {selected.steam_app_id}</span>}
          {isManual && <span className={s.selectedChipMeta}>{sgdbPick ? 'Not on Steam' : 'Manual'}</span>}
          <button className={s.selectedChipClear} onClick={clearSelection} title="Search again">
            <IconX size={13} stroke={2} />
          </button>
        </div>
      )}

      {/* Results */}
      {searching && <div className={s.searching}>Searching…</div>}

      {showResults && !searching && (
        <div className={s.resultsList}>
          {rankResults(query, results, sgdbResults).map(r => (r.kind === 'steam' ? steamRow(r.game) : sgdbRow(r.hit)))}

          {results.length === 0 && sgdbResults.length === 0 && (
            <div className={s.searchHint}>No Steam results found. Add manually below.</div>
          )}
          {!hasSgdbKey && (
            <div className={s.searchHint}>
              Not on Steam? Add a free SteamGridDB key in Settings, Connections, Advanced, to find covers for any game.
            </div>
          )}

          <div className={s.manualOption} onClick={pickManual}>
            <IconPlus size={14} stroke={2} />
            Add "{query}" manually (not on Steam)
          </div>
        </div>
      )}

      {!showForm && !searching && query.length < 2 && (
        <div className={s.searchHint}>
          Type at least 2 characters to search Steam, or type a game name to add it manually.
        </div>
      )}

      {/* Form */}
      {showForm && (
        <>
          <hr className={s.divider} />

          {same && (
            <div className={s.warning} data-add-same={same.by}>
              <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span style={{ flex: 1 }}>
                {same.by === 'folder' ? <>This folder is already in your Library as <b>{same.game.name}</b>.</>
                  : <><b>{same.game.name}</b> is already in your Library.</>}
                {selected?.steam_app_id && !same.game.steam_app_id
                  ? ' Make it the Steam game instead of adding it twice? Its hours, sessions and achievements stay.'
                  : ' Add it again only if it really is another game.'}
              </span>
              {selected?.steam_app_id && !same.game.steam_app_id && (
                <button type="button" className={s.dupBtn} onClick={() => useSteamFor(same.game)} disabled={saving} data-add-link-steam="">Use the Steam game</button>
              )}
              <button type="button" className={s.dupBtn} onClick={() => { setAddAnyway(true); setSame(null); handleSave({ force: true }) }} disabled={saving}>Add it anyway</button>
            </div>
          )}
          {dupWarn && !dupWarn.is_archived && (
            <div className={s.warning}>
              <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              This game is already in your library.
            </div>
          )}
          {dupWarn && dupWarn.is_archived ? (
            <div className={s.warning} data-add-removed>
              <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span style={{ flex: 1 }}>
                You removed this game earlier. Its hours, sessions and achievements are kept.
                {' '}Bring it back{installPath ? ' with the folder and file above' : ''}?
              </span>
              <button type="button" className={s.dupBtn} onClick={() => bringBack(dupWarn)} disabled={saving}>Bring it back</button>
            </div>
          ) : null}

          <div className={s.field}>
            <label className={`${s.label} ${s.labelRequired}`}>Game name</label>
            <input
              className={`${s.input} ${errors.name ? s.inputError : ''}`}
              value={name}
              onChange={e => { setName(e.target.value); setErrors(p => ({ ...p, name: '' })) }}
              placeholder="e.g. Resident Evil 4"
            />
            {errors.name && <div className={s.errorText}>{errors.name}</div>}
          </div>

          <div className={s.field}>
            <label className={`${s.label} ${s.labelRequired}`}>Executable name</label>
            <div className={s.exeRow}>
              <input
                className={`${s.input} ${errors.exeName ? s.inputError : ''}`}
                value={exeName}
                onChange={e => { onExeChange(e.target.value); setErrors(p => ({ ...p, exeName: '' })) }}
                placeholder="e.g. re4.exe"
              />
              <button
                type="button"
                className={s.pickBtn}
                onClick={async () => {
                  const res = await window.kozo?.api?.dialog?.pickExe(installPath || undefined)
                  if (res?.ok && res.data) {
                    setExeName(res.data.exe_name || '')
                    setInstallPath(res.data.install_path)
                    setLaunchFile(res.data.launch_file || '')
                    setCandidates(res.data.candidates || [])
                    setExeWarn(KNOWN_SYSTEM_EXES.has((res.data.exe_name || '').toLowerCase()))
                    setErrors(p => ({ ...p, exeName: '' }))
                    // Auto-detect official vs cracked + the launcher from the path
                    const detected = detectOfficialFromPath(res.data.install_path)
                    if (detected === 'official') setIsCracked(0)
                    if (detected === 'cracked')  setIsCracked(1)
                    setSource(detectLauncherFromPath(res.data.install_path) || 'manual')
                  }
                }}
              >
                <IconFolderOpen size={14} stroke={1.7} />
                Browse
              </button>
              <button type="button" className={s.pickBtn} onClick={() => setShowPicker(v => !v)}>
                <IconCrosshair size={14} stroke={1.7} />
                Pick running
              </button>
            </div>

            <LauncherNote launchFile={launchFile} candidates={candidates} exeName={exeName}
              onPickExe={(c) => { setExeName(c.exe_name); setInstallPath(c.install_path) }}
              onClear={() => { setLaunchFile(''); setCandidates([]) }} />

            {showPicker && (
              <div className={s.pickerWrap}>
                <RunningProcessPicker
                  onClose={() => setShowPicker(false)}
                  onPick={(proc) => {
                    setExeName(proc.exe_name)
                    if (proc.install_path) {
                      setInstallPath(proc.install_path)
                      const lnch = detectLauncherFromPath(proc.install_path)
                      if (lnch) setSource(lnch)
                    }
                    setExeWarn(KNOWN_SYSTEM_EXES.has(proc.exe_name.toLowerCase()))
                    setErrors(p => ({ ...p, exeName: '' }))
                    setShowPicker(false)
                  }}
                />
              </div>
            )}

            {errors.exeName
              ? <div className={s.errorText}>{errors.exeName}</div>
              : <div className={s.inputHint}>
                  {!exeName.trim() && selected?.steam_app_id
                    ? 'Optional for Steam games. Play works without it, but KoZo can only track playtime once it knows the executable.'
                    : 'Click "Browse" to find the .exe (or the .bat or shortcut it starts from), or "Pick running" if the game is already open.'}
                </div>
            }
            {exeWarn && (
              <div className={s.warning}>
                <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                This looks like a Windows system process. Are you sure?
              </div>
            )}
            {!exeWarn && mismatch === 'helper' && (
              <div className={s.warning}>
                <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                "{exeName.trim()}" looks like a crash handler or helper process, not the
                game itself. Games often start these in the background, so KoZo would log
                sessions you never played.
              </div>
            )}
            {!exeWarn && mismatch === 'unrelated' && (
              <div className={s.warning}>
                <IconAlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                "{exeName.trim()}" doesn't look like it belongs to "{name.trim()}". Every
                minute that executable runs will be credited to this game, so double-check
                it's the right one.
              </div>
            )}
          </div>

          <div className={s.field}>
            <label className={s.label}>Install path <span style={{ color: 'var(--text-secondary)', fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>(optional)</span></label>
            <input
              className={s.input}
              value={installPath}
              onChange={e => setInstallPath(e.target.value)}
              placeholder="e.g. C:\Games\RE4"
            />
          </div>

          {/* Banner — manual games only */}
          {isManual && (
            <div className={s.field}>
              <label className={s.label}>Banner image <span style={{ color: 'var(--text-secondary)', fontWeight: 400, textTransform: 'none', letterSpacing: 0 }}>(optional)</span></label>
              <div className={s.fileRow}>
                <button
                  type="button"
                  className={s.fileBtn}
                  onClick={async () => {
                    const res = await window.kozo?.api?.dialog?.pickImageData?.()
                    if (res?.ok && res.data?.dataUrl) setCropSrc(res.data.dataUrl)
                  }}
                >
                  Choose image
                </button>
                {bannerPath
                  ? <span className={s.fileName}>{bannerPath.split(/[\\/]/).pop()}</span>
                  : <span className={s.fileHint}>No file chosen</span>
                }
              </div>
            </div>
          )}

          {/* Copy type — always shown. Steam games default to Official but can be overridden
              if the user has a cracked copy and only linked Steam for cover art / schema. */}
          <div className={s.field}>
            <label className={s.label}>Copy type</label>
            <div className={s.pills}>
              <button type="button" className={`${s.pill} ${!isCracked ? s.pillActive : ''}`} onClick={() => setIsCracked(0)}>Official</button>
              <button type="button" className={`${s.pill} ${isCracked ? s.pillActive : ''}`} onClick={() => setIsCracked(1)}>No launcher</button>
            </div>
            <div className={s.inputHint}>
              {isCracked
                ? 'Launches the local .exe directly (never Steam). Reads achievements from emulator files (Goldberg, CODEX and others).'
                : selected
                  ? 'Syncs achievements via Steam API after each session.'
                  : 'Choose No launcher if the game doesn\'t start from Steam, GOG, Epic or another launcher.'
              }
            </div>
          </div>

          {/* Launcher — manual games only (Steam picks are obviously Steam). Auto-set
              from the chosen install path; overridable so the badge is correct. */}
          {isManual && !isCracked && (
            <div className={s.field}>
              <label className={s.label}>Launcher</label>
              <div className={s.pills} style={{ flexWrap: 'wrap' }}>
                {[
                  ['steam', 'Steam'], ['epic', 'Epic'], ['gog', 'GOG'],
                  ['xbox', 'Xbox'], ['ea', 'EA'], ['ubisoft', 'Ubisoft'], ['manual', 'Other'],
                ].map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={`${s.pill} ${source === val ? s.pillActive : ''}`}
                    onClick={() => setSource(val)}
                  >
                    {lbl}
                  </button>
                ))}
              </div>
              <div className={s.inputHint}>
                Shown as a badge on the cover. KoZo syncs achievements for Steam games and games
                with no launcher. Other launchers track playtime and sessions only.
              </div>
            </div>
          )}

          {errors.save && <div className={s.errorText} style={{ marginTop: 6 }}>{errors.save}</div>}
        </>
      )}
    </Modal>

    {cropSrc && (
      <ImageCropModal
        src={cropSrc}
        kind="cover"
        title="Adjust cover"
        onCancel={() => setCropSrc(null)}
        onDone={(path) => { setBannerPath(path); setCropSrc(null) }}
      />
    )}
   </>
  )
}
