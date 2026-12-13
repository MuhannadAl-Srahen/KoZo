import { useEffect, useState } from 'react'

// Steam's tags ([{ id, name }]), asked for once per run and only when something needs them
// (`on`): the search boxes of Discounts, Games like and Upcoming turn a typed genre into one.
let cache = null
let asking = null
function load() {
  if (!asking) {
    asking = Promise.resolve(window.kozo?.api?.steam?.tags?.())
      .then(r => { if (r?.ok && r.data?.length) cache = r.data; return cache })
      .finally(() => { asking = null })
  }
  return asking
}
const NONE = []
export default function useSteamTags(on = true) {
  const [tags, setTags] = useState(cache)
  useEffect(() => {
    if (!on || cache) { if (cache) setTags(cache); return }
    let alive = true
    load().then(t => { if (alive && t) setTags(t) })
    return () => { alive = false }
  }, [on])
  return tags || NONE
}
