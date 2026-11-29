// The sidebar's groups (the titles over the tabs: PLAY, DISCOVER and any the user adds).
// Pure, so scripts/test-parsers.js checks them. The maker: "could I add more category and
// also have the ability to change these".
//
// prefs.navGroups = [{ id, name }] in order; prefs.nav = [{ path, hidden, group: <id> }].
// The first two groups keep the ids 'Play' and 'Discover', which is what a tab's `group`
// held before groups could be renamed, so every saved order still reads the same.

export const DEFAULT_NAV_GROUPS = [{ id: 'Play', name: 'Play' }, { id: 'Discover', name: 'Discover' }]
// Where each tab starts.
export const NAV_GROUPS = {
  '/': 'Play', '/game-list': 'Play', '/plan': 'Play', '/finished': 'Play',
  '/upcoming': 'Discover', '/like': 'Discover', '/deals': 'Discover', '/activity': 'Discover',
}
export const GROUP_NAME_MAX = 24
export const MAX_GROUPS = 8

const cleanName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, GROUP_NAME_MAX)

// Saved groups, made safe: names trimmed, ids unique, at least one group.
export function cleanGroups(saved) {
  const out = []
  for (const g of Array.isArray(saved) ? saved : []) {
    const id = typeof g?.id === 'string' && g.id ? g.id : null
    const name = cleanName(g?.name)
    if (!id || !name || out.some(x => x.id === id)) continue
    out.push({ id, name })
    if (out.length >= MAX_GROUPS) break
  }
  return out.length ? out : DEFAULT_NAV_GROUPS.map(g => ({ ...g }))
}

const ids = (groups) => groups.map(g => g.id)

// A tab's group: its own if that group exists, else where it starts, else the first group.
export function navGroupOf(n, groups = DEFAULT_NAV_GROUPS) {
  const have = ids(groups)
  if (have.includes(n?.group)) return n.group
  const home = NAV_GROUPS[n?.path]
  return have.includes(home) ? home : have[0]
}

// Every tab with its group, the groups in their order, each keeping its tabs' saved order.
export function groupNav(nav, groups = DEFAULT_NAV_GROUPS) {
  const order = ids(groups)
  return (nav || []).map(n => ({ ...n, group: navGroupOf(n, groups) }))
    .map((n, i) => ({ n, i }))
    .sort((a, b) => (order.indexOf(a.n.group) - order.indexOf(b.n.group)) || (a.i - b.i))
    .map(x => x.n)
}

// Up or down within its group; past the group's edge it joins the next group (the first tab
// of a group going up becomes the last of the group above).
export function moveTab(nav, groups, path, d) {
  const list = groupNav(nav, groups)
  const i = list.findIndex(n => n.path === path)
  if (i < 0) return list
  const order = ids(groups)
  const same = list.filter(n => n.group === list[i].group)
  const k = same.findIndex(n => n.path === path)
  const edge = d < 0 ? k === 0 : k === same.length - 1
  if (!edge) {
    const j = list.findIndex(n => n.path === same[k + d].path)
    ;[list[i], list[j]] = [list[j], list[i]]
    return list
  }
  const to = order[order.indexOf(list[i].group) + d]
  if (!to) return list
  const [it] = list.splice(i, 1)
  const moved = { ...it, group: to }
  // Only the order inside a group matters: groupNav sorts the groups back into place.
  if (d < 0) list.splice(list.map(n => n.group).lastIndexOf(to) + 1, 0, moved)
  else { const first = list.findIndex(n => n.group === to); list.splice(first < 0 ? list.length : first, 0, moved) }
  return groupNav(list, groups)
}

// Drag and drop: the tab goes into `groupId` at place `index` among that group's tabs.
export function moveTabTo(nav, groups, path, groupId, index) {
  if (!ids(groups).includes(groupId)) return groupNav(nav, groups)
  const list = groupNav(nav, groups)
  const i = list.findIndex(n => n.path === path)
  if (i < 0) return list
  const [it] = list.splice(i, 1)
  const inGroup = list.filter(n => n.group === groupId)
  const k = Math.max(0, Math.min(index, inGroup.length))
  const before = inGroup[k]
  let at
  if (before) at = list.indexOf(before)
  else if (inGroup.length) at = list.indexOf(inGroup[inGroup.length - 1]) + 1
  else at = list.length
  list.splice(at, 0, { ...it, group: groupId })
  return groupNav(list, groups)
}

let seq = 0
export function newGroupId(now = Date.now()) { return `g${now.toString(36)}${(seq++).toString(36)}` }

// A new group at the end, named "New group" (or "New group 2", ...) unless a name is given.
export function addGroup(groups, name, id = newGroupId()) {
  if (groups.length >= MAX_GROUPS) return { groups, id: null }
  let n = cleanName(name)
  if (!n) {
    n = 'New group'
    for (let k = 2; groups.some(g => g.name.toLowerCase() === n.toLowerCase()); k++) n = `New group ${k}`
  }
  return { groups: [...groups, { id, name: n }], id }
}

// An empty name keeps the old one.
export function renameGroup(groups, id, name) {
  const n = cleanName(name)
  if (!n) return groups
  return groups.map(g => (g.id === id ? { ...g, name: n } : g))
}

export function moveGroup(groups, id, d) {
  const i = groups.findIndex(g => g.id === id)
  const j = i + d
  if (i < 0 || j < 0 || j >= groups.length) return groups
  const out = [...groups]
  ;[out[i], out[j]] = [out[j], out[i]]
  return out
}

// Removing a group never removes its tabs: they join the group above (or below, for the
// first), after its own tabs. The last group can't go.
export function removeGroup(nav, groups, id) {
  const i = groups.findIndex(g => g.id === id)
  if (i < 0 || groups.length < 2) return { nav: groupNav(nav, groups), groups }
  const to = (groups[i - 1] || groups[i + 1]).id
  const rest = groups.filter(g => g.id !== id)
  const list = groupNav(nav, groups)
  const moving = list.filter(n => n.group === id).map(n => ({ ...n, group: to }))
  const kept = list.filter(n => n.group !== id)
  const last = kept.map(n => n.group).lastIndexOf(to)
  kept.splice(last + 1, 0, ...moving)
  return { nav: groupNav(kept, rest), groups: rest }
}

// What the sidebar draws: the shown tabs, a title over the first tab of each group. A group
// whose tabs are all hidden (or that has none) gets no title.
export function sidebarRows(nav, groups, items) {
  const names = new Map(groups.map(g => [g.id, g.name]))
  const shown = groupNav(nav, groups)
    .filter(n => !n.hidden)
    .map(n => { const it = items.find(x => x.path === n.path); return it && { ...it, group: n.group } })
    .filter(Boolean)
  return shown.map((it, i) => ({ ...it, head: i === 0 || shown[i - 1].group !== it.group ? (names.get(it.group) || '') : null }))
}
