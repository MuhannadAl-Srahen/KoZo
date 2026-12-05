'use strict'
// The file a test server sends for a request to the landing page (site-check.js and
// site-assets.js serve site/ on 127.0.0.1 while they run). Only files inside that folder:
// path.join(root, <decoded address>) followed "..", so "/..%2fpackage.json" read files
// outside site/ (a scanner pointed at it on 2026-12-05; proved on a scratch copy), and a
// broken address like "/%E0%A4%A" threw in decodeURIComponent and ended the whole run.
// Returns the full path, or null for anything to refuse.
const path = require('path')

function siteFile(root, url) {
  let p
  try { p = decodeURIComponent(String(url || '/').split('?')[0]) } catch { return null }
  if (p.includes('\0')) return null
  const base = path.resolve(root)
  const file = path.resolve(base, '.' + path.sep + (p === '/' ? 'index.html' : p))
  // The separator matters: "site-old" starts with "site" too.
  return file.startsWith(base + path.sep) ? file : null
}

module.exports = { siteFile }
