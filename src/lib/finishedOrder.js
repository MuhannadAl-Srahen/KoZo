// The Finished page's "My order" (drag and drop, like the Game List). Pure
// (scripts/test-parsers.js). A game's place is `finished_order` from games:finished; a game
// finished since the last drag has none and goes first, the newest of them on top.
const time = (g) => (g.finished_at ? new Date(g.finished_at).getTime() || 0 : 0)
export const finishedKey = (g) => (g.game_id ? `g${g.game_id}` : `l${g.list_id}`)

export function inMyOrder(games) {
  return [...games].sort((a, b) => {
    const x = a.finished_order ?? -1, y = b.finished_order ?? -1
    return x - y || time(b) - time(a) || String(a.name).localeCompare(String(b.name))
  })
}
export const hasMyOrder = (games) => (games || []).some(g => g.finished_order != null)
