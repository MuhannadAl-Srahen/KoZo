import { useLayoutEffect, useState } from 'react'

// electron/services/cardCovers.js CARD_W: how wide the card-size cover copies are.
const CARD_COVER_W = 360

// True while the cards (`selector`, inside `ref`) are drawn no wider than the card-size cover
// copy, in device pixels (Windows scaling and KoZo's zoom included), so a page can ask for the
// small copy (`fileUrl(path, rev, { card })`) and a bigger card keeps the full cover. The
// graphics process holds every cover a page draws at the size it was given, and with graphics
// built into the processor that is plain RAM: 20 Game List cards took 160 MB.
export default function useCardCover(ref, selector, deps = []) {
  const [small, setSmall] = useState(true)
  useLayoutEffect(() => {
    const box = ref.current
    if (!box) return
    const measure = () => {
      const w = box.querySelector(selector)?.offsetWidth
      if (w) setSmall(w * (window.devicePixelRatio || 1) <= CARD_COVER_W)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, deps)   // eslint-disable-line react-hooks/exhaustive-deps
  return small
}
