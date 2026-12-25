import React, { useEffect, useState } from 'react'
import { IconDeviceGamepad2, IconPlus } from '@tabler/icons-react'
import { deriveGameNameFromPath, formatPlaytime } from '../../lib/utils'
import s from './SuggestionCard.module.css'

// A game was played that isn't in KoZo (services/unknownGames.js). The overlay message says so
// for 12 seconds; this card in the corner stays until it's answered, and the hours played
// before the game was added come in with it.
export default function UnknownGameCard() {
  const [list, setList] = useState([])
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    const load = () => window.kozo?.api?.games?.unknown?.().then(r => { if (alive && r?.ok) setList(r.data || []) })
    load()
    const off = window.kozo?.events?.onUnknownGamesChanged?.(load)
    return () => { alive = false; off?.() }
  }, [])

  const game = list[0]
  if (!game) return null
  const name = deriveGameNameFromPath(game.install_path) || game.exe_name.replace(/\.exe$/i, '')

  // UnknownGamePrompt opens Add Game with the file filled in, the same way the overlay's button does.
  function add() {
    window.kozo?.api?.overlay?.addUnknownGame?.({ exe_name: game.exe_name, install_path: game.install_path })
  }
  async function answer(what) {
    setBusy(true)
    const r = await window.kozo?.api?.games?.unknownAnswer?.(game.key, what)
    setBusy(false)
    if (r?.ok) setList(l => l.filter(g => g.key !== game.key))
  }

  return (
    <div className={s.card} role="status" data-unknown-game={game.exe_name}>
      <div className={s.headText}>
        <div className={s.kind}><IconDeviceGamepad2 size={14} stroke={1.8} /> Not in KoZo yet</div>
        <div className={s.title}>{name}</div>
        {list.length > 1 && <div className={s.count}>1 of {list.length}</div>}
      </div>
      <p className={s.text} title={game.path}>
        You played it for {formatPlaytime(game.seconds)}{game.plays > 1 ? ` in ${game.plays} sessions` : ''}. Add it and that time comes with it.
      </p>
      <div className={s.row}>
        <button type="button" className={`${s.btn} ${s.primary}`} data-gpnav data-unknown-add onClick={add} disabled={busy}><IconPlus size={13} stroke={2.2} /> Add to Library</button>
        <button type="button" className={s.btn} data-gpnav data-unknown-later onClick={() => answer('later')} disabled={busy} title="Asks again when you play it again">Not now</button>
        <button type="button" className={s.btn} data-gpnav data-unknown-never onClick={() => answer('never')} disabled={busy}>Not a game</button>
      </div>
    </div>
  )
}
