(function () {
  'use strict'
  var pwa = window.__DSH_PWA__
  if (!pwa || !pwa.hosted) return
  if (typeof window.RTCPeerConnection !== 'function') return

  var NativeFetch = window.fetch.bind(window)
  var NativeWebSocket = window.WebSocket
  var MAX_CHUNK_BYTES = 16384
  var WS_CONNECTING = 0
  var WS_OPEN = 1
  var WS_CLOSING = 2
  var WS_CLOSED = 3
  var mode = 'road-b' // 'road-b' | 'direct'
  var pc = null
  var dc = null
  var sessionId = null
  var pendingHttp = new Map() // id -> { resolve, reject, controller, writer }
  var pendingWs = new Map()   // id -> wrapper
  var reqSeq = 0
  var pingTimer = null
  var lastPongAt = 0
  var restartTimer = null
  var iceConnectTimer = null
  var iceDisconnectTimer = null
  var restartAttempt = 0
  var connecting = false

  var stats = {
    state: 'idle',
    mode: 'road-b',
    directRequests: 0,
    roadBRequests: 0,
    fallbacks: 0,
    iceRestarts: 0,
    rttMs: null
  }

  function emitConnectionState(phase, reason) {
    var detail = {
      phase: phase,
      mode: mode,
      reason: reason || '',
      updatedAt: Date.now()
    }
    pwa.connectionState = detail
    if (typeof pwa.diag === 'function') {
      pwa.diag('rtc-' + phase, reason || '')
    }
    if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try {
        window.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: detail }))
      } catch (e) {}
    }
  }

  function clearIceTimers() {
    if (iceConnectTimer) { clearTimeout(iceConnectTimer); iceConnectTimer = null }
    if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
  }

  pwa.directStats = function () {
    return Object.assign({}, stats, { state: dc ? dc.readyState : (pc ? pc.iceConnectionState : 'idle'), mode: mode })
  }

  function b64ToBytes(b64) {
    var bin = atob(b64)
    var arr = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    return arr
  }

  function bytesToB64(bytes) {
    var s = ''
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i])
    return btoa(s)
  }

  function fallbackToRoadB(reason, shouldRestart) {
    clearIceTimers()
    connecting = false
    if (mode === 'direct') stats.fallbacks += 1
    mode = 'road-b'
    stats.mode = 'road-b'
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    pendingHttp.forEach(function (entry) {
      if (entry.started) {
        try { entry.controller && entry.controller.error(new Error('direct-fallback:' + reason)) } catch (e) {}
      } else if (entry.nonIdempotent) {
        entry.reject(new Error('direct-fallback-non-idempotent:' + reason))
      } else {
        entry.fallback()
      }
    })
    pendingHttp.clear()
    pendingWs.forEach(function (ws) { ws._closeFromBridge(1006, reason) })
    pendingWs.clear()
    var channel = dc
    var peer = pc
    dc = null
    pc = null
    try { if (channel) channel.close() } catch (e) {}
    try { if (peer) peer.close() } catch (e) {}
    emitConnectionState('road-b', reason)
    if (shouldRestart) scheduleIceRestart()
  }

  function scheduleIceRestart() {
    if (restartTimer || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
    var delay = Math.min(30000, 1000 * Math.pow(2, Math.min(4, restartAttempt)))
    restartAttempt += 1
    stats.iceRestarts += 1
    restartTimer = setTimeout(function () {
      restartTimer = null
      connectDirect()
    }, delay)
  }

  function startWatchdog() {
    if (pingTimer) clearInterval(pingTimer)
    lastPongAt = Date.now()
    pingTimer = setInterval(function () {
      if (!dc || dc.readyState !== 'open') return
      if (Date.now() - lastPongAt > 1500) {
        fallbackToRoadB('heartbeat-timeout', true)
        return
      }
      try {
        dc.send(JSON.stringify({ t: 'ping', ts: Date.now() }))
      } catch (e) {
        fallbackToRoadB('ping-send-failed', true)
      }
    }, 500)
  }

  function onDcMessage(ev) {
    var msg
    try { msg = JSON.parse(ev.data) } catch (e) { return }
    lastPongAt = Date.now()
    var t = msg.t
    if (t === 'pong') {
      if (typeof msg.ts === 'number') stats.rttMs = Math.max(0, Date.now() - msg.ts)
      return
    }
    var id = msg.id
    if (t === 'res') {
      var h = pendingHttp.get(id)
      if (!h) return
      h.started = true
      var status = msg.status || 200
      if (status === 401 && h.path && h.path.indexOf('/api/') === 0) {
        h.authRejected = true
      }
      var headers = new Headers(msg.headers || {})
      if (status === 101 || status === 204 || status === 205 || status === 304) {
        h.controller = null
        h.resolve(new Response(null, { status: status, headers: headers }))
        return
      }
      var stream = new ReadableStream({
        start: function (controller) { h.controller = controller }
      })
      h.resolve(new Response(stream, { status: status, headers: headers }))
      return
    }
    if (t === 'resChunk') {
      var hc = pendingHttp.get(id)
      if (hc && hc.controller && msg.dataB64) {
        hc.controller.enqueue(b64ToBytes(msg.dataB64))
      }
      return
    }
    if (t === 'resEnd') {
      var he = pendingHttp.get(id)
      if (!he) return
      pendingHttp.delete(id)
      if (he.controller) {
        if (msg.error) he.controller.error(new Error(msg.error))
        else he.controller.close()
      }
      if (he.authRejected && mode === 'direct') {
        fallbackToRoadB('direct-auth-rejected', true)
      }
      return
    }
    var ws = pendingWs.get(id)
    if (ws) {
      if (t === 'wsOpenAck') ws._openFromBridge()
      else if (t === 'wsFrame') ws._messageFromBridge(msg.dataB64 ? b64ToBytes(msg.dataB64) : new Uint8Array(0), Boolean(msg.binary))
      else if (t === 'wsFrameChunk') {
        var seq = msg.seq | 0
        var total = msg.total | 0
        var chunkBytes = msg.dataB64 ? b64ToBytes(msg.dataB64) : new Uint8Array(0)
        var entry = ws._rxChunks
        if (!entry) {
          if (seq !== 0 || total <= 0 || total > 8192) {
            fallbackToRoadB('ws-chunk-mismatch', true)
            return
          }
          entry = { total: total, binary: Boolean(msg.binary), parts: new Array(total), received: 0, bytes: 0 }
          ws._rxChunks = entry
        }
        if (total !== entry.total || seq !== entry.received || seq < 0 || seq >= entry.total || entry.bytes + chunkBytes.length > 64 * 1024 * 1024) {
          ws._rxChunks = null
          fallbackToRoadB('ws-chunk-mismatch', true)
          return
        }
        entry.parts[seq] = chunkBytes
        entry.received += 1
        entry.bytes += chunkBytes.length
        if (entry.received === entry.total) {
          ws._rxChunks = null
          var full = new Uint8Array(entry.bytes)
          var offset = 0
          for (var ci = 0; ci < entry.parts.length; ci += 1) {
            var part = entry.parts[ci]
            full.set(part, offset)
            offset += part.length
          }
          ws._messageFromBridge(full, entry.binary)
        }
      } else if (t === 'wsClose') {
        pendingWs.delete(id)
        ws._rxChunks = null
        ws._closeFromBridge(msg.code || 1000, msg.reason || '')
        if (mode === 'direct' && (msg.code === 1008 || msg.reason === 'upgrade-failed')) {
          fallbackToRoadB('direct-auth-rejected', true)
        }
      }
    }
  }

  function connectDirect() {
    if (connecting) return
    connecting = true
    clearIceTimers()
    emitConnectionState(restartAttempt > 0 ? 'reconnecting' : 'connecting', restartAttempt > 0 ? 'ice-restart' : 'boot')
    var stuns = Array.isArray(pwa.hosted.stunServers) ? pwa.hosted.stunServers : []
    var hostedIce = Array.isArray(pwa.hosted.iceServers) ? pwa.hosted.iceServers : []
    var iceServers = hostedIce.length > 0
      ? hostedIce.map(function (entry) {
        if (!entry || typeof entry !== 'object') return null
        var out = { urls: entry.urls }
        if (typeof entry.username === 'string' && entry.username !== '') out.username = entry.username
        if (typeof entry.credential === 'string' && entry.credential !== '') out.credential = entry.credential
        return out
      }).filter(function (entry) { return entry !== null && entry.urls })
      : stuns.map(function (u) { return { urls: u } })
    var peer = new RTCPeerConnection({ iceServers: iceServers })
    var channel = peer.createDataChannel('dsh-direct')
    pc = peer
    dc = channel

    channel.onopen = function () {
      if (dc !== channel) return
      clearIceTimers()
      mode = 'direct'
      stats.mode = 'direct'
      restartAttempt = 0
      emitConnectionState('direct', 'channel-open')
      startWatchdog()
    }
    channel.onclose = function () { if (dc === channel) fallbackToRoadB('dc-closed', true) }
    channel.onerror = function () { if (dc === channel) fallbackToRoadB('dc-error', true) }
    channel.onmessage = function (ev) { if (dc === channel) onDcMessage(ev) }
    peer.oniceconnectionstatechange = function () {
      if (pc !== peer) return
      var st = peer.iceConnectionState
      if (st === 'connected' || st === 'completed') {
        if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
        return
      }
      if (st === 'failed' || st === 'closed') {
        fallbackToRoadB('ice-' + st, true)
        return
      }
      if (st === 'disconnected' && mode === 'direct' && dc && dc.readyState === 'open') {
        if (!iceDisconnectTimer) {
          iceDisconnectTimer = setTimeout(function () {
            iceDisconnectTimer = null
            if (pc === peer && peer.iceConnectionState === 'disconnected') {
              fallbackToRoadB('ice-disconnected', true)
            }
          }, 2000)
        }
      }
    }

    var localCands = []
    peer.onicecandidate = function (ev) {
      if (ev.candidate) localCands.push({ candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid })
    }

    peer.createOffer().then(function (offer) {
      if (pc !== peer) return
      return peer.setLocalDescription(offer).then(function () {
        if (peer.iceGatheringState === 'complete') return
        return new Promise(function (resolve) {
          var timer = setTimeout(resolve, 400)
          peer.onicegatheringstatechange = function () {
            if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve() }
          }
        })
      }).then(function () {
        if (pc !== peer) return
        var signalCtrl = typeof AbortController === 'function' ? new AbortController() : null
        var signalTimer = signalCtrl ? setTimeout(function () { try { signalCtrl.abort() } catch (e) {} }, 8000) : null
        var signalBody = {
          offerSdp: peer.localDescription ? peer.localDescription.sdp : offer.sdp,
          offerType: 'offer',
          candidates: localCands,
          stunServers: stuns,
          sessionId: sessionId
        }
        if (hostedIce.length > 0) signalBody.iceServers = hostedIce
        return NativeFetch('/pwa/direct/signal', Object.assign({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(signalBody)
        }, signalCtrl ? { signal: signalCtrl.signal } : {})).finally(function () {
          if (signalTimer) clearTimeout(signalTimer)
        })
      })
    }).then(function (res) {
      if (pc !== peer) return
      if (!res.ok) throw new Error('signal-' + res.status)
      return res.json()
    }).then(function (ans) {
      if (pc !== peer) return
      connecting = false
      if (!ans || !ans.ok || !ans.answerSdp) {
        fallbackToRoadB('no-answer', true)
        return null
      }
      sessionId = ans.sessionId || sessionId
      return peer.setRemoteDescription({ type: ans.answerType || 'answer', sdp: ans.answerSdp }).then(function () {
        if (pc !== peer) return
        if (Array.isArray(ans.candidates)) {
          ans.candidates.forEach(function (c) {
            if (c && c.candidate) peer.addIceCandidate({ candidate: c.candidate, sdpMid: c.mid || '0' }).catch(function () {})
          })
        }
        if (pc === peer && dc === channel && channel.readyState !== 'open' && !iceConnectTimer) {
          iceConnectTimer = setTimeout(function () {
            iceConnectTimer = null
            if (pc === peer && dc === channel && channel.readyState !== 'open') {
              fallbackToRoadB('ice-connect-timeout', true)
            }
          }, 8000)
        }
      })
    }).catch(function () {
      if (pc !== peer) return
      fallbackToRoadB('signal-error', true)
    })
  }

  function isRoadBOnlyPath(pathname) {
    return pathname.indexOf('/pwa/') === 0 || pathname.indexOf('/lan-gate/') === 0
  }

  window.fetch = function (input, init) {
    if (window.__DSH_PWA__ && typeof window.__DSH_PWA__.consumeSessionListPrefetch === 'function') {
      var prefetched = window.__DSH_PWA__.consumeSessionListPrefetch(input, init)
      if (prefetched) return prefetched
    }
    var urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '')
    if (input instanceof URL) urlStr = input.href
    var parsed
    try { parsed = new URL(urlStr, window.location.origin) } catch (e) {
      stats.roadBRequests += 1
      return NativeFetch(input, init)
    }
    if (parsed.origin !== window.location.origin || isRoadBOnlyPath(parsed.pathname) || mode !== 'direct' || !dc || dc.readyState !== 'open') {
      stats.roadBRequests += 1
      return NativeFetch(input, init)
    }

    var id = 'h' + (++reqSeq)
    var method = (init && init.method) || (input && input.method) || 'GET'
    var isIdempotent = /^(GET|HEAD|OPTIONS)$/i.test(String(method).toUpperCase())
    var hdrs = {}
    var rawHdrs = (init && init.headers) || (input && input.headers)
    if (rawHdrs && typeof rawHdrs.forEach === 'function') {
      rawHdrs.forEach(function (v, k) { hdrs[k] = v })
    } else if (rawHdrs && typeof rawHdrs === 'object') {
      Object.keys(rawHdrs).forEach(function (k) { hdrs[k] = String(rawHdrs[k]) })
    }
    var bodyPromise = Promise.resolve(null)
    if (typeof Request === 'function' && input instanceof Request && input.body != null && (!init || init.body == null)) {
      stats.roadBRequests += 1
      return NativeFetch(input, init)
    }
    if (init && init.body != null) {
      if (typeof init.body === 'string') {
        bodyPromise = Promise.resolve(new TextEncoder().encode(init.body))
      } else if (init.body instanceof Uint8Array) {
        bodyPromise = Promise.resolve(init.body)
      } else if (init.body instanceof ArrayBuffer) {
        bodyPromise = Promise.resolve(new Uint8Array(init.body))
      } else {
        stats.roadBRequests += 1
        return NativeFetch(input, init)
      }
    }

    return bodyPromise.then(function (bodyBytes) {
      return new Promise(function (resolve, reject) {
        if (mode !== 'direct' || !dc || dc.readyState !== 'open') {
          stats.roadBRequests += 1
          NativeFetch(input, init).then(resolve, reject)
          return
        }
        stats.directRequests += 1
        pendingHttp.set(id, {
          path: parsed.pathname,
          started: false,
          nonIdempotent: !isIdempotent,
          resolve: resolve,
          reject: reject,
          controller: null,
          fallback: function () {
            stats.roadBRequests += 1
            NativeFetch(input, init).then(resolve, reject)
          }
        })
        try {
          if (bodyBytes && bodyBytes.length > MAX_CHUNK_BYTES) {
            dc.send(JSON.stringify({ t: 'reqStart', id: id, method: method, path: parsed.pathname + parsed.search, headers: hdrs }))
            for (var off = 0; off < bodyBytes.length; off += MAX_CHUNK_BYTES) {
              var slice = bodyBytes.subarray(off, Math.min(bodyBytes.length, off + MAX_CHUNK_BYTES))
              dc.send(JSON.stringify({ t: 'reqChunk', id: id, dataB64: bytesToB64(slice) }))
            }
            dc.send(JSON.stringify({ t: 'reqEnd', id: id }))
          } else {
            var bodyB64 = bodyBytes && bodyBytes.length > 0 ? bytesToB64(bodyBytes) : ''
            dc.send(JSON.stringify({ t: 'req', id: id, method: method, path: parsed.pathname + parsed.search, headers: hdrs, bodyB64: bodyB64 }))
          }
        } catch (e) {
          pendingHttp.delete(id)
          fallbackToRoadB('req-send-err', true)
          stats.roadBRequests += 1
          NativeFetch(input, init).then(resolve, reject)
        }
      })
    })
  }

  window.WebSocket = function DirectAwareWebSocket(url, protocols) {
    var parsed
    try { parsed = new URL(url, window.location.origin) } catch (e) { return new NativeWebSocket(url, protocols) }
    var expectedWsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    if (parsed.host !== window.location.host || parsed.protocol !== expectedWsProto || isRoadBOnlyPath(parsed.pathname) || mode !== 'direct' || !dc || dc.readyState !== 'open') {
      return protocols !== undefined ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url)
    }

    var id = 'w' + (++reqSeq)
    var listeners = { open: [], message: [], close: [], error: [] }
    function dispatchWs(evName, propName, evObj) {
      var propFn = wsObj[propName]
      if (typeof propFn === 'function') propFn(evObj)
      var list = listeners[evName] ? listeners[evName].slice() : []
      if (listeners[evName]) {
        listeners[evName] = listeners[evName].filter(function (item) {
          return !item.once || list.indexOf(item) === -1
        })
      }
      for (var li = 0; li < list.length; li += 1) {
        list[li].fn(evObj)
      }
    }
    var wsObj = {
      CONNECTING: WS_CONNECTING,
      OPEN: WS_OPEN,
      CLOSING: WS_CLOSING,
      CLOSED: WS_CLOSED,
      readyState: WS_CONNECTING,
      bufferedAmount: 0,
      extensions: '',
      url: parsed.href,
      protocol: '',
      binaryType: 'blob',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      _rxChunks: null,
      addEventListener: function (ev, fn, opts) {
        if (listeners[ev] && typeof fn === 'function') {
          listeners[ev].push({ fn: fn, once: Boolean(opts && opts.once) })
        }
      },
      removeEventListener: function (ev, fn) {
        if (!listeners[ev]) return
        listeners[ev] = listeners[ev].filter(function (f) { return f.fn !== fn })
      },
      send: function (data) {
        if (wsObj.readyState !== WS_OPEN || !dc || dc.readyState !== 'open') throw new Error('WebSocket is not open')
        var isBin = typeof data !== 'string'
        var bytes = isBin
          ? (data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
          : new TextEncoder().encode(String(data))
        if (bytes.length <= MAX_CHUNK_BYTES) {
          dc.send(JSON.stringify({ t: 'wsFrame', id: id, dataB64: bytesToB64(bytes), binary: isBin }))
          return
        }
        var total = Math.ceil(bytes.length / MAX_CHUNK_BYTES)
        for (var seq = 0, off = 0; off < bytes.length; seq += 1, off += MAX_CHUNK_BYTES) {
          var slice = bytes.subarray(off, Math.min(bytes.length, off + MAX_CHUNK_BYTES))
          dc.send(JSON.stringify({ t: 'wsFrameChunk', id: id, seq: seq, total: total, binary: isBin, dataB64: bytesToB64(slice) }))
        }
      },
      close: function (code, reason) {
        if (wsObj.readyState >= WS_CLOSING) return
        wsObj.readyState = WS_CLOSING
        pendingWs.delete(id)
        wsObj._rxChunks = null
        try { if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ t: 'wsClose', id: id })) } catch (e) {}
        wsObj._closeFromBridge(code || 1000, reason || '')
      },
      _openFromBridge: function () {
        wsObj.readyState = WS_OPEN
        dispatchWs('open', 'onopen', { type: 'open' })
      },
      _messageFromBridge: function (bytes, isBin) {
        var data = isBin
          ? (wsObj.binaryType === 'blob' && typeof Blob === 'function' ? new Blob([bytes]) : bytes.slice().buffer)
          : new TextDecoder().decode(bytes)
        dispatchWs('message', 'onmessage', { type: 'message', data: data })
      },
      _closeFromBridge: function (code, reason) {
        if (wsObj.readyState === WS_CLOSED) return
        wsObj.readyState = WS_CLOSED
        wsObj._rxChunks = null
        if (code === 1006) {
          dispatchWs('error', 'onerror', { type: 'error' })
        }
        dispatchWs('close', 'onclose', {
          type: 'close',
          code: code,
          reason: reason,
          wasClean: code === 1000
        })
      }
    }
    pendingWs.set(id, wsObj)
    try {
      dc.send(JSON.stringify({ t: 'wsOpen', id: id, path: parsed.pathname + parsed.search }))
    } catch (e) {
      pendingWs.delete(id)
      return protocols !== undefined ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url)
    }
    return wsObj
  }
  window.WebSocket.CONNECTING = WS_CONNECTING
  window.WebSocket.OPEN = WS_OPEN
  window.WebSocket.CLOSING = WS_CLOSING
  window.WebSocket.CLOSED = WS_CLOSED

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
        fallbackToRoadB('visibility-hidden', false)
      } else {
        fallbackToRoadB('visibility-resume', true)
      }
    })
  }

  connectDirect()
})()
