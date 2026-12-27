import { IconCalendarEvent } from '@tabler/icons-react'
import { formatMonthKey } from '../../lib/utils'

// The month a game is planned for in Play Plan. The calendar and the full month in the tooltip
// say what a bare "Dec 2026" on a card left open (a release date? the last time played?).
export default function PlanChip({ month, className }) {
  if (!month) return null
  return (
    <span className={className} title={`In your Play Plan for ${formatMonthKey(month, 'long')}`} data-plan-chip="">
      <IconCalendarEvent size={11} stroke={1.8} aria-hidden="true" />{formatMonthKey(month)}
    </span>
  )
}
