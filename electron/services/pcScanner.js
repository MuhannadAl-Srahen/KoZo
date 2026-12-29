'use strict'

const fs   = require('fs')
const path = require('path')
const { looksLikeGame } = require('./exeCheck')

// Executables that are never game launchers
const NOT_GAME_EXES = new Set([
  'unins000.exe','uninst.exe','uninstall.exe','setup.exe','install.exe',
  'crashpad_handler.exe','dxwebsetup.exe','directx.exe','dxsetup.exe',
  'vcredist_x64.exe','vcredist_x86.exe','vc_redist.x64.exe','vc_redist.x86.exe',
  'dotnetfx.exe','dotnet.exe','windowsdesktop-runtime.exe',
  'battleye_installer.exe','easyanticheat_setup.exe','easyanticheat_x64.exe',
  'redist.exe','prerequisites.exe','physxinstaller.exe','oalinst.exe',
  'unarc.exe','arc.exe','7z.exe','winrar.exe','7zfm.exe',
  'cheatengine-x86_64.exe','cheatengine.exe',
  // Android emulators. These live in Program Files, ship a big exe, and look
  // game-shaped to a folder scan — one of them got picked up as a real game and
  // stored as that game's executable, so every launch of the emulator would
  // have been tracked as playing it.
  'hd-player.exe','hd-multiinstancemanager.exe','hd-adbserver.exe',
  'bluestacks.exe','bstkservice.exe','ldplayer.exe','dnplayer.exe',
  'nox.exe','noxvmhandle.exe','memu.exe','memuheadless.exe',
  'git.exe','git-cmd.exe','gitbash.exe',
  'node.exe','npm.cmd','npx.cmd','pnpm.exe','yarn.exe',
  'python.exe','pythonw.exe','pip.exe',
  'code.exe','devenv.exe','studio64.exe',
])

// Folder names that are definitely NOT game folders
const SKIP_FOLDERS = new Set([
  // Windows system
  'windows','program data','programdata','users','appdata','perflogs',
  '$recycle.bin','system volume information','recovery','msocache',
  'winsxs','drivers','inf','assembly','fonts',
  // Dev tools found in Program Files
  'git','nodejs','node.js','npm','python','python3','python39','python310','python311','python312',
  'visual studio code','vscode','code','jetbrains','eclipse','intellij',
  'java','jdk','jre','android studio',
  // System / Microsoft
  'intel','nvidia corporation','amd','microsoft','common files','windows kits',
  '.net framework','internet explorer','windowsapps','microsoft office',
  'microsoft visual studio','msbuild','windows defender',
  // Non-game Steam apps / desktop tools that live in game libraries
  'wallpaper engine','wallpaper_engine','soundpad','vtube studio',
  // Tools
  'cheat engine','cheatengine','autohotkey','7-zip','winrar','notepad++',
  'ruxim','ruxim folderwatcher','trcccap','tcno account switcher',
  'malwarebytes','avast','avira','kaspersky',
  // Android emulators — see NOT_GAME_EXES above
  'bluestacks','bluestacks_nxt','bluestacks x','ldplayer','ldplayer9',
  'nox','noxplayer','memu','microvirt','gameloop','tencent',
  // Steam/launchers themselves (not games)
  'steam','steam controller configs',
  'epic games launcher','epic games','gog galaxy','ubisoft connect',
  'ea app','origin','battle.net','blizzard entertainment','riot games',
])

// Files that indicate a folder is a developer tool / non-game app
const NON_GAME_INDICATORS = new Set([
  'package.json', '.git', 'node_modules', 'requirements.txt',
  'CMakeLists.txt', 'makefile', 'build.gradle', 'pom.xml',
])

// Files that strongly indicate a folder IS a game
const GAME_INDICATORS = new Set([
  'steam_api.dll', 'steam_api64.dll',      // Steam (official or Goldberg crack)
  'steamworks_fix.dll', 'steam_emu.ini',   // Crack emulators
  'ue4game.exe', 'ue4game-win64-shipping.exe', // Unreal Engine
  'unity.exe', 'unitycrashhandler64.exe',  // Unity
  'bink2w64.dll', 'miles_win64.dll',       // Common game audio SDKs
  'd3d9.dll', 'd3d11.dll', 'd3d12.dll',    // DirectX (games use this)
  'xinput1_3.dll', 'xinput1_4.dll',        // Controller support (games)
  'physx', 'fmod',
])

const isLauncherExe = (name) => /launcher[-_. 0-9]*\.exe$/i.test(String(name || ''))
function isGameExe(name) {
  return name.toLowerCase().endsWith('.exe') && !NOT_GAME_EXES.has(name.toLowerCase())
}

// Subfolders that never hold the actual game launcher — skipped while
// recursively searching for the exe so we don't pick up redistributables /
// installers. NOTE: must NOT contain bin/win64/etc — real launchers live there.
const NESTED_SKIP = new Set([
  'redist','redistributable','redistributables','_redist','_commonredist',
  'commonredist','directx','dotnet','vcredist','dxsetup','support',
  'dependencies','prerequisites','node_modules','.git','__installer','__overlay',
  'crashreportclient','engine',
])
// "RedistInstallers", "__Prerequisites": folders like these can't all be listed by name.
const INSTALLER_FOLDER_RE = /redist|prereq|installers?$/i

