// A card is a box with its own buttons inside (Play, the star), so it can't be a <button>
// itself. These props let the keyboard open it like a click does: Tab reaches it, Enter or
// Space opens it. A key pressed on a button inside the card stays that button's.
export function openCardProps(name, open) {
  return {
    tabIndex: 0,
    role: 'group',
    'aria-label': name,
    onKeyDown: (e) => {
      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return
      e.preventDefault()   // Space would scroll the page
      open()
    },
  }
}
