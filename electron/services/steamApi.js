const path = require('path')
const fs = require('fs')
const { app } = require('electron')
const logger = require('../logger')

let _axios = null
function getAxios() {
  if (!_axios) _axios = require('../lib/axios')
  return _axios
}

function getBannersDir() {
  const dir = path.join(app.getPath('userData'), 'banners')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────
// Uses axios for automatic gzip decompression and redirect following

async function getJSON(url, params = {}, extraHeaders = {}) {
  const axios = getAxios()
  const res = await axios.get(url, {
    params,
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      'Accept-Encoding': 'gzip, deflate, br',
      ...extraHeaders,
    },
  })
  return res.data
}

async function downloadFile(url, destPath) {
  const axios = getAxios()
  const res = await axios.get(url, {
    responseType: 'stream',
    timeout: 30000,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
  })
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`)

  // Stream into a temp file and swap it in only when complete, so a stalled or
  // failed refresh never deletes the banner the DB still points at.
  const tmpPath = destPath + '.part'
  const file = fs.createWriteStream(tmpPath)
  return new Promise((resolve, reject) => {
    // axios's timeout disarms once headers arrive — an alive-but-stalled body
    // stream would otherwise pend forever and wedge the sequential fallback
    // chain (and steam:refreshAllBanners' running guard). Inactivity watchdog:
    // destroy the stream if no data for 30s so the 'error' handler rejects.
    let t = null
    const arm = () => { clearTimeout(t); t = setTimeout(() => res.data.destroy(new Error('download stalled')), 30000) }
    arm()
    res.data.on('data', arm)
    res.data.pipe(file)
    file.on('finish', () => {
      clearTimeout(t)
      file.close((err) => {
        if (err) return fail(err)
        try { fs.renameSync(tmpPath, destPath); resolve() } catch (e) { fail(e) }
      })
    })
    const fail = (e) => { clearTimeout(t); file.destroy(); try { fs.unlinkSync(tmpPath) } catch {} ; reject(e) }
    file.on('error', fail)
    res.data.on('error', fail)
  })
}

// Steam refused the key itself: 401, or a 403 whose page is about the key= parameter. Any other
// 403 is a private profile. Pure.
function keyRefused(status, body) {
  return status === 401 || (status === 403 && typeof body === 'string' && /key/i.test(body))
}
// Steam took or refused the SAVED key (one only being tested doesn't count). A refused key stopped
// the owned games and the Web API's unlocks for days with nothing but lines in the log: Settings >
// Connections says it now (steam_key_refused), and one message does, once per key.
function noteKey(key, refused) {
  try {
    const q = require('../db/queries/settings')
    if (!key || String(key).trim() !== String(q.getSetting('steam_api_key') || '').trim()) return
    const was = q.getSetting('steam_key_refused') === '1'
    if (was === refused) return
    q.setSetting('steam_key_refused', refused ? '1' : '')
    if (!refused) return
    logger.warn('steam: the saved Web API key was refused')
    const n = require('./notifications'), title = 'Steam refused your API key', body = 'Paste a new one in Settings, or empty the box: KoZo works without a key.'
    n.notify({ kind: 'steam_key', title, open: '/settings?tab=accounts',
      overlay: n.overlayNotice({ kind: 'date', header: 'Steam', title, body }) }).catch(() => {})
  } catch {}
}

// Extract Steam App ID from a Steam CDN logo URL
function extractAppId(logoUrl) {
  const m = logoUrl?.match(/steam\/apps\/(\d+)\//)
  return m ? parseInt(m[1]) : null
}

// ── Public API ────────────────────────────────────────────────────────────────

async function testApiKey(key) {
  if (!key || typeof key !== 'string' || key.trim().length === 0) {
    return { valid: false, message: 'No key provided' }
  }
  try {
    const data = await getJSON(
      'https://api.steampowered.com/ISteamWebAPIUtil/GetSupportedAPIList/v0001/',
      { key: key.trim() }
    )
    if (data?.apilist?.interfaces?.length > 0) {
      return { valid: true, message: 'API key is valid' }
    }
    return { valid: false, message: 'Key rejected by Steam' }
  } catch (e) {
    logger.warn('testApiKey failed', { message: e.message })
    return { valid: false, message: e.message }
  }
}

// Search uses Steam Store search API — works without any API key. { strict: true } throws when
// Steam doesn't answer, so a caller can tell "Steam has nothing" from "Steam didn't answer"
// (Upcoming's search says the first only when it's true).
async function searchGames(query, { strict = false } = {}) {
  if (!query || query.trim().length < 2) return []
  try {
    const ask = () => getJSON('https://store.steampowered.com/search/results/', {
      term: query.trim(),
      json: 1,
      count: 20,
      // category1=998 restricts results to "Games" only — Steam otherwise returns
      // DLC, soundtracks, armor packs, demos, tools, etc. (e.g. searching "witcher"
      // would list "Blood and Wine", "...Soundtrack", "Temerian Armor Set"). The
      // user adds playable games, not their add-ons, so filter those out at source.
      category1: 998,
    })
    // Steam sometimes answers 200 with no items for a search that has 25 a moment
    // later (seen several times in a row), so an empty answer gets more tries.
    let items = (await ask())?.items ?? []
    for (let i = 0; !items.length && i < 2; i++) {
      await new Promise(r => setTimeout(r, 350))
      items = (await ask())?.items ?? []
    }
    return items
      .map(item => {
        const steam_app_id = extractAppId(item.logo)
        // Primary = the classic appid header.jpg (sharp, exists for virtually
        // all released games — the look from the old Add Game search).
        // Fallback = the search `logo` (a hashed capsule) which is the only art
        // newer/unreleased titles have. The renderer walks header → capsule.
        return {
          steam_app_id,
          name: item.name,
          header_image: steam_app_id
            ? `https://cdn.akamai.steamstatic.com/steam/apps/${steam_app_id}/header.jpg`
            : null,
          // Upgrade the tiny 120px search logo to the 231px capsule (same hash)
          // so the fallback for new titles isn't pixelated.
          capsule: item.logo ? item.logo.replace(/capsule_sm_120\.jpg/i, 'capsule_231x87.jpg') : null,
        }
      })
      .filter(g => g.steam_app_id != null)
      .slice(0, 20)
  } catch (e) {
    logger.warn('searchGames failed', { message: e.message })
    if (strict) throw e
    return []
  }
}

// Best-effort match of a (cleaned) folder name to a real Steam title, so
// cracked games found on disk can borrow Steam's name + cover art. Returns
// null unless there's a confident match (avoids attaching the wrong game).
async function findAppByName(name) {
  const results = await searchGames(name)
  if (!results.length) return null
  const norm = s => (s || '').replace(/[™®©]/g, '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g, '')   // Ragnarök = Ragnarok
  const q = norm(name)
  if (q.length < 2) return null
  let best = null, bestScore = 0
  for (const r of results.slice(0, 10)) {
    const rn = norm(r.name)
    if (!rn) continue
    let score = 0
    if (rn === q) score = 1
    else if (rn.startsWith(q) || q.startsWith(rn)) score = Math.min(rn.length, q.length) / Math.max(rn.length, q.length)
    else if (rn.includes(q) || q.includes(rn)) score = 0.6 * (Math.min(rn.length, q.length) / Math.max(rn.length, q.length))
    if (score > bestScore) { bestScore = score; best = r }
  }
  return (best && bestScore >= 0.72) ? best : null
}

async function getSchemaForGame(appId, apiKey) {
  // Many games simply have no achievement schema (unreleased/early-access titles,
  // or non-achievement apps). Steam answers those with 400/403 — that's "no
  // achievements", NOT an error worth surfacing. Return [] so callers treat it as
  // a zero-achievement game instead of throwing a scary "status code 403".
  try {
    const data = await getJSON(
      'https://api.steampowered.com/ISteamUserStats/GetSchemaForGame/v2/',
      { key: apiKey, appid: appId, l: 'english' }
    )
    return data?.game?.availableGameStats?.achievements ?? []
  } catch (e) {
    const status = e.response?.status
    if (status === 400 || status === 403) return []
    throw e   // genuine network/key failure — let the caller know
  }
}

async function getGlobalAchievementPercentages(appId) {
  try {
    const data = await getJSON(
      'https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/',
      { gameid: appId }
    )
    const list = data?.achievementpercentages?.achievements ?? []
    return Object.fromEntries(list.map(a => [a.name, a.percent]))
  } catch {
    return {}   // games with no achievements 400 here too — harmless
  }
}

// Steam's public achievement list (IPlayerService/GetGameAchievements: no key, no account, any
// game) in getSchemaForGame's shape. A hidden one keeps its description out, as Steam's keyed
// list does: KoZo says it's hidden instead of spoiling it. Pure.
const PUBLIC_ICONS = 'https://shared.fastly.steamstatic.com/community_assets/images/apps/'
function schemaFromPublicList(appId, list) {
  const icon = (file) => (file ? `${PUBLIC_ICONS}${appId}/${file}` : null)
  return (Array.isArray(list) ? list : []).filter(a => a?.internal_name).map(a => ({
    name: a.internal_name,
    displayName: a.localized_name || a.internal_name,
    description: a.hidden ? null : a.localized_desc || null,
    icon: icon(a.icon),
    icongray: icon(a.icon_gray) || icon(a.icon),
    hidden: a.hidden ? 1 : 0,
  }))
}

// The achievement list without a key, for a game the player doesn't own on Steam (every game
// with no launcher). The names used to be read from Steam's global achievements web page; Steam
// moved it, and those players saw "ACH01" with no icon for every achievement. If the public list
// doesn't answer, the plain api names still let unlocks be recorded, and ensureSchema asks again.
async function getSchemaKeyless(appId) {
  try {
    try {
      const pub = await getJSON('https://api.steampowered.com/IPlayerService/GetGameAchievements/v1/', { appid: appId, language: 'english' })
      const full = schemaFromPublicList(appId, pub?.response?.achievements)
      if (full.length) return full
    } catch (e) { logger.debug(`getSchemaKeyless: Steam's public list didn't answer for ${appId}`, { message: e.message }) }

    const data = await getJSON(
      'https://api.steampowered.com/ISteamUserStats/GetGlobalAchievementPercentagesForApp/v2/',
      { gameid: appId }
    )
    const apiList = data?.achievementpercentages?.achievements ?? []
    if (!apiList.length) return []

    // Degraded mode: api names only — prettify ACH_FOO_BAR-style names.
    logger.info(`getSchemaKeyless: api-names-only schema for ${appId} (the public list did not answer)`)
    return apiList.map(a => {
      let display = a.name
      if (/^[A-Z0-9_.-]+$/.test(display) && /[_.-]/.test(display)) {
        display = display.replace(/^ach(ievement)?[_.-]+/i, '').replace(/[_.-]+/g, ' ').trim().toLowerCase()
          .replace(/\b\w/g, c => c.toUpperCase()) || a.name
      }
      return { name: a.name, displayName: display, description: null, icon: null, icongray: null, hidden: 0 }
    })
  } catch (e) {
    // 403/400 from the global-percentages endpoint is Steam's way of saying
    // "this app publishes no achievements" (unreleased title, demo, or a game
    // that simply has none). That's an answer, not a failure — logging it as a
    // WARN made every launch look like something had broken.
    const status = e.response?.status
    if (status === 403 || status === 400 || status === 404) {
      logger.debug(`getSchemaKeyless: no public achievement stats for ${appId} (HTTP ${status})`)
      return []
    }
    // Anything else (timeout, DNS, 5xx) is "we couldn't ask", not "there is
    // nothing" — returning [] here made callers persist a 7-day no-achievements
    // backoff for a game that simply had no network at the wrong moment.
    logger.warn(`getSchemaKeyless failed for ${appId}`, { message: e.message })
    throw e
  }
}

// Resolve the REAL (correctly-hashed) art URLs for a game via the store
// appdetails API. Newer titles serve art only from hashed `store_item_assets`
// paths whose hash can't be guessed — this is the authoritative source.
// Richer store info for the Upcoming detail popup — description, developers,
// screenshots etc. Cached 1h per appid; the Upcoming tab prefetches on load so
// opening a popup is instant.
// Every in-memory cache here is capped: re-setting a key moves it to the end,
// and past the cap the oldest entries go (Maps keep insertion order). Browsing
// the Steam calendar for a long session used to grow these without limit.
const CACHE_MAX = 500
function capSet(map, key, value, max = CACHE_MAX) {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value)
}