// A game's own internal folders. When scanning a directory for *sibling* games
// we skip these so e.g. "<Game>\Binaries" isn't mistaken for its own game.
// Keep in sync with STRUCTURAL_FOLDERS in src/lib/utils.js, which the Add Game
// modal uses for the same purpose. 'retail' was missing here, so a game laid out
// as "<Game>\Retail\<game>.exe" got imported under the name "Retail".
const STRUCT_FOLDERS = new Set([
  'binaries','bin','win64','win32','x64','x86','data','content','plugins',
  'saved','config','engine','redist','_commonredist','commonredist',
  'soundbanks','movies','locales','resources',
  'retail','game','client','application','app','shipping','build','release',
  'dist','system','win','windows','launcher','program',
])

// Folders that hold *other* games/apps — never a game themselves. We recurse
// into these but never import them. This is what stops "Program Files",
// "Games", "XboxGames" etc. from showing up as bogus games.
const CONTAINER_NAMES = new Set([
  'program files','program files (x86)','programdata','program data',
  'games','mygames','my games','gamelibrary','game library','xboxgames',
  'windowsapps','steamlibrary','steamlibrary2','steam','steamapps','common',
  'epic games','epicgames','gog games','gog galaxy','origin games','ea games',
  'ea','origin','ubisoft','ubisoft game launcher','users','public','documents',
])

function isDriveRoot(p) {
  return /^[a-z]:[\\/]?$/i.test(p)
}

// Pure: the same folder, or one inside the other, so the same game. "C:\\Games" holds other
// games, so being inside it says nothing.
function sameGameFolder(a, b) {
  const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  const x = norm(a), y = norm(b)
  if (!x || !y) return false
  if (x === y) return true
  const [outer, inner] = x.length < y.length ? [x, y] : [y, x]
  if (!inner.startsWith(outer + '\\')) return false
  return !isDriveRoot(outer) && !CONTAINER_NAMES.has(path.win32.basename(outer))
}

const INSIDE_SKIP = new Set(['$recycle.bin', 'system volume information'])

// Collect .exe files inside `gamePath` up to `maxDepth` folders deep. Many
// cracked / unzipped games keep the launcher nested (e.g.
// "<Game>\Binaries\Win64\Game-Shipping.exe"), so a flat scan misses them.
function collectExes(gamePath, maxDepth) {
  const out = []
  function walk(dir, depth) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isFile()) {
        if (isGameExe(e.name)) {
          let size = 0
          try { size = fs.statSync(path.join(dir, e.name)).size } catch {}
          out.push({ name: e.name, size, dir })
        }
      } else if (e.isDirectory() && depth < maxDepth) {
        const lower = e.name.toLowerCase()
        // SKIP_FOLDERS is for finding game folders on a drive ("steam", "java", "microsoft" are
        // not games). Inside a game's own folder those names are just folders: Phantom Blade
        // Zero keeps PBZ.exe under "steam", and with that skipped an archiver was picked.
        if (NESTED_SKIP.has(lower) || INSTALLER_FOLDER_RE.test(lower) || INSIDE_SKIP.has(lower)) continue
        walk(path.join(dir, e.name), depth + 1)
      }
    }
  }
  walk(gamePath, 0)
  return out
}

// The same, reading the disk without making the main process wait, for checks that run by
// themselves (installCheck). While Steam was putting God of War Ragnarok back, the check for
// "installed again" walked its half-written folder this way every 45 s, holding KoZo still for
// 0.3 to 1.4 s each time (the maker's log, 2026-12-04 13:15 to 13:33).
async function collectExesAsync(gamePath, maxDepth) {
  const out = []
  const breathe = require('../lib/yieldEvery').yieldEvery()
  async function walk(dir, depth) {
    let entries
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isFile()) {
        if (isGameExe(e.name)) {
          let size = 0
          try { size = (await fs.promises.stat(path.join(dir, e.name))).size } catch {}
          out.push({ name: e.name, size, dir })
        }
      } else if (e.isDirectory() && depth < maxDepth) {
        const lower = e.name.toLowerCase()
        if (NESTED_SKIP.has(lower) || INSTALLER_FOLDER_RE.test(lower) || INSIDE_SKIP.has(lower)) continue
        await walk(path.join(dir, e.name), depth + 1)
      }
      await breathe()
    }
  }
  await walk(gamePath, 0)
  return out
}

function detectType(folderPath) {
  const l = folderPath.toLowerCase()
  if (l.includes('steamapps\\common\\') || l.includes('steamapps/common/')) return 'Steam'
  if (l.includes('\\epic games\\') || l.includes('/epic games/'))           return 'Epic'
  if (l.includes('\\gog games\\')  || l.includes('/gog games/') ||
      l.includes('\\gog galaxy\\') || l.includes('/gog galaxy/'))           return 'GOG'
  if (l.includes('\\ubisoft game launcher\\') || l.includes('\\ubisoft connect\\')) return 'Ubisoft'
  if (l.includes('\\origin games\\') || l.includes('\\ea games\\'))        return 'EA'
  if (l.includes('\\windowsapps\\') || l.includes('\\xboxgames\\') ||
      l.includes('/xboxgames/'))                                          return 'Xbox'
  return 'Cracked'
}

