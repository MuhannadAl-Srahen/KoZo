'use strict'

// "Sign in with Steam" — real browser sign-in via Steam's OpenID endpoint, no
// server and no API key needed. Flow:
//   1. Spin up a one-shot local HTTP listener on 127.0.0.1 (random port).
//   2. Open steamcommunity.com/openid/login in the default browser.
//   3. Steam redirects back to the local listener with the claimed SteamID64.
//   4. Verify the assertion with Steam (check_authentication) so a forged
//      redirect can't spoof an identity, then save the id + persona name.
// Used as the fallback/switch-account path — the primary path is still the
// silent loginusers.vdf auto-detect, which needs zero interaction at all.

const http = require('http')
const logger = require('../logger')

let _active = null   // { server, finish } of the in-flight sign-in, so a second click cancels it

function settingsQ() { return require('../db/queries/settings') }

// The checks on Steam's answer live in lib/openidCheck.js, shared with KoZo's phone service.
const { nonceIsFresh, claimedSteamId, loginUrl, checkAuthBody, signatureValid, verifyAssertion } = require('../lib/openidCheck')

async function fetchPersona(steamId) {
  try {
    const axios = require('../lib/axios')
    const res = await axios.get(`https://steamcommunity.com/profiles/${steamId}/?xml=1`, {
      timeout: 15000,
      responseType: 'text',
      transformResponse: [x => x],
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    })
    return String(res.data).match(/<steamID>\s*(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?\s*<\/steamID>/i)?.[1] || ''
  } catch { return '' }
}

function signIn() {
  if (_active) {
    // Settle the superseded attempt NOW: closing its server fires nothing its
    // promise listens for, so it would hang until its own 5-min timeout — and
    // that late finish() would then null out the NEW attempt's _active.
    const prev = _active
    _active = null
    try { prev.server.close() } catch {}
    prev.finish({ error: 'superseded' })
  }

  return new Promise((resolve) => {
    let settled = false
    let timer = null
    const attempt = {}
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (_active === attempt) _active = null   // never clobber a newer attempt
      resolve(result)
    }
    attempt.finish = finish

    const server = http.createServer(async (req, res) => {
      let valid = false
      let steamId = null
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return }
        const params = url.searchParams
        steamId = claimedSteamId(params)

        // Verify the assertion with Steam: never trust the redirect alone.
        if (steamId && params.get('openid.mode') === 'id_res') {
          const axios = require('../lib/axios')
          const check = await axios.post('https://steamcommunity.com/openid/login', checkAuthBody(params), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 15000,
          })
          const signatureOk = signatureValid(check.data)
          const v = verifyAssertion(params, { signatureOk, returnTo: attempt.returnTo, steamDate: check.headers?.date })
          valid = v.ok
          if (signatureOk && !valid) logger.warn('steamOpenId: assertion signed but rejected', v.checks)
        }
      } catch (e) {
        logger.warn('steamOpenId: callback failed', { message: e.message })
      }

      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><body style="margin:0;background:#0e0e1a;color:#ececf8;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh"><div style="text-align:center"><h2>${valid ? '✅ Signed in to KoZo' : '❌ Sign-in failed'}</h2><p style="color:#7878a0">${valid ? 'You can close this tab and return to KoZo.' : 'Return to KoZo and try again.'}</p></div></body></html>`)
      try { server.close() } catch {}

      if (valid && steamId) {
        // Signing in says "this account is mine": it counts fully from now on, and what was
        // known about the account connected before is forgotten (services/steamAccounts.js).
        const persona = await fetchPersona(steamId)
        try { require('./steamAccounts').useAccount(steamId, { persona }) } catch {
          settingsQ().setSetting('steam_user_id', steamId)
          if (persona) settingsQ().setSetting('steam_persona', persona)
        }
        logger.info(`steamOpenId: signed in as ${persona || steamId}`)
        finish({ steamId, personaName: persona })
      } else {
        finish({ error: 'verify_failed' })
      }
    })
    attempt.server = server

    server.on('error', (e) => {
      logger.warn('steamOpenId: local listener failed', { message: e.message })
      finish({ error: 'listener_failed' })
    })

    server.listen(0, '127.0.0.1', () => {
      // Superseded before it even bound — close it and stay out of _active.
      if (settled) { try { server.close() } catch {} ; return }
      _active = attempt
      const port = server.address().port
      const returnTo = `http://127.0.0.1:${port}/callback`
      // Remembered so the callback can require the assertion to have been
      // issued for THIS attempt's return_to, not merely signed by Steam.
      attempt.returnTo = returnTo
      require('electron').shell.openExternal(loginUrl(returnTo, `http://127.0.0.1:${port}`))
    })

    // Give up after 5 minutes if the user abandons the browser tab.
    timer = setTimeout(() => {
      try { server.close() } catch {}
      finish({ error: 'timeout' })
    }, 5 * 60 * 1000)
    timer.unref?.()
  })
}

module.exports = { signIn, nonceIsFresh }
