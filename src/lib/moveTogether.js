// Drag several Game List games at once (the maker: "what if I want to move like 6 games
// together"). Pure: `order` is the ids as shown, `moving` the ids carried (any order), `target`
// the id dropped on. The carried games keep their order among themselves and land together:
// before the target when dragged up, after it when dragged down, like a single card did.
// `grabbed` is the card the pointer held, which decides up or down. Returns a new array, or
// null when nothing would change.
export function moveTogether(order, moving, target, grabbed = null) {
  const set = new Set(moving)
  if (!set.size || set.has(target) || !order.includes(target)) return null
  const group = order.filter(id => set.has(id))
  if (!group.length) return null
  const from = order.indexOf(grabbed != null && set.has(grabbed) ? grabbed : group[0])
  const down = order.indexOf(target) > from
  const rest = order.filter(id => !set.has(id))
  const at = rest.indexOf(target) + (down ? 1 : 0)
  const next = [...rest.slice(0, at), ...group, ...rest.slice(at)]
  return next.every((id, i) => id === order[i]) ? null : next
}