// The Steam app id a crack left behind, so a game with no launcher is added as the Steam game
// it is (its page, art and achievements) instead of a name-only entry that the Steam copy
// later duplicates (the maker's God of War Ragnarok). Cracks keep it beside the game file, in
// the folder's top, one folder down, in Unreal's Steamworks folder or Unity's Plugins:
// steam_appid.txt, Goldberg's steam_settings, CODEX / RUNE steam_emu.ini, OnlineFix.ini's
// RealAppId, CreamAPI, ALI213 / 3DM SteamConfig.ini, the ColdClient loader. 480 is Valve's test
// app every emulator falls back to, never the game.
const APPID_TXT = ['steam_appid.txt', 'appid.txt', path.join('steam_settings', 'steam_appid.txt')]
const APPID_INI = [
  ['steam_emu.ini', /^\s*AppId\s*=\s*(\d+)/im],
  ['OnlineFix.ini', /^\s*RealAppId\s*=\s*(\d+)/im],
  ['cream_api.ini', /^\s*appid\s*=\s*(\d+)/im],
  ['SteamConfig.ini', /^\s*AppId\s*=\s*(\d+)/im],
  ['ColdClientLoader.ini', /^\s*AppId\s*=\s*(\d+)/im],
  ['CPY.ini', /^\s*AppID\s*=\s*(\d+)/im],
  ['steam_api.ini', /^\s*AppId\s*=\s*(\d+)/im],
]
function appIdDirs(folderPath, exeDir) {
  const dirs = []
  const add = (d) => { if (d && !dirs.some(x => x.toLowerCase() === d.toLowerCase())) dirs.push(d) }
  const kids = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).slice(0, 40) } catch { return [] } }
  add(exeDir); add(folderPath)
  for (const k of kids(folderPath)) if (!/^(_?redist|__installer|directx|vcredist|support|commonredist)$/i.test(k)) add(path.join(folderPath, k))
  const sw = path.join(folderPath, 'Engine', 'Binaries', 'ThirdParty', 'Steamworks')
  for (const v of kids(sw)) for (const plat of ['Win64', 'Win32']) add(path.join(sw, v, plat))
  for (const base of [folderPath, exeDir]) {
    for (const k of kids(base)) if (/_Data$/i.test(k)) for (const sub of ['Plugins', path.join('Plugins', 'x86_64'), path.join('Plugins', 'x86')]) add(path.join(base, k, sub))
  }
  return dirs.filter(Boolean)
}
function detectSteamAppId(folderPath, exeDir = null) {
  const ok = (v) => v && /^\d+$/.test(v) && v !== '480' && v !== '0'
  for (const dir of appIdDirs(folderPath, exeDir)) {
    for (const f of APPID_TXT) {
      try { const t = fs.readFileSync(path.join(dir, f), 'utf8').replace(/^﻿/, '').trim(); if (ok(t)) return t } catch {}
    }
    for (const [f, re] of APPID_INI) {
      try { const m = fs.readFileSync(path.join(dir, f), 'utf8').match(re); if (ok(m?.[1])) return m[1] } catch {}
    }
  }
  return null
}

// Pure: Steam's name for a game when its folder is a codename, else null. EA's folders are
// codenames ("Excalibur" is Need for Speed Unbound); most folders are a form of the name, and Steam's
// can carry an edition or a trademark ("Crimson Desert Enhanced", "Need for Speed™ Heat "), so those
// keep the folder's plain name.
function steamNameFor(folderName, steamName) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[™®©]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
  const f = norm(folderName), n = norm(steamName)
  if (!f || !n || n.includes(f) || f.includes(n) || n.replace(/ /g, '').includes(f.replace(/ /g, ''))) return null
  return String(steamName).trim()
}

// Pure: a no-launcher game's Steam id came from its emulator's settings, and Steam's name for that id
// is another game's. A download can carry one (a small game whose steam_emu.ini held the id of
// a strategy game came in with that game's cover). Only when the game file goes by the folder's name
// and not by Steam's, and the folder isn't a short codename ("P3R", "BBQ"), whose id is right.
function isOtherGamesId(g, steamName) {
  if (!g || !steamName || g.detected_type !== 'Cracked' || !g.steam_app_id) return false
  const { nameWords } = require('./steamGridDb')
  const folder = nameWords(g.name), steam = new Set(nameWords(steamName))
  if (folder.length < 2 || !steam.size || folder.some(w => w.length > 2 && steam.has(w))) return false
  if (alnum(steamName).includes(alnum(g.name)) || alnum(g.name).includes(alnum(steamName))) return false
  return namesTheGame(g.exe_name, g.name) && !namesTheGame(g.exe_name, steamName)
}