// A short silent loop of the first trailer (Steam's "microtrailer"), for a
// muted background video. New store trailers are DASH/HLS only, but the same
// folder keeps microtrailer.webm/.mp4; older ones list webm/mp4 directly.
function trailerOf(movies) {
  const m = (movies || []).find(x => x.highlight) || (movies || [])[0]
  if (!m) return null
  const stream = m.dash_h264 || m.dash_av1 || m.hls_h264
  if (stream) {
    const base = stream.split('?')[0].replace(/\/[^/]+$/, '')
    return { webm: `${base}/microtrailer.webm`, mp4: `${base}/microtrailer.mp4`, poster: m.thumbnail || null }
  }
  const webm = m.webm?.['480'] || m.webm?.max
  const mp4 = m.mp4?.['480'] || m.mp4?.max
  return webm || mp4 ? { webm: webm || null, mp4: mp4 || null, poster: m.thumbnail || null } : null
}

// Steam review summary: "Very Positive", 92% of 12,400. Cached 6h.
const reviewsCache = new Map()
async function getReviews(appId) {
  const hit = reviewsCache.get(appId)
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.data
  let data = null
  try {
    const r = await getJSON(`https://store.steampowered.com/appreviews/${appId}`, { json: 1, num_per_page: 0, language: 'all', purchase_type: 'all' })
    const q = r?.query_summary
    if (q) data = { label: q.review_score_desc || null, total: q.total_reviews || 0, positive: q.total_positive || 0 }
  } catch {}
  capSet(reviewsCache, appId, { at: Date.now(), data })
  return data
}

// The country Steam's store sells to on this PC (deals.storeCountry, the one Discounts prices for).
// appdetails without `cc` picks a country from the connection: the maker, in Jordan, saw Kingdom
// Come: Deliverance II at "83,66 zł" in a game's window while its button said $14.84 on Steam.
async function storeCc() {
  try { return String(await require('./deals').storeCountry() || '').toUpperCase() || null } catch { return null }
}

const _detailsCache = new Map()
async function getStoreDetails(appId) {
  const cc = await storeCc()
  const key = `${appId}:${cc || ''}`
  const hit = _detailsCache.get(key)
  if (hit && Date.now() - hit.at < 60 * 60_000) return hit.result
  let result = null
  try {
    let data = await getJSON('https://store.steampowered.com/api/appdetails', { appids: appId, l: 'en', ...(cc ? { cc } : {}) })
    // Not sold in that country: the details still come, from anywhere, but never a price in
    // another country's money.
    let priced = true
    if (cc && !data?.[appId]?.success) {
      data = await getJSON('https://store.steampowered.com/api/appdetails', { appids: appId, l: 'en' })
      priced = false
    }
    const d = data?.[appId]?.success ? data[appId].data : null
    if (d) {
      result = {
        name: d.name || null,
        description: d.short_description || null,
        developers: d.developers || [],
        publishers: d.publishers || [],
        genres: (d.genres || []).map(g => g.description).filter(Boolean),
        release_date: d.release_date?.date || null,
        coming_soon: !!d.release_date?.coming_soon,
        header_image: d.header_image || null,
        screenshots: (d.screenshots || []).slice(0, 4).map(sc => sc.path_thumbnail).filter(Boolean),
        // Gallery: thumbnails for the strip, full size for the viewer / lightbox.
        media: (d.screenshots || [])
          .map(sc => ({ thumb: sc.path_thumbnail, full: sc.path_full || sc.path_thumbnail }))
          .filter(m => m.thumb),
        price: d.is_free ? 'Free to play' : (priced ? d.price_overview?.final_formatted || null : null),
        categories: (d.categories || []).map(c => c.description).filter(Boolean).slice(0, 6),
        website: d.website || null,
        trailer: trailerOf(d.movies),
        videos: (d.movies || []).slice(0, 8).map(m => ({
          name: m.name || '',
          thumb: m.thumbnail || null,
          hls: m.hls_h264 || null,
          mp4: m.mp4?.['480'] || m.mp4?.max || null,
          webm: m.webm?.['480'] || m.webm?.max || null,
          // The biggest file, for the lightbox and full screen (MediaGallery's big player).
          mp4Max: m.mp4?.max || null,
          webmMax: m.webm?.max || null,
        })).filter(v => v.hls || v.mp4 || v.webm),
        about: d.about_the_game || d.detailed_description || null,
        requirements: {
          minimum: d.pc_requirements?.minimum || null,
          recommended: d.pc_requirements?.recommended || null,
        },
        languages: d.supported_languages || null,
        platforms: Object.entries(d.platforms || {}).filter(([, v]) => v).map(([k]) => k),
        controller: d.controller_support || null,
        achievements: d.achievements?.total || 0,
        dlc: (d.dlc || []).length,
        metacritic: d.metacritic?.score || null,
        recommendations: d.recommendations?.total || 0,
        ageRating: d.required_age ? Number(d.required_age) : null,
      }
    }
  } catch (e) {
    logger.warn(`getStoreDetails failed for ${appId}`, { message: e.message })
  }
  capSet(_detailsCache, key, { at: Date.now(), result })
  return result
}

async function getStoreArt(appId, _retried = false) {
  try {
    const data = await getJSON('https://store.steampowered.com/api/appdetails', { appids: appId, l: 'en' })
    const entry = data?.[appId]
    if (!entry?.success) {
      logger.warn(`getStoreArt: Steam returned success:false for ${appId}`)
      return null
    }
    const d = entry.data
    if (!d) return null
    const genres = (d.genres || []).map(g => g.description).filter(Boolean)
    if (!genres.length) logger.warn(`getStoreArt: no genres returned for ${appId}`)
    // header_image is the sharp 460×215 cover (correct hash); capsule_image is
    // the 231×87 fallback. Larger sizes live under different hashes we can't
    // derive, so these two are the reliable authoritative URLs.
    return {
      header_image: d.header_image || null,
      capsule_image: d.capsule_image || null,
      genres,
      release_date: d.release_date?.date || null,
      coming_soon: !!d.release_date?.coming_soon,
    }
  } catch (e) {
    // Steam's unauthenticated appdetails endpoint rate-limits aggressively —
    // retry once after a short backoff instead of failing silently.
    if (!_retried && e.response?.status === 429) {
      logger.warn(`getStoreArt: rate-limited for ${appId}, retrying in 1.5s`)
      await new Promise(r => setTimeout(r, 1500))
      return getStoreArt(appId, true)
    }
    logger.warn(`getStoreArt failed for ${appId}`, { message: e.message })
    return null
  }
}

// ── Real store art (hashed asset paths) ─────────────────────────────────────
// Newer titles keep their portrait cover and library hero under HASHED paths
// (store_item_assets/steam/apps/<id>/<hash>/library_capsule_2x.jpg), so the
// classic steam/apps/<id>/library_600x900_2x.jpg 404s and cards fell back to a
// letterboxed wide header (or no hero at all). IStoreBrowseService/GetItems is
// public, keyless, batches many appids, and returns the exact filenames.
const ASSET_BASE = 'https://shared.akamai.steamstatic.com/store_item_assets/'
const ASSET_TTL_MS = 24 * 60 * 60 * 1000
const assetCache = new Map()   // appid → { at, assets }

function assetUrl(a, ...keys) {
  if (!a?.asset_url_format) return null
  for (const k of keys) {
    if (a[k]) return ASSET_BASE + a.asset_url_format.replace('${FILENAME}', a[k])
  }
  return null
}

// The store's own release record. `ts` is the real unlock moment (ms), so a
// game out at 05:00 UTC lands on the right LOCAL day; the search page only
// shows the US date. `display`: date_full | date_month | date_quarter |
// date_year | text_comingsoon | text_tba. null when Steam sent nothing.
function releaseOf(r) {
  if (!r || typeof r !== 'object') return null
  const ts = Number(r.steam_release_date) > 0 ? Number(r.steam_release_date) * 1000 : null
  return {
    ts,
    display: r.coming_soon_display || (ts ? 'date_full' : null),
    soon: !!r.is_coming_soon,
    text: r.custom_release_date_message || null,
  }
}

// appIds → Map(appid → { portrait, hero, header, capsule, tags, release } (URLs may be null).
// `allowStale` (the Upcoming page): a record up to a week old comes back at once
// and is refreshed in the background, so the next visit has the new one.
async function getAppAssets(appIds, { allowStale = false } = {}) {
  loadUpcomingDisk()
  const ids = [...new Set((appIds || []).map(Number).filter(n => Number.isFinite(n) && n > 0))]
  const out = new Map()
  const missing = []
  const stale = []
  for (const id of ids) {
    const hit = assetCache.get(id)
    // Entries from before release data was asked for are refetched once; entries from
    // before the normal/double sizes were split (no `portrait2x`) show once and refresh.
    const shaped = hit && hit.assets.release !== undefined
    const current = shaped && hit.assets.portrait2x !== undefined
    if (current && Date.now() - hit.at < ASSET_TTL_MS) out.set(id, hit.assets)
    else if (allowStale && shaped && Date.now() - hit.at < UPCOMING_MAX_AGE_MS) { out.set(id, hit.assets); stale.push(id) }
    else missing.push(id)
  }
  if (stale.length) fetchAssets(stale, new Map()).then(saveUpcomingSoon).catch(() => {})
  if (missing.length) { await fetchAssets(missing, out); saveUpcomingSoon() }
  return out
}

