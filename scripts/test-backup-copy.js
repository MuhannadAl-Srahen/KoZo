'use strict'

// Tests for the backup copy (services/backupCopy.js, cloudFolders.js and
// saveVault's mirror), in plain Node on throwaway folders. Never touches real
// KoZo data.
//
//   node scripts/test-backup-copy.js
//
// Exits 1 if anything fails.

const fs = require('fs')
const os = require('os')
const path = require('path')
const Module = require('module')

const root = path.join(__dirname, '..', 'electron')
// In the home folder, not Temp: KoZo rightly refuses Temp as a backup location.
const tmp = require('./lib/tempDir').tempDir('.kozo-copy-test-', os.homedir())

// ── Stubs: settings in memory, no logging, a switchable "game running" ──────
const store = {}
let busy = false
const sentEvents = []
function stub(rel, exports) {
  const p = require.resolve(path.join(root, rel))
  require.cache[p] = { id: p, filename: p, loaded: true, exports }
}
stub('logger.js', { info() {}, warn() {}, error() {}, debug() {} })
stub('db/queries/settings.js', { getSetting: k => store[k], setSetting: (k, v) => { store[k] = v } })
const runningIds = new Set()
stub('services/processWatcher.js', { isSessionActive: () => busy, runWhenIdle: (_k, fn) => fn(), getActiveSessions: () => new Map([...runningIds].map(i => [i, {}])) })

const origLoad = Module._load
Module._load = function (req, ...rest) {
  if (req === 'electron') {
    return {
      // KoZo's own folders apart from the made-up game folders, as on a real PC: a restore
      // refuses to write inside userData (saveVault.restorePlan).
      app: { getPath: (k) => k === 'userData' ? path.join(tmp, 'userData') : k === 'documents' ? path.join(tmp, 'Documents') : tmp },
      BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (c, d) => sentEvents.push([c, d]) } }] },
    }
  }
  return origLoad.call(this, req, ...rest)
}

const vault = require(path.join(root, 'services', 'saveVault.js'))
const copy = require(path.join(root, 'services', 'backupCopy.js'))
const { detect } = require(path.join(root, 'services', 'cloudFolders.js'))