// The app id and Steam's own name for a game in a Steam library, from its appmanifest. The folder
// name isn't the game's: EA installs Need for Speed Unbound to "Excalibur", and KoZo called it that.
function lookupAcf(gamePath) {
  // gamePath is "...\steamapps\common\<installdir>" — the appmanifest_*.acf
  // files live in "...\steamapps", i.e. two levels up, not one.
  const steamapps = path.dirname(path.dirname(gamePath))
  const folderName = path.basename(gamePath).toLowerCase()
  try {
    for (const e of fs.readdirSync(steamapps)) {
      if (!e.toLowerCase().endsWith('.acf')) continue
      try {
        const txt = fs.readFileSync(path.join(steamapps, e), 'utf8')
        const dir = (txt.match(/"installdir"\s+"([^"]+)"/i) || [])[1]
        const aid = (txt.match(/"appid"\s+"(\d+)"/i) || [])[1]
        if (dir && aid && dir.toLowerCase() === folderName) return { appid: aid, name: (txt.match(/"name"\s+"([^"]+)"/i) || [])[1] || null }
      } catch {}
    }
  } catch {}
  return null
}

// Folders that are never a game no matter what exes they hold: temp and
// download-cache trees (e.g. C:\Temp\TxGameDownload\Component\UI\<hash>, a
// launcher's downloader UI), hash/GUID-named folders, and installer folders
// named "Setup"/"Installer"/"Redist". These used to be imported as cracked games.
const JUNK_PATH_RE = /[\\/](temp|tmp|\$windows\.~bt|\$windows\.~ws|txgamedownload|downloadcache|download_cache|webcache|squirreltemp)[\\/]/i
const JUNK_NAME_RE = new RegExp([
  '^[0-9a-f]{16,}$',                                              // content hashes
  '^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$', // GUIDs
  '^(setup|install|installer|installers|redist|redistributables|_commonredist|' +
    'update|updates|updater|patch|patcher|temp|tmp|cache|component|components|ui|' +
    'downloads?|crashreport(s|er)?|prerequisites|support|tools?)$',
].join('|'), 'i')

// A store's own app, never a game: Scan PC offered "EA Desktop" (Program Files\Electronic Arts\
// EA Desktop) as one. Only the apps' folders: their game folders (GOG Galaxy\Games, Ubisoft Game
// Launcher\games) stay.
const LAUNCHER_APP_RE = /[\\/](electronic arts[\\/]ea desktop|epic games[\\/]launcher|ubisoft game launcher(?![\\/]games)|battle\.net|riot client|rockstar games[\\/]launcher|gog galaxy(?![\\/]games))[\\/]/i

// Pure: a store's own app (EA Desktop, the Epic launcher...), never a game.
function isLauncherApp(fullPath) { return LAUNCHER_APP_RE.test(String(fullPath || '')) }

function isJunkFolder(fullPath) {
  const name = path.basename(fullPath || '')
  return JUNK_NAME_RE.test(name) || JUNK_PATH_RE.test(String(fullPath || '') + path.sep) || LAUNCHER_APP_RE.test(String(fullPath || '') + path.sep)
}

// Turn a messy repack folder name into a clean game title, e.g.
// "Forza Horizon 5 [FitGirl Repack]" → "Forza Horizon 5",
// "Far.Far.West.v644-RUNE" → "Far Far West".
function cleanGameName(folderName) {
  let n = ' ' + folderName + ' '
  n = n.replace(/[\[(（【].*?[\])）】]/g, ' ')                 // [..] (..) groups
  n = n.replace(/[._]+/g, ' ')                               // dots/underscores → space
  n = n.replace(/[-_\s]+(AnkerGames|Anker|game3rb|FreeGOG(Games)?|OnlineFix|online[-\s]?fix|PCGamesTorrents|SteamRIP|GOG)\b/gi, ' ') // download-site suffixes
  n = n.replace(/\b(FitGirl|DODI|RUNE|CODEX|PLAZA|SKIDROW|EMPRESS|TENOKE|RELOADED|FLT|ElAmigos|GOG|Repack|Edition|Deluxe|Ultimate|MULTi\s*\d*|Build\s*\d+)\b/gi, ' ')
  n = n.replace(/\bv\d+(\.\d+)*[a-z]?\b/gi, ' ')             // v644, v1.2.3
  n = n.replace(/[-–—\s]+$/g, ' ')                           // trailing dashes
  n = n.replace(/\s{2,}/g, ' ').trim()
  n = tidyFolderName(n) || n
  return n || folderName
}

// Pure: a name written with hyphens for spaces ("Red-Alert-2-Yuris-Revenge"), else null.
// One hyphen is a real name ("Half-Life"), and anything with spaces already reads fine.
function tidyFolderName(name) {
  const n = String(name || '').trim()
  if (!n || /\s/.test(n) || (n.match(/[-_]+/g) || []).length < 2) return null
  return n.replace(/[-_]+/g, ' ').trim()
}

// Helper/handler executables that ship beside a game but are not the game.
// NOT_GAME_EXES above is an exact-name list, which only caught the spellings
// someone thought of — "crs-handler.exe" slipped through it and got stored as a
// game's executable, so every unrelated process of that name logged a session.
// Keep in sync with HELPER_EXE_RE in src/lib/utils.js.
const HELPER_EXE_RE = new RegExp([
  'cr[as]?sh(pad)?[-_. ]?(handler|report(er)?|dump(er)?)',
  '^crs[-_. ]',                                  // Crash Reporting Service: crs-handler, crs-uploader
  '[-_. ](handler|uploader|helper)[-_. 0-9]*\\.exe$',   // Options_INI_Helper.exe
  '^(updater|update|patcher|installer|setup|service|helper|daemon|' +
    'watchdog|telemetry|activation|cleanup|touchup|redist\\w*|prereq\\w*)[-_. 0-9]*\\.exe$',
  'anticheat|battleye|vcredist|dxsetup|dotnetfx|overlay[-_. ]?injector',   // EA's __overlay\\overlayinjector.exe
  'helper[-_. 0-9]*\\.exe$|prereq|^unins\\d*\\.exe$|uninstall|error[-_. ]?report',   // EALaunchHelper, UE4PrereqSetup_x64, unins000
  '[-_. ](installer|setup)[-_. 0-9]*\\.exe$',          // CnCNet5_YR_Installer.exe
  '(^|[-_. ])(map|level|world)[-_. ]?(editor|edit|builder)[-_. 0-9]*\\.exe$',   // WorldBuilder.exe
  '(^|[-_. ])editor[-_. 0-9]*\\.exe$|modkit|modtools',
  'patcher[-_. 0-9]*\\.exe$|mod[-_. ]?(manager|organi[sz]er|installer)|quicksfv|^node\\.exe$',   // PeacockPatcher.exe, Mod Manager.exe, a repack's checksum tool
  'resolution[-_. 0-9]*\\.exe$',                       // YuriScreenResolution.exe
  '^(7z|7za|7zr|8za)([-_. ]?v?[0-9.]*)?\\.exe$',      // archivers shipped beside a game: 8za_v2.exe
].join('|'), 'i')

function isHelperExe(name) {
  return HELPER_EXE_RE.test(String(name || '').toLowerCase())
}

const alnum = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')

// "StellarBlade" → "sb", "Lies of P" → "lop". Splits camelCase as well as
// separators, because plenty of installdirs are a single squashed word.
function acronymOf(s) {
  return String(s || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map(w => w[0]).join('').toLowerCase()
}

// Pure: does this exe carry the folder's name or its initials?
function namesTheGame(exeName, folderName) {
  const base = alnum(String(exeName || '').replace(/\.exe$/i, ''))
  const slug = alnum(folderName).slice(0, 8)
  if (slug && base.startsWith(slug)) return true
  const acro = acronymOf(folderName)
  return acro.length >= 2 && base === acro
}

// A trial, demo or benchmark copy beside the game (Need for Speed Unbound ships NeedForSpeedUnbound.exe
// and NeedForSpeedUnboundTrial.exe): only when nothing else carries the name.
const COPY_EXE_RE = /(trial|demo|benchmark|playtest)\.exe$/i

// steamName: Steam's own name for the game, from its manifest, when the folder is a codename
// ("Excalibur" holds NeedForSpeedUnbound.exe; the folder rule found nothing, and EA's overlay
// injector, which loads graphics parts, won).
function pickBestExe(exes, folderName, steamName = null) {
  if (!exes.length) return null
  if (exes.length === 1) return exes[0].name
  // Helpers are only ever a last resort. Without this the size fallback below
  // could hand back a crash handler as the game's launcher — which is exactly
  // how StellarBlade ended up tracking "crs-handler.exe".
  const real = exes.filter(e => !isHelperExe(e.name))
  const pool = real.length ? real : exes
  if (pool.length === 1) return pool[0].name
  const base = (e) => alnum(e.name.replace(/\.exe$/i, ''))

  // The game's whole name, exactly: Steam's, then the folder's.
  for (const n of [steamName, folderName]) {
    const full = alnum(n)
    const exact = full && pool.find(e => base(e) === full)
    if (exact) return exact.name
  }
  for (const n of [folderName, steamName]) {
    const slug = alnum(n).slice(0, 8)
    const matches = slug ? pool.filter(e => base(e).startsWith(slug)) : []
    const match = matches.find(e => !COPY_EXE_RE.test(e.name)) || matches[0]
    if (match) return match.name
  }

  // Studios routinely abbreviate: StellarBlade ships SB.exe, Lies of P ships
  // LOP.exe. Checked before size, since these launchers are usually tiny.
  const acro = acronymOf(folderName)
  if (acro.length >= 2) {
    const byAcro = pool.find(e => alnum(e.name.replace(/\.exe$/i, '')) === acro)
    if (byAcro) return byAcro.name
  }

  // Unreal ships the real entry point as "<Project>-Win64-Shipping.exe".
  const shipping = pool.find(e => /-shipping\.exe$/i.test(e.name))
  if (shipping) return shipping.name

  // What loads a game's parts beats what is merely big: gamemd-spawn.exe is 5 MB, and the
  // installer beside it 104 MB.
  const games = pool.filter(e => e.looksGame)
  const ranked = (games.length ? games : pool).slice().sort((a, b) => b.size - a.size)
  return (ranked.find(e => !COPY_EXE_RE.test(e.name)) || ranked[0]).name
}

// Does the folder (within 2 levels) carry a file that proves it's a game?
function hasGameIndicator(gamePath) {
  const stack = [[gamePath, 0]]
  while (stack.length) {
    const [dir, d] = stack.pop()
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const lower = e.name.toLowerCase()
      if (e.isFile() && GAME_INDICATORS.has(lower)) return true
      if (e.isDirectory() && d < 2 && !SKIP_FOLDERS.has(lower)) stack.push([path.join(dir, e.name), d + 1])
    }
  }
  return false
}

// Early-exit check: is there any game .exe within `maxDepth` levels of `dir`? Names in
// `ignore` (lowercase) don't count.
function hasExeWithin(dir, maxDepth, ignore = null) {
  const stack = [[dir, 0]]
  while (stack.length) {
    const [d, dep] = stack.pop()
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (e.isFile()) { if (isGameExe(e.name) && !ignore?.has(e.name.toLowerCase())) return true; continue }
      if (dep < maxDepth) {
        const lower = e.name.toLowerCase()
        if (NESTED_SKIP.has(lower) || SKIP_FOLDERS.has(lower)) continue
        stack.push([path.join(d, e.name), dep + 1])
      }
    }
  }
  return false
}