async function fetchAssets(missing, out) {
  const batches = []
  for (let i = 0; i < missing.length; i += 50) batches.push(missing.slice(i, i + 50))
  // Batches run in parallel — the calendar asks for a few hundred at once.
  await Promise.all(batches.map(async (batch) => {
    try {
      const input = {
        ids: batch.map(appid => ({ appid })),
        context: { language: 'english', country_code: 'US' },
        data_request: { include_assets: true, include_tag_count: 12, include_release: true },
      }
      const data = await getJSON('https://api.steampowered.com/IStoreBrowseService/GetItems/v1/', { input_json: JSON.stringify(input) })
      for (const item of data?.response?.store_items || []) {
        const a = item.assets
        // Steam's normal size for lists, the calendar and banners; the double size
        // (`*2x`, 4 times the pixels: about 19 MB of memory for one 3840 px hero) only
        // where one picture fills a big space, and for the covers KoZo downloads.
        const assets = {
          portrait:   assetUrl(a, 'library_capsule', 'library_capsule_2x'),
          portrait2x: assetUrl(a, 'library_capsule_2x', 'library_capsule'),
          hero:       assetUrl(a, 'library_hero', 'library_hero_2x'),
          hero2x:     assetUrl(a, 'library_hero_2x', 'library_hero'),
          header:     assetUrl(a, 'header', 'header_2x'),
          header2x:   assetUrl(a, 'header_2x', 'header'),
          capsule:    assetUrl(a, 'main_capsule', 'main_capsule_2x'),
          capsule2x:  assetUrl(a, 'main_capsule_2x', 'main_capsule'),
          tags:     Array.isArray(item.tagids) ? item.tagids.slice(0, 12) : [],   // Steam tag ids, most voted first
          release:  releaseOf(item.release),
          name:     item.name || null,
        }
        capSet(assetCache, item.appid, { at: Date.now(), assets }, 2000)
        out.set(item.appid, assets)
      }
    } catch (e) {
      logger.warn('getAppAssets failed', { message: e.message, count: batch.length })
    }
  }))
}

// Pick for me (Game List): every genre of your Library games, weighted by
// playtime (a game you never launched still counts a little). Weights are
// normalised to 0..1, keyed by lower-case genre name.
function getTasteProfile() {
  const db = require('../db/database').getDb()
  const rows = db.prepare('SELECT genres, total_playtime_seconds FROM games WHERE genres IS NOT NULL AND is_archived = 0').all()
  const w = {}
  for (const r of rows) {
    let genres = []
    try { genres = JSON.parse(r.genres) } catch {}
    const weight = 1 + Math.log1p((r.total_playtime_seconds || 0) / 3600)
    for (const g of genres) {
      const k = String(g).toLowerCase()
      w[k] = (w[k] || 0) + weight
    }
  }
  const max = Math.max(1, ...Object.values(w))
  for (const k of Object.keys(w)) w[k] = +(w[k] / max).toFixed(3)
  return { weights: w }
}

// How much a Game List / Library row says about your taste: a 9/10 or a game
// you're playing counts most, a dropped or low-rated one counts against.
// Hours played add a little. Used to choose the "Picked for you" favourites.
// A rating or status change makes the picks stale, not empty: the old ones
// keep showing while new ones are worked out (getPicks).
function clearTasteProfile() {
  if (picksCache) picksCache.at = 0
  try { require('./deals').forgetTaste() } catch {}
}
function sourceWeight(row) {
  const r = Number(row.rating) || 0
  let w
  if (r >= 8) w = 3
  else if (r >= 6) w = 2
  else if (r > 0 && r <= 4) w = -1.5
  else if (r > 0) w = 1
  else if (row.status === 'finished') w = 1.5
  else if (row.status === 'playing') w = 2
  else if (row.status === 'dropped') w = -1
  else if (row.status === 'on_hold') w = 0.6
  else w = 1.2   // want to play, upcoming
  if (w > 0) w += Math.log1p((row.seconds || 0) / 3600) * 0.5
  return w
}
// "Picked for you" on Upcoming, from Steam's own similarity: each favourite
// game's "More like this" page lists the upcoming games Steam considers like
// it (store.steampowered.com/recommended/morelike/app/<id>, its "comingsoon"
// section). A game several favourites agree on, high in their lists, scores
// highest. Sources = your whole Game List and Library (pickSources): half
// what you liked, half what you want to play; dropped and low-rated never.
let picksCache = null
const moreLikeCache = new Map()   // appid -> { at, ids }
// Both caches live on disk too (userData/picks-cache.json), so Upcoming shows
// "Picked for you" at once after a restart instead of asking Steam ~16 times.
let picksDiskLoaded = false
function picksFile() { return path.join(require('electron').app.getPath('userData'), 'picks-cache.json') }
function usePicksText(text) {
  try {
    const d = JSON.parse(text)
    if (d?.picks?.data) picksCache = d.picks
    for (const [k, v] of Object.entries(d?.moreLike || {})) moreLikeCache.set(Number(k), v)
  } catch {}
}
function loadPicksDisk() {
  if (picksDiskLoaded) return
  picksDiskLoaded = true
  try { usePicksText(fs.readFileSync(picksFile(), 'utf8')) } catch {}
}
// The same without waiting on the disk (upcomingWarm, issue #55).
async function loadPicksDiskAsync() {
  if (picksDiskLoaded) return
  const text = await fs.promises.readFile(picksFile(), 'utf8').catch(() => null)
  if (picksDiskLoaded) return
  picksDiskLoaded = true
  if (text) usePicksText(text)
}
function savePicksDisk() {
  try {
    const moreLike = Object.fromEntries([...moreLikeCache].filter(([, v]) => Date.now() - v.at < 24 * 3600000))
    fs.writeFileSync(picksFile(), JSON.stringify({ picks: picksCache, moreLike }))
  } catch {}
}
async function moreLikeComingSoon(appId) {
  const hit = moreLikeCache.get(appId)
  if (hit && Date.now() - hit.at < 24 * 3600000) return hit.ids
  const res = await storeGet(`https://store.steampowered.com/recommended/morelike/app/${appId}/`, {
    timeout: 15000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  })
  // Only Steam's "coming soon" list: cut by hand it also took in the free games and demos below it.
  const ids = parseMoreLike(String(res.data || '')).comingsoon || []
  capSet(moreLikeCache, appId, { at: Date.now(), ids }, 300)
  return ids
}

// Pure: sources [{ name, appid, weight, ids: [upcoming appids, best first] }]
// -> { appid: { pct, because: [names] } }.
function scorePicks(sources) {
  const acc = new Map()
  for (const src of sources) {
    src.ids.forEach((id, rank) => {
      const e = acc.get(id) || { score: 0, because: [] }
      e.score += src.weight * Math.max(0.1, 1 - rank / 40)
      if (e.because.length < 3) e.because.push(src.name)
      acc.set(id, e)
    })
  }
  const top = Math.max(1e-6, ...[...acc.values()].map(e => e.score))
  const out = {}
  for (const [id, e] of acc) out[id] = { pct: Math.round(45 + 54 * Math.sqrt(e.score / top)), because: e.because }
  return out
}

// Which Game List games "Picked for you" asks Steam about. Pure.
// rows: [{ appid, name, status, rating, seconds, addedAt }]
// Half from what you liked (rated, finished, playing, played a lot), half from
// what you WANT to play (Want to play, Upcoming, On hold; newest first), taken
// in turn so neither side drowns the other. Dropped and low-rated: never.
function pickSources(rows, max = 16) {
  const liked = rows
    .map(r => ({ ...r, weight: sourceWeight(r) }))
    .filter(r => r.weight >= 1.5 && !['want_to_play', 'upcoming', 'on_hold'].includes(r.status))
    .sort((a, b) => b.weight - a.weight)
  const wanted = rows
    .filter(r => ['want_to_play', 'upcoming', 'on_hold'].includes(r.status) && !(Number(r.rating) > 0 && Number(r.rating) <= 4))
    .sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')))
    .map(r => ({ ...r, weight: r.status === 'on_hold' ? 0.8 : 1.3 }))
  const out = [], seen = new Set()
  for (let i = 0; out.length < max && (i < liked.length || i < wanted.length); i++) {
    for (const r of [liked[i], wanted[i]]) {
      if (!r || out.length >= max || seen.has(r.appid ?? r.name)) continue
      seen.add(r.appid ?? r.name)
      out.push({ appid: r.appid ?? null, name: r.name, weight: r.weight, kind: liked.includes(r) ? 'liked' : 'wanted' })
    }
  }
  return out
}

const nameAppCache = new Map()   // name -> appid | null
// Stale-while-refresh: a cached answer (memory or disk) comes back at once;
// when it is older than 6 hours a fresh one is worked out in the background
// and the next visit gets it. Only the very first run waits.
let picksRun = null
async function getPicks() {
  loadPicksDisk()
  const fresh = picksCache && Date.now() - picksCache.at < 6 * 3600000
  if (picksCache && !fresh && !picksRun) picksRun = computePicks().finally(() => { picksRun = null })
  if (picksCache) return picksCache.data
  if (!picksRun) picksRun = computePicks().finally(() => { picksRun = null })
  return picksRun
}

async function computePicks() {
  const db = require('../db/database').getDb()
  const rows = db.prepare(`
    SELECT gl.name, gl.status, gl.rating, gl.added_at AS addedAt, COALESCE(gl.steam_app_id, g.steam_app_id) AS appid,
           COALESCE(g.total_playtime_seconds, 0) AS seconds
    FROM game_list gl LEFT JOIN games g ON g.id = gl.game_id`).all()
  const lib = db.prepare('SELECT name, steam_app_id AS appid, total_playtime_seconds AS seconds FROM games WHERE steam_app_id IS NOT NULL AND is_archived = 0').all()
  const byKey = new Map()
  for (const r of rows) byKey.set(r.appid ? `a${Number(r.appid)}` : `n${String(r.name).toLowerCase()}`, { ...r, appid: r.appid ? Number(r.appid) : null })
  for (const g of lib) if (!byKey.has(`a${Number(g.appid)}`)) byKey.set(`a${Number(g.appid)}`, { ...g, appid: Number(g.appid), status: 'playing' })
  const chosen = pickSources([...byKey.values()])
  // Game List rows without a Steam id (added by name): find it by name.
  const unnamed = chosen.filter(c => !c.appid && !nameAppCache.has(c.name.toLowerCase())).slice(0, 8)
  await Promise.all(unnamed.map(async (c) => {
    const k = c.name.toLowerCase()
    try { const m = await findAppByName(c.name); capSet(nameAppCache, k, m ? Number(m.steam_app_id) : null, 500) } catch { capSet(nameAppCache, k, null, 500) }
  }))
  for (const c of chosen) if (!c.appid) c.appid = nameAppCache.get(c.name.toLowerCase()) || null
  // Four at a time (it used to be one by one with a pause: ~10 seconds).
  const withId = chosen.filter(c => c.appid)
  const found = new Array(withId.length)
  let next = 0
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < withId.length) {
      const i = next++
      try { found[i] = { ...withId[i], ids: await moreLikeComingSoon(withId[i].appid) } } catch {}
    }
  }))
  const sources = found.filter(Boolean)
  const data = { picks: scorePicks(sources), sources: sources.length, names: sources.map(x => x.name), wanted: sources.filter(x => x.kind === 'wanted').map(x => x.name) }
  picksCache = { at: Date.now(), data }
  savePicksDisk()
  return data
}

