// Steam, asked by KoZo's phone service for the phone. A phone's browser can't ask Steam's
// store directly (Steam sends no CORS headers), so the service asks and keeps the answer
// a while. Keyless endpoints only, the same ones KoZo on the PC uses
// (electron/services/steamApi.js searchGames, getAppAssets; getStoreDetails).

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const ASSET_BASE = 'https://shared.akamai.steamstatic.com/store_item_assets/'

// Cloudflare's edge cache when there is one (not in tests).
async function cached(key, ttlSec, make) {
  const cache = globalThis.caches?.default
  const req = new Request(`https://kozo-cache.invalid/${encodeURIComponent(key)}`)
  if (cache) {
    const hit = await cache.match(req)
    if (hit) return hit.json()
  }
  const data = await make()
  if (cache && data != null) {
    await cache.put(req, new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttlSec}` } }))
  }
  return data
}

async function getJSON(url) {
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } })
  if (!r.ok) throw new Error(`Steam answered ${r.status}`)
  return r.json()
}

export function extractAppId(logoUrl) {
  const m = String(logoUrl || '').match(/steam\/apps\/(\d+)\//)
  return m ? Number(m[1]) : null
}

// Steam's store search, games only (category1=998), like KoZo's Add Game search.
export function searchItems(items) {
  return (items || [])
    .map(item => {
      const id = extractAppId(item.logo)
      return {
        steam_app_id: id,
        name: item.name,
        header_image: id ? `https://cdn.akamai.steamstatic.com/steam/apps/${id}/header.jpg` : null,
        capsule: item.logo ? item.logo.replace(/capsule_sm_120\.jpg/i, 'capsule_231x87.jpg') : null,
      }
    })
    .filter(g => g.steam_app_id != null)
    .slice(0, 20)
}

export async function search(query) {
  const term = String(query || '').trim().slice(0, 80)
  if (term.length < 2) return []
  return cached(`search:${term.toLowerCase()}`, 3600, async () => {
    const url = `https://store.steampowered.com/search/results/?term=${encodeURIComponent(term)}&json=1&count=20&category1=998`
    // Steam sometimes answers with no items for a search that has 25 a moment later.
    let items = (await getJSON(url))?.items || []
    if (!items.length) items = (await getJSON(url))?.items || []
    return searchItems(items)
  })
}

// A game's store page facts and its price in the country asked for.
export function detailsOf(id, d) {
  if (!d) return null
  const p = d.price_overview
  return {
    steam_app_id: id,
    name: d.name,
    type: d.type,
    description: d.short_description || '',
    header_image: d.header_image || null,
    capsule: d.capsule_image || null,
    genres: (d.genres || []).map(g => g.description).filter(Boolean),
    release: d.release_date ? { soon: !!d.release_date.coming_soon, text: d.release_date.date || '' } : null,
    developers: d.developers || [],
    publishers: d.publishers || [],
    free: !!d.is_free,
    price: p ? { final: p.final, initial: p.initial, pct: p.discount_percent || 0, finalText: p.final_formatted, initialText: p.initial_formatted, currency: p.currency } : null,
    screenshots: (d.screenshots || []).slice(0, 6).map(s => s.path_thumbnail).filter(Boolean),
  }
}

export async function details(appid, cc) {
  const id = Number(appid)
  if (!(id > 0)) return null
  const country = /^[A-Za-z]{2}$/.test(String(cc || '')) ? String(cc).toUpperCase() : 'US'
  return cached(`app:${id}:${country}`, 6 * 3600, async () => {
    const data = await getJSON(`https://store.steampowered.com/api/appdetails?appids=${id}&cc=${country}&l=english`)
    const entry = data?.[id]
    return entry?.success ? detailsOf(id, entry.data) : null
  })
}

function assetUrl(a, ...keys) {
  if (!a?.asset_url_format) return null
  for (const k of keys) if (a[k]) return ASSET_BASE + a.asset_url_format.replace('${FILENAME}', a[k])
  return null
}

// A game's art (Steam's normal sizes), as KoZo's getAppAssets reads it.
export function assetsOf(item) {
  const a = item?.assets
  return {
    portrait: assetUrl(a, 'library_capsule', 'library_capsule_2x'),
    hero: assetUrl(a, 'library_hero', 'library_hero_2x'),
    header: assetUrl(a, 'header', 'header_2x'),
    capsule: assetUrl(a, 'main_capsule', 'main_capsule_2x'),
    name: item?.name || null,
  }
}

export async function assets(ids) {
  const list = [...new Set((ids || []).map(Number).filter(n => Number.isFinite(n) && n > 0))].slice(0, 50)
  if (!list.length) return {}
  return cached(`assets:${list.join(',')}`, 24 * 3600, async () => {
    const input = {
      ids: list.map(appid => ({ appid })),
      context: { language: 'english', country_code: 'US' },
      data_request: { include_assets: true },
    }
    const data = await getJSON(`https://api.steampowered.com/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`)
    const out = {}
    for (const item of data?.response?.store_items || []) out[item.appid] = assetsOf(item)
    return out
  })
}