// How many of `dir`'s immediate (non-structural) child subtrees contain a
// launcher. ≥2 means `dir` is a library of separate games, not one game.
// Two kinds of subfolder are part of the game in `dir`, never games of their own: installer
// folders ("_Redist" holds a checksum tool), and folders whose programs are only copies of a
// game file sitting in `dir` itself (a repack's "NoDVD\0xZeOn\Dead Space.exe" and
// "NoDVD\voices38\Dead Space.exe" beside "Dead Space.exe"). Counting them made Dead Space a
// library of games, and its crack copies new games named "0xZeOn" and "voices38".
function gameBearingChildCount(dir, cap = 2) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return 0 }
  const own = new Set(entries.filter(e => e.isFile() && isGameExe(e.name)).map(e => e.name.toLowerCase()))
  let n = 0
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const lower = e.name.toLowerCase()
    if (SKIP_FOLDERS.has(lower) || STRUCT_FOLDERS.has(lower)) continue
    if (NESTED_SKIP.has(lower) || INSTALLER_FOLDER_RE.test(lower)) continue
    if (hasExeWithin(path.join(dir, e.name), 4, own)) { n++; if (n >= cap) return n }
  }
  return n
}

// Is `dir` itself one game, whatever else sits in it? Its own game file is right there, or in one of a
// game's own folders (Retail, Bin\x64). A game with mod tools in it has several folders with programs:
// the maker's HITMAN (Retail\HITMAN3.exe beside Peacock and Simple Mod Framework) was taken for a
// library of games, so every tool came out as a game and the game itself was never seen.
const GAME_FILE_FOLDERS = new Set(['binaries', 'bin', 'win64', 'win32', 'x64', 'x86', 'retail', 'shipping'])
function holdsItsOwnGame(dir) {
  const search = (d, depth) => {
    let entries
    try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return false }
    for (const e of entries) {
      if (e.isFile() && isGameExe(e.name) && !isHelperExe(e.name) && looksLikeGame(path.join(d, e.name))) return true
    }
    return depth < 2 && entries.some(e => e.isDirectory() && GAME_FILE_FOLDERS.has(e.name.toLowerCase()) && search(path.join(d, e.name), depth + 1))
  }
  return search(dir, 0)
}

