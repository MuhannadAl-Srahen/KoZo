import { createContext, useContext } from 'react'
import { createPortal } from 'react-dom'

// An Activity page's own controls (period, filters, Share), drawn in the bar beside the tabs.
// Each page had a second bar under the tabs, often for one button. `ActivityBar` holds the place
// in that bar; where the window is too narrow for both, the controls wrap under the tabs.
export const ActivityBar = createContext(null)

export default function ActivityTools({ children }) {
  const bar = useContext(ActivityBar)
  return bar ? createPortal(children, bar) : null
}
