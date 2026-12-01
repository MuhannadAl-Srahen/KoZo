'use strict'

// Long loops on the main process give the window a turn every few milliseconds. The main
// process also draws KoZo's window and takes its input, so a loop over every game (the save
// check, the Backups page's sums) held it still for 0.4 s on 500 games, longer with many
// restore points. `const breathe = yieldEvery(); for (...) { work(); await breathe() }`
const { performance } = require('perf_hooks')

function yieldEvery(budgetMs = 8) {
  let start = performance.now()
  return async function breathe() {
    if (performance.now() - start < budgetMs) return
    await new Promise(resolve => setImmediate(resolve))
    start = performance.now()
  }
}

module.exports = { yieldEvery }
