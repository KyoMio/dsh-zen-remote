'use strict'

const { createHash, randomBytes } = require('node:crypto')
const http = require('node:http')
const { sleep } = require('./wait.cjs')

const GRACE_WINDOW_MS = 30_000

function randomToken() {
  return randomBytes(32).toString('base64url')
}

function hashRefreshToken(token) {
  return createHash('sha256').update(String(token)).digest('hex')
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendGatewayJson(res, status, body) {
  const bytes = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
  res.end(bytes)
}

/**
 * Starts a configurable local HTTP mock OAuth gateway implementing:
 * - POST /api/v1/oauth/token (refresh token rotation, 30s grace window, reuse detection, fault injection)
 * - POST /api/v1/oauth/revoke & /api/v1/oauth/cancel
 * - Bearer-authenticated routes: /api/v1/oauth/networks, /api/v1/oauth/profile,
 *   /api/v1/oauth/networks/0123456789abcdef/permit, /api/v1/oauth/networks/0123456789abcdef/relays
 * - Optional `options.onRequest(req, res, ctx)` hook for extra routes (e.g. `/lan-gate/vapid-subject`).
 */
async function startMockOAuthGateway(options = {}) {
  const initialAccessToken = options.accessToken ?? randomToken()
  const initialRefreshToken = options.refreshToken ?? randomToken()
  const state = {
    mode: options.mode ?? 'ok',
    refreshDelayMs: options.refreshDelayMs ?? 0,
    businessDelayMs: options.businessDelayMs ?? 0,
    now: options.now ?? (() => Date.now()),
    grantId: options.grantId ?? randomBytes(8).toString('hex'),
    responseGrantId: options.responseGrantId,
    expiresIn: options.expiresIn ?? 1800,
    refreshExpiresIn: options.refreshExpiresIn ?? 30 * 24 * 60 * 60,
    accessToken: initialAccessToken,
    refreshToken: initialRefreshToken,
    acceptAccess: options.acceptInitialAccess ?? true,
    profileEmail: options.profileEmail ?? 'user@example.com',
    requireAuthOnProfile: options.requireAuthOnProfile ?? true,
    grace: undefined,
    seenRefreshHashes: new Set(),
    familyRevoked: false,
    reuseDetected: false,
    refreshRequests: [],
    revokeRequests: [],
    networksRequests: [],
    profileRequests: [],
    permitRequests: [],
    rotations: 0,
    ...(options.extraState ?? {}),
  }
  const acceptedAccess = new Set(state.acceptAccess ? [state.accessToken] : [])

  const rotate = () => {
    const previousRefresh = state.refreshToken
    const nextAccess = randomToken()
    const nextRefresh = randomToken()
    state.accessToken = nextAccess
    state.refreshToken = nextRefresh
    const previousHash = hashRefreshToken(previousRefresh)
    state.seenRefreshHashes.add(previousHash)
    state.grace = {
      hash: previousHash,
      pair: { access: nextAccess, refresh: nextRefresh },
      graceExpiresAt: state.now() + GRACE_WINDOW_MS,
      consumed: false,
    }
    acceptedAccess.clear()
    acceptedAccess.add(nextAccess)
    state.rotations += 1
    return state.grace.pair
  }

  const authorize = (req) => {
    if (state.familyRevoked) return false
    const auth = String(req.headers.authorization ?? '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (token === '' || !acceptedAccess.has(token)) return false
    if (state.grace !== undefined && state.grace.pair.access === token) state.grace.consumed = true
    return true
  }

  const respondBusiness = async (res, status, payload) => {
    if (state.businessDelayMs > 0) await sleep(state.businessDelayMs)
    sendGatewayJson(res, status, payload)
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(String(req.url), 'http://127.0.0.1')
      const pathname = url.pathname
      const raw = await readJsonBody(req)
      let body = null
      if (raw !== '') {
        try { body = JSON.parse(raw) } catch { body = null }
      }

      if (typeof options.onRequest === 'function') {
        const handled = await options.onRequest(req, res, {
          pathname,
          body,
          state,
          sendJson: sendGatewayJson,
          authorize,
        })
        if (handled) return
      }

      if (pathname === '/api/v1/oauth/token' && req.method === 'POST') {
        const token = body?.refresh_token
        state.refreshRequests.push({ body, headers: req.headers, at: state.now() })
        if (state.mode === '503') {
          sendGatewayJson(res, 503, { ok: false, error: { code: 'gateway-unavailable' } })
          return
        }
        if (state.mode === '429') {
          sendGatewayJson(res, 429, { ok: false, error: { code: 'temporarily_unavailable' } })
          return
        }
        if (state.mode === 'invalid_grant' || state.mode === 'unauthorized_client' || state.mode === 'invalid_token') {
          const status = state.mode === 'invalid_grant' ? 400 : 401
          sendGatewayJson(res, status, { ok: false, error: { code: state.mode } })
          return
        }
        if (state.mode === 'drop') {
          req.socket.destroy()
          return
        }
        if (state.familyRevoked) {
          sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        let pair
        if (token === state.refreshToken) {
          pair = rotate()
        } else if (typeof token === 'string' && state.seenRefreshHashes.has(hashRefreshToken(token))) {
          if (
            state.grace !== undefined
            && state.grace.hash === hashRefreshToken(token)
            && !state.grace.consumed
            && state.now() <= state.grace.graceExpiresAt
          ) {
            pair = state.grace.pair
          } else {
            state.reuseDetected = true
            state.familyRevoked = true
            sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_grant' } })
            return
          }
        } else {
          sendGatewayJson(res, 400, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        if (state.mode === 'rotate_drop') {
          req.socket.destroy()
          return
        }
        if (state.refreshDelayMs > 0) await sleep(state.refreshDelayMs)
        sendGatewayJson(res, 200, {
          ok: true,
          data: {
            access_token: pair.access,
            token_type: 'Bearer',
            expires_in: state.expiresIn,
            refresh_token: pair.refresh,
            refresh_expires_in: state.refreshExpiresIn,
            grant_id: state.responseGrantId ?? state.grantId,
          },
        })
        return
      }
      if (pathname === '/api/v1/oauth/revoke' && req.method === 'POST') {
        state.revokeRequests.push({ body, headers: req.headers })
        sendGatewayJson(res, 200, { ok: true, data: null })
        return
      }
      if (pathname === '/api/v1/oauth/cancel' && req.method === 'POST') {
        sendGatewayJson(res, 200, { ok: true, data: null })
        return
      }
      if (pathname === '/api/v1/oauth/networks' && req.method === 'GET') {
        const authorized = authorize(req)
        state.networksRequests.push({ headers: req.headers, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] })
        return
      }
      if (pathname === '/api/v1/oauth/profile' && req.method === 'GET') {
        const authorized = state.requireAuthOnProfile ? authorize(req) : true
        state.profileRequests.push({ headers: req.headers, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: { email: state.profileEmail } })
        return
      }
      if (pathname === '/api/v1/oauth/networks/0123456789abcdef/permit' && req.method === 'POST') {
        const authorized = authorize(req)
        state.permitRequests.push({ headers: req.headers, body, authorized })
        if (!authorized) {
          await respondBusiness(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        await respondBusiness(res, 200, { ok: true, data: { permit: randomToken() } })
        return
      }
      if (pathname === '/api/v1/oauth/networks/0123456789abcdef/relays' && req.method === 'GET') {
        if (!authorize(req)) {
          sendGatewayJson(res, 401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        sendGatewayJson(res, 200, { ok: true, data: [] })
        return
      }
      sendGatewayJson(res, 404, { ok: false, error: { code: 'not_found' } })
    })().catch(() => { try { res.destroy() } catch {} })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const url = `http://127.0.0.1:${port}`
  return {
    state,
    port,
    initialAccessToken,
    initialRefreshToken,
    url,
    origin: url,
    setMode(mode) { state.mode = mode },
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

module.exports = {
  GRACE_WINDOW_MS,
  randomToken,
  hashRefreshToken,
  readJsonBody,
  sendGatewayJson,
  startMockOAuthGateway,
}