// ── Games like (the /like page and Game Detail's "Games like this") ─────────
// Candidates: Steam's own "More like this" page (released, new and top-selling
// sections, rank kept) plus a store search on the seed's three strongest tags,
// best reviewed first. Every candidate's tags (with vote weights), reviews and
// type come from GetItems; scoreSimilar ranks them.
const TAG_TTL = 7 * 24 * 3600000
let tagNames = null   // { at, map: Map(tagid -> name) }
async function getTagNames() {
  if (tagNames && Date.now() - tagNames.at < TAG_TTL) return tagNames.map
  const data = await getJSON('https://api.steampowered.com/IStoreService/GetTagList/v1/', { language: 'english' })
  const map = new Map((data?.response?.tags || []).map(t => [t.tagid, t.name]))
  if (map.size) tagNames = { at: Date.now(), map }
  return map
}

const STORE_UA = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }

// The store answers 429 after about 130 requests in a few minutes, then for minutes after.
// Every store page KoZo reads goes through here: after a 429 nothing is asked for 2 minutes,
// so more sources (Games like, Discounts, Upcoming picks) never make it worse.
let storeBackoffUntil = 0
async function storeGet(url, opts = {}) {
  if (Date.now() < storeBackoffUntil) throw new Error('Steam asked KoZo to slow down')
  try {
    return await getAxios().get(url, opts)
  } catch (e) {
    if (e?.response?.status === 429) {
      if (Date.now() >= storeBackoffUntil) logger.warn('steam store: 429, pausing 2 min')
      storeBackoffUntil = Date.now() + 120000
    }
    throw e
  }
}

// Pure. Steam's More like this page as { container id: [appids, page order] }. It has six
// lists (released, comingsoon, freegames3, demogames3, newreleases, topselling); each is cut at
// the next container, by its own id. Matching fixed names missed "topselling", so top sellers
// were filed under new releases and free games and demos under coming soon.
function parseMoreLike(html) {
  const src = String(html || '')
  const starts = []
  for (const m of src.matchAll(/<div\b[^>]*>/g)) {
    const tag = m[0]
    if (!/recommendation_area_ctn/.test(tag)) continue
    const id = /\bid="([\w-]+)"/.exec(tag)?.[1]
    if (id) starts.push({ id, at: m.index })
  }
  const out = {}
  starts.forEach((s, i) => {
    const chunk = src.slice(s.at, i + 1 < starts.length ? starts[i + 1].at : src.length)
    const ids = [...new Set([...chunk.matchAll(/data-ds-appid="(\d+)"/g)].map(m => Number(m[1])))]
    const key = /^topsell/i.test(s.id) ? 'topselling' : /^freegames/i.test(s.id) ? 'freegames' : /^demogames/i.test(s.id) ? 'demos' : s.id
    out[key] = [...(out[key] || []), ...ids.filter(x => !(out[key] || []).includes(x))]
  })
  return out
}

async function moreLikeSections(appId) {
  const res = await storeGet(`https://store.steampowered.com/recommended/morelike/app/${appId}/`, {
    timeout: 15000, headers: STORE_UA,
  })
  const out = parseMoreLike(String(res.data || ''))
  if (!out.released) logger.warn('similar: More like this page had no released list', { appId })
  return out
}

async function tagSearch(tagIds, start = 0, sort = { sort_by: 'Reviews_DESC' }, count = 50) {
  const res = await storeGet('https://store.steampowered.com/search/results/', {
    timeout: 15000, headers: STORE_UA,
    params: { tags: tagIds.join(','), category1: 998, ...sort, infinite: 1, start, count, supportedlang: 'english' },
  })
  return [...new Set([...String(res.data?.results_html || '').matchAll(/data-ds-appid="(\d+)"/g)].map(m => Number(m[1])))]
}

// Tags that say little about what a game is like: never searched on (they still count in the
// tag comparison). "Pixel Graphics + Multiplayer" found 16 games for Stardew Valley.
const SEARCH_SKIP = new Set(['Singleplayer', 'Multiplayer', 'Action', 'Adventure', 'Indie', 'Casual', '2D', '3D', 'Great Soundtrack',
  'Atmospheric', 'Story Rich', 'Colorful', 'Cute', 'Funny', 'Simulation', 'Strategy', 'RPG', 'Early Access', 'Free to Play', 'Co-op',
  'Online Co-Op', 'PvP', 'PvE', 'Controller', 'Family Friendly', 'Beautiful', 'Classic', 'Female Protagonist', 'Third Person',
  'First-Person', 'Nudity', 'Sexual Content', 'Mature', 'NSFW', 'Hentai', 'Pixel Graphics', 'Fantasy', 'Difficult', 'Exploration'])

// Pure. The seed's first four telling tags (ids), topped up from its plain top tags.
function strongTags(seedTags, names = new Map()) {
  const all = (seedTags || []).map(t => t.id)
  const strong = all.filter(id => { const n = names.get(id); return n && !SEARCH_SKIP.has(n) }).slice(0, 4)
  for (const id of all) { if (strong.length >= 3) break; if (!strong.includes(id)) strong.push(id) }
  return strong
}

// A whole genre, for Games like ("Horror"): Steam's best reviewed and best selling games with
// that tag (or its most wanted coming ones), 100 of each at a time. Pure `genreGames` keeps the
// games the tag really describes (one of their ten strongest: A Castle Full of Cats answers a
// search for Horror) with enough reviews, best first: how good the reviews are, and how many
// people played it, or the page opened on games nobody knows instead of Resident Evil.
const GENRE_TAGS = 10
// The share of good reviews a game can be trusted to have: 20 at 100% don't beat 50,000 at 95%.
function reviewFloor({ pct, count }) {
  const p = pct / 100, n = count, z = 1.96
  return (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n)
}
function genreGames(list, tagId, { soon = false } = {}) {
  const isSoon = (f) => !!f.release?.soon || (!f.reviews?.count && !f.releasedAt)
  const good = (f) => (f.reviews?.count ? 0.6 * reviewFloor(f.reviews) + 0.4 * Math.min(1, Math.log10(f.reviews.count) / 5.5) : 0)
  const kept = list.filter(f => f && f.type === 0 && f.name
    && (f.tags || []).slice(0, GENRE_TAGS).some(t => t.id === tagId)
    && (soon ? isSoon(f) : !isSoon(f) && (f.reviews?.count || 0) >= 50))
  return soon ? kept : kept.sort((a, b) => good(b) - good(a))
}
const genreCache = new Map()   // "tag:soon:page" -> { at, data }
async function gamesByGenre(tagId, { soon = false, page = 0 } = {}) {
  const id = Number(tagId), at = Math.max(0, Number(page) || 0)
  if (!id) throw new Error('No genre')
  const key = `${id}:${soon ? 1 : 0}:${at}`
  const hit = genreCache.get(key)
  if (hit && Date.now() - hit.at < 6 * 3600000) return hit.data
  const names = await getTagNames()
  if (!names.has(id)) throw new Error("Steam doesn't have this genre")
  const sorts = soon ? [{ filter: 'popularcomingsoon' }] : [{ sort_by: 'Reviews_DESC' }, { filter: 'topsellers' }]
  const pages = await Promise.all(sorts.map(x => tagSearch([id], at * 100, x, 100).catch(() => null)))
  if (pages.every(p => !p)) throw new Error('Steam did not answer. Try again in a moment.')
  const ids = [...new Set(pages.flatMap(p => p || []))]
  const facts = await getGameFacts(ids)
  const tagName = (t) => names.get(t) || null
  const games = genreGames(ids.map(x => facts.get(x)), id, { soon })
    .map(f => ({ ...shapeSimilar({ appid: f.appid, pct: null, shared: f.tags.slice(0, 4).map(t => t.id) }, f, tagName), genre: true }))
  const data = { genre: { id, name: names.get(id) }, games, page: at, more: ids.length > 0 && at < 11 }
  if (pages.every(Boolean)) capSet(genreCache, key, { at: Date.now(), data }, 60)
  return data
}

// Pure. The store searches: three at first, three more when the list is scrolled to its end.
function similarQueries(strong) {
  const [a, b, c, d] = strong || []
  const first = [], more = []
  if (a && b && c) first.push({ tags: [a, b, c], start: 0 })
  if (a && b) first.push({ tags: [a, b], start: 0 })
  if (a && c) first.push({ tags: [a, c], start: 0 })
  if (b && c) more.push({ tags: [b, c], start: 0 })
  if (a && d) more.push({ tags: [a, d], start: 0 })
  if (a && b && c) more.push({ tags: [a, b, c], start: 50 })
  return { first, more }
}

// GetItems with what similarity needs (its own cache: more fields than art).
const factsCache = new Map()   // appid -> { at, facts }
async function getGameFacts(appIds) {
  const ids = [...new Set(appIds.map(Number).filter(n => n > 0))]
  const out = new Map(), missing = []
  for (const id of ids) {
    const hit = factsCache.get(id)
    if (hit && Date.now() - hit.at < 24 * 3600000) out.set(id, hit.facts); else missing.push(id)
  }
  const batches = []
  for (let i = 0; i < missing.length; i += 50) batches.push(missing.slice(i, i + 50))
  await Promise.all(batches.map(async (batch) => {
    try {
      const input = {
        ids: batch.map(appid => ({ appid })),
        context: { language: 'english', country_code: 'US' },
        data_request: { include_assets: true, include_tag_count: 20, include_reviews: true, include_basic_info: true, include_release: true },
      }
      const data = await getJSON('https://api.steampowered.com/IStoreBrowseService/GetItems/v1/', { input_json: JSON.stringify(input) })
      for (const item of data?.response?.store_items || []) {
        if (!item.appid) continue
        const rv = item.reviews?.summary_filtered
        const a = item.assets
        const facts = {
          appid: item.appid,
          name: item.name || '',
          type: item.type ?? null,   // 0 = game
          tags: (item.tags || []).map(t => ({ id: t.tagid, w: t.weight || 0 })),
          reviews: rv ? { count: rv.review_count || 0, pct: rv.percent_positive || 0, label: rv.review_score_label || '' } : null,
          release: releaseOf(item.release),
          releasedAt: item.release?.steam_release_date ? item.release.steam_release_date * 1000 : null,
          header: assetUrl(a, 'header', 'header_2x'),
          header2x: assetUrl(a, 'header_2x', 'header'),
          capsule: assetUrl(a, 'main_capsule', 'main_capsule_2x'),
          capsule2x: assetUrl(a, 'main_capsule_2x', 'main_capsule'),
          portrait: assetUrl(a, 'library_capsule', 'library_capsule_2x'),
          portrait2x: assetUrl(a, 'library_capsule_2x', 'library_capsule'),
          developers: (item.basic_info?.developers || []).map(d => d.name).filter(Boolean),
        }
        capSet(factsCache, item.appid, { at: Date.now(), facts }, 3000)
        out.set(item.appid, facts)
      }
    } catch (e) { logger.warn('getGameFacts failed', { message: e.message, count: batch.length }) }
  }))
  return out
}

