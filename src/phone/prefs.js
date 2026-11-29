// KoZo on your phone: this phone's own settings (Settings page, SettingsPage.jsx). Kept on the
// phone only (localStorage), never sent anywhere: each phone can look its own way. Pure parts
// are checked in scripts/test-parsers.js. The maker: "why there is no settings for the mobile
// version and where is the animation for it".

export const PHONE_TABS = ['home', 'library', 'list', 'deals', 'upcoming']

export const DEFAULT_PREFS = {
  theme: 'pc',          // pc (the PC's) | system (the phone's light or dark) | dark | oled | light
  accent: 'pc',         // pc | a #rrggbb color
  motion: 'full',       // full | soft | off
  text: 'normal',       // normal | large
  start: 'last',        // last (where you left off) | one of PHONE_TABS
  autoRefresh: true,    // every 10 s while the app is open
  haptics: true,        // a short buzz on Save (phones that can)
}

// The PC's themes a phone can draw as they are (styles/customize.css); the others (Accent tint,
// Custom) need numbers the PC works out, so they show as KoZo's dark.
const PLAIN_THEMES = ['midnight', 'oled', 'slate', 'nord', 'mocha', 'forest', 'crimson', 'light']
const HEX = /^#[0-9A-Fa-f]{6}$/

export function cleanPrefs(saved) {
  const p = { ...DEFAULT_PREFS, ...(saved && typeof saved === 'object' ? saved : {}) }
  if (!['pc', 'system', 'dark', 'oled', 'light'].includes(p.theme)) p.theme = 'pc'
  if (p.accent !== 'pc' && !HEX.test(p.accent || '')) p.accent = 'pc'
  if (!['full', 'soft', 'off'].includes(p.motion)) p.motion = 'full'
  if (!['normal', 'large'].includes(p.text)) p.text = 'normal'
  if (p.start !== 'last' && !PHONE_TABS.includes(p.start)) p.start = 'last'
  p.autoRefresh = p.autoRefresh !== false
  p.haptics = p.haptics !== false
  return p
}

// What the page uses: the theme attribute, the accent, the motion and text scale.
// pcLook = the profile part's look ({ theme, accent }); systemLight = the phone is in light mode.
export function lookFor(pcLook, prefs, systemLight = false) {
  const p = cleanPrefs(prefs)
  let theme
  if (p.theme === 'pc') {
    const t = pcLook?.theme
    theme = t === 'system' ? (systemLight ? 'light' : 'midnight') : PLAIN_THEMES.includes(t) ? t : 'midnight'
  } else if (p.theme === 'system') theme = systemLight ? 'light' : 'midnight'
  else theme = p.theme === 'dark' ? 'midnight' : p.theme
  const accent = p.accent !== 'pc' ? p.accent : HEX.test(pcLook?.accent || '') ? pcLook.accent : '#a78bfa'
  return { theme, accent, motion: p.motion, textScale: p.text === 'large' ? 1.12 : 1 }
}

// The tab the app opens on.
export function startTab(prefs, last) {
  const p = cleanPrefs(prefs)
  if (p.start !== 'last') return p.start
  return PHONE_TABS.includes(last) ? last : 'home'
}

export function loadPrefs() {
  try { return cleanPrefs(JSON.parse(localStorage.getItem('kozo:phone:prefs') || 'null')) } catch { return cleanPrefs(null) }
}
export function savePrefs(p) {
  try { localStorage.setItem('kozo:phone:prefs', JSON.stringify(cleanPrefs(p))) } catch {}
}
