'use strict'

// Standalone tests for the crack-achievement parsers — the core of KoZo's
// tracking pipeline — runnable in plain Node with no Electron:
//
//   node scripts/test-parsers.js
//
// Covers: Goldberg JSON, CODEX/EMPRESS/RUNE/ALI213/SSE INI variants, the SSE
// binary format, and the candidate-path builder (incl. unzipped-game paths).
// Exits 1 if anything fails. The in-app equivalent (Settings → About →
// "Test achievement tracking") exercises the same code end-to-end with a real
// scan + DB write + overlay toast.

const path = require('path')

// crackWatcher requires ../logger, which dereferences Electron's `app` when a
// log is written — stub it in the require cache BEFORE loading the module.
const loggerPath = require.resolve(path.join(__dirname, '..', 'electron', 'logger.js'))
require.cache[loggerPath] = {
  id: loggerPath, filename: loggerPath, loaded: true,
  exports: { info() {}, warn() {}, error() {}, debug() {} },
}

const cw = require(path.join(__dirname, '..', 'electron', 'services', 'crackWatcher.js'))
const { tempDir } = require('./lib/tempDir')

// Independent reference CRC-32 (IEEE 802.3) so the test doesn't share the
// implementation under test. Sanity-checked against the standard test vector.
function refCrc32(str) {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c
  }
  const bytes = Buffer.from(str, 'utf8')
  let crc = -1
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ table[(crc ^ bytes[i]) & 0xFF]
  return (crc ^ -1) >>> 0
}

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  PASS  ${name}`) }
  else { fail++; console.error(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}

// ── parseGoldbergJson ─────────────────────────────────────────────────────────
console.log('\nparseGoldbergJson')
{
  const r = cw.parseGoldbergJson(JSON.stringify({
    ACH_A: { earned: true, earned_time: 1700000000 },
    ACH_B: { earned: '1', earned_time: 1700000001 },
    ACH_C: { earned: 1 },
    ACH_D: { earned: false, earned_time: 1700000002 },
  }))
  check('bool true earned', r.some(u => u.name === 'ACH_A' && u.unlocktime === 1700000000))
  check('string "1" earned', r.some(u => u.name === 'ACH_B'))
  check('number 1 earned, missing time → 0', r.some(u => u.name === 'ACH_C' && u.unlocktime === 0))
  check('earned:false excluded', !r.some(u => u.name === 'ACH_D'))
  check('exactly 3 unlocks', r.length === 3, `got ${r.length}`)
  check('malformed JSON → []', cw.parseGoldbergJson('{oops').length === 0)
  check('a file that starts with a BOM still reads', cw.parseGoldbergJson('\uFEFF' + JSON.stringify({ ACH_A: { earned: 'true', earned_time: 5 } })).length === 1)
  // Emulator files in any text encoding Windows tools write.
  const ini = '[ACH_A]\r\nAchieved=1\r\nUnlockTime=1700000000\r\n'
  const le = Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(ini, 'utf16le')])
  const be = Buffer.from(le); be[0] = 0xFE; be[1] = 0xFF; be.subarray(2).swap16()
  check('text: UTF-16 with a mark, both byte orders', cw.decodeText(le) === ini && cw.decodeText(be) === ini)
  check('text: UTF-16 with no mark, and UTF-8 with or without a BOM', cw.decodeText(Buffer.from(ini, 'utf16le')) === ini &&
    cw.decodeText(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(ini)])) === ini && cw.decodeText(Buffer.from(ini)) === ini)
  check('text: a UTF-16 INI gives its unlock', cw.parseCodexIni(cw.decodeText(le)).some(u => u.name === 'ACH_A' && u.unlocktime === 1700000000))
  // Goldberg / GSE told by its own settings where to save.
  const gb = (o, dir) => cw.goldbergSaveBases(o, dir, 'C:\\Users\\X\\AppData\\Roaming')
  check('saves: GSE saves_folder_name is a folder in AppData', gb({ userIni: '[user::saves]\r\nsaves_folder_name=My Saves\r\n' }, 'D:\\G').join() === 'C:\\Users\\X\\AppData\\Roaming\\My Saves')
  check('saves: GSE local_save_path is beside the game', gb({ userIni: '[user::saves]\nlocal_save_path=./saves\n' }, 'D:\\G').join() === 'D:\\G\\saves')
  check('saves: a commented-out setting is ignored', gb({ userIni: '# local_save_path=./x\n#saves_folder_name=Y\n' }, 'D:\\G').length === 0)
  check('saves: classic local_save.txt, empty means SAVE', gb({ localSaveTxt: '' }, 'D:\\G').join() === 'D:\\G\\SAVE' && gb({ localSaveTxt: 'MySave\r\n' }, 'D:\\G').join() === 'D:\\G\\MySave')
  // On a pretend disk: a release group KoZo has no name for, and a game whose GSE settings move its saves.
  {
    const fsx = require('fs'), os = require('os')
    const tmp = tempDir('kozo-cw-')
    const mk = (rel, text = '') => { const f = path.join(tmp, rel); fsx.mkdirSync(path.dirname(f), { recursive: true }); fsx.writeFileSync(f, text); return f }
    mk('Public/Documents/Steam/NEWGROUP/777/achievements.ini', '[A]\nAchieved=1\n')
    mk('ProgramData/Steam/3DMGAME/777/stats/achievements.ini', '[A]\nAchieved=1\n')
    mk('ProgramData/Steam/777/achievements.ini', '')
    mk('Game/steam_settings/configs.user.ini', '[user::saves]\nlocal_save_path=./mysaves\n')
    mk('AppData/Steam/RUNE/777/achievements.ini', '[A]\nAchieved=1\n')
    // GSE's Steam-format file alone, its JSON turned off, and names only in the game's own settings.
    const kv = require('../electron/services/binaryKV')
    const gse = mk('AppData/GSE Saves/777/UserGameStats_123_777.bin', kv.encodeBinaryKV({ cache: { crc: 0, PendingChanges: 1, 2: { data: 0b101, pendingbits: 0b101, AchievementTimes: { 0: 1766000000, 2: 1766000060 } }, 5: { data: 7 } } }))
    mk('AppData/GSE Saves/777/UserGameStats_123_888.bin', 'another game')
    mk('Game/steam_settings/UserGameStatsSchema_777.bin', kv.encodeBinaryKV({ 777: { stats: { 2: { type: 'ACHIEVEMENTS', bits: { 0: { name: 'ACH_A', bit: 0 }, 1: { name: 'ACH_B', bit: 1 }, 2: { name: 'ACH_C', bit: 2 } } } } } }))
    const env = { PUBLIC: process.env.PUBLIC, PROGRAMDATA: process.env.PROGRAMDATA, APPDATA: process.env.APPDATA }
    process.env.PUBLIC = path.join(tmp, 'Public'); process.env.PROGRAMDATA = path.join(tmp, 'ProgramData'); process.env.APPDATA = path.join(tmp, 'AppData')
    let paths = [], fromBin = [], ownList = null, found = []
    try {
      const cands = cw.buildCandidates({ steam_app_id: 777, install_path: path.join(tmp, 'Game') })
      paths = cands.map(c => c.path.toLowerCase())
      found = cands.filter(c => c.parse === 'gse-bin').map(c => path.basename(c.path))
      fromBin = cw.readGseBin(gse, path.join(tmp, 'Game'))
      ownList = cw.inspectGoldberg(path.join(tmp, 'Game'))
    } finally {
      process.env.PUBLIC = env.PUBLIC; process.env.PROGRAMDATA = env.PROGRAMDATA; process.env.APPDATA = env.APPDATA
      fsx.rmSync(tmp, { recursive: true, force: true })
    }
    const has = (rel) => paths.includes(path.join(tmp, rel).toLowerCase())
    check("GSE's Steam-format file is found, only this game's", found.join() === 'UserGameStats_123_777.bin', found.join())
    check('GSE: its unlocks, named by the schema beside the emulator', fromBin.map(u => `${u.name}:${u.unlocktime}`).join() === 'ACH_A:1766000000,ACH_C:1766000060', JSON.stringify(fromBin))
    check('GSE: with its own schema there, KoZo writes no list of its own', ownList?.hasAchList === true, JSON.stringify(ownList))
    check("emulators: SKIDROW's SteamEmu folder, SmartSteamEmu's User folder, RLE, EA", [/skidrow.777.steamemu.userstats.achiev\.ini$/, /smartsteamemu.777.user.achievements\.ini$/, /smartsteamemu.777.user.stats\.bin$/, /rle.777.achievements\.ini$/, /achievement_watcher.777.achievements\.ini$/].every(re => paths.some(p => re.test(p))))
    check('emulators: any release group under Public Documents\\Steam', has('Public/Documents/Steam/NEWGROUP/777/achievements.ini'))
    check('emulators: any group under ProgramData\\Steam, its stats folder too', has('ProgramData/Steam/3DMGAME/777/stats/achievements.ini'))
    check('emulators: an app id folder is not taken for a group', !paths.some(p => p.includes(path.join('steam', '777', '777').toLowerCase())))
    check('emulators: GSE local_save_path from the game\'s own settings', has('Game/mysaves/777/achievements.json'))
    check('emulators: every path once', new Set(paths).size === paths.length)
    // Achievement Watcher Next's save roots (emuSaveRoots.js), read 2026-12-22.
    check('emulators: RUNE under AppData\\Steam too', has('AppData/Steam/RUNE/777/achievements.ini'))
    check("emulators: RLD!'s achiev.ini", has('Public/Documents/Steam/NEWGROUP/777/achiev.ini'))
    check('emulators: EMPRESS achievements.json, with and without the app id in front', has('Public/Documents/EMPRESS/777/remote/777/achievements.json') && has('AppData/EMPRESS/remote/777/achievements.json'))
    check('emulators: online-fix achievements.ini in its own folder', has('Public/Documents/OnlineFix/777/achievements.ini'))
    check('emulators: RAZOR1911', has('AppData/.1911/777/achievement'))
  }
  // Unlocks written without a flag (Achievement Watcher Next, emuSave.js normalizeSaveEntry).
  const done = cw.parseCodexIni('[ACH_P]\nCurProgress=10\nMaxProgress=10\nUnlockTime=1700000300\n[ACH_Q]\nCurProgress=4\nMaxProgress=10\n')
  check('a counter at its target with no flag is unlocked (Gears 5, Death Stranding 2)', done.length === 1 && done[0].name === 'ACH_P' && done[0].unlocktime === 1700000300, JSON.stringify(done))
  check('an explicit Achieved=0 still wins over a full counter', !cw.parseCodexIni('[ACH_P]\nAchieved=0\nCurProgress=10\nMaxProgress=10\n').length)
  const timed = cw.parseCodexIni('[ACH_T]\nUnlockTime=1700000400\n[ACH_Z]\nUnlockTime=0\n')
  check('a time and no state key is the unlock (RLD! without State, Steamworks Fix)', timed.length === 1 && timed[0].name === 'ACH_T', JSON.stringify(timed))
  const kv2 = require('../electron/services/binaryKV')
  const bin = kv2.encodeBinaryKV({ cache: { 3: { data: 1 | (1 << 31), AchievementTimes: { 31: 1766000000 } } } })
  const viaList = cw.gseBinUnlocks(bin, { list: [{ name: 'L_0', _group: '3', _bit: '0' }, { name: 'L_31', _group: 3, _bit: 31 }, { name: 'L_1', _group: '3', _bit: '1' }, { name: 'plain' }] })
  check('GSE: names from the emulator\'s list, the last bit too, no time is 0', viaList.map(u => `${u.name}:${u.unlocktime}`).join() === 'L_0:0,L_31:1766000000', JSON.stringify(viaList))
  check('GSE: a half-written file or no names gives nothing, never a guess', !cw.gseBinUnlocks(bin.subarray(0, 20), { list: [{ name: 'L_0', _group: '3', _bit: '0' }] }).length && !cw.gseBinUnlocks(bin).length)
  check('GSE: a change to that file is read, Steam\'s schema is not', cw.parserForFile('C:\\x\\UserGameStats_1_2.bin') === 'gse-bin' && cw.parserForFile('C:\\x\\UserGameStatsSchema_2.bin') === null)
  const tu = cw.parseCodexIni('[ACH_O]\nAchieved=true\nTimeUnlocked=1766000000\n')
  check('OnlineFix: TimeUnlocked is the time', tu[0]?.unlocktime === 1766000000, JSON.stringify(tu))
  const razor = cw.parseRazorText('ACH_A 1 1700000500\r\nACH_B 0 0\nnot a line\n')
  check('RAZOR1911: "<name> <0|1> <time>" lines', razor.length === 1 && razor[0].name === 'ACH_A' && razor[0].unlocktime === 1700000500, JSON.stringify(razor))
}

// ── parseCodexIni ─────────────────────────────────────────────────────────────
console.log('\nparseCodexIni')
{
  const codex = '[ACH_ONE]\nAchieved=1\nUnlockTime=1700000123\n\n[ACH_TWO]\nAchieved=0\n'
  const r1 = cw.parseCodexIni(codex)
  check('CODEX Achieved=1 with time', r1.length === 1 && r1[0].name === 'ACH_ONE' && r1[0].unlocktime === 1700000123)
  check('CODEX Achieved=0 excluded', !r1.some(u => u.name === 'ACH_TWO'))

  const sse = '[ACH_SSE]\nHaveAchieved=1\nHaveAchievedTime=1700000456\n'
  const r2 = cw.parseCodexIni(sse)
  check('SSE-INI HaveAchieved=1', r2.length === 1 && r2[0].unlocktime === 1700000456)

  const empress = '[ACH_EMP]\nearned=1\n'
  check('EMPRESS earned=1', cw.parseCodexIni(empress).length === 1)

  const rune = '[ACH_RUNE]\nCurProgress=1\n'
  check('RUNE CurProgress=1', cw.parseCodexIni(rune).length === 1)

  const ali = '[ACH_ALI]\nState=0101\nTime=1700000789\n'
  const r3 = cw.parseCodexIni(ali)
  check('ALI213 State=0101 + Time', r3.length === 1 && r3[0].unlocktime === 1700000789)

  const skid = '[ACH_SKID]\nUnlocked=1\n'
  check('SKIDROW Unlocked=1', cw.parseCodexIni(skid).length === 1)

  const meta = '[SteamAchievements]\nCount=5\n[Settings]\nLang=en\n[ACH_REAL]\nAchieved=1\n'
  const r4 = cw.parseCodexIni(meta)
  check('meta sections skipped', r4.length === 1 && r4[0].name === 'ACH_REAL')

  // online-fix: boolean-word value + `timestamp=` key (real captured sample —
  // NOT `Achieved=1`/`UnlockTime=`, which is why it silently read as 0 unlocks
  // before this was added).
  const onlinefix = '[TROPHY_10]\nachieved=true\ntimestamp=1782324898\n\n[TROPHY_1]\nachieved=false\n'
  const r5 = cw.parseCodexIni(onlinefix)
  check('online-fix achieved=true + timestamp=', r5.length === 1 && r5[0].name === 'TROPHY_10' && r5[0].unlocktime === 1782324898)
  check('online-fix achieved=false excluded', !r5.some(u => u.name === 'TROPHY_1'))

  // Explicit boolean key must decide ALONE — a progress counter whose value
  // merely starts with "1" (CurProgress=12) must never fabricate an unlock.
  const progress = '[ACH_KILL_100]\nAchieved=0\nCurProgress=12\n\n[ACH_BIG]\nCurProgress=150\n'
  const r6 = cw.parseCodexIni(progress)
  check('Achieved=0 + CurProgress=12 excluded', !r6.some(u => u.name === 'ACH_KILL_100'))
  check('bare CurProgress=150 excluded', !r6.some(u => u.name === 'ACH_BIG'))

  // Trailing content after the value across a whitespace boundary is tolerated
  // (hand-edited "; comment"); a longer VALUE is never split ("Achieved=10" ≠ "1").
  const trail = '[ACH_T1]\nAchieved=1 ; comment\n\n[ACH_T2]\nAchieved=10\n\n[ACH_T3]\nState=0101 (done)\n\n[ACH_T4]\nState=01011\n'
  const r7 = cw.parseCodexIni(trail)
  check('trailing comment after Achieved=1 accepted', r7.some(u => u.name === 'ACH_T1'))
  check('Achieved=10 excluded (value is "10", not "1")', !r7.some(u => u.name === 'ACH_T2'))
  check('State=0101 with trailing note accepted', r7.some(u => u.name === 'ACH_T3'))
  check('State=01011 excluded', !r7.some(u => u.name === 'ACH_T4'))

  check('empty text → []', cw.parseCodexIni('').length === 0)

  // RUNE's own layout (a player's real file, AnotherSava/achievement-overlay issue 11): a section
  // per unlock plus the [SteamAchievements] index.
  const runeReal = '[SteamAchievements]\r\n00000=CarStorage\r\nCount=1\r\n\r\n[CarStorage]\r\nAchieved=1\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=1710018873\r\n'
  const r8 = cw.parseCodexIni(runeReal)
  check('RUNE: a real file gives its unlock and time', r8.length === 1 && r8[0].name === 'CarStorage' && r8[0].unlocktime === 1710018873, JSON.stringify(r8))

  // Layouts with one line per achievement, which read as 0 unlocks before.
  const hoodlum = '[Achievements]\nACH_A=1\nACH_B=0\nCount=1\n[AchievementsUnlockTimes]\nACH_A=1700000100\n'
  const r9 = cw.parseCodexIni(hoodlum)
  check('Hoodlum: [Achievements] NAME=1 with its time', r9.length === 1 && r9[0].name === 'ACH_A' && r9[0].unlocktime === 1700000100, JSON.stringify(r9))
  const skidList = '[Achievements]\nACH_S=1@0@1700000200\nACH_T=0@0@0\n'
  const r10 = cw.parseCodexIni(skidList)
  check('SKIDROW: NAME=1@x@time', r10.length === 1 && r10[0].name === 'ACH_S' && r10[0].unlocktime === 1700000200, JSON.stringify(r10))
  const eos = '[Achievements]\nTROPHY_1 = unlocked\n'
  check("RUNE's Epic build: NAME = unlocked", cw.parseCodexIni(eos).some(u => u.name === 'TROPHY_1'))
  const tdm = '[State]\nACH_X=0101\nACH_Y=0000\n[Time]\nACH_X=64656565\n'
  const r11 = cw.parseCodexIni(tdm)
  check('3DM: [State] 0101 with a little-endian hex time', r11.length === 1 && r11[0].name === 'ACH_X' && r11[0].unlocktime === 0x65656564, JSON.stringify(r11))
  const rld = '[Steam]\nAppID=123\n[ACH_R]\nState=01000000\nTime=64656565\n[ACH_L]\nState=00000000\nTime=00000000\n'
  const r12 = cw.parseCodexIni(rld)
  check('RLD!: State=01000000 unlocked, hex time, [Steam] not an achievement', r12.length === 1 && r12[0].name === 'ACH_R' && r12[0].unlocktime === 0x65656564, JSON.stringify(r12))
  check('a list never turns Count into an achievement', !cw.parseCodexIni('[Achievements]\nCount=1\n').length)
}

// ── What an emulator file holds (Check achievements) ──────────────────────────
console.log('\nemulator file kinds')
{
  const runeEmpty = '[SteamAchievements]\r\nCount=0\r\n'
  check('RUNE before its first unlock: empty', cw.holdsNoEntries(runeEmpty) && cw.fileKind({ text: runeEmpty, parse: cw.parseCodexIni, path: 'C:\\x\\achievements.ini', empty: true }) === 'empty')
  // The player's report: achievements.ini empty, stats.ini written by the game, and KoZo said
  // "KoZo can't read this emulator's achievement file yet". A stats file is not an achievement file.
  const stats = '[SteamStats]\r\n00000=STAT_KILLS\r\nCount=1\r\n[STAT_KILLS]\r\nValue=1520\r\n'
  check("RUNE's stats.ini is a stats file, not a format KoZo can't read", cw.fileKind({ text: stats, parse: cw.parseCodexIni, path: 'C:\\Users\\Public\\Documents\\Steam\\RUNE\\2172010\\stats.ini', empty: cw.holdsNoEntries(stats) }) === 'stats')
  const locked = '[ACH_A]\nAchieved=0\nCurProgress=0\nMaxProgress=0\nUnlockTime=0\n[SteamAchievements]\n00000=ACH_A\nCount=1\n'
  check('a list with every achievement locked: locked', cw.fileKind({ text: locked, parse: cw.parseCodexIni, path: 'a.ini' }) === 'locked' && cw.iniAchievementRecords(locked) === 1)
  check('something KoZo does not know: unknown', cw.fileKind({ text: 'garbage=1\nmore', parse: cw.parseCodexIni, path: 'achievements.ini' }) === 'unknown')
  check('Goldberg JSON with every one locked: locked', cw.fileKind({ text: '{"A":{"earned":false,"earned_time":0}}', parse: cw.parseGoldbergJson, path: 'achievements.json' }) === 'locked')

  // Filling in RUNE's empty list (Achievement-Watcher-Next issue 246): RUNE's own layout, all
  // locked, the index and Count; never over a file that holds entries already.
  const filled = cw.runeListPlan(runeEmpty, ['00_ALL_MASTER', '01_URAKAZE', '01_URAKAZE', 'bad]name'])?.text
  check('RUNE fill: one locked section per achievement', /\[00_ALL_MASTER\]\r\nAchieved=0\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=0/.test(filled || '') && (filled.match(/^\[01_URAKAZE\]/gm) || []).length === 1, filled)
  check('RUNE fill: the index and the count', /\[SteamAchievements\]\r\n00000=00_ALL_MASTER\r\n00001=01_URAKAZE\r\nCount=2/.test(filled || ''), filled)
  check('RUNE fill: a name that would break the file is left out', !/bad\]name/.test(filled || ''))
  check('RUNE fill: reads back as 0 unlocks, 2 locked records', cw.parseCodexIni(filled).length === 0 && cw.iniAchievementRecords(filled) === 2)
  check('RUNE fill: an unlock RUNE writes into it later is read', cw.parseCodexIni(filled.replace('[01_URAKAZE]\r\nAchieved=0\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=0', '[01_URAKAZE]\r\nAchieved=1\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=1766000000')).some(u => u.name === '01_URAKAZE' && u.unlocktime === 1766000000))
  check('RUNE fill: a full list is left alone', cw.runeListPlan('[ACH_A]\nAchieved=1\n', ['ACH_A']) === null && cw.runeListPlan(filled, ['00_ALL_MASTER', '01_URAKAZE']) === null)
  check('RUNE fill: nothing without the list', cw.runeListPlan(runeEmpty, []) === null)
  // A list that holds only some of them: what it holds stays, the rest is added.
  const partly = cw.runeListPlan('[ach_b]\r\nAchieved=1\r\nCurProgress=0\r\nMaxProgress=0\r\nUnlockTime=1766000000\r\n\r\n[SteamAchievements]\r\n00000=ach_b\r\nCount=1\r\n', ['ACH_A', 'ACH_B', 'ACH_C'])
  check('RUNE fill: a partly filled list gets the missing ones, the unlock stays', partly?.added === 2 && JSON.stringify(cw.parseCodexIni(partly.text)) === JSON.stringify([{ name: 'ach_b', unlocktime: 1766000000 }]), partly?.text)
  check('RUNE fill: the index is in the game\'s order, one list, the kept spelling', /00000=ACH_A\r\n00001=ach_b\r\n00002=ACH_C\r\nCount=3/.test(partly?.text || '') && (partly.text.match(/\[SteamAchievements\]/g) || []).length === 1, partly?.text)
  check('RUNE fill: another game\'s file is never touched', cw.runeListPlan('[OTHER]\nAchieved=1\n', ['ACH_A']) === null)

  // Formats added from the review on 2026-12-26.
  const names = (list) => list.map(u => `${u.name}:${u.unlocktime}`).join()
  check('RLD!: ten hex digits', names(cw.parseCodexIni('[A]\nState=0100000000\nTime=80E1435F00\n[B]\nState=0000000000\nTime=0000000000\n')) === `A:${0x5F43E180}`, names(cw.parseCodexIni('[A]\nState=0100000000\nTime=80E1435F00\n[B]\nState=0000000000\nTime=0000000000\n')))
  check('ten plain digits are a date, not hex', names(cw.parseCodexIni('[A]\nAchieved=1\nUnlockTime=1766000000\n')) === 'A:1766000000')
  check('a decimal counter past its target is unlocked, below it is not', names(cw.parseCodexIni('[A]\nCurProgress=80.43\nMaxProgress=80\n[B]\nCurProgress=79.9\nMaxProgress=80\n')).startsWith('A:') && cw.parseCodexIni('[B]\nCurProgress=79.9\nMaxProgress=80\n').length === 0)
  check('SKIDROW achieve.dat', cw.parseCodexIni('[ACHIEVE_DATA]\nACH_ONE=1\nACH_TWO=0\n').map(u => u.name).join() === 'ACH_ONE')
  check('SteamFix: a section with only a time', names(cw.parseCodexIni('[ACH_ONE]\ntime=1766000000\n')) === 'ACH_ONE:1766000000')
  const j = (o) => names(cw.parseGoldbergJson(JSON.stringify(o)))
  check('JSON: every name for unlocked and its time', j({ A: { Achieved: true, UnlockTime: 1766000000 }, B: { unlocked: 1, timestamp: 1766000001 }, C: { earned: false, earned_time: 0 } }) === 'A:1766000000,B:1766000001', j({ A: { Achieved: true, UnlockTime: 1766000000 }, B: { unlocked: 1, timestamp: 1766000001 }, C: { earned: false, earned_time: 0 } }))
  check('JSON: a list of achievements', j([{ name: 'A', earned: true, earned_time: 1766000000 }, { name: 'B', earned: false }]) === 'A:1766000000')
  check('times: seconds, milliseconds, cut short, nonsense', cw.unixSeconds(1766000000) === 1766000000 && cw.unixSeconds(1766000000123) === 1766000000 && cw.unixSeconds(1766000) === 1766000000 && [0, -5, NaN, 12, 9e11, 9e20].every(v => cw.unixSeconds(v) === 0))
  check('a changed file finds its reader by name', ['user_stats.ini', 'achievement', 'achievements.bin', 'achieve.dat', 'achievements.json', 'achievements.ini'].every(n => typeof cw.parserForFile('C:\\x\\' + n) === 'function' || typeof cw.parserForFile(n) === 'function'))
}

// ── parseSseBinary ────────────────────────────────────────────────────────────
console.log('\nparseSseBinary')
{
  check('reference CRC32 matches the standard test vector',
    refCrc32('123456789') === 0xCBF43926,
    `got 0x${refCrc32('123456789').toString(16)}`)

  // Build a synthetic stats.bin: header int32LE count, then 24-byte chunks:
  // [0..3]=CRC32(apiname) reversed-byte order, [8..11]=unlocktime, [20..23]=value
  function chunkFor(name, unlocktime, value) {
    const buf = Buffer.alloc(24)
    const crcHex = refCrc32(name).toString(16).padStart(8, '0')
    // parser does chunk.slice(0,4).reverse().toString('hex') → must equal crcHex
    const bytes = Buffer.from(crcHex, 'hex')   // big-endian bytes of the crc
    bytes.reverse().copy(buf, 0)               // store reversed so reverse() restores
    buf.writeInt32LE(unlocktime, 8)
    buf.writeInt32LE(value, 20)
    return buf
  }
  const names = ['ACH_BIN_ONE', 'ACH_BIN_TWO', 'ACH_STAT']
  const body = Buffer.concat([
    chunkFor('ACH_BIN_ONE', 1700000111, 1),   // unlocked achievement
    chunkFor('ACH_BIN_TWO', 0, 0),            // locked achievement
    chunkFor('ACH_STAT', 0, 99),              // stat entry — must be skipped
  ])
  const header = Buffer.alloc(4)
  header.writeInt32LE(3, 0)
  const bin = Buffer.concat([header, body])

  const r = cw.parseSseBinary(bin, names)
  check('unlocked entry matched via CRC32', r.length === 1 && r[0].name === 'ACH_BIN_ONE' && r[0].unlocktime === 1700000111)
  check('locked + stat entries excluded', !r.some(u => u.name !== 'ACH_BIN_ONE'))
  check('garbage buffer → []', cw.parseSseBinary(Buffer.from('nonsense'), names).length === 0)
  check('wrong count sanity check → []', cw.parseSseBinary(Buffer.concat([header, body.slice(0, 24)]), names).length === 0)
}

// ── buildCandidates ───────────────────────────────────────────────────────────
console.log('\nbuildCandidates')
{
  const cands = cw.buildCandidates({ steam_app_id: 480, install_path: 'C:\\FakeGame' })
  const paths = cands.map(c => c.path.toLowerCase())
  const has = frag => paths.some(p => p.includes(frag.toLowerCase()))
  check('Goldberg AppData path', has(path.join('Goldberg SteamEmu Saves', '480', 'achievements.json')))
  // steam_settings\achievements.json is deliberately NOT a candidate: it is the
  // achievement DEFINITIONS file (the one "Enable achievement tracking" writes),
  // never a save file — treating it as one imported the whole list as unlocked.
  check('install-relative steam_settings excluded (definitions, not saves)', !has(path.join('C:\\FakeGame', 'steam_settings', 'achievements.json')))
  check('install-relative CODEX ini', has(path.join('C:\\FakeGame', 'achievements.ini')))
  check('CODEX/EMPRESS keyed by appid somewhere', has(path.join('480', 'achievements.ini')))
  check('SSE stats.bin candidate', has('stats.bin'))
  check('online-fix Stats\\Achievements.ini candidate', has(path.join('OnlineFix', '480', 'Stats', 'Achievements.ini')))

  // manual_appid fallback — the unzipped-game case with no steam_app_id
  const cands2 = cw.buildCandidates({ steam_app_id: null, manual_appid: 1234, install_path: 'C:\\FakeGame' })
  check('manual_appid keys emulator folders', cands2.some(c => c.path.includes('1234')))
}

// ── Launcher import (Epic / GOG / Xbox) ───────────────────────────────────────
// ── Level names: one for every level (the maker's ask), Mythic II and on past 60 ──
{
  const xpSvc = require(path.join(__dirname, '..', 'electron', 'services', 'xp.js'))
  const names = Array.from({ length: 60 }, (_, i) => xpSvc.tierForLevel(i + 1))
  check('levels: every level from 1 to 60 has its own name', new Set(names).size === 60, names.join(','))
  check('levels: the old names keep their levels', [[1, 'Rookie'], [3, 'Apprentice'], [7, 'Adept'], [12, 'Seasoned'], [18, 'Veteran'], [25, 'Master'], [40, 'Legend'], [45, 'Grandmaster'], [60, 'Mythic']].every(([l, n]) => xpSvc.tierForLevel(l) === n))
  check('levels: past 60 it counts on', xpSvc.tierForLevel(61) === 'Mythic II' && xpSvc.tierForLevel(64) === 'Mythic V' && xpSvc.tierForLevel(69) === 'Mythic X', [61, 64, 69].map(xpSvc.tierForLevel).join(','))
  const nx = xpSvc.nextTierInfo(40)
  check("levels: the next level's name", nx.level === 41 && nx.name === 'Myth-Forged', JSON.stringify(nx))
  check('levels: no long dashes in a name', !names.some(n => /[–—]/.test(n)))
  // What a session's XP was made of (the maker saw "+73 XP" for 23 minutes and asked "???").
  const base = { playtime: 20597, achievements: 9000, unlocks: 120, streak: 2100, streakDays: 42, finished: 2500, perfect: 300, hours: 900, firstHour: 1200, onPlan: 200 }
  const ff = xpSvc.gainParts(base, { ...base, playtime: 20620, firstHour: 1250 })
  check('xp parts: 23 minutes and a first hour say so, play first', JSON.stringify(ff) === JSON.stringify([{ key: 'play', xp: 23, label: 'for playing' }, { key: 'firstHour', xp: 50, label: 'first hour in this game' }]), JSON.stringify(ff))
  check('xp parts: they add up to the gain', ff.reduce((s, p) => s + p.xp, 0) === 73)
  const big = xpSvc.gainParts(base, { ...base, playtime: 20657, achievements: 9500, unlocks: 122, hours: 1000, streak: 2150, streakDays: 43 })
  check('xp parts: achievements counted, a 10-hour milestone named, the streak says its length',
    big.map(p => `${p.xp} ${p.label}`).join('|') === '60 for playing|500 for 2 achievements|100 10 hours in this game|50 longest streak now 43 days', big.map(p => `${p.xp} ${p.label}`).join('|'))
  check('xp parts: nothing to split without the parts from before', xpSvc.gainParts(null, base) === null)
  check('xp parts: no long dashes', !big.concat(ff).some(p => /[–—]/.test(p.label)))
}

// ── Looking for a new KoZo by itself (the maker had to press Check in Settings) ──
{
  const up = require(path.join(__dirname, '..', 'electron', 'services', 'appUpdater.js'))
  const MIN = 60 * 1000
  const now = 10_000_000
  const wn = (o) => { const p = up.whatsNewPlan({ seen: '1.16.4', current: '1.17.0', packaged: true, state: 'idle', ...o }); return `${p.record ? 'record' : '-'},${p.show ? 'show' : '-'}` }
  check("what's new: once after an update, never again for the same version", wn() === 'record,show' && wn({ seen: '1.17.0' }) === '-,-', wn())
  check("what's new: a fresh install only writes its version", wn({ seen: null }) === 'record,-')
  check("what's new: an older version never shows its notes as new", wn({ seen: '1.17.0', current: '1.16.4' }) === 'record,-')
  check("what's new: a copy run from the source leaves it alone", wn({ packaged: false }) === '-,-')
  check("what's new: not the old notes while a newer KoZo is coming", wn({ state: 'ready' }) === 'record,-' && wn({ state: 'downloading' }) === 'record,-')
  check('update: the first look always goes', up.shouldCheck({ now, lastAt: 0, state: 'idle', checking: false, gap: 20 * MIN }))
  check('update: opening the window looks again after 20 minutes, not sooner',
    up.shouldCheck({ now, lastAt: now - 21 * MIN, state: 'idle', checking: false, gap: 20 * MIN })
    && !up.shouldCheck({ now, lastAt: now - 5 * MIN, state: 'idle', checking: false, gap: 20 * MIN }))
  check('update: no second look while one runs', !up.shouldCheck({ now, lastAt: 0, state: 'idle', checking: true }))
  check('update: no look once a new version is downloading or ready',
    !up.shouldCheck({ now, lastAt: 0, state: 'downloading', checking: false }) && !up.shouldCheck({ now, lastAt: 0, state: 'ready', checking: false }))
  check('update: a download that failed is looked for again', up.shouldCheck({ now, lastAt: now - 2 * MIN, state: 'failed', checking: false, gap: 0 }))
  check('update: a failed look is tried again in 1, 5, then every 15 minutes',
    up.retryDelay(1) === MIN && up.retryDelay(2) === 5 * MIN && up.retryDelay(3) === 15 * MIN && up.retryDelay(9) === 15 * MIN,
    [1, 2, 3, 9].map(up.retryDelay).join(','))
}

const li = require(path.join(__dirname, '..', 'electron', 'services', 'launcherImport.js'))
console.log('\nlauncherImport')
{
  const epic = li.parseEpicManifest(JSON.stringify({
    DisplayName: 'Hades', InstallLocation: 'D:\\Epic Games\\Hades', LaunchExecutable: 'x64\\Hades.exe',
    AppName: 'Min', CatalogNamespace: 'ns1', CatalogItemId: 'item1', MainGameAppName: 'Min',
    AppCategories: ['public', 'games', 'applications'], bIsIncompleteInstall: false,
  }))
  check('Epic: name and folder', epic?.name === 'Hades' && epic.install_path === 'D:\\Epic Games\\Hades')
  check('Epic: watched exe is the basename', epic?.exe_name === 'Hades.exe')
  check('Epic: launcher URI', epic?.launch_uri === 'com.epicgames.launcher://apps/ns1%3Aitem1%3AMin?action=launch&silent=true', epic?.launch_uri)
  check('Epic: DLC skipped', li.parseEpicManifest({ DisplayName: 'Pack', InstallLocation: 'D:\\x', AppName: 'Dlc1', MainGameAppName: 'Min', AppCategories: ['addons'] }) === null)
  check('Epic: unfinished install skipped', li.parseEpicManifest({ DisplayName: 'A', InstallLocation: 'D:\\a', bIsIncompleteInstall: true }) === null)
  check('Epic: broken JSON is null, not a crash', li.parseEpicManifest('{nope') === null)

  const reg = [
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1207658924',
    '    gameID    REG_SZ    1207658924',
    '    gameName    REG_SZ    The Witcher: Enhanced Edition',
    '    exe    REG_SZ    C:\\GOG Games\\The Witcher\\System\\witcher.exe',
    '    path    REG_SZ    C:\\GOG Games\\The Witcher',
    '',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\WOW6432Node\\GOG.com\\Games\\1400000001',
    '    gameName    REG_SZ    Some DLC',
    '    path    REG_SZ    C:\\GOG Games\\The Witcher',
    '    dependsOn    REG_SZ    1207658924',
  ].join('\r\n')
  const gog = li.parseGogRegistry(reg)
  check('GOG: one game, DLC skipped', gog.length === 1, JSON.stringify(gog))
  check('GOG: name, folder, exe', gog[0]?.name === 'The Witcher: Enhanced Edition' && gog[0]?.install_path === 'C:\\GOG Games\\The Witcher' && gog[0]?.exe_name === 'witcher.exe')
  const info = li.parseGogInfo({ gameId: '1', rootGameId: '1', name: 'Gwent', playTasks: [{ isPrimary: true, path: 'bin\\Gwent.exe' }] }, 'C:\\GOG Games\\Gwent')
  check('GOG .info: primary play task', info?.exe_name === 'Gwent.exe' && info.install_path === 'C:\\GOG Games\\Gwent')

  const xbox = li.parseXboxPackage({
    name: 'Microsoft.Forza5', familyName: 'Microsoft.Forza5_8wekyb3d8bbwe', installLocation: 'C:\\XboxGames\\Forza\\Content',
    gameConfig: '<Game><ExecutableList><Executable Name="ForzaHorizon5.exe" Id="Game" /></ExecutableList><ShellVisuals DefaultDisplayName="Forza Horizon 5" /></Game>',
    appxManifest: '<Package><Applications><Application Id="Game" Executable="GameLaunchHelper.exe"/></Applications></Package>',
  })
  check('Xbox: name from MicrosoftGame.config', xbox?.name === 'Forza Horizon 5')
  check('Xbox: watched exe', xbox?.exe_name === 'ForzaHorizon5.exe')
  check('Xbox: shell:AppsFolder URI', xbox?.launch_uri === 'shell:AppsFolder\\Microsoft.Forza5_8wekyb3d8bbwe!Game', xbox?.launch_uri)
  const xbox2 = li.parseXboxPackage({
    name: 'Studio.CoolGame', familyName: 'Studio.CoolGame_abc', installLocation: 'C:\\x',
    gameConfig: '<Game><ShellVisuals DefaultDisplayName="ms-resource:Name" /></Game>',
    appxManifest: '<Package><Properties><DisplayName>Cool Game</DisplayName></Properties></Package>',
  })
  check('Xbox: ms-resource name falls back to the manifest', xbox2?.name === 'Cool Game')
}

// ── Pick for me ───────────────────────────────────────────────────────────────
// src/lib/upcomingPick.js is an ES module; load it as a plain function body.
console.log('\nupcoming top bar')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'upcomingPick.js'), 'utf8')
    .replace(/export (function|const)/g, '$1')
  const { readPickMode, defaultPickMode, filterBuckets, pickDay, onlyIds, weekRows } = new Function(src + '; return { readPickMode, defaultPickMode, filterBuckets, pickDay, onlyIds, weekRows }')()
  check('the old "picked" choice means Like my games', readPickMode('picked') === 'like')
  check('the three choices read back', ['like', 'others', 'all'].every(m => readPickMode(m) === m))
  check('nothing chosen stays unchosen', readPickMode(null) === null && readPickMode('nonsense') === null)
  check('someone with matches starts on Like my games', defaultPickMode({ picks: { 5: { pct: 80 } } }) === 'like')
  check('someone with none starts on All, not an empty calendar', defaultPickMode({ picks: {} }) === 'all' && defaultPickMode(null) === 'all')

  const a = { appid: 1, match: 90 }, b = { appid: 2, match: 0 }, c = { appid: 3, match: 70 }, d = { appid: 4, match: 0 }
  const buckets = { byDay: new Map([['x', [a, b]], ['y', [c]], ['z', [d]]]), byMonth: new Map([['m', [b]]]), later: [c, d], all: [a, b, c, d] }
  const like = filterBuckets(buckets, 'like'), others = filterBuckets(buckets, 'others')
  check('Like my games holds only matches', like.all.length === 2 && like.all.every(g => g.match > 0))
  check('Other games holds only the rest', others.all.length === 2 && others.all.every(g => !g.match))
  check('a game is in exactly one of the two', [...like.all, ...others.all].map(g => g.appid).sort().join() === '1,2,3,4')
  check('a day left with nothing is gone', !like.byDay.has('z') && !others.byDay.has('y') && !like.byMonth.has('m'))
  check('a day keeps only its own kind', like.byDay.get('x').length === 1 && others.byDay.get('x')[0].appid === 2)
  check('no match on the TBA shelf either', like.later[0].appid === 3 && others.later[0].appid === 4)
  check('All changes nothing', filterBuckets(buckets, 'all') === buckets)
  check('the originals are not touched', buckets.all.length === 4 && buckets.byDay.get('x').length === 2)

  const many = Array.from({ length: 12 }, (_, i) => ({ appid: i, match: i, popRank: 100 - i }))
  check('a like day: best match first, 5 of them', pickDay(many, 'like').map(g => g.appid).join() === '11,10,9,8,7')
  check('a same-match tie goes to the more popular', pickDay([{ appid: 1, match: 5, popRank: 9 }, { appid: 2, match: 5, popRank: 3 }], 'like')[0].appid === 2)
  check('an others day: every game, most popular first', pickDay(many, 'others').length === 12 && pickDay(many, 'others')[0].appid === 11)
  check('an All day: every game, not 8 (the maker: "if I press All not all the games show")', pickDay(many, 'all').length === 12)
  check("Steam's calendar rank counts as popularity", pickDay([{ appid: 1, popRank: 3 }, { appid: 2, calOrder: 1 }], 'all')[0].appid === 2)
  check('picking a day leaves the list alone', many[0].appid === 0)

  // Steam's own picks (signed in to the Steam store) and its Monday-to-Friday weeks.
  check('signed in to the Steam store starts on its picks', defaultPickMode({ picks: { 5: { pct: 80 } } }, true) === 'steam' && readPickMode('steam') === 'steam')
  const only = onlyIds(buckets, new Set([2, 3]))
  check('Steam picks hold only its games', only.all.map(g => g.appid).join() === '2,3' && !only.byDay.has('z') && only.byDay.get('x').length === 1)
  check("a Steam day keeps Steam's order", pickDay([{ appid: 1, steamRank: 4 }, { appid: 2, steamRank: 1 }], 'steam')[0].appid === 2)
  // Sunday Nov 8 2026: Steam starts on Monday Nov 9, like the maker's screenshot.
  const games = new Map([['2026-11-09', [{ appid: 1 }]], ['2026-11-14', [{ appid: 2 }]], ['2026-11-18', [{ appid: 3 }]]])
  const rows = weekRows(games, '2026-11-08', '2026-11-08')
  check('weeks start on the Monday after a weekend', rows[0].cells[0].key === '2026-11-09' && rows[0].cells.length === 5, JSON.stringify(rows.map(r => r.key)))
  check('a Saturday release shows on the Monday after', rows[1].cells[0].key === '2026-11-16' && rows[1].cells[0].list.some(g => g.appid === 2))
  check('every weekday is a box, empty or not', rows[1].cells[2].list[0].appid === 3 && rows[1].cells[1].list.length === 0)
  check('two weeks, no more', rows.length === 2, String(rows.length))
  const mid = weekRows(new Map([['2026-11-11', [{ appid: 9 }]]]), '2026-11-11', '2026-11-11')
  check('on a Wednesday the week starts on its Monday, the past days dimmed', mid[0].cells[0].key === '2026-11-09' && mid[0].cells[0].past && !mid[0].cells[2].past)

  // Steam's own calendar: its controls (game count, wishlisted games, a tag) and a day's order.
  const { calendarShown, calendarDay } = new Function(src + '; return { calendarShown, calendarDay }')()
  const item = (appid, order, more = {}) => ({ appid, order, tagIds: [1], ...more })
  const cal = [item(1, 1), item(2, 2), item(3, 3, { early: true }), item(4, 4, { v1: true, tagIds: [2] }), item(5, 90, { onWishlist: true }), item(6, 91, { onList: true, owned: true })]
  const ids = (l) => l.map(g => g.appid).sort((a, b) => a - b).join()
  check('calendar: the count keeps the best, your wishlist and list always stay', ids(calendarShown(cal, { count: 2 })) === '1,2,5,6')
  check('calendar: All keeps every game', ids(calendarShown(cal, { count: 0 })) === '1,2,3,4,5,6')
  check('calendar: wishlisted only', ids(calendarShown(cal, { wish: 'only' })) === '5,6')
  check('calendar: wishlisted hidden', ids(calendarShown(cal, { wish: 'hide' })) === '1,2,3,4')
  check('calendar: no Early Access, 1.0 launches included', ids(calendarShown(cal, { hideEarly: true })) === '1,2,5,6')
  check('calendar: one tag', ids(calendarShown(cal, { tag: 2 })) === '4')
  check('calendar: nothing you have', ids(calendarShown(cal, { hideOwned: true })) === '1,2,3,4,5')
  check('calendar: a day shows your wishlist first, then Steam\'s order', calendarDay([item(1, 1), item(5, 90, { onWishlist: true }), item(2, 2)]).map(g => g.appid).join() === '5,1,2')
  const scs = require(path.join(__dirname, '..', 'electron', 'services', 'steamCalendar.js'))
  const local = (y, m, d) => new Date(y, m - 1, d).getTime()
  const spans = scs.calendarRanges(local(2026, 11, 9), local(2027, 1, 4))
  const dayMs = 86400000
  check('calendar: queries cover the weeks with no gap', spans[0].from === local(2026, 11, 9) && spans.at(-1).to === local(2027, 1, 4) && spans.every((r, i) => i === 0 || r.from === spans[i - 1].to))
  check('calendar: no query spans more than two weeks', spans.every(r => r.to - r.from <= 15 * dayMs))
  const alone = (y, m, d) => spans.some(r => r.from === local(y, m, d) && r.to === local(y, m, d + 1) && r.count === 500)
  check('calendar: a month\'s last day is asked for alone (Steam piles vague dates there)', alone(2026, 11, 30) && alone(2026, 12, 31), JSON.stringify(spans.map(r => [new Date(r.from).toDateString(), r.count])))
  const at = (y, m, d) => Math.floor(local(y, m, d) / 1000) + 12 * 3600
  const asset = { asset_url_format: 'steam/apps/1/${FILENAME}?t=1', hero_capsule: 'hero_capsule.jpg', main_capsule: 'capsule_616x353.jpg' }
  const full = scs.calendarItem({ appid: 1, type: 0, name: 'A', release: { steam_release_date: at(2026, 11, 20), coming_soon_display: 'date_full', is_coming_soon: true }, assets: asset }, { assetBase: 'https://x/' })
  check('calendar: a game with an exact day is kept, with its tall cover', full && full.day === at(2026, 11, 20) * 1000 && full.art.heroCapsule === 'https://x/steam/apps/1/hero_capsule.jpg?t=1')
  check('calendar: a month, a quarter or a year is not a day', ['date_month', 'date_quarter', 'date_year', 'text_tba'].every(d => scs.calendarItem({ appid: 2, type: 0, release: { steam_release_date: at(2026, 12, 31), coming_soon_display: d } }) === null))
  check('calendar: out this week already still shows on its day', scs.calendarItem({ appid: 3, type: 0, release: { steam_release_date: at(2026, 11, 10) } })?.day === at(2026, 11, 10) * 1000)
  const ea = scs.calendarItem({ appid: 4, type: 0, is_early_access: true, release: { steam_release_date: at(2024, 1, 1), release_from_early_access_date: at(2026, 12, 3) } }, { ea: true })
  check('calendar: an Early Access game\'s 1.0 day', ea && ea.v1 && !ea.early && ea.day === at(2026, 12, 3) * 1000)
  check('calendar: DLC and the like are not games', scs.calendarItem({ appid: 5, type: 4, release: { steam_release_date: at(2026, 11, 20) } }) === null)
  const pool = [{ appid: 1, rank: 0, size: 100, tags: [{ id: 9 }] }, { appid: 2, rank: 5, size: 100, tags: [{ id: 7 }] }, { appid: 3, rank: 50, size: 100, tags: [{ id: 7 }] }]
  check('calendar: with nothing known about you, Steam\'s wishlist order', scs.rankCalendar(pool).map(g => g.appid).join() === '1,2,3')
  const liked = scs.rankCalendar(pool, { taste: (tags) => (tags[0].id === 7 ? 1 : 0) })
  check('calendar: a game like yours moves above a slightly more popular one', liked[0].appid === 2 && liked.find(g => g.appid === 1).order > 1, liked.map(g => g.appid).join())
  check('calendar: the week starts on Monday, the next one on a weekend', new Date(scs.startMonday(local(2026, 11, 12))).getDate() === 9 && new Date(scs.startMonday(local(2026, 11, 14))).getDate() === 16)
  const { playedSources, forYouItems } = require(path.join(__dirname, '..', 'electron', 'services', 'steamForYou.js'))
  const owned = [
    { appid: 1, name: 'Old favourite', playtime_forever: 300 * 60 },
    { appid: 2, name: 'Playing now', playtime_forever: 40 * 60, playtime_2weeks: 30 * 60 },
    { appid: 3, name: 'Tried once', playtime_forever: 20 },
  ]
  const played = playedSources(owned)
  check("for you on Steam: games played under an hour are not asked about", played.length === 2 && !played.some(x => x.appid === 3))
  check("for you on Steam: recent play comes first", played[0].appid === 2, played.map(x => x.name).join())
  const items = forYouItems([{ appid: 50, priority: 2 }, { appid: 51, priority: 1 }, { appid: 52, priority: 0, added: 5 }, { appid: 1, priority: 3 }],
    { 60: { pct: 70, because: ['Old favourite'] }, 61: { pct: 95, because: ['Playing now'] }, 50: { pct: 99, because: ['x'] } }, new Set([1]))
  check('for you on Steam: the wishlist first, in its own order', items.slice(0, 3).map(x => x.appid).join() === '51,50,52', items.map(x => x.appid).join())
  check('for you on Steam: then games like yours, best first', items.slice(3).map(x => x.appid).join() === '61,60')
  check('for you on Steam: a game you own never shows, a wishlisted one shows once', !items.some(x => x.appid === 1) && items.filter(x => x.appid === 50).length === 1 && items.find(x => x.appid === 50).wishlist)
  check('for you on Steam: nothing connected, nothing shown', forYouItems(null, null).length === 0)
}

// Steam accounts on this PC and whose unlocks count (electron/services/steamAccounts.js).
console.log('\nsteam accounts')
{
  const sa = require(path.join(__dirname, '..', 'electron', 'services', 'steamAccounts.js'))
  // Steam's Library cache (userdata\<account>\config\librarycache\<appid>.json), trimmed from a real
  // rented account's Phantom Blade Zero: [key, { version, data }] pairs.
  const libJson = JSON.stringify([
    ['achievements', { version: 2, data: {
      vecHighlight: [{ strID: 'ACH_064', bAchieved: true, rtUnlocked: 1794569277 }, { strID: 'ACH_001', bAchieved: true, rtUnlocked: 1793370786 }],
      vecUnachieved: [{ strID: 'ACH_038', bAchieved: false, rtUnlocked: 0 }],
      vecAchievedHidden: [{ strID: 'ACH_066', bAchieved: true, rtUnlocked: 0 }],
      nTotal: 66, nAchieved: 64 } }],
    ['descriptions', { version: 1, data: { strSnippet: 'x' } }],
  ])
  const lib = sa.libraryCacheUnlocks(libJson)
  check('library cache: unlocked ones with their time, lowercase names', lib.size === 3 && lib.get('ach_064') === 1794569277 && lib.get('ach_066') === 0 && !lib.has('ach_038'), JSON.stringify([...lib]))
  check('library cache: anything else is nothing', sa.libraryCacheUnlocks('not json') === null && sa.libraryCacheUnlocks('[]') === null && sa.libraryCacheUnlocks('{}') === null)
  const merged = sa.mergeEntries(new Map([['a', 200], ['b', 0]]), new Map([['a', 100], ['b', 50], ['c', 7]]))
  check('two sources: every name, the earliest time, a time beats none', merged.get('a') === 100 && merged.get('b') === 50 && merged.get('c') === 7 && sa.mergeEntries(null, null) === null)
  // Someone else on a rented account got there first: outside every session, not yours yet.
  const wins = sa.sessionWindows([{ id: 384, started_at: '2026-10-29T14:29:50Z', ended_at: '2026-10-29T15:35:48Z' }])
  const at = (iso) => Math.floor(Date.parse(iso) / 1000)
  const files = [
    { mode: 'shared', steamId: 'S', persona: 'Shop RPG', entries: new Map([['ach_001', at('2026-10-29T14:33:06Z')], ['ach_003', at('2026-11-01T11:50:20Z')], ['ach_064', at('2026-11-13T11:27:57Z')], ['ach_066', 0]]) },
    { mode: 'mine', steamId: 'M', persona: 'Me', entries: new Map([['ach_099', 5]]) },
  ]
  const others = sa.othersUnlocks(files, wins, new Set(['ach_064']))
  check('others: unlocked on the shared account outside your sessions, not ones you have', others.map(o => o.name).sort().join() === 'ach_003,ach_066' && others[0].persona === 'Shop RPG', JSON.stringify(others))
  check('others: an unlock during your session is yours, and your own account is never "someone else"', !others.some(o => o.name === 'ach_001' || o.name === 'ach_099'))
  // The folders watched for unlocks Steam writes while no game runs: which game a file is about.
  const ssw = require(path.join(__dirname, '..', 'electron', 'services', 'steamStatsWatcher.js'))
  check('background watch: a stats file names its game', ssw.appidFromSteamFile('stats', 'UserGameStats_1839772499_1222680.bin') === 1222680)
  check('background watch: the schema and other files in the stats folder are not unlocks',
    ssw.appidFromSteamFile('stats', 'UserGameStatsSchema_1222680.bin') === null && ssw.appidFromSteamFile('stats', 'UserGameStats_1839772499_1222680.bin.tmp') === null && ssw.appidFromSteamFile('stats', '') === null)
  check('background watch: a Library cache file names its game, nothing else there does',
    ssw.appidFromSteamFile('library', '4115450.json') === 4115450 && ssw.appidFromSteamFile('library', 'see_all_4115450.json') === null && ssw.appidFromSteamFile('library', '4115450.json.tmp') === null)
  // The shape seen on a real PC: small "timestamp", no "MostRecent", a name in another alphabet.
  const vdf = '"users"\n{\n\t"76561190000000001"\n\t{\n\t\t"AccountName"\t\t"shared_shop"\n\t\t"PersonaName"\t\t"Shop RPG"\n\t\t"timestamp"\t\t"1794405977"\n\t}\n' +
    '\t"76561190000000002"\n\t{\n\t\t"AccountName"\t\t"own_acc"\n\t\t"PersonaName"\t\t"Крим"\n\t\t"Timestamp"\t\t"1793592873"\n\t\t"MostRecent"\t\t"1"\n\t}\n}\n'
  const users = sa.parseLoginUsers(vdf)
  check('accounts: Steam\'s sign-in list is read, keys in any case',
    users.length === 2 && users[0].accountName === 'shared_shop' && users[0].timestamp === 1794405977 && !users[0].mostRecent &&
    users[1].persona === 'Крим' && users[1].timestamp === 1793592873 && users[1].mostRecent, JSON.stringify(users))
  check('accounts: the long id and the short one turn into each other',
    sa.accountIdOf('76561199800038227') === '1839772499' && sa.steamIdOf('1839772499') === '76561199800038227' &&
    sa.accountIdOf('abc') === null && sa.accountIdOf('') === null && sa.steamIdOf('0') === null)

  const A = '76561190000000001', B = '76561190000000002'
  check('accounts: what the user set wins', sa.effectiveMode(A, { modes: { [A]: 'shared' }, connectedId: A, confirmed: true }) === 'shared' &&
    sa.effectiveMode(B, { modes: { [B]: 'mine' }, connectedId: A, accountCount: 3 }) === 'mine')
  check('accounts: the account the user picked is theirs', sa.effectiveMode(A, { connectedId: A, confirmed: true, accountCount: 3 }) === 'mine')
  check('accounts: several accounts and no pick, none is trusted', sa.effectiveMode(A, { connectedId: A, confirmed: false, accountCount: 3 }) === 'shared')
  check('accounts: the only account on the PC is the user\'s', sa.effectiveMode(A, { connectedId: A, confirmed: false, accountCount: 1 }) === 'mine')
  check('accounts: an account that isn\'t connected is shared', sa.effectiveMode(B, { connectedId: A, confirmed: true, accountCount: 2 }) === 'shared')

  const t0 = Date.parse('2026-10-29T17:00:00Z')
  const iso = (ms) => new Date(ms).toISOString()
  const sessions = [
    { id: 384, started_at: iso(t0), ended_at: iso(t0 + 3600_000) },
    { id: 426, started_at: iso(t0 + 13 * 86400_000), ended_at: null },
  ]
  const now = t0 + 13 * 86400_000 + 600_000
  const win = sa.sessionWindows(sessions, { now })
  check('accounts: a session counts from 2 minutes before to 5 minutes after',
    sa.windowAt(win, t0 - 120_000) === 384 && sa.windowAt(win, t0 - 121_000) === null &&
    sa.windowAt(win, t0 + 3600_000 + 300_000) === 384 && sa.windowAt(win, t0 + 3600_000 + 301_000) === null)
  check('accounts: a session still open runs until now', sa.windowAt(win, now) === 426 && sa.windowAt(win, t0 + 5 * 86400_000) === null)

  const sec = (ms) => Math.round(ms / 1000)
  // A lender's file: 47 unlocks months before the first session (the Ghost of Tsushima case).
  const lender = new Map(Array.from({ length: 47 }, (_, i) => ['ACH_' + i, sec(t0 - 90 * 86400_000) + i * 60]))
  check('accounts: unlocks from before you ever played stay out', sa.countedUnlocks(lender, 'shared', win).length === 0)
  // A shared account: 59 unlocked, 5 of them at once during your session.
  const sharedFile = new Map(Array.from({ length: 54 }, (_, i) => ['OTHER_' + i, sec(t0 + 3 * 86400_000) + i * 600]))
  for (let i = 0; i < 5; i++) sharedFile.set('MINE_' + i, sec(t0 + 1986_000))
  const counted = sa.countedUnlocks(sharedFile, 'shared', win)
  check('accounts: on a shared account only what you unlocked while playing counts',
    counted.length === 5 && counted.every(c => c.name.startsWith('MINE_') && c.sessionId === 384), JSON.stringify(counted.slice(0, 2)))
  check('accounts: your own account counts in full, each unlock under its session or none',
    sa.countedUnlocks(sharedFile, 'mine', win).length === 59 && sa.countedUnlocks(sharedFile, 'mine', win).filter(c => c.sessionId === 384).length === 5)
  check('accounts: an unlock with no time is never taken from a shared account',
    sa.countedUnlocks(new Map([['X', 0]]), 'shared', win).length === 0 && sa.countedUnlocks(new Map([['X', 0]]), 'mine', win).length === 1)

  // What is already stored: other people's rows are found, yours are kept.
  const lc = (m) => new Map([...m].map(([k, v]) => [k.toLowerCase(), v]))
  const stored = [
    ...Array.from({ length: 54 }, (_, i) => ({ id: 100 + i, name: 'OTHER_' + i, unlocked_at: iso((sec(t0 + 3 * 86400_000) + i * 600) * 1000) })),
    ...Array.from({ length: 5 }, (_, i) => ({ id: 200 + i, name: 'MINE_' + i, unlocked_at: iso(sec(t0 + 1986_000) * 1000) })),
    { id: 300, name: 'ELSEWHERE', unlocked_at: iso(t0 + 9 * 86400_000) },   // no file knows it: kept
  ]
  const foreign = sa.foreignRows(stored, [{ mode: 'shared', entries: lc(sharedFile) }], win)
  check('accounts: stored unlocks other people earned are found', foreign.length === 54 && foreign.every(r => r.name.startsWith('OTHER_')), String(foreign.length))
  check('accounts: nothing is foreign when the same unlock is on your own account',
    sa.foreignRows(stored, [{ mode: 'shared', entries: lc(sharedFile) }, { mode: 'mine', entries: lc(sharedFile) }], win).length === 0)

  const filed = [
    { id: 1, session_id: 426, unlocked_at: iso(t0 + 1986_000) },            // happened in 384
    { id: 2, session_id: 426, unlocked_at: iso(t0 + 3 * 86400_000) },       // happened in no session
    { id: 3, session_id: 384, unlocked_at: iso(t0 + 60_000) },              // right
    { id: 4, session_id: null, unlocked_at: iso(t0 + 60_000) },             // not filed: left alone
  ]
  const fixes = sa.misfiledRows(filed, win)
  check('accounts: an unlock filed under the wrong session is moved to its own',
    JSON.stringify(fixes) === JSON.stringify([{ id: 1, session_id: 384 }, { id: 2, session_id: null }]), JSON.stringify(fixes))

  // A pretend Steam stats file, written and read back with its unlock times.
  const kv = require(path.join(__dirname, '..', 'electron', 'services', 'binaryKV.js'))
  const schemaBuf = kv.encodeBinaryKV({ 9200001: { stats: { 1: { type: 'ACHIEVEMENTS', bits: { 0: { name: 'ACH_A', bit: 0 }, 1: { name: 'ACH_B', bit: 1 }, 2: { name: 'ACH_C', bit: 2 } } } } } })
  const statsBuf = kv.encodeBinaryKV({ cache: { 1: { data: 0b101, AchievementTimes: { 0: 1790000000, 2: 1790000500 } } } })
  const read = kv.unlockedWithTimes(kv.parseBinaryKV(schemaBuf), kv.parseBinaryKV(statsBuf))
  check('accounts: a Steam stats file gives each unlock with its time',
    read && read.size === 2 && read.get('ACH_A') === 1790000000 && read.get('ACH_C') === 1790000500 && !read.has('ACH_B'), read && JSON.stringify([...read]))

  // What "Check achievements" says when Steam's website refuses a game (src/lib/steamCheck.js).
  const checkSrc = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'steamCheck.js'), 'utf8').replace(/export function/g, 'function')
  const { steamCheckMessage } = new Function(checkSrc + '; return { steamCheckMessage }')()
  const mine = { persona: 'Kozo', mode: 'mine', confirmed: true, accounts: 3, private: false }
  const ok = steamCheckMessage({ name: 'G', refresh: { playerSyncReason: undefined, account: mine }, diag: {} })
  const local = steamCheckMessage({ name: 'G', diag: { error: 'private', local_unlocked: 5, local_total: 66 },
    refresh: { playerSyncReason: 'private', account: mine, local: { added: 5, accounts: [{ persona: 'Shop RPG', mode: 'shared', unlocked: 59, counted: 5 }, { persona: 'Kozo', mode: 'mine', unlocked: 12, counted: 12 }] } } })
  const notOn = steamCheckMessage({ name: 'G', refresh: { playerSyncReason: 'private', account: mine, local: { accounts: [] } } })
  const priv = steamCheckMessage({ name: 'G', refresh: { playerSyncReason: 'private', account: { ...mine, private: true }, local: { accounts: [] } } })
  const shared = steamCheckMessage({ name: 'G', refresh: { playerSyncReason: 'private', account: { persona: 'Shop RPG', mode: 'shared', confirmed: true, accounts: 3, private: true } } })
  const unpicked = steamCheckMessage({ name: 'G', refresh: { playerSyncReason: 'private', account: { persona: 'Shop RPG', mode: 'shared', confirmed: false, accounts: 3, private: true } } })
  check('check: Steam answered, the usual report applies', ok === null)
  check('check: unlocks read from this PC are reported per account, with no privacy steps',
    local.privacyHelp === false && /Read from the Steam app/.test(local.message) && /5 of 59 are yours/.test(local.lines[0]) && /Kozo \(your account\): 12/.test(local.lines[1]) && /5 \/ 66/.test(local.lines[2]), JSON.stringify(local))
  check('check: a game that isn\'t on your account says so, with no privacy steps', /isn't on Kozo/.test(notOn.title) && notOn.privacyHelp === false)
  check('check: privacy steps only for your own private account', priv.privacyHelp === true && shared.privacyHelp === false && unpicked.privacyHelp === false)
  check('check: a shared account is never told to change its privacy', /shared account/.test(shared.message) && shared.accountsButton && /which one is yours/.test(unpicked.message))
  const allText = [local, notOn, priv, shared, unpicked].map(m => [m.title, m.message, ...m.lines].join(' ')).join(' ')
  check('check: no long dashes and the forbidden word never shows', !/[–—]/.test(allText) && !/crack/i.test(allText))

  // The Steam website writes names in capitals, the profile page in small letters: both must match.
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'electron', 'services', 'achievementSync.js'), 'utf8')
  check('accounts: Steam unlock names are matched in any case', !/nameToAch\[su\.name\]/.test(src) && (src.match(/nameToAch\[String\(su\.name\)\.toLowerCase\(\)\]/g) || []).length === 2)
}

// The Library's tabs (src/lib/libraryTabs.js, an ES module loaded the same way).
console.log('\nlibraryTabs')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'libraryTabs.js'), 'utf8')
    .replace(/export (function|const)/g, '$1')
  const { LIBRARY_TABS, tabOf, countTabs, shownTabs, settleTab, startTab } =
    new Function(src + '; return { LIBRARY_TABS, tabOf, countTabs, shownTabs, settleTab, startTab }')()
  check('tabs: removed wins over hidden and the status', tabOf({ is_archived: 1, is_hidden: 1, completion_status: 'finished' }) === 'removed')
  check('tabs: hidden wins over the status', tabOf({ is_hidden: 1, completion_status: 'finished' }) === 'hidden')
  check('tabs: finished and dropped have their own', tabOf({ completion_status: 'finished' }) === 'finished' && tabOf({ completion_status: 'dropped' }) === 'dropped')
  check('tabs: playing and no status are current',
    ['playing', null, undefined].every(st => tabOf({ completion_status: st }) === 'current'))
  check('tabs: on hold has its own (the maker asked)', tabOf({ completion_status: 'on_hold' }) === 'on_hold' && tabOf({ completion_status: 'on_hold', is_hidden: 1 }) === 'hidden')
  const lib = [
    { name: 'A' }, { name: 'B', completion_status: 'playing' }, { name: 'C', completion_status: 'finished' },
    { name: 'D', completion_status: 'finished', is_hidden: 1 }, { name: 'E', is_archived: 1 },
  ]
  const counts = countTabs(lib)
  check('tabs: every game is counted once', JSON.stringify(counts) === JSON.stringify({ current: 2, on_hold: 0, finished: 1, dropped: 0, hidden: 1, removed: 1 }), JSON.stringify(counts))
  check('tabs: counting only what a search matches', countTabs(lib, g => g.name === 'C').finished === 1 && countTabs(lib, g => g.name === 'C').current === 0)
  check('tabs: a tab shows only with games, Current always', shownTabs(counts).join() === 'current,finished,hidden,removed' && shownTabs({ current: 0 }).join() === 'current')
  check('tabs: an emptied tab goes back to Current', settleTab('removed', { removed: 0 }) === 'current' && settleTab('finished', { finished: 3 }) === 'finished' && settleTab('bogus', counts) === 'current')
  check('tabs: Hidden and Removed can be turned off in Settings', shownTabs(counts, ['hidden', 'removed']).join() === 'current,finished' && shownTabs(counts, ['removed']).join() === 'current,finished,hidden')
  check('tabs: a tab turned off goes back to Current', settleTab('removed', counts, ['removed']) === 'current' && settleTab('hidden', counts, ['removed']) === 'hidden')
  check('tabs: a link wins, then the tab used before, then an old status filter',
    startTab({ show: 'hidden', remembered: 'finished' }) === 'hidden' && startTab({ remembered: 'finished' }) === 'finished' && startTab() === 'current')
  check('tabs: six of them, in order', LIBRARY_TABS.join() === 'current,on_hold,finished,dropped,hidden,removed')
}

// src/lib/pickForMe.js is an ES module; load it as a plain function body.
console.log('\npickForMe')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'pickForMe.js'), 'utf8')
    .replace(/export function/g, 'function')
  const { scoreCandidates, pickWeighted } = new Function(src + '; return { scoreCandidates, pickWeighted }')()
  const items = [
    { id: 1, name: 'Shooter', genres: '["Action","Shooter"]', game_id: 10 },
    { id: 2, name: 'Farm', genres: '["Simulation"]', game_id: null },
    { id: 3, name: 'Fav', genres: '[]', is_favorite: 1 },
  ]
  const sc = scoreCandidates(items, { action: 1, shooter: 0.5 }, { playableIds: new Set([10]) })
  check('taste + playable weight', Math.abs(sc[0].weight - (1 + 3 * 1.5 + 1)) < 1e-9, String(sc[0].weight))
  check('no taste match keeps base weight', sc[1].weight === 1)
  check('favourite bonus', sc[2].weight === 1.5)
  check('"because" lists the best genres', sc[0].because.join() === 'Action,Shooter')
  check('weighted pick follows rand', pickWeighted(sc, () => 0)?.item.id === 1 && pickWeighted(sc, () => 0.999)?.item.id === 3)
  check('Roll again never repeats the last pick', [0, 0.3, 0.6, 0.99].every(r => pickWeighted(sc, () => r, 1).item.id !== 1))
  check('empty list picks nothing', pickWeighted([], () => 0.5) === null)
}

// src/lib/utils.js release dates: the store record beats the search text, and
// vague dates ("Q1 2027") never land on an exact day.
console.log('\nrelease dates')
{
  let src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'utils.js'), 'utf8')
  const icons = (src.match(/^import \{([\s\S]*?)\} from '@tabler\/icons-react'/) || [])[1] || ''
  src = src.replace(/^import \{[\s\S]*?\} from '@tabler\/icons-react'\r?\n/, '')
    .replace(/export (const|function|async function)/g, '$1')
  const stubs = icons.split(',').map(x => x.trim()).filter(Boolean).map(n => `const ${n} = null;`).join('\n')
  const { parseRelease, storeRelease, countdownTo } = new Function(stubs + src + '; return { parseRelease, storeRelease, countdownTo }')()
  check('"Q1 2027" is a year, not a day', parseRelease('Q1 2027').precision === 'year')
  check('"Early 2027" is a year', parseRelease('Early 2027').precision === 'year')
  check('"Nov 5, 2026" is a day', parseRelease('Nov 5, 2026').precision === 'day')
  const at = Date.UTC(2027, 1, 18, 5, 0)   // 05:00 UTC
  const full = storeRelease({ ts: at, display: 'date_full' }, 'Feb 17, 2027')
  check('store date wins over the search text', full.precision === 'day' && full.ts === at)
  check('store month stays vague', storeRelease({ ts: Date.UTC(2026, 11, 31, 8), display: 'date_month' }, 'December 2026').precision === 'month')
  check('store quarter is a year', storeRelease({ ts: Date.UTC(2027, 2, 31, 7), display: 'date_quarter' }, 'Q1 2027').precision === 'year')
  check('TBA has no date', storeRelease({ ts: null, display: 'text_tba', text: 'To be announced' }, 'x').ts === null)
  check('no store record falls back to the text', storeRelease(null, 'Nov 5, 2026').precision === 'day')
  check('countdown', countdownTo({ ts: 10 * 3600000 + 5 * 60000, precision: 'day' }, 0) === 'in 10h 5m' &&
    countdownTo({ ts: 3 * 86400000 + 4 * 3600000, precision: 'day' }, 0) === 'in 3d 4h')
}

// Upcoming "Like my games": Steam's More like this lists, scored.
console.log('\npicks')
{
  const { scorePicks } = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const p = scorePicks([
    { name: 'Hollow Knight', weight: 3, ids: [10, 20, 30] },
    { name: 'Dead Cells', weight: 2, ids: [20, 40] },
  ])
  check('a game two favourites agree on ranks first', p[20].pct > p[10].pct && p[20].pct === 99, JSON.stringify(p))
  check('the reason names those games', p[20].because.join() === 'Hollow Knight,Dead Cells')
  check('everything listed is a pick', [10, 20, 30, 40].every(id => p[id]?.pct >= 45))
}

// Like my games: sources come from the whole Game List, not only favourites.
console.log('\npick sources')
{
  const { pickSources } = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const rows = [
    { appid: 1, name: 'Loved', status: 'finished', rating: 9 },
    { appid: 2, name: 'Played', status: 'playing', seconds: 40 * 3600 },
    { appid: 3, name: 'Wish new', status: 'want_to_play', addedAt: '2026-10-30' },
    { appid: 4, name: 'Wish old', status: 'want_to_play', addedAt: '2025-01-01' },
    { appid: 5, name: 'Hated', status: 'finished', rating: 3 },
    { appid: 6, name: 'Dropped', status: 'dropped' },
    { appid: 7, name: 'Soon', status: 'upcoming', addedAt: '2026-11-01' },
  ]
  const src = pickSources(rows, 6)
  const names = src.map(x => x.name)
  check('wanted games are sources too', names.includes('Wish new') && names.includes('Soon'), names.join())
  check('liked and wanted take turns', src[0].kind === 'liked' && src[1].kind === 'wanted', names.join())
  check('newest wish first', names.indexOf('Soon') < names.indexOf('Wish old'), names.join())
  check('dropped and low-rated never', !names.includes('Hated') && !names.includes('Dropped'), names.join())
}

// Games like: tag overlap, Steam's rank and reviews; editions and DLC out.
console.log('\ngames like')
{
  const { scoreSimilar, baseName } = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const T = (...ids) => ids.map(id => ({ id, w: 100 }))
  const seed = { appid: 1, name: 'Sekiro\u2122: Shadows Die Twice', tags: T(10, 11, 12, 13, 14) }
  const cands = [
    { appid: 2, name: 'Close', type: 0, tags: T(10, 11, 12, 13), reviews: { count: 5000, pct: 92 } },
    { appid: 3, name: 'Far', type: 0, tags: T(50, 51, 52, 13), reviews: { count: 5000, pct: 92 } },
    { appid: 4, name: 'Sekiro: Shadows Die Twice - GOTY Edition', type: 0, tags: T(10, 11, 12), reviews: { count: 9000, pct: 95 } },
    { appid: 5, name: 'Close DLC', type: 4, tags: T(10, 11, 12, 13), reviews: { count: 900, pct: 95 } },
    { appid: 6, name: 'Few reviews', type: 0, tags: T(10, 11, 12, 13), reviews: { count: 12, pct: 100 }, releasedAt: 1 },
    { appid: 7, name: 'Close but bad', type: 0, tags: T(10, 11, 12, 13), reviews: { count: 5000, pct: 40 } },
  ]
  const out = scoreSimilar(seed, cands, new Map([[3, 0]]))
  const ids = out.map(o => o.appid)
  check('closest tags win', ids[0] === 2, ids.join())
  check('editions of the seed left out', !ids.includes(4) && baseName('Sekiro: Shadows Die Twice - GOTY Edition') === baseName('Sekiro\u2122: Shadows Die Twice'), ids.join())
  check('DLC and tiny review counts left out', !ids.includes(5) && !ids.includes(6), ids.join())
  check('poor reviews pushed down', ids.indexOf(7) > ids.indexOf(2), ids.join())
  check('shared tags given as the reason', out[0].shared.includes(10) && out[0].pct === 99)

  // Steam's More like this page, cut by its own containers (a real page's six lists).
  const sa = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const box = (id, ids) => `<div class="recommendation_area_ctn similar_grid_ctn" id="${id}" data-items-to-display="9">` +
    ids.map(x => `<a data-ds-appid="${x}" href="#">x</a>`).join('') + '</div>'
  const page = '<html>' + box('released', [1, 2, 3]) + box('comingsoon', [4, 5]) + box('freegames3', [6]) + box('demogames3', [7]) +
    box('newreleases', [8]) + box('topselling', [9, 10]) + '</html>'
  const secs = sa.parseMoreLike(page)
  check('like: top sellers are their own list', JSON.stringify(secs.topselling) === '[9,10]', JSON.stringify(secs))
  check('like: coming soon holds no free games or demos', JSON.stringify(secs.comingsoon) === '[4,5]' && JSON.stringify(secs.freegames) === '[6]' && JSON.stringify(secs.demos) === '[7]')
  check('like: new releases stop where top sellers start', JSON.stringify(secs.newreleases) === '[8]' && JSON.stringify(secs.released) === '[1,2,3]')
  check('like: a page with no lists gives nothing', Object.keys(sa.parseMoreLike('<html>no lists</html>')).length === 0)
  const names = new Map([[1, 'Action Roguelike'], [2, 'Pixel Graphics'], [3, 'Roguelite'], [4, 'Multiplayer'], [5, 'Hack and Slash'], [6, 'Mythology'], [7, 'Indie']])
  check('like: searches use telling tags, in order', sa.strongTags([1, 2, 3, 4, 5, 6, 7].map(id => ({ id })), names).join() === '1,3,5,6')
  check('like: too few telling tags are topped up', sa.strongTags([2, 4, 1].map(id => ({ id })), names).join() === '1,2,4')
  const q = sa.similarQueries([1, 3, 5, 6])
  check('like: three searches first, three more on scroll',
    JSON.stringify(q.first.map(x => x.tags)) === '[[1,3,5],[1,3],[1,5]]' && JSON.stringify(q.more.map(x => [x.tags, x.start])) === '[[[3,5],0],[[1,6],0],[[1,3,5],50]]', JSON.stringify(q))
  check('like: no fourth tag, no search on it', !sa.similarQueries([1, 3, 5]).more.some(x => x.tags.length === 2 && x.tags[1] === undefined) && sa.similarQueries([1, 3, 5]).more.length === 2)
  const far = { appid: 30, name: 'Far', type: 0, tags: T(50, 51, 52, 53, 14), reviews: { count: 5000, pct: 92 } }
  check('like: a game far from the seed is left out', !sa.scoreSimilar(seed, [cands[0], far], new Map(), { floor: 0.35 }).some(o => o.appid === 30))
  check('like: unless Steam itself listed it', sa.scoreSimilar(seed, [cands[0], far], new Map(), { floor: 0.35, keep: new Set([30]) }).some(o => o.appid === 30))
  const first = scoreSimilar(seed, [cands[0]])
  const later = sa.scoreSimilar(seed, [{ ...cands[0], appid: 40, tags: T(10, 11, 50) }], new Map(), { top: first[0].score })
  check('like: a later batch is scored against the first list', later[0].pct < first[0].pct && later[0].pct <= 99, `${later[0]?.pct} vs ${first[0].pct}`)
  check('like: the defaults are unchanged', JSON.stringify(scoreSimilar(seed, cands, new Map([[3, 0]]))) === JSON.stringify(out))
}

// Endless lists: what is on screen keeps its place (src/lib/endless.js).
console.log('\nendless lists')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'endless.js'), 'utf8').replace(/export function/g, 'function')
  const { keepShown } = new Function(src + '; return { keepShown }')()
  const g = (...ids) => ids.map(appid => ({ appid }))
  const ids = (list) => list.map(x => x.appid).join()
  check('endless: cards on screen keep their order when the list is sorted again', ids(keepShown([1, 2, 3], g(9, 3, 1, 2, 8))) === '1,2,3,9,8')
  check('endless: a card that left the list is gone', ids(keepShown([1, 2, 3], g(3, 1, 7))) === '1,3,7')
  check('endless: nothing shown yet, the list as it is', ids(keepShown([], g(5, 4))) === '5,4' && ids(keepShown(null, g(5))) === '5')
  const { cursorDone, freshIds } = require(path.join(__dirname, '..', 'electron', 'services', 'deals.js'))
  check('deals more: twelve pages at most, or the end of the list', cursorDone(12, 5000) && cursorDone(3, 250) && !cursorDone(1, 3887) && !cursorDone(1, 0))
  check('deals more: only ids not seen yet', freshIds([1, 2, 2, 3, 0], new Set([2])).join() === '1,3')
}

// Activity's Playtime by game blocks (src/lib/treemap.js).
console.log('\ntreemap')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'treemap.js'), 'utf8').replace(/export function/g, 'function')
  const { squarify } = new Function(src + '; return { squarify }')()
  const vals = [309, 241, 142, 17, 7]
  const r = squarify(vals, 900, 240)
  const total = vals.reduce((a, v) => a + v, 0)
  const near = (a, b) => Math.abs(a - b) < 0.01
  check('treemap: each block\'s area is its share', r.every((b, i) => near(b.w * b.h, vals[i] / total * 900 * 240)), JSON.stringify(r))
  check('treemap: the blocks stay inside and fill it', r.every(b => b.x >= -0.01 && b.y >= -0.01 && b.x + b.w <= 900.01 && b.y + b.h <= 240.01) &&
    near(r.reduce((a, b) => a + b.w * b.h, 0), 900 * 240))
  const overlap = (a, b) => a.x + a.w > b.x + 0.01 && b.x + b.w > a.x + 0.01 && a.y + a.h > b.y + 0.01 && b.y + b.h > a.y + 0.01
  check('treemap: no two blocks overlap', r.every((a, i) => r.every((b, j) => i === j || !overlap(a, b))))
  const one = squarify([50], 300, 200)[0]
  check('treemap: one game fills the map, nothing breaks on empty', one.w === 300 && one.h === 200 && squarify([], 300, 200).length === 0 && squarify([0, 0], 300, 200).every(b => !b.w))
}

// Smart suggestions (electron/services/suggestions.js): the rules behind the corner card.
console.log('\nsuggestions')
{
  const sg = require(path.join(__dirname, '..', 'electron', 'services', 'suggestions.js'))
  check('suggest: the month key is local, and the month before wraps the year', sg.monthKey(new Date(2026, 10, 30, 23, 59)) === '2026-11' && sg.prevMonth('2026-01') === '2025-12' && sg.monthName('2026-11') === 'November')
  check('suggest plan: already planned this month says nothing', sg.planAsk('2026-11', '2026-11') === null)
  check('suggest plan: not planned asks to plan, planned for another month asks to move', sg.planAsk(null, '2026-11')?.move === null && sg.planAsk('2026-12', '2026-11')?.move === '2026-12')
  const rows = [
    { id: 1, status: 'finished', display_order: 0 }, { id: 2, status: 'playing', display_order: 1 },
    { id: 3, status: 'dropped', display_order: 2 }, { id: 4, status: 'want_to_play', display_order: 4 },
    { id: 5, status: 'want_to_play', display_order: 3 }, { id: 6, status: 'want_to_play', display_order: null, is_favorite: 1 },
  ]
  check('suggest next: the plan\'s own order, favorites first', sg.nextUpNext(rows, 1)?.id === 6)
  check('suggest next: never Playing, Finished, Dropped or the one just finished', sg.nextUpNext(rows.filter(r => r.id !== 6), 1)?.id === 5 && sg.nextUpNext([{ id: 9, status: 'want_to_play' }], 9) === null)
  check('suggest carry: everything not Finished or Dropped', sg.carryRows(rows).map(r => r.id).join() === '2,4,5,6')
  const now = Date.parse('2026-11-17T12:00:00Z'), daysAgo = (n) => new Date(now - n * 86400000).toISOString()
  const games = [
    { id: 1, completion_status: 'playing', last_played_at: daysAgo(30) },
    { id: 2, completion_status: 'playing', last_played_at: daysAgo(3) },
    { id: 3, completion_status: 'playing', last_played_at: null, completion_status_at: daysAgo(40) },
    { id: 4, completion_status: 'playing', last_played_at: daysAgo(60), is_hidden: 1 },
    { id: 5, completion_status: 'playing', last_played_at: daysAgo(60), is_archived: 1 },
    { id: 6, completion_status: 'on_hold', last_played_at: daysAgo(90) },
  ]
  const allFour = { plan: false, next: false, carry: false, stale: false }
  check('suggest: a new kind is on, but not for someone who turned them all off',
    sg.prefsFrom({}).dropped === true && sg.prefsFrom({ plan: false }).dropped === true && sg.prefsFrom(allFour).dropped === false
    && sg.prefsFrom({ ...allFour, stale: true }).dropped === true && sg.prefsFrom({ plan: false }).plan === false)
  check('suggest dropped: only a game still Dropped and still in the Library',
    sg.canRemoveDropped({ completion_status: 'dropped' }) && !sg.canRemoveDropped({ completion_status: 'on_hold' })
    && !sg.canRemoveDropped({ completion_status: 'dropped', is_archived: 1 }) && !sg.canRemoveDropped(null))
  check('suggest stale: Playing, not played for 3 weeks (or set Playing that long ago)', sg.stalePlaying(games, now).map(g => g.id).join() === '1,3')
  check('suggest stale: set Playing again today starts the 3 weeks over', sg.stalePlaying([{ id: 1, completion_status: 'playing', last_played_at: daysAgo(30), completion_status_at: daysAgo(0) }], now).length === 0)
  check('suggest: names read as a sentence', sg.namesText(['A']) === 'A' && sg.namesText(['A', 'B']) === 'A and B' && sg.namesText(['A', 'B', 'C', 'D', 'E']) === 'A, B, C and 2 more')
}

// Discounts: the deal score and the price-history verdict.
console.log('\ndeals')
{
  const { dealScore, lowState, tasteMatch, wellReviewed, ccFromCookies, currentView } = require(path.join(__dirname, '..', 'electron', 'services', 'deals.js'))
  // Prices for the country Steam's store uses for this PC, not Windows' region: Sniper Elite 5
  // said $4.99 (US) while Steam sold it for $2.29 (Jordan).
  check('deals country: read from Steam\'s cookie', ccFromCookies(['browserid=1; path=/', 'steamCountry=JO%7C251dc4134a23; path=/; secure']) === 'JO' && ccFromCookies('steamCountry=us|x') === 'US')
  check('deals country: nothing when Steam gave none', ccFromCookies(['sessionid=abc']) === null && ccFromCookies(undefined) === null && ccFromCookies(['steamCountry=JOR%7C']) === null)
  // On your Game List as the list is now.
  const fine = { count: 900, pct: 90 }
  const stored = { yours: [{ appid: 1, score: 50, mine: true, reviews: fine }, { appid: 2, score: 60, mine: true, reviews: { count: 3, pct: 100 } }],
    deals: [{ appid: 3, score: 70, reviews: fine }, { appid: 4, score: 40, reviews: fine }], alerts: [{ listId: 7, appid: 1 }, { listId: 8, appid: 9 }], wantedCount: 2 }
  const now = currentView(stored, new Set([2, 3]), new Set([4]), new Set([7]))
  check('deals view: a game taken off the Game List leaves "On your Game List" at once', !now.yours.some(g => g.appid === 1) && now.deals.some(g => g.appid === 1 && g.mine === false))
  check('deals view: a deal added to the Game List moves up there', now.yours.map(g => g.appid).join() === '3,2' && now.yours[0].mine === true && !now.deals.some(g => g.appid === 3))
  check('deals view: owned games and thinly reviewed ones never join the deals', !now.deals.some(g => g.appid === 4) && currentView(stored, new Set(), new Set()).deals.every(g => g.appid !== 2))
  check('deals view: counts and alerts follow the list', now.wantedCount === 2 && now.alerts.map(a => a.listId).join() === '7' && currentView(null, new Set()) === null)
  check('deals: 500+ reviews at 80%+ show', wellReviewed({ count: 500, pct: 80 }) === true)
  check('deals: 100% of a dozen reviews is hidden', wellReviewed({ count: 12, pct: 100 }) === false)
  check('deals: 50,000 reviews at 79% is hidden', wellReviewed({ count: 50000, pct: 79 }) === false)
  check('deals: no reviews is hidden', wellReviewed(null) === false)
  const good = { count: 50000, pct: 95 }
  check('deeper discount scores higher', dealScore({ pct: 80, reviews: good, match: 0.5 }) > dealScore({ pct: 20, reviews: good, match: 0.5 }))
  check('few reviews do not beat many', dealScore({ pct: 50, reviews: { count: 15, pct: 100 }, match: 0.5 }) < dealScore({ pct: 50, reviews: good, match: 0.5 }))
  check('your taste counts', dealScore({ pct: 50, reviews: good, match: 0.9 }) > dealScore({ pct: 50, reviews: good, match: 0.1 }))
  check('lowest ever beats a fake sale', dealScore({ pct: 50, reviews: good, match: 0.5, low: 'lowest' }) > dealScore({ pct: 50, reviews: good, match: 0.5, low: 'above' }))
  check('score stays 1..99', dealScore({ pct: 100, reviews: good, match: 5, low: 'lowest' }) === 99)
  check('price history verdicts', lowState({ lowest: 4.99, steamUsd: 4.99 }) === 'lowest' && lowState({ lowest: 4.99, steamUsd: 5.99 }) === 'near' && lowState({ lowest: 4.99, steamUsd: 9.99 }) === 'above' && lowState(null) === null)
  const vec = new Map([[1, 5], [2, 3]])
  check('taste match prefers shared tags', tasteMatch(vec, [{ id: 1 }, { id: 2 }]) > tasteMatch(vec, [{ id: 9 }, { id: 8 }]))
}

// One file with everything: pack and unpack round trip.
let packTest = null
console.log('\nkozo pack')
{
  const fs = require('fs')
  const pack = require(path.join(__dirname, '..', 'electron', 'services', 'kozoPack.js'))
  const dir = tempDir('kozo-pack-test-')
  packTest = (async () => {
    const src = path.join(dir, 'src'), dst = path.join(dir, 'dst')
    fs.mkdirSync(path.join(src, 'Game', 'vault', 'blobs'), { recursive: true })
    fs.writeFileSync(path.join(src, 'Game', 'vault', 'blobs', 'a.gz'), Buffer.alloc(3 * 1024 * 1024, 7))
    fs.writeFileSync(path.join(src, 'Game', 'empty.txt'), '')
    fs.writeFileSync(path.join(src, 'top.json'), '{"x":1}')
    const entries = [{ p: 'data.json', data: Buffer.from('{"app":"kozo"}') },
      ...pack.listFiles(src).map(rel => ({ p: `Saves/${rel}`, from: path.join(src, rel) })),
      { p: 'Saves/../evil.txt', data: Buffer.from('no') }]
    const file = path.join(dir, 'x.kozo')
    const destFor = p => pack.destInside(dst, p.slice(6))
    await pack.writePack(file, entries)
    {
      const r = await pack.readPack(file, { destFor })
      check('pack round trip keeps every file', r.files === 3 && fs.readFileSync(path.join(dst, 'Game', 'vault', 'blobs', 'a.gz')).equals(Buffer.alloc(3 * 1024 * 1024, 7)))
      check('pack keeps empty files and the data', fs.statSync(path.join(dst, 'Game', 'empty.txt')).size === 0 && String(r.data) === '{"app":"kozo"}')
      check('pack refuses paths that leave the folder', !fs.existsSync(path.join(dir, 'evil.txt')) && r.skipped === 1)
      fs.writeFileSync(path.join(dir, 'bad.kozo'), 'hello')
      check('pack rejects other files', await pack.readPack(path.join(dir, 'bad.kozo'), { destFor: () => null }).then(() => false, () => true))
    }
    // Names from someone else's file: nowhere outside the folder, whatever they are written with.
    const inside = ['Game/vault/blobs/a.gz', 'a b/ünï/x.sav', '..x/y'].every(p => pack.destInside(dst, p)?.startsWith(path.resolve(dst) + path.sep))
    const outside = ['x\\..\\..\\y', '..\\y', '../y', 'a/../../y', 'C:/Windows/x', 'C:x', '/x', '//server/share/x', '\\\\server\\x', 'a/.. /y', 'a/.../y', 'a:stream', '', 'a//b'].filter(p => pack.destInside(dst, p) !== null)
    check('pack: names that could lead outside are refused', inside && !outside.length, JSON.stringify(outside))
    // Cut short: nothing is written at all.
    const whole = fs.readFileSync(file), cut = path.join(dir, 'cut.kozo'), dst2 = path.join(dir, 'dst2')
    fs.writeFileSync(cut, whole.subarray(0, whole.length - 1000))
    const said = await pack.readPack(cut, { destFor: p => pack.destInside(dst2, p.slice(6)) }).then(() => '', e => e.message)
    check('pack: a file cut short is refused before anything is written', /cut short/.test(said) && !fs.existsSync(dst2), said)
    // A blob an older import cut off is replaced; a whole one and this PC's meta.json stay.
    const blob = path.join(dst, 'Game', 'vault', 'blobs', 'a.gz')
    fs.writeFileSync(blob, 'short')
    const again = await pack.readPack(file, { destFor, keep: pack.keepExisting })
    check('pack: a blob cut off before is written again', fs.statSync(blob).size === 3 * 1024 * 1024 && again.files >= 1)
    check('pack: a whole blob and meta.json stay', await pack.keepExisting('Saves/Game/vault/blobs/a.gz', blob, 3 * 1024 * 1024) && !(await pack.keepExisting('Saves/Game/vault/blobs/a.gz', blob, 5)) && await pack.keepExisting('Saves/Game/meta.json', blob, 5) && !(await pack.keepExisting('Saves/Game/meta.json', path.join(dir, 'none'), 5)))
    check('pack: no half-written file is left', !fs.readdirSync(path.dirname(blob)).some(n => n.endsWith('.kozo-part')))
  })().catch(e => check('pack test ran', false, e.message))
}

// Saves found on their own: junk filter and learning from a session.
console.log('\nsave detection')
{
  const { isJunk, pickChangedFolders } = require(path.join(__dirname, '..', 'electron', 'services', 'saveDetect.js'))
  const { buildMatcher } = require(path.join(__dirname, '..', 'electron', 'services', 'saveFinder.js'))
  check('logs, caches and crash dumps are junk', isJunk('Logs/game.log') && isJunk('ShaderCache/a.bin') && isJunk('Crashes/x.dmp') && isJunk('a/output.log'))
  check('save files are not', !isJunk('SaveGames/slot1.sav') && !isJunk('user_0.dat') && !isJunk('Profiles/settings.json'))
  check('game data is never a save', isJunk('Paks/pakchunk0.pak') && isJunk('bin/game.exe') && isJunk('Mods/x/a.json') && isJunk('Binaries/Win64/a.dll'))
  const { librariesFrom } = require(path.join(__dirname, '..', 'electron', 'services', 'installCheck.js'))
  check('Steam libraries: each once, Steam first', librariesFrom('C:\\Steam', '"0" { "path" "c:\\\\steam" } "1" { "path" "E:\\\\SteamLibrary" }').join('|') === 'C:\\Steam|E:\\SteamLibrary' && librariesFrom('C:\\Steam', '').length === 1)
  const { gameBases } = require(path.join(__dirname, '..', 'electron', 'services', 'saveManifest.js'))
  const tops = [['C:\\Steam\\steamapps\\common\\PBZ\\steam', 'C:\\Steam\\steamapps\\common\\PBZ'], ['C:\\Games\\Cyberpunk 2077\\bin\\x64', 'C:\\Games\\Cyberpunk 2077'],
    ['C:\\Games\\HITMAN\\Retail', 'C:\\Games\\HITMAN'], ['E:\\Games\\Khazan\\BBQ\\Binaries\\Win64', 'E:\\Games\\Khazan'], ['D:\\Games\\Solo\\Binaries\\Win64', 'D:\\Games\\Solo'], ['E:\\Games\\Nine Sols', 'E:\\Games\\Nine Sols'], ['D:\\bin', 'D:\\bin']]
  const withEngine = (p) => p === 'E:\\Games\\Khazan\\Engine'
  check('the game\'s own folder is found from its exe', tops.every(([a, b]) => gameBases(a, withEngine).pop() === b && gameBases(a, withEngine)[0] === a), tops.map(([a]) => gameBases(a, withEngine).pop()).join(' | '))
  // What the maker's own backups held on 2026-12-24.
  const junk = ['Shaders/data.mdb', 'VideoCache/a.bk2_key=mlRq', 'MOTDCache/a.png', 'PaymentPackage/a.png', 'ShopImages/a.png', 'ShopData/' + 'a1'.repeat(32) + '.json',
    'PC_Steam/A/gamedata_all.bundle', 'Saved/X_PCD3D_SM6.upipelinecache', 'Saved/NewsfeedCache/a.jpg', '.sentry-native/metadata', 'vulkan/pipelines.cache', 'crash_reports/a.bin', 'downloadedData/picture/1', 'backtrace/crashpad/settings.dat']
  check('shaders, caches, shop art and downloads are junk', junk.every(isJunk), junk.filter(p => !isJunk(p)).join(' | '))
  const real = ['AutoSave-12/sav.dat', 'steam/AS-000.sav', 'PC_Steam/SaveData/0/player.sav', 'SaveGame/wraps/3777206267', '6144/GOWRSAVE0', 'saveData0/Zones/Forager.main.cin',
    'remote/win64_save/data00-1.bin', 'ExpandedShop.bin', '123456789/Restore_Points1/NODELrestoreData1.dat', 'players/g.cod25.1.0.b0', '0123456789ABCDEF0123456789ABCDEF', 'lief/lief.jaap']
  check('real saves are not', !real.some(isJunk), real.filter(isJunk).join(' | '))
  const MB = 1048576
  const { onlySaves } = require(path.join(__dirname, '..', 'electron', 'services', 'saveDetect.js'))
  const names = (list) => onlySaves(list).map(f => f.p).join()
  check('a folder of nothing but big pictures is left out', names([{ s: 0, p: 'Art/a.png', n: 9 * MB }, { s: 0, p: 'Art/b.png', n: 9 * MB }, { s: 0, p: 'slot.sav', n: 5 }]) === 'slot.sav')
  check('a save keeps its pictures', onlySaves([{ s: 0, p: 'gamesaves/a.png', n: 9 * MB }, { s: 0, p: 'x/a.png', n: 9 * MB }, { s: 0, p: 'x/a.sav', n: 5 }]).length === 3)
  check('small pictures that are the save stay (Spore)', onlySaves(Array.from({ length: 400 }, (_, i) => ({ s: 0, p: `Creatures/${i}.png`, n: 30000 }))).length === 400)
  check('a save that is one file stays', onlySaves([{ s: 0, p: '', n: 9 * MB }]).length === 1)
  const twice = pickChangedFolders([{ root: 'C:/Users/me/Documents/My Games', rel: 'Path of Exile 2/a.ini' }, { root: 'C:/Users/me/Documents', rel: 'My games/Path of Exile 2/a.ini' }], { score: buildMatcher({ name: 'Path of Exile 2' }) })
  check('one folder written two ways is one', twice.length === 1, twice.join(' | '))
  const root = 'C:/Users/me/AppData/LocalLow'
  const files = [
    { root, rel: 'Team Cherry/Hollow Knight Silksong/user1.dat' },
    { root, rel: 'Team Cherry/Hollow Knight Silksong/Player.log' },
    { root, rel: 'Unity/Analytics/x.json' },
    { root: 'C:/Users/me/Documents', rel: 'Some App/Saves/thing.sav' },
    { root: 'D:/Games/HKS', rel: 'save/slot.dat' },
  ]
  const dirs = pickChangedFolders(files, { score: buildMatcher({ name: 'Hollow Knight Silksong' }), installPath: 'D:/Games/HKS' })
  check('the folder named after the game is found', dirs.includes(root + '/Team Cherry/Hollow Knight Silksong'), dirs.join(' | '))
  check('a save folder in the install folder is found', dirs.includes('D:/Games/HKS/save'), dirs.join(' | '))
  check('other apps are ignored', !dirs.some(d => /Unity|Some App/.test(d)), dirs.join(' | '))
}

// Google Drive space: thin the cloud copy, oldest automatic first.
console.log('\ndrive budget')
{
  const { cloudPrunePlan } = require(path.join(__dirname, '..', 'electron', 'services', 'googleDrive.js'))
  const MB = 1024 * 1024
  const games = [{ key: 'A', snaps: [
    { id: 'new', createdAt: '2026-11-02', reason: 'after-play', blobs: [['x', 10 * MB], ['y', 5 * MB]] },
    { id: 'mid', createdAt: '2026-10-20', reason: 'after-play', blobs: [['x', 10 * MB], ['z', 20 * MB]] },
    { id: 'old', createdAt: '2026-10-01', reason: 'before-play', blobs: [['w', 30 * MB]] },
    { id: 'mine', createdAt: '2026-08-01', reason: 'manual', blobs: [['m', 1 * MB]] },
  ] }]
  const all = cloudPrunePlan(games, 0)
  check('no limit keeps everything', all.keep.size === 4 && !all.over)
  const p = cloudPrunePlan(games, 40 * MB)
  check('oldest automatic goes first', !p.keep.has('A|old') && p.keep.has('A|mid'), [...p.keep].join())
  check('shared files are counted once', p.bytes === 36 * MB, String(p.bytes / MB))
  const tight = cloudPrunePlan(games, 5 * MB)
  check('the newest and manual ones always stay', tight.keep.has('A|new') && tight.keep.has('A|mine') && tight.over, [...tight.keep].join())
  const over = cloudPrunePlan([{ key: 'B', snaps: [{ id: 'fresh', createdAt: '2026-11-02', reason: 'auto', bytes: 5000, blobs: [['f', MB]] }, { id: 'hours', createdAt: '2026-08-02', reason: 'auto', bytes: 90000, blobs: [['h', 9 * MB]] }] }], 2 * MB)
  const away = cloudPrunePlan([{ key: 'C', snaps: [{ id: 'now', createdAt: '2026-11-02', reason: 'auto', bytes: 9, blobs: [['a', MB]] }, { id: 'last', createdAt: '2026-05-02', reason: 'auto', bytes: 9, blobs: [['b', 9 * MB]] }] }], 2 * MB)
  check('Drive keeps the last backup from before a long break', away.keep.has('C|last'))
  check('Drive keeps the big save from before a game was started over', over.keep.has('B|hours') && over.keep.has('B|fresh'))
}

// Game-save backups: the smart history and the known save locations list.
console.log('\nsave backups')
{
  const vault = require(path.join(__dirname, '..', 'electron', 'services', 'saveVault.js'))
  const DAY = 86400000, now = Date.UTC(2026, 10, 2, 12)
  const at = (daysAgo, h = 0) => new Date(now - daysAgo * DAY - h * 3600000).toISOString()
  const snaps = [
    { id: 'a', createdAt: at(0), reason: 'after-play' },
    { id: 'b', createdAt: at(3), reason: 'before-play' },
    { id: 'c', createdAt: at(20, 1), reason: 'after-play' },
    { id: 'd', createdAt: at(20, 3), reason: 'after-play' },   // same day as c, older
    { id: 'e', createdAt: at(62), reason: 'after-play' },
    { id: 'f', createdAt: at(63), reason: 'after-play' },      // same week as e
    { id: 'g', createdAt: at(200), reason: 'after-play' },     // too old
    { id: 'h', createdAt: at(300), reason: 'manual' },         // manual: kept
  ]
  const drop = vault.prunePolicy(snaps, now).sort().join()
  check('smart history keeps recent, daily, weekly and manual', drop === 'd,f,g', drop)
  const over = [{ id: 'new', createdAt: at(0), reason: 'after-play', bytes: 9000 }, { id: 'old2', createdAt: at(200), reason: 'after-play', bytes: 90000 }, { id: 'old1', createdAt: at(210), reason: 'after-play', bytes: 88000 }]
  check('the save from before starting over survives', vault.prunePolicy(over, now).join() === 'old1', vault.prunePolicy(over, now).join())
  const back = [{ id: 'today', createdAt: at(0), reason: 'after-play', bytes: 9000 }, { id: 'last', createdAt: at(120), reason: 'after-play', bytes: 9000 }, { id: 'before', createdAt: at(121), reason: 'after-play', bytes: 9000 }]
  check('back after 4 months: the last backup from before stays', vault.prunePolicy(back, now).join() === 'before' && vault.keepAlways(back).has('last'), vault.prunePolicy(back, now).join())
  check('the newest backup always survives', !vault.prunePolicy([{ id: 'x', createdAt: at(400), reason: 'auto' }], now).length)

  // What a restore may write: restore points also come from .kozo files and picked folders.
  const H = 'a'.repeat(40), HOME = 'C:\\Users\\Me'
  const env = { home: HOME, documents: HOME + '\\Documents', appData: HOME + '\\AppData\\Roaming', localAppData: HOME + '\\AppData\\Local', userData: HOME + '\\AppData\\Roaming\\KoZo', backupRoot: 'D:\\KoZo Backup', programData: 'C:\\ProgramData', public: 'C:\\Users\\Public', programFiles: 'C:\\Program Files', programFilesX86: 'C:\\Program Files (x86)', windir: 'C:\\Windows' }
  const plan = (sources, files) => vault.restorePlan(sources, files, env)
  const saves = [HOME + '\\Documents\\My Games\\Dead Cells\\save', HOME + '\\AppData\\LocalLow\\Team Cherry\\Hollow Knight', 'C:\\Program Files (x86)\\Steam\\userdata\\123\\367520\\remote', 'D:\\Games\\Khazan\\Saved\\SaveGames']
  check('restore: ordinary save folders are allowed', saves.every(s => !plan([s], [{ s: 0, p: 'slot1/save.dat', h: H }]).refuse) && !plan([HOME + '\\AppData\\Roaming\\Game\\save.sav'], [{ s: 0, p: '', h: H }]).refuse)
  check('restore: ".." in a file name is refused', ['../../evil.bat', 'a/../../b', '..', 'x\\..\\y', 'C:/x', 'a//b'].every(p => plan([saves[0]], [{ s: 0, p, h: H }]).refuse))
  check('restore: the Startup folder, Windows and KoZo\'s own data are refused', [HOME + '\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup', 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\StartUp', 'C:\\Windows\\System32', HOME + '\\AppData\\Roaming\\KoZo', 'D:\\KoZo Backup\\Saves\\X'].every(s => plan([s], [{ s: 0, p: 'a.dat', h: H }]).refuse))
  check('restore: a drive or a shared folder is never swapped out whole', ['C:\\', 'D:\\', HOME, HOME + '\\Documents', HOME + '\\Documents\\My Games', HOME + '\\AppData\\Local', 'C:\\Program Files (x86)', 'relative\\path'].every(s => plan([s], [{ s: 0, p: 'a.dat', h: H }]).refuse))
  const mixed = plan([saves[0]], [{ s: 0, p: 'save.dat', h: H }, { s: 0, p: 'run.bat', h: H }, { s: 0, p: 'x/Game.lnk', h: H }])
  check('restore: files that can start a program are left out, the save is not', !mixed.refuse && [...mixed.skip].join() === '1,2', JSON.stringify([...mixed.skip]))
  check('restore: a damaged list is refused', !!plan([saves[0]], [{ s: 1, p: 'a', h: H }]).refuse && !!plan([saves[0]], [{ s: 0, p: 'a', h: '../x' }]).refuse && !!plan([saves[0]], [{ s: 0, p: '', h: H }, { s: 0, p: 'b', h: H }]).refuse && !!plan(null, []).refuse)

  const man = require(path.join(__dirname, '..', 'electron', 'services', 'saveManifest.js'))
  const compact = man.compactManifest({
    'Hollow Knight': {
      files: {
        '<winLocalAppDataLow>/Team Cherry/Hollow Knight/user*.dat': { tags: ['save'], when: [{ os: 'windows' }] },
        '<winLocalAppDataLow>/Team Cherry/Hollow Knight/*.log': { tags: ['config'] },
        '<home>/.config/unity3d/Team Cherry/Hollow Knight': { tags: ['save'], when: [{ os: 'linux' }] },
      },
      steam: { id: 367520 },
    },
    'No Files Game': { steam: { id: 1 } },
  })
  check('manifest keeps only Windows save paths', compact.length === 1 && compact[0].f.length === 1 && compact[0].s[0] === 367520, JSON.stringify(compact))
  const ph = { '<winLocalAppDataLow>': 'C:\\Users\\Me\\AppData\\LocalLow', '<base>': null, '<storeUserId>': '*' }
  check('placeholders fill in', man.fillPattern('<winLocalAppDataLow>/Team Cherry/x', ph) === path.join('C:\\Users\\Me\\AppData\\LocalLow', 'Team Cherry', 'x'))
  check('a placeholder with no value drops the path', man.fillPattern('<base>/saves', ph) === null)
}

// The save list, read a game at a time (the whole file at once took 350 MB on the first start).
async function manifestReaderTests() {
  console.log('\nsave list reader')
  const fs = require('fs')
  const { reduceFile, reduceInWorker } = require(path.join(__dirname, '..', 'electron', 'services', 'manifestWorker.js'))
  const { compactManifest } = require(path.join(__dirname, '..', 'electron', 'services', 'saveManifest.js'))
  const file = path.join(tempDir('kozo-manifest-'), 'list.yaml')
  const text = [
    '---', '"! Odd: Name #1":', '  files:', '    "<base>/save":', '      tags:', '        - save', '  steam:', '    id: 11',
    'No Files:', '  steam:', '    id: 12',
    'Plain Game:', '  files:', '    "<winAppData>/Plain/*.sav":', '      tags:', '        - save', '      when:', '        - os: windows',
    '    "<home>/.config/plain":', '      tags:', '        - save', '  installDir:', '    Plain: {}',
    'Last Game:', '  files:', '    "<base>/cfg.ini":', '      tags:', '        - config', '        - save', '',
  ].join('\n')
  try {
    fs.writeFileSync(file, text)
    const whole = JSON.stringify(compactManifest(require('js-yaml').load(text)))
    const own = await reduceFile(file), worker = await reduceInWorker(file)
    check('save list: a game at a time gives what the whole file gives', own.games.length === 3 && JSON.stringify(own.games) === whole, JSON.stringify(own.games))
    check('save list: the same from the worker', JSON.stringify(worker.games) === whole && worker.skipped === 0)
    fs.writeFileSync(file, text.replace('Plain Game:', 'Broken Game:\n  files: [\nPlain Game:').replace(/\n/g, '\r\n'))
    const bad = await reduceFile(file)
    check('save list: one broken game is left out, not the list', bad.skipped === 1 && JSON.stringify(bad.games) === whole, JSON.stringify(bad))
  } finally { try { fs.unlinkSync(file) } catch {} }
}

// ── Discord Rich Presence (against a fake Discord pipe) ──────────────────────
async function discordTests() {
  console.log('\ndiscordPresence')
  const stub = (rel, exports) => {
    const p = require.resolve(path.join(__dirname, '..', 'electron', rel))
    require.cache[p] = { id: p, filename: p, loaded: true, exports }
  }
  const settings = { discord_presence: '1', discord_client_id: '123456789' }
  stub('db/queries/settings.js', { getSetting: (k) => settings[k] ?? null, setSetting() {} })
  const sessions = new Map()
  let onChange = null
  stub('services/processWatcher.js', { getActiveSessions: () => sessions, onChange: (cb) => { onChange = cb } })
  stub('db/queries/games.js', { getGame: () => ({ name: 'Hades', total_playtime_seconds: 7 * 3600, banner_url: 'https://cdn.example/h.jpg' }) })
  stub('services/xp.js', { computeXp: () => ({ level: 15 }) })
  const dp = require(path.join(__dirname, '..', 'electron', 'services', 'discordPresence.js'))

  const [frames] = dp._decode(Buffer.concat([dp._encode(1, { a: 1 }), dp._encode(2, { b: 2 }), Buffer.from([1, 0])]))
  check('frames round-trip, partial frame held back', frames.length === 2 && frames[0].op === 1 && frames[1].data.b === 2)

  const net = require('net')
  const got = []
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0)
    sock.on('data', (chunk) => {
      const [fs, rest] = dp._decode(Buffer.concat([buf, chunk]))
      buf = rest
      for (const f of fs) {
        got.push(f)
        if (f.op === 0) sock.write(dp._encode(1, { cmd: 'DISPATCH', evt: 'READY', data: {} }))
      }
    })
    sock.on('error', () => {})
  })
  const listening = await new Promise((res) => {
    server.once('error', () => res(false))
    server.listen('\\\\?\\pipe\\discord-ipc-0', () => res(true))
  })
  if (!listening) { console.log('  SKIP  Discord is running here (pipe in use)'); return }
  const wait = (ms) => new Promise(r => setTimeout(r, ms))

  dp.start()
  sessions.set(1, { game_id: 1, started_at: new Date(Date.now() - 60000).toISOString(), game_name: 'Hades' })
  onChange()
  await wait(400)
  const hello = got.find(f => f.op === 0)
  check('handshake sends the Application ID', hello?.data?.client_id === '123456789')
  const act = got.filter(f => f.data?.cmd === 'SET_ACTIVITY').pop()?.data?.args?.activity
  check('activity shows the game name', act?.details === 'Hades', JSON.stringify(act))
  check('activity shows level and hours', act?.state === 'KoZo level 15 · 7h played', act?.state)
  check('member list shows the game, not the app', act?.status_display_type === 2)
  check('status is connected', dp.getStatus() === 'connected')

  sessions.clear()
  onChange()
  await wait(300)
  const last = got.filter(f => f.data?.cmd === 'SET_ACTIVITY').pop()?.data?.args?.activity
  check('activity cleared when play stops', last === null)
  dp.stop()
  server.close()
}

// ── Achievement icon links ───────────────────────────────────────────────────
console.log('\nprice alerts')
{
  const { moneyText, targetState, alertChanges } = require(path.join(__dirname, '..', 'electron', 'services', 'deals.js'))
  check('money: dollars', moneyText(1000, '$19.99') === '$10.00')
  check('money: comma decimals, symbol after', moneyText(1000, '19,99€') === '10,00€')
  check('money: no decimals, thousands', moneyText(100000, '₹ 1,299') === '₹ 1,000')
  check('money: yen', moneyText(120000, '¥ 1,200') === '¥ 1,200')
  check('money: space thousands', moneyText(12000000, 'Rp 120 000') === 'Rp 120 000')
  check('money: two letter symbol', moneyText(2999, 'R$ 29,99') === 'R$ 29,99')
  check('money: symbol with a dollar sign stays', moneyText(500, 'CDN$ 9.99') === 'CDN$ 5.00')
  check('money: no sample still gives a number', moneyText(1250, null) === '12.50')

  check('alert: no target', targetState({ final: 100, target: null }) === null)
  check('alert: above the target waits', targetState({ final: 1100, target: 1000, targetCc: 'US', cc: 'US' }) === 'waiting')
  check('alert: exactly the target counts', targetState({ final: 1000, target: 1000, targetCc: 'US', cc: 'US' }) === 'reached')
  check('alert: under the target counts', targetState({ final: 999, target: 1000 }) === 'reached')
  check('alert: free counts', targetState({ final: 0, target: 1000 }) === 'reached')
  check('alert: another currency is never compared', targetState({ final: 1, target: 1000, targetCc: 'US', cc: 'DE' }) === 'currency')
  check('alert: no price from Steam is unknown', targetState({ final: null, target: 1000 }) === 'unknown')

  const ch = alertChanges([
    { id: 'new', state: 'reached', hit: false }, { id: 'told', state: 'reached', hit: true },
    { id: 'back', state: 'waiting', hit: true }, { id: 'wait', state: 'waiting', hit: false },
    { id: 'gone', state: 'unknown', hit: true }, { id: 'money', state: 'currency', hit: true },
  ])
  check('alert: speaks once when reached', ch.fire.map(a => a.id).join() === 'new')
  check('alert: can speak again only after going back above', ch.clear.map(a => a.id).join() === 'back')

  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'money.js'), 'utf8').replace(/export function/g, 'function')
  const parseMoney = new Function(src + '; return parseMoney')()
  check('typed: whole number', parseMoney('10') === 1000)
  check('typed: dot decimals', parseMoney('9.99') === 999)
  check('typed: comma decimals', parseMoney('9,99') === 999)
  check('typed: one decimal', parseMoney('9.5') === 950)
  check('typed: symbol and thousands', parseMoney('$ 1,299') === 129900)
  check('typed: european thousands', parseMoney('1.299,50') === 129950)
  check('typed: no number', parseMoney('abc') === null && parseMoney('') === null)
}

console.log('\ngame news')
{
  const { newsBlocks, shapeNews } = require(path.join(__dirname, '..', 'electron', 'services', 'steamNews.js'))
  // The markup as Steam really sends it (Cyberpunk 2077, Balatro).
  const real = '[h1]Deckbuilders Fest![/h1][p][/p][p]Enjoy 20% off during &amp; after [b]Steam[/b] Fest.[/p][p][img src="{STEAM_CLAN_IMAGE}/44150325/d899.jpg"][/img][dynamiclink href="https://store.steampowered.com/app/2379780/Balatro/"][/dynamiclink][/p][previewyoutube="uMzXH1QJx6M;full"][/previewyoutube][list][*][p][Console] Fixed a [url=https://x.y]crash[/url][/p][/*][*]Older style item[/list][img]{STEAM_CLAN_IMAGE}/1/old.png[/img][p]End[/p]'
  const b = newsBlocks(real)
  const types = b.map(x => x.type).join()
  check('news: block order', types === 'h,p,img,link,link,li,li,img,p', types)
  check('news: heading text', b[0].text === 'Deckbuilders Fest!')
  check('news: formatting goes, text and entities stay', b[1].text === 'Enjoy 20% off during & after Steam Fest.', b[1].text)
  check('news: image placeholder becomes a real address', b[2].src === 'https://clan.fastly.steamstatic.com/images/44150325/d899.jpg', b[2].src)
  check('news: old image style too', b[7].src === 'https://clan.fastly.steamstatic.com/images/1/old.png', b[7].src)
  check('news: store link', b[3].href === 'https://store.steampowered.com/app/2379780/Balatro/')
  check('news: video link', b[4].href === 'https://www.youtube.com/watch?v=uMzXH1QJx6M')
  check('news: words in brackets stay', b[5].text === '[Console] Fixed a crash', b[5].text)
  check('news: older list style', b[6].text === 'Older style item')
  check('news: a <p> tag word is not a tag', newsBlocks('[patch] and [points]')[0].text === '[patch] and [points]')
  check('news: raw html stays out', newsBlocks('<script>x</script>Hi<br>there')[0].text === 'xHi there')
  check('news: only https images', newsBlocks('[img]http://a.b/c.jpg[/img]').length === 0 && newsBlocks('[img]{STEAM_APP_IMAGE}/c.jpg[/img]').length === 0)
  check('news: only https links', newsBlocks('[dynamiclink href="javascript:alert(1)"][/dynamiclink]').length === 0)
  check('news: nothing gives nothing', newsBlocks('').length === 0 && newsBlocks(null).length === 0)
  {
    // A real Call of Duty patch post is this long: past the limit, no raw markup.
    const long = newsBlocks('[list]' + '[*][p]A change[/p][/*]'.repeat(800) + '[/list]')
    check('news: a very long post has no raw markup left', long.every(b => !/\[\/?[*p]|\[\/?list/.test(b.text || '')), long.find(b => /\[/.test(b.text || ''))?.text?.slice(0, 60))
    check('news: a very long post says the rest is on Steam', /on Steam/.test(long[long.length - 1].text) && long.length <= 603, long.length)
    const fits = newsBlocks('[list]' + '[*][p]A change[/p][/*]'.repeat(50) + '[/list]')
    check('news: a normal list is all there, with no such note', fits.length === 50 && !fits.some(b => /on Steam/.test(b.text)), fits.length)
  }
  const [one] = shapeNews([{ gid: '5', title: 'A &amp; B', url: 'https://x.y/1', date: 100, tags: ['patchnotes'], contents: '[p]' + 'word '.repeat(80) + '[/p]' }])
  check('news: shape', one.id === '5' && one.title === 'A & B' && one.date === 100000 && one.patch === true)
  check('news: short excerpt', one.excerpt.length <= 203 && one.excerpt.endsWith('...'), String(one.excerpt.length))
  check('news: not patch notes without the tag', shapeNews([{ gid: 1, tags: [], contents: '' }])[0].patch === false)
  check('news: a bad address is dropped', shapeNews([{ gid: 1, url: 'javascript:x', contents: '' }])[0].url === null)
}

console.log('\nwishlist')
{
  const { wishlistNew, wishlistStatus, releaseText } = require(path.join(__dirname, '..', 'electron', 'services', 'wishlist.js'))
  const items = [{ appid: 1, added: 10 }, { appid: 2, added: 30 }, { appid: 3, added: 20 }, { appid: 2, added: 30 }, { appid: 0 }, { appid: 'x' }]
  check('wishlist: newest first, repeats and bad ids out', wishlistNew(items, [], []).map(i => i.appid).join() === '2,3,1')
  check('wishlist: on the list stays out', wishlistNew(items, [2], []).map(i => i.appid).join() === '3,1')
  check('wishlist: owned stays out', wishlistNew(items, [], [3]).map(i => i.appid).join() === '2,1')
  check('wishlist: ids as text match too', wishlistNew([{ appid: 5 }], ['5'], []).length === 0)
  const now = Date.UTC(2026, 5, 1)
  check('wishlist: not out yet = upcoming', wishlistStatus({ releasedAt: now + 1000 }, now) === 'upcoming')
  check('wishlist: out = want to play', wishlistStatus({ releasedAt: now - 1000 }, now) === 'want_to_play')
  check('wishlist: marked coming soon = upcoming', wishlistStatus({ release: { soon: true, ts: now - 1000 } }, now) === 'upcoming')
  check('wishlist: no date = want to play', wishlistStatus({}, now) === 'want_to_play')
  check('wishlist: a message date stays', releaseText({ release: { text: 'When it is done' } }) === 'When it is done')
  check('wishlist: a vague year stays vague', releaseText({ release: { ts: Date.UTC(2027, 5, 15), display: 'date_year' } }) === '2027')
  check('wishlist: a vague month stays vague', /^[A-Z][a-z]{2} 2027$/.test(releaseText({ release: { ts: Date.UTC(2027, 5, 15), display: 'date_month' } })))
  check('wishlist: a real date is precise', /^[A-Z][a-z]{2} \d{1,2}, 2027$/.test(releaseText({ release: { ts: Date.UTC(2027, 5, 15), display: 'date_full' } })))
  check('wishlist: no date gives none', releaseText({}) === null)
}

console.log('\nbreak reminder')
{
  const { breakDue } = require(path.join(__dirname, '..', 'electron', 'services', 'breakReminder.js'))
  const H = 3600
  let r = breakDue({ activeSec: 5, everySec: H, state: null })
  check('break: nothing at the start', r.due === false && r.state.stage === 0)
  r = breakDue({ activeSec: H - 1, everySec: H, state: r.state })
  check('break: not before the time', r.due === false)
  r = breakDue({ activeSec: H, everySec: H, state: r.state })
  check('break: at the time', r.due === true)
  r = breakDue({ activeSec: H + 5, everySec: H, state: r.state })
  check('break: only once for that hour', r.due === false)
  r = breakDue({ activeSec: 2 * H, everySec: H, paused: true, state: r.state })
  check('break: waits while paused', r.due === false)
  r = breakDue({ activeSec: 2 * H + 5, everySec: H, state: r.state })
  check('break: speaks when back from a pause', r.due === true)
  check('break: KoZo restarting mid-session stays quiet', breakDue({ activeSec: 5 * H, everySec: H, state: null }).due === false)
  const changed = breakDue({ activeSec: 3 * H, everySec: 2 * H, state: { everySec: H, stage: 2 } })
  check('break: changing the setting stays quiet', changed.due === false && changed.state.everySec === 2 * H)
  check('break: off', breakDue({ activeSec: 9 * H, everySec: 0, state: { everySec: H, stage: 1 } }).due === false)
  check('break: off clears it', breakDue({ activeSec: 9 * H, everySec: 0, state: { everySec: H, stage: 1 } }).state === null)
  check('break: a negative time is no time', breakDue({ activeSec: -50, everySec: H, state: { everySec: H, stage: 0 } }).due === false)
}

console.log('\nyour year')
{
  const { longestStreak, busiestMonth } = require(path.join(__dirname, '..', 'electron', 'db', 'queries', 'yearReview.js'))
  check('streak: none', longestStreak([]) === 0)
  check('streak: one day', longestStreak(['2026-03-01']) === 1)
  check('streak: days in a row', longestStreak(['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-09']) === 3)
  check('streak: any order, repeats ignored', longestStreak(['2026-03-03', '2026-03-01', '2026-03-02', '2026-03-02']) === 3)
  check('streak: across a month', longestStreak(['2026-01-31', '2026-02-01']) === 2)
  check('streak: across clock changes', longestStreak(['2026-03-28', '2026-03-29', '2026-03-30', '2026-10-24', '2026-10-25', '2026-10-26']) === 3)
  check('streak: across a leap day', longestStreak(['2028-02-28', '2028-02-29', '2028-03-01']) === 3)
  check('busiest: none played', busiestMonth(Array(12).fill(0)) === null)
  check('busiest: 1 to 12', busiestMonth([0, 5, 9, 2, 0, 0, 0, 0, 0, 0, 0, 0]) === 3)
  check('busiest: last month', busiestMonth([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9]) === 12)
}

console.log('\nachIconUrl')
{
  const { achIconUrl } = require(path.join(__dirname, '..', 'electron', 'db', 'achIcons.js'))
  const NEW = 'https://shared.fastly.steamstatic.com/community_assets/images/apps/2218750/abc.jpg'
  check('old server moves to the new one', achIconUrl('https://steamcdn-a.akamaihd.net/steamcommunity/public/images/apps/2218750/abc.jpg') === NEW)
  check('any host with the old path moves', achIconUrl('https://cdn.akamai.steamstatic.com/steamcommunity/public/images/apps/2218750/abc.jpg') === NEW)
  check('a new link stays as it is', achIconUrl(NEW) === NEW)
  check('an unrelated link stays as it is', achIconUrl('https://example.com/a.jpg') === 'https://example.com/a.jpg')
  check('no icon stays null', achIconUrl(null) === null && achIconUrl(undefined) === null)
}

console.log('\nachievement list without a key')
{
  const { schemaFromPublicList } = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const { isNameless } = require(path.join(__dirname, '..', 'electron', 'services', 'achievementSync.js'))
  const list = schemaFromPublicList(1245620, [
    { internal_name: 'ACH03', localized_name: 'Margit', localized_desc: 'Defeated Margit', icon: 'a.jpg', icon_gray: 'b.jpg', hidden: false },
    { internal_name: 'ACH01', localized_name: 'Elden Lord', localized_desc: 'A spoiler', icon: 'c.jpg', icon_gray: '', hidden: true },
    { internal_name: '', localized_name: 'No key' }, { internal_name: 'ACH09', localized_name: '' },
  ])
  check('real names, descriptions and both icons', list[0].name === 'ACH03' && list[0].displayName === 'Margit' && list[0].description === 'Defeated Margit'
    && list[0].icon === 'https://shared.fastly.steamstatic.com/community_assets/images/apps/1245620/a.jpg' && list[0].icongray.endsWith('/b.jpg'))
  check('a hidden one is marked and never spoiled', list[1].hidden === 1 && list[1].description === null && list[1].icongray.endsWith('/c.jpg'))
  check('no name yet: kept under its api name, so its unlock still counts', list.length === 3 && list[2].displayName === 'ACH09')
  check('no list at all is an empty one', schemaFromPublicList(1, undefined).length === 0)
  check('only api names = asked again', isNameless([{ icon_url: null }, { icon_url: null }]) && !isNameless([{ icon_url: null }, { icon_url: 'x' }]) && !isNameless([]))
}

// ── Switching away from a game ───────────────────────────────────────────────
console.log('\nforegroundProbe')
{
  const fp = require(path.join(__dirname, '..', 'electron', 'services', 'foregroundProbe.js'))
  const game = { exe_name: 'Game.exe', install_path: 'D:\\Games\\Halls\\' }
  const app = (name, at = 1000, pid = 77, p = 'C:\\Windows\\' + name + '.exe') => ({ pid, name, path: p, since: at })

  const f = fp.parseLine('F\t123\tChrome\tC:\\Apps\\chrome.exe', 5)
  check('parses a front app line', f && f.pid === 123 && f.name === 'chrome' && f.path === 'C:\\Apps\\chrome.exe' && f.since === 5)
  check('an elevated app with no path still parses', fp.parseLine('F\t9\tgame\t', 1)?.path === '')
  check('a heartbeat is not a front app', fp.parseLine('H') === null)

  check('own pid counts as the game', fp.isGameWindow(app('x', 0, 42), { pid: 42 }, game))
  check('exe name counts as the game', fp.isGameWindow(app('game'), { pid: 1 }, game))
  check('a file inside the install folder counts', fp.isGameWindow(app('launcher', 0, 7, 'd:\\games\\halls\\bin\\launcher.exe'), { pid: 1 }, game))
  check('a sibling folder with the same start does not', !fp.isGameWindow(app('x', 0, 7, 'D:\\Games\\Halls2\\x.exe'), { pid: 1 }, game))
  check('another app is not the game', !fp.isGameWindow(app('chrome'), { pid: 1 }, game))
  check('unknown front app is not the game', !fp.isGameWindow(null, { pid: 1 }, game))

  const inFront = app('game', 0, 42)
  let s = { pid: 42 }
  check('never seen in front: never away', fp.awaySeconds(s, game, app('chrome', 0), 60, 500000) === 0)
  check('in front: not away', fp.awaySeconds(s, game, inFront, 60, 1000) === 0 && s._seenInFront === true)
  check('under the limit: nothing taken off', fp.awaySeconds(s, game, app('chrome', 10000), 60, 40000) === 0)
  check('at the limit: the whole span counts', fp.awaySeconds(s, game, app('chrome', 10000), 60, 70000) === 60)
  check('another app keeps the same start', fp.awaySeconds(s, game, app('discord', 65000), 60, 90000) === 80)
  check('back in the game: not away', fp.awaySeconds(s, game, inFront, 60, 91000) === 0)
  check('then away again counts from the new start', fp.awaySeconds(s, game, app('chrome', 100000), 60, 130000) === 0)
  check('an unknown front app never counts as away', fp.awaySeconds(s, game, null, 60, 999000) === 0)
  s = { pid: 42, _seenInFront: true }
  check('setting off: never away', fp.awaySeconds(s, game, app('chrome', 0), 0, 999000) === 0)
  check('no probe running: no front app', fp.current() === null)

  let seen = null
  const off = fp.onChange(x => { seen = x })
  fp.onLine('F\t88\tgame\t', 1000)
  check('a report becomes the front app', fp.current(1500)?.pid === 88 && seen?.pid === 88)
  fp.onLine('H', 50000)
  check('a heartbeat keeps it fresh', fp.current(120000)?.pid === 88)
  check('no line for 90 s: unknown, so nothing is taken off', fp.current(150000) === null)
  fp.onLine('F\t99\tchrome\t', 200000)
  fp.reset()
  check('the process ending clears it', fp.current(200001) === null)
  off()

  const ci = require(path.join(__dirname, '..', 'electron', 'services', 'controllerInput.js'))
  check('a controller never used counts as idle', ci.msSinceInput() === Infinity)
  ci.noteInput()
  check('a controller just used is not idle', ci.msSinceInput() < 1000)
}

// ── A session's window ────────────────────────────────────────────────────────
// src/lib/sessionDetail.js is an ES module; load it as a plain function body.
console.log('\nsession window')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'sessionDetail.js'), 'utf8')
    .replace(/export function/g, 'function')
  const { pausedSeconds, sessionGroups } = new Function(src + '; return { pausedSeconds, sessionGroups }')()
  const at = (min) => new Date(Date.UTC(2026, 10, 4, 12, min)).toISOString()

  check('paused: what ran but did not count', pausedSeconds({ started_at: at(0), ended_at: at(120), duration_seconds: 3600 }) === 3600)
  check('paused: nothing when all of it counted', pausedSeconds({ started_at: at(0), ended_at: at(60), duration_seconds: 3600 }) === 0)
  check('paused: never below zero', pausedSeconds({ started_at: at(0), ended_at: at(10), duration_seconds: 3600 }) === 0)
  check('paused: a session with no end', pausedSeconds({ started_at: at(0), ended_at: null, duration_seconds: 0 }) === 0)
  check('paused: uses the clock, not the idle column saved late', pausedSeconds({ started_at: '2026-11-04T12:11:15.574Z', ended_at: '2026-11-04T14:23:01.943Z', duration_seconds: 3879, idle_seconds: 4002 }) === 4027)

  const achs = [
    { id: 10, session_id: 1, unlock_id: 1, unlocked_at: at(50) },
    { id: 11, session_id: 1, unlock_id: 2, unlocked_at: at(5) },
    { id: 12, session_id: 1, unlock_id: 3, unlocked_at: null },
    { id: 13, session_id: 2, unlock_id: 4, unlocked_at: at(210) },
    { id: 14, session_id: null, unlock_id: 5, unlocked_at: at(6) },
    { id: 15, session_id: null, unlock_id: null, unlocked_at: null },
    { id: 16, session_id: 1, unlock_id: null, unlocked_at: null },
  ]
  const later = { id: 2, started_at: at(200), ended_at: at(260), duration_seconds: 3600 }
  const earlier = { id: 1, started_at: at(0), ended_at: at(120), duration_seconds: 3600 }
  const one = sessionGroups([earlier], achs)
  check('a session: only what it earned, in the order it came', JSON.stringify(one.groups[0].unlocks.map(a => a.id)) === '[11,10,12]')
  check('a session: another session on the same day stays out', !one.groups[0].unlocks.some(a => a.id === 13))
  check('a session: an unlock with no link stays out', !one.groups[0].unlocks.some(a => a.id === 14))
  check('a session: totals', one.played === 3600 && one.paused === 3600 && one.unlocks === 3)
  const day = sessionGroups([later, earlier], achs)
  check('a day: earliest session first', JSON.stringify(day.groups.map(g => g.session.id)) === '[1,2]')
  check('a day: each session keeps its own', day.groups[0].unlocks.length === 3 && day.groups[1].unlocks.length === 1)
  check('a day: totals add up', day.played === 7200 && day.paused === 3600 && day.unlocks === 4)
  const input = [later, earlier]
  sessionGroups(input, achs)
  check('the page\'s own lists stay as they were', input[0] === later && achs[0].id === 10)
}

// ── Adding another PC's library ───────────────────────────────────────────────
console.log('\nlibrary merge')
{
  const { planMerge, planIsEmpty, gameResolver, nameKey } = require(path.join(__dirname, '..', 'electron', 'services', 'libraryMerge.js'))
// The laptop and the PC: ids collide on purpose. Game 4 is a different game on each.
const local = {
  games: [
    { id: 4, name: 'Laptop Only', steam_app_id: 100, exe_name: 'l.exe', total_playtime_seconds: 500, first_played_at: '2026-01-01T00:00:00.000Z', last_played_at: '2026-01-02T00:00:00.000Z' },
    { id: 5, name: 'Both By Id', steam_app_id: 200, exe_name: 'mine.exe', install_path: 'C:/mine', total_playtime_seconds: 1000, completion_status: 'playing', first_played_at: '2026-03-01T00:00:00.000Z', last_played_at: '2026-03-02T00:00:00.000Z' },
    { id: 6, name: 'Red Alert 2', steam_app_id: null, exe_name: 'ra2.exe', total_playtime_seconds: 0 },
  ],
  sessions: [{ id: 1, game_id: 5, started_at: '2026-03-01T00:00:00.000Z' }],
  achievements: [{ id: 1, game_id: 5, steam_api_name: 'A1' }, { id: 2, game_id: 5, steam_api_name: 'A2' }],
  achievement_unlocks: [{ id: 1, achievement_id: 1, session_id: 1, unlocked_at: '2026-03-01T01:00:00.000Z' }, { id: 2, achievement_id: 2, session_id: null, unlocked_at: '2026-01-01T00:00:00.000Z' }],
  game_list: [
    { id: 1, game_id: 4, steam_app_id: 100, name: 'Laptop Only', status: 'playing', rating: 5, display_order: 3 },
    { id: 2, game_id: 5, steam_app_id: 200, name: 'Both By Id', status: 'playing', rating: null, planned_month: null },
    { id: 3, game_id: null, steam_app_id: 777, name: 'Wanted Here', status: 'want_to_play' },
  ],
}
const pc = {
  app: 'kozo', install: 'pc',
  games: [
    { id: 4, name: 'Different Name, Same Id', steam_app_id: 200, exe_name: 'theirs.exe', install_path: 'D:/theirs', total_playtime_seconds: 9000, completion_status: 'finished', is_installed: 1 },
    { id: 5, name: 'PC Only', steam_app_id: 300, exe_name: 'p.exe', install_path: 'D:/here', total_playtime_seconds: 7200, is_installed: 1, banner_local_path: 'D:/art.jpg', hero_local_path: 'D:/h.jpg', save_paths: '["D:/s"]', first_played_at: '2026-02-01T00:00:00.000Z' },
    { id: 6, name: 'Red-Alert-2', steam_app_id: 2229830, exe_name: 'other.exe', total_playtime_seconds: 60 },
    { id: 7, name: 'Same Name', steam_app_id: 111, exe_name: 'x.exe', total_playtime_seconds: 0 },
    { id: 8, name: 'Old Game', steam_app_id: 400, exe_name: 'o.exe', is_archived: 1, total_playtime_seconds: 0 },
  ],
  sessions: [
    { id: 1, game_id: 4, started_at: '2026-03-01T00:00:00.000Z', ended_at: '2026-03-01T02:00:00.000Z', duration_seconds: 7200 },   // already here
    { id: 2, game_id: 4, started_at: '2026-02-20T00:00:00.000Z', ended_at: '2026-02-20T01:00:00.000Z', duration_seconds: 3600 },   // new, earlier
    { id: 3, game_id: 4, started_at: '2026-04-20T00:00:00.000Z', ended_at: '2026-04-20T00:30:00.000Z', duration_seconds: 1800 },   // new, later
    { id: 4, game_id: 4, started_at: '2026-05-01T00:00:00.000Z', ended_at: null, duration_seconds: null },                        // still running there
    { id: 5, game_id: 5, started_at: '2026-02-01T00:00:00.000Z', ended_at: '2026-02-01T02:00:00.000Z', duration_seconds: 7200 },
  ],
  achievements: [
    { id: 9, game_id: 4, steam_api_name: 'A1', display_name: 'One' },
    { id: 10, game_id: 4, steam_api_name: 'A2', display_name: 'Two' },
    { id: 11, game_id: 4, steam_api_name: 'A3', display_name: 'Three' },
    { id: 12, game_id: 5, steam_api_name: 'P1', display_name: 'Pee' },
  ],
  achievement_unlocks: [
    { id: 1, achievement_id: 9, session_id: 2, unlocked_at: '2026-02-20T00:30:00.000Z', source: 'steam_api' },   // earlier than here: wins
    { id: 2, achievement_id: 10, session_id: 2, unlocked_at: '2026-02-20T00:40:00.000Z', source: 'steam_api' },  // later than here: ours stays
    { id: 3, achievement_id: 11, session_id: 3, unlocked_at: '2026-04-20T00:10:00.000Z', source: 'crack' },
    { id: 4, achievement_id: 12, session_id: 5, unlocked_at: '2026-02-01T01:00:00.000Z', source: 'crack' },
  ],
  game_list: [
    { id: 1, game_id: 4, steam_app_id: 200, name: 'Different Name, Same Id', status: 'finished', rating: 9, planned_month: '2026-12', is_favorite: 1, price_target_cents: 500, price_target_cc: 'US', price_target_hit: 0 },
    { id: 2, game_id: 5, steam_app_id: 300, name: 'PC Only', status: 'playing' },
    { id: 3, game_id: null, steam_app_id: 777, name: 'wanted here!', status: 'finished' },       // same game, status stays ours
    { id: 4, game_id: null, steam_app_id: null, name: 'Laptop  Only', status: 'dropped' },       // by name, status stays ours
    { id: 5, game_id: null, steam_app_id: 888, name: 'New Wish', status: 'upcoming', release_watch: 1, category_id: 3 },
    { id: 6, game_id: null, steam_app_id: 888, name: 'New Wish', status: 'upcoming' },            // twice in the file
  ],
}

const plan = planMerge([pc], local, { exists: (p) => p === 'D:/here' })
const byName = (name) => plan.newGames.find(g => g.name === name)

check('name key: spelling', nameKey('Red-Alert-2') === nameKey('red alert 2') && nameKey('Foo: Bar!') === nameKey('foo bar'))
check('name key: other alphabets', nameKey('黒い砂漠') !== '' && nameKey('黒い砂漠') !== nameKey('原神'))
check('colliding ids: their game 4 becomes our game 5, by Steam id', !byName('Different Name, Same Id'))
check('same Steam id: no second game', plan.newGames.filter(g => g.steam_app_id === 200).length === 0)
check('new game added with a new id', byName('PC Only')?.id < 0)
check('the questions name every game that comes in', plan.counts.library.items.map(i => i.name).sort().join() === 'PC Only,Same Name' && plan.counts.list.items.length === 2, JSON.stringify(plan.counts))
check('and what each one brings', (() => { const i = plan.counts.library.items.find(x => x.name === 'PC Only'); return i.played === 7200 && i.seconds === 7200 && i.unlocks === 1 && i.steam_app_id === 300 })(), JSON.stringify(plan.counts.library.items))
check('another spelling is the same game', !byName('Red-Alert-2'))
check('no Steam id here, one there: filled in', plan.gameChanges.get(6)?.steam_app_id === 2229830)
check('new game: pictures and save folders of that PC dropped', byName('PC Only').banner_local_path === null && byName('PC Only').hero_local_path === null && byName('PC Only').save_paths === null)
check('new game: installed only when the folder is here', byName('PC Only').is_installed === 1)
check('new game: not here means not installed', byName('Same Name').is_installed === 0)
check('matched game keeps this PC\'s folder, exe and status', !('install_path' in (plan.gameChanges.get(5) || {})) && !('exe_name' in (plan.gameChanges.get(5) || {})) && !('completion_status' in (plan.gameChanges.get(5) || {})))
check('same start time is not added twice', plan.newSessions.filter(s => s.started_at === '2026-03-01T00:00:00.000Z').length === 0)
check('a session still running there is skipped', !plan.newSessions.some(s => !s.ended_at))
check('sessions moved to our game id', plan.newSessions.filter(s => s.game_id === 5).length === 2)
check('playtime grows only by what was added', plan.gameChanges.get(5)?.total_playtime_seconds === 1000 + 3600 + 1800, plan.gameChanges.get(5)?.total_playtime_seconds)
check('first played moves back, last played forward', plan.gameChanges.get(5)?.first_played_at === '2026-02-20T00:00:00.000Z' && plan.gameChanges.get(5)?.last_played_at === '2026-04-20T00:30:00.000Z')
check('a new game keeps its own playtime once', byName('PC Only').total_playtime_seconds === 7200)
check('achievement already here is not added', plan.newAchievements.filter(a => a.game_id === 5).map(a => a.steam_api_name).join() === 'A3')
check('earlier unlock wins, and points at the moved session', plan.unlockChanges.length === 1 && plan.unlockChanges[0].id === 1 && plan.unlockChanges[0].unlocked_at === '2026-02-20T00:30:00.000Z' && plan.unlockChanges[0].session_id < 0)
check('later unlock changes nothing', !plan.unlockChanges.some(c => c.id === 2))
check('new unlock points at its moved session', plan.newUnlocks.some(u => u.source === 'crack' && u.session_id < 0))
check('Game List: no duplicate of a game already here', !plan.newList.some(r => /Laptop|Wanted|Different/.test(r.name)))
check('Game List: twice in the file is added once', plan.newList.filter(r => r.steam_app_id === 888).length === 1)
check('Game List: this PC\'s status stays', ![...plan.listChanges.values()].some(c => 'status' in c))
check('Game List: empty fields are filled', plan.listChanges.get(2)?.rating === 9 && plan.listChanges.get(2)?.planned_month === '2026-12' && plan.listChanges.get(2)?.is_favorite === 1 && plan.listChanges.get(2)?.price_target_cents === 500)
check('Game List: a rating here is not replaced', !('rating' in (plan.listChanges.get(1) || {})))
check('Game List: a new row drops the old category', plan.newList.every(r => r.category_id === null))
check('Game List: a new row links our new game', plan.newList.find(r => r.name === 'PC Only')?.game_id === byName('PC Only').id)
check('Game List: new rows go after ours', plan.newList.every(r => r.display_order > 3))
check('counts: list', plan.counts.list.fresh === 2 && plan.counts.list.total === 5, JSON.stringify(plan.counts.list))
check('counts: library leaves archived games out', plan.counts.library.fresh === 2 && plan.counts.library.total === 4, JSON.stringify(plan.counts.library))
check('counts: new playtime and unlocks', plan.counts.library.seconds === 3600 + 1800 + 7200 && plan.counts.library.sessions === 3 && plan.counts.library.unlocks === 2, JSON.stringify(plan.counts.library))

// Same name under two Steam ids stays two games.
{
  const two = planMerge([{ games: [{ id: 1, name: 'Foo', steam_app_id: 2, exe_name: '' }] }], { games: [{ id: 1, name: 'Foo', steam_app_id: 1, exe_name: '' }] })
  check('same name, different Steam ids: two games', two.newGames.length === 1)
  const list = planMerge([{ game_list: [{ id: 1, name: 'Foo', steam_app_id: 2, status: 'want_to_play' }] }], { game_list: [{ id: 1, name: 'Foo', steam_app_id: 1, status: 'want_to_play' }] })
  check('same for a list row', list.newList.length === 1)
}

// The three questions in order, on an in-memory copy of what the database would hold.
function applyToMemory(tables, p) {
  const ids = new Map(); let next = 1000
  const real = (id) => (id != null && id < 0 ? ids.get(id) : id)
  const t = JSON.parse(JSON.stringify(tables))
  for (const g of p.newGames) { const id = next++; ids.set(g.id, id); t.games.push({ ...g, id }) }
  for (const [id, f] of p.gameChanges) Object.assign(t.games.find(g => g.id === id), f)
  for (const s of p.newSessions) { const id = next++; ids.set(s.id, id); t.sessions.push({ ...s, id, game_id: real(s.game_id) }) }
  for (const a of p.newAchievements) { const id = next++; ids.set(a.id, id); t.achievements.push({ ...a, id, game_id: real(a.game_id) }) }
  for (const u of p.newUnlocks) t.achievement_unlocks.push({ ...u, id: next++, achievement_id: real(u.achievement_id), session_id: real(u.session_id) })
  for (const c of p.unlockChanges) Object.assign(t.achievement_unlocks.find(u => u.id === c.id), { unlocked_at: c.unlocked_at, session_id: real(c.session_id) })
  for (const r of p.newList) t.game_list.push({ ...r, id: next++, game_id: real(r.game_id) })
  for (const [id, f] of p.listChanges) Object.assign(t.game_list.find(r => r.id === id), { ...f, ...('game_id' in f ? { game_id: real(f.game_id) } : {}) })
  return t
}
{
  const all = applyToMemory(local, plan)
  check('running it again adds nothing', planIsEmpty(planMerge([pc], all, { exists: () => true })), JSON.stringify([...planMerge([pc], all).gameChanges]))

  // Question 1 then question 2, what the window really does.
  const afterList = applyToMemory(local, planMerge([pc], local, { list: true, library: false }))
  check('Game List only: no games, sessions or achievements', afterList.games.length === local.games.length && afterList.sessions.length === local.sessions.length && afterList.achievements.length === local.achievements.length)
  check('Game List only: new rows are in, not linked to a game that is not here', afterList.game_list.find(r => r.name === 'PC Only')?.game_id === null)
  const q2 = planMerge([pc], afterList, { list: false, library: true })
  const afterBoth = applyToMemory(afterList, q2)
  const pcOnly = afterBoth.games.find(g => g.name === 'PC Only')
  check('then Library: the row from question 1 gets linked, not doubled', afterBoth.game_list.filter(r => r.steam_app_id === 300).length === 1 && afterBoth.game_list.find(r => r.steam_app_id === 300).game_id === pcOnly.id)
  check('then Library: same result as both at once', afterBoth.games.length === all.games.length && afterBoth.sessions.length === all.sessions.length && afterBoth.game_list.length === all.game_list.length)

  const onlyLib = applyToMemory(local, planMerge([pc], local, { list: false, library: true }))
  check('Library only: new games bring their rows', onlyLib.game_list.some(r => r.steam_app_id === 300))
  check('Library only: rows of other games stay out', !onlyLib.game_list.some(r => r.steam_app_id === 888))
  // What was removed on this PC is not offered again.
  const gone = [{ kind: 'library', name: 'pc only', steam_app_id: '300' }, { kind: 'list', name: 'PC Only', steam_app_id: '' }]
  const kept = planMerge([pc], local, { removed: gone }), whole = planMerge([pc], local, {})
  check('removed here: neither the game nor its row comes back, the rest does', whole.newGames.some(g => g.name === 'PC Only') && !kept.newGames.some(g => g.name === 'PC Only') && !kept.newList.some(r => r.name === 'PC Only') && kept.counts.library.fresh === whole.counts.library.fresh - 1 && kept.newGames.length === whole.newGames.length - 1)
  const listGone = planMerge([pc], local, { removed: gone.slice(1) })
  check('removed from the Game List only: a game the Library brings still has its row', listGone.newGames.some(g => g.name === 'PC Only') && listGone.newList.some(r => r.name === 'PC Only'))
  // Only the ticked games come in; hours for games already here come with any yes.
  const keyOf = (name) => whole.counts.library.items.find(i => i.name === name).key
  const one = planMerge([pc], local, { list: false, library: true, pick: { library: new Set([keyOf('PC Only')]) } })
  check('ticked: only that game, its own row and its hours', one.newGames.filter(g => !g.is_archived).map(g => g.name).join() === 'PC Only' && one.newList.some(r => r.name === 'PC Only') && one.gameChanges.get(5)?.total_playtime_seconds === 6400, one.newGames.map(g => g.name).join())
  const noGames = planMerge([pc], local, { list: false, library: true, pick: { library: new Set() } })
  check('ticked none: no new game, the hours of games here still', !noGames.newGames.some(g => !g.is_archived) && noGames.newSessions.length === 2)
  const wishKey = whole.counts.list.items.find(i => i.name === 'New Wish').key
  const wish = planMerge([pc], local, { list: true, library: false, pick: { list: new Set([wishKey]) } })
  check('ticked on the Game List: only that row', wish.newList.map(r => r.name).join() === 'New Wish')
  // Asked for in Backups, what was removed is there too, marked; ticked, it comes back.
  const marked = planMerge([pc], local, { removed: gone, markRemoved: true })
  check('asked for: a removed game is listed and marked', marked.counts.library.items.find(i => i.name === 'PC Only')?.removed === true && marked.counts.library.items.find(i => i.name === 'Same Name')?.removed === false)
  const back = planMerge([pc], local, { removed: gone, list: false, pick: { library: new Set([keyOf('PC Only')]) } })
  check('and a tick brings it back', back.newGames.some(g => g.name === 'PC Only'))
  check('neither: nothing', planIsEmpty(planMerge([pc], local, { list: false, library: false })))

  // Two other PCs that both have the same game.
  const third = { games: [{ id: 50, name: 'PC Only', steam_app_id: 300, exe_name: 'p.exe', total_playtime_seconds: 100 }], sessions: [{ id: 1, game_id: 50, started_at: '2026-06-01T00:00:00.000Z', ended_at: '2026-06-01T00:01:40.000Z', duration_seconds: 100 }], game_list: [{ id: 9, game_id: 50, steam_app_id: 300, name: 'PC Only', status: 'finished' }] }
  const twoPcs = planMerge([pc, third], local, {})
  check('two PCs with one game: added once', twoPcs.newGames.filter(g => g.steam_app_id === 300).length === 1 && twoPcs.newList.filter(r => r.steam_app_id === 300).length === 1)
  check('two PCs with one game: both playtimes count', twoPcs.newGames.find(g => g.steam_app_id === 300).total_playtime_seconds === 7300)
  check('two PCs: the session sits on the one new game', twoPcs.newSessions.filter(s => s.started_at === '2026-06-01T00:00:00.000Z')[0].game_id === twoPcs.newGames.find(g => g.steam_app_id === 300).id)
}

// An empty PC and an empty backup.
{
  const fresh = planMerge([pc], { games: [], sessions: [], achievements: [], achievement_unlocks: [], game_list: [] }, {})
  check('empty PC: everything comes in', fresh.newGames.length === 5 && fresh.newList.length === 5, JSON.stringify([fresh.newGames.length, fresh.newList.length]))
  check('empty backup: nothing', planIsEmpty(planMerge([{ app: 'kozo', games: [] }], local, {})))
}

// Which game a save folder belongs to here.
{
  const resolve = gameResolver([pc], local.games)
  check('folder: by name', resolve('Laptop Only') === 4)
  check('folder: another spelling', resolve('Red Alert-2') === 6)
  check('folder: their name, our game, through the Steam id', resolve('Different Name, Same Id') === 5)
  check('folder: game not here', resolve('Nothing Like It') === null)
}
}

// ── A library file per PC, and what Drive has that this PC lacks ──────────────
console.log('\ngoogle drive files')
{
  const { pickLibraries, missingSaves, notDropped, saveGames } = require(path.join(__dirname, '..', 'electron', 'services', 'googleDrive.js'))
  const f = (name, install, at, games = 1, list = 1) => ({ name, install, at, games, list })
  check('library: this PC\'s own file is never offered', pickLibraries([f('a', 'me', '2')], 'me').length === 0)
  check('library: an empty file is not offered', pickLibraries([f('a', 'pc', '2', 0, 0)], 'me').length === 0)
  check('library: only a Game List still counts', pickLibraries([f('a', 'pc', '2', 0, 3)], 'me').length === 1)
  check('library: the newest file per PC', pickLibraries([f('old', 'pc', '1'), f('new', 'pc', '2')], 'me').map(x => x.name).join() === 'new')
  check('library: two PCs, newest first', pickLibraries([f('a', 'one', '1'), f('b', 'two', '2')], 'me').map(x => x.name).join() === 'b,a')
  check('library: an old shared file from this PC stays out', pickLibraries([f('Data/kozo-autobackup.json', 'me', '9'), f('b', 'two', '2')], 'me').map(x => x.name).join() === 'b')
  check('library: an old file with no install id still counts', pickLibraries([f('old', null, '1')], 'me').length === 1)

  const remote = new Map([
    ['Saves/G/vault/meta.json', { id: 'm', size: 10 }],
    ['Saves/G/vault/snapshots/s.json', { id: 's', size: 20 }],
    ['Saves/G/vault/blobs/here.gz', { id: 'h', size: 30 }],
    ['Saves/G/vault/blobs/new.gz', { id: 'n', size: 40 }],
    ['Saves/../evil.gz', { id: 'e', size: 1 }],
    ['Saves/G/..\\evil.gz', { id: 'e2', size: 1 }],
    ['Data/kozo-library-x.json', { id: 'd', size: 1 }],
  ])
  const items = missingSaves(remote, 'C:/root', (p) => /here\.gz$/.test(p))
  check('saves: only what this PC lacks, nothing else', items.map(i => i.id).join() === 'n,s,m', items.map(i => i.id).join())
  check('saves: pieces, then restore points, then the owner', items[0].id === 'n' && items[2].id === 'm')
  const snapOf = (g, id) => ({ name: 'Saves/' + g + '/vault/snapshots/' + id + '.json', game: g, size: 10 })
  const three = [snapOf('A', '2026-01-02T03-04-05-000Z_manual'), snapOf('A', '2026-02-02T03-04-05-000Z_manual'), { name: 'Saves/A/vault/blobs/x.gz', game: 'A', size: 100 }, { name: 'Saves/B/vault/blobs/y.gz', game: 'B', size: 5 }]
  const named = saveGames(three, (g) => g === 'A')
  check('saves: each game by name, with its backups, size and newest date', named.length === 1 && named[0].name === 'A' && named[0].points === 2 && named[0].bytes === 120 && named[0].at === '2026-02-02T03:04:05Z' && named[0].here === true, JSON.stringify(named))
  const without = (noted, thinned) => saveGames(notDropped(three, new Set(noted), thinned))
  check('saves: one deleted here is not offered back, before Drive has dropped it', without([three[0].name + '!'])[0].points === 1 && without(['Saves/A/']).length === 0)
  check('saves: old ones KoZo thinned out here are not offered back', without([], [three[0].name, three[1].name]).length === 0)
}

// ── Where a restore point goes on another PC ──────────────────────────────────
console.log('\nsave paths')
{
  const { mapSource } = require(path.join(__dirname, '..', 'electron', 'services', 'saveVault.js'))
  const home = 'C:\\Users\\Laptop'
  check('path: another user name moves to this home', mapSource('C:\\Users\\Other\\AppData\\Roaming\\Game', home) === 'C:\\Users\\Laptop\\AppData\\Roaming\\Game')
  check('path: this home stays as written', mapSource('c:\\users\\laptop\\Saved Games\\X', home) === 'c:\\users\\laptop\\Saved Games\\X')
  check('path: Public is the same everywhere', mapSource('C:\\Users\\Public\\Documents\\X', home) === 'C:\\Users\\Public\\Documents\\X')
  check('path: a game folder stays', mapSource('D:\\Games\\X\\saves', home) === 'D:\\Games\\X\\saves')
  check('path: forward slashes', mapSource('C:/Users/Other/Game', home) === 'C:\\Users\\Laptop/Game')
  check('path: the home itself', mapSource('C:\\Users\\Other', home) === 'C:\\Users\\Laptop')
  check('path: a folder only starting with Users', mapSource('C:\\UsersOld\\Other\\X', home) === 'C:\\UsersOld\\Other\\X')
}

// ── A tool or an installer is not the game ────────────────────────────────────
console.log('\ntool exes')
{
  const { isHelperExe, pickBestExe } = require(path.join(__dirname, '..', 'electron', 'services', 'pcScanner.js'))
  for (const n of ['WorldBuilder.exe', 'CnCNet5_YR_Installer.exe', 'map-editor.exe', 'LevelEditor.exe', 'Editor.exe', 'game_editor.exe', 'Game_Setup.exe', 'ModKit.exe', 'unity_modtools.exe', 'crs-handler.exe']) check('tool: ' + n, isHelperExe(n))
  for (const n of ['Halls of Torment.exe', 'AlienShooter.exe', 'Atomic Exile.exe', 'generals.exe', 'gamemd.exe', 'Cyberpunk2077.exe', 'Builder.exe', 'WorldBox.exe', 'Fortnite.exe', 'Setup Your Base.exe', 'Red Dead Redemption 2.exe', 'Editorial.exe']) check('game: ' + n, !isHelperExe(n))
  check('tool: Scan PC prefers the game when there is one', pickBestExe([{ name: 'WorldBuilder.exe', size: 9e8 }, { name: 'generals.exe', size: 1e6 }], 'Zero Hour') === 'generals.exe')
  check('tool: a folder with only a tool still has an answer', pickBestExe([{ name: 'WorldBuilder.exe', size: 1 }], 'Zero Hour') === 'WorldBuilder.exe')
}

// ── Background color ───────────────────────────────────────────────────────
console.log('\nbackground color')
{
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'bgTone.js'), 'utf8').replace(/export function/g, 'function')
  const { bgTone, bgToneHex } = new Function(src + '; return { bgTone, bgToneHex }')()
  const hexOf = (h, s, v) => {
    const f = (n) => { const k = (n + h / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))).toString(16).padStart(2, '0') }
    return `#${f(5)}${f(3)}${f(1)}`
  }
  // The whole color square, for a few hues.
  const grid = []
  for (const h of [0, 120, 240, 300]) for (let s = 0; s <= 10; s++) for (let v = 0; v <= 10; v++) grid.push(hexOf(h, s / 10, v / 10))
  check('bg: a dark or colorful pick stays dark', grid.filter(c => !bgTone(c).light).every(c => { const t = bgTone(c); return t.l >= 4 && t.l <= 16 && t.s <= 55 }))
  check('bg: a light pick stays light', grid.filter(c => bgTone(c).light).every(c => { const t = bgTone(c); return t.l >= 84 && t.l <= 100 && t.s <= 70 }))
  {
    const L = (hex) => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] }
    const ratio = (a, b) => { const x = L(a), y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
    const lights = []
    for (let h = 0; h < 360; h += 15) for (const s of [0, 0.5, 1]) for (const l of [0.7, 0.8, 0.9, 1]) {
      const a = s * Math.min(l, 1 - l), f = (n) => { const k = (n + h / 30) % 12; return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, '0') }
      lights.push(bgToneHex('#' + f(0) + f(8) + f(4)))
    }
    const worst = Math.min(...lights.map(b => ratio('#50536a', b)))
    check('bg: on a light pick the quiet text is readable', worst >= 4, worst.toFixed(2))
    check('bg: on a light pick the main text is easy to read', Math.min(...lights.map(b => ratio('#15161d', b))) >= 7)
    check('bg: a pale pink stays pink', (() => { const x = bgToneHex('#ffd6e0'); return parseInt(x.slice(1, 3), 16) - parseInt(x.slice(3, 5), 16) >= 25 })(), bgToneHex('#ffd6e0'))
  }
  check('bg: white gives white', bgToneHex('#ffffff') === '#ffffff' && bgTone('#ffffff').light, bgToneHex('#ffffff'))
  check('bg: light gray and pale pink give a light KoZo', bgTone('#d0d0d0').light && bgTone('#ffd6e0').light)
  check('bg: pure red, black and mid gray stay dark', !bgTone('#ff0000').light && !bgTone('#000000').light && !bgTone('#808080').light)
  check('bg: white, gray and black all differ', new Set(['#ffffff', '#808080', '#000000'].map(bgToneHex)).size === 3, ['#ffffff', '#808080', '#000000'].map(bgToneHex).join())
  // The bug: most of the square landed on one color.
  const row = (h, v) => new Set(Array.from({ length: 11 }, (_, s) => bgToneHex(hexOf(h, s / 10, v)))).size
  check('bg: along the top of the square the color keeps changing', row(0, 1) >= 10, row(0, 1))
  const down = new Set(Array.from({ length: 11 }, (_, v) => bgToneHex(hexOf(200, 0.8, v / 10)))).size
  check('bg: down the square the color keeps changing', down >= 10, down)
  const hues = new Set([0, 60, 120, 180, 240, 300].map(h => bgToneHex(hexOf(h, 1, 1)))).size
  check('bg: every hue is its own color', hues === 6, hues)
  const red = bgToneHex('#ff0000')
  check('bg: red comes out red', parseInt(red.slice(1, 3), 16) > parseInt(red.slice(3, 5), 16) * 2, red)
  const blue = bgToneHex('#2060ff')
  check('bg: blue comes out blue', parseInt(blue.slice(5, 7), 16) > parseInt(blue.slice(1, 3), 16) * 2, blue)
  check('bg: a broken value still gives a color', bgToneHex('nonsense').startsWith('#'))
  // Contrast against the lightest surface a pick can reach (+5.5% lightness).
  const lum = (hex) => {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(x => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4))
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
  }
  const contrast = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
  const lightest = hexOf(0, 0, 0.215)
  check('bg: quiet text is readable on the lightest shade', contrast('#9292b0', lightest) >= 3, contrast('#9292b0', lightest).toFixed(2))
  check('bg: main text is easy to read on it', contrast('#ececf8', lightest) >= 7, contrast('#ececf8', lightest).toFixed(2))
}

// ── Another PC has something new ───────────────────────────────────────────
console.log('\ndrive news')
{
  const { newsSince } = require(path.join(__dirname, '..', 'electron', 'services', 'libraryMerge.js'))
  const zero = { list: 0, games: 0, sessions: 0, unlocks: 0, saves: 0 }
  check('news: nothing there, nothing new', newsSince(zero, null).isNew === false)
  check('news: a first look at another PC is news', newsSince({ ...zero, list: 2 }, null).isNew === true)
  check('news: the same counts are not news twice', newsSince({ ...zero, list: 2 }, { ...zero, list: 2 }).isNew === false)
  check('news: one more game is news', newsSince({ ...zero, list: 3 }, { ...zero, list: 2 }).isNew === true)
  check('news: fewer is not news (a yes brought them in)', newsSince({ ...zero, list: 1 }, { ...zero, list: 30 }).isNew === false)
  const after = newsSince(zero, { ...zero, list: 30 })
  check('news: after a yes, what comes later is new again', newsSince({ ...zero, list: 1 }, after.seen).isNew === true)
  check('news: a saved game counts too', newsSince({ ...zero, saves: 1 }, zero).isNew === true)
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'driveNews.js'), 'utf8')
    .replace(/^import .*$/m, '').replace(/export function/g, 'function')
  const { driveNewsText } = new Function('formatPlaytime', src + '; return { driveNewsText }')((s) => `${Math.round(s / 3600)}h`)
  const pc = [{ name: 'DESKTOP-ABC' }]
  check('news: the bar names the PC and what is new', driveNewsText({ pcs: pc, list: { fresh: 2 }, library: { fresh: 1, seconds: 7200, sessions: 3, unlocks: 1 }, saves: { games: 1 } })
    === 'DESKTOP-ABC has something new: 2 games on the Game List, 1 game in the Library, 2h of play, 1 achievement, saves for 1 game.')
  check('news: several PCs read right', driveNewsText({ pcs: [{ name: 'A' }, { name: 'B' }], list: { fresh: 1 } }) === 'Your other PCs have something new: 1 game on the Game List.')
  check('news: no dashes in its text', !/[\u2013\u2014]/.test(driveNewsText({ pcs: pc, list: { fresh: 1 } })))
}

// ── Play and the watched file never starts ─────────────────────────────────
console.log('\nplay check')
{
  const { candidatesFor, launchAfterPick, savedFileIsWrong } = require(path.join(__dirname, '..', 'electron', 'services', 'launchCheck.js'))
  const base = { watched: 'launcher.exe', deny: new Set(['explorer.exe', 'smartscreen.exe']), isHelper: (n) => /crashpad|unins|editor/i.test(n), isGame: (f) => !/cncnetqm|clientdx/i.test(f) }
  const found = candidatesFor({ ...base,
    running: [{ name: 'gamemd.exe' }, { name: 'Discord.exe' }, { name: 'smartscreen.exe' }, { name: 'newtool.exe' }, { name: 'CnCNetQM.exe' }, { name: 'clientdx.exe' }, { name: 'editor.exe' }],
    inFolder: [{ name: 'gamemd.exe', dir: 'C:\\G' }, { name: 'launcher.exe', dir: 'C:\\G' }, { name: 'editor.exe', dir: 'C:\\G' }, { name: 'CnCNetQM.exe', dir: 'C:\\G\\Qt' }, { name: 'clientdx.exe', dir: 'C:\\G\\R' }],
  })
  check('check: a running game file in the game folder is offered', found[0]?.exe_name === 'gamemd.exe' && found[0].install_path === 'C:\\G')
  check('check: nothing else', found.length === 1, found.map(f => f.exe_name).join())
  check('check: a Windows program that started after Play is never offered', !found.some(f => f.exe_name === 'smartscreen.exe'))
  check('check: an online client in the folder is not the game', !found.some(f => /cncnetqm|clientdx/i.test(f.exe_name)))
  check('check: what merely started after Play is not offered', !found.some(f => f.exe_name === 'newtool.exe'))
  check('check: not running, not offered', candidatesFor({ ...base, running: [], inFolder: [{ name: 'gamemd.exe', dir: 'C:\\G' }] }).length === 0)
  check('check: at most five', candidatesFor({ ...base, running: Array.from({ length: 9 }, (_, i) => ({ name: `g${i}.exe` })), inFolder: Array.from({ length: 9 }, (_, i) => ({ name: `g${i}.exe`, dir: 'C:\\G' })) }).length === 5)
  const pick = { oldFile: 'C:\\G\\launcher.exe', oldExists: true, newFile: 'C:\\G\\game.exe', oldIsTool: false, hasLauncher: false }
  check('pick: what started the game keeps starting it', launchAfterPick(pick) === 'C:\\G\\launcher.exe')
  check('pick: not if it is gone', launchAfterPick({ ...pick, oldExists: false }) === null)
  check('pick: not if it was a tool', launchAfterPick({ ...pick, oldIsTool: true }) === null)
  check('pick: not when a launcher is already set', launchAfterPick({ ...pick, hasLauncher: true }) === null)
  const seen = { savedThere: true, savedIsTool: false, seenIsTool: false, seenIsGame: true, hasLauncher: false }
  check('running by itself: asks when the saved file is gone, a tool or a launcher', savedFileIsWrong({ ...seen, savedThere: false }) && savedFileIsWrong({ ...seen, savedIsTool: true }))
  check('running by itself: never when the saved game file is there, or what runs is a tool', !savedFileIsWrong(seen) && !savedFileIsWrong({ ...seen, savedThere: false, seenIsTool: true }) && !savedFileIsWrong({ ...seen, savedThere: false, seenIsGame: false }) && !savedFileIsWrong({ ...seen, savedIsTool: true, hasLauncher: true }))
  check('pick: not when it is the same file', launchAfterPick({ ...pick, newFile: 'c:\\g\\LAUNCHER.exe' }) === null)
}

// ── Is it the game? What Scan PC may use ─────────────────────────────────────
console.log('\ngame file check')
{
  const fs = require('fs')
  const ec = require(path.join(__dirname, '..', 'electron', 'services', 'exeCheck.js'))
  const scanner = require(path.join(__dirname, '..', 'electron', 'services', 'pcScanner.js'))
  // The smallest program the reader accepts: headers, one section, an import table.
  const fakeExe = (dlls, pad = 0) => {
    const raw = 0x400, va = 0x1000
    const desc = Buffer.alloc((dlls.length + 1) * 20)
    let at = desc.length
    const names = dlls.map((d, i) => { const b = Buffer.from(d + '\0', 'latin1'); desc.writeUInt32LE(va + at, i * 20 + 12); at += b.length; return b })
    const body = Buffer.concat([desc, ...names])
    const head = Buffer.alloc(raw)
    head.write('MZ', 0, 'latin1'); head.writeUInt32LE(0x80, 0x3c)
    head.write('PE\0\0', 0x80, 'latin1'); head.writeUInt16LE(1, 0x86); head.writeUInt16LE(0xe0, 0x94)
    head.writeUInt16LE(0x10b, 0x98)
    head.writeUInt32LE(va, 0x98 + 96 + 8); head.writeUInt32LE(body.length, 0x98 + 96 + 12)
    const sec = 0x98 + 0xe0
    head.writeUInt32LE(body.length, sec + 8); head.writeUInt32LE(va, sec + 12); head.writeUInt32LE(body.length, sec + 16); head.writeUInt32LE(raw, sec + 20)
    return Buffer.concat([head, body, Buffer.alloc(pad)])
  }
  // Not under Temp: Scan PC never looks inside a temp folder.
  const root = tempDir('kozo-scan-test-', require('os').homedir())
  const put = (rel, buf = Buffer.alloc(16)) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); return f }
  try {
    const draws = put('reader/game.exe', fakeExe(['KERNEL32.dll', 'ddraw.dll', 'DSOUND.dll']))
    const plain = put('reader/plain.exe', fakeExe(['KERNEL32.dll', 'USER32.dll']))
    check('reader: lists what a program loads', ec.readImports(draws)?.dlls.join() === 'kernel32.dll,ddraw.dll,dsound.dll', ec.readImports(draws)?.dlls.join())
    check('reader: something that is no program', ec.readImports(put('reader/x.exe', Buffer.from('not a program'))) === null)
    check('reader: a file that is not there', ec.readImports(path.join(root, 'nope.exe')) === null)
    check('reader: graphics or game sound count', ec.loadsGameParts(['d3d11.dll']) && ec.loadsGameParts(['dinput8.dll']) && ec.loadsGameParts(['binkw32.dll']) && ec.loadsGameParts(['steam_api64.dll']))
    check('reader: everyday libraries do not', !ec.loadsGameParts(['kernel32.dll', 'user32.dll', 'mscoree.dll', 'qt5core.dll']))
    check('reader: an engine starter counts by the files beside it', ec.engineBeside('Bar.exe', ['UnityPlayer.dll']) && ec.engineBeside('Bar.exe', ['Bar.pck']) && ec.engineBeside('Bar.exe', ['Bar_Data']))
    check('reader: and nothing else beside it does', !ec.engineBeside('Bar.exe', ['readme.txt', 'foo.dll']))
    check('reader: the two kinds of file', ec.looksLikeGame(draws) && !ec.looksLikeGame(plain))

    // The folder that went wrong: only a map editor and a settings helper, a wrapper around it.
    put('zh-wrapper/Zero Hour/WorldBuilder.exe', fakeExe(['mss32.dll']))
    put('zh-wrapper/Zero Hour/RedistInstallers/Options_Helper/Options_INI_Helper.exe', fakeExe(['USER32.dll']))
    put('zh-wrapper/Zero Hour/_CommonRedist/DirectX/DXSETUP.exe', fakeExe(['USER32.dll']))
    const [zh] = scanner.scanFolder(path.join(root, 'zh-wrapper'))
    check('scan: only tools means no game file', zh?.no_game_file === true && zh.exe_name === null, JSON.stringify(zh))
    check('scan: and never a helper', zh?.exe_name !== 'Options_INI_Helper.exe')
    check('scan: an installer folder is not looked in', !scanner.collectExes(path.join(root, 'zh-wrapper'), 4).some(e => e.name === 'Options_INI_Helper.exe'))
    check('tool: a helper by name', scanner.isHelperExe('Options_INI_Helper.exe') && scanner.isHelperExe('settings-helper.exe'))

    // Red Alert 2: the 5 MB game beside a 100 MB installer and an online client.
    put('ra2/Game/gamemd-spawn.exe', fakeExe(['ddraw.dll', 'DSOUND.dll'], 5000))
    put('ra2/Game/CnCNet5_YR_Installer.exe', fakeExe(['KERNEL32.dll'], 90000))
    put('ra2/Game/CnCNetYRLauncher.exe', fakeExe(['mscoree.dll']))
    put('ra2/Game/YuriScreenResolution.exe', fakeExe(['USER32.dll'], 9000))
    put('ra2/Game/Syringe.exe', fakeExe(['KERNEL32.dll'], 8000))
    put('ra2/Game/Qt/CnCNetQM.exe', fakeExe(['Qt5Core.dll'], 40000))
    const [ra2] = scanner.scanFolder(path.join(root, 'ra2'))
    check('scan: what loads a game beats what is big', ra2?.exe_name === 'gamemd-spawn.exe', ra2?.exe_name)
    check('scan: and it is sure of it', !ra2?.exe_unsure && !ra2?.no_game_file)
    check('scan: its own folder', ra2?.install_path === path.join(root, 'ra2', 'Game'), ra2?.install_path)

    put('Halls Game/Halls Game.exe', fakeExe(['KERNEL32.dll']))
    const [named] = scanner.scanFolder(path.join(root, 'Halls Game'))
    check('scan: an exe named after the game is fine with a small starter', named?.exe_name === 'Halls Game.exe' && !named.exe_unsure)

    put('unity-one/Bar.exe', fakeExe(['KERNEL32.dll'])); put('unity-one/UnityPlayer.dll')
    const [unity] = scanner.scanFolder(path.join(root, 'unity-one'))
    check('scan: an engine starter is fine', unity?.exe_name === 'Bar.exe' && !unity.exe_unsure)

    put('odd-folder/Thing.exe', fakeExe(['KERNEL32.dll']))
    const [odd] = scanner.scanFolder(path.join(root, 'odd-folder'))
    check('scan: no sign of a game means not sure, never ticked for you', odd?.exe_name === 'Thing.exe' && odd.exe_unsure === true, JSON.stringify(odd))

    put('deep-one/Launcher.exe', fakeExe(['KERNEL32.dll']))
    put('deep-one/bin/Real.exe', fakeExe(['d3d9.dll']))
    const [deep] = scanner.scanFolder(path.join(root, 'deep-one'))
    check('scan: the game further in beats a starter with no sign', deep?.exe_name === 'Real.exe' && deep.install_path === path.join(root, 'deep-one', 'bin'), deep?.exe_name)

    put('direct-one/Setup_Tool_Setup.exe', fakeExe(['KERNEL32.dll']))
    put('direct-one/bin/Good.exe', fakeExe(['d3d9.dll']))
    const [direct] = scanner.scanFolder(path.join(root, 'direct-one'))
    check('scan: a tool in the folder does not beat the game further in', direct?.exe_name === 'Good.exe', direct?.exe_name)

    // Dead Space (a repack): the game file, plus two crack copies of it under NoDVD and a
    // checksum tool under _Redist. It came out as a library of games, and the copies as new
    // games named "0xZeOn" and "voices38".
    const ds = (rel, buf) => put('Games/Dead Space/' + rel, buf)
    ds('Dead Space.exe', fakeExe(['d3d12.dll', 'steam_api64.dll'], 4096)); ds('steam_api64.dll'); ds('unins000.exe', fakeExe(['KERNEL32.dll']))
    ds('steam_settings/steam_appid.txt', Buffer.from('1693980'))
    ds('NoDVD/0xZeOn/Dead Space.exe', fakeExe(['d3d12.dll', 'steam_api64.dll'], 4096)); ds('NoDVD/0xZeOn/steam_settings/steam_appid.txt', Buffer.from('1941540'))
    ds('NoDVD/voices38/Dead Space.exe', fakeExe(['d3d12.dll', 'steam_api64.dll'], 4096)); ds('NoDVD/voices38/steam_settings/steam_appid.txt', Buffer.from('1693980'))
    ds('_Redist/QuickSFV.EXE', fakeExe(['KERNEL32.dll'])); ds('_Redist/dxwebsetup.exe', fakeExe(['KERNEL32.dll']))
    ds('x64/D3D12Core.dll')
    put('Games/Other Game/Other Game.exe', fakeExe(['d3d11.dll']))
    const dsScan = scanner.scanFolder(path.join(root, 'Games'))
    const dsGame = dsScan.find(g => /Dead Space/.test(g.install_path))
    check('scan: crack copies inside a game folder are that game, not new ones',
      dsScan.filter(g => /Dead Space/.test(g.install_path)).length === 1 && !dsScan.some(g => /voices38|0xZeOn|NoDVD|_Redist/i.test(g.name + g.install_path)),
      JSON.stringify(dsScan.map(g => [g.name, g.install_path])))
    check('scan: and it has the game\'s own name, file and Steam id',
      dsGame?.name === 'Dead Space' && dsGame.exe_name === 'Dead Space.exe' && dsGame.install_path === path.join(root, 'Games', 'Dead Space') && dsGame.steam_app_id === '1693980',
      JSON.stringify(dsGame && [dsGame.name, dsGame.exe_name, dsGame.install_path, dsGame.steam_app_id]))
    check('scan: a folder of games beside it is still a folder of games', dsScan.some(g => g.name === 'Other Game') && dsScan.length === 2, JSON.stringify(dsScan.map(g => g.name)))

    // HITMAN with Peacock and Simple Mod Framework in its folder: the folders of tools made it a
    // library of games, and each tool came out as HITMAN.
    const hm = (rel, buf) => put('Modded/Games/HITMAN/' + rel, buf)
    hm('Launcher.exe', fakeExe(['d3d11.dll'], 4096)); hm('Retail/HITMAN3.exe', fakeExe(['d3d12.dll', 'steam_api64.dll'], 8192))
    hm('Peacock/PeacockPatcher.exe', fakeExe(['KERNEL32.dll'])); hm('Simple Mod Framework/Mod Manager.exe', fakeExe(['d3d11.dll'], 9000))
    hm('Simple Mod Framework/Third-Party/rpkg-cli.exe', fakeExe(['KERNEL32.dll'])); hm('_Redist/QuickSFV.EXE', fakeExe(['KERNEL32.dll']))
    put('Modded/Games/Next Game/Next Game.exe', fakeExe(['d3d11.dll']))
    const hmScan = scanner.scanFolder(path.join(root, 'Modded', 'Games'))
    const hmGame = hmScan.filter(g => /HITMAN/.test(g.install_path))
    check('scan: a game with mod tools in its folder is one game', hmGame.length === 1 && hmScan.length === 2 && hmGame[0].exe_name === 'HITMAN3.exe' && hmGame[0].install_path.endsWith('Retail'), JSON.stringify(hmScan.map(g => [g.name, g.exe_name, g.install_path])))
    const hmMenu = (hmGame[0]?.exe_choices || []).map(c => c.exe_name)
    check('scan: "Change game file" lists the game and its launcher first, and nothing from a mod folder', hmMenu[0] === 'HITMAN3.exe' && hmMenu[1] === 'Launcher.exe' && !hmMenu.some(n => /rpkg|Mod Manager|Quick/.test(n)), hmMenu.join())
    const lone = scanner.exeChoices([{ name: 'a.exe', dir: 'C:\\G\\Mods', size: 1 }], null, 'C:\\G')
    check('scan: with no sure game file, every file is still offered', lone.length === 1)
    check('scan: mod tools are tools, games are not', ['PeacockPatcher.exe', 'Mod Manager.exe', 'ModOrganizer.exe', 'QuickSFV.EXE'].every(scanner.isHelperExe) && !['HITMAN3.exe', 'ModernWarfare.exe', 'Patchwork.exe'].some(scanner.isHelperExe))

    // RPG Maker MV and MZ: a package.json beside the game file is NW.js, not someone's project.
    put('Maker/Games/Small Story/Game.exe', fakeExe(['KERNEL32.dll'])); put('Maker/Games/Small Story/nw.dll'); put('Maker/Games/Small Story/package.json'); put('Maker/Games/Small Story/www/index.html')
    put('Maker/Games/My Project/tool.exe', fakeExe(['KERNEL32.dll'])); put('Maker/Games/My Project/package.json')
    const mk = scanner.scanFolder(path.join(root, 'Maker', 'Games'))
    check('scan: an RPG Maker game is a game, a project folder is not', mk.length === 1 && mk[0].exe_name === 'Game.exe', JSON.stringify(mk.map(g => [g.name, g.exe_name])))

    // A download's own files can carry another game's Steam id.
    const idOf = (name, exe, more = {}) => ({ name, exe_name: exe, detected_type: 'Cracked', steam_app_id: '1', ...more })
    check('scan: another game\'s Steam id is seen', scanner.isOtherGamesId(idOf('Quiet Garden', 'QuietGarden.exe'), 'Star Fleet Command II'))
    check('scan: a codename, a shorter name or a launcher\'s game keeps its id',
      !scanner.isOtherGamesId(idOf('P3R', 'P3R.exe'), 'Persona 3 Reload') && !scanner.isOtherGamesId(idOf('Nine Sols', 'NineSols.exe'), 'Nine Sols') &&
      !scanner.isOtherGamesId(idOf('Khazan', 'BBQ-Win64-Shipping.exe'), 'The First Berserker: Khazan') && !scanner.isOtherGamesId(idOf('Quiet Garden', 'QuietGarden.exe'), null) &&
      !scanner.isOtherGamesId(idOf('Quiet Garden', 'QuietGarden.exe', { detected_type: 'Steam' }), 'Star Fleet Command II'))

    // Same game?
    const same = scanner.sameGameFolder
    check('folder: the same one', same('C:\\Games\\Foo', 'c:/games/foo/'))
    check('folder: one inside the other', same('C:\\Games\\Foo\\Bar', 'C:\\Games\\Foo') && same('C:\\Games\\Foo', 'C:\\Games\\Foo\\Redist\\Helper'))
    check('folder: side by side is not', !same('C:\\Games\\Foo', 'C:\\Games\\Foobar'))
    check('folder: a library of games is not one game', !same('C:\\Games', 'C:\\Games\\Foo') && !same('C:\\', 'C:\\Foo'))
    check('folder: nothing is not a match', !same('', 'C:\\Games\\Foo') && !same(null, null))

    const sgdb = require(path.join(__dirname, '..', 'electron', 'services', 'steamGridDb.js'))
    check('name: punctuation does not make another game', sgdb.nameKey('Command and Conquer Generals Zero Hour') === sgdb.nameKey('Command & Conquer: Generals - Zero Hour'))
    check('name: other games stay other', sgdb.nameKey('Red Alert 2') !== sgdb.nameKey('Red Alert 3'))
    check('name: the real name when the search is sure', sgdb.officialName({ name: 'Command & Conquer: Generals – Zero Hour', score: 1 }) === 'Command & Conquer: Generals - Zero Hour')
    check('name: not when it is not', sgdb.officialName({ name: 'Something', score: 0.6 }) === null && sgdb.officialName(null) === null)

    // Scan PC and the launchers are one list.
    const { mergeLauncherGames } = require(path.join(__dirname, '..', 'electron', 'services', 'launcherImport.js'))
    const merged = mergeLauncherGames(
      [{ name: 'Folder Only', install_path: 'C:\\Games\\A' }, { name: 'Hades', install_path: 'D:\\Epic Games\\Hades\\', exe_name: 'x.exe', detected_type: 'Cracked' }],
      [{ name: 'Hades', install_path: 'd:/epic games/hades', detected_type: 'Epic', launch_uri: 'com.epicgames://x' }, { name: 'Forza', install_path: 'E:\\Xbox\\Forza', detected_type: 'Xbox' }])
    check('launchers: a game in both is the launcher\'s', merged.filter(g => g.name === 'Hades').length === 1 && merged.find(g => g.name === 'Hades').launch_uri === 'com.epicgames://x')
    check('launchers: the rest are added', merged.length === 3 && merged.some(g => g.name === 'Forza' && g.isInstalled))
    check('launchers: folder games stay', merged[0].name === 'Folder Only')

    // ── Scan PC and games already in KoZo (services/scanPlan.js) ──
    // Phantom Blade Zero: the game sits under a folder named "steam", next to a bigger archiver.
    put('steamapps/common/PBZ/steam/PBZ.exe', fakeExe(['d3d12.dll', 'steam_api64.dll'], 4096))
    put('steamapps/common/PBZ/ProjectPBZ/Binaries/Win64/8za_v2.exe', fakeExe(['KERNEL32.dll'], 20000))
    const [pbz] = scanner.scanFolder(path.join(root, 'steamapps', 'common', 'PBZ'))
    check('scan: a game kept under a folder named steam is found', pbz?.exe_name === 'PBZ.exe', JSON.stringify(pbz && { exe: pbz.exe_name, choices: pbz.exe_choices?.map(c => c.exe_name) }))
    check('scan: an archiver is a tool', scanner.isHelperExe('8za_v2.exe') && scanner.isHelperExe('7za.exe') && scanner.isHelperExe('7z.exe') && !scanner.isHelperExe('7 Days to Die.exe') && !scanner.isHelperExe('Za.exe'))
    const choices = pbz?.exe_choices || []
    check('scan: every file is offered, the pick first and tools last', choices[0]?.exe_name === 'PBZ.exe' && choices[0].sure && choices.at(-1)?.exe_name === '8za_v2.exe' && choices.at(-1).tool && choices[0].rel === 'steam', JSON.stringify(choices))
    check('scan: each entry knows its game folder', pbz?.game_root === path.join(root, 'steamapps', 'common', 'PBZ'))
    const uSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'utils.js'), 'utf8')
    const sSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'services', 'pcScanner.js'), 'utf8')
    const lines = (src) => src.slice(src.indexOf('HELPER_EXE_RE = new RegExp(['), src.indexOf("].join('|'), 'i')", src.indexOf('HELPER_EXE_RE'))).split(/\r?\n/).map(l => l.replace(/\/\/.*$/, '').trim()).filter(l => /^'/.test(l))
    // The app's copy also calls a launcher a tool (exeLooksLikeTool); the scanner may start from one.
    check('scan: the tool list is the same in the app and the scanner', lines(uSrc).map(l => l.replace('launcher|', '')).join() === lines(sSrc).join(), lines(uSrc).length + ' vs ' + lines(sSrc).length)

    const plan = require(path.join(__dirname, '..', 'electron', 'services', 'scanPlan.js'))
    const there = new Set()
    const exists = (p) => there.has(String(p).toLowerCase())
    const G = (p) => 'C:\\Games\\' + p
    const result = (name, dir, exe, more = {}) => ({ name, install_path: G(dir), game_root: G(dir), exe_name: exe, detected_type: 'Cracked',
      exe_choices: [{ exe_name: exe, dir: G(dir), rel: '', size: 1, tool: false, sure: true }, ...(more.extra || [])], ...more })
    const rows = [
      { id: 1, name: 'Smoke Removed', install_path: G('Smoke Removed'), exe_name: 'Removed.exe', is_archived: 1, is_installed: 0 },
      { id: 2, name: 'Smoke Removed', install_path: G('Elsewhere'), exe_name: 'Removed.exe', is_archived: 0, is_installed: 1, total_playtime_seconds: 10 },
      { id: 3, name: 'Smoke: Moved™', install_path: 'C:\\Old\\Smoke Moved', exe_name: 'Moved.exe', is_archived: 0, is_installed: 0 },
      { id: 4, name: 'Smoke Tool', install_path: G('Smoke Tool'), exe_name: 'WorldBuilder.exe', is_archived: 0, is_installed: 1 },
    ]
    check('match: the same folder wins over the name', plan.matchRow(result('Other Name', 'Smoke Removed', 'Removed.exe'), rows)?.row.id === 1)
    check('match: by name, a game in the Library beats a removed one', plan.matchRow({ name: 'Smoke Removed', install_path: 'D:\\X' }, rows)?.row.id === 2)
    check('match: a row matched once is not taken again', plan.matchRow({ name: 'Smoke Removed', install_path: 'D:\\X' }, rows, new Set([2]))?.row.id === 1)
    check('match: the same words make the same game', plan.matchRow(result('Smoke - Moved', 'Smoke - Moved', 'Moved.exe'), rows)?.row.id === 3)
    check('match: nothing alike, no match', plan.matchRow(result('Brand New', 'Brand New', 'New.exe'), rows) === null)

    there.add(G('smoke removed').toLowerCase())
    const archived = plan.planChanges(result('Smoke Removed', 'Smoke Removed', 'Removed.exe'), rows[0], { exists })
    check('plan: a removed game is offered back, never changed by the scan', archived.offer.restore && !Object.keys(archived.auto).length && archived.offer.installed, JSON.stringify(archived))
    const moved = plan.planChanges(result('Smoke - Moved', 'Smoke - Moved', 'Moved.exe'), rows[2], { exists })
    check('plan: the same file in a new folder is fixed by the scan, the file kept', moved.auto.folder?.to === G('Smoke - Moved') && !moved.offer.exe && !moved.offer.folder, JSON.stringify(moved))
    const offline = plan.planChanges(result('Smoke - Moved', 'Smoke - Moved', 'Moved.exe'), rows[2], { exists, driveGone: () => true })
    check('plan: nothing moves while the old drive is unplugged', !offline.auto.folder && !offline.offer.folder && !offline.offer.installed, JSON.stringify(offline))
    const newFile = plan.planChanges(result('Smoke - Moved', 'Smoke - Moved', 'Other.exe'), rows[2], { exists })
    check('plan: a new folder with another file is offered, not done', !newFile.auto.folder && newFile.offer.folder && newFile.offer.exe?.to === 'Other.exe', JSON.stringify(newFile))
    there.add(G('smoke tool').toLowerCase())
    const tool = plan.planChanges(result('Smoke Tool', 'Smoke Tool', 'Smoke Wrong.exe', { extra: [{ exe_name: 'WorldBuilder.exe', dir: G('Smoke Tool'), tool: true }] }), rows[3], { exists })
    check('plan: a tool stored as the game gets a better file offered', tool.offer.exe?.from === 'WorldBuilder.exe' && tool.offer.exe.to === 'Smoke Wrong.exe' && !tool.auto.installed, JSON.stringify(tool))
    // The file KoZo already watches is still in its folder: never swapped for another one.
    there.add(G('smoke own').toLowerCase()); there.add(G('smoke own\\own.exe').toLowerCase())
    const ownRow = { id: 6, name: 'Smoke Own', install_path: G('Smoke Own'), exe_name: 'Own.exe', is_archived: 0, is_installed: 1 }
    const own = plan.planChanges(result('Smoke Own', 'Smoke Own', 'Other.exe'), ownRow, { exists })
    check('plan: a game whose own file is still there keeps it', !own.offer.exe && !own.offer.folder, JSON.stringify(own))
    // And one that was swapped for a tool gets the real file back, with the folder it is in.
    const retail = G('Smoke Own\\Retail')
    const swapped = plan.planChanges(result('Smoke Own', 'Smoke Own', 'Real.exe', { install_path: retail, exe_choices: [{ exe_name: 'Real.exe', dir: retail, rel: 'Retail', size: 1, tool: false, sure: true }] }),
      { ...ownRow, exe_name: 'PeacockPatcher.exe' }, { exists })
    check('plan: a mod tool stored as the game is offered the real file, in its folder', swapped.offer.exe?.to === 'Real.exe' && swapped.offer.folder?.to === retail, JSON.stringify(swapped))
    there.add(G('smoke own\\launcher.exe').toLowerCase())
    const viaLauncher = plan.planChanges(result('Smoke Own', 'Smoke Own', 'Real.exe', { extra: [{ exe_name: 'Launcher.exe', dir: G('Smoke Own'), sure: true }] }), { ...ownRow, exe_name: 'Launcher.exe' }, { exists })
    check('plan: a launcher stored as the game is offered the game file', viaLauncher.offer.exe?.to === 'Real.exe', JSON.stringify(viaLauncher))
    const unsure = plan.planChanges(result('Smoke Tool', 'Smoke Tool', 'Smoke Wrong.exe', { exe_unsure: true }), rows[3], { exists })
    check('plan: an uncertain file is never offered', !unsure.offer.exe)
    there.add('c:\\games\\smoke tool\\start.bat')
    const launcher = plan.planChanges(result('Smoke Tool', 'Smoke Tool', 'Smoke Wrong.exe'), { ...rows[3], launch_file: G('Smoke Tool\\start.bat') }, { exists })
    check('plan: a game started from a launcher keeps its file', !launcher.offer.exe)
    const back = plan.planChanges(result('Smoke Tool', 'Smoke Tool', 'WorldBuilder.exe', { extra: [] }), { ...rows[3], is_installed: 0, exe_name: 'WorldBuilder.exe' }, { exists })
    check('plan: installed again in its own folder is fixed by the scan', back.auto.installed === true, JSON.stringify(back))
    // God of War Ragnarök moved from C:\Games to D:\Games; the C: folder kept _Redist\QuickSFV.EXE.
    there.add(G('gow').toLowerCase())
    const gowRow = { id: 5, name: 'GoW', install_path: G('GoW'), exe_name: 'GoWR.exe', is_archived: 0, is_installed: 0 }
    const leftover = plan.planChanges(result('Redist', 'GoW\\_Redist', 'QuickSFV.EXE', { exe_unsure: true }), gowRow, { exists })
    check('plan: a moved game\'s leftover folder is not "installed again"', !Object.keys(leftover.auto).length && !leftover.offer.installed && !leftover.offer.folder && !leftover.offer.exe, JSON.stringify(leftover))
    const D = 'D:\\Games\\GoW'
    const gowMoved = plan.planChanges({ name: 'GoW', install_path: D, game_root: D, exe_name: 'GoWR.exe', detected_type: 'Cracked',
      exe_choices: [{ exe_name: 'GoWR.exe', dir: D, rel: '', size: 1, tool: false, sure: true }] }, gowRow, { exists })
    check('plan: a moved game is followed to its new folder though the old one has leftovers', gowMoved.auto.folder?.to === D && !gowMoved.offer.installed, JSON.stringify(gowMoved))
    there.add(G('gow\\gowr.exe').toLowerCase())
    const gowStill = plan.planChanges({ name: 'GoW', install_path: D, game_root: D, exe_name: 'GoWR.exe', detected_type: 'Cracked',
      exe_choices: [{ exe_name: 'GoWR.exe', dir: D, rel: '', size: 1, tool: false, sure: true }] }, gowRow, { exists })
    check('plan: a second copy elsewhere never moves a game whose file is still in its folder', !gowStill.auto.folder && !gowStill.offer.folder, JSON.stringify(gowStill))
    check('plan: the state of each card', plan.scanState({ library: {}, changes: { restore: true } }) === 'update' && plan.scanState({ library: {}, changes: {} }) === 'in-library' &&
      plan.scanState({ no_game_file: true }) === 'no-file' && plan.scanState({ exe_unsure: true }) === 'unsure' && plan.scanState({}) === 'new')

    const pRow = { id: 3, install_path: 'C:\\Old\\Smoke Moved', exe_name: 'Moved.exe', launch_file: 'C:\\Old\\Smoke Moved\\go.bat', crack_dir: 'C:\\Old\\Smoke Moved\\steam_settings' }
    const p1 = plan.patchFor(pRow, { restore: true, install_path: G('Smoke Moved'), exe_name: 'Moved.exe' }, { exists })
    check('patch: back, installed, in its new folder; the status is never touched',
      p1.is_archived === 0 && p1.is_installed === 1 && p1.install_path === G('Smoke Moved') && !('exe_name' in p1) && !('completion_status' in p1) && !('steam_app_id' in p1), JSON.stringify(p1))
    check('patch: a launcher left in the old folder is cleared, and the old emulator folder too', p1.launch_file === null && p1.crack_dir === null, JSON.stringify(p1))
    there.add('c:\\games\\smoke moved\\go.bat')
    const p2 = plan.patchFor({ ...pRow, launch_file: G('Smoke Moved\\go.bat'), install_path: G('Smoke Moved') }, { exe_name: 'Other.exe' }, { exists })
    check('patch: a launcher still there in the folder is kept', p2.exe_name === 'Other.exe' && !('launch_file' in p2), JSON.stringify(p2))
    check('patch: a hand-picked launcher is stored', plan.patchFor(pRow, { exe_name: 'X.exe', launch_file: 'C:\\Old\\Smoke Moved\\run.bat' }, { exists }).launch_file === 'C:\\Old\\Smoke Moved\\run.bat')

  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

// ── Names, covers, blank cards, news previews ──────────────────────────────
console.log('\nnames and covers')
{
  const scanner = require(path.join(__dirname, '..', 'electron', 'services', 'pcScanner.js'))
  check('name: hyphens for spaces', scanner.tidyFolderName('Red-Alert-2-Yuris-Revenge') === 'Red Alert 2 Yuris Revenge')
  check('name: underscores too', scanner.tidyFolderName('Some_Game_Name') === 'Some Game Name')
  check('name: one hyphen is a real name', scanner.tidyFolderName('Half-Life') === null)
  check('name: spaces already read fine', scanner.tidyFolderName('Spider-Man Miles-Morales Edition') === null)
  check('name: a scan cleans the download site off too', scanner.cleanGameName('Command-and-Conquer-Generals-Zero-Hour-AnkerGames') === 'Command and Conquer Generals Zero Hour', scanner.cleanGameName('Command-and-Conquer-Generals-Zero-Hour-AnkerGames'))
  check('name: a scan still reads Half-Life', scanner.cleanGameName('Half-Life') === 'Half-Life')
  check('tool: a screen resolution tool is not the game', scanner.isHelperExe('YuriScreenResolution.exe'))
  check('junk: a Redist folder is no game', scanner.isJunkFolder('Redist'))

  const sgdb = require(path.join(__dirname, '..', 'electron', 'services', 'steamGridDb.js'))
  // What the search really answered for these names.
  const full = [
    { id: 5446169, name: 'Command & Conquer and The Covert Operations' },
    { id: 5446171, name: 'Command & Conquer: Red Alert 2 and Yuri’s Revenge' },
    { id: 5446173, name: 'Command & Conquer: Tiberian Sun and Firestorm' },
    { id: 1560, name: 'Command & Conquer: Red Alert 3' },
  ]
  const lastWords = [
    { id: 5249925, name: 'Command & Conquer: Generals – Zero Hour' },
    { id: 5268281, name: 'Command & Conquer: Generals – Zero Hour World Builder' },
    { id: 4889513, name: 'Generals & Rulers' },
  ]
  const ra2 = [
    { id: 38629, name: "Command & Conquer: Red Alert 2 - Yuri's Revenge" },
    { id: 5334386, name: "Command & Conquer: Red Alert 2 - Yuri's Revenge - Red-Resurrection" },
    { id: 5255740, name: 'Command & Conquer: Red Alert 2' },
  ]
  const zh = 'Command and Conquer Generals Zero Hour'
  check('cover: the wrong C&C game is not good enough', sgdb.bestMatch(zh, full) === null)
  check('cover: the right one wins over its map editor', sgdb.bestMatch(zh, lastWords)?.id === 5249925)
  check('cover: Red Alert 2 finds Yuri\'s Revenge', sgdb.bestMatch('Red Alert 2 Yuris Revenge', ra2)?.id === 38629)
  check('cover: an exact name is a full match', sgdb.matchScore('Alien Shooter', 'Alien Shooter') === 1)
  check('cover: a sequel is not the same game', sgdb.bestMatch('Alien Shooter', [{ id: 2, name: 'Alien Shooter 2 Conscription' }, { id: 1, name: 'Alien Shooter' }])?.id === 1)
  check('cover: nothing close, nothing picked', sgdb.bestMatch('Atomic Exile', [{ id: 1, name: 'Atomic Heart' }, { id: 2, name: 'Exile' }]) === null)

  // With no key the covers come from GOG's database (what it really answered, shortened).
  const gog = require(path.join(__dirname, '..', 'electron', 'services', 'gogCovers.js'))
  const G = (id, name, year, releases, extra = {}) => gog.toItem({
    id: String(id), type: 'game', title: { '*': name, 'en-US': name }, first_release_date: year ? `${year}-05-01T00:00:00+0000` : null,
    releases: [{ platform_id: 'test' }, ...Array.from({ length: releases }, () => ({ platform_id: 'epic' }))],
    vertical_cover: { url_format: `https://images.gog.com/${id}{formatter}.{ext}?namespace=gamesdb` }, background: { url_format: `https://images.gog.com/b${id}{formatter}.{ext}?namespace=gamesdb` }, ...extra })
  const val = G(51, 'Valorant', 2020, 11)
  check('gog cover: a game with its cover, small copy and wide art', val.id === 'gog:51' && val.year === 2020 && val.releases === 11
    && val.cover === 'https://images.gog.com/51.jpg?namespace=gamesdb' && val.thumb === 'https://images.gog.com/51_glx_vertical_cover.jpg?namespace=gamesdb' && val.hero === 'https://images.gog.com/b51.jpg?namespace=gamesdb', JSON.stringify(val))
  check('gog cover: no picture from anywhere else, no DLC, no nameless one',
    G(1, 'X', 2020, 1, { vertical_cover: { url_format: 'https://evil.example/{formatter}.{ext}' } }).cover === null
    && G(1, 'X', 2020, 1, { type: 'dlc' }) === null && gog.toItem({ id: '1', title: {} }) === null)
  check('gog cover: "and" is left out of the search', gog.searchTerm('Command and Conquer Generals Zero Hour') === 'Command Conquer Generals Zero Hour' && gog.searchTerm('The') === 'The')
  const nfs = [G(1, 'Need for Speed: Most Wanted', 2012, 57), G(2, 'Need for Speed: Most Wanted', 2005, 16), G(3, 'Need for Speed: Most Wanted 5-1-0', 2005, 5)]
  check('gog cover: two known games with one name are never guessed', sgdb.bestMatch('Need for Speed Most Wanted', nfs)?.unsure === true
    && sgdb.bestMatch('God of War', [G(1, 'God of War', 2009, 8), G(2, 'God of War', 2018, 12), G(3, 'God of War', 2005, 13)])?.unsure === true)
  const simpsons = sgdb.bestMatch('The Simpsons Hit and Run', [G(1, 'The Simpsons: Hit & Run', 2027, 1), G(2, 'The Simpsons: Hit & Run', 2003, 13)])
  check('gog cover: the known game wins over a leftover with its name', simpsons?.id === 'gog:2' && !simpsons.unsure, JSON.stringify(simpsons))
  const prey = sgdb.bestMatch('Prey', [G(2, 'Prey', 2006, 2), G(1, 'Prey', 2017, 29)])
  check('gog cover: 2 is II, and the first game is not the second', sgdb.bestMatch('Alan Wake 2', [G(1, 'Alan Wake', 2010, 60), G(2, 'Alan Wake II', 2023, 5)])?.id === 'gog:2'
    && sgdb.bestMatch('Alan Wake 2', [G(1, 'Alan Wake', 2010, 60)]) === null && sgdb.bestMatch('Feeding Frenzy', [G(1, 'Feeding Frenzy 2', 2006, 3)]) === null)
  check('gog cover: sure when the other one is barely known', prey?.id === 'gog:1' && !prey.unsure)
  check('gog cover: while typing, only names with every word, the best known first',
    gog.forTyped('valo', [G(9, 'Robox', 2010, 2), val]).map(i => i.name).join() === 'Valorant'
    && gog.forTyped('league of leg', [G(1, 'Ruined King: A League of Legends Story', 2021, 30), G(2, 'League of Legends', 2009, 8)])[0].id === 'gog:2'
    && gog.forTyped('osu!', [G(1, 'Ossuary', 2013, 9), G(2, 'Osu!', 2007, 4)]).map(i => i.name).join() === 'Osu!'
    && gog.forTyped('alien shooter', [G(1, 'Alien Shooter TD', 2016, 4), G(2, 'Alien Shooter', 2003, 52)])[0].id === 'gog:2')

  const { isBlankRow } = require(path.join(__dirname, '..', 'electron', 'db', 'queries', 'gameList.js'))
  const blank = { status: 'want_to_play' }
  check('row: nothing to show and nothing said is blank', isBlankRow(blank) === true)
  for (const [what, extra] of [['a Steam id', { steam_app_id: 5 }], ['art', { banner_url: 'x' }], ['a rating', { rating: 7 }], ['a plan', { planned_month: '2026-11' }], ['a favorite', { is_favorite: 1 }], ['a price alert', { price_target_cents: 100 }], ['a tracked release', { release_watch: 1 }], ['finished', { status: 'finished' }]]) {
    check(`row: ${what} keeps it`, isBlankRow({ ...blank, ...extra }) === false)
  }

  const { excerptOf } = require(path.join(__dirname, '..', 'electron', 'services', 'steamNews.js'))
  const p = (text) => ({ type: 'p', text })
  check('news: the greeting is skipped', excerptOf([p('Dear Adventurers,'), p('We fixed the crash on the boss.')]) === 'We fixed the crash on the boss.')
  check('news: other greetings too', excerptOf([p('Hello everyone!'), p('Patch time.')]) === 'Patch time.' && excerptOf([p('Hi all,'), p('Patch time.')]) === 'Patch time.' && excerptOf([p('Dear Community,'), p('Patch time.')]) === 'Patch time.')
  check('news: a short sign of a greeting keeps real text', excerptOf([p('Hi-Fi RUSH gets a new mode today, and it is free.')]).startsWith('Hi-Fi RUSH'))
  check('news: a post that is only a greeting still says it', excerptOf([p('Dear Adventurers,')]) === 'Dear Adventurers,')
}

// ── Is a Steam account's data open? ───────────────────────────────────────────
console.log('\nsteam privacy')
{
  const steam = require(path.join(__dirname, '..', 'electron', 'services', 'steamApi.js'))
  const xml = (state) => `<profile><steamID64>1</steamID64><privacyState>${state}</privacyState><visibilityState>3</visibilityState></profile>`
  check('profile page: public', steam.privacyFromProfileXml(xml('public')) === 'public')
  check('profile page: private', steam.privacyFromProfileXml(xml('private')) === 'private')
  check('profile page: friends only counts as closed', steam.privacyFromProfileXml(xml('friendsonly')) === 'private')
  check('profile page: wrapped in CDATA', steam.privacyFromProfileXml('<privacyState><![CDATA[public]]></privacyState>') === 'public')
  check('profile page: no answer', steam.privacyFromProfileXml('<html>busy</html>') === null && steam.privacyFromProfileXml(null) === null)
  check('a refused key is told from a private profile', steam.keyRefused(401, '') && steam.keyRefused(403, 'verify your <pre>key=</pre> parameter') && !steam.keyRefused(403, { playerstats: {} }) && !steam.keyRefused(500, 'key'))
  check('owned games: a list means open', steam.privacyFromOwnedGames({ response: { game_count: 36, games: [] } }) === 'public')
  check('owned games: no games is still open', steam.privacyFromOwnedGames({ response: { game_count: 0 } }) === 'public')
  check('owned games: an empty answer means closed', steam.privacyFromOwnedGames({ response: {} }) === 'private')
  check('owned games: no answer', steam.privacyFromOwnedGames(null) === null && steam.privacyFromOwnedGames({}) === null)
}

// ── Games you already have (Discounts hides them) ────────────────────────────
console.log('\nowned games')
{
  const og = require(path.join(__dirname, '..', 'electron', 'services', 'ownedGames.js'))
  const vdf = `"UserLocalConfigStore"
{
  "Software"
  {
    "Valve"
    {
      "Steam"
      {
        "apps"
        {
          "1245620" { "LastPlayed" "1734000000" "Playtime" "3120" }
          "990080" { "LastPlayed" "1700000000" "Playtime" "0" }
          "413150" { "Playtime2wks" "40" "Playtime" "95" "cloud" { "last_sync_state" "synchronized" } }
        }
        "LastPlayedTimesSyncTime" "1"
      }
    }
  }
  "apps"
  {
    "730" { "Playtime" "500" }
  }
  "friends" { "1245621" { "Playtime" "9" } }
}`
  const played = og.playedApps(vdf).sort((a, b) => a - b)
  check('played: only games with time, under Software > Valve > Steam > apps', JSON.stringify(played) === JSON.stringify([413150, 1245620]), JSON.stringify(played))
  check('played: nothing from an empty file', og.playedApps('').length === 0 && og.playedApps(null).length === 0)
  check('played: escaped quotes in a value', og.playedApps('"UserLocalConfigStore"{"Software"{"Valve"{"Steam"{"apps"{"10"{"name" "a \\"b\\"" "Playtime" "1"}}}}}}').join() === '10')
  const acf = '"AppState"\n{\n\t"appid"\t\t"1245620"\n\t"name"\t\t"ELDEN RING"\n\t"LastOwner"\t\t"76561198000000001"\n}'
  const m = og.manifestOwner(acf)
  check('manifest: app and owner', m?.appid === 1245620 && m?.owner === '76561198000000001', JSON.stringify(m))
  check('manifest: no owner (0 or missing) is no answer', og.manifestOwner(acf.replace('76561198000000001', '0')) === null && og.manifestOwner('"appid" "5"') === null)
  check('marked: a list from the setting, bad values dropped', og.markedFrom('[10, "20", 0, -3, "x", 10]').join() === '10,20')
  check('marked: a broken setting is none', og.markedFrom('{').length === 0 && og.markedFrom(null).length === 0 && og.markedFrom('{"a":1}').length === 0)
  const me = '1', lender = '2'
  const inst = { [me]: [100, 101], [lender]: [200] }
  const local = og.localOwned(me, inst, [101, 200, 300]).sort((a, b) => a - b)
  check('local: installed under my license + played, a family-shared game stays out', JSON.stringify(local) === JSON.stringify([100, 101, 300]), JSON.stringify(local))
  check('local: no files, nothing', og.localOwned(me, {}, []).length === 0)
  // Mortal Kombat 1: bought, never installed or played here, the key refused (401). Steam's Library cache knew it.
  check('library cache: one game per <appid>.json, nothing else', og.cacheApps(['1971870.json', '730.json', '730.json', 'collections.json', '1971870.json.tmp', 'notes.txt']).sort((x, y) => x - y).join() === '730,1971870' && og.cacheApps(null).length === 0)
}

// Reading an exe's version off the main thread (gameVersion.readExeVersion is asynchronous:
// opening Khazan's file waited on Windows Defender and froze KoZo 6.6 s).
async function exeReadTests() {
  console.log('\ngame version: reading a real file')
  const v = require(path.join(__dirname, '..', 'electron', 'services', 'gameVersion.js'))
  if (process.platform === 'win32') {
    const ping = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'PING.EXE')
    const real = await v.readExeVersion(ping)
    check('exe version: read from a real Windows file', /^\d+\.\d+/.test(v.cleanVersion(real?.strings?.FileVersion) || ''), real?.strings?.FileVersion)
  }
  check('exe version: a file that is not an exe', (await v.readExeVersion(__filename)) === null)
  check('exe version: a missing file', (await v.readExeVersion('C:\\no\\such\\file.exe')) === null)
  check('exe version: it never holds the caller', v.readExeVersion(__filename) instanceof Promise)
}

// ── The version of a game's files ─────────────────────────────────────────────
console.log('\ngame version')
{
  const v = require(path.join(__dirname, '..', 'electron', 'services', 'gameVersion.js'))

  // A VS_VERSIONINFO block by hand, laid out as Windows lays it out.
  const pad = (b) => Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)])
  const wide = (t) => Buffer.from(t + '\0', 'utf16le')
  const node = (key, value, isText, children = []) => {
    const head = pad(Buffer.concat([Buffer.alloc(6), wide(key)]))
    const body = value ? pad(value) : Buffer.alloc(0)
    const kids = Buffer.concat(children.map(pad))
    const all = Buffer.concat([head, body, kids])
    all.writeUInt16LE(all.length, 0)
    all.writeUInt16LE(value ? (isText ? value.length / 2 : value.length) : 0, 2)
    all.writeUInt16LE(isText ? 1 : 0, 4)
    return all
  }
  const fixedInfo = Buffer.alloc(52)
  fixedInfo.writeUInt32LE(0xFEEF04BD, 0)
  fixedInfo.writeUInt32LE((3 << 16) | 4, 8)
  fixedInfo.writeUInt32LE((5 << 16) | 6, 12)
  const str = (k, t) => node(k, wide(t), true)
  const block = node('VS_VERSION_INFO', fixedInfo, false, [
    node('StringFileInfo', null, true, [node('040904B0', null, true, [str('FileVersion', '2, 5, 0, 1'), str('ProductName', 'My Game')])]),
    node('VarFileInfo', null, true, [node('Translation', Buffer.from([9, 4, 0xb0, 4]), false)]),
  ])
  const parsed = v.parseVersionBlock(block)
  check('exe version: the numbers', parsed.fixed === '3.4.5.6', parsed.fixed)
  check('exe version: the text', parsed.strings.FileVersion === '2, 5, 0, 1' && parsed.strings.ProductName === 'My Game', JSON.stringify(parsed.strings))
  check('exe version: a broken block gives nothing, no crash', Object.keys(v.parseVersionBlock(Buffer.from([255, 255, 0, 0, 1, 0, 65, 0])).strings).length === 0)
  check('exe version: the text wins over the numbers', v.exeVersion(parsed) === '2.5.0.1', v.exeVersion(parsed))
  check('exe version: numbers when there is no text', v.exeVersion({ fixed: '3.4.5.6', strings: {} }) === '3.4.5.6')


  check('clean: commas', v.cleanVersion('2, 5, 0, 1') === '2.5.0.1')
  check('clean: trailing zeros go', v.cleanVersion('1.2.0.0') === '1.2')
  check('clean: a real zero stays', v.cleanVersion('0.5.1.3') === '0.5.1.3' && v.cleanVersion('1.0.0.7') === '1.0.0.7')
  check('clean: placeholders are no version', v.cleanVersion('1.0.0.0') === null && v.cleanVersion('0.0.0.0') === null)
  check('clean: nothing', v.cleanVersion('') === null && v.cleanVersion(null) === null && v.cleanVersion('abc') === null)

  const stamp = (strings) => v.exeVersion({ strings, fixed: null })
  check('engine: Unreal\'s own version is not the game\'s', stamp({ FileVersion: '4.27.2.0', ProductName: 'UnrealGame' }) === null)
  check('engine: nor Epic\'s', stamp({ FileVersion: '5.3.2.0', CompanyName: 'Epic Games, Inc.' }) === null)
  check('engine: nor Unity\'s', stamp({ FileVersion: '2021.3.16.1', ProductName: 'Some Game' }) === null && stamp({ FileVersion: '6.0.1.2', FileDescription: 'Unity Player' }) === null)
  check('engine: a game\'s own stays', stamp({ FileVersion: '0.5.1.3', ProductName: 'Atomic Exile' }) === '0.5.1.3')

  const branches = '[{"name":"experimental","build_id":99},{"name":"public","build_id":21054390,"time_updated":1764856145}]'
  check('branches: the public build', v.buildFromBranches(branches).build === 21054390)
  check('branches: its date', new Date(v.buildFromBranches(branches).date).toISOString().startsWith('2025-12-04'))
  check('branches: broken file', v.buildFromBranches('{nope') === null && v.buildFromBranches('[]') === null)
  const acf = '"AppState"\n{\n\t"appid"\t\t"10"\n\t"LastUpdated"\t\t"1764856145"\n\t"buildid"\t\t"123456"\n}'
  check('manifest: build and date', v.buildFromManifest(acf).build === 123456 && v.buildFromManifest(acf).date === 1764856145000)
  check('manifest: none', v.buildFromManifest('{}') === null)
  check('folder: a version', v.versionInFolder('Game.Name.v1.2.3-RUNE') === '1.2.3' && v.versionInFolder('Game Name v1.05') === '1.05' && v.versionInFolder('Game_v2_1') === '2.1')
  check('folder: none', v.versionInFolder('Atomic.Exile') === null && v.versionInFolder('Dev2 Tools') === null && v.versionInFolder('Halo 3.5 Remake') === null)

  check('title: a version', v.versionInTitle('Update 0.5.4.7') === '0.5.4.7' && v.versionInTitle('Hotfix 0.5.4.6') === '0.5.4.6' && v.versionInTitle('Patch v1.2 is live') === '1.2' && v.versionInTitle('What is new in 1.4.2') === '1.4.2')
  check('title: a date is not a version', v.versionInTitle('HoT Patch | 2026-10-29') === null)
  check('title: plain words', v.versionInTitle('Low FPS bug fixed.') === null && v.versionInTitle('New version!') === null && v.versionInTitle('Top 3.5 reasons') === null)

  const post = (title, date, patch = true) => ({ title, date, patch })
  check('news: the newest patch, by date', v.newsFacts([post('Update 1.1', 100), post('Update 1.2', 200), post('Sale!', 300, false)]).version === '1.2')
  check('news: its date, patch notes only', v.newsFacts([post('Update 1.2', 200), post('Sale!', 300, false)]).at === 200)
  check('news: a number from the last few patches', v.newsFacts([post('Hotfix', 300), post('Update 1.2', 200)]).version === '1.2')
  check('news: an old number doesn\'t count', v.newsFacts([post('Fix', 500), post('Fix', 400), post('Fix', 300), post('Update 1.2', 200)]).version === null)
  check('news: nothing', v.newsFacts([post('Sale!', 300, false)]) === null && v.newsFacts(null) === null)

  check('compare: by number', v.compareVersions('1.10', '1.9') === 1 && v.compareVersions('0.5.1.3', '0.5.4.7') === -1)
  check('compare: missing parts are zero', v.compareVersions('1.2', '1.2.0') === 0)

  const day = 86400000, jan = Date.UTC(2026, 0, 1)
  check('state: an old build is behind', v.versionState({ build: 21054390 }, { build: 26295339 }) === 'behind')
  check('state: the same build is current', v.versionState({ build: 5 }, { build: 5 }) === 'current')
  check('state: a newer build is current', v.versionState({ build: 6 }, { build: 5 }) === 'current')
  check('state: an old version number is behind', v.versionState({ version: '0.5.1.3' }, { version: '0.5.4.7' }) === 'behind')
  check('state: a build beats a version number', v.versionState({ build: 5, version: '1.0.1' }, { build: 5, version: '9.9' }) === 'current')
  check('state: a date alone never says maybe (the maker: "be sure")', v.versionState({ date: jan }, { at: jan + 30 * day }) === 'unknown')
  check('state: a close date says nothing', v.versionState({ date: jan }, { at: jan + day }) === 'unknown')
  // Khazan's game file (a FitGirl repack): Unreal's stamp under the studio's name. KoZo said v4.27.
  check('exe version: an Unreal stamp under the studio name is not the game version', v.exeVersion({ fixed: '4.27.2.0', strings: { CompanyName: 'Neople', ProductName: 'KZ', ProductVersion: '++UE4+Release-4.27-CL-0', FileDescription: 'KZ', InternalName: 'BBQ' } }) === null)
  check('exe version: a real game version still reads', v.exeVersion({ fixed: '1.2.0.0', strings: { CompanyName: 'Neople', ProductName: 'KZ', ProductVersion: '1.2.0', FileVersion: '1.2.0' } }) === '1.2')
  // What the files' dates prove (a repack with no version or build anywhere).
  const nineSols = { newest: Date.UTC(2024, 11, 18), rewritten: 0 }
  check('dates: Steam patched after every file in the copy, so it is behind for certain', v.datesProve(nineSols, { build: 21343987, at: Date.UTC(2025, 11, 31) }, Date.UTC(2025, 11, 16)).say === 'behind')
  check('dates: files written after Steam\'s newest build mean the copy has it', v.datesProve({ newest: Date.UTC(2026, 0, 5), rewritten: 0 }, { build: 5, at: Date.UTC(2026, 0, 2) }, Date.UTC(2026, 0, 1)).say === 'current')
  check('dates: a file the installer rewrote (Khazan) proves nothing', v.datesProve({ newest: Date.UTC(2026, 6, 24), rewritten: 1, installedAt: Date.UTC(2026, 10, 27) }, { build: 24447756, at: Date.UTC(2026, 6, 30) }, Date.UTC(2026, 6, 28)).why === 'rewritten')
  check('dates: a patch within two days of the files proves nothing', v.datesProve({ newest: Date.UTC(2026, 6, 27), rewritten: 0 }, { build: 5, at: Date.UTC(2026, 6, 30) }, Date.UTC(2026, 6, 28)).say === null)
  check('state: what the dates prove is the answer', v.versionState({ date: jan, proven: 'behind' }, { build: 5, at: jan + 30 * day }) === 'behind')
  check('state: a date never says up to date', v.versionState({ date: jan + 30 * day }, { at: jan }) === 'unknown')
  check('state: nothing from Steam', v.versionState({ build: 5 }, null) === 'unknown')

  const behind = v.versionSummary({ version: '0.5.1.3', build: null, date: Date.UTC(2025, 11, 15, 12) }, { build: 26226397, at: Date.UTC(2026, 9, 26, 12), version: '0.5.4.7' })
  check('tag: shows the version', behind.text === 'v0.5.1.3' && behind.state === 'behind')
  check('tag: says both sides', /0\.5\.1\.3/.test(behind.hint) && /0\.5\.4\.7/.test(behind.hint) && /Oct 26, 2026/.test(behind.hint), behind.hint)
  check('tag: a build', v.versionSummary({ version: null, build: 21054390, date: null }, null).text === 'Build 21054390')
  check('tag: only a date', /^Files from \w+ 2018$/.test(v.versionSummary({ version: null, build: null, date: Date.UTC(2018, 0, 31, 12) }, null).text))
  const maybe = v.versionSummary({ version: '2.5.0.1', build: null, date: Date.UTC(2018, 0, 31, 12) }, { build: 3863653, at: Date.UTC(2019, 4, 28, 12), version: null })
  check('tag: dates alone make no claim', maybe.state === 'unknown', maybe.state)
  check('tag: nothing known, no tag', v.versionSummary({ version: null, build: null, date: null }, null) === null && v.versionSummary(null, null) === null)
  check('tag: no dashes in its text', ![behind, maybe].some(x => /[\u2013\u2014]/.test(x.text + x.hint)))
}

// Still on this PC? Called from the closing async block below.
async function installCheckTests() {
  const fs = require('fs')
  const ic = require(path.join(__dirname, '..', 'electron', 'services', 'installCheck.js'))
  const root = tempDir('kozo-install-test-')
  const put = (rel) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); return f }
  const has = async (rel, more = {}) => ic.hasGameFile({ id: Math.random(), install_path: path.join(root, rel), ...more })
  const acf = (flags) => ({ acf: { stateFlags: flags } }), none = { acf: null }
  check('no folder: no manifest in any Steam library = gone', ic.pathlessVerdict([none, none]) === 'gone')
  check('no folder: fully installed in one library', ic.pathlessVerdict([none, null, acf(4)]) === 'installed')
  check('no folder: a library that can\'t be read, or a download, says nothing', ic.pathlessVerdict([none, null]) === null && ic.pathlessVerdict([none, acf(1026)]) === null && ic.pathlessVerdict([]) === null)
  try {
    fs.mkdirSync(path.join(root, 'lib1', 'steamapps'), { recursive: true }); fs.mkdirSync(path.join(root, 'lib2', 'steamapps'), { recursive: true })
    const libs = ['lib1', 'lib2'].map(l => path.join(root, l)), ask = (more = []) => ic.pathlessState({ steam_app_id: 77 }, [...libs, ...more])
    const before = await ask(), unplugged = await ask([path.join(root, 'lib3')])
    fs.writeFileSync(path.join(libs[1], 'steamapps', 'appmanifest_77.acf'), '"AppState"\n{\n\t"appid"\t\t"77"\n\t"StateFlags"\t\t"4"\n\t"installdir"\t\t"Seven"\n}\n')
    check('no folder: read from real manifest files', before === 'gone' && unplugged === null && await ask() === 'installed')
    put('kept/Kept.exe')
    put('uninstalled/saves/slot1.sav')
    put('uninstalled/unins000.exe')
    put('nested/bin/x64/Deep.exe')
    put('launcher-only/start.bat')
    const inst = {
      kept: await has('kept', { exe_name: 'Kept.exe' }),
      left: await has('uninstalled', { exe_name: 'Kept.exe' }),
      nested: await has('nested', { exe_name: 'steam_1.exe' }),
      bat: await has('launcher-only', { exe_name: 'Gone.exe', launch_file: path.join(root, 'launcher-only', 'start.bat') }),
      uri: await has('nothing-here', { exe_name: 'x.exe', launch_uri: 'shell:AppsFolder/x' }),
      gone: await has('nothing-here', { exe_name: 'x.exe' }),
    }
    check('installed: its file is there', inst.kept === true)
    check('installed: saves left by an uninstaller are not a game', inst.left === false)
    check('installed: an exe further in counts', inst.nested === true)
    check('installed: the file it starts from counts', inst.bat === true)
    check('installed: a store app is not judged by its folder', inst.uri === true)
    check('installed: nothing there', inst.gone === false)

    // The fast recheck (a game installed again shows within seconds).
    const sf = ic.steamFolderOf('D:\\SteamLibrary\\steamapps\\common\\Smoke Desert\\bin64')
    check('recheck: a Steam folder is read apart', sf && sf.steamapps === 'D:\\SteamLibrary\\steamapps' && sf.installdir === 'Smoke Desert' && sf.tail === 'bin64', JSON.stringify(sf))
    const lower = ic.steamFolderOf('c:/program files (x86)/steam/steamapps/common/Smoke Torment')
    check('recheck: small letters and forward slashes too', lower && lower.installdir === 'Smoke Torment' && lower.tail === '')
    check('recheck: a folder outside Steam is not one', ic.steamFolderOf('M:\\Games\\X') === null)
    const acf = (flags, dir = 'SmokeSteam') => `"AppState"\n{\n\t"appid"\t\t"9300001"\n\t"StateFlags"\t\t"${flags}"\n\t"installdir"\t\t"${dir}"\n}\n`
    const parsed = ic.parseAcf(acf(1026))
    check('recheck: Steam manifest is read', parsed && parsed.appid === '9300001' && parsed.installdir === 'SmokeSteam' && parsed.stateFlags === 1026, JSON.stringify(parsed))
    check('recheck: installed means bit 4', ic.isFullyInstalled(4) && ic.isFullyInstalled(6) && !ic.isFullyInstalled(1026) && !ic.isFullyInstalled('') && !ic.isFullyInstalled(NaN))
    const split = ic.splitGameFolder('D:\\SteamLibrary\\steamapps\\common\\Smoke Desert\\bin64')
    check('recheck: bin64 is part of the layout, not the game', split.folderName === 'Smoke Desert' && split.tail === 'bin64', JSON.stringify(split))
    const pick = ic.pickRecheck([{ id: 1, install_path: 'c:\\a' }, { id: 1, install_path: 'c:\\a' }, { id: 2, install_path: '\\\\nas\\x' }, { id: 3, install_path: 'M:/g' }, { id: 4, install_path: '' }])
    check('recheck: network and empty paths are left out, each game once', pick.probe.map(g => g.id).join() === '1,3' && pick.letters.join() === 'C,M', JSON.stringify(pick))
    check('recheck: looks every 5 s only while on screen and nothing plays',
      ic.fastDelay({ visible: true }) === 5000 && ic.fastDelay({ visible: false }) === null &&
      ic.fastDelay({ visible: true, minimized: true }) === null && ic.fastDelay({ visible: true, sessionActive: true }) === null)
    check('recheck: a call too early waits out the rest', ic.throttleDelay(0, 1e6, 15000) === 0 && ic.throttleDelay(1e6 - 5000, 1e6, 15000) === 10000)

    // A folder an installer is still filling is walked once per gap.
    const filling = { id: 9100, install_path: path.join(root, 'filling'), exe_name: 'Late.exe' }
    put('filling/readme.txt')
    const first = await ic.hasGameFile(filling, { walkGapMs: 80 })
    put('filling/bin/Late2.exe')
    const tooSoon = await ic.hasGameFile(filling, { walkGapMs: 80 })
    await new Promise(r => setTimeout(r, 120))
    const later = await ic.hasGameFile(filling, { walkGapMs: 80 })
    check('recheck: a folder with no game yet is not walked again at once', first === false && tooSoon === false && later === true, `${first} ${tooSoon} ${later}`)

    // Steam is still downloading: the game stays "not installed" until Steam says it is done.
    const lib = path.join(root, 'lib')
    put('lib/steamapps/common/SmokeSteam/SmokeSteam.exe')
    const sg = { id: 9101, steam_app_id: 9300001, install_path: path.join(lib, 'steamapps', 'common', 'SmokeSteam'), exe_name: 'SmokeSteam.exe' }
    const noManifest = await ic.steamState(sg)
    fs.writeFileSync(path.join(lib, 'steamapps', 'appmanifest_9300001.acf'), acf(1026))
    const downloading = await ic.steamState(sg)
    fs.writeFileSync(path.join(lib, 'steamapps', 'appmanifest_9300001.acf'), acf(4))
    const done = await ic.steamState(sg)
    fs.writeFileSync(path.join(lib, 'steamapps', 'appmanifest_9300001.acf'), acf(4, 'OtherFolder'))
    const other = await ic.steamState(sg)
    check('recheck: Steam still downloading holds the game back', noManifest === null && downloading === 'installing' && done === 'installed' && other === null, `${noManifest} ${downloading} ${done} ${other}`)

    // Installed again through Steam in another library: the manifest says where.
    put('lib2/steamapps/common/SmokeMoved/SmokeMoved.exe')
    fs.writeFileSync(path.join(root, 'lib2', 'steamapps', 'appmanifest_9300002.acf'), acf(4, 'SmokeMoved').replace('9300001', '9300002'))
    const mg = { id: 9102, steam_app_id: 9300002, install_path: 'Q:\\SteamLibrary\\steamapps\\common\\SmokeMoved', exe_name: 'SmokeMoved.exe', source: 'steam' }
    const dest = await ic.steamDest(mg, [lib, path.join(root, 'lib2')])
    check('recheck: a Steam game installed in another library is found by its manifest', dest === path.join(root, 'lib2', 'steamapps', 'common', 'SmokeMoved'), String(dest))
    fs.writeFileSync(path.join(root, 'lib2', 'steamapps', 'appmanifest_9300002.acf'), acf(1026, 'SmokeMoved').replace('9300001', '9300002'))
    check('recheck: not while Steam is still downloading it there', await ic.steamDest(mg, [path.join(root, 'lib2')]) === null)
    check('recheck: only Steam games follow Steam', ic.isSteamManaged(mg) && !ic.isSteamManaged({ steam_app_id: 5, install_path: 'C:\\Games\\X', source: 'cracked', is_cracked: 1 }) && !ic.isSteamManaged({ install_path: sg.install_path }))
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

// The "update ready, restart?" box never pops up over a game: the download can finish
// mid-game, and a box there can pull a full-screen game out of focus.
async function updaterTests() {
  const Module = require('module')
  const { EventEmitter } = require('events')
  const fakeUpdater = Object.assign(new EventEmitter(), { quitAndInstall() {}, checkForUpdates: async () => {} })
  let asked = 0
  const fakeElectron = {
    app: { isPackaged: false, getVersion: () => '1.0.0', getPath: () => require('os').tmpdir() },
    dialog: { showMessageBox: async () => { asked++; return { response: 1 } } },
    BrowserWindow: { getAllWindows: () => [] },
  }
  let playing = true, queued = null
  const pwPath = require.resolve(path.join(__dirname, '..', 'electron', 'services', 'processWatcher.js'))
  const upPath = require.resolve(path.join(__dirname, '..', 'electron', 'services', 'appUpdater.js'))
  const savedPw = require.cache[pwPath]
  require.cache[pwPath] = { id: pwPath, filename: pwPath, loaded: true, exports: {
    isSessionActive: () => playing,
    runWhenIdle: (key, fn) => { if (!playing) fn(); else queued = fn },
  } }
  delete require.cache[upPath]
  const realLoad = Module._load
  Module._load = function (req, ...rest) {
    if (req === 'electron-updater') return { autoUpdater: fakeUpdater }
    if (req === 'electron') return fakeElectron
    return realLoad.call(this, req, ...rest)
  }
  try {
    const up = require(upPath)
    up.getAutoUpdater()
    fakeUpdater.emit('update-downloaded', { version: '9.9.9' })
    await new Promise(r => setTimeout(r, 20))
    check('update: ready is known at once', up.getState().state === 'ready' && up.getState().version === '9.9.9')
    check('update: no box while a game is running', asked === 0)
    playing = false
    if (queued) queued()
    await new Promise(r => setTimeout(r, 20))
    check('update: the box comes once the game is closed', asked === 1, `asked ${asked}`)
    fakeUpdater.emit('update-downloaded', { version: '9.9.10' })
    await new Promise(r => setTimeout(r, 20))
    check('update: with no game it asks right away', asked === 2, `asked ${asked}`)
  } finally {
    Module._load = realLoad
    delete require.cache[upPath]
    if (savedPw) require.cache[pwPath] = savedPw; else delete require.cache[pwPath]
  }
}

// Every "Settings, X" a message points people to is a real Settings tab. The Steam tab was
// renamed Connections, and six messages kept sending people to a tab that no longer existed.
function settingsPathTests() {
  const fs = require('fs')
  const srcDir = path.join(__dirname, '..', 'src')
  const settings = fs.readFileSync(path.join(srcDir, 'pages', 'Settings.jsx'), 'utf8')
  const tabs = new Set([...settings.matchAll(/key: '[a-z]+',\s+label: '([A-Za-z ]+)'/g)].map(m => m[1]))
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : /\.jsx?$/.test(e.name) ? [path.join(d, e.name)] : [])
  const bad = []
  for (const f of walk(srcDir)) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
      for (const m of line.replace(/\/\/.*$/, '').matchAll(/(?<![A-Za-z])Settings(?:,| →| >) ?([A-Z][a-z]+)/g)) {
        if (!tabs.has(m[1])) bad.push(`${path.relative(srcDir, f)}:${i + 1} ${m[1]}`)
      }
    })
  }
  check('settings: the tab names were read', tabs.size >= 8, [...tabs].join(','))
  check('settings: every "Settings, X" in a message is a real tab', bad.length === 0, bad.join(' | '))
}

// The tray popup is as tall as what it shows, hanging from the taskbar's edge.
function crackSaveTests() {
  const cs = require(path.join(__dirname, '..', 'electron', 'services', 'crackSaves.js'))
  const ip = 'C:\\Games\\Halls of Torment'
  const gse = 'C:\\Users\\me\\AppData\\Roaming\\GSE Saves\\2218750\\remote'
  const tenoke = ip + '\\SteamData'
  const opts = { appid: '2218750', installPath: ip }
  check('crack saves: Goldberg remote is a cloud folder', cs.isCloudFolder(gse, opts) === true)
  check('crack saves: TENOKE SteamData in the game is one', cs.isCloudFolder(tenoke, opts) === true)
  check("crack saves: the old copy's SteamData counts after a move", cs.isCloudFolder('D:\\Other\\SteamData', opts) === true)
  check('crack saves: another game\'s remote is not', cs.isCloudFolder('C:\\x\\GSE Saves\\999\\remote', opts) === false)
  const roaming = 'C:\\Users\\me\\AppData\\Roaming\\HallsOfTorment'
  const moved = cs.retarget([gse, roaming], { ...opts, current: tenoke })
  check('crack saves: a restore goes to the current crack\'s folder', moved[0] === tenoke && moved[1] === roaming, JSON.stringify(moved))
  check('crack saves: already there, nothing moves', JSON.stringify(cs.retarget([gse, tenoke], { ...opts, current: tenoke })) === JSON.stringify([gse, tenoke]))
  check('crack saves: unknown crack, nothing moves', JSON.stringify(cs.retarget([gse], { ...opts, current: null })) === JSON.stringify([gse]))
  // Every emulator, not only Goldberg and TENOKE (the maker: "for all games").
  const env = { appdata: 'C:\\A', local: 'C:\\L', publicDocs: 'C:\\P', docs: 'C:\\D' }
  const f = (label) => cs.crackFolders(label, 480, env)
  check('crack saves: CODEX keeps them in Public Documents', f('CODEX').sure && f('CODEX').dirs[0] === 'C:\\P\\Steam\\CODEX\\480\\remote', f('CODEX').dirs[0])
  check('crack saves: RUNE too', f('RUNE').dirs[0] === 'C:\\P\\Steam\\RUNE\\480\\remote')
  check('crack saves: OnlineFix keeps them in Saves', f('online-fix').dirs[0] === 'C:\\P\\OnlineFix\\480\\Saves' && !f('online-fix').sure)
  check('crack saves: SKIDROW in Storage', f('SKIDROW').dirs[0] === 'C:\\L\\SKIDROW\\480\\Storage')
  check('crack saves: EMPRESS and SSE are known', f('EMPRESS').dirs.length > 0 && f('SmartSteamEmu').dirs.length > 0)
  check('crack saves: an unknown emulator has no folder', f('Unknown Steam emulator (steam_api64.dll present)').dirs.length === 0)
  check('crack saves: every emulator folder counts as one', cs.CRACK_LABELS.every(l => f(l).dirs.every(d => cs.isCloudFolder(d, { appid: '480', installPath: 'C:\\G' }))),
    cs.CRACK_LABELS.flatMap(l => f(l).dirs).filter(d => !cs.isCloudFolder(d, { appid: '480', installPath: 'C:\\G' })).join())
  check("crack saves: another game's OnlineFix Saves is not", cs.isCloudFolder('C:\\P\\OnlineFix\\999\\Saves', { appid: '480' }) === false)
  const codex = 'C:\\P\\Steam\\CODEX\\480\\remote', ofix = 'C:\\P\\OnlineFix\\480\\Saves'
  check('crack saves: CODEX to OnlineFix, a restore goes to OnlineFix', cs.retarget([codex], { appid: '480', installPath: 'C:\\G', current: ofix })[0] === ofix)
  // Goldberg yesterday, TENOKE this morning, then Steam: this morning's comes along.
  const steamRemote = 'C:\\Steam\\userdata\\1\\2218750\\remote'
  const both = [gse, 'C:\\Games\\Halls of Torment\\SteamData']
  const filesAt = [{ s: 0, m: 1000 }, { s: 1, m: 2000 }]
  check('crack saves: the newest folder is the one brought over', cs.retarget(both, { ...opts, installPath: 'C:\\Steam\\common\\HoT', current: steamRemote }, filesAt)[1] === steamRemote
    && cs.retarget(both, { ...opts, installPath: 'C:\\Steam\\common\\HoT', current: steamRemote }, filesAt)[0] === gse)
  check('crack saves: without file times, the first one as before', cs.retarget(both, { ...opts, current: steamRemote })[0] === steamRemote)
  check('crack saves: 92 KB of progress beats a fresh 1.6 KB profile', cs.hasMoreProgress(91892, 1612) === true)
  check('crack saves: the same progress is not offered again', cs.hasMoreProgress(91892, 91892) === false)
  check('crack saves: a tiny backup is never offered', cs.hasMoreProgress(900, 0) === false)

  const { parseTenokeIni } = require(path.join(__dirname, '..', 'electron', 'services', 'crackWatcher.js'))
  const ini = [
    '[ACHIEVEMENTS]',
    '"q_Caverns_Boss_1" = {unlocked = true, time = 1762620000}',
    '"q_Locked" = {unlocked = false, time = 0}',
    'q_Bare = {unlocked = true, time = 1762620500}',
    '[STATS]',
    '"kills" = 12.000000',
  ].join('\r\n')
  const got = parseTenokeIni(ini)
  check('TENOKE: unlocked achievements with their time', got.length === 2 && got[0].name === 'q_Caverns_Boss_1' && got[0].unlocktime === 1762620000 && got[1].name === 'q_Bare', JSON.stringify(got))
  check('TENOKE: stats are not achievements', !got.some(a => a.name === 'kills'))
  check('TENOKE: an empty file has none', parseTenokeIni('').length === 0)

  const gv = require(path.join(__dirname, '..', 'electron', 'services', 'gameVersion.js'))
  const oldIni = gv.loaderTargetFromIni('[Launcher]\r\nTarget=HallsOfTorment.exe\r\nStartIn=Halls of Torment\r\nCommandLine=--rendering-driver opengl3\r\n')
  check('loader: the older layout names its game', oldIni && oldIni.exe === 'HallsOfTorment.exe' && oldIni.dir === 'Halls of Torment', JSON.stringify(oldIni))
  const gbe = gv.loaderTargetFromIni('[SteamClient]\nExe=game.exe\nExeRunDir=.\nAppId=480\n')
  check('loader: ColdClientLoader names its game', gbe && gbe.exe === 'game.exe' && gbe.dir === '.', JSON.stringify(gbe))
  check('loader: no exe, no target', gv.loaderTargetFromIni('[Launcher]\nStartIn=x\n') === null)
  const DAY = 86400000
  const newer = gv.pickNewerCopy({ file: 'old.exe', created: 1000 * DAY }, [{ file: 'a.exe', created: 1000.5 * DAY }, { file: 'b.exe', created: 1300 * DAY }])
  check('newer copy: one installed later is found', newer && newer.file === 'b.exe', JSON.stringify(newer))
  check('newer copy: copies made the same day are not', gv.pickNewerCopy({ file: 'old.exe', created: 1000 * DAY }, [{ file: 'a.exe', created: 1000.5 * DAY }]) === null)
}

function steamCopyTests() {
  const sc = require(path.join(__dirname, '..', 'electron', 'services', 'steamCopy.js'))
  const base = { isCracked: true, appid: 480, steamDir: 'D:\\Steam\\steamapps\\common\\Some Game', installPath: 'C:\\Games\\Some Game', dismissedDir: null }
  check('Steam copy: a game with no launcher, now installed on Steam, is offered the switch', sc.shouldOffer(base) === true)
  check('Steam copy: already the Steam folder, nothing to offer', sc.shouldOffer({ ...base, installPath: base.steamDir + '\\Binaries' }) === false)
  check('Steam copy: not installed on Steam, nothing to offer', sc.shouldOffer({ ...base, steamDir: null }) === false)
  check('Steam copy: a Steam game is never offered', sc.shouldOffer({ ...base, isCracked: false }) === false)
  check('Steam copy: "Not now" holds for that Steam folder', sc.shouldOffer({ ...base, dismissedDir: base.steamDir }) === false)
  const helpers = { isHelperExe: (n) => /unins|crash/i.test(n), pickBestExe: (list) => list.sort((a, b) => b.size - a.size)[0].name }
  const exes = [{ name: 'Game.exe', size: 10, dir: 'D' }, { name: 'Other.exe', size: 99, dir: 'D' }, { name: 'unins000.exe', size: 500, dir: 'D' }]
  check('Steam copy: the same file name is kept', sc.pickSteamExe(exes, 'game.exe', 'Some Game', helpers)?.name === 'Game.exe')
  check('Steam copy: else the best real game file', sc.pickSteamExe(exes, 'Old.exe', 'Some Game', helpers)?.name === 'Other.exe')
  check('Steam copy: only tools, no file at all', sc.pickSteamExe([exes[2]], 'Old.exe', 'Some Game', helpers) === null)
}

function storageTests() {
  const { driveOf, group } = require(path.join(__dirname, '..', 'electron', 'services', 'gameSizes.js'))
  check('storage: the drive of a path', driveOf('d:\Games\X') === 'D:' && driveOf('') === null)
  const drives = [{ drive: 'C:', free: 50, size: 500 }, { drive: 'D:', free: 300, size: 1000 }]
  const games = [{ id: 1, name: 'Small', install_path: 'C:\G\A', size: 10 }, { id: 2, name: 'Big', install_path: 'C:\G\B', size: 90 }, { id: 3, name: 'Elsewhere', install_path: 'E:\G', size: 5 }]
  const out = group(drives, games)
  const c = out.find(d => d.drive === 'C:')
  check('storage: games sit under their drive, biggest first', c.games.map(g => g.name).join() === 'Big,Small' && c.gamesBytes === 100, JSON.stringify(c))
  check('storage: a drive with no games still shows', !!out.find(d => d.drive === 'D:' && d.games.length === 0))
  check("storage: a game on a drive that isn't listed still shows", !!out.find(d => d.drive === 'E:' && d.games.length === 1))
}

// The stall catcher's "where" (electron/lib/stallCatcher.js): KoZo's own files first, file
// names only, never a folder (the line goes into problem reports).
function stallCatcherTests() {
  console.log('\nstall catcher')
  const { describe } = require(path.join(__dirname, '..', 'electron', 'lib', 'stallCatcher.js'))
  const app = 'file:///C:/Users/Someone/AppData/Local/Programs/KoZo/resources/app.asar/electron'
  const frames = [
    { fn: 'processChunkSync', url: 'node:zlib', line: 442 },
    { fn: 'storeBlob', url: `${app}/services/saveVault.js`, line: 160 },
    { fn: 'take', url: `${app}/services/autoSaveBackup.js`, line: 50 },
    { fn: 'get', url: 'file:///C:/Users/Someone/x/node_modules/axios/index.js', line: 3 },
  ]
  const w = describe(frames)
  check('KoZo\'s own frames, in order', JSON.stringify(w) === JSON.stringify(['saveVault.js:160 storeBlob', 'autoSaveBackup.js:50 take']), JSON.stringify(w))
  check('no folder or user name in it', !/Someone|Users|[\\/]/.test(w.join(' ')), w.join(' '))
  const other = describe([{ fn: 'slice', url: 'node:buffer', line: 9 }, { fn: '', url: 'file:///C:/Users/Someone/x/node_modules/a/b.js', line: 2 }, { fn: 'nope', url: '', line: 1 }])
  check('none of KoZo\'s own: the first frames with a file', JSON.stringify(other) === JSON.stringify(['node:buffer:9 slice', 'b.js:2']), JSON.stringify(other))
  check('nothing to name: empty', describe([]).length === 0 && describe(null).length === 0)
}

// The housekeeping of 2026-12-27, a play over midnight, and tests cleaning up after themselves.
function tidyTests() {
  console.log('\ntidy')
  const fs = require('fs')
  const hk = require(path.join(__dirname, '..', 'electron', 'services', 'housekeeping.js'))
  check('installer: done once that version runs', hk.pendingIsDone(['KoZo-Setup-1.19.0.exe', 'update-info.json'], '1.19.0') && hk.pendingIsDone(['KoZo-Setup-1.9.0.exe'], '1.19.0'))
  check('installer: a newer one, one with no version, or none at all stays', !hk.pendingIsDone(['KoZo-Setup-1.20.0.exe'], '1.19.0') && !hk.pendingIsDone(['KoZo-Setup-1.19.0.exe', 'KoZo-Setup-1.20.0.exe'], '1.19.0') && !hk.pendingIsDone(['setup.exe'], '1.19.0') && !hk.pendingIsDone([], '1.19.0'))
  const exe = 'C:\\Program Files\\KoZo\\KoZo.exe', link = { mine: exe.toUpperCase(), installers: exe, exe }
  check('shortcut: only a second one for the same program goes', hk.isExtraShortcut(link) && !hk.isExtraShortcut({ ...link, installers: null }) && !hk.isExtraShortcut({ ...link, mine: 'D:\\KoZo\\KoZo.exe' }) && !hk.isExtraShortcut({ ...link, mine: null }))

  const base = tempDir('kozo-tempdir-test-')
  const dead = path.join(base, 'kozo-x-99999999-AbC123'), alive = path.join(base, `kozo-x-${process.ppid}-AbC123`), other = path.join(base, 'kozo-x-mine')
  for (const d of [dead, alive, other]) fs.mkdirSync(d)
  const made = tempDir('kozo-x-', base)
  check('test folders: a finished run\'s is removed, a running one\'s and anything else stay', !fs.existsSync(dead) && fs.existsSync(alive) && fs.existsSync(other) && fs.existsSync(made))
}

// A game moved to another folder keeps its saves (services/gameMove.js).
function gameMoveTests() {
  const { moveOf, follow, followAll } = require('../electron/services/gameMove')
  const steam = 'C:\\Steam\\steamapps\\common\\Celeste', d = 'D:\\SteamLibrary\\steamapps\\common\\Celeste'
  const game = { install_path: d, moved_from: JSON.stringify([steam]) }
  const at = (...have) => (p) => have.some(h => h.toLowerCase() === p.toLowerCase())
  check('moved game: its save folder is followed', follow(steam + '\\Saves', game, at(d + '\\Saves')) === d + '\\Saves', follow(steam + '\\Saves', game, at(d + '\\Saves')))
  check('moved game: the old folder gone and the new one not made yet, still the new place', follow(steam + '\\Saves', game, at()) === d + '\\Saves')
  check('moved game: a copy left behind is still used while the new place has none', follow(steam + '\\Saves', game, at(steam + '\\Saves')) === steam + '\\Saves')
  const docs = 'C:\\Users\\x\\Documents\\Celeste'
  check('moved game: a save outside the game stays where it is', follow(docs, game, at()) === docs)
  check('moved game: another game beside it is not touched', follow('C:\\Steam\\steamapps\\common\\Celeste 2\\Saves', game, at()) === 'C:\\Steam\\steamapps\\common\\Celeste 2\\Saves')
  check('moved game: nothing for a game that never moved', follow(steam + '\\Saves', { install_path: d }, at()) === steam + '\\Saves')
  check('moved game: another file of the same folder is no move', moveOf(steam, steam + '\\bin') === null && moveOf(steam + '\\bin', steam) === null)
  const twice = { install_path: 'E:\\Games\\Celeste', moved_from: JSON.stringify([steam, d]) }
  check('moved twice: from either old place', [steam, d].every(p => follow(p + '\\Saves', twice, at()) === 'E:\\Games\\Celeste\\Saves'))
  const both = followAll([steam + '\\Saves', d + '\\Saves'], game, at(d + '\\Saves'))
  check('moved game: two folders never become one', both[0] === steam + '\\Saves' && both[1] === d + '\\Saves', both.join())
  check('moved game: a damaged note changes nothing', follow(steam + '\\Saves', { install_path: d, moved_from: '{oops' }, at()) === steam + '\\Saves')

  // Steam's banner: the same picture at another size, or another one (steamApi.samePicture).
  const { samePicture } = require('../electron/services/steamApi')
  const pic = (v) => Buffer.alloc(32 * 10 * 4, v)
  check('banner: a resized copy is the same picture, another one is not', samePicture(pic(100), pic(103)) && !samePicture(pic(100), pic(140)) && !samePicture(pic(100), null))
}

// Graphics off by itself (lib/gpuGuard.js).
function gpuGuardTests() {
  const g = require('../electron/lib/gpuGuard')
  let asked = 0
  const drv = (v) => () => { asked++; return v }
  check('graphics: on when nothing is saved, and Windows is not asked', !g.decide(null, drv('1')).off && !g.decide({ acceleration: true }, drv('1')).off && asked === 0)
  const old = g.decide({ acceleration: false }, drv('1.0'))
  check('graphics: a switch turned off before stays off, with its driver noted', old.off && old.write.driver === '1.0' && old.write.acceleration === false)
  check('graphics: off stays off with the same driver, and when Windows will not say', g.decide({ acceleration: false, driver: '1.0' }, drv('1.0')).off && g.decide({ acceleration: false, driver: '1.0' }, drv('')).off)
  const again = g.decide({ acceleration: false, driver: '1.0' }, drv('2.0'))
  check('graphics: a new driver gets a new try', !again.off && again.write.acceleration === true)
  const gone = (o, e = {}) => g.isBroken({ type: 'GPU', reason: 'crashed', ...o }, { now: 100000, ...e })
  check('graphics: only an end of its own counts', gone({}) && gone({ reason: 'abnormal-exit' }) && !gone({ reason: 'clean-exit' }) && !gone({ reason: 'killed' }) && !gone({ type: 'Utility' }) && !gone({}, { oursAt: 99000 }) && !gone({}, { quitting: true }))
  check('graphics: the driver version is read from the registry', g.versionsIn('\r\n    DriverVersion    REG_SZ    32.0.11037.4004\r\n    DriverVersion    REG_SZ    31.0.1.2\r\n') === '31.0.1.2 32.0.11037.4004' && g.versionsIn(undefined) === '')
}

// The memory line in the log (lib/memoryLog.js): Task Manager's numbers, by what each process is.
function memoryLogTests() {
  const { summary } = require('../electron/lib/memoryLog')
  const p = (pid, type, ws) => ({ pid, type, cpu: { percentCPUUsage: 0.5 }, memory: { workingSetSize: ws * 1024 } })
  const all = [p(1, 'Browser', 200), p(2, 'GPU', 100), p(3, 'Tab', 150), p(4, 'Tab', 90), p(5, 'Utility', 40)]
  const kb = new Map([[1, 50 * 1024], [2, 20 * 1024], [3, 60 * 1024], [4, 15 * 1024], [5, 5 * 1024], [9, 28 * 1024]])
  const r = summary(all, kb, { windowPid: 3, overlayPid: 4, helperPid: 9 })
  check('memory log: every part and the helper, added up', r.totalMb === 178 && r.backgroundMb === 50 && r.graphicsMb === 20 && r.windowMb === 60 && r.overlayMb === 15 && r.servicesMb === 5 && r.helperMb === 28 && r.cpuPercent === 2.5 && !r.note, JSON.stringify(r))
  const old = summary(all, null, { windowPid: 3 })
  check('memory log: without Windows\' answer it says the number is higher', old.totalMb === 580 && /higher than Task Manager/.test(old.note), JSON.stringify(old))
}

function gpuTrimTests() {
  const { shouldTrim, retryIn, held: stillHeld, ended, FORGIVE_MS } = require(path.join(__dirname, '..', 'electron', 'services', 'gpuTrim.js'))
  const base = { now: 100 * FORGIVE_MS, ends: { count: 0, at: 0 }, windowShown: false, sessionActive: false, compositing: 'enabled', mb: 300 }
  check('gpuTrim: frees a big graphics process with nothing on screen', shouldTrim(base) === true)
  check('gpuTrim: never with a window on screen', shouldTrim({ ...base, windowShown: true }) === false)
  check('gpuTrim: never during a game', shouldTrim({ ...base, sessionActive: true }) === false)
  check('gpuTrim: as a game starts, before the overlay is up, but not with a window on screen', shouldTrim({ ...base, sessionActive: true, starting: true }) === true && shouldTrim({ ...base, starting: true, windowShown: true }) === false)
  const justNow = (count, ago) => ({ count, at: base.now - ago })
  check('gpuTrim: two in a row, never the third that turns the graphics card off', shouldTrim({ ...base, ends: justNow(1, 1000) }) === true && shouldTrim({ ...base, ends: justNow(2, 1000) }) === false)
  check('gpuTrim: waits longer than the 5 minutes Chromium needs to forgive one', FORGIVE_MS > 5 * 60000 && shouldTrim({ ...base, ends: justNow(2, FORGIVE_MS - 1) }) === false && shouldTrim({ ...base, ends: justNow(2, FORGIVE_MS) }) === true)
  check('gpuTrim: as a game starts it leaves two spare', shouldTrim({ ...base, starting: true, sessionActive: true, ends: justNow(1, 1000) }) === false)
  check('gpuTrim: counts like Chromium does', stillHeld(ended(ended({ count: 0, at: 0 }, 1000), 2000), 3000) === 2 && ended({ count: 2, at: 0 }, FORGIVE_MS).count === 2 && stillHeld({ count: 2, at: 0 }, 5 * FORGIVE_MS) === 0)
  check('gpuTrim: looks again when one is forgiven, only if that is what held it back', retryIn({ ...base, ends: justNow(2, 60000) }) === FORGIVE_MS - 60000 && retryIn(base) === 0 && retryIn({ ...base, mb: 40, ends: justNow(2, 1000) }) === 0 && retryIn({ ...base, windowShown: true, ends: justNow(2, 1000) }) === 0)
  check('gpuTrim: leaves a small process alone (a fresh one holds 20 to 30 MB)', shouldTrim({ ...base, mb: 40 }) === false && shouldTrim({ ...base, mb: 77 }) === true)
  check('gpuTrim: frees what a first evening leaves (141 MB stayed in the tray)', shouldTrim({ ...base, mb: 128 }) === true)
  const { shouldRelease } = require(path.join(__dirname, '..', 'electron', 'lib', 'trayMemory.js'))
  const MB = 1048576, held = { windowGone: true, sessionActive: false, used: 30 * MB, lastAfter: 14 * MB }
  check('tray memory: let go again when work in the tray read something back, never with a window or in a game',
    shouldRelease(held) && shouldRelease({ ...held, lastAfter: 0 }) && !shouldRelease({ ...held, used: 15 * MB }) && !shouldRelease({ ...held, windowGone: false }) && !shouldRelease({ ...held, sessionActive: true }))
  check('gpuTrim: never when drawing without the graphics card', shouldTrim({ ...base, compositing: 'disabled_software' }) === false && shouldTrim({ ...base, compositing: undefined }) === false)
}

// XP by rarity (services/xp.js): the bands KoZo shows, and never less than the old rule.
function xpRuleTests() {
  const xp = require(path.join(__dirname, '..', 'electron', 'services', 'xp.js'))
  check('xp: rarer unlocks are worth more', [90, 40, 20, 10, 2].map(xp.xpForUnlock).join() === '55,80,120,250,500', [90, 40, 20, 10, 2].map(xp.xpForUnlock).join())
  check('xp: band edges match the rarity names (50 Common, 5 Very Rare)', xp.xpForUnlock(50) === 55 && xp.xpForUnlock(49.9) === 80 && xp.xpForUnlock(5) === 250 && xp.xpForUnlock(4.9) === 500)
  check('xp: names follow lib/utils rarityLabel', xp.rarityOf(2).name === 'Ultra Rare' && xp.rarityOf(10).name === 'Very Rare' && xp.rarityOf(20).name === 'Rare' && xp.rarityOf(40).name === 'Uncommon' && xp.rarityOf(80).name === 'Common')
  check('xp: an unknown rarity is 55 and has no name', xp.xpForUnlock(null) === 55 && xp.rarityOf(null) === null)
  let lower = null
  for (let p = 0; p <= 100; p += 0.25) { const old = 30 + Math.round((100 - p) / 2); if (xp.xpForUnlock(p) < old) { lower = p; break } }
  check('xp: no unlock is worth less than under the old rule (no level goes down)', lower === null, 'at ' + lower + '%')
  check('xp: 100% a game is 10 per achievement, 100 to 1,000', xp.perfectBonus(3) === 100 && xp.perfectBonus(40) === 400 && xp.perfectBonus(666) === 1000 && xp.perfectBonus(0) === 0)
  check('xp: the guide gets every rule', xp.RULES.rarity.length === 5 && xp.RULES.hourMilestones.length === 4 && xp.RULES.finish === 250 && xp.RULES.replayMinHours === 1)
}

// ── This round: progress counters, game folders for sizes, cheaper stores, the calendar's controls ──
function roundFourTests() {
  // Achievement progress from Steam's schema and stats files (Severed Steel's shape on a real PC).
  const kv = require(path.join(__dirname, '..', 'electron', 'services', 'binaryKV.js'))
  const schema = { 1227690: { stats: {
    2: { name: 'HEADSHOTS', type: 'INT' },
    4: { name: 'LEVEL', type: 'INT' },
    7: { name: 'ACCURACY', type: 'FLOAT' },
    1: { type: 'ACHIEVEMENTS', bits: {
      0: { name: '50_HEADSHOTS', bit: 0, progress: { min_val: 0, max_val: 50, value: { operation: 'statvalue', operand1: 'HEADSHOTS' } } },
      1: { name: 'FIREFIGHT10', bit: 1, progress: { min_val: 0, max_val: 10, value: { operation: 'statvalue', operand1: 'LEVEL' } } },
      2: { name: 'ONE_SHOT', bit: 2, progress: { min_val: 0, max_val: 1, value: { operation: 'statvalue', operand1: 'HEADSHOTS' } } },
      3: { name: 'SHARP', bit: 3, progress: { min_val: 0, max_val: 90, value: { operation: 'statvalue', operand1: 'ACCURACY' } } },
      4: { name: 'NO_STAT', bit: 4 },
    } },
  } } }
  const floatBits = (() => { const b = Buffer.alloc(4); b.writeFloatLE(42.5); return b.readInt32LE(0) })()
  const stats = { cache: { 2: { data: 31 }, 7: { data: floatBits } } }
  const prog = kv.achievementProgress(schema, stats)
  check('progress: a counted achievement reads its stat', prog.get('50_headshots')?.cur === 31 && prog.get('50_headshots')?.max === 50, JSON.stringify([...prog]))
  check('progress: a stat never set is 0', prog.get('firefight10')?.cur === 0 && prog.get('firefight10')?.max === 10)
  check('progress: a 0 to 1 target says nothing and is left out', !prog.has('one_shot') && !prog.has('no_stat'))
  check('progress: a float stat kept as its raw bits reads as the number', prog.get('sharp')?.cur === 42, JSON.stringify(prog.get('sharp')))
  check('progress: no schema, nothing', kv.achievementProgress(null, stats).size === 0)

  // The folder a game's size is counted from.
  const gs = require(path.join(__dirname, '..', 'electron', 'services', 'gameSizes.js'))
  check('size root: a Steam game is its steamapps\\common folder',
    gs.sizeRoot('D:\\SteamLibrary\\steamapps\\common\\Crimson Desert\\bin64') === 'D:\\SteamLibrary\\steamapps\\common\\Crimson Desert' &&
    gs.sizeRoot('C:\\Program Files (x86)\\Steam\\steamapps\\common\\PBZ\\steam') === 'C:\\Program Files (x86)\\Steam\\steamapps\\common\\PBZ')
  check('size root: build folders come off', gs.sizeRoot('C:\\Games\\007 First Light\\Retail') === 'C:\\Games\\007 First Light' && gs.sizeRoot('C:\\Games\\Cyberpunk 2077\\bin\\x64') === 'C:\\Games\\Cyberpunk 2077')
  check('size root: an Unreal game goes past its project when the engine is beside it',
    gs.sizeRoot('M:\\Games\\Khazan\\BBQ\\Binaries\\Win64', (p) => p === 'M:\\Games\\Khazan\\Engine') === 'M:\\Games\\Khazan' &&
    gs.sizeRoot('M:\\Games\\Khazan\\BBQ\\Binaries\\Win64', () => false) === 'M:\\Games\\Khazan\\BBQ')
  check('size root: never a drive', gs.sizeRoot('D:\\bin64') === 'D:\\bin64' && gs.sizeRoot('') === null)
  const shared = gs.dedupe([
    { id: 1, name: 'Call of Duty HQ', root: 'C:\\Call of Duty\\sp26' },
    { id: 2, name: 'Modern Warfare 4', root: 'C:\\Call of Duty' },
    { id: 3, name: 'Dead Space', root: 'D:\\Games\\Dead Space' },
  ])
  check('size root: a game inside another\'s folder is counted once, under the outer one',
    shared[0].inside === 'Modern Warfare 4' && !shared[1].inside && !shared[2].inside)
  const grouped = gs.group([{ drive: 'C:', free: 1, size: 100 }], [{ id: 1, name: 'A', install_path: 'C:\\X', size: 40 }, { id: 2, name: 'B', install_path: 'C:\\X\\Y', size: 40, inside: 'A' }])
  check('size root: the drive total leaves the inner one out', grouped[0].gamesBytes === 40 && grouped[0].games[1].inside === 'A')

  // Steam's manifest: name and size (Need for Speed Unbound installs to "Excalibur").
  const ic = require(path.join(__dirname, '..', 'electron', 'services', 'installCheck.js'))
  const acf = ic.parseAcf('"AppState"\n{\n\t"appid"\t\t"1846380"\n\t"name"\t\t"Need for Speed™ Unbound"\n\t"StateFlags"\t\t"4"\n\t"installdir"\t\t"Excalibur"\n\t"SizeOnDisk"\t\t"37539827450"\n}\n')
  check('Steam manifest: the game\'s name and size', acf.name === 'Need for Speed™ Unbound' && acf.installdir === 'Excalibur' && acf.sizeOnDisk === 37539827450)
  const { steamNameFor, pickBestExe, isHelperExe, isJunkFolder } = require(path.join(__dirname, '..', 'electron', 'services', 'pcScanner.js'))
  // Scan PC picked EA's overlay injector for Need for Speed Unbound (folder "Excalibur"), and
  // offered the EA app itself as a game.
  check('scan: a codename folder\'s game file is found by Steam\'s name, not its overlay tool or its trial',
    pickBestExe([{ name: 'NeedForSpeedUnboundTrial.exe', size: 5, looksGame: false }, { name: 'NeedForSpeedUnbound.exe', size: 4, looksGame: false }, { name: 'overlayinjector.exe', size: 1, looksGame: true }], 'Excalibur', 'Need for Speed™ Unbound') === 'NeedForSpeedUnbound.exe')
  check('scan: a trial copy only when nothing else carries the name', pickBestExe([{ name: 'GameTrial.exe', size: 9 }, { name: 'Game.exe', size: 3 }], 'Game Thing') === 'Game.exe')
  check('scan: helpers are never the game',
    ['EALaunchHelper.exe', 'UE4PrereqSetup_x64.exe', 'unins000.exe', 'Uninstall.exe', 'SteamErrorReporter.exe', 'overlayinjector.exe', 'Touchup.exe'].every(isHelperExe) &&
    !['Dead Space.exe', 'NeedForSpeedUnbound.exe', 'GTA5.exe', 'PBZ.exe', 'Overlord.exe', 'NSUNSC.exe'].some(isHelperExe))
  check('scan: a store\'s own app is no game, its games folder is',
    isJunkFolder('C:\\Program Files\\Electronic Arts\\EA Desktop\\13.8\\EA Desktop') && isJunkFolder('C:\\Program Files (x86)\\Battle.net') &&
    !isJunkFolder('C:\\Program Files (x86)\\GOG Galaxy\\Games\\Witcher 3') && !isJunkFolder('C:\\Program Files (x86)\\Ubisoft\\Ubisoft Game Launcher\\games\\Far Cry 6'))
  check('Steam names: a codename folder takes Steam\'s name, a plain one keeps its own',
    steamNameFor('Excalibur', 'Need for Speed™ Unbound') === 'Need for Speed™ Unbound' && steamNameFor('Crimson Desert', 'Crimson Desert Enhanced') === null &&
    steamNameFor('Need for Speed Heat', 'Need for Speed™ Heat ') === null && steamNameFor('SeveredSteel', 'Severed Steel') === null && steamNameFor('PBZ', '') === null)

  // Prices: another store under yours, both in US dollars.
  const deals = require(path.join(__dirname, '..', 'electron', 'services', 'deals.js'))
  check('prices: US dollars are told apart', deals.isUsd('$2.29') && deals.isUsd(' $14.84 USD') && !deals.isUsd('CDN$ 2.99') && !deals.isUsd('A$ 3.95') && !deals.isUsd('2,29€') && !deals.isUsd(''))
  const stores = [
    { store: 'Steam', storeID: '1', price: 1.99, url: 's' },
    { store: 'GOG', storeID: '7', price: 9.99, url: 'g' },
    { store: 'Fanatical', storeID: '15', price: 8.49, url: 'f' },
  ]
  const ch = deals.cheaperStore(stores, 1484)
  check('prices: the cheapest other store under your Steam price', ch?.store === 'Fanatical' && ch.cents === 849 && ch.save === 43, JSON.stringify(ch))
  check('prices: Steam itself is never "another store", and nothing under yours is nothing', deals.cheaperStore(stores, 800) === null && deals.cheaperStore([], 1484) === null && deals.cheaperStore(stores, 0) === null)
  check('prices: lowest-price alert is the deepest discount in your money',
    deals.lowestTarget({ original: 2299, finalText: '$2.29' }, { lowest: 2.99, steamRetail: 29.99 }) === 229 &&
    deals.lowestTarget({ original: 4999, finalText: '$9.99' }, { lowest: 4.99, steamRetail: null }) === 499 &&
    deals.lowestTarget({ original: 4999, finalText: '49,99€' }, { lowest: 4.99 }) === null &&
    deals.lowestTarget({ original: 4999 }, { lowest: null }) === null)

  // Upcoming: the Steam layout's controls on every layout.
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'upcomingPick.js'), 'utf8').replace(/export (function|const)/g, '$1')
  const { calendarKeep } = new Function(src + '; return { calendarKeep }')()
  const games = [
    { appid: 1, calOrder: 1, tagIds: [19] },
    { appid: 2, calOrder: 2, tagIds: [21], early: true },
    { appid: 3, calOrder: 3, tagIds: [19], owned: true },
    { appid: 4, popRank: 5 },
    { appid: 5, calOrder: 9, onWishlist: true },
  ]
  const ids = (o) => [...calendarKeep(games, o)].sort((a, b) => a - b).join()
  check('calendar controls: Game count keeps the best ranked, wishlisted always', ids({ count: 2 }) === '1,2,5', ids({ count: 2 }))
  check('calendar controls: a feed-only game comes after the calendar\'s', ids({ count: 4 }) === '1,2,3,4,5' && ids({ count: 3 }) === '1,2,3,5')
  check('calendar controls: tag, Early Access, owned and wishlist only', ids({ count: 0, tag: 19 }) === '1,3' && ids({ count: 0, hideEarly: true, hideOwned: true }) === '1,4,5' && ids({ count: 0, wish: 'only' }) === '5')
}

// ── Sessions, notifications, the controller, streak freezes and versions (1.14) ──
function roundFiveTests() {
  console.log('\nsessions, notifications, controller, streak freezes, versions')
  // Loaded fresh: an earlier test stubs services/xp.js in the require cache.
  const fresh = (rel) => { const p = require.resolve(path.join(__dirname, '..', 'electron', rel)); delete require.cache[p]; return require(p) }

  // The desktop probe's lines (services/desktopProbe.js).
  const probe = fresh('services/desktopProbe.js')
  check('probe: a watched game starting', JSON.stringify(probe.parseLine('S\t4242\tGame.EXE')) === JSON.stringify({ kind: 'start', pid: 4242, exe: 'game.exe' }))
  check('probe: B held with KoZo in front sends KoZo back to the game', probe.parseLine('BACK')?.kind === 'BACK')
  check('probe: the B-held rule is in the probe (B alone, KoZo in front, not while recording)', /b == PAD_B/.test(require('fs').readFileSync(path.join(__dirname, '..', 'electron', 'services', 'desktopProbe.js'), 'utf8')) && /fpid == \(uint\)parentPid\) Emit\("BACK"\)/.test(require('fs').readFileSync(path.join(__dirname, '..', 'electron', 'services', 'desktopProbe.js'), 'utf8')))
  check('probe: a session process exiting', probe.parseLine('X\t4242')?.kind === 'exit' && probe.parseLine('X\t4242').pid === 4242)
  check('probe: controller slots and the wake combo', probe.parseLine('P+0')?.connected === true && probe.parseLine('P-3')?.slot === 3 && probe.parseLine('P-3')?.connected === false && probe.parseLine('WAKE')?.kind === 'WAKE')
  const mem = probe.parseLine('MEM\t10:2048\t11:512\tx:9')
  check('probe: memory per process', mem?.kind === 'memory' && mem.kb.get(10) === 2048 && mem.kb.get(11) === 512 && mem.kb.size === 2)
  check('probe: anything else is nothing', probe.parseLine('X\tabc') === null && probe.parseLine('') === null && probe.parseLine('Z\t1') === null)
  check('probe: one compiled loop that reads stdin and waits on handles', /OpenStandardInput/.test(probe.PS_SCRIPT) && /WaitForSingleObject/.test(probe.PS_SCRIPT) && /CreateToolhelp32Snapshot/.test(probe.PS_SCRIPT) && !/Get-Process -Id \$front/.test(probe.PS_SCRIPT))

  // Controller combos (services/controllerWake.js).
  const cwk = fresh('services/controllerWake.js')
  check('controller: the built-in combos', cwk.comboMask('guide') === 0x0400 && cwk.comboMask('viewmenu') === 0x0030 && cwk.comboMask('lbrbmenu') === 0x0310)
  check('controller: a recorded combo needs two buttons', cwk.comboMask('custom:4352') === 4352 && cwk.comboMask('custom:4096') === 0 && cwk.comboMask('custom:abc') === 0 && cwk.comboMask('nonsense') === 0)

  {
    const bw = require('../electron/lib/busyWork')
    let ran = 0
    const endA = bw.start('downloading your game saves'), endB = bw.start('moving your backups')
    bw.whenFree(() => ran++)
    const during = bw.current()
    endA(); const afterOne = ran
    endB(); endB()
    let now = 0; bw.whenFree(() => now++)
    check('busy work: an update waits until every job is done, then runs once', during === 'downloading your game saves' && afterOne === 0 && ran === 1 && now === 1 && bw.current() === null)
  }

  // Release dates (services/releaseWatch.js).
  const rw = fresh('services/releaseWatch.js')
  check('release dates: the same date written another way says nothing', rw.dateChange('Dec 3, 2026', '3 Dec, 2026') === null && rw.dateChange('June 2027', 'Jun 2027') === null)
  check('release dates: announced, delayed, moved up, removed',
    rw.dateChange('Coming soon', 'Dec 3, 2026') === 'announced' && rw.dateChange('Dec 3, 2026', 'Dec 10, 2026') === 'delayed' &&
    rw.dateChange('Dec 10, 2026', 'Dec 3, 2026') === 'earlier' && rw.dateChange('Dec 3, 2026', 'Coming soon') === 'removed' &&
    rw.dateChange('2026', '2027') === 'delayed' && rw.dateChange('Dec 3, 2026', '2027') === 'delayed')
  check('release dates: a vague date narrowed inside itself says nothing', rw.dateChange('2027', 'Q2 2027') === null && rw.dateChange('2027', 'March 2027') === null && rw.dateChange('', 'Dec 3, 2026') === null)
  check('release dates: a season is its year, never a day', rw.dateSpan('Winter 2026')?.exact === false && rw.releasedTs('Winter 2026') === null && rw.dateSpan('Q1 2027')?.exact === false)
  const at10 = new Date(2026, 11, 2, 10, 30).getTime()
  const due = rw.dueReminders([{ id: 1, release_date: 'Dec 3, 2026' }, { id: 2, release_date: '3 Dec, 2026', release_reminded: 1 }, { id: 3, release_date: 'December 2026' }, { id: 4, release_date: 'Dec 4, 2026' }], at10).map(r => r.id)
  check('reminders: the day before an exact date, once', due.join() === '1', due.join())
  check('reminders: not before 10 in the morning', rw.dueReminders([{ id: 1, release_date: 'Dec 3, 2026' }], new Date(2026, 11, 2, 9, 0).getTime()).length === 0)

  // Price alerts and sale news (services/deals.js).
  const dl = fresh('services/deals.js')
  const hitman = { original: 3299, final: 1319, finalText: '$13.19', pct: 60 }
  check('prices: a lowest-price alert never goes below 90% off (a key shop\'s low)', dl.lowestTarget(hitman, { lowest: 0.47, steamRetail: 32.99 }) === 329)
  check('prices: an alert below 90% off gets a fix, others none',
    dl.alertFixes({ state: 'waiting', target: 47, targetCc: 'JO', price: hitman, info: { lowest: 0.47, steamRetail: 32.99 } }).fix === 329 &&
    dl.alertFixes({ state: 'waiting', target: 900, targetCc: 'JO', price: hitman, info: null }).fix === null &&
    dl.alertFixes({ state: 'reached', target: 47, targetCc: 'JO', price: hitman, info: null }).fix === null)
  check('prices: a US alert moves to this country by the full prices', dl.alertFixes({ state: 'currency', target: 828, targetCc: 'US', price: { original: 1499, final: 1499, finalText: '$14.99' }, info: { steamRetail: 19.99 } }).convert === 621)
  const sale = (id, pct, low) => ({ appid: id, name: 'G' + id, price: { pct, endsAt: 1 }, low })
  let st = dl.saleNews([sale(1, 50), sale(2, 75, 'lowest')], null, '2026-11-27')
  check('sales: the first look only remembers what is on sale', st.sales.length === 0 && st.lows.length === 0)
  st = dl.saleNews([sale(1, 50), sale(2, 75, 'lowest'), sale(3, 30)], st.next, '2026-11-27')
  check('sales: a new sale on your list is news', st.sales.map(g => g.appid).join() === '3')
  let st2 = dl.saleNews([sale(1, 50), sale(2, 75, 'lowest'), sale(3, 30), sale(4, 40, 'lowest')], st.next, '2026-11-27')
  check('sales: one notice a day for sales, a new lowest price at once', st2.sales.length === 0 && st2.lows.map(g => g.appid).join() === '4')
  st2 = dl.saleNews([sale(1, 50), sale(2, 75, 'lowest'), sale(3, 30), sale(4, 40, 'lowest')], st2.next, '2026-11-28')
  check('sales: the one held back comes the next day', st2.sales.map(g => g.appid).join() === '4' && st2.lows.length === 0)
  check('sales: a sale that ended and starts again is news again', dl.saleNews([sale(1, 60)], { day: null, sales: { 1: '50:1' }, lows: {} }, '2026-11-29').sales.length === 1)

  // Streak freezes (services/xp.js).
  const xp = fresh('services/xp.js')
  const range = (a, b) => { const out = []; for (let d = new Date(a + 'T00:00:00Z'); d <= new Date(b + 'T00:00:00Z'); d = new Date(d.getTime() + 864e5)) out.push(d.toISOString().slice(0, 10)); return out }
  let days = [...range('2026-11-01', '2026-11-10'), ...range('2026-11-12', '2026-11-20')]
  let sr = xp.streakRuns(days, { since: '2026-11-27', today: '2026-11-27' })
  check('streak: a break from before freezes changes nothing (no XP moves)', sr.longest === 10 && sr.current === 0 && sr.frozen.length === 0, JSON.stringify(sr))
  sr = xp.streakRuns(days, { since: '2026-11-01', today: '2026-11-21' })
  check('streak: 7 days in a row earn a freeze, a missed day uses it', sr.longest === 19 && sr.current === 19 && sr.frozen.join() === '2026-11-11', JSON.stringify(sr))
  days = [...range('2026-10-01', '2026-10-21'), ...range('2026-10-24', '2026-10-26')]
  sr = xp.streakRuns(days, { since: '2026-10-01', today: '2026-10-27' })
  check('streak: two freezes at most, two missed days use both, frozen days add no day', sr.longest === 24 && sr.freezes === 0 && sr.frozen.length === 2, JSON.stringify(sr))
  days = [...range('2026-10-01', '2026-10-21'), ...range('2026-10-25', '2026-10-26')]
  sr = xp.streakRuns(days, { since: '2026-10-01', today: '2026-10-27' })
  check('streak: three missed days break it, the freezes are kept', sr.longest === 21 && sr.current === 2 && sr.freezes === 2, JSON.stringify(sr))
  days = range('2026-11-10', '2026-11-24')
  const cand = xp.repairCandidate(days, '2026-11-27')
  sr = xp.streakRuns(days, { since: '2026-11-27', repairDays: cand, today: '2026-11-27' })
  check('streak: the repair covers the break going on now', cand?.join() === '2026-11-25,2026-11-26' && sr.current === 15, JSON.stringify({ cand, sr }))
  check('streak: a long break has no repair', xp.repairCandidate(range('2026-11-01', '2026-11-10'), '2026-11-27') === null)
  check('streak: today not played yet breaks nothing', xp.streakRuns(range('2026-11-20', '2026-11-26'), { since: '2026-11-27', today: '2026-11-27' }).current === 7)

  // Your copy's version in Steam's news (services/gameVersion.js).
  const gv = fresh('services/gameVersion.js')
  const news = [{ title: 'Update 1.0140.0', date: 5, patch: true }, { title: 'Hotfix 1.0131.2', date: 4, patch: true }, { title: 'Patch notes', date: 3, patch: true }, { title: 'Version 1.0130.1 is live', date: 2 }, { title: 'Patch 1.0120', date: 1, patch: true }]
  check('version: found in older news, the updates after it counted', gv.versionInNews('1.0130.1', news)?.newer === 3 && gv.versionInNews('1.0140', news)?.newer === 0 && gv.versionInNews('9.9', news) === null)
  check('version: named in the news is a real answer, not "maybe"',
    gv.versionState({ version: '1.0130.1', date: 1 }, { build: 5, at: 9e12 }, gv.versionInNews('1.0130.1', news)) === 'behind' &&
    gv.versionState({ version: '1.0130.1', date: 1 }, { build: 5, at: 9e12 }, null) === 'unknown')
}

// KoZo on your phone (services/cloudSync.js) and the Steam sign-in checks it shares with
// the phone service (electron/lib/openidCheck.js).
function phoneTests() {
  const cs = require('../electron/services/cloudSync')
  const oc = require('../electron/lib/openidCheck')
  const games = [
    { id: 1, name: 'Hades', steam_app_id: 1145360, install_path: 'C:/Games/Hades', exe_name: 'Hades.exe', launch_file: 'C:/x.bat', save_paths: '["C:/saves"]', banner_local_path: 'C:/k/1.jpg', total_playtime_seconds: 7200, completion_status: 'finished', _unlocked: 3, _total: 49, genres: '["Action"]' },
    { id: 2, name: 'Secret', is_hidden: 1, total_playtime_seconds: 10 },
    { id: 3, name: 'Gone', is_archived: 1, total_playtime_seconds: 10 },
  ]
  const lib = cs.buildLibrary(games, { sessionsBy: new Map([[1, 4]]), coverOf: () => 'img:' + 'a'.repeat(40) })
  const text = JSON.stringify(lib)
  check('phone: the library leaves out Hidden and removed games', lib.games.length === 1 && lib.games[0].name === 'Hades')
  check('phone: no folders, files, saves or launchers go up', !/Games|Hades\.exe|\.bat|saves|install_path|exe_name|save_paths|launch_file/.test(text), text)
  check('phone: hours, sessions, achievements and cover come along', lib.games[0].seconds === 7200 && lib.games[0].sessions === 4 && lib.games[0].ach.join('/') === '3/49' && lib.games[0].cover.startsWith('img:') && lib.games[0].genres[0] === 'Action')
  const list = cs.buildList([{ id: 9, name: 'Silksong', steam_app_id: 1030300, status: 'upcoming', banner_url: 'https://cdn.example/x.jpg', release_watch: 1, price_target_cents: 999, price_target_cc: 'JO', price_target_hit: 0, game_banner_local_path: 'C:/k/9.jpg' },
    { id: 10, name: 'Local', banner_url: 'javascript:alert(1)', game_banner_local_path: 'C:/k/10.jpg' }], { coverOf: r => r.id === 10 ? 'img:' + 'b'.repeat(40) : null })
  check('phone: a list row keeps its art, tracking and alert', list.rows[0].art === 'https://cdn.example/x.jpg' && list.rows[0].track === true && list.rows[0].alert.cents === 999 && list.rows[0].alert.cc === 'JO')
  check('phone: a bad art address is never sent; the local cover is used', list.rows[1].art === 'img:' + 'b'.repeat(40) && !JSON.stringify(list).includes('C:/'))
  // The shape steamCalendar.get really returns: pictures under `art` (the phone showed none).
  const up = cs.buildUpcoming([], { from: 0, to: 1, items: Array.from({ length: 12 }, (_, i) => ({ appid: i + 1, name: 'G' + i, day: Date.UTC(2026, 11, 3), art: { capsule: 'https://x/' + i, portrait: 'https://p/' + i }, tagIds: [1, 2], onWishlist: i === 0 })) })
  check('phone: the calendar keeps 8 games a day', up.calendar.items.length === 8 && up.calendar.items[0].tagIds === undefined)
  check('phone: calendar games keep their pictures', up.calendar.items[0].capsule === 'https://x/0' && up.calendar.items[0].portrait === 'https://p/0' && up.calendar.items[0].onWishlist === true)
  check('phone: Discounts with no answer yet are empty, not missing', cs.buildDeals(null).deals.length === 0)
  const call = (type, payload, rowId = 9) => cs.opToCall({ type, payload }, rowId)
  const upd = call('list.update', { id: 9, fields: { status: 'finished', rating: 8 } })
  check('phone: a status change runs the Game List handler, quietly', upd.channel === 'gameList:update' && upd.args[0] === 9 && upd.args[1].status === 'finished' && upd.args[1].rating === 8 && upd.args[2].quiet === true)
  check('phone: a bad status or rating is refused', call('list.update', { fields: { status: 'deleted' } }).invalid && call('list.update', { fields: { rating: 11 } }).invalid && call('list.update', { fields: {} }).invalid)
  check('phone: plan, untrack, remove, alerts map to their handlers', call('list.plan', { month: '2026-12' }).channel === 'gameList:planMonth' && call('list.plan', { month: 'soon' }).invalid &&
    call('list.untrack', {}).channel === 'gameList:untrack' && call('list.remove', {}).channel === 'gameList:delete' &&
    call('alert.set', { appid: 5, cents: 499 }).args.join() === '5,499,[object Object]' && call('alert.remove', { appid: 5 }).args[1] === null)
  check('phone: nothing can start a game', call('games.launch', { id: 1 }).invalid && call('list.launch', {}).invalid)
  // Steam sign-in checks, shared with the phone service.
  const rt = 'http://127.0.0.1:5000/callback'
  const fresh = new Date().toISOString().replace(/\.\d+Z$/, 'Z') + 'xyz'
  const params = new URLSearchParams({ 'openid.mode': 'id_res', 'openid.op_endpoint': oc.STEAM_OP, 'openid.claimed_id': 'https://steamcommunity.com/openid/id/76561198000000001',
    'openid.identity': 'https://steamcommunity.com/openid/id/76561198000000001', 'openid.return_to': rt, 'openid.response_nonce': fresh, 'openid.signed': 'op_endpoint,claimed_id,identity,return_to,response_nonce' })
  const good = oc.verifyAssertion(params, { signatureOk: true, returnTo: rt, steamDate: new Date().toUTCString() })
  check('sign-in: a fresh, signed answer for this return address passes', good.ok && good.steamId === '76561198000000001')
  check('sign-in: unsigned, another return address, or old is refused', !oc.verifyAssertion(params, { signatureOk: false, returnTo: rt }).ok &&
    !oc.verifyAssertion(params, { signatureOk: true, returnTo: 'http://127.0.0.1:6000/callback' }).ok &&
    !oc.verifyAssertion(params, { signatureOk: true, returnTo: rt, now: Date.now() + 3600e3, steamDate: new Date(Date.now() + 3600e3).toUTCString() }).ok)
  const fewer = new URLSearchParams(params); fewer.set('openid.signed', 'claimed_id,identity')
  check('sign-in: an answer that does not sign what is read is refused', !oc.verifyAssertion(fewer, { signatureOk: true, returnTo: rt }).ok)
  check('sign-in: the old nonce check gives the same answers', require('../electron/services/steamOpenId').nonceIsFresh(fresh, new Date().toUTCString()) && !oc.nonceIsFresh('2001-01-01T00:00:00Zx', new Date().toUTCString()))
}

// KoZo on your phone: changes shown at once, waiting for the PC (src/phone/pending.js).
async function phonePendingTests() {
  const { pathToFileURL } = require('url')
  const pend = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'phone', 'pending.js')).href)
  const rows = [{ id: 1, name: 'Celeste', steam_app_id: 504230, status: 'want_to_play', track: false }, { id: 2, name: 'Silksong', steam_app_id: 1030300, status: 'upcoming', track: true }]
  const ops = [
    { id: 'a1', type: 'list.add', payload: { name: 'Hades II', steam_app_id: 1145350, status: 'want_to_play' } },
    { id: 'a2', type: 'list.update', payload: { id: 1, fields: { status: 'finished', rating: 9 } } },
    { id: 'a3', type: 'list.untrack', payload: { id: 2 } },
    { id: 'a4', type: 'list.update', payload: { id: 'op:a1', fields: { status: 'playing' } } },
  ]
  const out = pend.pendingRows(rows, ops)
  check('phone app: an added game shows at once, marked waiting', out[0].name === 'Hades II' && out[0].waiting && out[0].id === 'op:a1')
  check('phone app: a change to a game added on the phone applies to it', out[0].status === 'playing')
  check('phone app: a status and rating change shows at once', out.find(r => r.id === 1).status === 'finished' && out.find(r => r.id === 1).rating === 9)
  check('phone app: untracking an Upcoming-only game takes it off', !out.some(r => r.id === 2))
  check('phone app: the PC copy is not changed', rows[0].status === 'want_to_play' && rows.length === 2)
  check('phone app: a game already on the list is not added twice', pend.pendingRows(rows, [{ id: 'b', type: 'list.add', payload: { name: 'Celeste', steam_app_id: 504230 } }]).length === 2)
  const t = 1000000
  const settled = pend.settleOps([
    { id: 'x', applied_at: t, result: { status: 'done' } },
    { id: 'y', applied_at: t, result: { status: 'gone' } },
    { id: 'z' },
  ], t - 1, t + 1000)
  check('phone app: an applied change waits for the new Game List', !settled.find(o => o.id === 'x').done && settled.find(o => o.id === 'y').done && !settled.find(o => o.id === 'z').done)
  check('phone app: it is done once the PC sent a newer list', pend.settleOps([{ id: 'x', applied_at: t, result: { status: 'done' } }], t + 5, t + 10)[0].done)
  check('phone app: a skipped change says why', /removed on your PC/.test(pend.failedNote({ result: { status: 'gone' } })) && pend.failedNote({ result: { status: 'done' } }) === null)
}

// Moving several Game List games at once (src/lib/moveTogether.js).
// The Genre dropdowns, the Games like chips, the Finished page's own order, and the uninstalled card.
async function listRoundTests() {
  const load = (f) => import(require('url').pathToFileURL(path.join(__dirname, '..', 'src', 'lib', f)).href)
  const asText = async (f) => import('data:text/javascript;base64,' + Buffer.from(require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', f), 'utf8')).toString('base64')).catch(() => load(f))
  const main = require('../electron/lib/genreMatch')
  const NAMES = require('../electron/lib/genreNames.json')
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'src', 'lib', 'genres.js'), 'utf8').replace(/^import NAMES.*$/m, `const NAMES = ${JSON.stringify(NAMES)}`)
  const page = await import('data:text/javascript;base64,' + Buffer.from(src).toString('base64'))
  const GAMES = [
    { tags: '["Survival Horror","Zombies"]' }, { tags: ['Souls-like', 'Action RPG'], genres: '["Action","Free To Play"]' }, { genres: '["RPG"]', tags: null },
    { tags: JSON.stringify([...Array(10).fill('Cats'), 'Horror']) }, { tags: '{', genres: null }, {}, { tags: ['Online Co-Op', 'World War II', 'Open World'] }]
  const differ = []
  for (const [i, g] of GAMES.entries()) for (const n of [...NAMES, 'Free To Play', '', null]) if (page.hasGenre(g, n) !== main.hasGenre(g, n)) differ.push([i, n])
  check('genre: the pages and the Game List use the same rule', differ.length === 0, JSON.stringify(differ))
  const has = (n) => GAMES.map((g, i) => (main.hasGenre(g, n) ? i : '')).join('')
  check('genre: Horror takes Survival Horror, only from the ten strongest tags', has('Horror') === '0' && has('RPG') === '12' && has('Co-op') === '6' && has('War') === '' && has('') === '', [has('Horror'), has('RPG'), has('Co-op')].join('|'))
  check('genre: only genres your games have are offered, A to Z', main.genresIn(GAMES).join() === 'Action,Action RPG,Co-op,Free To Play,Horror,Open World,RPG,Souls-like,Survival Horror,Zombies' && main.genresIn([]).length === 0, main.genresIn(GAMES).join())
  check('genre: the list as Steam tags, a name Steam lacks is left out', page.genreTags([{ id: 9, name: 'souls-like' }, { id: 8, name: 'Cats' }, { id: 7, name: 'Horror' }]).map(x => x.id).join() === '7,9' && page.genreTags(null).length === 0)
  const api = require('../electron/services/steamApi')
  const f = (appid, tagIds, count, pct, extra = {}) => ({ appid, name: `G${appid}`, type: 0, tags: tagIds.map(id => ({ id })), reviews: count ? { count, pct } : null, releasedAt: 1, ...extra })
  const many = Array.from({ length: 10 }, (_, i) => 100 + i)
  const kept = api.genreGames([f(1, [5], 20, 100), f(2, [5], 50000, 95), f(3, [5], 80, 100), f(4, [...many, 5], 90000, 99), f(5, [5], 0, 0, { releasedAt: null, release: { soon: true } }), undefined, f(6, [5], 9000, 90, { type: 4 })], 5)
  check('genre games: really that genre, enough reviews, best first', kept.map(g => g.appid).join() === '3,2' || kept.map(g => g.appid).join() === '2,3', kept.map(g => g.appid).join())
  check('genre games: coming soon only', api.genreGames([f(1, [5], 500, 90), f(5, [5], 0, 0, { releasedAt: null, release: { soon: true } })], 5, { soon: true }).map(g => g.appid).join() === '5')

  const { playedSeeds } = await asText('playedSeeds.js')
  const now = Date.parse('2026-12-13T12:00:00Z')
  const ago = (d) => new Date(now - d * 86400000).toISOString()
  const games = [
    { id: 1, steam_app_id: 10, name: 'Old Love', total_playtime_seconds: 900000 },
    { id: 2, steam_app_id: 20, name: 'This Week', total_playtime_seconds: 20000 },
    { id: 3, steam_app_id: 30, name: 'Last Month', total_playtime_seconds: 60000 },
    { id: 4, steam_app_id: 40, name: 'Dropped', total_playtime_seconds: 60000, completion_status: 'dropped' },
    { id: 5, steam_app_id: 50, name: 'Just Finished', total_playtime_seconds: 70000, completion_status: 'finished', completion_status_at: ago(50) },
    { id: 6, steam_app_id: 60, name: 'Bad', total_playtime_seconds: 800000 },
    { id: 7, steam_app_id: null, name: 'No Steam', total_playtime_seconds: 900000 },
    { id: 8, steam_app_id: 80, name: 'A Look', total_playtime_seconds: 600 },
  ]
  const rows = [{ steam_app_id: 60, rating: 4, name: 'Bad' }, { steam_app_id: 90, rating: 9, name: 'Rated Nine' }, { steam_app_id: 91, rating: 6, name: 'Rated Six' }]
  const lately = [{ game_id: 2, seconds: 18000, last_at: ago(1) }, { game_id: 3, seconds: 30000, last_at: ago(28) }, { game_id: 4, seconds: 30000, last_at: ago(1) }, { game_id: 6, seconds: 90000, last_at: ago(1) }, { game_id: 8, seconds: 600, last_at: ago(1) }]
  const seeds = playedSeeds({ games, rows, lately, now })
  check('chips: played lately, then finished or loved, then most played', seeds.map(x => x.name).join(', ') === 'This Week, Last Month, Just Finished, Rated Nine, Old Love', seeds.map(x => x.name).join(', '))
  check('chips: each says why', seeds[0].why === 'Played 5h in the last 30 days' && seeds[3].why === 'You rated it 9', JSON.stringify(seeds.map(x => x.why)))
  check('chips: nothing played is no chips, and never more than ten', playedSeeds({}).length === 0 && playedSeeds({ games: Array.from({ length: 30 }, (_, i) => ({ id: i, steam_app_id: i + 1, name: `g${i}`, total_playtime_seconds: 9000 })), now }).length === 10)

  const fo = await asText('finishedOrder.js')
  const mine = fo.inMyOrder([{ game_id: 1, name: 'a', finished_order: 1 }, { list_id: 2, name: 'b', finished_order: 0 }, { game_id: 3, name: 'c', finished_at: '2026-01-01' }, { game_id: 4, name: 'd', finished_at: '2026-02-01' }])
  check('finished order: yours, with new ones first', mine.map(fo.finishedKey).join() === 'g4,g3,l2,g1', mine.map(fo.finishedKey).join())
  const { placeKept } = require('../electron/db/queries/games')
  const at = Date.parse('2026-12-01T00:00:00Z')
  check('finished order: finished again after the last drag is new', placeKept({ finished_order: 0, finished_at: '2026-11-01T00:00:00Z' }, at) && !placeKept({ finished_order: 0, finished_at: '2026-12-02T00:00:00Z' }, at) && !placeKept({ finished_order: null }, at))

  const { pickPending } = require('../electron/services/uninstalled')
  const gone = [{ id: 1, install_path: 'C:\\A', completion_status: 'finished' }, { id: 2, install_path: 'C:\\B', completion_status: 'playing' }, { id: 3, install_path: 'C:\\C', completion_status: null, list_status: 'finished' }, { id: 4, install_path: 'C:\\D', completion_status: 'dropped' }, { id: 5, install_path: 'C:\\E', completion_status: 'playing', list_status: 'finished' }]
  check('uninstalled: a game marked Finished, On hold or Dropped is never asked about', pickPending([...gone, { id: 6, install_path: 'C:\\F', completion_status: 'on_hold' }], {}, () => false).map(r => r.id).join() === '2,5', pickPending(gone, {}, () => false).map(r => r.id).join())
  const seenHere = new Set([2, 5])
  const notHere = pickPending(gone, {}, () => false, seenHere).map(r => r.id).join()
  check("uninstalled: a game never installed on this PC (brought from another) isn't asked about", notHere === '2,5', notHere)
}

async function moveTogetherTests() {
  console.log('\nGame List: move together')
  const { pathToFileURL } = require('url')
  const { moveTogether } = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'lib', 'moveTogether.js')).href)
  const order = [1, 2, 3, 4, 5, 6, 7, 8]
  check('move together: dragged down, they land after the target, in their order', JSON.stringify(moveTogether(order, [5, 2, 3], 7, 2)) === JSON.stringify([1, 4, 6, 7, 2, 3, 5, 8]))
  check('move together: dragged up, they land before the target', JSON.stringify(moveTogether(order, [6, 8], 2, 8)) === JSON.stringify([1, 6, 8, 2, 3, 4, 5, 7]))
  check('move together: one game moves like it always did', JSON.stringify(moveTogether(order, [2], 5, 2)) === JSON.stringify([1, 3, 4, 5, 2, 6, 7, 8]) && JSON.stringify(moveTogether(order, [5], 2, 5)) === JSON.stringify([1, 5, 2, 3, 4, 6, 7, 8]))
  check('move together: dropped on one of them, or nothing changes, gives null', moveTogether(order, [2, 3], 3, 2) === null && moveTogether(order, [3], 4, 3) !== null && moveTogether([1, 2, 3], [2, 3], 1, 2) !== null && moveTogether([1, 2, 3], [1], 2, 1) !== null && moveTogether(order, [9], 2, 9) === null)
  check('move together: six games at once', JSON.stringify(moveTogether([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [2, 4, 5, 7, 8, 9], 1, 4)) === JSON.stringify([2, 4, 5, 7, 8, 9, 1, 3, 6, 10]))
}

// Starting a game (electron/lib/psLaunch.js): the file and folder reach PowerShell as data.
// Pasted into the command, a folder name with a curly quote ran a command (proved with a
// marker file), and "Assassin’s Creed"-style folders failed to start.
function launchSafetyTests() {
  console.log('\nStarting a game safely')
  const pl = require(path.join(__dirname, '..', 'electron', 'lib', 'psLaunch.js'))
  const evilName = 'x\u2019; Set-Content -Path kozo-pwn-marker.txt -Value x; echo \u2019y'
  const script = pl.startScript({ holdMs: 300 })
  check('launch: no part of the path is ever in the command', !script.includes('\u2019') && !script.includes('Set-Content') && /\$env:KOZO_FILE/.test(script) && /\$env:KOZO_CWD/.test(script))
  check('launch: the admin start asks Windows for it', /-Verb RunAs/.test(pl.startScript({ elevated: true })) && !/-Verb RunAs/.test(script))
  if (process.platform !== 'win32') return
  const fs = require('fs'), os = require('os'), { spawnSync } = require('child_process')
  const tmp = tempDir('kozo-launch-')
  try {
    // A real start from a folder with a curly quote in its name: Windows' rundll32 run with
    // no arguments starts and exits without a window, so nothing shows on screen.
    const nice = path.join(tmp, 'Assassin\u2019s Test')
    fs.mkdirSync(nice)
    fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\Windows', 'System32', 'rundll32.exe'), path.join(nice, 'Game.exe'))
    const ok = spawnSync('powershell.exe', pl.startArgs({ holdMs: 300 }), { cwd: tmp, encoding: 'utf8', windowsHide: true, env: pl.startEnv(path.join(nice, 'Game.exe'), nice) })
    check('launch: a folder with a curly quote in its name starts', ok.status === 0 && /KOZO_(PID|EXITED)=/.test(ok.stdout), (ok.stderr || '').trim().slice(0, 120))
    // A folder name that hides a command: it must never run, whatever Start-Process says.
    const evilDir = path.join(tmp, evilName)
    fs.mkdirSync(path.join(tmp, 'x'), { recursive: true })
    spawnSync('powershell.exe', pl.startArgs({ holdMs: 0 }), { cwd: tmp, encoding: 'utf8', windowsHide: true, env: pl.startEnv(path.join(evilDir, 'Game.exe'), evilDir) })
    check('launch: a command hidden in a folder name never runs', !fs.existsSync(path.join(tmp, 'kozo-pwn-marker.txt')))
  } finally { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {} }
}

// The landing page's test servers (scripts/lib/siteFile.js): only files inside site/. An
// address with ".." read files outside it, and a broken one ended the run.
function siteFileTests() {
  console.log('\nTest servers stay inside site/')
  const { siteFile } = require(path.join(__dirname, 'lib', 'siteFile.js'))
  const os = require('os')
  const root = path.join(os.tmpdir(), 'kozo-site')
  const inside = (u) => { const f = siteFile(root, u); return !!f && f.startsWith(root + path.sep) }
  check('site file: the home page and its files', siteFile(root, '/') === path.join(root, 'index.html') && siteFile(root, '/css/site.css?v=2') === path.join(root, 'css', 'site.css') && inside('/js/../index.html'))
  check('site file: ".." in any spelling is refused', ['/../package.json', '/..%2fpackage.json', '/%2e%2e/package.json', '/css/../../x', '/..%5c..%5cx', '/%2e%2e%5cx'].every(u => siteFile(root, u) === null))
  check('site file: a folder whose name starts the same is outside', siteFile(root, '/../kozo-site-old/x') === null)
  check('site file: a broken address or a NUL is refused, never thrown', siteFile(root, '/%E0%A4%A') === null && siteFile(root, '/a%00.html') === null)
}

// The icon in the accent color (electron/appIcon.js, services/shortcutIcon.js): the maker
// asked for "the logo for each color".
function accentIconTests() {
  console.log('\nIcon in the accent color')
  const ic = require(path.join(__dirname, '..', 'electron', 'appIcon.js'))
  const sc = require(path.join(__dirname, '..', 'electron', 'services', 'shortcutIcon.js'))
  check('icon color: nothing, or a broken value, is purple', ic.iconColor(null).hex === '#a78bfa' && ic.iconColor('green').hex === '#a78bfa' && ic.iconColor(null).isDefault)
  check('icon color: a preset is drawn as it is', JSON.stringify(ic.iconColor('#4ADE80').rgb) === JSON.stringify([74, 222, 128]) && !ic.iconColor('#4ade80').rim)
  check('shortcuts: only files named for KoZo are opened (each read holds the main process)', sc.mightBeOurs('C:\\Users\\x\\Desktop\\KoZo.lnk') && sc.mightBeOurs('Start Menu\\Programs\\kozo - beta.lnk') && !sc.mightBeOurs('C:\\Users\\x\\Desktop\\Steam.lnk') && !sc.mightBeOurs(''))
  const dark = ic.iconColor('#101030')
  check('icon color: a very dark color is lifted so it shows on a dark taskbar', Math.max(...dark.rgb) > 120, JSON.stringify(dark.rgb))
  check('icon color: white gets a rim for a light taskbar, a strong color none', ic.iconColor('#ffffff').rim && ic.iconColor('#fff').hex === '#ffffff' && !ic.iconColor('#f87171').rim)
  const size = 32, mask = ic.makeMask(size)
  const px = ic.paint(size, mask, [74, 222, 128])
  const c = (size / 2) * size + size / 2
  check('icon pixels: the middle hex is the color asked for, a corner is clear', px[c * 4] === 74 && px[c * 4 + 1] === 222 && px[c * 4 + 2] === 128 && px[c * 4 + 3] === 255 && px[3] === 0)
  const rimPx = ic.paint(size, mask, [255, 255, 255], ic.makeMask(size, 8.35))
  let edge = 0; for (let i = 0; i < size * size; i++) if (mask[i] === 0 && rimPx[i * 4 + 3] > 0) edge++
  check('icon pixels: the rim shows around a white icon', edge > 20, String(edge))
  const png = ic.encodePng(size, px)
  check('icon png: a real PNG', png.slice(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
  const ico = ic.encodeIco([{ size: 16, png }, { size: 256, png }])
  check('icon ico: header, two entries, 256 written as 0, offsets right', ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) === 2 && ico[6 + 16] === 0 && ico[6] === 16 && ico.readUInt32LE(6 + 12) === 38 && ico.readUInt32LE(6 + 16 + 12) === 38 + png.length && ico.length === 38 + 2 * png.length)
  const exe = 'C:\\Users\\X\\AppData\\Local\\Programs\\KoZo\\KoZo.exe'
  check('shortcuts: only ones that open KoZo itself, whatever the case or slashes', sc.isOurs({ target: 'c:/users/x/appdata/local/programs/kozo/kozo.exe' }, exe) && !sc.isOurs({ target: 'C:\\Games\\Other.exe' }, exe) && !sc.isOurs(null, exe))
  check('shortcuts: purple goes back to the exe icon, a color to its own .ico', sc.wantIcon(true, exe, 'x.ico').icon === exe && sc.wantIcon(false, exe, 'C:\\c\\kozo-4ade80.ico').icon === 'C:\\c\\kozo-4ade80.ico' && sc.wantIcon(false, exe, null).icon === exe)
  check('shortcuts: one already right is left alone', sc.hasIcon({ target: exe }, sc.wantIcon(true, exe)) && !sc.hasIcon({ target: exe, icon: exe }, sc.wantIcon(false, exe, 'C:\\c\\a.ico')))
  const dirs = sc.shortcutDirs({ APPDATA: 'C:\\A', PUBLIC: 'C:\\P' }, 'C:\\D')
  check('shortcuts: the desktop, the Start menu and pinned taskbar buttons', dirs.includes('C:\\D') && dirs.some(d => /Start Menu\\Programs$/.test(d)) && dirs.some(d => /User Pinned\\TaskBar$/.test(d)))
}

// Settings search (src/lib/settingsSearch.js): the maker asked for a smart one, and types fast.
async function settingsSearchTests() {
  console.log('\nSettings search')
  const { pathToFileURL } = require('url')
  const ss = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'lib', 'settingsSearch.js')).href)
  const first = (q) => ss.searchSettings(q)[0]?.id
  check('settings search: everyday words find the setting', first('dark mode') === 'theme' && first('afk') === 'idle' && first('wallpaper') === 'background' && first('qr') === 'phone')
  check('settings search: typos still find it', first('contoller') === 'controller' && first('categry') === 'groups' && first('idel') === 'idle')
  check('settings search: filler words are ignored', first('how do I change the theme') === 'theme' && first('where is my backup') === 'auto-backup')
  check('settings search: a typo match never shows beside real ones', !ss.searchSettings('scale').some(r => r.id === 'notifications') && !ss.searchSettings('startup').some(r => r.id === 'game-start'))
  check('settings search: nothing for nonsense or nothing typed', ss.searchSettings('zzzz').length === 0 && ss.searchSettings('  ').length === 0)
  check('settings search: every entry names a real tab', ss.SETTINGS_INDEX.every(e => ss.SETTINGS_TABS[e.tab]) && new Set(ss.SETTINGS_INDEX.map(e => e.id)).size === ss.SETTINGS_INDEX.length)
}

// The sidebar's groups (src/lib/navGroups.js): the maker asked to add more and change them.
async function navGroupTests() {
  const { pathToFileURL } = require('url')
  const g = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'lib', 'navGroups.js')).href)
  const paths = ['/', '/game-list', '/plan', '/finished', '/upcoming', '/like', '/deals', '/activity']
  const nav0 = paths.map(p => ({ path: p, hidden: false, group: g.NAV_GROUPS[p] }))
  const groups0 = g.cleanGroups(undefined)
  const order = (nav) => nav.map(n => `${n.group}:${n.path}`).join(' ')
  check('sidebar groups: none saved gives Play and Discover', groups0.length === 2 && groups0[0].name === 'Play' && groups0[1].id === 'Discover')
  check('sidebar groups: a saved order from before groups keeps each tab in its group',
    order(g.groupNav(nav0.map(n => ({ path: n.path, hidden: false })), groups0)) === order(nav0))
  const bad = g.cleanGroups([{ id: 'Play', name: '  Mine  ' }, { id: 'Play', name: 'Twice' }, { id: '', name: 'No id' }, { id: 'x', name: '   ' }, { id: 'long', name: 'A'.repeat(60) }])
  check('sidebar groups: names trimmed, doubles and blanks dropped, long names cut',
    bad.length === 2 && bad[0].name === 'Mine' && bad[1].name.length === g.GROUP_NAME_MAX, JSON.stringify(bad))
  const { groups: g1, id } = g.addGroup(groups0, '', 'gNew')
  check('sidebar groups: a new group comes last, called New group', id === 'gNew' && g1.length === 3 && g1[2].name === 'New group')
  check('sidebar groups: a second new group gets its own name', g.addGroup(g1, '', 'gNew2').groups[3].name === 'New group 2')
  const n1 = g.moveTabTo(nav0, g1, '/finished', 'gNew', 0)
  check('sidebar groups: a tab dragged into the new group lands there', n1.find(n => n.path === '/finished').group === 'gNew' && n1[n1.length - 1].path === '/finished')
  const n2 = g.moveTabTo(n1, g1, '/deals', 'gNew', 0)
  check('sidebar groups: dropped at the top of a group, it goes first', n2.filter(n => n.group === 'gNew').map(n => n.path).join() === '/deals,/finished')
  const rows = g.sidebarRows(n2, g.renameGroup(g1, 'gNew', 'Money'), paths.map(p => ({ path: p, label: p })))
  check('sidebar groups: the sidebar shows one title per group, renamed', rows.filter(r => r.head != null).map(r => r.head).join() === 'Play,Discover,Money', JSON.stringify(rows.map(r => r.head)))
  check('sidebar groups: an empty name keeps the old one', g.renameGroup(g1, 'gNew', '   ')[2].name === 'New group')
  const hiddenAll = n2.map(n => (n.group === 'gNew' ? { ...n, hidden: true } : n))
  check('sidebar groups: a group with every tab hidden has no title', !g.sidebarRows(hiddenAll, g1, paths.map(p => ({ path: p, label: p }))).some(r => r.head === 'New group'))
  const moved = g.moveGroup(g1, 'gNew', -1)
  check('sidebar groups: a group moves up', moved.map(x => x.id).join() === 'Play,gNew,Discover')
  check('sidebar groups: the sidebar follows the group order', g.groupNav(n2, moved).map(n => n.group).join().startsWith('Play,Play,Play,gNew,gNew,Discover'))
  const rm = g.removeGroup(n2, g1, 'gNew')
  check('sidebar groups: removing a group keeps its tabs, in the group above, after its own',
    rm.groups.length === 2 && rm.nav.length === 8 && rm.nav.filter(n => n.group === 'Discover').map(n => n.path).join() === '/upcoming,/like,/activity,/deals,/finished', order(rm.nav))
  const rmFirst = g.removeGroup(nav0, groups0, 'Play')
  check('sidebar groups: removing the first group sends its tabs to the next', rmFirst.groups.length === 1 && rmFirst.nav.every(n => n.group === 'Discover'))
  check('sidebar groups: the last group cannot be removed', g.removeGroup(rmFirst.nav, rmFirst.groups, 'Discover').groups.length === 1)
  const up = g.moveTab(nav0, groups0, '/upcoming', -1)
  check('sidebar groups: the arrow at a group\'s edge moves a tab into the group above, last', up.find(n => n.path === '/upcoming').group === 'Play' && up.filter(n => n.group === 'Play').pop().path === '/upcoming')
  const down = g.moveTab(nav0, groups0, '/finished', 1)
  check('sidebar groups: and down into the next group, first', down.filter(n => n.group === 'Discover')[0].path === '/finished')
  const inside = g.moveTab(nav0, groups0, '/plan', -1)
  check('sidebar groups: inside a group the arrows swap neighbours', inside.slice(0, 3).map(n => n.path).join() === '/,/plan,/game-list')
  const lost = g.groupNav([{ path: '/deals', group: 'gone' }, { path: '/x', group: 'gone' }], groups0)
  check('sidebar groups: a tab whose group is gone goes home, or to the first group', lost.find(n => n.path === '/deals').group === 'Discover' && lost.find(n => n.path === '/x').group === 'Play')
  let many = groups0
  for (let i = 0; i < 12; i++) many = g.addGroup(many, `G${i}`, `id${i}`).groups
  check('sidebar groups: at most ' + g.MAX_GROUPS, many.length === g.MAX_GROUPS)
}

// KoZo on your phone: its own settings (src/phone/prefs.js).
async function phonePrefsTests() {
  const { pathToFileURL } = require('url')
  const pp = await import(pathToFileURL(path.join(__dirname, '..', 'src', 'phone', 'prefs.js')).href)
  const d = pp.cleanPrefs(null)
  check('phone settings: the defaults follow the PC, with full animations', d.theme === 'pc' && d.accent === 'pc' && d.motion === 'full' && d.autoRefresh && d.start === 'last')
  const junk = pp.cleanPrefs({ theme: 'neon', accent: 'red', motion: 'wild', text: 'huge', start: 'nowhere', autoRefresh: 0 })
  check('phone settings: anything unknown falls back', junk.theme === 'pc' && junk.accent === 'pc' && junk.motion === 'full' && junk.text === 'normal' && junk.start === 'last' && junk.autoRefresh === true)
  check('phone settings: Same as my PC uses the PC\'s theme and color', JSON.stringify(pp.lookFor({ theme: 'nord', accent: '#ff0000' }, d)) === JSON.stringify({ theme: 'nord', accent: '#ff0000', motion: 'full', textScale: 1 }))
  check('phone settings: a PC theme a phone can\'t draw shows as dark', pp.lookFor({ theme: 'tint' }, d).theme === 'midnight' && pp.lookFor({ theme: 'custom' }, d).theme === 'midnight')
  check('phone settings: the PC\'s Match Windows follows the phone', pp.lookFor({ theme: 'system' }, d, true).theme === 'light' && pp.lookFor({ theme: 'system' }, d, false).theme === 'midnight')
  check('phone settings: its own theme and color win over the PC\'s', (() => { const l = pp.lookFor({ theme: 'light', accent: '#ff0000' }, { theme: 'oled', accent: '#4ade80', text: 'large', motion: 'off' }); return l.theme === 'oled' && l.accent === '#4ade80' && l.textScale > 1 && l.motion === 'off' })())
  check('phone settings: no color from the PC yet is KoZo\'s purple', pp.lookFor(null, d).accent === '#a78bfa')
  check('phone settings: it opens where you left off, or on the page you pick', pp.startTab(d, 'deals') === 'deals' && pp.startTab(d, 'bogus') === 'home' && pp.startTab({ start: 'list' }, 'deals') === 'list')
}

// Repack layouts (the maker: Khazan said "No Steam emulator found", and Scan PC added God of War
// Ragnarok as a name-only game the Steam copy then duplicated).
function repackLayoutTests() {
  const sgdb = require('../electron/services/steamGridDb')
  const pc = require('../electron/services/pcScanner')
  const cw = require('../electron/services/crackWatcher')
  const fs = require('fs'), os = require('os')
  check('names: accents and punctuation make no other game', sgdb.nameKey('God of War - Ragnarok') === sgdb.nameKey('God of War Ragnarök') && sgdb.nameKey('Pokémon') === sgdb.nameKey('Pokemon'))
  check('names: other words are still another game', sgdb.nameKey('God of War') !== sgdb.nameKey('God of War Ragnarök'))

  const base = tempDir('kozo-repack-')
  const mk = (rel, text) => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text) }
  try {
    // Khazan's layout: the game file in BBQ\Binaries\Win64, GSE in Unreal's Steamworks folder,
    // its achievement list deleted by the repack's clean-up script.
    const kz = path.join(base, 'Khazan')
    mk('Khazan/BBQ/Binaries/Win64/BBQ-Win64-Shipping.exe', 'x')
    mk('Khazan/Engine/Binaries/ThirdParty/Steamworks/Steamv157/Win64/steam_api64.dll', 'x')
    mk('Khazan/Engine/Binaries/ThirdParty/Steamworks/Steamv157/Win64/steam_settings/steam_appid.txt', '2680010')
    mk('Khazan/Engine/Binaries/ThirdParty/Steamworks/Steamv157/Win64/steam_settings/configs.user.ini', '[user::general]\naccount_name=Player\n')
    const exeDir = path.join(kz, 'BBQ', 'Binaries', 'Win64')
    check('repack: an Unreal game\'s emulator in Engine\\...\\Steamworks is found from the game file\'s folder', cw.detectEmulator(exeDir) === 'Goldberg')
    const gi = cw.inspectGoldberg(exeDir)
    check('repack: and its missing achievement list is noticed there', !!gi && /Steamworks/.test(gi.settingsDir) && gi.hasAchList === false, JSON.stringify(gi))
    check('repack: Scan PC reads its app id there', pc.detectSteamAppId(kz, exeDir) === '2680010')
    // Unity: CODEX / RUNE's steam_emu.ini in <Game>_Data\Plugins\x86_64.
    mk('Unity Game/Game.exe', 'x')
    mk('Unity Game/Game_Data/Plugins/x86_64/steam_emu.ini', '[Settings]\nAppId=1145360\n')
    check('repack: a Unity game\'s steam_emu.ini in Plugins\\x86_64 gives its app id and emulator', pc.detectSteamAppId(path.join(base, 'Unity Game')) === '1145360' && /CODEX|RUNE/.test(cw.detectEmulator(path.join(base, 'Unity Game')) || ''))
    // OnlineFix: the real id, never the fake 480.
    mk('OF/game.exe', 'x'); mk('OF/OnlineFix.ini', '[Main]\nFakeAppId=480\nRealAppId=2322010\n')
    check('repack: OnlineFix.ini gives its RealAppId', pc.detectSteamAppId(path.join(base, 'OF')) === '2322010')
    mk('Spacewar/game.exe', 'x'); mk('Spacewar/steam_appid.txt', '480')
    check('repack: 480 (Valve\'s test app) is never taken for the game', pc.detectSteamAppId(path.join(base, 'Spacewar')) === null)
    mk('Bom/game.exe', 'x'); mk('Bom/steam_appid.txt', '﻿1593500\r\n')
    check('repack: a steam_appid.txt saved with a BOM still reads', pc.detectSteamAppId(path.join(base, 'Bom')) === '1593500')
  } finally {
    try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
  }
}

// Save backups found where the maker's games really save (2026-11-29 check of his backups).
function saveLocationTests() {
  const fs = require('fs'), os = require('os')
  const sd = require('../electron/services/saveDetect')
  const base = tempDir('kozo-saves-')
  const keep = { LOCALAPPDATA: process.env.LOCALAPPDATA, KOZO_STEAM_PATH: process.env.KOZO_STEAM_PATH }
  const mk = (rel, text = 'x') => { const p = path.join(base, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p }
  try {
    // Khazan: an Unreal code name (BBQ) the title never says.
    process.env.LOCALAPPDATA = path.join(base, 'Local')
    mk('Local/BBQ/Saved/SaveGames/SaveGame00_Player.sav')
    mk('Local/BBQ/Saved/Config/WindowsNoEditor/Engine.ini')
    const khazan = { name: 'The First Berserker: Khazan', install_path: path.join(base, 'Games', 'Khazan', 'BBQ', 'Binaries', 'Win64'), exe_name: 'BBQ-Win64-Shipping.exe' }
    check('saves: an Unreal game\'s code name comes from its folder and its file', JSON.stringify(sd.unrealProjectNames(khazan)) === '["BBQ"]')
    const dirs = sd.unrealSaveDirs(khazan)
    check('saves: its save folder under the code name is found', dirs.length === 1 && /BBQ[\\/]Saved[\\/]SaveGames$/.test(dirs[0]), JSON.stringify(dirs))
    check('saves: a game with no code name finds none', sd.unrealSaveDirs({ install_path: path.join(base, 'Games', 'Plain'), exe_name: 'Plain.exe' }).length === 0)
    // Phantom Blade Zero: a save straight in Steam's app folder, no "remote".
    process.env.KOZO_STEAM_PATH = path.join(base, 'Steam')
    mk('Steam/userdata/111/4115450/92264886555')
    mk('Steam/userdata/222/999/remotecache.vdf')
    const cloud = sd.steamCloudDirs({ steam_app_id: 4115450 }).filter(d => d.startsWith(base))
    check('saves: a save straight in Steam\'s app folder counts', cloud.length === 1 && /4115450$/.test(cloud[0]), JSON.stringify(cloud))
    check('saves: Steam\'s own remotecache.vdf alone is not a save', sd.steamCloudDirs({ steam_app_id: 999 }).filter(d => d.startsWith(base)).length === 0)
    // Naruto: KoZo's backup folder must never be a game's save.
    const roots = [path.resolve('C:/Users/X/Documents/Kozo/Kozo Saves/Kozo').toLowerCase()]
    check('saves: a folder inside KoZo\'s backups is never a save', sd.insideBackups('C:/Users/X/Documents/Kozo/Kozo Saves/Kozo/saves/NARUTO', roots) && !sd.insideBackups('C:/Users/X/Documents/NARUTO', roots))
    check('saves: nor a backup folder KoZo used before', sd.insideBackups('C:/Users/X/Documents/Kozo/Kozo Saves/Kozo/saves/NARUTO', []) && sd.insideBackups('E:/KoZo Backup/Saves/Celeste', []) && !sd.insideBackups('C:/Users/X/Documents/Kozo/CRIMSON', []) && !sd.insideBackups('C:/Games/Kozo Savestate', []))
  } finally {
    for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    try { fs.rmSync(base, { recursive: true, force: true }) } catch {}
  }
}

// Games played without being in KoZo (services/unknownGames.js).
function unknownGameTests() {
  console.log('\nGames you forgot to add')
  const u = require('../electron/services/unknownGames')
  const signs = (exePath, o = {}) => u.gameSigns({ exePath, ...o })
  const draws = ['kernel32.dll', 'd3d11.dll', 'dxgi.dll']
  check('signs: a Unity game anywhere', signs('E:\\Stuff\\Nine Sols\\NineSols.exe', { beside: ['UnityPlayer.dll', 'NineSols_Data'] }) === 'unity')
  check('signs: an Unreal game anywhere', signs('E:\\Khazan\\BBQ\\Binaries\\Win64\\BBQ-Win64-Shipping.exe') === 'unreal')
  check('signs: steam_api beside it', signs('F:\\X\\GoWR.exe', { beside: ['steam_api64.dll'] }) === 'steam')
  check('signs: graphics and a controller', signs('F:\\X\\Thing.exe', { dlls: [...draws, 'xinput1_4.dll'] }) === 'parts')
  check('signs: graphics alone is not enough (browsers, chat apps)', signs('C:\\Program Files\\App\\App.exe', { dlls: draws }) === null)
  check('signs: nothing in AppData', signs('C:\\Users\\A\\AppData\\Local\\Discord\\app-1\\Discord.exe', { dlls: [...draws, 'xinput1_4.dll'] }) === null)
  check('signs: in a games folder, one game part is enough', signs('D:\\Games\\Old\\old.exe', { hinted: true, dlls: ['ddraw.dll'] }) === 'folder')
  check('signs: in a games folder, a program with none is not a game', signs('D:\\Games\\Old\\Notes.exe', { hinted: true, dlls: ['kernel32.dll'] }) === null)
  for (const p of ['D:\\Games\\X\\setup.exe', 'D:\\Games\\X\\unins000.exe', 'D:\\Games\\X\\Launcher.exe', 'D:\\Games\\X\\Mods\\Tool.exe',
    'D:\\Games\\X\\PeacockPatcher.exe', 'C:\\Program Files\\Epic Games\\Launcher\\Portal\\Binaries\\Win64\\EpicGamesLauncher.exe',
    'C:\\Program Files\\Epic Games\\UE_5.4\\Engine\\Binaries\\Win64\\UnrealEditor.exe', 'C:\\Program Files\\Electronic Arts\\EA Desktop\\EA Desktop\\EADesktop.exe']) {
    check(`signs: ${p.split('\\').pop()} is not a game`, signs(p, { hinted: true, dlls: [...draws, 'xinput1_4.dll'], beside: ['steam_api64.dll'] }) === null)
  }

  const T = Date.parse('2026-12-10T18:00:00Z'), min = 60000
  const run = (sights, opts = {}) => sights.reduce((plays, x) => u.addSight(plays, { ...opts, ...x }).plays, [])
  let p = run([{ now: T }, { now: T + min }, { now: T + 2 * min }])
  check('plays: one play while it keeps running', p.length === 1 && u.playSec(p[0]) === 120, JSON.stringify(p))
  check('plays: it starts when it was first seen', u.playSec(run([{ now: T + min, since: T }, { now: T + 2 * min }])[0]) === 120)
  p = run([{ now: T }, { now: T + 2 * min }, { now: T + 10 * min }, { now: T + 12 * min }])
  check('plays: over three minutes away is a new play, and the gap never counts', p.length === 2 && u.playSec(p[0]) === 120 && u.playSec(p[1]) === 120, JSON.stringify(p))
  p = run([{ now: T }, ...[1, 2, 3, 4, 5].map(i => ({ now: T + i * min, idleSec: i * 60 })), { now: T + 6 * min, idleSec: 360 }, { now: T + 7 * min, idleSec: 0 }], { idleAfter: 300 })
  check('plays: the whole quiet stretch comes off, once', p[0].idle === 360 && u.playSec(p[0]) === 60, JSON.stringify(p))
  check('plays: with the AFK pause off, nothing comes off', u.playSec(run([{ now: T }, { now: T + 2 * min, idleSec: 9999 }])[0]) === 120)

  const play = (startMin, mins, idle = 0) => ({ s: T + startMin * min, e: T + (startMin + mins) * min, idle })
  const game = (over) => ({ exe_name: 'Khazan.exe', path: 'E:\\Khazan\\Khazan.exe', plays: [play(0, 30), play(100, 0.5), play(200, 50)], ...over })
  const asked = u.toAsk([game()])
  check('card: the time so far, without plays under a minute', asked.length === 1 && asked[0].seconds === 80 * 60 && asked[0].plays === 2, JSON.stringify(asked))
  check('card: nothing for a game opened for a moment', u.toAsk([game({ plays: [play(0, 0.5)] })]).length === 0)
  check('card: Not now waits for the next play', u.toAsk([game({ hiddenAt: T + 300 * min })]).length === 0 && u.toAsk([game({ hiddenAt: T + 150 * min })]).length === 1)
  const tool = { exe_name: 'Extra.exe', path: 'E:\\Khazan\\bin\\Extra.exe', plays: [play(0, 5)] }
  check('card: two programs of one game ask once, the longest played', u.toAsk([tool, game()]).map(g => g.exe_name).join() === 'Khazan.exe')

  check('match: the same folder', u.isSameGame(game(), { exe_name: 'Other.exe', install_path: 'E:\\Khazan' }))
  check('match: the same name in another folder is another game', !u.isSameGame(game(), { exe_name: 'Khazan.exe', install_path: 'D:\\Else' }))
  check('match: a shared name with no folder proves nothing', !u.isSameGame(game({ exe_name: 'game.exe', path: 'E:\\A\\game.exe' }), { exe_name: 'game.exe', install_path: null }))
  check('match: the watched file speaks for the game', u.pickEntry([game(), tool], { exe_name: 'extra.exe' }) === tool && u.pickEntry([tool, game()], { exe_name: 'x.exe' }).exe_name === 'Khazan.exe')
  const rows = u.playsToSessions(game().plays, [])
  check('sessions: plays become sessions with their real times', rows.length === 2 && rows[0].started_at === '2026-12-10T18:00:00.000Z' && rows[0].duration_seconds === 1800, JSON.stringify(rows))
  check('sessions: the same hours never come in twice', u.playsToSessions(game().plays, rows).length === 0)
  check('sessions: away time is left out', u.playsToSessions([play(0, 30, 600)], [])[0].duration_seconds === 1200)
}

// The real lookup of running programs' paths: it failed on every call from 1.16.2 to 1.16.4.
async function processPathTests() {
  if (process.platform !== 'win32') return
  const { execFile } = require('child_process')
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'electron', 'services', 'processWatcher.js'), 'utf8')
  const ps = /const ps = "(try \{ Get-Process -Name [^\n]*)"\r?\n/.exec(src)?.[1]
  const ask = (names) => new Promise(done => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps || 'exit 3'],
    { windowsHide: true, env: { ...process.env, KOZO_NAMES: names } }, (err, out) => done({ code: err ? err.code : 0, out: String(out).trim() })))
  const me = path.basename(process.execPath, '.exe')
  const both = await ask(`${me}|kozo-not-running-xyz`)
  check('running programs: a path is found, also when another name has closed', both.code === 0 && both.out.toLowerCase().includes(path.basename(process.execPath).toLowerCase()), JSON.stringify(both).slice(0, 200))
  const none = await ask('kozo-not-running-xyz')
  check('running programs: nothing running is an answer, not a failure', none.code === 0 && none.out === '', JSON.stringify(none))
}

// Hours Steam counted, and whose they are (steamAccounts.playtimeMinutes, hoursFrom).
function steamHoursTests() {
  console.log('\nHours on Steam')
  const a = require('../electron/services/steamAccounts')
  const vdf = `"UserLocalConfigStore"\n{\n "Software" { "Valve" { "Steam" { "apps" {
    "367520" { "LastPlayed" "1795000000" "Playtime2wks" "12" "Playtime" "2298" "cloud" { "Playtime" "999999" "last_sync_state" "synchronized" } }
    "1030300" { "LastPlayed" "1795000000" "Name" "a \\"quoted\\" { name" "Playtime" "2814" }
    "36752" { "Playtime" "5" }\n "777" { "LastPlayed" "0" } } } } }
    "other" { "367520" { "0" "x" } } }`
  check('hours: the game\'s own number, not a nested one or another list\'s', a.playtimeMinutes(vdf, 367520) === 2298, a.playtimeMinutes(vdf, 367520))
  check('hours: a name with quotes and a brace', a.playtimeMinutes(vdf, 1030300) === 2814)
  check('hours: never played, missing, or a broken file', a.playtimeMinutes(vdf, 777) === null && a.playtimeMinutes(vdf, 1) === null && a.playtimeMinutes('"5" { "Playtime"', 5) === null && a.playtimeMinutes('', 5) === null)
  const own = { steamId: '1', persona: 'Me', minutes: 2298 }, rented = { steamId: '2', persona: 'Rent', minutes: 28068 }
  check('hours: only the account that is yours', a.hoursFrom([own, rented], { connectedId: '1', confirmed: true }).minutes === 2298)
  check('hours: a rented account never counts, even connected', a.hoursFrom([own, rented], { modes: { 2: 'shared' }, connectedId: '2', confirmed: true }) === null)
  check('hours: two accounts marked Mine add up', a.hoursFrom([own, rented], { modes: { 1: 'mine', 2: 'mine' } }).minutes === 2298 + 28068)
  check('hours: the only account, never confirmed, is asked about', a.hoursFrom([rented], { connectedId: '2', confirmed: false }).state === 'ask')
  check('hours: asked once', a.hoursFrom([rented], { modes: { 2: 'shared' }, connectedId: '2' }) === null && a.hoursFrom([rented], { modes: { 2: 'mine' } }).state === 'mine')
  check('hours: several accounts, none confirmed: nothing', a.hoursFrom([own, rented], { connectedId: '1', confirmed: false }) === null)
}

// Settings > About > Report a problem: what leaves says nothing about who sent it.
function reportTests() {
  console.log('\nReport a problem')
  const r = require('../electron/lib/reportText')
  const names = ['Jane Smith', 'JANE-PC', 'ShadowJane', '1839772499', 'Al', 'kozo']
  const hide = (s) => r.redact(s, names)
  const cases = [
    ['C:\\Users\\Jane Smith\\AppData\\x.log', 'Jane'], ['{"p":"C:\\\\Users\\\\Jane Smith\\\\x"}', 'Jane'], ['file:///C:/Users/Jane%20Smith/x', 'Jane'],
    ['mail jane.s+x@mail.example.com now', 'example'], ['id 76561199800038227', '7656'], ['D:\\Steam\\userdata\\1839772499\\config', '18397'],
    ['UserGameStats_915445525_10.bin', '915445525'], ['GET /x?key=ABCDEF1234567890&steamid=7', 'ABCDEF'], ['{"token":"abc-def-123456"}', 'abc-def'],
    ['Authorization: Bearer abc.def.ghi', 'abc.def'], ['from 192.168.1.20:80', '192.168'], ['fe80:0:0:0:1c2b:ff:fe00:1', '1c2b'],
    ['host JANE-PC up', 'JANE'], ['as ShadowJane in', 'Shadow'], ['0123456789abcdef0123456789abcdef', '0123'], ['eyJhbGciOi.eyJzdWIi.c2ln', 'eyJ'],
  ]
  for (const [text, secret] of cases) check(`report: hidden in "${text.slice(0, 34)}"`, !hide(text).includes(secret), hide(text))
  check('report: game names, versions and times stay', hide('[2026-12-13T10:00:00.000Z] [WARN] "Hollow Knight" 1.16.4 froze 420 ms') === '[2026-12-13T10:00:00.000Z] [WARN] "Hollow Knight" 1.16.4 froze 420 ms', hide('[2026-12-13T10:00:00.000Z] [WARN] "Hollow Knight" 1.16.4 froze 420 ms'))
  check('report: a short or common name changes no other word', hide('Also kozo: All') === 'Also kozo: All')
  const log = Array.from({ length: 200 }, (_, i) => `[t] [${i % 2 ? 'WARN' : 'INFO'}] line ${i} ${'é'.repeat(60)}`).join('\n')
  const lines = r.pickLines(log)
  check('report: the newest warnings and errors only', lines.length === 60 && lines.every(l => l.includes('WARN')) && lines[59].includes('line 199'))
  check('report: memory lines go in, other info lines stay out', r.pickLines('[t] [INFO] memory (every 30 min) {"mainMb":60}\n[t] [INFO] Session started {}').length === 1)
  const link = r.issueUrl({ what: 'It broke\nbadly', version: '1.16.5', windows: 'Windows 11', lines })
  const q = new URL(link.url).searchParams
  check('report: the link fits, with the newest lines', link.url.length <= r.MAX_URL && link.lines > 0 && q.get('body').includes('line 199') && !q.get('body').includes('line 81 '), `${link.url.length} ${link.lines}`)
  check('report: the title is the first line', q.get('title') === 'It broke')
  check('report: a very long story still fits', r.issueUrl({ what: '😀'.repeat(3000), lines }).url.length <= r.MAX_URL)
  const idea = new URL(r.ideaUrl({ what: 'Sort by size\nso I can free some space', version: '1.16.5' })).searchParams
  check('idea: the title says it is one, the body holds the words and the version, no label', idea.get('title') === 'Idea: Sort by size' && /free some space/.test(idea.get('body')) && /KoZo 1\.16\.5$/.test(idea.get('body')) && [...idea.keys()].join() === 'title,body', [...idea].join(' | '))
  check('idea: a very long one still fits', r.ideaUrl({ what: '😀'.repeat(3000), version: '1' }).length <= r.MAX_URL && new URL(r.ideaUrl()).searchParams.get('title') === 'Idea: ')
}

// The price history chart (a player's ask): only prices that were really seen, the right country,
// and steps that end where the price changed.
async function priceHistoryTests() {
  const ph = require('../electron/services/priceHistory')
  const DAY0 = 86400000
  const { pathToFileURL } = require('url')
  const lib = (f) => import(pathToFileURL(path.join(__dirname, '..', 'src', 'lib', f)).href)
  // Your year's numbers and its wall of posters.
  // Big Picture's shelf slide: a frame's time can be from just before the slide started, and the
  // first frame then went up to 22 px the wrong way.
  {
    const { smoothScroll } = await lib('smoothScroll.js')
    const had = ['document', 'requestAnimationFrame', 'cancelAnimationFrame'].map(k => [k, globalThis[k]])
    let frame = null
    try {
      globalThis.document = { documentElement: { dataset: { motion: 'soft' } } }
      globalThis.requestAnimationFrame = (fn) => { frame = fn; return 1 }
      globalThis.cancelAnimationFrame = () => {}
      const el = { scrollTop: 1000, scrollLeft: 0, scrollHeight: 6000, clientHeight: 600, scrollWidth: 900, clientWidth: 900 }
      smoothScroll(el, { top: 1600 })
      const start = performance.now()
      frame(start - 16)
      check('Big Picture slide: the first frame never goes the wrong way', el.scrollTop === 1000, el.scrollTop)
      frame(start + 100)
      const mid = el.scrollTop
      frame(start + 1000)
      check('Big Picture slide: it moves in steps and ends on the shelf', mid > 1000 && mid < 1600 && el.scrollTop === 1600, mid + ' ' + el.scrollTop)
      globalThis.document.documentElement.dataset.motion = 'off'
      smoothScroll(el, { top: 400 })
      check('Big Picture slide: with Animations off it jumps', el.scrollTop === 400, el.scrollTop)
    } finally { for (const [k, v] of had) { if (v === undefined) delete globalThis[k]; else globalThis[k] = v } }
  }
  const { statsOf, wallGames, wallPlan } = await lib('yearCard.js')
  const yd = { games: 2, sessions: 1, days: 1, streak: 1, achievements: 0, finished: [{ id: 1 }, { id: null, list_id: 1 }], topGames: [{ id: 1 }, { id: 2 }], monthGames: [[{ id: 2 }, { id: 3 }], []] }
  check('year: numbers worth saying only', statsOf(yd).map(x => `${x.value} ${x.label}`).join(', ') === '2 games, 1 session, 1 day played, 2 games finished', JSON.stringify(statsOf(yd)))
  check('year: each game once on the wall', wallGames(yd).map(g => g.id || `l${g.list_id}`).join() === '1,2,l1,3')
  check('year: the wall has no half rows', [...Array(30).keys()].every(n => { const p = wallPlan(n); return p.count <= n && (p.count < 7 || p.count % p.cols === 0) && p.cols >= p.count / 2 }))
  const pc = await lib('priceChart.js'), { moneyLike } = await lib('money.js')
  const { moneyText } = require('../electron/services/deals')
  const ev = (timestamp, amount, regular, cut, currency = 'USD', id = 61) => ({ timestamp, shop: { id, name: 'x' }, deal: amount == null ? null : { price: { amount, currency }, regular: { amount: regular, currency }, cut } })
  // The order IsThereAnyDeal's own example has: newest first.
  const log = [ev('2026-06-25T17:00:00Z', 4.99, 19.99, 75), ev('2026-03-10T00:00:00Z', 19.99, 19.99, 0), ev('2026-03-01T00:00:00Z', 9.99, 19.99, 50),
    ev('2026-02-01T00:00:00Z', 19.99, 19.99, 0), ev('2025-01-01T00:00:00Z', 1, 1, 0, 'EUR'), ev('2026-04-01T00:00:00Z', 2, 2, 0, 'USD', 35), ev('2026-02-10T00:00:00Z', 19.99, 19.99, 0)]
  const { points, currency } = ph.toPoints(log)
  check('price history: oldest first, Steam only, one currency, no repeats', currency === 'USD' && points.map(p => p.cents).join() === '1999,999,1999,499' && points[3].pct === 75, JSON.stringify(points))
  check('price history: off sale is a gap, junk is nothing', ph.toPoints([ev('2026-01-01', null), ev('2026-01-02', 5, 5, 0), ev('2026-01-03', null), { x: 1 }, null]).points.map(p => p.cents).join() === '500,' && ph.toPoints(null).points.length === 0 && ph.toPoints('x').points.length === 0)
  const live = { final: 1999, original: 1999, pct: 0, finalText: '$19.99' }
  check("price history: another country's prices are never called yours", ph.isYours(points, live) && !ph.isYours(points, { ...live, original: 899 }) && !ph.isYours([], live) && !ph.isYours(points, null))
  // Khazan in Jordan (2026-12-22): IsThereAnyDeal answered with US prices ($59.99, -40% $35.99) while Steam asked $34.99, -40% $20.99.
  {
    const us = [{ at: 1, cents: 5999, regular: 5999, pct: 0 }, { at: 2, cents: 3599, regular: 5999, pct: 40 }, { at: 3, cents: 4199, regular: 5999, pct: 30 }]
    const jo = ph.atLocalPrices(us, { final: 2099, original: 3499, pct: 40 }, 5999)
    check('price history: the US sales at the prices here match what Steam asks', jo.map(x => x.cents).join() === '3499,2099,2449' && jo.every(x => x.regular === 3499), JSON.stringify(jo))
    const mk = ph.atLocalPrices([{ at: 1, cents: 6999, regular: 6999, pct: 0 }, { at: 2, cents: 749, regular: 4999, pct: 85 }], { final: 749, original: 4999, pct: 85 }, 4999)
    check('price history: a full price cut in the US follows here too', mk[0].regular === 6999 && mk[1].cents === 749, JSON.stringify(mk))
    check('price history: nothing to scale by gives nothing', ph.atLocalPrices(us, null, 5999) === null && ph.atLocalPrices(us, { original: 3499 }, 0) === null)
  }
  const now = Date.parse('2026-07-20T12:00:00Z')
  check('price history: the price Steam asks now goes last, only when it changed', ph.withLive(points, live, now).length === 5 && ph.withLive(points, { ...live, final: 499 }, now).length === 4)

  // What is asked for: a pretend IsThereAnyDeal.
  const axios = require('axios'), real = { get: axios.get, post: axios.post }, defaults = require('../electron/defaults'), keyWas = defaults.ITAD_KEY
  const asked = []
  let answer = { JO: [ev('2026-01-01', 8.99, 8.99, 0)], US: log }
  axios.post = async (url, body) => { asked.push(['lookup', url.replace(/^.*\.com/, ''), body.join()]); return { data: { [body[0]]: body[0] === 'app/404' ? null : 'gid-' + body[0] } } }
  axios.get = async (url, o) => { asked.push(['history', o.params.country, o.params.id, o.headers['ITAD-API-Key']]); if (answer === 'down') throw Object.assign(new Error('x'), { response: { status: 500 } }); if (answer === 'refused') throw Object.assign(new Error('x'), { response: { status: 403 } }); return { data: answer[o.params.country] || [] } }
  try {
    defaults.ITAD_KEY = ''
    check('price history: no key asks nothing and says so', (await ph.history(10, { cc: 'US', live })).state === 'nokey' && asked.length === 0)
    defaults.ITAD_KEY = 'k1'
    const us = await ph.history(10, { cc: 'US', live })
    check('price history: asked by Steam id, with the key, Steam prices only', us.state === 'ok' && !us.usPrices && us.sample === '$19.99' && asked[0].join() === 'lookup,/lookup/id/shop/61/v1,app/10' && asked[1].join() === 'history,US,gid-app/10,k1', JSON.stringify(asked))
    const n = asked.length
    await ph.history(10, { cc: 'US', live })
    check('price history: kept, not asked twice', asked.length === n)
    const jo = await ph.history(11, { cc: 'JO', live: { final: 449, original: 899, pct: 50, finalText: '$4.49' } })
    check("price history: your own country's when they have it", jo.state === 'ok' && !jo.usPrices && jo.points.map(p => p.cents).join() === '899,449', JSON.stringify(jo))
    const other = await ph.history(12, { cc: 'JO', live: { final: 500, original: 500, pct: 0, finalText: '$5.00' } })
    check('price history: else the US sales, at the prices here, and it says so', other.fromUs && !other.usPrices && other.points.map(p => p.cents).join() === '500,250,500,125,500', JSON.stringify(other))
    check('price history: a game they do not have', (await ph.history(404, { cc: 'US', live })).state === 'none')
    // Issue #62: the US fallback is brought up to today and says what Steam asks here.
    const usSale = { final: 999, original: 1999, pct: 50, finalText: '$9.99' }
    const jo2 = await ph.history(15, { cc: 'JO', live: { final: 359, original: 599, pct: 40, finalText: '$3.59' }, liveIn: async (c) => c === 'US' ? usSale : null })
    check('price history: the US sales end with the price here today', jo2.fromUs && jo2.points.map(p => p.cents).join() === '599,299,599,149,359' && jo2.sample === '$3.59', JSON.stringify(jo2))
    // A sale Steam shows that the kept answer doesn't have: asked again once that answer is an hour old.
    const before = asked.filter(a => a[0] === 'history').length
    await ph.history(10, { cc: 'US', live: { ...live, final: 999, pct: 50 } })
    check('price history: a fresh answer is not asked again for a new price', asked.filter(a => a[0] === 'history').length === before)
    // KoZo's own record: two weeks of it is the chart where IsThereAnyDeal has nothing.
    const t0 = Date.now() - 20 * DAY0
    ph.record('JO', new Map([[16, { price: { final: 599, original: 599, pct: 0, finalText: '$5.99' } }]]), t0)
    ph.record('JO', new Map([[16, { price: { final: 359, original: 599, pct: 40, finalText: '$3.59' } }]]), Date.now() - DAY0)
    const ownJo = await ph.history(16, { cc: 'JO', live: { final: 359, original: 599, pct: 40, finalText: '$3.59' } })
    check("price history: KoZo's own prices here once they cover two weeks", ownJo.own && !ownJo.usPrices && ownJo.points.map(x => x.cents).join() === '599,359' && ownJo.since === t0 && ownJo.source === null, JSON.stringify(ownJo))
    defaults.ITAD_KEY = ''
    check("price history: and with no key at all", (await ph.history(16, { cc: 'JO', live: null })).own === true && (await ph.history(17, { cc: 'JO', live: null })).state === 'nokey')
    defaults.ITAD_KEY = 'k1'
    answer = 'down'
    check('price history: no answer is a failure, a refused key says so', (await ph.history(13, { cc: 'US', live })).state === 'failed' && (answer = 'refused') && (await ph.history(14, { cc: 'US', live })).badKey === true && (await ph.testKey('bad')).rejected === true && (await ph.testKey('')).valid === true)
  } finally { Object.assign(axios, real); defaults.ITAD_KEY = keyWas }

  const DAY = 86400000
  // KoZo's own record (priceHistory.addSeen / mergeSeen).
  const p1 = { final: 1999, original: 1999, pct: 0, finalText: '$19.99' }, p2 = { final: 799, original: 1999, pct: 60, finalText: '$7.99' }
  let rec = ph.addSeen(null, p1, 1000)
  rec = ph.addSeen(rec, p1, 2000)
  check('own prices: a point only when the price changes, seen moves anyway', rec.points.length === 1 && rec.seen === 2000)
  rec = ph.addSeen(rec, p2, 3000)
  check('own prices: a sale is a new point', rec.points.map(x => x.cents).join() === '1999,799' && rec.points[1].pct === 60 && rec.sample === '$7.99')
  check('own prices: no price (not sold, no answer) changes nothing', ph.addSeen(rec, null, 4000) === rec && ph.addSeen(null, null, 1) === null)
  const merged = ph.mergeSeen([{ at: 10, cents: 1999, regular: 1999 }, { at: 20, cents: 999, regular: 1999 }], [{ at: 15, cents: 5, regular: 5 }, { at: 25, cents: 999, regular: 1999 }, { at: 30, cents: 799, regular: 1999 }])
  check("own prices: only after IsThereAnyDeal's last change, no repeats", merged.map(x => x.cents).join() === '1999,999,799', JSON.stringify(merged))
  check('own prices: two weeks before it is a chart', !ph.ownIsLong([{ at: now - 3 * DAY }], now) && ph.ownIsLong([{ at: now - 15 * DAY }], now) && !ph.ownIsLong([], now))
  const w = pc.windowFor(points, '6m', now)
  const spans = pc.spansIn(points, w.from, w.to)
  check('price chart: the price in force at the left edge, then each change', spans[0].from === points[0].at && spans.map(x => x.cents).join() === '1999,999,1999,499' && spans[3].to === now, JSON.stringify(spans))
  const late = pc.spansIn(points, Date.parse('2026-03-05T00:00:00Z'), now)
  check('price chart: a window that opens inside a sale starts on sale', late[0].cents === 999 && late[0].from === Date.parse('2026-03-05T00:00:00Z') && late[0].since === points[1].at)
  check('price chart: the lowest of the shown time', pc.lowestIn(spans).cents === 499 && pc.lowestIn(pc.spansIn(points, points[0].at, Date.parse('2026-05-01'))).cents === 999 && pc.lowestIn([]) === null)
  check('price chart: each day reads the price of that day', pc.spanAt(spans, Date.parse('2026-03-05')).cents === 999 && pc.spanAt(spans, now).cents === 499)
  const id = (v) => v
  check('price chart: steps, never slopes, with a hole while it was not sold', pc.stepPath([{ from: 0, to: 5, cents: 10 }, { from: 5, to: 8, cents: 4 }, { from: 8, to: 9, cents: null }, { from: 9, to: 12, cents: 6 }], id, id) === 'M0.0 10.0H5.0V4.0H8.0M9.0 6.0H12.0')
  check('price chart: zooms that show nothing new are left out', pc.zoomsFor([{ at: now - 100 * DAY }], now).map(z => z.key).join() === '6m' && pc.zoomsFor([{ at: now - 500 * DAY }], now).map(z => z.key).join() === '6m,1y,2y' && pc.zoomsFor([{ at: now - 3000 * DAY }], now).map(z => z.key).join() === '6m,1y,2y,all', pc.zoomsFor([{ at: now - 500 * DAY }], now).map(z => z.key).join())
  check('price chart: round money steps from zero, over the highest price', pc.moneyTicks(5999).join() === '0,2000,4000,6000' && pc.moneyTicks(1999)[0] === 0 && pc.moneyTicks(1999).at(-1) >= 1999 && pc.moneyTicks(0).join() === '0', pc.moneyTicks(5999).join() + ' ' + pc.moneyTicks(1999).join())
  check('price chart: few enough dates to read', [['6m', 8], ['2y', 5], ['2y', 3]].every(([z, room]) => { const x = pc.windowFor([{ at: 0 }], z, now); const n = pc.dateTicks(x.from, x.to, room).length; return n > 0 && n <= room + 1 }))
  const samples = ['$19.99', '19,99€', '₹ 1,299', 'R$ 59,90', '¥ 1,200', '12 999₸', 'x', null]
  check('price chart: money is written like the rest of KoZo writes it', samples.every(t => [0, 99, 1999, 129900].every(c => moneyLike(c, t) === moneyText(c, t))))
}

// The site's visit counter and the privacy page must say the same thing (site/js/count.js).
// A key written twice in one object makes Google drop the whole block (Search Console:
// "Duplicate unique property", the home page's sameAs on 2026-12-23). JSON.parse keeps the last
// one without a word, so the keys are counted by hand.
function jsonDuplicateKeys(text) {
  const dup = [], stack = []
  let i = 0, expectKey = false
  while (i < text.length) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1, s = ''
      while (j < text.length && text[j] !== '"') { if (text[j] === '\\') j++; s += text[j]; j++ }
      const top = stack[stack.length - 1]
      if (top && top.obj && expectKey) { if (top.keys.has(s)) dup.push(s); top.keys.add(s); expectKey = false }
      i = j + 1; continue
    }
    if (c === '{') { stack.push({ obj: true, keys: new Set() }); expectKey = true }
    else if (c === '[') stack.push({ obj: false })
    else if (c === '}' || c === ']') stack.pop()
    else if (c === ',') expectKey = !!stack[stack.length - 1]?.obj
    i++
  }
  return dup
}
function siteStructuredDataTests() {
  const fs = require('fs')
  const dir = path.join(__dirname, '..', 'site')
  check('site: the duplicate key finder finds one', jsonDuplicateKeys('{"a": 1, "b": {"a": 2}, "a": [3]}').join() === 'a' && !jsonDuplicateKeys('{"a": "x,\\"a\\"", "b": [{"a": 1}, {"a": 2}]}').length)
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.html'))) {
    const blocks = [...fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => m[1])
    const dups = blocks.flatMap(jsonDuplicateKeys)
    check(`site: ${f}'s structured data names each property once`, blocks.every(b => { try { JSON.parse(b); return true } catch { return false } }) && !dups.length, dups.join(', '))
  }
}

function siteCounterTests() {
  const fs = require('fs')
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'site', f), 'utf8')
  const code = /var CODE = '([^']*)'/.exec(read('js/count.js'))?.[1]
  const told = /GoatCounter/.test(read('privacy.html'))
  check('site: the privacy page says it when visits are counted, and only then', code !== undefined && !!code === told, JSON.stringify({ code, told }))
}

;(async () => {
  saveLocationTests()
  await manifestReaderTests()
  unknownGameTests()
  await processPathTests()
  steamHoursTests()
  reportTests()
  siteCounterTests()
  siteStructuredDataTests()
  await priceHistoryTests()
  repackLayoutTests()
  await phonePrefsTests()
  await navGroupTests()
  await settingsSearchTests()
  await moveTogetherTests()
  await listRoundTests()
  accentIconTests()
  launchSafetyTests()
  siteFileTests()
  phoneTests()
  await phonePendingTests()
  roundFourTests()
  roundFiveTests()
  xpRuleTests()
  settingsPathTests()
  gpuTrimTests()
  gameMoveTests()
  memoryLogTests()
  gpuGuardTests()
  stallCatcherTests()
  storageTests()
  crackSaveTests()
  steamCopyTests()
  await packTest
  tidyTests()
  await installCheckTests()
  await exeReadTests()
  try { await updaterTests() } catch (e) { check('updater tests ran', false, e.message) }
  try { await discordTests() } catch (e) { check('discord tests ran', false, e.message) }
  console.log(`\n${pass} passed, ${fail} failed`)
  if (fail > 0) process.exitCode = 1
})()
