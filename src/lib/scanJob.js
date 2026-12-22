import { useEffect, useState } from 'react'

// Scan PC as one job for the whole window, not for the page that started it. It lived in the
// Library's state: leaving the page and coming back showed the button as if nothing ran, the
// answer landed on a page that was gone, and a second press started a second scan (the
// maker: "if I click scan and go to another page then return, it's back to before"). The
// main process joins a press while a scan runs (ipc.js scanner:scan), so both get one answer.
//
// { running, progress: { stage, done, total }, startedAt, results: [] | null, error, paths }.
// `results` waits here until a page takes it (takeScanResults), so a scan that ends while
// you're on another page opens its window when you come back to the Library.

let state = { running: false, progress: null, startedAt: 0, results: null, error: null, paths: [] }
const subs = new Set()
function set(patch) {
  state = { ...state, ...patch }
  for (const fn of subs) fn(state)
}

export function scanState() { return state }

export function useScanJob() {
  const [s, setS] = useState(state)
  useEffect(() => {
    subs.add(setS)
    setS(state)
    return () => { subs.delete(setS) }
  }, [])
  return s
}

async function scanPaths() {
  let paths = []
  const saved = await window.kozo.api.settings.get('scan_paths')
  if (saved?.ok && saved.data) {
    try { const arr = JSON.parse(saved.data); if (Array.isArray(arr)) paths = arr } catch {}
  }
  if (paths.length === 0) {
    const def = await window.kozo.api.scanner?.getDefaultPaths?.()
    if (def?.ok) paths = def.data || []
  }
  return paths
}

// `paths` left out: the folders in Settings > Tracking, or the usual game folders.
export async function startScan(paths = null) {
  if (!window.kozo?.api || state.running) return
  set({ running: true, progress: null, startedAt: Date.now(), results: null, error: null })
  const off = window.kozo.events?.onScanProgress?.((p) => set({ progress: p }))
  try {
    const list = paths || await scanPaths()
    set({ paths: list })
    const res = await window.kozo.api.scanner?.scan?.(list)
    if (res?.ok) set({ results: res.data || [] })
    else set({ error: res?.error || 'The scan stopped.' })
  } catch (e) {
    set({ error: e?.message || 'The scan stopped.' })
  } finally {
    off?.()
    set({ running: false })
  }
}

// The answer, once: the page that shows it takes it.
export function takeScanResults() {
  const r = { results: state.results, error: state.error, paths: state.paths }
  set({ results: null, error: null })
  return r
}

// What the Scan PC button says while it works.
export function scanLabel(p) {
  if (!p) return 'Scanning…'
  if (p.stage === 'matching') return `Matching ${p.done}/${p.total}`
  if (p.stage === 'folders' && p.total > 1) return `Scanning ${p.done}/${p.total}`
  return 'Scanning…'
}
