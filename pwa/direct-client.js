(function () {
  'use strict'
  var pwa = window.__DSH_PWA__
  if (!pwa || !pwa.hosted) return
  if (typeof window.RTCPeerConnection !== 'function') return

  var NativeFetch = window.fetch.bind(window)
  var NativeWebSocket = window.WebSocket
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
    if (mode === 'direct') stats.fallbacks += 1
    mode = 'road-b'
    stats.mode = 'road-b'
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    pendingHttp.forEach(function (entry) {
      if (entry.started) {
        try { entry.controller.error(new Error('direct-fallback:' + reason)) } catch (e) {}
      } else {
        entry.fallback()
      }
    })
    pendingHttp.clear()
    pendingWs.forEach(function (ws) { ws._closeFromBridge(1006, reason) })
    pendingWs.clear()
    try { if (dc) dc.close() } catch (e) {}
    try { if (pc) pc.close() } catch (e) {}
    dc = null
    pc = null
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
    var t = msg.t
    if (t === 'pong') {
      lastPongAt = Date.now()
      if (typeof msg.ts === 'number') stats.rttMs = Math.max(0, Date.now() - msg.ts)
      return
    }
    var id = msg.id
    if (t === 'res') {
      var h = pendingHttp.get(id)
      if (!h) return
      h.started = true
      var headers = new Headers(msg.headers || {})
      var stream = new ReadableStream({
        start: function (controller) { h.controller = controller }
      })
      h.resolve(new Response(stream, { status: msg.status || 200, headers: headers }))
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
      return
    }
    var ws = pendingWs.get(id)
    if (ws) {
      if (t === 'wsOpenAck') ws._openFromBridge()
      else if (t === 'wsFrame') ws._messageFromBridge(msg.dataB64 ? b64ToBytes(msg.dataB64) : new Uint8Array(0), Boolean(msg.binary))
      else if (t === 'wsClose') {
        pendingWs.delete(id)
        ws._closeFromBridge(msg.code || 1000, msg.reason || '')
      }
    }
  }

  function connectDirect() {
    if (connecting) return
    connecting = true
    var stuns = Array.isArray(pwa.hosted.stunServers) ? pwa.hosted.stunServers : []
    var iceServers = stuns.map(function (u) { return { urls: u } })
    var peer = new RTCPeerConnection({ iceServers: iceServers })
    var channel = peer.createDataChannel('dsh-direct')
    pc = peer
    dc = channel

    channel.onopen = function () {
      if (dc !== channel) return
      mode = 'direct'
      stats.mode = 'direct'
      restartAttempt = 0
      startWatchdog()
    }
    channel.onclose = function () { if (dc === channel) fallbackToRoadB('dc-closed', true) }
    channel.onerror = function () { if (dc === channel) fallbackToRoadB('dc-error', true) }
    channel.onmessage = onDcMessage
    peer.oniceconnectionstatechange = function () {
      if (pc !== peer) return
      if (peer.iceConnectionState === 'failed' || peer.iceConnectionState === 'closed' || peer.iceConnectionState === 'disconnected') {
        fallbackToRoadB('ice-' + peer.iceConnectionState, true)
      }
    }

    var localCands = []
    peer.onicecandidate = function (ev) {
      if (ev.candidate) localCands.push({ candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid })
    }

    peer.createOffer().then(function (offer) {
      return peer.setLocalDescription(offer).then(function () {
        if (peer.iceGatheringState === 'complete') return
        return new Promise(function (resolve) {
          var timer = setTimeout(resolve, 400)
          peer.onicegatheringstatechange = function () {
            if (peer.iceGatheringState === 'complete') { clearTimeout(timer); resolve() }
          }
        })
      }).then(function () {
        return NativeFetch('/pwa/direct/signal', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            offerSdp: peer.localDescription ? peer.localDescription.sdp : offer.sdp,
            offerType: 'offer',
            candidates: localCands,
            stunServers: stuns,
            sessionId: sessionId
          })
        })
      })
    }).then(function (res) {
      if (!res.ok) throw new Error('signal-' + res.status)
      return res.json()
    }).then(function (ans) {
      connecting = false
      if (!ans || !ans.ok || !ans.answerSdp) {
        fallbackToRoadB('no-answer', true)
        return null
      }
      sessionId = ans.sessionId || sessionId
      return peer.setRemoteDescription({ type: ans.answerType || 'answer', sdp: ans.answerSdp }).then(function () {
        if (Array.isArray(ans.candidates)) {
          ans.candidates.forEach(function (c) {
            if (c && c.candidate) peer.addIceCandidate({ candidate: c.candidate, sdpMid: c.mid || '0' }).catch(function () {})
          })
        }
      })
    }).catch(function () {
      connecting = false
      fallbackToRoadB('signal-error', true)
    })
  }

  function isRoadBOnlyPath(pathname) {
    return pathname.indexOf('/pwa/') === 0 || pathname.indexOf('/lan-gate/') === 0
  }

  window.fetch = function (input, init) {
    var urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '')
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
    var hdrs = {}
    var rawHdrs = (init && init.headers) || (input && input.headers)
    if (rawHdrs && typeof rawHdrs.forEach === 'function') {
      rawHdrs.forEach(function (v, k) { hdrs[k] = v })
    } else if (rawHdrs && typeof rawHdrs === 'object') {
      Object.keys(rawHdrs).forEach(function (k) { hdrs[k] = String(rawHdrs[k]) })
    }
    var bodyPromise = Promise.resolve('')
    if (init && init.body != null) {
      if (typeof init.body === 'string') {
        bodyPromise = Promise.resolve(bytesToB64(new TextEncoder().encode(init.body)))
      } else if (init.body instanceof Uint8Array) {
        bodyPromise = Promise.resolve(bytesToB64(init.body))
      } else if (init.body instanceof ArrayBuffer) {
        bodyPromise = Promise.resolve(bytesToB64(new Uint8Array(init.body)))
      }
    }

    return bodyPromise.then(function (bodyB64) {
      return new Promise(function (resolve, reject) {
        if (mode !== 'direct' || !dc || dc.readyState !== 'open') {
          stats.roadBRequests += 1
          NativeFetch(input, init).then(resolve, reject)
          return
        }
        stats.directRequests += 1
        pendingHttp.set(id, {
          started: false,
          resolve: resolve,
          reject: reject,
          controller: null,
          fallback: function () {
            stats.roadBRequests += 1
            NativeFetch(input, init).then(resolve, reject)
          }
        })
        try {
          dc.send(JSON.stringify({ t: 'req', id: id, method: method, path: parsed.pathname + parsed.search, headers: hdrs, bodyB64: bodyB64 }))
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
    var wsObj = {
      readyState: 0,
      url: parsed.href,
      protocol: '',
      binaryType: 'blob',
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      addEventListener: function (ev, fn) { if (listeners[ev]) listeners[ev].push(fn) },
      removeEventListener: function (ev, fn) {
        if (!listeners[ev]) return
        listeners[ev] = listeners[ev].filter(function (f) { return f !== fn })
      },
      send: function (data) {
        if (wsObj.readyState !== 1 || !dc || dc.readyState !== 'open') throw new Error('WebSocket is not open')
        var isBin = typeof data !== 'string'
        var bytes = isBin
          ? (data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
          : new TextEncoder().encode(String(data))
        dc.send(JSON.stringify({ t: 'wsFrame', id: id, dataB64: bytesToB64(bytes), binary: isBin }))
      },
      close: function (code, reason) {
        if (wsObj.readyState >= 2) return
        wsObj.readyState = 2
        pendingWs.delete(id)
        try { if (dc && dc.readyState === 'open') dc.send(JSON.stringify({ t: 'wsClose', id: id })) } catch (e) {}
        wsObj._closeFromBridge(code || 1000, reason || '')
      },
      _openFromBridge: function () {
        wsObj.readyState = 1
        var ev = { type: 'open' }
        if (typeof wsObj.onopen === 'function') wsObj.onopen(ev)
        listeners.open.forEach(function (f) { f(ev) })
      },
      _messageFromBridge: function (bytes, isBin) {
        var data = isBin ? bytes.buffer : new TextDecoder().decode(bytes)
        var ev = { type: 'message', data: data }
        if (typeof wsObj.onmessage === 'function') wsObj.onmessage(ev)
        listeners.message.forEach(function (f) { f(ev) })
      },
      _closeFromBridge: function (code, reason) {
        if (wsObj.readyState === 3) return
        wsObj.readyState = 3
        var ev = { type: 'close', code: code, reason: reason }
        if (typeof wsObj.onclose === 'function') wsObj.onclose(ev)
        listeners.close.forEach(function (f) { f(ev) })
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

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        fallbackToRoadB('visibility-hidden', false)
      } else {
        fallbackToRoadB('visibility-resume', true)
      }
    })
  }

  connectDirect()
})()