// "Sekiro - GOTY Edition", "Sekiro Demo" -> "sekiro": editions of the seed are
// not games like it.
function baseName(name) {
  return String(name || '').toLowerCase()
    .replace(/[™®©]/g, '')
    .replace(/\s*[:\-–—]\s*(goty|game of the year|definitive|deluxe|complete|ultimate|gold|director.?s cut|remastered|enhanced|anniversary|special|standard|premium)\b.*$/i, '')
    .replace(/\b(demo|playtest|prologue|soundtrack|ost)\b.*$/i, '')
    .replace(/[^a-z0-9]+/g, ' ').trim()
}

// Pure. seed: facts; cands: [facts]; rank: Map(appid -> position on Steam's
// More like this, 0 = first). Returns [{ appid, pct, score, shared: [tagid] }]
// best first. Tag overlap is a cosine over the top 20 tags weighted by their
// position (a game's first tags say most about it); Steam's rank adds its own
// signal; reviews add quality through a Wilson lower bound (a few reviews
// count little), and a poorly reviewed game (under 70%) is pushed down.
// Options: floor drops a candidate whose tags are this far from the seed's, unless Steam itself
// listed it (keep); top scores a later batch against an earlier list's best, so its numbers
// compare with what is already shown.
function scoreSimilar(seed, cands, rank = new Map(), { floor = 0, keep = null, top: topScore = null } = {}) {
  const vec = (tags) => { const m = new Map(); (tags || []).slice(0, 20).forEach((t, i) => m.set(t.id, (1 - i / 22) ** 2)); return m }
  const norm = (m) => Math.sqrt([...m.values()].reduce((a, b) => a + b * b, 0)) || 1
  const sv = vec(seed.tags), sn = norm(sv)
  const seedBase = baseName(seed.name)
  const out = []
  for (const c of cands) {
    if (!c || c.appid === seed.appid || (c.type != null && c.type !== 0)) continue
    if (seedBase && baseName(c.name) === seedBase) continue
    const n = c.reviews?.count || 0
    const upcoming = !!c.release?.soon || (!n && !c.releasedAt)
    if (n < 50 && !upcoming) continue
    const cv = vec(c.tags)
    let dot = 0
    const shared = []
    for (const [k, w] of cv) if (sv.has(k)) { const x = w * sv.get(k); dot += x; shared.push([k, x]) }
    const cos = dot / (sn * norm(cv))
    if (floor && cos < floor && !keep?.has(c.appid)) continue
    const p = (c.reviews?.pct || 0) / 100, z = 1.96
    const wilson = n ? (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n) : 0.6
    const r = rank.has(c.appid) ? Math.max(0, 1 - rank.get(c.appid) / 40) : 0
    let score = 0.55 * cos + 0.3 * r + 0.15 * wilson
    if (n >= 50 && p < 0.7) score *= 0.85
    out.push({ appid: c.appid, score, shared: shared.sort((a, b) => b[1] - a[1]).slice(0, 4).map(x => x[0]) })
  }
  out.sort((a, b) => b.score - a.score)
  const top = topScore || out[0]?.score || 1
  for (const o of out) o.pct = Math.round(Math.max(1, Math.min(99, 50 + 49 * Math.min(1, o.score / top) ** 1.5)))
  return out
}

// Games like (pages/GamesLike.jsx). Stage 1 (similarGames): Steam's own More like this page
// plus three store searches on the seed's telling tags, up to 240 games. Stage 2 (similarMore),
// once the list is scrolled to its end: the More like this pages of the seed's four closest
// matches, and three more searches. It used to stop at 60 (about 48 released), one narrow
// search, and Steam's page has no further pages to ask for.
const similarCache = new Map()   // appid -> { at, data, partial }
const similarState = new Map()   // appid -> { hop, queries, seen, done }
const similarRuns = new Map()    // appid -> promise (one request at a time per game)
const moreRuns = new Map()
const SIMILAR_FLOOR = 0.35

function shapeSimilar(o, f, tagName) {
  return {
    appid: o.appid, name: f.name, pct: o.pct, shared: o.shared.map(tagName).filter(Boolean),
    header: f.header, header2x: f.header2x, capsule: f.capsule, portrait: f.portrait, portrait2x: f.portrait2x, reviews: f.reviews,
    release: f.release, releasedAt: f.releasedAt, soon: !!f.release?.soon || (!f.reviews?.count && !f.releasedAt),
    developers: f.developers,
  }
}

function similarGames(appId) {
  const id = Number(appId)
  if (!id) return Promise.reject(new Error('No Steam id'))
  const hit = similarCache.get(id)
  if (hit && Date.now() - hit.at < (hit.partial ? 10 * 60000 : 24 * 3600000)) return Promise.resolve(hit.data)
  if (similarRuns.has(id)) return similarRuns.get(id)
  const run = similarStage1(id).finally(() => similarRuns.delete(id))
  similarRuns.set(id, run)
  return run
}

async function similarStage1(id) {
  const t0 = Date.now()
  const [seedFacts, names] = await Promise.all([getGameFacts([id]), getTagNames().catch(() => new Map())])
  const seed = seedFacts.get(id)
  if (!seed) throw new Error('Steam has no store page for this game')
  const q = similarQueries(strongTags(seed.tags, names))
  let partial = false, answered = 0
  const soft = (p, empty) => p.then(r => { answered++; return r }, () => { partial = true; return empty })
  const [secs, ...searches] = await Promise.all([
    soft(moreLikeSections(id), {}),
    ...q.first.map(s => soft(tagSearch(s.tags, s.start), [])),
  ])
  if (!answered) throw new Error('Steam did not answer. Try again in a moment.')
  const rank = new Map()
  const note = (list, offset) => (list || []).forEach((x, i) => { if (!rank.has(x) || rank.get(x) > i + offset) rank.set(x, i + offset) })
  note(secs.released, 0); note(secs.topselling, 5); note(secs.newreleases, 5); note(secs.comingsoon, 8); note(secs.freegames, 12)
  const pageIds = new Set(rank.keys())
  const ids = [...new Set([...rank.keys(), ...searches.flat()])].filter(x => x !== id)
  const facts = await getGameFacts(ids)
  const scored = scoreSimilar(seed, ids.map(x => facts.get(x)).filter(Boolean), rank, { floor: SIMILAR_FLOOR, keep: pageIds })
  const tagName = (t) => names.get(t) || null
  const data = {
    seed: { appid: id, name: seed.name, header: seed.header, capsule: seed.capsule, portrait: seed.portrait, tags: seed.tags.slice(0, 8).map(t => tagName(t.id)).filter(Boolean) },
    games: scored.slice(0, 240).map(o => shapeSimilar(o, facts.get(o.appid), tagName)),
    top: scored[0]?.score || 1,
    more: true,
    partial,
  }
  similarState.set(id, { hop: (secs.released || []).slice(0, 4), queries: q.more, seen: new Set([id, ...ids]), done: false })
  capSet(similarCache, id, { at: Date.now(), data, partial }, 200)
  logger.info('similar: stage1', { appid: id, candidates: ids.length, kept: data.games.length, ms: Date.now() - t0, partial })
  return data
}

// The second batch, asked for once when the list is scrolled to its end. Returns only the new
// games ({ games, more: false }); they are kept with the first batch too.
function similarMore(appId) {
  const id = Number(appId)
  if (!id) return Promise.reject(new Error('No Steam id'))
  if (moreRuns.has(id)) return moreRuns.get(id)
  const run = similarStage2(id).finally(() => moreRuns.delete(id))
  moreRuns.set(id, run)
  return run
}

async function similarStage2(id) {
  const t0 = Date.now()
  let hit = similarCache.get(id), state = similarState.get(id)
  if (!hit || !state) { await similarGames(id); hit = similarCache.get(id); state = similarState.get(id) }
  if (!hit || !state) return { games: [], more: false }
  if (state.done) return { games: [], more: false }
  const names = await getTagNames().catch(() => new Map())
  const seed = (await getGameFacts([id])).get(id)
  if (!seed) return { games: [], more: false }
  let answered = 0
  const soft = (p, empty) => p.then(r => { answered++; return r }, () => empty)
  const lists = await Promise.all([
    ...state.hop.map(h => soft(moreLikeSections(h), {}).then(s => [...(s.released || []), ...(s.topselling || []), ...(s.newreleases || []), ...(s.comingsoon || [])])),
    ...state.queries.map(s => soft(tagSearch(s.tags, s.start), [])),
  ])
  if (!answered) return { games: [], more: true, error: 'Steam did not answer. Scroll again in a moment.' }
  const fresh = [...new Set(lists.flat())].filter(x => !state.seen.has(x))
  for (const x of fresh) state.seen.add(x)
  const facts = await getGameFacts(fresh)
  const scored = scoreSimilar(seed, fresh.map(x => facts.get(x)).filter(Boolean), new Map(), { floor: SIMILAR_FLOOR, top: hit.data.top })
  const tagName = (t) => names.get(t) || null
  const have = new Set(hit.data.games.map(g => g.appid))
  const added = scored.filter(o => !have.has(o.appid)).map(o => shapeSimilar(o, facts.get(o.appid), tagName))
  state.done = true
  hit.data = { ...hit.data, games: [...hit.data.games, ...added], more: false }
  logger.info('similar: stage2', { appid: id, candidates: fresh.length, added: added.length, ms: Date.now() - t0 })
  return { games: added, more: false }
}

async function assetsFor(appId) {
  return (await getAppAssets([appId])).get(Number(appId)) || null
}

// Demos, playtests and prologues usually have hidden store pages, so Steam
// serves no art for their own appid (Valor Mortis Demo → nothing). Their full
// game does: "Valor Mortis Demo" → "Valor Mortis" → its appid. null when the
// name doesn't look like a demo or no full game matches.
const DEMO_SUFFIX_RE = /[\s:\-\u2013\u2014]*\b(demo|playtest|prologue|beta|open beta|closed beta|test server|trial)\b\s*$/i
const parentCache = new Map()
async function parentArtAppId(appId, name) {
  const key = Number(appId)
  if (parentCache.has(key)) return parentCache.get(key)
  let n = name
  if (!n) {
    try { n = require('../db/database').getDb().prepare('SELECT name FROM games WHERE steam_app_id = ?').get(String(appId))?.name } catch {}
  }
  const base = String(n || '').replace(DEMO_SUFFIX_RE, '').trim()
  let parent = null
  if (base && base.length >= 2 && base !== String(n).trim()) {
    try {
      const m = await findAppByName(base)
      if (m && Number(m.steam_app_id) !== key) parent = Number(m.steam_app_id)
    } catch {}
  }
  capSet(parentCache, key, parent)
  return parent
}

