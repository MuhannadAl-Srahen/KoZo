'use strict'

// axios, the package every request goes through. By itself it is 65 small files from 27 packages,
// and Windows checks each one as it is opened: on a busy disk that held KoZo still for up to
// 1.4 s after a start (the maker's log, 2026-12-24). The build packs it into one file
// (vite.config.js, kozo-pack-axios), used by the installed app and the smoke test. Run from the
// source there is no such file, or an old one, so the package itself is loaded there.
function packed() {
  try {
    const { app } = require('electron')
    return !!app && (app.isPackaged || process.env.KOZO_RENDERER === 'dist')
  } catch { return false }
}

function load() {
  if (packed()) { try { return require('../../renderer-dist/main/axios.cjs') } catch {} }
  return require('axios')
}

module.exports = load()