// A game folder sitting directly inside a store's game root
// (…\steamapps\common\<game>, …\Epic Games\<game>, …\XboxGames\<game>). Such a
// folder IS the game — we must never split its internal subfolders (Binaries,
// thirdparty, distribution, …) into separate "games".
function isStoreGameDir(dir) {
  const parent = path.basename(path.dirname(dir)).toLowerCase()
  const grand  = path.basename(path.dirname(path.dirname(dir))).toLowerCase()
  if (parent === 'common' && grand === 'steamapps') return true
  if (parent === 'epic games' || parent === 'epicgames') return true
  if (parent === 'gog games' || parent === 'gog galaxy') return true
  if (parent === 'xboxgames') return true
  return false
}

// Does the folder look like a dev project / non-game app?
function hasNonGameIndicator(gamePath) {
  let entries
  try { entries = fs.readdirSync(gamePath, { withFileTypes: true }) } catch { return false }
  const lower = new Set(entries.filter(e => !e.isDirectory()).map(e => e.name.toLowerCase()))
  // RPG Maker MV and MZ games ship with NW.js, whose package.json sits beside the game file.
  if (lower.has('nw.dll')) lower.delete('package.json')
  for (const ni of NON_GAME_INDICATORS) if (lower.has(ni.toLowerCase())) return true
  return false
}

/**
 * Decide whether a folder containing an exe is actually a game.
 *  - Known store paths (Steam/Epic/GOG/Xbox…) → trusted.
 *  - `lenient` (user pointed directly at this folder) → trust unless it's a
 *    dev project.
 *  - Discovered by a deep scan → require real evidence: a games/XboxGames path
 *    or a game-indicator file. This is what keeps random apps in Program Files
 *    out of the results.
 */
