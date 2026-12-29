'use strict'

const net = require('node:net')
const dns = require('node:dns')
const { parseIpv6Groups } = require('./ipv6-core.cjs')

function normalizeIp(raw) {
  return String(raw || '').replace(/^::ffff:/, '')
}

function isLoopbackIp(ip) {
  return ip === '127.0.0.1' || ip === '::1'
}

function isPrivateOrLoopbackIp(ip) {
  if (isLoopbackIp(ip)) return true
  var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (m4) {
    var a = Number(m4[1]), b = Number(m4[2]), c = Number(m4[3]), d = Number(m4[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return false
    if (a === 10 || a === 127) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale
    return false
  }
  var lower = String(ip || '').toLowerCase()
  return /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower)
}

function stripIpBrackets(host) {
  var s = String(host || '').trim()
  if (s.charAt(0) === '[' && s.charAt(s.length - 1) === ']') return s.slice(1, -1)
  return s
}

function isNonPublicIpv4(ip) {
  var m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m4) return true
  var a = Number(m4[1]), b = Number(m4[2]), c = Number(m4[3]), d = Number(m4[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10
  if (a === 127) return true // 127.0.0.0/8
  if (a === 169 && b === 254) return true // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a >= 224) return true // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false
}

function isNonPublicIp(rawIp) {
  var ip = stripIpBrackets(rawIp)
  if (!ip) return true
  var pct = ip.indexOf('%')
  if (pct >= 0) ip = ip.slice(0, pct)
  if (net.isIPv4(ip)) return isNonPublicIpv4(ip)
  if (net.isIPv6(ip)) {
    var g = parseIpv6Groups(ip)
    if (!g) return true
    var zeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
    if (zeroPrefix && g[5] === 0) return true // ::, ::1, and ::/96
    if (zeroPrefix && g[5] === 0xffff) {
      var mappedV4 = ((g[6] >> 8) & 0xff) + '.' + (g[6] & 0xff) + '.' + ((g[7] >> 8) & 0xff) + '.' + (g[7] & 0xff)
      return isNonPublicIpv4(mappedV4) // ::ffff:0:0/96 IPv4-mapped
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      var nat64V4 = ((g[6] >> 8) & 0xff) + '.' + (g[6] & 0xff) + '.' + ((g[7] >> 8) & 0xff) + '.' + (g[7] & 0xff)
      return isNonPublicIpv4(nat64V4) // 64:ff9b::/96 NAT64 well-known prefix
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true // 64:ff9b:1::/48 local-use NAT64
    if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7
    if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8
    return false
  }
  return true
}

function validatePushEndpointUrl(rawEndpoint) {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint) return { ok: false, reason: 'bad-url' }
  var u
  try { u = new URL(rawEndpoint) } catch (e) { return { ok: false, reason: 'bad-url' } }
  if (u.username || u.password) return { ok: false, reason: 'credentials' }
  var host = stripIpBrackets(u.hostname).toLowerCase()
  if (!host) return { ok: false, reason: 'bad-host' }
  var allowHttpLoopback = process.env.LAN_GATE_ALLOW_HTTP_PUSH === '1' && u.protocol === 'http:' && host === '127.0.0.1'
  if (allowHttpLoopback) return { ok: true, url: u, host: host, allowHttpLoopback: true }
  if (u.protocol !== 'https:') return { ok: false, reason: 'bad-protocol' }
  var hostNoDot = host.replace(/\.+$/, '')
  if (!hostNoDot || hostNoDot === 'localhost' || hostNoDot.endsWith('.localhost') || hostNoDot.endsWith('.local') || hostNoDot.endsWith('.internal')) {
    return { ok: false, reason: 'non-public-host' }
  }
  if (net.isIP(host) && isNonPublicIp(host)) return { ok: false, reason: 'non-public-ip' }
  return { ok: true, url: u, host: host, allowHttpLoopback: false }
}

function resolvePublicPushHost(hostname, cb) {
  dns.lookup(hostname, { all: true }, function (err, addresses) {
    if (err) {
      if (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.code === 'ENODATA') {
        cb(null, [])
        return
      }
      cb(err)
      return
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      cb(null, [])
      return
    }
    for (var i = 0; i < addresses.length; i++) {
      if (!addresses[i] || isNonPublicIp(addresses[i].address)) {
        cb(new Error('push endpoint resolved to non-public IP'))
        return
      }
    }
    cb(null, addresses)
  })
}

function createPublicPushLookup() {
  return function publicPushLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {} }
    var opts = options || {}
    var lookupOpts = { all: true }
    if (opts.family) lookupOpts.family = opts.family
    if (opts.hints) lookupOpts.hints = opts.hints
    if (opts.verbatim !== undefined) lookupOpts.verbatim = opts.verbatim
    dns.lookup(hostname, lookupOpts, function (err, addresses) {
      if (err) { callback(err); return }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new Error('push endpoint resolved no addresses'))
        return
      }
      for (var i = 0; i < addresses.length; i++) {
        if (!addresses[i] || isNonPublicIp(addresses[i].address)) {
          callback(new Error('push endpoint resolved to non-public IP'))
          return
        }
      }
      if (opts.all) callback(null, addresses)
      else callback(null, addresses[0].address, addresses[0].family)
    })
  }
}

function hasForwardHeaders(req) {
  return req.headers['x-forwarded-for'] !== undefined ||
    req.headers['x-forwarded-proto'] !== undefined ||
    req.headers['x-forwarded-host'] !== undefined
}