// Library hero (wide art on GameDetail): classic path first, then the hashed one.
async function downloadHero(appId, gameId, _viaParent = false) {
  const heroPath = path.join(getBannersDir(), `${gameId}_hero.jpg`)
  // Steam's current picture first, as with the cover: the classic address often keeps the art a
  // game had years ago, so a refresh gave a game its new cover beside its old banner, and Big
  // Picture showed that old one until the sharp copy of the current one came (7 of 35 games).
  const a = await assetsFor(appId).catch(() => null)
  const urls = [a?.hero || a?.hero2x, `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_hero.jpg`].filter(Boolean)
  for (const url of urls) {
    try {
      await downloadFile(url, heroPath)
      require('../db/database').getDb().prepare('UPDATE games SET hero_local_path = ? WHERE id = ?').run(heroPath, gameId)
      return heroPath
    } catch { /* next */ }
  }
  if (!_viaParent) {
    const parent = await parentArtAppId(appId)
    if (parent) return downloadHero(parent, gameId, true)
  }
  throw new Error(`No hero art for appId ${appId}`)
}

// A picture as 32 x 10 dots, to tell "the same picture, sharper" from "another picture". Copies of
// one picture differ by 1 or less on average, two pictures by 40 or more (the maker's 35 games).
const TINY = { width: 32, height: 10 }
const OTHER_PICTURE = 12
function tinyOf(buffer) {
  const img = require('electron').nativeImage.createFromBuffer(buffer)
  return img.isEmpty() ? null : img.resize({ ...TINY, quality: 'good' }).toBitmap()   // B G R A
}
function samePicture(a, b) {
  if (!a || !b || a.length !== b.length) return false
  let sum = 0
  for (let i = 0; i < a.length; i++) if (i % 4 !== 3) sum += Math.abs(a[i] - b[i])
  return sum / (a.length * 0.75) < OTHER_PICTURE
}

// Is a game's stored Steam banner still the one Steam shows? Another picture: the stored one is
// replaced ({ changed: true }). Otherwise the address of the sharp copy, with the stored one as
// `tiny` for the page to compare with (GTA IV's sharp copy is another picture). Art the player
// picked (a time in its name) is never looked at.
async function currentHero(gameId) {
  const db = require('../db/database').getDb()
  const g = db.prepare('SELECT id, steam_app_id, hero_local_path FROM games WHERE id = ?').get(gameId)
  if (!g?.steam_app_id || !/[\\/]\d+_hero\.jpg$/.test(g.hero_local_path || '')) return null
  const a = await assetsFor(g.steam_app_id)
  if (!a?.hero) return null
  const stored = await fs.promises.readFile(g.hero_local_path)
  const head = await getAxios().head(a.hero, { timeout: 8000 })
  if (Number(head.headers['content-length']) !== stored.length) {
    const res = await getAxios().get(a.hero, { responseType: 'arraybuffer', timeout: 30000 })
    const now = Buffer.from(res.data), tiny = tinyOf(now)
    if (tiny && !samePicture(tinyOf(stored), tiny)) {
      await fs.promises.writeFile(g.hero_local_path + '.part', now)
      await fs.promises.rename(g.hero_local_path + '.part', g.hero_local_path)
      db.prepare('UPDATE games SET banner_rev = COALESCE(banner_rev, 0) + 1 WHERE id = ?').run(gameId)
      return { changed: true }
    }
  }
  return { sharp: a.hero2x || null, tiny: [...(tinyOf(stored) || [])] }
}

// Returns the best WORKING remote cover URL for a 2:3 card without downloading:
// the true portrait when it exists, else the real (hashed) header, else the
// 231px capsule. Used for remote-only surfaces like the Game List.
async function resolveBannerUrl(appId, _viaParent = false) {
  if (!_viaParent) {
    // A hidden demo page has no art of its own: use the full game's.
    const a0 = await assetsFor(appId).catch(() => null)
    if (!a0?.portrait && !a0?.header) {
      const parent = await parentArtAppId(appId)
      if (parent) return resolveBannerUrl(parent, true)
    }
  }
  const portrait = `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_600x900_2x.jpg`
  try {
    const r = await getAxios().head(portrait, { timeout: 8000 })
    if (r.status === 200) return portrait
  } catch { /* no portrait — resolve real art below */ }
  const a = await assetsFor(appId).catch(() => null)
  if (a?.portrait2x || a?.portrait) return a.portrait2x || a.portrait
  const art = await getStoreArt(appId)
  return art?.header_image || art?.capsule_image || portrait
}

// Library covers are shown at roughly 170 to 380 px wide, but Steam's portrait
// is 1200x1800: about 8.6 MB of decoded image memory per card. Stored covers
// are scaled down to 600 px wide (about 2.2 MB decoded), which is still sharp
// at the largest card size. Best effort: on any failure the file stays as is.
const COVER_MAX_W = 600
function shrinkCover(file) {
  try {
    const { nativeImage } = require('electron')
    const img = nativeImage.createFromPath(file)
    if (img.isEmpty()) return false
    const { width } = img.getSize()
    if (width <= COVER_MAX_W) return false
    const small = img.resize({ width: COVER_MAX_W, quality: 'best' })
    fs.writeFileSync(file, small.toJPEG(88))
    return true
  } catch { return false }
}

async function downloadBanner(appId, gameId, extraUrls = [], _viaParent = false) {
  const destPath = path.join(getBannersDir(), `${gameId}.jpg`)
  // Try the appid-path images first — fast, and they exist for the vast majority
  // of released games (true 600×900 portrait is best for the 2:3 library card).
  // A real portrait always beats a wide header: when the classic portrait path
  // 404s (newer titles), the hashed portrait from GetItems comes next.
  const a = await assetsFor(appId).catch(() => null)
  // The hashed portrait (one cached GetItems call) goes first: on newer titles
  // the classic paths 404 one after another before it is ever reached.
  const urls = [
    a?.portrait2x || a?.portrait,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_600x900_2x.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/library_600x900.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/header.jpg`,
    `https://cdn.akamai.steamstatic.com/steam/apps/${appId}/capsule_616x353.jpg`,
  ].filter(Boolean)
  for (const url of urls) {
    try {
      await downloadFile(url, destPath)
      shrinkCover(destPath)
      logger.info(`Banner downloaded for ${appId} from ${url}`)
      return destPath
    } catch { /* try next */ }
  }

  // Appid-path art 404'd (newer/unreleased title). Resolve the real hashed URLs
  // from appdetails so we still get a SHARP cover (header/capsule_616), not a
  // pixelated 120px capsule.
  const art = await getStoreArt(appId)
  const hashed = [art?.header_image, art?.capsule_image,
                  ...(Array.isArray(extraUrls) ? extraUrls : [])].filter(Boolean)
  for (const url of hashed) {
    try {
      await downloadFile(url, destPath)
      shrinkCover(destPath)
      logger.info(`Banner downloaded for ${appId} from ${url}`)
      return destPath
    } catch { /* try next */ }
  }
  if (!_viaParent) {
    const parent = await parentArtAppId(appId)
    if (parent) return downloadBanner(parent, gameId, [], true)
  }
  throw new Error(`No banner found for appId ${appId}`)
}

// When no downloadable banner exists (unreleased/demo titles whose appid-path
// CDN art 404s), store the best remote URL as banner_url so the card still
// shows art — the UI already prefers local files and falls back to banner_url.
async function storeRemoteFallback(gameId, appId) {
  try {
    const url = await resolveBannerUrl(appId)
    if (url) {
      require('../db/database').getDb()
        .prepare('UPDATE games SET banner_url = ? WHERE id = ?').run(url, gameId)
      logger.info(`Stored remote banner fallback for game ${gameId}`)
      return url
    }
  } catch (e) {
    logger.warn(`Remote banner fallback failed for game ${gameId}`, { message: e.message })
  }
  return null
}

async function refreshGameData(gameId) {
  const { getDb } = require('../db/database')
  const settingsQ = require('../db/queries/settings')
  const achievementsQ = require('../db/queries/achievements')

  const game = getDb().prepare('SELECT * FROM games WHERE id = ?').get(gameId)
  if (!game?.steam_app_id) return null

  // No API key is not a failure: the banner, hero and genre work below never
  // needed one, and throwing here used to abort all of it (plus the caller's
  // unlock import) for keyless users. The schema itself is left to
  // ensureSchema, which owns the keyless ladder (owned-game XML first, global
  // endpoints second) and never overwrites richer existing metadata with it.
  const apiKey = settingsQ.getSetting('steam_api_key')

  const [schema, pcts] = await Promise.all([
    apiKey ? getSchemaForGame(game.steam_app_id, apiKey) : Promise.resolve([]),
    getGlobalAchievementPercentages(game.steam_app_id),
  ])

  const achievements = schema.map(a => ({
    steam_api_name: a.name,
    display_name: a.displayName || a.name,
    description: a.description || null,
    icon_url: a.icon || null,
    icon_locked_url: a.icongray || null,
    global_unlock_percent: pcts[a.name] ?? null,
    is_hidden: a.hidden === 1 ? 1 : 0,
  }))

  if (achievements.length > 0) {
    achievementsQ.bulkUpsertAchievements(gameId, achievements)
  }

  // Portrait banner (library card) and hero (the game page), only when the game has none. This
  // runs every time a Steam game's page opens, and it wrote Steam's art over a cover the maker had
  // picked ("sometimes it goes back to the old one"). Refresh images (refreshBanners) still
  // replaces them on purpose.
  const haveFile = (p) => { try { return !!p && fs.statSync(p).size > 0 } catch { return false } }
  if (!haveFile(game.banner_local_path)) {
    try {
      const bannerPath = await downloadBanner(game.steam_app_id, gameId)
      getDb().prepare('UPDATE games SET banner_local_path = ? WHERE id = ?').run(bannerPath, gameId)
    } catch (e) {
      logger.warn(`Banner download failed for game ${gameId}`, { message: e.message })
      await storeRemoteFallback(gameId, game.steam_app_id)
    }
  }

  // Hero banner (wide landscape, used in GameDetail)
  if (!haveFile(game.hero_local_path)) {
    try {
      await downloadHero(game.steam_app_id, gameId)
      logger.info(`Hero banner downloaded for game ${gameId}`)
    } catch (e) {
      logger.warn(`Hero banner download failed for game ${gameId}`, { message: e.message })
    }
  }

  // Steam store genres (auto-grouping) — refresh fills them for older rows too.
  try {
    const art = await getStoreArt(game.steam_app_id)
    if (art?.genres?.length) {
      getDb().prepare('UPDATE games SET genres = ? WHERE id = ?').run(JSON.stringify(art.genres), gameId)
    }
  } catch (e) {
    logger.warn(`Genre fetch failed for game ${gameId}`, { message: e.message })
  }

  logger.info(`Refreshed game ${gameId}: ${achievements.length} achievements`)
  return { achievementCount: achievements.length }
}