let passed = 0, failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  PASS  ${name}`) }
  else { failed++; console.log(`  FAIL  ${name} ${detail}`) }
}
const exists = (...p) => fs.existsSync(path.join(...p))
const write = (p, text) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
const tick = () => new Promise(r => setTimeout(r, 40))

// A local backups folder with one game: its files, as saveVault lays them out.
const base = path.join(tmp, 'local', 'KoZo Backup')
const saves = path.join(base, 'Saves')
const data = path.join(base, 'Data')
store.backup_base = base
store.saves_backup_dir = saves
store.auto_backup_dir = data
store.install_id = 'this-install'
write(path.join(saves, 'Game A', 'vault', 'blobs', 'aaa.gz'), 'blob-a')
write(path.join(saves, 'Game A', 'vault', 'snapshots', 's1.json'), '{"id":"s1"}')
write(path.join(saves, 'Game A', 'old-style', 'file.txt'), 'stays local')
write(path.join(data, 'kozo-autobackup.json'), '{"install":"this-install","games":[1,2]}')

async function main() {
  console.log('\nFirst copy')
  const cloud = path.join(tmp, 'cloud')
  fs.mkdirSync(cloud)
  const dest = copy.set(cloud)
  check('picked folder gets a KoZo Backup folder', dest === path.join(cloud, 'KoZo Backup'), dest)
  await copy.syncNow()
  await tick()
  check('blobs arrive', exists(dest, 'Saves', 'Game A', 'vault', 'blobs', 'aaa.gz'))
  check('snapshots arrive', exists(dest, 'Saves', 'Game A', 'vault', 'snapshots', 's1.json'))
  check('library file arrives', exists(dest, 'Data', 'kozo-autobackup.json'))
  check('old-style folders stay local', !exists(dest, 'Saves', 'Game A', 'old-style'))
  check('local backups stay', exists(saves, 'Game A', 'vault', 'blobs', 'aaa.gz'))
  check('no temp files left', !fs.readdirSync(path.join(dest, 'Data')).some(n => n.endsWith('.tmp')))
  check('base is unchanged', store.backup_base === base)
  check('status is broadcast', sentEvents.some(([c]) => c === 'backup:copyStatus'))
  let st = await copy.status()
  check('status reports a healthy copy', st.configured && st.reachable && !st.error && !!st.lastAt, JSON.stringify(st))

  console.log('\nLater changes')
  write(path.join(saves, 'Game A', 'vault', 'blobs', 'bbb.gz'), 'blob-b')
  await copy.syncNow()
  check('a new blob is copied', exists(dest, 'Saves', 'Game A', 'vault', 'blobs', 'bbb.gz'))

  const gameDirFn = path.join(saves, 'Game A', 'vault')
  write(path.join(dest, 'Saves', 'Game B', 'vault', 'blobs', 'ccc.gz'), 'from another PC')
  await copy.syncNow()
  check('saves only in the copy come down to this PC', exists(saves, 'Game B', 'vault', 'blobs', 'ccc.gz'))
  check('pull does not touch this game', exists(gameDirFn, 'blobs', 'aaa.gz'))

  console.log('\nReal snapshots')
  const game = { id: 7, name: 'Real Game' }
  const source = path.join(tmp, 'real-saves')
  write(path.join(source, 'slot1.sav'), 'save data')
  vault.snapshot(game, [source], 'manual')
  const realVault = path.join(saves, 'Real Game', 'vault')
  const snapFile = fs.readdirSync(path.join(realVault, 'snapshots')).find(n => n.endsWith('.json'))
  const copied = path.join(dest, 'Saves', 'Real Game', 'vault')
  check('a snapshot reaches the copy straight away', exists(copied, 'snapshots', snapFile), snapFile)
  check('with its blob', fs.readdirSync(path.join(copied, 'blobs')).some(n => n.endsWith('.gz')))
  vault.remove(game, snapFile.replace(/\.json$/, ''))
  check('deleting a snapshot deletes it from the copy', !exists(copied, 'snapshots', snapFile))
  write(path.join(source, 'slot1.sav'), 'newer save data')
  busy = true
  vault.snapshot(game, [source], 'manual')
  const midGame = fs.readdirSync(path.join(realVault, 'snapshots')).find(n => n.endsWith('.json'))
  check('nothing is copied while a game runs', !exists(copied, 'snapshots', midGame))
  busy = false
  await vault.syncMirror()
  check('it arrives after the game closes', exists(copied, 'snapshots', midGame))

  console.log('\nBackups off the main process (snapshotAsync, issue #55)')
  {
    const g2 = { id: 8, name: 'Async Game' }
    const src = path.join(tmp, 'async-saves')
    for (let i = 1; i <= 3; i++) write(path.join(src, `slot${i}.sav`), `save ${i} `.repeat(200))
    write(path.join(src, 'logs', 'debug.log'), 'junk')
    const v2 = path.join(saves, 'Async Game', 'vault')
    const r1 = await vault.snapshotAsync(g2, [src], 'after-play')
    check('a backup is written', r1.files === 3 && exists(v2, 'snapshots', `${r1.id}.json`), JSON.stringify(r1))
    check('one blob per file, logs left out', fs.readdirSync(path.join(v2, 'blobs')).filter(n => n.endsWith('.gz')).length === 3)
    const c2 = path.join(dest, 'Saves', 'Async Game', 'vault')
    check('it reaches the second copy, blobs and restore point', exists(c2, 'snapshots', `${r1.id}.json`) && fs.readdirSync(path.join(c2, 'blobs')).length === 3)
    const r2 = await vault.snapshotAsync(g2, [src], 'after-play')
    check('nothing changed: no new restore point', r2.skipped === 'unchanged', JSON.stringify(r2))
    write(path.join(src, 'slot2.sav'), 'changed')
    const [a, b] = await Promise.all([vault.snapshotAsync(g2, [src], 'manual'), vault.snapshotAsync(g2, [src], 'manual')])
    check('two at once run one after the other', a.id && b.id && a.id !== b.id && a.files === 3 && b.files === 3, JSON.stringify([a, b]))
    check('only the changed file was stored again', fs.readdirSync(path.join(v2, 'blobs')).filter(n => n.endsWith('.gz')).length === 4)
    write(path.join(src, 'slot1.sav'), 'ruined')
    await vault.restore(g2, r1.id)
    check('it restores whole', fs.readFileSync(path.join(src, 'slot1.sav'), 'utf8') === 'save 1 '.repeat(200) && fs.readFileSync(path.join(src, 'slot2.sav'), 'utf8') === 'save 2 '.repeat(200))
    const late = require(path.join(root, 'services', 'vaultWorker.js')).run({ vault: v2, files: [{ i: 0, abs: path.join(src, 'slot1.sav') }], fast: true, deadline: Date.now() - 1, mirrorBlobs: null })
    check('past its budget it stops before the next file', late.tooSlow === true && !Object.keys(late.hashes).length)
    busy = true
    write(path.join(src, 'slot3.sav'), 'during a game')
    const r3 = await vault.snapshotAsync(g2, [src], 'before-play', { fast: true, maxMs: 4000 })
    check('while a game runs: backed up, not copied to the second copy', r3.files === 3 && !exists(c2, 'snapshots', `${r3.id}.json`), JSON.stringify(r3))
    busy = false
    // Clean-up: an unused blob from earlier goes, one written in the last minutes stays (a
    // backup in the worker may have stored it before writing its restore point).
    const oldOrphan = path.join(v2, 'blobs', `${'0'.repeat(40)}.gz`), newOrphan = path.join(v2, 'blobs', `${'1'.repeat(40)}.gz`)
    write(oldOrphan, 'x'); write(newOrphan, 'y')
    const hourAgo = new Date(Date.now() - 3600000); fs.utimesSync(oldOrphan, hourAgo, hourAgo)
    await vault.removeAsync(g2, a.id)
    check('deleting a restore point removes it', !exists(v2, 'snapshots', `${a.id}.json`))
    check('an old unused blob is cleaned up, a fresh one kept', !fs.existsSync(oldOrphan) && fs.existsSync(newOrphan))
    store.save_vault_cap_gb = '0.000001'
    const before = vault.listSnapshots(g2)
    const dropped = await vault.enforceCapAsync([g2])
    const after = vault.listSnapshots(g2)
    check('over the cap: old automatic restore points go, the newest and manual ones stay', dropped >= 1 && after.some(s => s.id === before[0].id) && after.some(s => s.id === b.id) && !after.some(s => s.id === r1.id), JSON.stringify({ dropped, before: before.map(s => s.id), after: after.map(s => s.id) }))
    delete store.save_vault_cap_gb
  }

  console.log('\nGame running')
  write(path.join(saves, 'Game A', 'vault', 'blobs', 'ddd.gz'), 'blob-d')
  busy = true
  const during = await vault.syncMirror()
  check('copy stops while a game runs', during.paused === true && !exists(dest, 'Saves', 'Game A', 'vault', 'blobs', 'ddd.gz'), JSON.stringify(during))
  busy = false
  await vault.syncMirror()
  check('and finishes afterwards', exists(dest, 'Saves', 'Game A', 'vault', 'blobs', 'ddd.gz'))

  console.log('\nLibrary file from another install')
  const destData = path.join(dest, 'Data', 'kozo-autobackup.json')
  fs.writeFileSync(destData, '{"install":"aaaaaa-other-pc","games":[1,2,3]}')
  await copy.copyData(path.join(data, 'kozo-autobackup.json'))
  const aside = fs.readdirSync(path.join(dest, 'Data')).filter(n => /^kozo-autobackup-.*aaaaaa\.json$/.test(n))
  check('kept beside, not overwritten', aside.length === 1, JSON.stringify(aside))
  check('this install now owns the main file', fs.readFileSync(destData, 'utf8').includes('this-install'))
  fs.writeFileSync(destData, '{"install":"bbbbbb-other-pc","games":[1]}')
  copy.copyDataSync(path.join(data, 'kozo-autobackup.json'))
  check('the quit flush follows the same rule', fs.readFileSync(destData, 'utf8').includes('this-install')
    && fs.readdirSync(path.join(dest, 'Data')).filter(n => /(aaaaaa|bbbbbb)\.json$/.test(n)).length === 2)

  console.log('\nRefusals')
  const refused = (fn) => { try { fn(); return false } catch { return true } }
  check('a folder inside the local backups is refused', refused(() => copy.set(path.join(base, 'inner'))))
  check('the local backups folder itself is refused', refused(() => copy.set(base)))
  check('a parent of the local backups is refused', refused(() => copy.set(path.join(tmp, 'local'))))
  check('Temp is refused', refused(() => copy.set(path.join(os.tmpdir(), 'somewhere'))))

  const home = require(path.join(root, 'services', 'backupHome.js'))
  const moved = refused(() => home.setBase(cloud))
  check('moving local backups onto the copy is refused', moved && store.backup_base === base)

  console.log('\nFolder that went away')
  store.backup_copy_dir = path.join(tmp, 'file-not-folder', 'KoZo Backup')
  write(path.join(tmp, 'file-not-folder'), 'a file, so nothing can be created below it')
  const gone = await copy.syncNow()
  check('reports unreachable instead of crashing', gone.error === 'unreachable', JSON.stringify(gone))
  st = await copy.status()
  check('status shows the problem', st.configured && !st.reachable && st.error === 'unreachable', JSON.stringify(st))
  store.backup_copy_dir = dest
  await copy.syncNow()
  st = await copy.status()
  check('clears once it is back', st.reachable && !st.error, JSON.stringify(st))

  console.log('\nRestore folder lookup')
  check('finds the folder itself', copy.resolveBackupFolder(dest) === dest)
  check('finds KoZo Backup inside', copy.resolveBackupFolder(cloud) === dest)
  const empty = path.join(tmp, 'empty'); fs.mkdirSync(empty)
  check('says no when there is no backup', copy.resolveBackupFolder(empty) === null)

  console.log('\nStop copying')
  copy.off()
  st = await copy.status()
  check('stops', !st.configured)
  check('files stay', exists(dest, 'Saves', 'Game A', 'vault', 'blobs', 'aaa.gz'))
  const noCopy = await copy.syncNow()
  check('nothing runs afterwards', noCopy.copied === 0)

  console.log('\nThe older mirror setting still works')
  const legacy = path.join(tmp, 'legacy')
  store.save_mirror_dir = legacy
  await copy.syncNow()
  check('uses its KoZo Saves layout', exists(legacy, 'KoZo Saves', 'Game A', 'vault', 'blobs', 'aaa.gz'))
  store.save_mirror_dir = ''

  console.log('\nA game whose crack changed')
  {
    const cs = require(path.join(root, 'services', 'crackSaves.js'))
    const appData = path.join(tmp, 'crack-appdata')
    const savedEnv = process.env.APPDATA
    process.env.APPDATA = appData
    const gameDir = path.join(tmp, 'games', 'Halls of Torment')
    const game = { id: 77, name: 'Halls of Torment', steam_app_id: 2218750, install_path: gameDir, is_cracked: 1 }
    const gse = path.join(appData, 'GSE Saves', '2218750', 'remote')
    const progress = 'P'.repeat(92000)
    // Before the update: Goldberg, real progress in GSE Saves, backed up after play.
    fs.mkdirSync(path.join(gameDir, 'steam_settings'), { recursive: true })
    write(path.join(gse, 'HoT_profile.dat'), progress)
    check('Goldberg: its save folder is GSE Saves', cs.currentCloudFolder(game) === gse, cs.currentCloudFolder(game))
    const snap = vault.snapshot(game, [gse], 'after-play')
    check('the progress is backed up', !!snap.id, JSON.stringify(snap))
    // The update: TENOKE, which starts a fresh profile in SteamData beside the game.
    fs.rmSync(path.join(gameDir, 'steam_settings'), { recursive: true, force: true })
    write(path.join(gameDir, 'tenoke.ini'), '[TENOKE]\nid = 2218750\n')
    write(path.join(gameDir, 'SteamData', 'HoT_profile.dat'), 'fresh')
    const tenokeDir = path.join(gameDir, 'SteamData')
    check('TENOKE: its save folder is SteamData', cs.currentCloudFolder(game) === tenokeDir, cs.currentCloudFolder(game))
    const offer = (await cs.progressOffer(game))
    check('the progress is offered', offer && offer.id === snap.id && offer.crack === 'TENOKE', JSON.stringify(offer))
    runningIds.add(game.id)
    let refused = false
    try { await vault.restore(game, offer.id) } catch (e) { refused = /Close Halls of Torment first/.test(e.message) }
    check('a restore waits until the game is closed', refused && fs.readFileSync(path.join(tenokeDir, 'HoT_profile.dat'), 'utf8') === 'fresh')
    runningIds.delete(game.id)
    const r = await vault.restore(game, offer.id)
    check('the progress lands where the new crack reads', fs.readFileSync(path.join(tenokeDir, 'HoT_profile.dat'), 'utf8') === progress)
    check('the old crack\'s files are untouched', fs.readFileSync(path.join(gse, 'HoT_profile.dat'), 'utf8') === progress)
    const before = vault.listSnapshots(game).find(s => s.id === r.safety)
    check('what was there is kept as a restore point', !!before && before.reason === 'before-restore', JSON.stringify(before))
    check('nothing is offered once it is there', (await cs.progressOffer(game)) === null)
    // "Not now" is remembered for this folder.
    write(path.join(tenokeDir, 'HoT_profile.dat'), 'fresh again')
    check('a fresh profile again is offered again', !!(await cs.progressOffer(game)))
    cs.dismissOffer(game)
    check('"Not now" stops asking for this folder', (await cs.progressOffer(game)) === null)
    process.env.APPDATA = savedEnv
  }

  // The same for any emulator: CODEX before the update, OnlineFix after (the maker: "for all
  // games"). The folders are made up in a throwaway Public Documents.
  console.log('\nAny game, any emulator: CODEX to OnlineFix')
  {
    const cs = require(path.join(root, 'services', 'crackSaves.js'))
    const pub = path.join(tmp, 'crack-public'), savedPub = process.env.PUBLIC
    process.env.PUBLIC = pub
    const gameDir = path.join(tmp, 'games', 'Some Game')
    const game = { id: 78, name: 'Some Game', steam_app_id: 480, install_path: gameDir, is_cracked: 1 }
    const codex = path.join(pub, 'Documents', 'Steam', 'CODEX', '480', 'remote')
    const progress = 'S'.repeat(50000)
    write(path.join(gameDir, 'steam_emu.ini'), '[Settings]\n; CODEX\nAppId=480\n')
    write(path.join(codex, 'save.sav'), progress)
    check('CODEX: its save folder is found', cs.currentCloudFolder(game) === codex, cs.currentCloudFolder(game))
    const snap = vault.snapshot(game, [codex], 'after-play')
    // The update: OnlineFix, whose first run makes a fresh save in its own folder.
    fs.rmSync(path.join(gameDir, 'steam_emu.ini'))
    write(path.join(gameDir, 'OnlineFix.ini'), '[Main]\nRealAppId=480\n')
    const ofix = path.join(pub, 'Documents', 'OnlineFix', '480', 'Saves')
    check('OnlineFix: before its first run nothing is guessed', cs.currentCloudFolder(game) !== ofix)
    write(path.join(ofix, 'save.sav'), 'new')
    check('OnlineFix: after it, its Saves folder is the one', cs.currentCloudFolder(game) === ofix, cs.currentCloudFolder(game))
    const offer = (await cs.progressOffer(game))
    check('the CODEX progress is offered', offer && offer.id === snap.id, JSON.stringify(offer))
    await vault.restore(game, offer.id)
    check('it lands where OnlineFix reads', fs.readFileSync(path.join(ofix, 'save.sav'), 'utf8') === progress)
    process.env.PUBLIC = savedPub
  }

  console.log('\nOnly the saves')
  {
    const crypto = require('crypto'), zlib = require('zlib')
    const live = path.join(tmp, 'live', 'Shader Game')
    const game = { id: 9101, name: 'Shader Game', source: 'manual' }
    write(path.join(live, 'slot.sav'), 'progress one')
    write(path.join(live, 'Shaders', 'data.mdb'), 'shader data')
    const r = await vault.snapshotAsync(game, [live], 'after-play')
    const read = (id) => vault.readSnapshotFor(game, id)
    check('a backup holds the save, not the shaders', read(r.id).files.map(f => f.p).join() === 'slot.sav')

    // The same backup as an older KoZo took it, and one with no save in it at all.
    const v = path.join(saves, 'Shader Game', 'vault')
    const blob = (text) => {
      const h = crypto.createHash('sha1').update(text).digest('hex'), f = path.join(v, 'blobs', h + '.gz')
      fs.writeFileSync(f, zlib.gzipSync(text))
      const old = new Date(Date.now() - 3600000); fs.utimesSync(f, old, old)
      return { h, n: text.length, m: 1 }
    }
    const junk = { s: 0, p: 'Shaders/data.mdb', ...blob('old shader data') }
    const save = { s: 0, p: 'slot.sav', ...blob('older progress') }
    const point = (id, reason, files) => fs.writeFileSync(path.join(v, 'snapshots', id + '.json'), JSON.stringify({ id, createdAt: '2026-12-01T00:00:00.000Z', reason, sources: [live], files, bytes: 1 }))
    point('old1', 'after-play', [save, junk])
    point('old2', 'after-play', [junk])
    point('mine', 'manual', [save])
    // Google Drive already has all of it (a pretend one, no account and no network).
    const { createFakeDrive, install } = require('./fake-drive')
    const drive = createFakeDrive(), undo = install(drive)
    const googleDrive = require(path.join(root, 'services', 'googleDrive.js'))
    fs.mkdirSync(path.join(tmp, 'userData'), { recursive: true })
    Object.assign(store, { gdrive_client_id: 'x', gdrive_client_secret: 'x', gdrive_token: 'raw:' + Buffer.from('{"refresh_token":"fake"}').toString('base64') })
    await googleDrive.sync()
    const onDrive = (end) => drive.names().includes('Saves/Shader Game/vault/' + end)
    check('Drive holds the old backup, junk too', onDrive('snapshots/old1.json') && onDrive('blobs/' + junk.h + '.gz'), JSON.stringify(store.gdrive_error))
    busy = true
    check('waits while a game runs', (await vault.tidyAll([game])).paused && store.save_junk_rules === undefined)
    busy = false
    const copyDir = store.backup_copy_dir
    store.backup_copy_dir = path.join(tmp, 'unplugged', 'KoZo Backup')
    check('waits for a second copy that is not there', (await vault.tidyAll([game])) === null && exists(v, 'snapshots', 'old1.json'))
    store.backup_copy_dir = ''
    await vault.tidyAll([game])
    const ids = vault.listSnapshots(game).map(s => s.id)
    check('old backups are tidied once', ids.includes('old1_saves') && !ids.includes('old1') && !ids.includes('old2') && ids.includes('mine') && ids.includes(r.id) && !!store.save_junk_rules, ids.join())
    check('the junk is gone, the saves are not', !exists(v, 'blobs', junk.h + '.gz') && exists(v, 'blobs', save.h + '.gz'))
    await googleDrive.sync()
    check('Drive loses the junk and the old lists', !onDrive('blobs/' + junk.h + '.gz') && !onDrive('snapshots/old1.json') && !onDrive('snapshots/old2.json'), drive.names().join())
    check('Drive keeps every save', onDrive('snapshots/old1_saves.json') && onDrive('snapshots/mine.json') && onDrive('blobs/' + save.h + '.gz'))
    check('nothing comes back down', (await googleDrive.whatIsThere()).saves.games === 0)
    undo()
    store.gdrive_token = ''
    check('a second look changes nothing', (await vault.tidyAll([game])) === null)
    const mark = store.save_junk_rules
    store.save_junk_rules = '1@1.0.0'
    check('looked at again after an update, and only then', (await vault.tidyAll([game]))?.points === 0 && store.save_junk_rules === mark)

    check('nothing new on disk: no catch-up', !(await vault.hasNewer(game, [live])))
    fs.rmSync(path.join(live, 'slot.sav'))
    write(path.join(live, 'Shaders', 'more.mdb'), 'x')
    check('a save that went is no reason for a backup, nor are shaders', !(await vault.hasNewer(game, [live])))
    write(path.join(live, 'slot.sav'), 'played while KoZo was off')
    check('a save written while KoZo was off is seen', await vault.hasNewer(game, [live]))
    write(path.join(live, 'newer.sav'), 'written later')
    await vault.restore(game, 'old1_saves')
    check('a tidied backup restores', fs.readFileSync(path.join(live, 'slot.sav'), 'utf8') === 'older progress' && !exists(live, 'newer.sav'))
    check('a restore leaves the shaders where they were', exists(live, 'Shaders', 'data.mdb') && fs.readFileSync(path.join(live, 'Shaders', 'data.mdb'), 'utf8') === 'shader data')
    check('nothing is left beside the folder', !exists(live + '.kozo-old') && !exists(live + '.kozo-restore'))
    store.backup_copy_dir = copyDir
  }

  console.log('\nWhen something goes wrong')
  {
    const copyDir = store.backup_copy_dir
    store.backup_copy_dir = ''
    const read = (p) => fs.readFileSync(p, 'utf8')
    const pointFile = (name, id) => path.join(saves, name, 'vault', 'snapshots', id + '.json')

    // A place that was empty when the backup was taken says nothing about what is there today.
    const a = path.join(tmp, 'live', 'Two Places', 'main'), b = path.join(tmp, 'live', 'Two Places', 'remote'), one = path.join(tmp, 'live', 'Two Places', 'single.sav')
    const two = { id: 9201, name: 'Two Places', source: 'manual' }
    write(path.join(a, 'slot.sav'), 'first')
    fs.mkdirSync(b, { recursive: true })
    const p1 = await vault.snapshotAsync(two, [a, b, one], 'after-play')
    write(path.join(b, 'cloud.sav'), 'newer progress')
    write(one, 'one file')
    await vault.restore(two, p1.id)
    check('a restore leaves alone a place its backup had nothing from', exists(b, 'cloud.sav') && fs.statSync(one).isFile() && read(one) === 'one file' && read(path.join(a, 'slot.sav')) === 'first')

    // A damaged piece in the second folder: the first must not be left on the old save.
    write(path.join(a, 'slot.sav'), 'aaa old'); write(path.join(b, 'cloud.sav'), 'bbb old')
    const p2 = await vault.snapshotAsync(two, [a, b], 'after-play')
    const bad = vault.readSnapshotFor(two, p2.id).files.find(f => f.p === 'cloud.sav').h
    write(path.join(a, 'slot.sav'), 'aaa now'); write(path.join(b, 'cloud.sav'), 'bbb now')
    fs.writeFileSync(path.join(saves, 'Two Places', 'vault', 'blobs', bad + '.gz'), 'broken')
    const err = await vault.restore(two, p2.id).then(() => null, e => e.message)
    check('a restore that cannot finish changes nothing', !!err && read(path.join(a, 'slot.sav')) === 'aaa now' && read(path.join(b, 'cloud.sav')) === 'bbb now', String(err))
    check('and leaves nothing behind', !exists(a + '.kozo-restore') && !exists(b + '.kozo-restore') && !exists(a + '.kozo-old'))

    // The PC went off between the two renames of a restore: the save is only in .kozo-old.
    fs.renameSync(a, a + '.kozo-old')
    if (vault.putBackUnfinished) await vault.putBackUnfinished([a])
    check('a save a cut-off restore had moved aside is put back', exists(a, 'slot.sav') && !exists(a + '.kozo-old'))

    // A save another program holds while the backup runs.
    const hold = path.join(tmp, 'live', 'Held Save'), held = { id: 9202, name: 'Held Save', source: 'manual' }
    write(path.join(hold, 'slot.sav'), 'level 10'); write(path.join(hold, 'options.ini'), 'x=1')
    await vault.snapshotAsync(held, [hold], 'after-play')
    write(path.join(hold, 'slot.sav'), 'level 11!'); write(path.join(hold, 'options.ini'), 'x=22')
    const worker = require(path.join(root, 'services', 'vaultWorker.js')), realStore = worker.storeInWorker
    worker.storeInWorker = async (job) => {
      const r = await realStore({ ...job, files: job.files.filter(x => !x.abs.endsWith('slot.sav')) })
      for (const x of job.files) if (x.abs.endsWith('slot.sav')) r.errors[x.i] = 'EBUSY'
      return r
    }
    const p3 = await vault.snapshotAsync(held, [hold], 'after-play')
    const kept = p3.id && vault.readSnapshotFor(held, p3.id).files.find(f => f.p === 'slot.sav')
    check('a held save keeps its last copy in the backup', !!kept, JSON.stringify(p3))
    const refused = await vault.restore(held, p3.id).then(() => null, e => e.message)
    check('no restore over a save that could not be backed up first', !!refused && read(path.join(hold, 'slot.sav')) === 'level 11!', String(refused))
    worker.storeInWorker = realStore
    check('and is backed up again at the next look', await vault.hasNewer(held, [hold]))

    // Google Drive is there for the day the backup drive dies: an empty, new or damaged backup
    // folder must never empty it.
    const { createFakeDrive, install } = require('./fake-drive')
    const drive = createFakeDrive(), undo = install(drive)
    const googleDrive = require(path.join(root, 'services', 'googleDrive.js'))
    store.gdrive_token = 'raw:' + Buffer.from('{"refresh_token":"fake"}').toString('base64')
    await googleDrive.sync()
    const had = drive.names().filter(n => n.startsWith('Saves/Held Save/'))
    check('Drive has the backups', had.length >= 4, had.join())
    const aside = saves + ' (dead drive)'
    fs.renameSync(saves, aside)
    fs.mkdirSync(saves)
    await googleDrive.sync()
    check('an emptied backup folder does not empty Drive', had.every(n => drive.names().includes(n)), drive.names().join())
    await vault.snapshotAsync(held, [hold], 'after-play')
    await googleDrive.sync()
    check('nor does a new backup after it', had.every(n => drive.names().includes(n)))
    fs.rmSync(saves, { recursive: true, force: true })
    fs.renameSync(aside, saves)
    fs.writeFileSync(pointFile('Held Save', p3.id), 'damaged')
    await googleDrive.sync()
    check('nor a damaged restore point', had.every(n => drive.names().includes(n)))
    const first = vault.listSnapshots(held).find(s => s.id !== p3.id)
    await vault.removeAsync(held, first.id)
    await googleDrive.sync()
    check('a backup deleted in KoZo still leaves Drive', !drive.names().includes('Saves/Held Save/vault/snapshots/' + first.id + '.json'))
    // Every backup of one game deleted on purpose: here, in the second copy and on Drive.
    store.backup_copy_dir = path.join(tmp, 'not plugged in')
    const stop = await vault.removeAll(held).then(() => null, e => e.message)
    check('deleting all waits for a second copy that is not there', !!stop && exists(saves, 'Held Save', 'vault', 'blobs'), String(stop))
    const second = path.join(tmp, 'second', 'KoZo Backup')
    fs.mkdirSync(second, { recursive: true })
    store.backup_copy_dir = second
    await vault.syncMirror()
    const others = drive.names().filter(n => n.startsWith('Saves/') && !n.startsWith('Saves/Held Save/'))
    const inSecond = exists(second, 'Saves', 'Held Save', 'vault')
    await vault.removeAll(held)
    await vault.syncMirror()
    await googleDrive.sync()
    check('deleting all of one game takes it off this PC, the second copy and Drive', inSecond && !exists(saves, 'Held Save') && !exists(second, 'Saves', 'Held Save') && !drive.names().some(n => n.startsWith('Saves/Held Save/')), drive.names().join())
    check('and nothing of another game, nor the save itself', others.length > 0 && others.every(n => drive.names().includes(n)) && exists(hold, 'slot.sav'))
    await vault.snapshotAsync(held, [hold], 'manual')
    await googleDrive.sync(); await googleDrive.sync()
    check('a backup made after that goes up and stays', drive.names().some(n => n.startsWith('Saves/Held Save/vault/snapshots/')))

    // Put on Drive by an earlier install: this one's own list of what it uploaded is empty. What
    // the player deletes by hand goes all the same (it stayed on Drive).
    const forget = () => { for (const f of fs.readdirSync(path.join(tmp, 'userData'))) if (/^drive-state/.test(f)) fs.rmSync(path.join(tmp, 'userData', f)) }
    const pt = (id) => 'Saves/Held Save/vault/snapshots/' + id + '.json'
    write(path.join(hold, 'slot.sav'), 'one more'); await vault.snapshotAsync(held, [hold], 'manual'); await googleDrive.sync()
    const [newest, older] = vault.listSnapshots(held)
    forget()
    await vault.removeAsync(held, older.id); await googleDrive.sync()
    check('one backup an earlier install put on Drive leaves it when deleted', !drive.names().includes(pt(older.id)) && drive.names().includes(pt(newest.id)), drive.names().join())
    forget()
    await vault.removeAll(held); await googleDrive.sync()
    check('and so do all of a game', !drive.names().some(n => n.startsWith('Saves/Held Save/')) && others.every(n => drive.names().includes(n)), drive.names().join())
    // Thinned out here, put on Drive by an earlier install: it stays there, and isn't offered back.
    write(path.join(hold, 'slot.sav'), 'thin a'); await vault.snapshotAsync(held, [hold], 'manual')
    write(path.join(hold, 'slot.sav'), 'thin b'); await vault.snapshotAsync(held, [hold], 'manual'); await googleDrive.sync()
    const old = vault.listSnapshots(held).at(-1)
    forget()
    fs.rmSync(pointFile('Held Save', old.id)); googleDrive.noteDeleted('Held Save/vault/snapshots/' + old.id + '.json')
    const heldOffer = async () => (await googleDrive.whatIsThere()).saves.items.some(i => i.name === 'Held Save')
    const pendingOffer = await heldOffer()
    await googleDrive.sync(); await googleDrive.sync()
    check('an old backup KoZo thinned out here is not offered back', drive.names().includes(pt(old.id)) && !pendingOffer && !(await heldOffer()))
    undo()
    store.gdrive_token = ''
    store.backup_copy_dir = copyDir

    // The game moved to another folder, with its saves in it: they come back to the new one.
    const oldAt = path.join(tmp, 'games', 'common', 'Moved Game'), newAt = path.join(tmp, 'drive2', 'common', 'Moved Game')
    write(path.join(oldAt, 'Saves', 'slot.sav'), 'before the move')
    const before = await vault.snapshotAsync({ id: 9204, name: 'Moved Game', install_path: oldAt }, [path.join(oldAt, 'Saves')], 'manual')
    fs.mkdirSync(path.dirname(newAt), { recursive: true }); fs.renameSync(oldAt, newAt)
    write(path.join(newAt, 'Saves', 'slot.sav'), 'after the move')
    const movedGame = { id: 9204, name: 'Moved Game', install_path: newAt, moved_from: JSON.stringify([oldAt]), save_paths: JSON.stringify([path.join(oldAt, 'Saves')]) }
    check('a moved game: the folder KoZo backs up is the new one', require(path.join(root, 'services', 'autoSaveBackup.js')).getSavePaths(movedGame).join() === path.join(newAt, 'Saves'))
    await vault.restore(movedGame, before.id)
    check('a moved game: a restore goes to the new folder, not the old', read(path.join(newAt, 'Saves', 'slot.sav')) === 'before the move' && !exists(oldAt))

    // Loose saves beside the game itself: those files, never the whole game.
    const g = path.join(tmp, 'games', 'Loose Game')
    for (const n of ['a.sav', 'b.sav', 'c.sav', 'game.dat']) write(path.join(g, n), n)
    for (const n of ['1.sav', '2.sav', '3.sav']) write(path.join(tmp, 'games', 'Loose Game', 'slots', n), n)
    write(path.join(tmp, 'userData', 'save-manifest.json'), JSON.stringify({ games: [{ n: 'Loose Game', s: [], i: [], f: ['<base>/*.sav', '<base>/slots/*.sav'] }] }))
    const manifest = require(path.join(root, 'services', 'saveManifest.js'))
    manifest.dropMemory()
    const got = manifest.pathsFor({ id: 9203, name: 'Loose Game', install_path: g }).map(x => path.relative(g, x.path)).sort().join()
    check('loose saves beside the game are backed up without the game', got === 'a.sav,b.sav,c.sav,slots', got)
  }

  console.log('\nFinding cloud folders')
  const fakeHome = path.join(tmp, 'home')
  const appData = path.join(tmp, 'appdata')
  const movedDropbox = path.join(tmp, 'D-drive', 'My Dropbox')
  fs.mkdirSync(movedDropbox, { recursive: true })
  write(path.join(appData, 'Dropbox', 'info.json'), JSON.stringify({ personal: { path: movedDropbox } }))
  for (const d of ['OneDrive', 'OneDrive - Work', 'My Drive', 'MEGAsync', 'iCloudDrive']) fs.mkdirSync(path.join(fakeHome, d), { recursive: true })
  const found = await detect({ home: fakeHome, env: { APPDATA: appData, OneDrive: path.join(fakeHome, 'OneDrive') } })
  const byId = Object.fromEntries(found.map(f => [f.id, f.path]))
  check('Google Drive', byId.google === path.join(fakeHome, 'My Drive'), byId.google)
  check('Dropbox, at the place it recorded', byId.dropbox === movedDropbox, byId.dropbox)
  check('MEGA', byId.mega === path.join(fakeHome, 'MEGAsync'), byId.mega)
  check('iCloud', byId.icloud === path.join(fakeHome, 'iCloudDrive'), byId.icloud)
  check('never OneDrive', !found.some(f => /onedrive/i.test(f.path) || /onedrive/i.test(f.name)), JSON.stringify(found))
  const none = await detect({ home: path.join(tmp, 'no-home'), env: {} })
  check('nothing installed finds nothing', none.filter(f => f.id !== 'google').length === 0, JSON.stringify(none))

  console.log(`\n${passed} passed, ${failed} failed`)
  try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(1) })