function isLikelyGame(gamePath, lenient) {
  const type = detectType(gamePath)
  if (type !== 'Cracked') return true
  if (hasNonGameIndicator(gamePath)) return false
  if (lenient) return true
  const l = gamePath.toLowerCase()
  if (/[\\/](games|mygames|my games|gamelibrary|xboxgames)[\\/]/.test(l)) return true
  return hasGameIndicator(gamePath)
}

// Build a game entry from a single folder that contains exes. `lenient` is true
// only when the user pointed KoZo directly at this folder.
function buildEntry(gamePath, lenient) {
  const folderLower = path.basename(gamePath).toLowerCase()
  if (isDriveRoot(gamePath) || CONTAINER_NAMES.has(folderLower)) return null
  if (isJunkFolder(gamePath)) return null

  // Search deep so nested launchers (Project\Binaries\Win64\…) are found.
  const exes = collectExes(gamePath, 4)
  if (exes.length === 0) return null
  if (!isLikelyGame(gamePath, lenient)) return null

  const folderName = path.basename(gamePath)
  const type = detectType(gamePath)
  let appid = null
  const acf = type === 'Steam' ? lookupAcf(gamePath) : null
  if (type === 'Steam') appid = acf?.appid || detectSteamAppId(gamePath)
  else appid = detectSteamAppId(gamePath)   // looked for again beside the game file, below

  // Steam names its own games (the folder can be a codename); other stores' folders are already
  // clean; only de-cruft cracked repacks.
  const name = steamNameFor(folderName, acf?.name) || (type === 'Cracked' ? cleanGameName(folderName) : folderName)

  // A store starts its own games. In a folder of files, a tool is never taken for want of
  // anything better: Play would open it and playtime would count it. With no game file the
  // scan says so, and the folder can't be added.
  const fromFiles = type === 'Cracked'
  const real = exes.filter(e => !isHelperExe(e.name))
  if (fromFiles && !real.length) {
    return { name, exe_name: null, install_path: gamePath, detected_type: type, steam_app_id: appid, is_cracked: 1, no_game_file: true,
      game_root: gamePath, exe_choices: exeChoices(exes, null, gamePath) }
  }
  const outsideMods = real.filter(e => !inModFolder(e, gamePath))
  const usable = outsideMods.length ? outsideMods : real.length ? real : exes
  for (const e of usable) e.looksGame = looksLikeGame(path.join(e.dir, e.name))
  const isSure = (e) => e.looksGame || namesTheGame(e.name, folderName) || (acf?.name && namesTheGame(e.name, acf.name)) || /-shipping\.exe$/i.test(e.name)

  // KoZo counts time by this file's name, and a launcher closes once the game is up: HITMAN's
  // Launcher.exe sits in its folder and the game is Retail\HITMAN3.exe. Only without another file
  // that is surely the game does a launcher count.
  const noLauncher = usable.filter(e => !isLauncherExe(e.name))
  const starts = noLauncher.some(isSure) ? noLauncher : usable
  // A file directly in the game folder is the real start, unless only a file further in
  // shows any sign of being the game.
  const directExes = starts.filter(e => e.dir === gamePath)
  const pool = directExes.some(isSure) ? directExes
    : starts.some(isSure) ? starts.filter(isSure)
    : directExes.length ? directExes : starts
  const bestName = pickBestExe(pool, folderName, acf?.name)
  const bestExe  = pool.find(e => e.name === bestName) || pool[0]
  if (!appid && bestExe?.dir) appid = detectSteamAppId(gamePath, bestExe.dir)

  // Store games keep the game-root install path (they launch via the client and
  // crack scanning expects the root). Cracked games point at the exe's actual
  // folder so a nested launcher (Project\Binaries\Win64\…) still runs.
  const install_path = type === 'Cracked' ? (bestExe.dir || gamePath) : gamePath

  return {
    name,
    exe_name: bestName,
    install_path,
    detected_type: type,
    steam_app_id: appid,
    is_cracked: (type !== 'Steam' && type !== 'Epic' && type !== 'GOG' &&
                 type !== 'Ubisoft' && type !== 'EA' && type !== 'Xbox') ? 1 : 0,
    // Nothing says it's the game, so it isn't ticked with the others.
    ...(fromFiles && !isSure(bestExe) ? { exe_unsure: true } : {}),
    // Every file that could be the game, for "Change game file" in the results window.
    game_root: gamePath,
    exe_choices: exeChoices(exes.map(e => ({ ...e, sure: !isHelperExe(e.name) && isSure(e) })), bestExe, gamePath),
  }
}

// Folders of mod and helper tools inside a game: HITMAN's "Simple Mod Framework\Third-Party" holds ten.
const MOD_FOLDER_RE = /(^|[\\/])(third[-_ ]?party|mods?|mod[-_ ]?tools?|[^\\/]*\bmod[-_ ]?(framework|manager|loader|organi[sz]er)[^\\/]*)([\\/]|$)/i
const inModFolder = (e, gamePath) => MOD_FOLDER_RE.test(path.relative(gamePath, e.dir))

