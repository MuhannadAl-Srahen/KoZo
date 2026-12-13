// Steam's tags for your Game List (column `tags`: a JSON list of names, strongest first), so its
// Genre dropdown has Horror and Souls-like. The `genres`
// column can't: it holds Steam's broad genres (Action, RPG), and Horror isn't one of them.
// 50 games per request, no key needed. Filled at an idle start and after games are added.

const logger = require('../logger')
const AGE_MS = 30 * 86400000   // players change tags slowly: all of them again once a month
const SETTING = 'tags_checked_at'

const tried = new Set()        // ids Steam gave nothing for in this run
let running = null
let timer = null

function db() { return require('../db/database').getDb() }

function missingIds(all) {
  const ids = db().prepare(`SELECT DISTINCT steam_app_id AS id FROM game_list WHERE steam_app_id IS NOT NULL${all ? '' : ' AND tags IS NULL'}`).all().map(r => Number(r.id))
  return ids.filter(id => id > 0 && (all || !tried.has(id)))
}

async function run({ all = false } = {}) {
  const ids = missingIds(all)
  if (!ids.length) return 0
  const api = require('./steamApi')
  const [facts, names] = await Promise.all([api.getGameFacts(ids), api.getTagNames()])
  if (!names.size || !facts.size) return 0   // no answer: asked again next time
  for (const id of ids) if (!facts.has(id)) tried.add(id)
  const d = db()
  const list = d.prepare('UPDATE game_list SET tags = ? WHERE steam_app_id = ? AND tags IS NOT ?')
  let changed = 0
  d.transaction(() => {
    for (const [id, f] of facts) {
      const tags = JSON.stringify((f.tags || []).map(t => names.get(t.id)).filter(Boolean).slice(0, 20))
      changed += list.run(tags, id, tags).changes
    }
  })()
  if (changed) {
    for (const w of require('electron').BrowserWindow.getAllWindows()) {
      try { if (!w.isDestroyed()) w.webContents.send('game:updated', null) } catch {}
    }
  }
  logger.info('gameTags: filled', { asked: ids.length, changed })
  return changed
}

function fill(opts) {
  if (!running) running = run(opts).catch(e => { logger.warn('gameTags: failed', { message: e.message }); return 0 }).finally(() => { running = null })
  return running
}

// At an idle start: what's missing, or everything once a month.
async function start() {
  const settings = require('../db/queries/settings')
  const last = Number(settings.getSetting(SETTING)) || 0
  const all = Date.now() - last > AGE_MS
  await fill({ all })
  if (all) settings.setSetting(SETTING, String(Date.now()))
}

// The Game List changed (ipc.js bk): any new game is looked up once things are
// quiet. No request when every game has its tags.
function soon() {
  clearTimeout(timer)
  timer = setTimeout(() => {
    try { if (!missingIds(false).length) return } catch { return }
    require('./processWatcher').runWhenIdle('gameTags', () => fill())
  }, 4000)
  timer.unref?.()
}

module.exports = { start, soon, fill }