function hostNamesLoopback(raw) {
  var host = String(raw || '').toLowerCase()
  if (host === '' || host !== host.trim()) return false
  if (host.charAt(0) === '[') {
    var end = host.indexOf(']')
    if (end < 0) return false
    var after = host.slice(end + 1)
    if (after !== '' && !/^:\d*$/.test(after)) return false
    return host.slice(0, end + 1) === '[::1]'
  }
  var colon = host.lastIndexOf(':')
  if (colon < 0) return host === '127.0.0.1' || host === 'localhost'
  return /^\d*$/.test(host.slice(colon + 1)) && (host.slice(0, colon) === '127.0.0.1' || host.slice(0, colon) === 'localhost')
}

function isLocalDirect(req, client) {
  if (client && client.hosted) return false
  return !client.viaProxy && isLoopbackIp(client.ip) && !hasForwardHeaders(req) && hostNamesLoopback(req.headers.host)
}

function expectedOriginForRequest(req, client) {
  var rawHost = req && req.headers
    ? (req.headers.host !== undefined ? req.headers.host : req.headers[':authority'])
    : undefined
  if (typeof rawHost !== 'string' || rawHost === '' || rawHost !== rawHost.trim() || /[\s/\\@#?]/.test(rawHost)) {
    return null
  }
  var xfp = (client && client.trusted && typeof req.headers['x-forwarded-proto'] === 'string')
    ? req.headers['x-forwarded-proto'].split(',')[0].trim().toLowerCase()
    : ''
  var proto = ((client && client.https === true) || xfp === 'https') ? 'https:' : 'http:'
  try {
    var parsed = new URL(proto + '//' + rawHost)
    if (parsed.protocol !== proto || parsed.origin === 'null') return null
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
    return parsed.origin
  } catch (e) {
    return null
  }
}

function parseOriginHeader(rawOrigin) {
  if (typeof rawOrigin !== 'string' || rawOrigin === '' || rawOrigin !== rawOrigin.trim() || rawOrigin.toLowerCase() === 'null') {
    return null
  }
  var schemeEnd = rawOrigin.indexOf('://')
  if (schemeEnd < 0 || rawOrigin.indexOf('/', schemeEnd + 3) >= 0) return null
  try {
    var parsed = new URL(rawOrigin)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') return null
    if (parsed.username !== '' || parsed.password !== '' || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null
    return parsed.origin
  } catch (e) {
    return null
  }
}

function isSameOriginHeader(rawOrigin, req, client) {
  var parsedOrigin = parseOriginHeader(rawOrigin)
  if (parsedOrigin === null) return false
  var expectedOrigin = expectedOriginForRequest(req, client)
  return expectedOrigin !== null && parsedOrigin === expectedOrigin
}

function isSameOriginReferer(rawReferer, req, client) {
  if (typeof rawReferer !== 'string' || rawReferer === '') return false
  var expectedOrigin = expectedOriginForRequest(req, client)
  if (expectedOrigin === null) return false
  try {
    var parsed = new URL(rawReferer)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.origin === 'null') return false
    return parsed.origin === expectedOrigin
  } catch (e) {
    return false
  }
}

function isSameOriginRequest(req, client) {
  var rawFetchSite = req && req.headers ? req.headers['sec-fetch-site'] : undefined
  var fetchSite = typeof rawFetchSite === 'string'
    ? rawFetchSite.trim().toLowerCase()
    : (rawFetchSite === undefined ? '' : '__invalid__')
  if (fetchSite === 'cross-site' || fetchSite === 'same-site' || fetchSite === '__invalid__') return false
  var hasOrigin = Boolean(req && req.headers && req.headers.origin !== undefined)
  if (hasOrigin) {
    return isSameOriginHeader(req.headers.origin, req, client)
  }
  return fetchSite === '' || fetchSite === 'same-origin' || fetchSite === 'none'
}

function createClientResolver(ctx) {
  return function resolveClient(req) {
    var hostedMeta = ctx.getHostedMeta(req)
    if (hostedMeta) {
      var hostedIp = (hostedMeta.clientIp && hostedMeta.clientIp !== '-') ? normalizeIp(hostedMeta.clientIp) : '0.0.0.0'
      return { ip: hostedIp, viaProxy: true, https: true, hosted: hostedMeta, trusted: false }
    }
    var sockIp = normalizeIp(req.socket && req.socket.remoteAddress)
    var proxyTrusted = isLoopbackIp(sockIp) || ctx.trustedProxies.indexOf(sockIp) >= 0
    var xff = req.headers['x-forwarded-for']
    if (proxyTrusted && typeof xff === 'string' && xff.trim() !== '') {
      var parts = xff.split(',').map(function (s) { return s.trim() }).filter(Boolean)
      var proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
      return { ip: normalizeIp(parts[parts.length - 1]) || sockIp, viaProxy: true, https: proto === 'https', trusted: true }
    }
    if (!proxyTrusted && typeof xff === 'string' && xff.trim() !== '') {
      ctx.setLastForwardedSource({ ip: sockIp, at: Date.now() })
    }
    return { ip: sockIp, viaProxy: false, https: false, trusted: proxyTrusted }
  }
}

module.exports = {
  parseIpv6Groups,
  normalizeIp,
  isLoopbackIp,
  isPrivateOrLoopbackIp,
  stripIpBrackets,
  isNonPublicIpv4,
  isNonPublicIp,
  validatePushEndpointUrl,
  resolvePublicPushHost,
  createPublicPushLookup,
  hasForwardHeaders,
  hostNamesLoopback,
  isLocalDirect,
  expectedOriginForRequest,
  parseOriginHeader,
  isSameOriginHeader,
  isSameOriginReferer,
  isSameOriginRequest,
  createClientResolver,
}
