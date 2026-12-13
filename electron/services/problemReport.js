'use strict'
// Settings > About > Report a problem (this PC's facts for lib/reportText.js) and Suggest a
// feature (`kind: 'idea'`: the words and the version only). Nothing is sent.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { redact, pickLines, buildReport, issueUrl, buildIdea, ideaUrl } = require('../lib/reportText')

const MAX_READ = 512 * 1024

async function tailOf(file) {
  let fh = null
  try {
    fh = await fs.promises.open(file, 'r')
    const { size } = await fh.stat()
    const len = Math.min(size, MAX_READ)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8')
  } catch { return '' } finally { try { await fh?.close() } catch {} }
}

// The words that name the player on this PC.
function privateNames() {
  const out = [os.hostname()]
  try { out.push(os.userInfo().username, path.basename(os.homedir())) } catch {}
  try {
    for (const a of require('./steamAccounts').knownAccounts()) out.push(a.accountName, a.persona, a.accountId)
    const s = require('../db/queries/settings')
    out.push(s.getSetting('steam_persona'), s.getSetting('profile_name'), s.getSetting('display_name'))
  } catch {}
  return out.filter(Boolean)
}

async function logLines() {
  const dir = path.join(require('electron').app.getPath('userData'), 'logs')
  const files = (await fs.promises.readdir(dir).catch(() => [])).filter(f => /^kozo-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort().slice(-2)
  const texts = await Promise.all(files.map(f => tailOf(path.join(dir, f))))
  const names = privateNames()
  return pickLines(texts.join('\n')).map(l => redact(l, names))
}

async function report({ what = '', log = true, kind = 'problem' } = {}) {
  if (kind === 'idea') {
    const idea = { what: String(what).slice(0, 5000), version: require('../../package.json').version }
    return { text: buildIdea(idea), url: ideaUrl(idea), version: idea.version }
  }
  const r = {
    what: String(what).slice(0, 5000),
    version: require('../../package.json').version,
    windows: `${os.version?.() || 'Windows'} (${os.release()})`,
    lines: log ? await logLines() : [],
  }
  const link = issueUrl(r)
  return { text: buildReport(r), url: link.url, inLink: link.lines, lines: r.lines, version: r.version, windows: r.windows }
}

module.exports = { report }
