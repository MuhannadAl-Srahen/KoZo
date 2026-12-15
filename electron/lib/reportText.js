'use strict'
// The text of Settings > About > Report a problem. KoZo sends nothing by itself: this only
// builds what the player reads first, then copies or opens on GitHub, where it is public. So
// everything that says who they are is taken out of the log. All pure.

const ISSUES_URL = 'https://github.com/MuhannadAl-Srahen/KoZo/issues/new'
const MAX_URL = 5500          // GitHub and browsers refuse much longer links
const MAX_LOG_LINES = 60

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// `names`: words that name the player on this PC (Windows user, PC name, Steam names, account ids).
function redact(text, names = []) {
  let t = String(text || '')
  // A home folder, with single, doubled (JSON) or forward slashes, in any drive.
  t = t.replace(/([a-z]:)(\\\\|\\|\/)(users)(\\\\|\\|\/)[^\\/"'<>|\r\n]+/gi, '$1$2$3$4<user>')
  t = t.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '<token>')
  t = t.replace(/\b(key|token|secret|password|auth|authorization|access_token|refresh_token|code|steamid|steamids)(["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"'&,;}]{6,}/gi, '$1$2<hidden>')
  t = t.replace(/\bbearer\s+[\w.~+/=-]+/gi, 'Bearer <token>')
  t = t.replace(/[\w.+-]+(@|%40)[\w-]+(\.[\w-]+)+/g, '<email>')
  t = t.replace(/7656119\d{10}/g, '<steam id>')
  t = t.replace(/(userdata(?:\\\\|\\|\/)|UserGameStats_)\d+/gi, '$1<account>')
  t = t.replace(/\b[0-9a-f]{24,}\b/gi, '<hidden>')
  t = t.replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, '<ip>')
  t = t.replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi, '<ip>')
  const words = [...new Set(names.map(n => String(n || '').trim()).filter(n => n.length >= 3 && !/^(kozo|user|admin|steam|windows)$/i.test(n)))]
    .sort((a, b) => b.length - a.length)
  for (const w of words) t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${esc(w)}(?![\\p{L}\\p{N}])`, 'giu'), '<user>')
  return t
}

// The lines worth sending: warnings, errors, freezes and starts, newest last.
function pickLines(log, max = MAX_LOG_LINES) {
  return String(log || '').split(/\r?\n/)
    .filter(l => /\] \[(WARN|ERROR)\]/.test(l) || /froze \d+ ms|slow job:|KoZo .*start|\] memory \(/i.test(l))
    .slice(-max)
    .map(l => (l.length > 400 ? `${l.slice(0, 400)}…` : l))
}

function buildReport({ what = '', version = '', windows = '', lines = [] } = {}) {
  const out = ['**What happened**', String(what).trim() || '(write it here)', '', '**KoZo**', `Version ${version}`, windows]
  if (lines.length) out.push('', '**Log**', '```', ...lines, '```')
  return out.join('\n')
}

function titleOf(what) {
  const first = String(what || '').trim().split(/\r?\n/)[0].trim()
  if (!first) return 'Problem: '
  return first.length > 80 ? `${first.slice(0, 77).toWellFormed().trim()}...` : first
}

// The link that opens a filled-in GitHub issue, with as many of the newest log lines as fit.
function issueUrl(report) {
  const make = (r) => `${ISSUES_URL}?title=${encodeURIComponent(titleOf(r.what))}&body=${encodeURIComponent(buildReport(r))}`
  let what = String(report.what || '').toWellFormed()
  const lines = [...(report.lines || [])].map(l => l.toWellFormed())
  let url = make({ ...report, what, lines })
  while (url.length > MAX_URL && lines.length) { lines.shift(); url = make({ ...report, what, lines }) }
  while (url.length > MAX_URL && what.length > 200) { what = `${what.slice(0, Math.floor(what.length * 0.8))}…`.toWellFormed(); url = make({ ...report, what, lines }) }
  return { url, lines: lines.length }
}

// Settings > About > Suggest a feature: the idea and the version, nothing else about the PC.
function buildIdea({ what = '', version = '' } = {}) {
  return ['**What I would like KoZo to do**', String(what).trim() || '(write it here)', '', `KoZo ${version}`].join('\n')
}
function ideaUrl({ what = '', version = '' } = {}) {
  let text = String(what).toWellFormed()
  // The title is marked by its words: a label in the link is an error page for most people.
  const make = () => `${ISSUES_URL}?title=${encodeURIComponent(text.trim() ? `Idea: ${titleOf(text)}` : 'Idea: ')}&body=${encodeURIComponent(buildIdea({ what: text, version }))}`
  let url = make()
  while (url.length > MAX_URL && text.length > 200) { text = `${text.slice(0, Math.floor(text.length * 0.8))}…`.toWellFormed(); url = make() }
  return url
}

module.exports = { redact, pickLines, buildReport, issueUrl, buildIdea, ideaUrl, titleOf, ISSUES_URL, MAX_URL }
