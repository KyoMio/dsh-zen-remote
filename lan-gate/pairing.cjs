'use strict'

const crypto = require('node:crypto')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // no 0/O/1/I/L

function createPairing(ctx) {
  function newPairingCode(role) {
    var bytes = crypto.randomBytes(8), code = ''
    for (var i = 0; i < 8; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
    var r = role === 'desktop-client' ? 'desktop-client' : 'web'
    var p = { code: code, expiresAt: Date.now() + ctx.pairCodeTtlMs, role: r }
    ctx.pairings[r] = p
    ctx.setPairing(p)
    return p
  }

  function pairLock(ip) {
    var f = ctx.pairFails.get(ip)
    return (f && f.lockedUntil && f.lockedUntil > Date.now()) ? f.lockedUntil : 0
  }

  function pairFail(ip) {
    var f = ctx.pairFails.get(ip) || { count: 0, lockedUntil: 0, touched: 0 }
    f.count += 1
    f.touched = Date.now()
    if (f.count >= ctx.pairMaxFails) {
      f.lockedUntil = Date.now() + ctx.pairLockMs
      f.count = 0
    }
    ctx.pairFails.set(ip, f)
  }

  function issueDeviceRecord(wantRole, rawName, ua, lang) {
    var id = crypto.randomBytes(6).toString('hex')
    var token = crypto.randomBytes(32).toString('hex')
    var name = ctx.sanitizeDeviceName(rawName) || (ctx.copyOf(lang || 'zh').deviceFallback + id.slice(0, 4))
    var device = { id: id, token: token, name: name, role: wantRole, kind: 'auto', createdAt: Date.now(), lastSeen: Date.now(), ua: String(ua || '').slice(0, 160) }
    ctx.state.devices[id] = device
    ctx.tokenIndex.set(token, device)
    ctx.saveState()
    return device
  }

  function setDeviceCookieHeader(res, device, httpsFlag) {
    var flags = 'Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000' + (httpsFlag ? '; Secure' : '')
    res.setHeader('Set-Cookie', ctx.cookieName + '=' + device.token + '; ' + flags)
  }

  function verifyHostedGrantCallback(grant, routeId, cb) {
    if (!ctx.hostedGrantVerifyUrl) { cb(new Error('grant-verifier-unconfigured'), null); return }
    var parsed
    try { parsed = new URL(ctx.hostedGrantVerifyUrl) } catch (e) { cb(e, null); return }
    var transport = parsed.protocol === 'https:' ? https : http
    var payload = JSON.stringify({ grant: grant, routeId: routeId || ctx.hostedRouteId || '' })
    var headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
      'x-zen-remote-hosted-secret': ctx.hostedSecret
    }
    if (ctx.relaySecret) headers['x-zen-remote-secret'] = ctx.relaySecret
    var reqOpts = { method: 'POST', headers: headers }
    if (parsed.protocol === 'https:') {
      var parsedHost = ctx.unbracketHost(parsed.hostname)
      reqOpts.rejectUnauthorized = !ctx.isLoopbackTrustedHost(parsedHost)
      if (!net.isIP(parsedHost)) reqOpts.servername = parsedHost
    }
    var vReq = transport.request(parsed, reqOpts, function (vRes) {
      var chunks = []
      vRes.on('data', function (c) { if (chunks.length < 16) chunks.push(c) })
      vRes.on('end', function () {
        try {
          var data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          if (vRes.statusCode >= 200 && vRes.statusCode < 300 && data && data.ok) cb(null, data)
          else cb(null, { ok: false, reason: (data && data.reason) || 'bad-grant' })
        } catch (e) { cb(e, null) }
      })
    })
    vReq.setTimeout(6000, function () { try { vReq.destroy(new Error('timeout')) } catch (e) {} })
    vReq.on('error', function (e) { cb(e, null) })
    vReq.end(payload)
  }

  function hostedWaitingPage(lang, pendingId) {
    var C = ctx.copyOf(lang)
    return ctx.gatePage(lang, C.hostedWaitH1 + ' · Zen Remote', ctx.logoHtml() + '<h1>' + C.hostedWaitH1 + '</h1><p class="sub" id="msg">' + C.hostedWaitBody + '</p>' +
      '<script>' + ctx.copyScript(lang) + 'var pid=' + JSON.stringify(pendingId) + ';function poll(){fetch("/lan-gate/hosted/redeem/poll?pendingId="+encodeURIComponent(pid)).then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})}).then(function(r){if(r.j&&r.j.status==="approved"){location.replace("/");return}if(r.j&&(r.j.status==="rejected"||r.j.status==="expired")){document.getElementById("msg").textContent=r.j.status==="rejected"?C.hostedRejectedBody:C.hostedBadBody;return}setTimeout(poll,1500)}).catch(function(){setTimeout(poll,2500)})}setTimeout(poll,800);</script>')
  }

  function respondHostedRedeemResult(req, res, isGet, code, htmlTitle, htmlBody, jsonObj, redirectTarget) {
    var wantsJson = !isGet || ctx.prefersJsonResponse(req)
    if (redirectTarget && isGet && !wantsJson) {
      ctx.drainThen(req, res, function () {
        res.writeHead(303, ctx.sanitizeOutHeaders(req, { Location: redirectTarget, 'Cache-Control': 'no-store' }))
        res.end()
      })
      return
    }
    if (wantsJson) { ctx.json(req, res, code, jsonObj); return }
    var lang = ctx.langOf(req)
    var C = ctx.copyOf(lang)
    ctx.sendHtml(req, res, code, ctx.gatePage(lang, C[htmlTitle] + ' · DSH', ctx.logoHtml() + '<h1>' + C[htmlTitle] + '</h1><p class="sub">' + C[htmlBody] + '</p>'))
  }

  function hostedRedeemHandler(req, res, client) {
    var isGet = req.method === 'GET'
    if (!isGet && req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'method-not-allowed' }); return }
    var q = {}
    try {
      var parsed = new URL(req.url || '/lan-gate/hosted/redeem', 'http://x')
      q.ticket = parsed.searchParams.get('ticket') || ''
      q.grant = parsed.searchParams.get('grant') || ''
      q.name = parsed.searchParams.get('name') || ''
    } catch (e) {}
    if (isGet && (q.ticket || q.grant) && ctx.isInAppWebViewUA(req.headers['user-agent']) && !ctx.prefersJsonResponse(req)) {
      ctx.sendWebViewEscapePage(req, res, client)
      return
    }
    var finish = function (ticket, grant, name) {
      var lang = ctx.langOf(req)
      var now = Date.now()
      if (ticket) {
        var rec = ctx.hostedTickets.get(ticket)
        ctx.hostedTickets.delete(ticket)
        if (!rec || rec.expiresAt <= now) {
          respondHostedRedeemResult(req, res, isGet, 403, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: 'bad-ticket' })
          return
        }
        var dev = issueDeviceRecord('web', name || rec.name, req.headers['user-agent'], lang)
        ctx.setLastWebClaim({ id: dev.id, secure: client.https === true, at: now })
        setDeviceCookieHeader(res, dev, client.https === true)
        respondHostedRedeemResult(req, res, isGet, 200, 'pairH1', 'pairSub', { ok: true, id: dev.id, name: dev.name }, '/')
        return
      }
      if (grant) {
        var routeId = (client.hosted && client.hosted.routeId) || ctx.hostedRouteId
        verifyHostedGrantCallback(grant, routeId, function (err, vRes) {
          if (err || !vRes || !vRes.ok) {
            respondHostedRedeemResult(req, res, isGet, 403, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: (vRes && vRes.reason) || 'bad-grant' })
            return
          }
          if (ctx.hostedAutoApproveSameAccount && vRes.sameAccount === true && vRes.autoApprove !== false) {
            var dev2 = issueDeviceRecord('web', name, req.headers['user-agent'], lang)
            ctx.setLastWebClaim({ id: dev2.id, secure: client.https === true, at: Date.now() })
            setDeviceCookieHeader(res, dev2, client.https === true)
            respondHostedRedeemResult(req, res, isGet, 200, 'pairH1', 'pairSub', { ok: true, id: dev2.id, name: dev2.name, autoApproved: true }, '/')
            return
          }
          if (ctx.hostedPendingApprovals.size >= 50) {
            var oldestKey = ctx.hostedPendingApprovals.keys().next().value
            if (oldestKey) ctx.hostedPendingApprovals.delete(oldestKey)
          }
          var pendingId = crypto.randomBytes(16).toString('hex')
          ctx.hostedPendingApprovals.set(pendingId, {
            id: pendingId,
            routeId: routeId,
            name: ctx.sanitizeDeviceName(name) || '',
            ua: String(req.headers['user-agent'] || '').slice(0, 160),
            ip: client.ip,
            createdAt: Date.now(),
            expiresAt: Date.now() + ctx.hostedApprovalTtlMs,
            status: 'pending',
            deviceId: null,
            deviceToken: null
          })
          if (!isGet || ctx.prefersJsonResponse(req)) {
            ctx.json(req, res, 202, { ok: true, status: 'pending', pendingId: pendingId })
            return
          }
          ctx.sendHtml(req, res, 200, hostedWaitingPage(lang, pendingId))
        })
        return
      }
      respondHostedRedeemResult(req, res, isGet, 400, 'hostedBadH1', 'hostedBadBody', { ok: false, reason: 'missing-credential' })
    }
    if (isGet) { finish(q.ticket, q.grant, q.name); return }
    ctx.readJsonBody(req, 4096, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { ctx.json(req, res, 400, { ok: false }); return }
      finish(String(body.ticket || q.ticket || ''), String(body.grant || q.grant || ''), String(body.name || q.name || ''))
    })
  }

  function hostedRedeemPollHandler(req, res, client) {
    if (req.method !== 'GET') { ctx.json(req, res, 405, { ok: false, reason: 'get-only' }); return }
    var pendingId = ''
    try { pendingId = new URL(req.url || '/', 'http://x').searchParams.get('pendingId') || '' } catch (e) {}
    var entry = pendingId ? ctx.hostedPendingApprovals.get(pendingId) : null
    if (!entry || entry.expiresAt <= Date.now()) {
      if (pendingId) ctx.hostedPendingApprovals.delete(pendingId)
      ctx.json(req, res, 404, { ok: false, status: 'expired' })
      return
    }
    if (entry.status === 'rejected') {
      ctx.hostedPendingApprovals.delete(pendingId)
      ctx.json(req, res, 403, { ok: false, status: 'rejected' })
      return
    }
    if (entry.status !== 'approved' || !entry.deviceToken) {
      ctx.json(req, res, 200, { ok: true, status: 'pending' })
      return
    }
    var dev = ctx.tokenIndex.get(entry.deviceToken)
    ctx.hostedPendingApprovals.delete(pendingId)
    if (!dev) { ctx.json(req, res, 404, { ok: false, status: 'expired' }); return }
    ctx.setLastWebClaim({ id: dev.id, secure: client.https === true, at: Date.now() })
    setDeviceCookieHeader(res, dev, client.https === true)
    ctx.json(req, res, 200, { ok: true, status: 'approved', id: dev.id, name: dev.name })
  }

  function pairClaim(req, res, client, wantRole) {
    if (req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    if (wantRole === 'web' && ctx.isInAppWebViewUA(req.headers['user-agent'])) {
      ctx.json(req, res, 403, { ok: false, reason: 'webview-blocked' })
      return
    }
    var locked = pairLock(client.ip)
    if (locked) { ctx.json(req, res, 429, { ok: false, reason: 'locked', retryAfterMs: locked - Date.now() }); return }
    ctx.readJsonBody(req, 4096, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { ctx.json(req, res, 400, { ok: false }); return }
      var code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
      var now = Date.now()
      var own = ctx.pairings[wantRole]
      var otherRole = wantRole === 'web' ? 'desktop-client' : 'web'
      var other = ctx.pairings[otherRole]
      var matchOwn = own && own.expiresAt > now && code !== '' && code === own.code
      var matchOther = !matchOwn && other && other.expiresAt > now && code !== '' && code === other.code
      if (!matchOwn && !matchOther) { pairFail(client.ip); ctx.json(req, res, 403, { ok: false, reason: 'bad-code' }); return }
      if (matchOther) {
        var C = ctx.copyOf(ctx.langOf(req))
        ctx.json(req, res, 403, { ok: false, reason: 'role-mismatch', expected: other.role, message: wantRole === 'web' ? C.errRoleDesktop : C.errRoleWeb })
        return
      }
      ctx.pairings[wantRole] = null
      var curPairing = ctx.getPairing()
      if (curPairing && curPairing.code === code) {
        ctx.setPairing((other && other.expiresAt > now) ? other : null)
      }
      var device = issueDeviceRecord(wantRole, body.name, req.headers['user-agent'], ctx.langOf(req))
      var id = device.id, token = device.token, name = device.name
      if (wantRole === 'web') {
        ctx.setLastWebClaim({ id: id, secure: client.https === true, at: Date.now() })
        setDeviceCookieHeader(res, device, client.https === true)
        ctx.json(req, res, 200, { ok: true, id: id, name: name })
      } else {
        ctx.json(req, res, 200, { ok: true, id: id, name: name, token: token })
      }
    })
  }

  return {
    newPairingCode,
    pairLock,
    pairFail,
    issueDeviceRecord,
    setDeviceCookieHeader,
    verifyHostedGrantCallback,
    hostedWaitingPage,
    respondHostedRedeemResult,
    hostedRedeemHandler,
    hostedRedeemPollHandler,
    pairClaim,
  }
}

module.exports = {
  CODE_ALPHABET,
  createPairing,
}
