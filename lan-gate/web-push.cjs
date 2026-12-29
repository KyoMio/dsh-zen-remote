'use strict'

const http = require('node:http')
const https = require('node:https')
const net = require('node:net')

function sanitizePushTargetUrl(raw) {
  if (typeof raw !== 'string') return '/'
  var trimmed = raw.trim()
  if (!trimmed || trimmed.charAt(0) !== '/' || trimmed.charAt(1) === '/' || trimmed.indexOf('\\') >= 0 || /[\r\n\0]/.test(trimmed)) {
    return '/'
  }
  return trimmed.slice(0, 256)
}

function sanitizePushMetaString(raw, maxLen) {
  if (typeof raw !== 'string') return ''
  return raw.replace(/[\r\n\0]/g, '').trim().slice(0, maxLen)
}

function createWebPush(ctx) {
  function pushSubscribeHandler(req, res, device) {
    if (req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    ctx.readJsonBody(req, 32768, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { ctx.json(req, res, 400, { ok: false }); return }
      var sub = body.subscription
      var check = ctx.validatePushEndpointUrl(sub && sub.endpoint)
      if (!sub || !check.ok) { ctx.json(req, res, 400, { ok: false, reason: 'bad-subscription' }); return }
      var isNew = !ctx.state.pushSubscriptions[device.id]
      if (isNew && Object.keys(ctx.state.pushSubscriptions).length >= ctx.maxPushSubscriptions) {
        ctx.json(req, res, 429, { ok: false, reason: 'too-many-subscriptions' })
        return
      }
      function commitSubscription() {
        if (res.writableEnded || res.destroyed) return
        if (!ctx.state.devices[device.id] || ctx.state.devices[device.id] !== device) {
          ctx.json(req, res, 401, { ok: false, reason: 'unpaired' })
          return
        }
        var stillNew = !ctx.state.pushSubscriptions[device.id]
        if (stillNew && Object.keys(ctx.state.pushSubscriptions).length >= ctx.maxPushSubscriptions) {
          ctx.json(req, res, 429, { ok: false, reason: 'too-many-subscriptions' })
          return
        }
        ctx.state.pushSubscriptions[device.id] = {
          endpoint: sub.endpoint,
          keys: sub.keys || {},
          at: Date.now(),
          ua: String(req.headers['user-agent'] || '').slice(0, 160)
        }
        ctx.saveState()
        ctx.json(req, res, 200, { ok: true })
      }
      if (check.allowHttpLoopback || net.isIP(check.host)) {
        commitSubscription()
        return
      }
      ctx.resolvePublicPushHost(check.host, function (dnsErr) {
        if (res.writableEnded || res.destroyed) return
        if (dnsErr) { ctx.json(req, res, 400, { ok: false, reason: 'bad-subscription' }); return }
        commitSubscription()
      })
    })
  }

  function pushStatusHandler(req, res, device) {
    if (req.method !== 'GET') { ctx.json(req, res, 405, { ok: false, reason: 'get-only' }); return }
    ctx.json(req, res, 200, {
      ok: true,
      id: device.id,
      pushEnabled: device.pushEnabled !== false,
      hasPush: !!ctx.state.pushSubscriptions[device.id]
    })
  }

  function pushToggleHandler(req, res, device) {
    if (req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    ctx.readJsonBody(req, 4096, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!body || typeof body.enabled !== 'boolean') { ctx.json(req, res, 400, { ok: false, reason: 'bad-enabled' }); return }
      device.pushEnabled = body.enabled
      ctx.saveState()
      ctx.json(req, res, 200, { ok: true, pushEnabled: device.pushEnabled })
    })
  }

  function deliverPush(subscription, payload, cb) {
    var webpush = ctx.webpush
    if (!webpush) { cb(new Error('web-push-unavailable')); return }
    var preCheck = ctx.validatePushEndpointUrl(subscription && subscription.endpoint)
    if (!preCheck.ok) { cb(new Error('push endpoint rejected: ' + preCheck.reason)); return }
    var details
    try { details = webpush.generateRequestDetails(subscription, payload, { TTL: 3600 }) } catch (e) { cb(e); return }
    var check = ctx.validatePushEndpointUrl(details.endpoint)
    if (!check.ok) { cb(new Error('push endpoint rejected: ' + check.reason)); return }
    var u = check.url
    var mod = check.allowHttpLoopback ? http : https
    var settled = false
    var done = function (err) { if (settled) return; settled = true; cb(err) }
    var reqOpts = { hostname: check.host, port: u.port, path: u.pathname + u.search, method: details.method, headers: details.headers }
    if (!check.allowHttpLoopback) reqOpts.lookup = ctx.createPublicPushLookup()
    var pReq = mod.request(reqOpts, function (pRes) {
      var chunks = []
      pRes.on('data', function (c) { if (chunks.length < 8) chunks.push(c) })
      pRes.on('error', function (e) { done(e) })
      pRes.on('end', function () {
        var code = pRes.statusCode
        if (code >= 200 && code < 300) { done(null); return }
        var err = new Error('push status ' + code)
        err.statusCode = code
        err.body = Buffer.concat(chunks).toString('utf8').slice(0, 200)
        done(err)
      })
    })
    pReq.setTimeout(10000, function () { try { pReq.destroy(new Error('push timeout')) } catch (e) {} })
    pReq.on('error', function (e) { done(e) })
    pReq.end(details.body)
  }

  function pushSendHandler(req, res) {
    if (req.method !== 'POST') { ctx.json(req, res, 405, { ok: false, reason: 'post-only' }); return }
    ctx.readJsonBody(req, 16384, function (body, bodyErr) {
      if (ctx.bodyErrorResponse(req, res, bodyErr)) return
      if (!body) { ctx.json(req, res, 400, { ok: false }); return }
      var rawData = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? body.data : {}
      var safeTag = sanitizePushMetaString(body.tag, 128) || 'dsh-agent-done'
      var safeUrl = sanitizePushTargetUrl(typeof body.url === 'string' ? body.url : rawData.url)
      var safeSessionId = sanitizePushMetaString(typeof body.sessionId === 'string' ? body.sessionId : rawData.sessionId, 128)
      var pushData = { url: safeUrl }
      if (safeSessionId) pushData.sessionId = safeSessionId
      var payload = JSON.stringify({
        title: String(body.title || ctx.copyOf(ctx.langOf(req)).turnEnd).slice(0, 80),
        body: String(body.body || '').slice(0, 120),
        tag: safeTag,
        data: pushData
      })
      var ids = Object.keys(ctx.state.pushSubscriptions).filter(function (id) {
        var dev = ctx.state.devices[id]
        return dev && dev.pushEnabled !== false
      })
      if (!ids.length) { ctx.json(req, res, 200, { ok: true, sent: 0, failed: 0 }); return }
      var sent = 0, failed = 0, pending = ids.length, dirty = false
      ids.forEach(function (id) {
        var sub = ctx.state.pushSubscriptions[id]
        deliverPush({ endpoint: sub.endpoint, keys: sub.keys }, payload, function (err) {
          if (!err) sent++
          else {
            failed++
            var code = err.statusCode
            var host = ''
            try { host = new URL(sub.endpoint).host } catch (e2) { host = '?' }
            console.warn('[lan-gate] push to ' + host + ' failed: ' + (code || '-') + ' ' + String(err.body || err.message || '').replace(/\s+/g, ' '))
            if (code === 404 || code === 410) { delete ctx.state.pushSubscriptions[id]; dirty = true }
          }
          pending--
          if (pending === 0) { if (dirty) ctx.saveState(); ctx.json(req, res, 200, { ok: true, sent: sent, failed: failed }) }
        })
      })
    })
  }

  return {
    pushSubscribeHandler,
    pushStatusHandler,
    pushToggleHandler,
    deliverPush,
    pushSendHandler,
  }
}

module.exports = {
  sanitizePushTargetUrl,
  sanitizePushMetaString,
  createWebPush,
}
