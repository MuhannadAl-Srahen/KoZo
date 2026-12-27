'use strict'
// Folders for tests and tools that never stay behind. A run that was stopped or crashed used to
// leave its folder on the PC for good. Each folder has its run's process id in its name, so the
// next run removes the ones whose run is over and never touches one still going.

const fs = require('fs')
const os = require('os')
const path = require('path')

const running = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const remove = (dir) => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch {} }

// A new folder `<base>/<prefix><pid>-xxxxxx`, removed when this process ends.
function tempDir(prefix, base = os.tmpdir()) {
  for (const name of fs.readdirSync(base)) {
    const m = name.startsWith(prefix) && /^(\d+)-[A-Za-z0-9]{6}$/.exec(name.slice(prefix.length))
    if (m && Number(m[1]) !== process.pid && !running(Number(m[1]))) remove(path.join(base, name))
  }
  const dir = fs.mkdtempSync(path.join(base, `${prefix}${process.pid}-`))
  process.on('exit', () => remove(dir))
  return dir
}

module.exports = { tempDir }
