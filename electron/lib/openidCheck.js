'use strict'
// Checks on a Steam OpenID 2.0 sign-in, shared by KoZo's own "Sign in with Steam"
// (services/steamOpenId.js) and KoZo's phone service (cloud/src/api.js), so both trust
// exactly the same answers. Pure: no network, no Electron; the caller asks Steam
// (check_authentication) and passes in what Steam said.

const STEAM_OP = 'https://steamcommunity.com/openid/login'
const NONCE_MAX_AGE_MS = 5 * 60 * 1000

// Steam's nonce is "<ISO8601 timestamp><random>"; reject stale ones. The age is
// measured on Steam's own clock (the Date header of its check_authentication
// reply), not this PC's: with the PC clock a few hours off, every genuine
// sign-in used to fail here, which only looked like "needs the Steam app".
function nonceIsFresh(nonce, steamDateHeader, localNow = Date.now()) {
  const nonceTs = Date.parse(String(nonce || '').slice(0, 20))
  if (!Number.isFinite(nonceTs)) return false
  const steamNow = Date.parse(steamDateHeader)
  return Math.abs((Number.isFinite(steamNow) ? steamNow : localNow) - nonceTs) < NONCE_MAX_AGE_MS
}

// The SteamID64 Steam claims, or null.
function claimedSteamId(params) {
  return (params.get('openid.claimed_id') || '').match(/\/openid\/id\/(7656\d{13})$/)?.[1] || null
}

// Where to send the user to sign in.
function loginUrl(returnTo, realm) {
  const q = new URLSearchParams({
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.mode': 'checkid_setup',
    'openid.return_to': returnTo,
    'openid.realm': realm,
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
  })
  return `${STEAM_OP}?${q.toString()}`
}

// The body to POST to Steam to ask whether it really signed this answer.
function checkAuthBody(params) {
  const body = new URLSearchParams()
  for (const [k, v] of params) body.set(k, v)
  body.set('openid.mode', 'check_authentication')
  return body.toString()
}

// Steam's reply to check_authentication says "is_valid:true".
function signatureValid(replyText) { return /is_valid\s*:\s*true/i.test(String(replyText || '')) }

// A valid signature only proves Steam signed SOMETHING, not that it signed this login,
// for this app, or the fields we actually read. Without these checks a signed assertion
// captured from anywhere could be replayed at a callback to sign in as someone else.
function verifyAssertion(params, { signatureOk, returnTo, steamDate, now = Date.now() } = {}) {
  const steamId = claimedSteamId(params)
  const signed = new Set((params.get('openid.signed') || '').split(','))
  const checks = {
    mode: params.get('openid.mode') === 'id_res',
    signatureOk: !!signatureOk,
    signsWhatWeRead: ['claimed_id', 'identity', 'return_to', 'op_endpoint', 'response_nonce'].every(f => signed.has(f)),
    returnToOk: !!returnTo && params.get('openid.return_to') === returnTo,
    endpointOk: params.get('openid.op_endpoint') === STEAM_OP,
    nonceOk: nonceIsFresh(params.get('openid.response_nonce'), steamDate, now),
    steamId: !!steamId,
  }
  const ok = Object.values(checks).every(Boolean)
  return { ok, steamId: ok ? steamId : null, checks }
}

module.exports = { STEAM_OP, NONCE_MAX_AGE_MS, nonceIsFresh, claimedSteamId, loginUrl, checkAuthBody, signatureValid, verifyAssertion }
