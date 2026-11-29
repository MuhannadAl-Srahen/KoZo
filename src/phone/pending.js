// KoZo on your phone: the changes made here show at once, on top of what the PC last sent,
// marked "waiting for your PC" until the PC has applied them (services/cloudSync.js).
// Pure; checked by scripts/test-parsers.js.

const APPLY_GRACE_MS = 5 * 60 * 1000

// A row id for a game added on the phone, before the PC has given it a real one.
export const tempId = (opId) => `op:${opId}`

// The Game List rows as the phone should show them: the PC's rows plus every change
// still waiting. `ops`: [{ id, type, payload, applied_at? }].
export function pendingRows(rows, ops) {
  let out = (rows || []).map(r => ({ ...r }))
  const byId = (id) => out.find(r => String(r.id) === String(id))
  for (const op of ops || []) {
    if (op.done) continue
    const p = op.payload || {}
    if (op.type === 'list.add') {
      if (p.steam_app_id && out.some(r => r.steam_app_id === p.steam_app_id)) continue
      out.unshift({
        id: tempId(op.id), name: p.name, steam_app_id: p.steam_app_id || null, status: p.status || 'want_to_play',
        planned_month: p.planned_month || null, rating: null, release_date: p.release_date || null,
        track: p.status === 'upcoming', art: p.banner_url || null, genres: p.genres || [], alert: null, waiting: true,
      })
      continue
    }
    const row = p.id != null ? byId(p.id) : (p.appid ? out.find(r => r.steam_app_id === p.appid) : null)
    if (op.type === 'list.update' && row) {
      const f = p.fields || {}
      if (f.status !== undefined) row.status = f.status
      if (f.rating !== undefined) row.rating = f.rating
      if (f.track !== undefined) row.track = !!f.track
      if (f.fav !== undefined) row.fav = !!f.fav
      row.waiting = true
    } else if (op.type === 'list.plan' && row) {
      row.planned_month = p.month || null
      row.waiting = true
    } else if (op.type === 'list.untrack' && row) {
      if (row.status === 'upcoming') out = out.filter(r => r !== row)
      else { row.track = false; row.waiting = true }
    } else if (op.type === 'list.remove' && row) {
      out = out.filter(r => r !== row)
    } else if (op.type === 'alert.set') {
      if (row) { row.alert = { cents: p.cents, cc: p.cc || null, hit: false }; row.waiting = true }
      else out.unshift({ id: tempId(op.id), name: p.name, steam_app_id: p.appid, status: 'want_to_play', art: p.banner_url || null, genres: [], alert: { cents: p.cents, cc: p.cc || null, hit: false }, waiting: true })
    } else if (op.type === 'alert.remove' && row) {
      row.alert = null
      row.waiting = true
    }
  }
  return out
}

// Which changes are finished with: the PC applied them and has since sent a newer Game
// List (or a few minutes passed, for a change that changed nothing). `listUpdatedAt`: ms.
export function settleOps(ops, listUpdatedAt, now = Date.now()) {
  return (ops || []).map(op => {
    if (op.done || !op.applied_at) return op
    const seen = listUpdatedAt && listUpdatedAt >= op.applied_at
    const quiet = ['gone', 'invalid', 'exists', 'failed'].includes(op.result?.status)
    if (seen || quiet || now - op.applied_at > APPLY_GRACE_MS) return { ...op, done: true }
    return op
  }).filter(op => !(op.done && now - (op.applied_at || 0) > 24 * 3600e3))
}

// A short note for a change the PC could not make.
export function failedNote(op) {
  const s = op?.result?.status
  if (s === 'gone') return 'That game was removed on your PC, so the change was skipped.'
  if (s === 'failed') return 'Your PC could not make that change.'
  if (s === 'invalid') return 'That change could not be made.'
  return null
}
