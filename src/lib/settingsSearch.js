// Settings search (the maker: "put a smart search in the settings"). Pure: the list of every
// setting, where it lives, and the words people may use for it, plus a matcher that forgives
// typos ("notfication", "contoller") and ignores filler words ("how do I change the theme").
// Settings.jsx shows the answers and finds the setting on the page by its heading text (`find`);
// QuickSearch (Ctrl+K) offers the same answers.

export const SETTINGS_TABS = {
  general: 'General', appearance: 'Appearance', layout: 'Layout', shortcuts: 'Shortcuts',
  tracking: 'Tracking', accounts: 'Connections', phone: 'Phone', data: 'Backups', storage: 'Storage', about: 'About',
}

// `find`: the text of the heading, row or button that shows it (defaults to the title).
// `more`: inside that tab's More options.
export const SETTINGS_INDEX = [
  { id: 'startup', tab: 'general', title: 'Launch on startup', keys: 'windows boot start automatically login autostart open' },
  { id: 'game-start', tab: 'general', title: 'Hide KoZo in the tray when a game starts', keys: 'minimize minimise hide tray play launch taskbar memory' },
  { id: 'notifications', tab: 'general', title: 'Notifications', keys: 'windows notify alert alerts toast action center release sale price popup test' },
  { id: 'suggestions', tab: 'general', title: 'Suggestions in the corner', keys: 'suggest hints tips plan next dropped remove carry stale card ask' },
  { id: 'start-minimized', tab: 'general', title: 'Start minimized to tray', more: true, keys: 'tray hidden background quiet boot' },
  { id: 'graphics', tab: 'general', title: 'Graphics acceleration', more: true, keys: 'gpu hardware driver amd crash timeout performance' },

  { id: 'theme', tab: 'appearance', title: 'Theme', keys: 'dark light mode night black oled midnight slate nord forest windows background custom tint' },
  { id: 'background-color', tab: 'appearance', title: 'Background color', keys: 'colour custom theme dark light' },
  { id: 'color', tab: 'appearance', title: 'Color', keys: 'accent highlight colour main purple blue red green pink' },
  { id: 'text', tab: 'appearance', title: 'Text', keys: 'font typeface letters size bigger smaller text color colour readable' },
  { id: 'cards', tab: 'appearance', title: 'Game cards', keys: 'card style poster glass minimal classic border hover glow shadow genres stats' },
  { id: 'glow', tab: 'appearance', title: 'Glow', keys: 'accent glow moving ambient light effect' },
  { id: 'motion', tab: 'appearance', title: 'Animations', keys: 'motion animation effects reduce heavy soft off movement' },
  { id: 'second-color', tab: 'appearance', title: 'Second color', more: true, keys: 'accent colour progress bar xp ring gradient' },
  { id: 'size', tab: 'appearance', title: 'Size and density', more: true, keys: 'ui scale zoom spacing density compact corners rounded sharp bigger smaller' },
  { id: 'background', tab: 'appearance', title: 'Background', more: true, keys: 'wallpaper picture image photo blur darkness game art' },
  { id: 'share', tab: 'appearance', title: 'Share your look', more: true, keys: 'code export import copy friend' },
  { id: 'reset', tab: 'appearance', title: 'Reset appearance', find: 'Reset appearance', keys: 'default restore undo' },

  { id: 'sidebar', tab: 'layout', title: 'Sidebar', keys: 'menu nav navigation style slim rail icons' },
  { id: 'groups', tab: 'layout', title: 'Groups and tabs', keys: 'sidebar category categories group rename hide reorder order drag tabs menu' },
  { id: 'start-page', tab: 'layout', title: 'Start page', keys: 'open home first page opens' },
  { id: 'sidebar-side', tab: 'layout', title: 'Sidebar side and width', more: true, keys: 'left right wide narrow width' },
  { id: 'page-width', tab: 'layout', title: 'Page width', more: true, keys: 'centered full window wide' },
  { id: 'list-window', tab: 'layout', title: 'Game List window', more: true, keys: 'edit tab overview status play plan' },
  { id: 'show-hide', tab: 'layout', title: 'Show or hide', more: true, keys: 'hidden removed tab upcoming banner library' },

  { id: 'keyboard', tab: 'shortcuts', title: 'Keyboard and mouse', keys: 'keys hotkey hotkeys shortcut ctrl alt keyboard' },
  { id: 'controller', tab: 'shortcuts', title: 'Controller', keys: 'gamepad xbox playstation joystick wake combo button pad hold b back to game return hide minimize' },

  { id: 'idle', tab: 'tracking', title: 'Idle and away from the keyboard', keys: 'afk inactive pause timeout playtime idle' },
  { id: 'away', tab: 'tracking', title: 'When you switch to another app', keys: 'alt tab background focus second monitor away' },
  { id: 'break', tab: 'tracking', title: 'Break reminder', keys: 'rest pause hours reminder' },
  { id: 'scan', tab: 'tracking', title: 'Scan PC for games', keys: 'folders find detect add games search scan installed' },
  { id: 'ach-files', tab: 'tracking', title: 'Achievement data on this PC', more: true, keys: 'emulator goldberg achievements found missing games' },

  { id: 'steam', tab: 'accounts', title: 'Steam', keys: 'account sign in login steam id connect' },
  { id: 'steam-accounts', tab: 'accounts', title: 'Steam accounts', find: 'Steam', keys: 'shared rented mine account family' },
  { id: 'discord', tab: 'accounts', title: 'Discord', keys: 'rich presence status playing' },
  { id: 'covers', tab: 'accounts', title: 'Covers for non-Steam games', keys: 'steamgriddb art images cover key pictures' },
  { id: 'history-key', tab: 'accounts', title: 'IsThereAnyDeal key', more: true, keys: 'price history chart key steamdb' },
  { id: 'drive', tab: 'accounts', title: 'Google Drive', keys: 'cloud backup google online' },

  { id: 'phone', tab: 'phone', title: 'KoZo on your phone', keys: 'mobile phone link qr sync devices android iphone online' },
  { id: 'phone-online', tab: 'phone', title: 'Your data online', keys: 'delete sign out online copy privacy' },

  { id: 'auto-backup', tab: 'data', title: 'Automatic backups', keys: 'saves save backup protect' },
  { id: 'restore', tab: 'data', title: 'Put a save back', keys: 'restore save undo recover rollback get back lost' },
  { id: 'where', tab: 'data', title: "Where they're kept", keys: 'backup folder location move cloud drive usb dropbox' },
  { id: 'new-pc', tab: 'data', title: 'A new PC or a new Windows', keys: 'transfer move export import file reinstall format' },

  { id: 'disks', tab: 'storage', title: 'Disks', keys: 'space size storage drive gb free full' },

  { id: 'updates', tab: 'about', title: 'Check for updates', keys: 'version update new release whats new notes' },
  { id: 'report', tab: 'about', title: 'Report a problem', keys: 'bug issue error crash feedback log github help support contact' },
  { id: 'idea', tab: 'about', title: 'Suggest a feature', keys: 'idea request wish feature feedback improve github' },
  { id: 'tour', tab: 'about', title: 'Getting started', keys: 'walkthrough tutorial tour onboarding help guide' },
]

