/* dsh-zen-remote · shared ICE/STUN/TURN URL parser & sanitizer (zero Node deps)
 *
 * Single source of truth consumed by:
 *   - Desktop TypeScript ESM (src/hosted-pwa/guidance.ts via createRequire)
 *   - LAN gateway Node CJS   (lan-gate-server.cjs via require)
 *   - Browser PWA            (pwa/direct-client.js via /pwa/ice-url-utils.js)
 */
(function (root) {
  'use strict'

  var MAX_ICE_SERVERS = 16
  var MAX_ICE_URLS_PER_SERVER = 8
  var MAX_STUN_SERVERS = 16
  var ICE_URL_RE = /^([a-z]+):([^\s]+)$/i
  var ICE_CONTROL_RE = /[\u0000-\u001f\u007f]/
  var HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/
  var IPV4_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/
  var TURN_QUERY_RE = /^transport=(udp|tcp)$/
  var PORT_RE = /^[1-9]\d{0,4}$/

  function isIPv4Literal(host) {
    if (typeof host !== 'string') return false
    var parts = host.split('.')
    if (parts.length !== 4) return false
    for (var i = 0; i < 4; i++) {
      var part = parts[i]
      if (!IPV4_OCTET_RE.test(part) || Number(part) > 255) return false
    }
    return true
  }

  function isIPv6Literal(inner) {
    if (typeof inner !== 'string' || inner === '' || inner.indexOf('%') >= 0) return false
    try {
      new URL('http://[' + inner + ']/')
      return true
    } catch (e) {
      return false
    }
  }

  function validIceHost(host) {
    if (typeof host !== 'string' || host.length === 0) return false
    if (host.charAt(0) === '[' || host.charAt(host.length - 1) === ']') {
      if (host.charAt(0) !== '[' || host.charAt(host.length - 1) !== ']') return false
      return isIPv6Literal(host.slice(1, -1))
    }
    if (host.indexOf(':') >= 0) return false
    if (isIPv4Literal(host)) return true
    if (host.length > 253 || /^[0-9.]+$/.test(host)) return false
    var labels = host.split('.')
    for (var i = 0; i < labels.length; i++) {
      if (!HOST_LABEL_RE.test(labels[i])) return false
    }
    return true
  }

  function parseIceUrl(raw) {
    if (typeof raw !== 'string') return null
    var value = raw.trim()
    if (value === '' || value.length > 512 || ICE_CONTROL_RE.test(value)) return null
    var match = ICE_URL_RE.exec(value)
    if (!match) return null
    var scheme = match[1].toLowerCase()
    if (scheme !== 'stun' && scheme !== 'stuns' && scheme !== 'turn' && scheme !== 'turns') return null
    var rest = match[2]
    var queryAt = rest.indexOf('?')
    var authority = queryAt >= 0 ? rest.slice(0, queryAt) : rest
    var query = queryAt >= 0 ? rest.slice(queryAt + 1) : ''
    if (authority.indexOf('/') >= 0 || authority.indexOf('#') >= 0 || authority.indexOf('@') >= 0) return null
    var transport = 'udp'
    if (queryAt >= 0) {
      if (scheme === 'stun' || scheme === 'stuns') return null
      var transportMatch = TURN_QUERY_RE.exec(query)
      if (!transportMatch) return null
      transport = transportMatch[1]
    }
    var bracketedHost
    var portText = null
    if (authority.charAt(0) === '[') {
      var close = authority.indexOf(']')
      if (close < 0) return null
      bracketedHost = authority.slice(0, close + 1)
      var after = authority.slice(close + 1)
      if (after !== '') {
        if (after.charAt(0) !== ':') return null
        portText = after.slice(1)
      }
    } else {
      var colon = authority.indexOf(':')
      if (colon >= 0) {
        if (authority.lastIndexOf(':') !== colon) return null
        bracketedHost = authority.slice(0, colon)
        portText = authority.slice(colon + 1)
      } else {
        bracketedHost = authority
      }
    }
    if (!validIceHost(bracketedHost)) return null
    var port = (scheme === 'stuns' || scheme === 'turns') ? 5349 : 3478
    if (portText !== null) {
      if (!PORT_RE.test(portText)) return null
      port = Number(portText)
      if (port < 1 || port > 65535) return null
    }
    var host = bracketedHost.charAt(0) === '[' ? bracketedHost.slice(1, -1) : bracketedHost
    return {
      scheme: scheme,
      host: host,
      bracketedHost: bracketedHost,
      port: port,
      transport: transport
    }
  }

  function normalizeStunServerList(raw) {
    if (!Array.isArray(raw)) return []
    var out = []
    function add(value) {
      if (out.length >= MAX_STUN_SERVERS) return
      var parsed = parseIceUrl(value)
      if (!parsed || (parsed.scheme !== 'stun' && parsed.scheme !== 'stuns')) return
      var trimmed = String(value).trim()
      if (out.indexOf(trimmed) < 0) out.push(trimmed)
    }
    for (var i = 0; i < raw.length && out.length < MAX_STUN_SERVERS; i++) {
      var item = raw[i]
      if (typeof item === 'string') {
        add(item)
      } else if (item && typeof item === 'object' && 'urls' in item) {
        var urls = item.urls
        if (typeof urls === 'string') {
          add(urls)
        } else if (Array.isArray(urls)) {
          for (var j = 0; j < urls.length && out.length < MAX_STUN_SERVERS; j++) {
            add(urls[j])
          }
        }
      }
    }
    return out
  }

  function normalizeIceServerList(raw) {
    if (!Array.isArray(raw)) return []
    var out = []
    for (var i = 0; i < raw.length && out.length < MAX_ICE_SERVERS; i++) {
      var item = raw[i]
      if (!item || typeof item !== 'object') continue
      var rawUrls = typeof item.urls === 'string'
        ? [item.urls]
        : (Array.isArray(item.urls) ? item.urls : [])
      if (rawUrls.length === 0 || rawUrls.length > MAX_ICE_URLS_PER_SERVER) continue
      var urls = []
      var valid = true
      var hasTurn = false
      for (var j = 0; j < rawUrls.length; j++) {
        var parsed = parseIceUrl(rawUrls[j])
        if (!parsed) {
          valid = false
          break
        }
        if (parsed.scheme === 'turn' || parsed.scheme === 'turns') hasTurn = true
        urls.push(String(rawUrls[j]).trim())
      }
      if (!valid) continue
      var username = typeof item.username === 'string' && item.username !== '' ? item.username : undefined
      var credential = typeof item.credential === 'string' && item.credential !== '' ? item.credential : undefined
      if (hasTurn && (username === undefined || credential === undefined)) continue
      var entry = { urls: typeof item.urls === 'string' ? urls[0] : urls }
      if (hasTurn && username !== undefined) entry.username = username
      if (hasTurn && credential !== undefined) entry.credential = credential
      out.push(entry)
    }
    return out
  }

  function isTurnParsed(parsed, udpOnly) {
    if (!parsed) return false
    if (udpOnly) return parsed.scheme === 'turn' && parsed.transport === 'udp'
    return parsed.scheme === 'turn' || parsed.scheme === 'turns'
  }

  function hasTurnIceServer(servers, options) {
    if (!Array.isArray(servers)) return false
    var udpOnly = Boolean(options && options.udpOnly)
    for (var i = 0; i < servers.length; i++) {
      var entry = servers[i]
      if (typeof entry === 'string') {
        if (isTurnParsed(parseIceUrl(entry), udpOnly)) return true
        continue
      }
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.urls === 'string') {
        if (isTurnParsed(parseIceUrl(entry.urls), udpOnly)) return true
        continue
      }
      if (Array.isArray(entry.urls)) {
        for (var j = 0; j < entry.urls.length; j++) {
          if (isTurnParsed(parseIceUrl(entry.urls[j]), udpOnly)) return true
        }
        continue
      }
      if (typeof entry.hostname === 'string') {
        if (udpOnly) {
          if (entry.relayType === 'TurnUdp') return true
        } else if (entry.relayType === 'TurnUdp' || entry.relayType === 'TurnTcp' || entry.relayType === 'TurnTls') {
          return true
        }
      }
    }
    return false
  }

  var api = {
    MAX_ICE_SERVERS: MAX_ICE_SERVERS,
    MAX_ICE_URLS_PER_SERVER: MAX_ICE_URLS_PER_SERVER,
    MAX_STUN_SERVERS: MAX_STUN_SERVERS,
    isIPv4Literal: isIPv4Literal,
    isIPv6Literal: isIPv6Literal,
    validIceHost: validIceHost,
    parseIceUrl: parseIceUrl,
    normalizeStunServerList: normalizeStunServerList,
    normalizeIceServerList: normalizeIceServerList,
    hasTurnIceServer: hasTurnIceServer
  }

  if (typeof module === 'object' && module && typeof module.exports === 'object') {
    module.exports = api
  } else {
    if (root) root.__DSH_ICE_URL_UTILS__ = api
    if (typeof window === 'object' && window && window !== root) {
      window.__DSH_ICE_URL_UTILS__ = api
    }
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this));