// Downloads only portrait + hero banners for a game (no achievements).
// Used by "Refresh Images" to update GameDetail hero and Library card portrait.
async function refreshBanners(gameId) {
  const { getDb } = require('../db/database')
  const game = getDb().prepare('SELECT * FROM games WHERE id = ?').get(gameId)
  if (!game?.steam_app_id) return

  // Portrait banner (library card)
  try {
    const bannerPath = await downloadBanner(game.steam_app_id, gameId)
    getDb().prepare('UPDATE games SET banner_local_path = ? WHERE id = ?').run(bannerPath, gameId)
  } catch (e) {
    logger.warn(`Portrait banner failed for game ${gameId}`, { message: e.message })
    await storeRemoteFallback(gameId, game.steam_app_id)
  }

  // Hero banner (game detail page wide banner)
  try {
    await downloadHero(game.steam_app_id, gameId)
  } catch (e) {
    logger.warn(`Hero banner failed for game ${gameId}`, { message: e.message })
  }

  // The file path is unchanged, so without a new revision the renderer keeps
  // showing the browser-cached image and the refresh looks like it did nothing.
  try {
    getDb().prepare('UPDATE games SET banner_rev = COALESCE(banner_rev, 0) + 1 WHERE id = ?').run(gameId)
  } catch (_) {}
}

// Returns { unlocks: [...], error: 'private' | 'no_stats' | string | null }
// We surface the failure reason because the user needs to know why nothing
// synced — Steam silently returning "not public" is the #1 confusing case.
async function getPlayerAchievements(appId, apiKey, steamId) {
  try {
    const data = await getJSON(
      'https://api.steampowered.com/ISteamUserStats/GetPlayerAchievements/v1/',
      { key: apiKey, steamid: steamId, appid: appId, l: 'english' }
    )
    noteKey(apiKey, false)
    const stats = data?.playerstats
    if (!stats) return { unlocks: [], error: 'no_response' }
    if (stats.success === false) {
      const msg = (stats.error || '').toLowerCase()
      if (msg.includes('not public') || msg.includes('private')) return { unlocks: [], error: 'private' }
      if (msg.includes('requested app has no stats')) return { unlocks: [], error: 'no_stats_for_game' }
      return { unlocks: [], error: stats.error || 'steam_error' }
    }
    const list = stats.achievements ?? []
    const unlocks = list
      .filter(a => a.achieved === 1)
      .map(a => ({ name: a.apiname, unlocktime: a.unlocktime || 0 }))
    return { unlocks, error: null }
  } catch (e) {
    const status = e.response?.status
    // 401, or a 403 HTML page about the key= parameter, means the API key itself
    // was rejected — telling the user to change privacy settings would be wrong.
    // Any other 403 is Steam refusing a private profile's data.
    if (status === 401 || status === 403) {
      if (keyRefused(status, e.response?.data)) { noteKey(apiKey, true); return { unlocks: [], error: 'invalid_key' } }
      return { unlocks: [], error: 'private' }
    }
    // 400 = this app has no achievement stats at all (unreleased / non-achievement
    // game). That's expected, not a real failure — report it cleanly.
    if (status === 400) return { unlocks: [], error: 'no_stats_for_game' }
    logger.warn('getPlayerAchievements failed', { message: e.message, appId })
    return { unlocks: [], error: e.message || 'network_error' }
  }
}