// The files a user may choose from: the scan's pick first, then files that look like the
// game, then those in the game's own folder, then the rest by size, tools last (marked). At most 12.
// When the pick is surely the game, mod folders are left out: the menu for HITMAN was ten mod
// tools. Browse still reaches every file.
function exeChoices(exes, best, gamePath) {
  const seen = new Set()
  const list = []
  for (const e of exes || []) {
    const key = (e.dir + '\\' + e.name).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const tool = isHelperExe(e.name)
    list.push({
      exe_name: e.name, dir: e.dir, rel: path.relative(gamePath, e.dir), size: e.size || 0,
      tool, sure: !tool && !!e.sure,
      pick: !!best && e.name === best.name && e.dir === best.dir,
    })
  }
  const sure = list.some(c => c.pick && c.sure)
  if (sure) list.splice(0, list.length, ...list.filter(c => c.pick || !inModFolder(c, gamePath)))
  list.sort((a, b) => (b.pick - a.pick) || (a.tool - b.tool) || (b.sure - a.sure) || (!a.rel === !b.rel ? 0 : a.rel ? 1 : -1) || (b.size - a.size))
  return list.slice(0, 12).map(({ pick, ...c }) => c)
}

const MAX_SCAN_DEPTH = 5

function scanFolder(folderPath) {
  const results = []
  const seen = new Set()
  const push = (e) => {
    if (!e) return
    const k = e.install_path.toLowerCase()
    if (seen.has(k)) return
    seen.add(k)
    results.push(e)
  }

  const descend = (dir, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue
      const lower = ent.name.toLowerCase()
      // CONTAINER_NAMES wins over SKIP_FOLDERS. Launcher names appear in BOTH
      // ("steam", "epic games", "gog galaxy", "ubisoft connect", "origin"), and
      // skipping first meant a scan of a drive root or Program Files never
      // descended into any launcher — so it found none of their games. `walk`
      // still refuses to import a container folder itself, which is the part
      // SKIP_FOLDERS was protecting.
      if (!CONTAINER_NAMES.has(lower) && (SKIP_FOLDERS.has(lower) || STRUCT_FOLDERS.has(lower) || INSTALLER_FOLDER_RE.test(lower))) continue
      walk(path.join(dir, ent.name), depth + 1)
    }
  }

  const walk = (dir, depth) => {
    if (depth > MAX_SCAN_DEPTH) return
    const base = path.basename(dir).toLowerCase()
    // Temp/download-cache trees hold no games — don't even descend (unless the
    // user pointed the scan straight at this folder).
    if (depth > 0 && (JUNK_PATH_RE.test(dir + path.sep) || LAUNCHER_APP_RE.test(dir + path.sep))) return

    // 1) Pure library / drive folder → recurse, never import it.
    if (isDriveRoot(dir) || CONTAINER_NAMES.has(base)) { descend(dir, depth); return }

    // 2) A game directly under a store root → claim the whole folder as ONE
    //    game; never split its internal subfolders (fixes wallpaper_engine →
    //    "thirdparty"/"distribution").
    if (isStoreGameDir(dir)) { push(buildEntry(dir, true)); return }

    // 3) Structurally a library of ≥2 separate games → recurse.
    if (gameBearingChildCount(dir, 2) >= 2 && !holdsItsOwnGame(dir)) { descend(dir, depth); return }

    // 4) Single-game candidate.
    const entry = buildEntry(dir, depth === 0)
    if (entry) { push(entry); return }            // claimed → don't go deeper

    // 5) Not a game: recurse only if exe-less (publisher/wrapper). A folder with
    //    its own exe that failed the game test is a leaf app → skip.
    if (!hasExeWithin(dir, 1)) descend(dir, depth)
  }

  walk(folderPath, 0)
  return results
}

function getDefaultScanPaths() {
  const found = []
  const drives = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').filter(d => {
    try { return fs.existsSync(d + ':\\') } catch { return false }
  }).map(d => d + ':')

  for (const drive of drives) {
    for (const parts of [
      // Steam library paths — only common/ subfolders, never raw Program Files
      [drive, 'Program Files (x86)', 'Steam', 'steamapps', 'common'],
      [drive, 'Program Files', 'Steam', 'steamapps', 'common'],
      [drive, 'SteamLibrary', 'steamapps', 'common'],
      [drive, 'Steam', 'steamapps', 'common'],
      [drive, 'SteamLibrary2', 'steamapps', 'common'],
      // Common game install folders (explicit, not the entire Program Files tree)
      [drive, 'Games'],
      [drive, 'MyGames'],
      [drive, 'GameLibrary'],
    ]) {
      const p = path.join(...parts)
      try { if (fs.existsSync(p)) found.push(p) } catch {}
    }
  }
  return [...new Set(found)]
}

module.exports = { isLauncherExe, isOtherGamesId, collectExesAsync, detectSteamAppId, steamNameFor, scanFolder, getDefaultScanPaths, pickBestExe, isGameExe, isHelperExe, isLauncherApp, isJunkFolder, cleanGameName, tidyFolderName, collectExes, sameGameFolder, namesTheGame, exeChoices }
