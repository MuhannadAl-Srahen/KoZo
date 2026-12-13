// What Your year and its picture say, with nothing that needs a window (checked in test-parsers).

export function statsOf(d) {
  return [
    d.games > 0 && { key: 'games', label: d.games === 1 ? 'game' : 'games', value: d.games },
    d.sessions > 0 && { key: 'sessions', label: d.sessions === 1 ? 'session' : 'sessions', value: d.sessions },
    d.days > 0 && { key: 'days', label: d.days === 1 ? 'day played' : 'days played', value: d.days },
    d.streak > 1 && { key: 'streak', label: 'days in a row', value: d.streak },
    d.achievements > 0 && { key: 'achievements', label: d.achievements === 1 ? 'achievement' : 'achievements', value: d.achievements },
    d.finished.length > 0 && { key: 'finished', label: d.finished.length === 1 ? 'game finished' : 'games finished', value: d.finished.length },
  ].filter(Boolean)
}

// Every game of the year KoZo has at hand, each once: most played, then finished, then each month's.
export function wallGames(d) {
  const seen = new Set(), out = []
  for (const g of [...d.topGames, ...d.finished, ...(d.monthGames || []).flat()]) {
    const key = g.id ? `g${g.id}` : `l${g.list_id}`
    if (!seen.has(key)) { seen.add(key); out.push(g) }
  }
  return out
}

// The wall's rows, always full: how many posters, and how many side by side.
export function wallPlan(n) {
  if (n >= 14) return { cols: 7, count: 14 }
  if (n >= 12) return { cols: 6, count: 12 }
  if (n >= 10) return { cols: 5, count: 10 }
  const count = Math.min(n, 6)
  return { cols: Math.max(count, 4), count }
}