const STOP = new Set(['a', 'an', 'the', 'to', 'my', 'i', 'me', 'how', 'can', 'do', 'does', 'in', 'of', 'on', 'for', 'where',
  'is', 'it', 'change', 'set', 'turn', 'make', 'want', 'what', 'and', 'or', 'with', 'kozo', 'setting', 'settings', 'option', 'options'])

export function words(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
}

// Edits between two words (a swap of two letters counts as one).
function edits(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) d[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  }
  return d[a.length][b.length]
}

// How well one typed word matches one word of a setting: 3 the same, 2 the start of it,
// 1.5 inside it, 1 a typo away, 0 not at all.
function wordMatch(q, w) {
  if (w === q) return 3
  if (w.startsWith(q)) return 2
  if (q.length >= 4 && w.includes(q)) return 1.5
  if (q.length >= 4) {
    const allowed = q.length >= 7 ? 2 : 1
    if (edits(q, w) <= allowed || (w.length > q.length && edits(q, w.slice(0, q.length)) <= allowed)) return 1
  }
  return 0
}

function best(q, list) { let b = 0; for (const w of list) { const m = wordMatch(q, w); if (m > b) b = m } return b }

// Answers for a query, best first: [{ ...entry, tabLabel, score }]. Every typed word has to
// match something; with none matching every word, the ones matching the most still show.
export function searchSettings(query, index = SETTINGS_INDEX) {
  const typed = words(query)
  const qs = typed.filter(w => !STOP.has(w))
  const use = qs.length ? qs : typed
  if (!use.length) return []
  const scored = index.map((e, order) => {
    const title = words(e.title), keys = words(e.keys), tab = words(SETTINGS_TABS[e.tab])
    let score = 0, hit = 0, weak = false
    for (const q of use) {
      const t = best(q, title), k = best(q, keys), b = best(q, tab)
      const s = Math.max(t * 3, k * 1.5, b)
      if (s > 0) { hit++; score += s }
      if (s > 0 && Math.max(t, k, b) <= 1) weak = true   // only a typo away
    }
    if (words(e.title).join(' ').startsWith(use.join(' '))) score += 4
    if (e.more) score -= 0.5   // tucked away: the visible one first when both fit
    return { ...e, tabLabel: SETTINGS_TABS[e.tab], score, hit, weak, order }
  }).filter(r => r.hit > 0)
  const all = scored.filter(r => r.hit === use.length)
  let pick = all.length ? all : scored.filter(r => r.hit === Math.max(...scored.map(x => x.hit)))
  // A typo match ("scale" for "sale") only shows when nothing matches for real.
  if (pick.some(r => !r.weak)) pick = pick.filter(r => !r.weak)
  return pick.sort((a, b) => b.score - a.score || a.order - b.order).map(({ hit, order, weak, ...r }) => r)
}