// Pure: the profile page's XML -> 'public', 'private' (also friends only), or null.
function privacyFromProfileXml(body) {
  const state = String(body || '').match(/<privacyState>\s*(?:<!\[CDATA\[)?\s*(\w+)/i)?.[1]?.toLowerCase()
  if (!state) return null
  return state === 'public' ? 'public' : 'private'
}

// Pure: GetOwnedGames. With Game details private Steam answers an empty response, and a
// public account with no games still has game_count: 0.
function privacyFromOwnedGames(data) {
  const r = data?.response
  if (!r || typeof r !== 'object') return null
  return r.game_count != null ? 'public' : 'private'
}

// Is this account's data open? Asks Steam about the account itself. A game's answer can't
// tell: "Profile is not public" also means "this game isn't on this account". Returns
// 'public', 'private', or null when Steam gave no clear answer. An empty wishlist proves
// nothing, because a private one looks the same.
async function accountPrivacy(steamId, apiKey) {
  if (!steamId) return null
  try {
    const page = await getAxios().get(`https://steamcommunity.com/profiles/${steamId}/`, {
      params: { xml: 1 }, timeout: 15000, responseType: 'text', transformResponse: [x => x],
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    })
    if (privacyFromProfileXml(page.data) === 'private') return 'private'
  } catch {}
  if (apiKey) {
    try {
      const verdict = privacyFromOwnedGames(await getJSON('https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/', { key: apiKey, steamid: steamId }))
      if (verdict) return verdict
    } catch {}
  }
  try { if ((await getWishlist(steamId)).length > 0) return 'public' } catch {}
  return null
}

// Returns the Steam profile (persona name, avatar, profile URL) for a Steam ID.
// Used in Settings so the user can visually confirm they entered the right ID.
async function getPlayerSummary(apiKey, steamId) {
  if (!apiKey || !steamId) return null
  try {
    const data = await getJSON(
      'https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v0002/',
      { key: apiKey, steamids: steamId }
    )
    noteKey(apiKey, false)
    const player = data?.response?.players?.[0]
    if (!player) return null
    return {
      steam_id: player.steamid,
      persona_name: player.personaname,
      avatar: player.avatarmedium || player.avatar,
      avatar_full: player.avatarfull,
      profile_url: player.profileurl,
      country: player.loccountrycode || null,
    }
  } catch (e) {
    logger.warn('getPlayerSummary failed', { message: e.message })
    if (keyRefused(e.response?.status, e.response?.data)) noteKey(apiKey, true)
    return null
  }
}

// Returns the user's owned Steam games (requires profile to be public).
// The user's Steam wishlist: no key needed. An empty list and a private one look
// the same from here. Each item: { appid, added (ms), priority }
async function getWishlist(steamId) {
  const data = await getJSON('https://api.steampowered.com/IWishlistService/GetWishlist/v1/', { steamid: steamId })
  return (data?.response?.items || [])
    .map(i => ({ appid: Number(i.appid), added: i.date_added ? i.date_added * 1000 : null, priority: i.priority ?? 0 }))
    .filter(i => i.appid > 0)
}

// Each item: { appid, name, playtime_forever, img_icon_url }
async function getOwnedGames(apiKey, steamId) {
  if (!apiKey || !steamId) return []
  try {
    const data = await getJSON(
      'https://api.steampowered.com/IPlayerService/GetOwnedGames/v0001/',
      { key: apiKey, steamid: steamId, include_appinfo: 1, include_played_free_games: 1, format: 'json' }
    )
    noteKey(apiKey, false)
    return data?.response?.games ?? []
  } catch (e) {
    logger.warn('getOwnedGames failed', { message: e.message })
    if (keyRefused(e.response?.status, e.response?.data)) noteKey(apiKey, true)
    return []
  }
}

// ── Keyless achievements (community XML feed) ────────────────────────────────
// Public Steam profiles expose per-game achievements at
//   steamcommunity.com/profiles/<id64>/stats/<appid>/achievements?xml=1
// with names, descriptions, icons AND unlock state — no API key needed. This
// powers zero-setup sync; the API key remains an optional upgrade (works for
// private profiles). Cached 60s per (appId, steamId) so one sync's unlock +
// schema reads cost a single HTTP call. KoZo stores SteamID64 only, so the
// /profiles/ URL form is always correct (never build /id/<vanity> URLs).
const _xmlCache = new Map()   // `${appId}:${steamId}` -> { at, result }

async function getPlayerAchievementsXml(appId, steamId) {
  const key = `${appId}:${steamId}`
  const hit = _xmlCache.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.result

  let result
  try {
    const axios = getAxios()
    const res = await axios.get(
      `https://steamcommunity.com/profiles/${steamId}/stats/${appId}/achievements/`,
      {
        params: { xml: 1, l: 'english' },
        timeout: 30000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        responseType: 'text',
        transformResponse: [x => x],
      }
    )
    const body = String(res.data || '')
    if (/<error>/i.test(body)) {
      const msg = body.match(/<error>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?<\/error>/i)?.[1] || ''
      result = { error: /private|permission/i.test(msg) ? 'private_profile' : 'profile_not_found', detail: msg }
    } else if (!/<playerstats/i.test(body)) {
      result = { error: 'profile_not_found' }
    } else {
      const unlocks = []
      const schema = []
      for (const m of body.matchAll(/<achievement([^>]*)>([\s\S]*?)<\/achievement>/gi)) {
        const attrs = m[1], inner = m[2]
        const pick = (tag) =>
          inner.match(new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`, 'i'))?.[1]?.trim() || ''
        const apiname = pick('apiname')
        if (!apiname) continue
        schema.push({
          name: apiname,
          displayName: pick('name'),
          description: pick('description'),
          icon: pick('iconClosed') || null,
          icongray: pick('iconOpen') || null,
          hidden: 0,
        })
        if (/closed="1"/i.test(attrs)) {
          unlocks.push({ name: apiname, unlocktime: parseInt(pick('unlockTimestamp') || '0', 10) })
        }
      }
      // A valid playerstats with zero achievements = game has stats but no
      // achievements for this user — not a privacy error.
      result = schema.length ? { unlocks, schema, error: null } : { error: 'no_stats' }
    }
  } catch (e) {
    logger.warn(`getPlayerAchievementsXml failed for ${appId}`, { message: e.message })
    result = { error: e.message || 'network_error' }
  }
  capSet(_xmlCache, key, { at: Date.now(), result }, 200)
  return result
}

// Silently fills in missing genres for any games/game_list rows that predate
// the genres column, don't have one cached, or came in through an App-Data
// Backup restore. Fire-and-forget — no UI surface, just runs and lets
// game:updated pick up the result whenever it lands. Throttled/backed-off
// since the Steam Store appdetails endpoint rate-limits hard.
let _genreBackfillRunning = false
let _genreRetries = 0
async function runGenreBackfill() {
  if (_genreBackfillRunning) return { updated: 0, remaining: 0, skipped: true }
  _genreBackfillRunning = true
  try {
    const { getDb } = require('../db/database')
    const db = getDb()
    // '[]' rows count as missing too — an empty fetch result must not park a
    // game outside the backfill forever.
    const targets = [
      ...db.prepare("SELECT id, steam_app_id, 'games' AS tbl FROM games WHERE steam_app_id IS NOT NULL AND (genres IS NULL OR genres = '[]')").all(),
      ...db.prepare("SELECT id, steam_app_id, 'game_list' AS tbl FROM game_list WHERE steam_app_id IS NOT NULL AND (genres IS NULL OR genres = '[]' OR (status = 'upcoming' AND release_date IS NULL))").all(),
    ]
    let updated = 0, failures = 0
    for (const row of targets) {
      try {
        const art = await getStoreArt(row.steam_app_id)
        if (art?.genres?.length) {
          db.prepare(`UPDATE ${row.tbl} SET genres = ? WHERE id = ?`).run(JSON.stringify(art.genres), row.id)
          updated++
          failures = 0
        } else if (art === null) {
          failures++
        }
        // Release dates ride along on the same store fetch (Upcoming tab).
        if (row.tbl === 'game_list' && art?.release_date) {
          db.prepare('UPDATE game_list SET release_date = ? WHERE id = ? AND release_date IS NULL').run(art.release_date, row.id)
        }
      } catch (e) {
        logger.warn(`runGenreBackfill failed for ${row.steam_app_id}`, { message: e.message })
        failures++
      }
      if (failures >= 8) break   // likely rate-limited — stop hammering
      await new Promise(r => setTimeout(r, 700 + failures * 300))
    }
    if (updated > 0) {
      try {
        const { BrowserWindow } = require('electron')
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('game:updated', null)
        }
      } catch { /* no windows yet */ }
    }
    const remaining = targets.length - updated
    // Self-heal: a rate-limited/aborted pass re-arms itself instead of waiting
    // for the next app launch. Caps at 5 retries per session.
    if (remaining > 0 && _genreRetries < 5) {
      _genreRetries++
      logger.info(`runGenreBackfill: ${remaining} still missing — retry ${_genreRetries}/5 in 10 min`)
      const t = setTimeout(() => runGenreBackfill().catch(() => {}), 10 * 60 * 1000)
      t.unref?.()
    } else if (remaining === 0) {
      _genreRetries = 0
    }
    return { updated, remaining }
  } finally {
    _genreBackfillRunning = false
  }
}

// ── Popular upcoming releases (the Upcoming → Steam calendar tab) ───────────
// Two Steam store-search feeds, 50 per page:
//   soon     — "popular coming soon": the most-followed games out in the next weeks
//   wishlist — "popular wishlist": the most-wishlisted upcoming games, months out
// A date-sorted feed is useless here (thousands of tiny games per day). Each
// page is cached for 6h — the calendar pages through them lazily.
const COMING_SOON_FEEDS = { soon: 'popularcomingsoon', wishlist: 'popularwishlist' }
const COMING_SOON_TTL_MS = 6 * 60 * 60 * 1000
const COMING_SOON_PAGE = 50
const comingSoonCache = new Map()   // `${feed}:${page}` → { at, items, total }

// The feeds and store records live on disk too (userData/upcoming-cache.json), so
// Upcoming opens at once after a restart. Anything up to a week old is shown
// straight away and refreshed in the background; older is thrown away.
const UPCOMING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
let upcomingDiskLoaded = false
let upcomingSaveTimer = null
let upcomingSavePending = false   // a write is waiting (it may wait for a game to end): the caches stay
function upcomingFile() { return path.join(require('electron').app.getPath('userData'), 'upcoming-cache.json') }
function useUpcomingText(text) {
  try {
    const d = JSON.parse(text)
    const fresh = (e) => e && Date.now() - e.at < UPCOMING_MAX_AGE_MS
    for (const [k, v] of Object.entries(d.feeds || {})) if (fresh(v)) comingSoonCache.set(k, v)
    for (const [k, v] of Object.entries(d.assets || {})) if (fresh(v)) assetCache.set(Number(k), v)
  } catch {}
}
function loadUpcomingDisk() {
  if (upcomingDiskLoaded) return
  upcomingDiskLoaded = true
  try { useUpcomingText(fs.readFileSync(upcomingFile(), 'utf8')) } catch {}
}
// The same without waiting on the disk: upcomingWarm read it (1.5 MB) on the main process
// at every start, 0.4 to 1.1 s in the maker's logs (issue #55).
async function loadUpcomingDiskAsync() {
  if (upcomingDiskLoaded) return
  const text = await fs.promises.readFile(upcomingFile(), 'utf8').catch(() => null)
  if (upcomingDiskLoaded) return
  upcomingDiskLoaded = true
  if (text) useUpcomingText(text)
}
function saveUpcomingSoon() {
  clearTimeout(upcomingSaveTimer)
  upcomingSavePending = true
  upcomingSaveTimer = setTimeout(() => {
    upcomingSaveTimer = null
    const write = () => {
      const file = upcomingFile()
      const json = JSON.stringify({ feeds: Object.fromEntries(comingSoonCache), assets: Object.fromEntries(assetCache) })
      fs.promises.writeFile(`${file}.tmp`, json)
        .then(() => fs.promises.rename(`${file}.tmp`, file))
        .catch(e => logger.warn('upcoming cache not saved', { message: e.message }))
        .finally(() => { if (!upcomingSaveTimer) upcomingSavePending = false })
    }
    try { require('./processWatcher').runWhenIdle('upcomingCacheSave', write) } catch { write() }
  }, 5000)
  upcomingSaveTimer.unref?.()
}

// Upcoming's first pages (SteamCalendar's START_PAGES), its covers and the picks,
// fetched in the quiet after launch so the first visit has nothing to wait for.
// Costs nothing while the cache is fresh.
// Steam's store index (keyless): the query Steam's own store uses for its lists. The Upcoming
// calendar asks it for every game with a release date in a span (services/steamCalendar.js).
async function queryStore(input) {
  return getJSON('https://api.steampowered.com/IStoreQueryService/Query/v1/', { input_json: JSON.stringify(input) })
}

async function warmUpcoming() {
  await Promise.all([loadUpcomingDiskAsync(), loadPicksDiskAsync()])
  require('./steamCalendar').warm()
  const pages = [['soon', 0], ['soon', 1], ['wishlist', 0], ['wishlist', 1], ['wishlist', 2]]
  const results = await Promise.all(pages.map(([f, p]) => getComingSoon(f, p).catch(() => null)))
  await getAppAssets(results.flatMap(r => (r?.items || []).map(g => g.appid)), { allowStale: true })
  await getPicks()
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
}

// One <a class="search_result_row"> per game: appid, title, release text, capsule.
function parseComingSoonHtml(html) {
  const items = []
  for (const chunk of String(html || '').split(/<a\s+href="/).slice(1)) {
    const appid = Number((chunk.match(/data-ds-appid="(\d+)"/) || [])[1])
    if (!appid) continue   // bundles/packages carry no single appid
    const name = decodeEntities((chunk.match(/<span class="title">([\s\S]*?)<\/span>/) || [])[1]).trim()
    const release = decodeEntities((chunk.match(/search_released[^>]*>([\s\S]*?)<\/div>/) || [])[1]).replace(/\s+/g, ' ').trim()
    const capsule = (chunk.match(/<img src="([^"]+)"/) || [])[1] || null
    const price = decodeEntities((chunk.match(/discount_final_price[^>]*>([^<]*)</) || [])[1]).trim() || null
    const prepurchase = /prepurchase_tag/.test(chunk)
    if (name) items.push({ appid, name, release: release || null, capsule, price, prepurchase })
  }
  return items
}

const comingSoonRuns = new Map()   // key → the request in flight, so a page is only asked for once
function fetchComingSoon(key, filter, p, cc = 'US') {
  if (comingSoonRuns.has(key)) return comingSoonRuns.get(key)
  const run = getAxios().get('https://store.steampowered.com/search/results/', {
    params: { filter, infinite: 1, start: p * COMING_SOON_PAGE, count: COMING_SOON_PAGE, cc: cc.toLowerCase(), l: 'english', category1: 998 },
    timeout: 15000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  }).then((res) => {
    const entry = { at: Date.now(), items: parseComingSoonHtml(res.data?.results_html), total: Number(res.data?.total_count) || 0 }
    // A failed parse (Steam changed the page) must not wipe a good cached page.
    if (entry.items.length || !comingSoonCache.has(key)) capSet(comingSoonCache, key, entry, 100)
    saveUpcomingSoon()
    return entry
  }).finally(() => { comingSoonRuns.delete(key) })
  comingSoonRuns.set(key, run)
  return run
}

async function getComingSoon(feed = 'soon', page = 0) {
  loadUpcomingDisk()
  const filter = COMING_SOON_FEEDS[feed] || COMING_SOON_FEEDS.soon
  const p = Math.max(0, Math.floor(Number(page) || 0))
  // Prices on Upcoming's cards are the country Steam sells to here, like Discounts (they were the
  // US's: cc 'us'), so the answers are kept per country.
  const cc = (await storeCc()) || 'US'
  const key = `${filter}:${p}:${cc}`
  const answer = (e) => ({ items: e.items, total: e.total, page: p, pageSize: COMING_SOON_PAGE })
  const hit = comingSoonCache.get(key)
  if (hit && Date.now() - hit.at < UPCOMING_MAX_AGE_MS) {
    if (Date.now() - hit.at >= COMING_SOON_TTL_MS) fetchComingSoon(key, filter, p, cc).catch(e => logger.debug('getComingSoon refresh failed', { message: e.message }))
    return answer(hit)
  }
  return answer(await fetchComingSoon(key, filter, p, cc))
}

// In the tray (lib/trayMemory.js): what only the window's pages use. The disk-backed ones are
// read again from their files on the next visit; the rest is asked of Steam again.
function dropMemory() {
  if (!upcomingSavePending) { comingSoonCache.clear(); assetCache.clear(); upcomingDiskLoaded = false }
  picksCache = null; moreLikeCache.clear(); picksDiskLoaded = false
  for (const m of [reviewsCache, genreCache, factsCache, similarCache]) m.clear()
  return true
}

module.exports = {
  dropMemory,
  accountPrivacy, privacyFromProfileXml, privacyFromOwnedGames,
  warmUpcoming,
  shrinkCover, getTasteProfile, clearTasteProfile, getPicks, scorePicks, pickSources, moreLikeComingSoon, getReviews,
  getBannersDir, downloadFile,
  getAppAssets, downloadHero, currentHero, samePicture, similarGames, similarMore, scoreSimilar, baseName, getGameFacts, getTagNames, assetUrl,
  parseMoreLike, strongTags, similarQueries, gamesByGenre, genreGames, storeGet, SEARCH_SKIP, queryStore, ASSET_BASE,
  getComingSoon, parseComingSoonHtml,
  testApiKey, searchGames, findAppByName, parentArtAppId, refreshGameData, refreshBanners, downloadBanner,
  getStoreArt, getStoreDetails, resolveBannerUrl, runGenreBackfill, storeRemoteFallback,
  getSchemaForGame, getSchemaKeyless, schemaFromPublicList, getGlobalAchievementPercentages, getPlayerAchievements, getPlayerAchievementsXml,
  getPlayerSummary, getOwnedGames, getWishlist, keyRefused, noteKey,
}
