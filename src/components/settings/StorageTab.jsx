import React, { useEffect, useState } from 'react'
import { IconFolder, IconLoader2, IconRefresh, IconDeviceDesktop, IconDeviceFloppy } from '@tabler/icons-react'
import { Skeleton, widthAt } from '../ui/Skeleton'
import s from './StorageTab.module.css'
import st from '../../pages/Settings.module.css'

// Settings > Data > Storage: each disk (used and free), and the games on it by size
// (services/gameSizes.js). Sizes are counted in the background, never during a game,
// and kept, so this opens at once; anything a week old is counted again on a visit.

export function bytesText(b) {
  if (b == null) return ''
  if (b >= 1e12) return `${(b / 1e12).toFixed(1)} TB`
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`
  return b > 0 ? 'Under 1 MB' : '0 MB'
}

let cache = null

export default function StorageTab() {
  const [data, setData] = useState(cache)
  const [progress, setProgress] = useState(null)   // { done, total } while counting
  const load = () => window.kozo?.api?.storage?.overview?.().then(r => { if (r?.ok) { cache = r.data; setData(r.data) } })
  useEffect(() => {
    load()
    window.kozo?.api?.storage?.measure?.()
    // At most one reload a second while counting: reloading after every game redrew the
    // whole list 500 times for 500 games (scripts/perf-check.js). The end always reloads.
    let timer = null
    const soon = () => { if (!timer) timer = setTimeout(() => { timer = null; load() }, 1000) }
    const off = window.kozo?.events?.onStorageProgress?.((p) => {
      if (p?.finished) { clearTimeout(timer); timer = null; setProgress(null); load() }
      else { setProgress(p); if (p?.gameId) soon() }
    })
    return () => { off?.(); clearTimeout(timer) }
  }, [])

  const drives = data?.drives || []
  return (
    <div className={s.wrap} data-storage>
      {/* A section like every other Settings tab: a title, what it shows, then its button. */}
      <section className={st.section}>
        <div className={st.sectionHeader}><IconDeviceFloppy size={15} stroke={1.6} /><span>Disks</span></div>
        <p className={st.sectionDesc}>
          Each disk's free space, and which games take the most. Sizes are counted while no game runs, and again each week.
        </p>
        <div className={st.keyRow}>
          {progress ? (
            <span className={st.sectionDescQuiet}><IconLoader2 size={14} className="spin" /> Counting sizes, {progress.done} of {progress.total}</span>
          ) : (
            <button type="button" className={st.testBtn} onClick={() => window.kozo?.api?.storage?.measure?.(true)}>
              <IconRefresh size={14} /> Count again
            </button>
          )}
        </div>
      </section>
      {/* Loading: disks with their bar and games, shimmering (it said "Loading…"). */}
      {!data && [4, 2].map((count, di) => (
        <section key={di} className={s.drive} aria-busy="true" aria-label="Loading">
          <div className={s.driveHead}>
            <IconDeviceDesktop size={16} stroke={1.6} />
            <Skeleton w={26} h={14} />
            <Skeleton w={150} h={11} style={{ marginLeft: 'auto' }} />
          </div>
          <Skeleton w="100%" h={10} r={999} />
          <div className={s.legend}><Skeleton w={90} h={10} /><Skeleton w={110} h={10} /><Skeleton w={80} h={10} /></div>
          <ul className={s.list}>
            {Array.from({ length: count }, (_, i) => (
              <li key={i} className={s.row}>
                <Skeleton w={widthAt(['48%', '36%', '56%', '30%'], i)} h={12} />
                <Skeleton w={widthAt(['90%', '60%', '40%', '25%'], i)} h={6} r={999} />
                <Skeleton w={56} h={12} style={{ justifySelf: 'end' }} />
                <Skeleton w={96} h={26} r={13} />
              </li>
            ))}
          </ul>
        </section>
      ))}
      {data && !drives.length && <div className={s.muted}>No games with a folder on this PC yet.</div>}
      {drives.map(d => {
        const used = Math.max(0, d.size - d.free)
        const games = Math.min(d.gamesBytes, used)
        const pct = (n) => (d.size > 0 ? `${Math.max(0, Math.min(100, (n / d.size) * 100))}%` : '0%')
        return (
          <section key={d.drive} className={s.drive} data-drive={d.drive}>
            <div className={s.driveHead}>
              <IconDeviceDesktop size={16} stroke={1.6} />
              <strong>{d.drive}</strong>
              {d.size > 0 && <span className={s.driveFree}>{bytesText(d.free)} free of {bytesText(d.size)}</span>}
            </div>
            {d.size > 0 && (
              <>
                <div className={s.bar} role="img" aria-label={`Games ${bytesText(games)}, other files ${bytesText(used - games)}, free ${bytesText(d.free)}`}>
                  <span className={s.barGames} style={{ width: pct(games) }} />
                  <span className={s.barOther} style={{ width: pct(used - games) }} />
                </div>
                <div className={s.legend}>
                  <span><i className={s.dotGames} /> Games {bytesText(games)}</span>
                  <span><i className={s.dotOther} /> Other files {bytesText(used - games)}</span>
                  <span><i className={s.dotFree} /> Free {bytesText(d.free)}</span>
                </div>
              </>
            )}
            {d.games.length > 0 && (
              <ul className={s.list}>
                {d.games.map(g => (
                  <li key={g.id} className={s.row}>
                    <span className={s.name} title={g.root || g.install_path}>{g.name}</span>
                    {g.inside ? (
                      <span className={s.size} data-storage-inside>In {g.inside}'s folder</span>
                    ) : <>
                    {g.size != null && d.gamesBytes > 0 && (
                      <span className={s.share}><span style={{ width: `${Math.max(2, (g.size / Math.max(...d.games.filter(x => !x.inside).map(x => x.size || 0), 1)) * 100)}%` }} /></span>
                    )}
                    <span className={s.size}>{g.size != null ? bytesText(g.size) : 'Counting…'}</span>
                    </>}
                    <button type="button" className={s.open} onClick={() => window.kozo?.api?.shell?.openPath?.(g.root || g.install_path)} title="Open the game's folder">
                      <IconFolder size={14} /> Open folder
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}
