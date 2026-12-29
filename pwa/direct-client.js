(function () {
  'use strict'
  var pwa = window.__DSH_PWA__
  if (!pwa || !pwa.hosted) return
  if (typeof window.RTCPeerConnection !== 'function') return
  if (window.__DSH_DIRECT_CLIENT_STARTED__) return

  function getIceUrlUtils() {
    return (window && window.__DSH_ICE_URL_UTILS__) ||
      (typeof globalThis !== 'undefined' && globalThis.__DSH_ICE_URL_UTILS__) ||
      null
  }

  function isPreloadAuthLost() {
    try {
      return Boolean(window.__DSH_PWA__ && window.__DSH_PWA__.authLost === true)
    } catch (e) {
      return false
    }
  }

  var booted = false

  function bootDirectClient(iceUrlUtils) {
    if (booted || window.__DSH_DIRECT_CLIENT_STARTED__ || isPreloadAuthLost()) return
    booted = true
    window.__DSH_DIRECT_CLIENT_STARTED__ = true

  var NativeFetch = window.fetch.bind(window)
  var NativeWebSocket = window.WebSocket
  var MAX_CHUNK_BYTES = 16384
  var BINARY_PROTOCOL_VERSION = 2
  var BIN_MAGIC_0 = 0x5a
  var BIN_MAGIC_1 = 0x52
  var BIN_FRAME_REQ_CHUNK = 0x01
  var BIN_FRAME_RES_CHUNK = 0x02
  var BIN_FRAME_WS_FRAME = 0x03
  var BIN_FRAME_WS_FRAME_CHUNK = 0x04
  var BIN_FLAG_WS_BINARY = 0x01
  var WS_CONNECTING = 0
  var WS_OPEN = 1
  var WS_CLOSING = 2
  var WS_CLOSED = 3
  var mode = 'road-b' // 'road-b' | 'direct'
  var pc = null
  var dc = null
  var dcBinaryEnabled = false
  var dcHelloSent = false
  var dcHelloReceived = false
  var dcReqCancelSupported = false
  var sessionId = null
  var pendingHttp = new Map() // id -> { resolve, reject, controller, writer }
  var pendingWs = new Map()   // id -> wrapper
  var reqSeq = 0
  var pingTimer = null
  var lastPongAt = 0
  var restartTimer = null
  var iceConnectTimer = null
  var iceDisconnectTimer = null
  var hiddenReleaseTimer = null
  var resumeProbeTimer = null
  var networkChangeTimer = null
  var stableDirectTimer = null
  var hiddenAt = 0
  var restartAttempt = 0
  var consecutiveIceFailures = 0
  var relayAttemptsRemaining = 0
  var lastAttemptPolicy = 'all'
  var ICE_RELAY_FALLBACK_THRESHOLD = 1
  var ICE_RELAY_MAX_CONSECUTIVE_ATTEMPTS = 2
  var connecting = false
  var connectToken = 0
  var directDisabled = false
  var authLost = false
  var activeIceCancel = null
  var activeGatherCancel = null
  var activeSignalCancel = null
  var HEARTBEAT_INTERVAL_MS = 500
  var HEARTBEAT_TIMEOUT_MS = 4500
  var HIDDEN_RELEASE_MS = 5000
  var RESUME_PROBE_TIMEOUT_MS = 2500
  var NETWORK_CHANGE_DEBOUNCE_MS = 300
  var STABLE_DIRECT_MS = 15000
  var DC_BUFFERED_LOW_THRESHOLD = 64 * 1024
  var DC_BUFFERED_HIGH_WATER = 256 * 1024
  var DC_DRAIN_POLL_MS = 15
  var DC_OUT_QUEUE_MAX_ITEMS = 4096
  var DC_OUT_QUEUE_MAX_BYTES = 16 * 1024 * 1024
  var WS_CLOSE_DRAIN_TIMEOUT_MS = 5000
  var dcOutQueue = []
  var dcOutQueueHead = 0
  var dcOutQueuedBytes = 0
  var dcDrainTimer = null
  var dcDrainWaiters = []
  var dcPumping = false
  var sharedTextEncoder = null
  var sharedTextDecoder = null

  function getTextEncoder() {
    if (!sharedTextEncoder) sharedTextEncoder = new TextEncoder()
    return sharedTextEncoder
  }

  function getTextDecoder() {
    if (!sharedTextDecoder) sharedTextDecoder = new TextDecoder()
    return sharedTextDecoder
  }

  function emptyCandidateCounts() {
    return { host: 0, srflx: 0, prflx: 0, relay: 0, other: 0 }
  }

  var stats = {
    state: 'idle',
    mode: 'road-b',
    directRequests: 0,
    roadBRequests: 0,
    fallbacks: 0,
    iceRestarts: 0,
    rttMs: null,
    selectedCandidatePairType: null,
    localCandidateType: null,
    remoteCandidateType: null,
    localCandidatesByType: emptyCandidateCounts(),
    remoteCandidatesByType: emptyCandidateCounts(),
    turnConfigured: false,
    lastGatherHasRelay: false,
    iceTransportPolicy: 'all',
    addIceCandidateErrors: 0,
    iceConfigFallbacks: 0,
    lastFailureReason: null,
    failureCounts: {}
  }

  var MAX_FAILURE_REASON_CHARS = 48
  var MAX_FAILURE_REASON_KEYS = 16

  // Closed vocabulary for failureCounts. Anything a server, network, or
  // getStats() returns that is not listed here folds into 'other'.
  var FAILURE_REASONS = {
    'ice-config-fallback': true,
    'add-ice-candidate-error': true,
    'sdp-offer-error': true,
    'sdp-answer-error': true,
    'signal-timeout': true,
    'signal-network-error': true,
    'signal-parse-error': true,
    'signal-error': true,
    'no-answer': true,
    'dc-closed': true,
    'dc-error': true,
    'pc-init-error': true,
    'pc-failed': true,
    'pc-closed': true,
    'ice-failed': true,
    'ice-closed': true,
    'ice-disconnected': true,
    'ice-connect-timeout': true,
    'heartbeat-timeout': true,
    'ping-send-failed': true,
    'req-send-err': true,
    'ws-send-err': true,
    'dc-send-overflow': true,
    'direct-auth-rejected': true,
    'ws-chunk-mismatch': true,
    'missing-offer': true,
    'invalid-offer': true,
    'pc-init-failed': true,
    'bridge-closed': true,
    'revoked': true,
    'device-revoked': true,
    'session-closed': true,
    'answer-timeout': true,
    'upstream-invalid': true,
    'upstream-unreachable': true
  }

  // Expected lifecycle transitions: they move the connection but are not
  // failures and never enter failureCounts.
  var LIFECYCLE_REASONS = {
    'visibility-hidden': true,
    'visibility-resume': true,
    'visibility-liveness-timeout': true,
    'visibility-ping-failed': true,
    'network-online': true,
    'network-change': true,
    'session-cap-reached': true,
    'datachannel-unavailable': true,
    'direct-unavailable': true
  }

  var CANDIDATE_TYPES = { host: true, srflx: true, prflx: true, relay: true }
  var ICE_FAILURE_REASONS = { 'ice-failed': true, 'pc-failed': true, 'ice-connect-timeout': true }
  var PHASE_HINTS = { 'boot': true, 'ice-restart': true, 'channel-open': true }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key)
  }

  function normalizeCandidateType(raw) {
    var value = typeof raw === 'string' ? raw.toLowerCase() : ''
    return hasOwn(CANDIDATE_TYPES, value) ? value : 'unknown'
  }

  function isAllowedFailureReason(raw) {
    return hasOwn(FAILURE_REASONS, raw) || /^signal-\d{3}$/.test(raw)
  }

  function sanitizeDiagReason(reason) {
    var raw = String(reason || '')
    if (raw === '') return ''
    if (raw === 'auth-lost' && authLost) return raw
    if (isAllowedFailureReason(raw) || hasOwn(LIFECYCLE_REASONS, raw) || hasOwn(PHASE_HINTS, raw)) return raw
    return 'other'
  }

  function sanitizeIceDiagReason(subReason) {
    var raw = String(subReason || '')
    if (raw === 'no-fetch' || raw === 'timeout' || raw === 'fetch-error'
      || raw === 'invalid-response' || raw === 'http-error' || raw === 'fallback') return raw
    if (/^http-\d{3}$/.test(raw)) return raw
    return 'other'
  }

  function recordFailure(reason) {
    var raw = String(reason || '')
    if (raw === '' || hasOwn(LIFECYCLE_REASONS, raw) || (raw === 'auth-lost' && authLost)) return
    var key = isAllowedFailureReason(raw) ? raw : 'other'
    if (key.length > MAX_FAILURE_REASON_CHARS) key = 'other'
    if (!Object.prototype.hasOwnProperty.call(stats.failureCounts, key)) {
      // One slot is always reserved for 'other'.
      var named = 0
      for (var name in stats.failureCounts) {
        if (Object.prototype.hasOwnProperty.call(stats.failureCounts, name) && name !== 'other') named += 1
      }
      if (key !== 'other' && named >= MAX_FAILURE_REASON_KEYS - 1) key = 'other'
    }
    stats.lastFailureReason = key
    stats.failureCounts[key] = (stats.failureCounts[key] || 0) + 1
  }

  function inspectSelectedCandidatePair(peer) {
    if (!peer || typeof peer.getStats !== 'function') return
    try {
      Promise.resolve(peer.getStats()).then(function (report) {
        if (pc !== peer || !report || typeof report.forEach !== 'function') return
        var selectedPair = null
        var transportSelectedId = null
        var localById = {}
        var remoteById = {}
        var pairs = []
        report.forEach(function (entry) {
          if (!entry || typeof entry !== 'object') return
          if (entry.type === 'transport' && entry.selectedCandidatePairId) {
            transportSelectedId = entry.selectedCandidatePairId
          } else if (entry.type === 'candidate-pair') {
            pairs.push(entry)
          } else if (entry.type === 'local-candidate' && entry.id) {
            localById[entry.id] = entry
          } else if (entry.type === 'remote-candidate' && entry.id) {
            remoteById[entry.id] = entry
          }
        })
        for (var i = 0; i < pairs.length; i++) {
          var p = pairs[i]
          if (transportSelectedId && p.id === transportSelectedId) { selectedPair = p; break }
          if (p.selected === true || (p.nominated === true && p.state === 'succeeded')) {
            selectedPair = p
            if (p.selected === true) break
          }
        }
        if (!selectedPair) {
          for (var j = 0; j < pairs.length; j++) {
            if (pairs[j].state === 'succeeded') { selectedPair = pairs[j]; break }
          }
        }
        if (!selectedPair) return
        var localCand = selectedPair.localCandidateId ? localById[selectedPair.localCandidateId] : null
        var remoteCand = selectedPair.remoteCandidateId ? remoteById[selectedPair.remoteCandidateId] : null
        var localType = localCand ? normalizeCandidateType(localCand.candidateType) : null
        var remoteType = remoteCand ? normalizeCandidateType(remoteCand.candidateType) : null
        stats.localCandidateType = localType
        stats.remoteCandidateType = remoteType
        if (localType && remoteType) {
          stats.selectedCandidatePairType = localType + '/' + remoteType
        } else if (localType || remoteType) {
          stats.selectedCandidatePairType = localType || remoteType
        }
      }).catch(function () {})
    } catch (e) {}
  }

  function emitConnectionState(phase, reason) {
    var safeReason = sanitizeDiagReason(reason)
    var detail = {
      phase: phase,
      mode: mode,
      reason: safeReason,
      updatedAt: Date.now()
    }
    pwa.connectionState = detail
    if (typeof pwa.diag === 'function' && !isAuthLost()) {
      pwa.diag('rtc-' + phase, safeReason)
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
    return Object.assign({}, stats, {
      failureCounts: Object.assign({}, stats.failureCounts),
      localCandidatesByType: Object.assign({}, stats.localCandidatesByType),
      remoteCandidatesByType: Object.assign({}, stats.remoteCandidatesByType),
      state: dc ? dc.readyState : (pc ? pc.iceConnectionState : 'idle'),
      mode: mode
    })
  }

  var B64_CHUNK = 0x2000

  function b64ToBytes(b64) {
    if (!b64) return new Uint8Array(0)
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(b64)
    var bin = atob(b64)
    var arr = new Uint8Array(bin.length)
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    return arr
  }

  function bytesToB64(bytes) {
    var len = bytes ? bytes.length : 0
    if (len === 0) return ''
    if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
    var s = ''
    for (var i = 0; i < len; i += B64_CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(len, i + B64_CHUNK)))
    }
    return btoa(s)
  }

  function encodeBinaryDataFrame(type, flags, id, payload, seq, total) {
    var idBytes = getTextEncoder().encode(String(id))
    if (idBytes.length === 0 || idBytes.length > 255) return null
    var isChunk = type === BIN_FRAME_WS_FRAME_CHUNK
    var headerLen = 5 + idBytes.length + (isChunk ? 8 : 0)
    var payloadLen = payload ? payload.byteLength : 0
    var out = new Uint8Array(headerLen + payloadLen)
    out[0] = BIN_MAGIC_0
    out[1] = BIN_MAGIC_1
    out[2] = type
    out[3] = flags & 0xff
    out[4] = idBytes.length
    out.set(idBytes, 5)
    var off = 5 + idBytes.length
    if (isChunk) {
      var s = seq >>> 0
      var t = total >>> 0
      out[off] = (s >>> 24) & 0xff
      out[off + 1] = (s >>> 16) & 0xff
      out[off + 2] = (s >>> 8) & 0xff
      out[off + 3] = s & 0xff
      out[off + 4] = (t >>> 24) & 0xff
      out[off + 5] = (t >>> 16) & 0xff
      out[off + 6] = (t >>> 8) & 0xff
      out[off + 7] = t & 0xff
      off += 8
    }
    if (payloadLen > 0) out.set(payload, off)
    return out
  }

  function readUint32BE(bytes, off) {
    return (((bytes[off] << 24) >>> 0) + (bytes[off + 1] << 16) + (bytes[off + 2] << 8) + bytes[off + 3]) >>> 0
  }

  function getDcBufferedAmount(channel) {
    if (!channel) return 0
    var n = channel.bufferedAmount
    return typeof n === 'number' && n >= 0 ? n : 0
  }

  function isDcBackpressured(channel) {
    return getDcBufferedAmount(channel) >= DC_BUFFERED_HIGH_WATER
  }

  function dcOutQueueLength() {
    return dcOutQueue.length - dcOutQueueHead
  }

  function clearDcDrainTimer() {
    if (dcDrainTimer) {
      clearTimeout(dcDrainTimer)
      dcDrainTimer = null
    }
  }

  function armDcDrainTimer(channel) {
    if (dcDrainTimer || dc !== channel || !channel || channel.readyState !== 'open') return
    dcDrainTimer = setTimeout(function () {
      dcDrainTimer = null
      if (dc !== channel) return
      pumpDcOutbound(channel)
    }, DC_DRAIN_POLL_MS)
  }

  function clearDcOutbound(reason) {
    clearDcDrainTimer()
    for (var i = dcOutQueueHead; i < dcOutQueue.length; i += 1) {
      var item = dcOutQueue[i]
      dcOutQueue[i] = null
      if (item && typeof item.onAbort === 'function') {
        try { item.onAbort(reason) } catch (e) {}
      }
    }
    dcOutQueue.length = 0
    dcOutQueueHead = 0
    dcOutQueuedBytes = 0
    dcPumping = false
    if (dcDrainWaiters.length > 0) {
      var waiters = dcDrainWaiters.slice()
      dcDrainWaiters.length = 0
      var err = new Error('dc-closed:' + (reason || 'closed'))
      for (var w = 0; w < waiters.length; w += 1) {
        try { waiters[w].reject(err) } catch (e2) {}
      }
    }
  }

  function makeAbortError(signal) {
    if (signal && signal.reason !== undefined) return signal.reason
    if (typeof DOMException === 'function') {
      try { return new DOMException('The operation was aborted.', 'AbortError') } catch (e) {}
    }
    var err = new Error('The operation was aborted.')
    err.name = 'AbortError'
    return err
  }

  function removeDcDrainWaiter(waiter) {
    var idx = dcDrainWaiters.indexOf(waiter)
    if (idx !== -1) dcDrainWaiters.splice(idx, 1)
    if (dcDrainWaiters.length === 0 && dcOutQueueLength() === 0) {
      clearDcDrainTimer()
    }
  }

  function purgeCancelledDcFrames(channel) {
    if (dcOutQueueHead >= dcOutQueue.length) {
      if (dcOutQueue.length > 0) {
        dcOutQueue.length = 0
        dcOutQueueHead = 0
        dcOutQueuedBytes = 0
      }
      if (dcDrainWaiters.length === 0) clearDcDrainTimer()
      return
    }
    var nextQueue = []
    var nextBytes = 0
    var removedAny = false
    for (var i = dcOutQueueHead; i < dcOutQueue.length; i += 1) {
      var item = dcOutQueue[i]
      if (!item) {
        removedAny = true
        continue
      }
      if (typeof item.isCancelled === 'function' && item.isCancelled()) {
        removedAny = true
        continue
      }
      nextQueue.push(item)
      nextBytes += item.bytes
    }
    if (removedAny || dcOutQueueHead > 0) {
      dcOutQueue = nextQueue
      dcOutQueueHead = 0
      dcOutQueuedBytes = nextBytes
    }
    if (dcOutQueue.length === 0) {
      if (dcDrainWaiters.length === 0) {
        clearDcDrainTimer()
      } else if (!dcPumping && channel && dc === channel && channel.readyState === 'open' && !isDcBackpressured(channel)) {
        pumpDcOutbound(channel)
      }
    }
  }

  function pumpDcOutbound(channel) {
    if (dcPumping || !channel || dc !== channel || channel.readyState !== 'open') return
    dcPumping = true
    try {
      while (dcOutQueueHead < dcOutQueue.length) {
        if (dc !== channel || channel.readyState !== 'open') break
        var item = dcOutQueue[dcOutQueueHead]
        if (!item) {
          dcOutQueueHead += 1
          continue
        }
        if (typeof item.isCancelled === 'function' && item.isCancelled()) {
          dcOutQueue[dcOutQueueHead] = null
          dcOutQueueHead += 1
          dcOutQueuedBytes = Math.max(0, dcOutQueuedBytes - item.bytes)
          continue
        }
        if (isDcBackpressured(channel)) {
          armDcDrainTimer(channel)
          break
        }
        dcOutQueue[dcOutQueueHead] = null
        dcOutQueueHead += 1
        dcOutQueuedBytes = Math.max(0, dcOutQueuedBytes - item.bytes)
        try {
          channel.send(item.payload)
        } catch (e) {
          dcPumping = false
          fallbackToRoadB(item.errReason || 'ws-send-err', true)
          return
        }
        if (typeof item.onSent === 'function') {
          try { item.onSent() } catch (e2) {}
        }
      }
      if (dcOutQueueHead >= dcOutQueue.length) {
        dcOutQueue.length = 0
        dcOutQueueHead = 0
        dcOutQueuedBytes = 0
      } else if (dcOutQueueHead >= 256 && dcOutQueueHead * 2 >= dcOutQueue.length) {
        dcOutQueue = dcOutQueue.slice(dcOutQueueHead)
        dcOutQueueHead = 0
      }
      if (dcDrainWaiters.length > 0) {
        if (dc === channel && channel.readyState === 'open' && dcOutQueueHead >= dcOutQueue.length && !isDcBackpressured(channel)) {
          clearDcDrainTimer()
          var readyWaiters = dcDrainWaiters.slice()
          dcDrainWaiters.length = 0
          for (var wi = 0; wi < readyWaiters.length; wi += 1) {
            try { readyWaiters[wi].resolve() } catch (e3) {}
          }
        } else if (dc === channel && channel.readyState === 'open') {
          armDcDrainTimer(channel)
        }
      } else if (dcOutQueueHead >= dcOutQueue.length) {
        clearDcDrainTimer()
      }
    } finally {
      dcPumping = false
    }
  }

  function waitForDcDrain(channel, signal, onCancel) {
    return new Promise(function (resolve, reject) {
      if (signal && signal.aborted) {
        reject(makeAbortError(signal))
        return
      }
      if (!channel || dc !== channel || channel.readyState !== 'open' || mode !== 'direct') {
        reject(new Error('dc-closed:not-open'))
        return
      }
      if (dcOutQueueLength() === 0 && !isDcBackpressured(channel)) {
        resolve()
        return
      }
      var settled = false
      var onAbort = null
      function cleanup() {
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort) } catch (e) {}
        }
        onAbort = null
      }
      var waiter = {
        resolve: function () {
          if (settled) return
          settled = true
          cleanup()
          resolve()
        },
        reject: function (err) {
          if (settled) return
          settled = true
          cleanup()
          reject(err)
        }
      }
      function cancelWaiter() {
        if (settled) return
        settled = true
        cleanup()
        removeDcDrainWaiter(waiter)
      }
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = function () {
          if (settled) return
          settled = true
          cleanup()
          removeDcDrainWaiter(waiter)
          reject(makeAbortError(signal))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      dcDrainWaiters.push(waiter)
      if (typeof onCancel === 'function') onCancel(cancelWaiter)
      armDcDrainTimer(channel)
    })
  }

  function enqueueDcFrames(channel, frames, totalBytes, allowOverCap) {
    if (!channel || dc !== channel || channel.readyState !== 'open') return false
    if (!allowOverCap && (dcOutQueueLength() + frames.length > DC_OUT_QUEUE_MAX_ITEMS || dcOutQueuedBytes + totalBytes > DC_OUT_QUEUE_MAX_BYTES)) {
      fallbackToRoadB('dc-send-overflow', true)
      return false
    }
    for (var i = 0; i < frames.length; i += 1) {
      dcOutQueue.push(frames[i])
      dcOutQueuedBytes += frames[i].bytes
    }
    pumpDcOutbound(channel)
    return dc === channel && mode === 'direct'
  }

  function fallbackToRoadB(reason, shouldRestart, immediateRestart) {
    var wasLocalAuthLost = authLost
    connectToken += 1
    clearIceTimers()
    if (resumeProbeTimer) { clearTimeout(resumeProbeTimer); resumeProbeTimer = null }
    if (stableDirectTimer) { clearTimeout(stableDirectTimer); stableDirectTimer = null }
    if (hiddenReleaseTimer) { clearTimeout(hiddenReleaseTimer); hiddenReleaseTimer = null }
    connecting = false
    cancelInFlightHandshake()
    if (reason) {
      recordFailure(reason)
      if (stats.turnConfigured && hasOwn(ICE_FAILURE_REASONS, reason) && lastAttemptPolicy !== 'relay') {
        consecutiveIceFailures += 1
        if (consecutiveIceFailures >= ICE_RELAY_FALLBACK_THRESHOLD) {
          relayAttemptsRemaining = ICE_RELAY_MAX_CONSECUTIVE_ATTEMPTS
          consecutiveIceFailures = 0
        }
      }
    }
    if (mode === 'direct') stats.fallbacks += 1
    mode = 'road-b'
    stats.mode = 'road-b'
    stats.localCandidateType = null
    stats.remoteCandidateType = null
    stats.selectedCandidatePairType = null
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
    clearDcOutbound(reason)
    var channel = dc
    var peer = pc
    dc = null
    pc = null
    dcBinaryEnabled = false
    dcHelloSent = false
    dcHelloReceived = false
    dcReqCancelSupported = false
    var httpList = []
    pendingHttp.forEach(function (entry) { httpList.push(entry) })
    pendingHttp.clear()
    for (var hi = 0; hi < httpList.length; hi += 1) {
      var entry = httpList[hi]
      if (typeof entry.cleanup === 'function') {
        try { entry.cleanup() } catch (e0) {}
      }
      if (entry.signal && entry.signal.aborted) {
        var abortErr = makeAbortError(entry.signal)
        entry.streamClosed = true
        if (entry.started) {
          var abortCtrl = entry.controller
          entry.controller = null
          try { abortCtrl && abortCtrl.error(abortErr) } catch (e) {}
        } else {
          try { entry.reject(abortErr) } catch (e) {}
        }
        continue
      }
      if (entry.started) {
        var entryCtrl = entry.controller
        entry.streamClosed = true
        entry.controller = null
        try { entryCtrl && entryCtrl.error(new Error('direct-fallback:' + reason)) } catch (e) {}
      } else if (entry.nonIdempotent && entry.firstFrameSent) {
        try { entry.reject(new Error('direct-fallback-non-idempotent:' + reason)) } catch (e) {}
      } else {
        try { entry.fallback() } catch (e) { try { entry.reject(e) } catch (e2) {} }
      }
    }
    var wsList = []
    pendingWs.forEach(function (ws) { wsList.push(ws) })
    pendingWs.clear()
    for (var wi = 0; wi < wsList.length; wi += 1) {
      try { wsList[wi]._closeFromBridge(1006, reason) } catch (e) {}
    }
    try { if (channel) channel.close() } catch (e) {}
    try { if (peer) peer.close() } catch (e) {}
    if (!wasLocalAuthLost && isAuthLost()) {
      if (!authLost) stopForAuthLost('auth-lost')
    } else {
      emitConnectionState('road-b', reason)
    }
    if (shouldRestart && !directDisabled && !isAuthLost()) scheduleIceRestart(immediateRestart === true)
  }

  function isAuthLost() {
    if (authLost) return true
    try {
      return Boolean(window.__DSH_PWA__ && window.__DSH_PWA__.authLost === true)
    } catch (e) {
      return false
    }
  }

  function cancelInFlightHandshake() {
    var iceCancel = activeIceCancel
    var gatherCancel = activeGatherCancel
    var signalCancel = activeSignalCancel
    activeIceCancel = null
    activeGatherCancel = null
    activeSignalCancel = null
    if (typeof iceCancel === 'function') { try { iceCancel() } catch (e) {} }
    if (typeof gatherCancel === 'function') { try { gatherCancel() } catch (e) {} }
    if (typeof signalCancel === 'function') { try { signalCancel() } catch (e) {} }
  }

  function stopForAuthLost(reason) {
    if (authLost) return
    authLost = true
    directDisabled = true
    try { pwa.authLost = true } catch (e) {}
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
    if (networkChangeTimer) { clearTimeout(networkChangeTimer); networkChangeTimer = null }
    fallbackToRoadB(reason || 'auth-lost', false)
    cancelInFlightHandshake()
  }

  function scheduleIceRestart(immediate) {
    if (directDisabled || isAuthLost() || restartTimer || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return
    var delay = immediate === true ? 0 : Math.min(30000, 1000 * Math.pow(2, Math.min(4, restartAttempt)))
    if (immediate !== true) restartAttempt += 1
    stats.iceRestarts += 1
    restartTimer = setTimeout(function () {
      restartTimer = null
      connectDirect()
    }, delay)
  }

  function armIceDisconnectTimer(peer) {
    if (iceDisconnectTimer) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (resumeProbeTimer) return
    iceDisconnectTimer = setTimeout(function () {
      iceDisconnectTimer = null
      if (pc !== peer) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (resumeProbeTimer) return
      if (peer.iceConnectionState === 'disconnected') {
        fallbackToRoadB('ice-disconnected', true)
      }
    }, 2000)
  }

  function reconcileIceAfterResume() {
    if (mode !== 'direct' || !pc) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (resumeProbeTimer) return
    var state = pc.iceConnectionState
    if (state === 'connected' || state === 'completed') {
      if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
      return
    }
    if (state === 'disconnected') armIceDisconnectTimer(pc)
  }

  function startWatchdog() {
    if (directDisabled || isAuthLost() || mode !== 'direct' || !dc) return
    if (pingTimer) clearInterval(pingTimer)
    lastPongAt = Date.now()
    pingTimer = setInterval(function () {
      if (!dc || dc.readyState !== 'open') return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (resumeProbeTimer) return
      if (Date.now() - lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        fallbackToRoadB('heartbeat-timeout', true)
        return
      }
      try {
        dc.send(JSON.stringify({ t: 'ping', ts: Date.now() }))
      } catch (e) {
        fallbackToRoadB('ping-send-failed', true)
      }
    }, HEARTBEAT_INTERVAL_MS)
  }

  function sendReqCancel(channel, id) {
    if (mode !== 'direct' || !channel || dc !== channel || channel.readyState !== 'open') return
    try {
      channel.send(JSON.stringify({ t: 'reqCancel', id: id }))
    } catch (e) {}
  }

  function handleResChunk(id, bytes) {
    var hc = pendingHttp.get(id)
    if (!hc || hc.streamClosed || !hc.controller || !bytes || bytes.byteLength <= 0) return
    try {
      hc.controller.enqueue(bytes)
    } catch (e) {
      hc.streamClosed = true
      hc.controller = null
    }
  }

  function handleWsFrame(id, bytes, isBin) {
    var ws = pendingWs.get(id)
    if (ws) ws._messageFromBridge(bytes, isBin)
  }

  function handleWsFrameChunk(id, seq, total, chunkBytes, isBin) {
    var ws = pendingWs.get(id)
    if (!ws) return
    var entry = ws._rxChunks
    if (!entry) {
      if (seq !== 0 || total <= 0 || total > 8192) {
        fallbackToRoadB('ws-chunk-mismatch', true)
        return
      }
      entry = { total: total, binary: isBin, parts: new Array(total), received: 0, bytes: 0 }
      ws._rxChunks = entry
    }
    if (total !== entry.total || seq !== entry.received || seq < 0 || seq >= entry.total || entry.bytes + chunkBytes.byteLength > 64 * 1024 * 1024) {
      ws._rxChunks = null
      fallbackToRoadB('ws-chunk-mismatch', true)
      return
    }
    entry.parts[seq] = chunkBytes
    entry.received += 1
    entry.bytes += chunkBytes.byteLength
    if (entry.received === entry.total) {
      ws._rxChunks = null
      var full = new Uint8Array(entry.bytes)
      var offset = 0
      for (var ci = 0; ci < entry.parts.length; ci += 1) {
        var part = entry.parts[ci]
        full.set(part, offset)
        offset += part.byteLength
      }
      ws._messageFromBridge(full, entry.binary)
    }
  }

  function handleDcBinaryMessage(bytes) {
    if (!dcBinaryEnabled) return
    if (!bytes || bytes.byteLength < 6 || bytes[0] !== BIN_MAGIC_0 || bytes[1] !== BIN_MAGIC_1) return
    var type = bytes[2]
    var flags = bytes[3]
    var idLen = bytes[4]
    if (idLen === 0 || 5 + idLen > bytes.byteLength) return
    var id = getTextDecoder().decode(bytes.subarray(5, 5 + idLen))
    var off = 5 + idLen
    if (type === BIN_FRAME_RES_CHUNK) {
      handleResChunk(id, bytes.subarray(off))
      return
    }
    if (type === BIN_FRAME_WS_FRAME) {
      handleWsFrame(id, bytes.subarray(off), (flags & BIN_FLAG_WS_BINARY) !== 0)
      return
    }
    if (type === BIN_FRAME_WS_FRAME_CHUNK) {
      if (off + 8 > bytes.byteLength) return
      var seq = readUint32BE(bytes, off)
      var total = readUint32BE(bytes, off + 4)
      handleWsFrameChunk(id, seq, total, bytes.subarray(off + 8), (flags & BIN_FLAG_WS_BINARY) !== 0)
    }
  }

  function onDcMessage(ev) {
    var raw = ev ? ev.data : null
    var msg = null
    var binBytes = null
    if (typeof raw === 'string') {
      try { msg = JSON.parse(raw) } catch (e) { return }
      if (!msg || typeof msg !== 'object') return
    } else if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
      binBytes = new Uint8Array(raw)
    } else if (raw && ArrayBuffer.isView(raw)) {
      binBytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    } else {
      return
    }
    var settledResumeProbe = false
    if (resumeProbeTimer) {
      clearTimeout(resumeProbeTimer)
      resumeProbeTimer = null
      settledResumeProbe = true
    }
    lastPongAt = Date.now()
    if (binBytes !== null) {
      if (settledResumeProbe) reconcileIceAfterResume()
      handleDcBinaryMessage(binBytes)
      return
    }
    var t = msg.t
    if (t === 'pong') {
      if (settledResumeProbe) reconcileIceAfterResume()
      if (typeof msg.ts === 'number') stats.rttMs = Math.max(0, Date.now() - msg.ts)
      return
    }
    if (settledResumeProbe) reconcileIceAfterResume()
    if (t === 'hello') {
      var canBin = msg.v === BINARY_PROTOCOL_VERSION && msg.binary === true
      var ackSent = false
      try {
        if (dc && dc.readyState === 'open') {
          dc.send(JSON.stringify({ t: 'helloAck', v: BINARY_PROTOCOL_VERSION, binary: canBin }))
          ackSent = true
        }
      } catch (e) {}
      dcBinaryEnabled = canBin && ackSent
      dcHelloReceived = true
      dcReqCancelSupported = msg.reqCancel === true
      return
    }
    if (t === 'helloAck') {
      if (!dcHelloSent) return
      dcBinaryEnabled = msg.v === BINARY_PROTOCOL_VERSION && msg.binary === true
      dcHelloReceived = true
      dcReqCancelSupported = msg.reqCancel === true
      return
    }
    var id = msg.id
    if (t === 'res') {
      var h = pendingHttp.get(id)
      if (!h || h.started || h.streamClosed) return
      h.started = true
      var status = msg.status || 200
      if (status === 401 && h.path && (h.path.indexOf('/api/') === 0 ||
          h.path === '/_dsh/zen-remote/file-download' || h.path.indexOf('/_dsh/zen-remote/file-download/') === 0 ||
          h.path === '/_dsh/zen-remote/file-ticket' || h.path.indexOf('/_dsh/zen-remote/file-ticket/') === 0)) {
        h.authRejected = true
      }
      var headers = new Headers(msg.headers || {})
      if (status === 101 || status === 204 || status === 205 || status === 304) {
        h.controller = null
        h.resolve(new Response(null, { status: status, headers: headers }))
        return
      }
      var stream = new ReadableStream({
        start: function (controller) { h.controller = controller },
        cancel: function () {
          if (h.streamClosed) return
          h.streamClosed = true
          h.controller = null
          pendingHttp.delete(id)
          if (typeof h.cleanup === 'function') {
            try { h.cleanup() } catch (e) {}
          }
          sendReqCancel(h.channel, id)
          if (h.authRejected && mode === 'direct') {
            fallbackToRoadB('direct-auth-rejected', true)
          }
        }
      })
      h.resolve(new Response(stream, { status: status, headers: headers }))
      return
    }
    if (t === 'resChunk') {
      if (msg.dataB64) {
        handleResChunk(id, b64ToBytes(msg.dataB64))
      }
      return
    }
    if (t === 'resEnd') {
      var he = pendingHttp.get(id)
      if (!he) return
      pendingHttp.delete(id)
      if (typeof he.cleanup === 'function') {
        try { he.cleanup() } catch (e) {}
      }
      var endCtrl = he.controller
      var wasStreamClosed = he.streamClosed
      he.streamClosed = true
      he.controller = null
      if (endCtrl && !wasStreamClosed) {
        try {
          if (msg.error) endCtrl.error(new Error(msg.error))
          else endCtrl.close()
        } catch (e) {}
      }
      if (he.authRejected && mode === 'direct') {
        fallbackToRoadB('direct-auth-rejected', true)
      }
      return
    }
    var ws = pendingWs.get(id)
    if (ws) {
      if (t === 'wsOpenAck') ws._openFromBridge()
      else if (t === 'wsFrame') handleWsFrame(id, msg.dataB64 ? b64ToBytes(msg.dataB64) : new Uint8Array(0), Boolean(msg.binary))
      else if (t === 'wsFrameChunk') {
        var seq = msg.seq | 0
        var total = msg.total | 0
        var chunkBytes = msg.dataB64 ? b64ToBytes(msg.dataB64) : new Uint8Array(0)
        handleWsFrameChunk(id, seq, total, chunkBytes, Boolean(msg.binary))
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

  function sanitizeIceServers(raw) {
    return iceUrlUtils.normalizeIceServerList(raw)
  }

  function sanitizeStunList(raw) {
    return iceUrlUtils.normalizeStunServerList(raw)
  }

  function stunListToIceServers(stuns) {
    return stuns.map(function (url) { return { urls: url } })
  }

  function hasTurnIceServer(servers) {
    return iceUrlUtils.hasTurnIceServer(servers)
  }

  function loadIceConfig(token, callback) {
    var fallbackStuns = sanitizeStunList(pwa.hosted.stunServers)
    var settled = false
    var timer = null
    var ctrl = null
    var cancelIce = function () {
      settled = true
      if (timer) { clearTimeout(timer); timer = null }
      if (activeIceCancel === cancelIce) activeIceCancel = null
      if (ctrl) { try { ctrl.abort() } catch (e) {} }
    }
    var isStale = function () {
      return directDisabled || isAuthLost() || !connecting || token !== connectToken
    }
    var finish = function (iceServers, stuns) {
      if (settled) return
      settled = true
      if (timer) { clearTimeout(timer); timer = null }
      if (activeIceCancel === cancelIce) activeIceCancel = null
      callback(iceServers, stuns)
    }
    var fallback = function (subReason) {
      if (settled) return
      if (isStale()) {
        settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (activeIceCancel === cancelIce) activeIceCancel = null
        return
      }
      stats.iceConfigFallbacks += 1
      recordFailure('ice-config-fallback')
      if (typeof pwa.diag === 'function' && !isAuthLost()) {
        pwa.diag('rtc-ice-config-fallback', sanitizeIceDiagReason(subReason || 'fallback'))
      }
      finish(stunListToIceServers(fallbackStuns), fallbackStuns)
    }
    if (typeof NativeFetch !== 'function') { fallback('no-fetch'); return }
    if (typeof activeIceCancel === 'function') { try { activeIceCancel() } catch (e) {} }
    ctrl = typeof AbortController === 'function' ? new AbortController() : null
    activeIceCancel = cancelIce
    timer = setTimeout(function () {
      if (isStale()) {
        settled = true
        timer = null
        if (activeIceCancel === cancelIce) activeIceCancel = null
        if (ctrl) { try { ctrl.abort() } catch (e) {} }
        return
      }
      if (ctrl) { try { ctrl.abort() } catch (e) {} }
      fallback('timeout')
    }, 3000)
    var init = { method: 'GET', headers: { 'Accept': 'application/json' } }
    if (ctrl) init.signal = ctrl.signal
    var request
    try { request = NativeFetch('/pwa/direct/ice', init) } catch (e) {
      fallback('fetch-error')
      return
    }
    Promise.resolve(request).then(function (res) {
      if (settled) return null
      if (isStale()) {
        settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (activeIceCancel === cancelIce) activeIceCancel = null
        return null
      }
      if (res && (res.status === 401 || res.status === 403)) {
        cancelIce()
        stopForAuthLost('auth-lost')
        return null
      }
      if (!res || !res.ok) {
        var statusErr = new Error('ice-status')
        statusErr.iceFallbackReason = res && typeof res.status === 'number' ? 'http-' + res.status : 'http-error'
        throw statusErr
      }
      return res.json()
    }).then(function (data) {
      if (settled) return
      if (isStale()) {
        settled = true
        if (timer) { clearTimeout(timer); timer = null }
        if (activeIceCancel === cancelIce) activeIceCancel = null
        return
      }
      if (!data || data.ok === false) { fallback('invalid-response'); return }
      var ice = sanitizeIceServers(data.iceServers)
      var stuns = sanitizeStunList(data.stunServers)
      if (stuns.length === 0) stuns = fallbackStuns
      if (ice.length === 0) ice = stunListToIceServers(stuns)
      finish(ice, stuns)
    }).catch(function (err) {
      var reason = err && err.iceFallbackReason ? err.iceFallbackReason : (err && err.name === 'AbortError' ? 'timeout' : 'fetch-error')
      fallback(reason)
    })
  }

  function connectDirect() {
    if (directDisabled || isAuthLost() || connecting) return
    cancelInFlightHandshake()
    connecting = true
    var token = ++connectToken
    stats.localCandidateType = null
    stats.remoteCandidateType = null
    stats.selectedCandidatePairType = null
    stats.localCandidatesByType = emptyCandidateCounts()
    stats.remoteCandidatesByType = emptyCandidateCounts()
    clearIceTimers()
    emitConnectionState(restartAttempt > 0 ? 'reconnecting' : 'connecting', restartAttempt > 0 ? 'ice-restart' : 'boot')
    if (directDisabled || isAuthLost() || !connecting || token !== connectToken) return
    loadIceConfig(token, function (iceServers, stuns) {
      if (directDisabled || isAuthLost() || !connecting || token !== connectToken) return
      startDirectPeer(iceServers, stuns)
    })
  }

  function resetIcePolicyState() {
    consecutiveIceFailures = 0
    relayAttemptsRemaining = 0
    lastAttemptPolicy = 'all'
    stats.iceTransportPolicy = 'all'
  }

  function consumeIceTransportPolicy(turnConfigured) {
    if (!turnConfigured) {
      consecutiveIceFailures = 0
      relayAttemptsRemaining = 0
      return 'all'
    }
    if (relayAttemptsRemaining > 0) {
      relayAttemptsRemaining -= 1
      return 'relay'
    }
    return 'all'
  }

  function startDirectPeer(iceServers, stuns) {
    var turnConfigured = hasTurnIceServer(iceServers)
    var iceTransportPolicy = consumeIceTransportPolicy(turnConfigured)
    lastAttemptPolicy = iceTransportPolicy
    stats.turnConfigured = turnConfigured
    stats.lastGatherHasRelay = false
    stats.iceTransportPolicy = iceTransportPolicy
    var peer = null
    var channel = null
    try {
      peer = new RTCPeerConnection({ iceServers: iceServers, iceTransportPolicy: iceTransportPolicy })
      channel = peer.createDataChannel('dsh-direct')
      channel.binaryType = 'arraybuffer'
    } catch (e) {
      try { if (peer) peer.close() } catch (e2) {}
      connecting = false
      fallbackToRoadB('pc-init-error', true)
      return
    }
    pc = peer
    dc = channel
    dcBinaryEnabled = false
    dcHelloSent = false
    dcHelloReceived = false
    dcReqCancelSupported = false
    clearDcOutbound('channel-replaced')
    try { channel.bufferedAmountLowThreshold = DC_BUFFERED_LOW_THRESHOLD } catch (e) {}

    channel.onbufferedamountlow = function () {
      if (dc !== channel) return
      clearDcDrainTimer()
      pumpDcOutbound(channel)
    }
    channel.onopen = function () {
      if (dc !== channel || directDisabled || isAuthLost()) return
      clearIceTimers()
      mode = 'direct'
      stats.mode = 'direct'
      if (stableDirectTimer) { clearTimeout(stableDirectTimer); stableDirectTimer = null }
      stableDirectTimer = setTimeout(function () {
        stableDirectTimer = null
        if (mode === 'direct' && dc === channel && channel.readyState === 'open') {
          restartAttempt = 0
          resetIcePolicyState()
        }
      }, STABLE_DIRECT_MS)
      emitConnectionState('direct', 'channel-open')
      if (dc !== channel || pc !== peer || mode !== 'direct' || directDisabled || isAuthLost()) return
      inspectSelectedCandidatePair(peer)
      startWatchdog()
    }
    channel.onclose = function () { if (dc === channel) fallbackToRoadB('dc-closed', true) }
    channel.onerror = function () { if (dc === channel) fallbackToRoadB('dc-error', true) }
    channel.onmessage = function (ev) { if (dc === channel) onDcMessage(ev) }
    peer.onconnectionstatechange = function () {
      if (pc !== peer) return
      var st = peer.connectionState
      if (st === 'failed' || st === 'closed') {
        fallbackToRoadB('pc-' + st, true)
      }
    }
    peer.oniceconnectionstatechange = function () {
      if (pc !== peer) return
      var st = peer.iceConnectionState
      if (st === 'connected' || st === 'completed') {
        if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
        inspectSelectedCandidatePair(peer)
        return
      }
      if (st === 'failed' || st === 'closed') {
        fallbackToRoadB('ice-' + st, true)
        return
      }
      if (st === 'disconnected' && mode === 'direct' && dc && dc.readyState === 'open') {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
        if (resumeProbeTimer) return
        armIceDisconnectTimer(peer)
      }
    }

    var ICE_GATHER_SETTLE_MS = 400
    var ICE_GATHER_MAX_MS = 2200

    function classifyIceCandidateType(cand) {
      if (!cand) return null
      var raw = typeof cand === 'string' ? cand : (typeof cand.candidate === 'string' ? cand.candidate : '')
      var explicitType = typeof cand === 'object' && typeof cand.type === 'string' ? cand.type.toLowerCase() : ''
      if (explicitType === 'host' || explicitType === 'srflx' || explicitType === 'prflx' || explicitType === 'relay') {
        return explicitType
      }
      var m = /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(raw)
      if (m) return m[1].toLowerCase()
      if (/\.local\b/i.test(raw)) return 'host'
      return null
    }

    function isRemoteIceCandidateType(type) {
      return type === 'srflx' || type === 'relay' || type === 'prflx'
    }

    var localCands = []
    var gatherDone = false
    var hasSettleCandidate = false
    var onSettleCandidateArrived = null
    peer.onicecandidate = function (ev) {
      if (pc !== peer) return
      if (!ev || !ev.candidate || !ev.candidate.candidate) return
      var candType = classifyIceCandidateType(ev.candidate)
      stats.localCandidatesByType[candType || 'other'] += 1
      if (gatherDone) return
      localCands.push({ candidate: ev.candidate.candidate, sdpMid: ev.candidate.sdpMid })
      if (candType === 'relay') {
        stats.lastGatherHasRelay = true
      }
      var triggersSettle = turnConfigured ? candType === 'relay' : isRemoteIceCandidateType(candType)
      if (triggersSettle) {
        hasSettleCandidate = true
        if (typeof onSettleCandidateArrived === 'function') onSettleCandidateArrived()
      }
    }

    var offerPromise
    try {
      offerPromise = peer.createOffer()
    } catch (e) {
      if (pc === peer) {
        connecting = false
        fallbackToRoadB('pc-init-error', true)
      }
      return
    }
    function tagDirectError(reason, err) {
      var wrapped = err instanceof Error ? err : new Error(String(err || reason))
      if (!wrapped.directReason) wrapped.directReason = reason
      return wrapped
    }

    var signalTimedOut = false
    Promise.resolve(offerPromise).catch(function (err) {
      throw tagDirectError('sdp-offer-error', err)
    }).then(function (offer) {
      if (pc !== peer || directDisabled || isAuthLost()) return
      return Promise.resolve(peer.setLocalDescription(offer)).catch(function (err) {
        throw tagDirectError('sdp-offer-error', err)
      }).then(function () {
        if (pc !== peer || directDisabled || isAuthLost()) return
        if (peer.iceGatheringState === 'complete') {
          gatherDone = true
          return
        }
        return new Promise(function (resolve) {
          var settleTimer = null
          var finishGather = function () {
            if (gatherDone) return
            gatherDone = true
            onSettleCandidateArrived = null
            clearTimeout(maxTimer)
            if (settleTimer) { clearTimeout(settleTimer); settleTimer = null }
            if (activeGatherCancel === finishGather) activeGatherCancel = null
            resolve()
          }
          var armSettleTimer = function () {
            if (gatherDone || settleTimer) return
            settleTimer = setTimeout(finishGather, ICE_GATHER_SETTLE_MS)
          }
          if (typeof activeGatherCancel === 'function') { try { activeGatherCancel() } catch (e) {} }
          var maxTimer = setTimeout(finishGather, ICE_GATHER_MAX_MS)
          activeGatherCancel = finishGather
          onSettleCandidateArrived = armSettleTimer
          if (hasSettleCandidate) armSettleTimer()
          peer.onicegatheringstatechange = function () {
            if (peer.iceGatheringState === 'complete') finishGather()
          }
        })
      }).then(function () {
        if (pc !== peer || directDisabled || isAuthLost()) return null
        if (typeof activeSignalCancel === 'function') { try { activeSignalCancel() } catch (e) {} }
        var signalCtrl = typeof AbortController === 'function' ? new AbortController() : null
        var signalTimer = signalCtrl ? setTimeout(function () {
          signalTimedOut = true
          try { signalCtrl.abort() } catch (e) {}
        }, 8000) : null
        var cancelSignal = function () {
          if (signalTimer) { clearTimeout(signalTimer); signalTimer = null }
          if (activeSignalCancel === cancelSignal) activeSignalCancel = null
          if (signalCtrl) { try { signalCtrl.abort() } catch (e) {} }
        }
        activeSignalCancel = cancelSignal
        var signalBody = {
          offerSdp: peer.localDescription ? peer.localDescription.sdp : offer.sdp,
          offerType: 'offer',
          candidates: localCands,
          stunServers: stuns,
          sessionId: sessionId
        }
        return Promise.resolve(NativeFetch('/pwa/direct/signal', Object.assign({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(signalBody)
        }, signalCtrl ? { signal: signalCtrl.signal } : {}))).catch(function (err) {
          var reason = (signalTimedOut || (err && err.name === 'AbortError')) ? 'signal-timeout' : 'signal-network-error'
          throw tagDirectError(reason, err)
        }).then(function (res) {
          if (pc !== peer || directDisabled || isAuthLost()) return null
          var status = res ? res.status : 0
          if (status === 401 || status === 403) {
            stopForAuthLost('signal-' + status)
            return null
          }
          var ok = Boolean(res && res.ok)
          return Promise.resolve(res && typeof res.json === 'function' ? res.json() : null)
            .catch(function (err) {
              if (signalTimedOut || (err && err.name === 'AbortError')) {
                throw tagDirectError('signal-timeout', err)
              }
              if (ok) throw tagDirectError('signal-parse-error', err)
              return null
            })
            .then(function (body) { return { ok: ok, status: status, body: body } })
        }).finally(function () {
          if (signalTimer) { clearTimeout(signalTimer); signalTimer = null }
          if (activeSignalCancel === cancelSignal) activeSignalCancel = null
        })
      })
    }).then(function (result) {
      if (pc !== peer || directDisabled || isAuthLost() || !result) return null
      connecting = false
      var ans = result.body
      var reason = ans && typeof ans.reason === 'string' ? ans.reason : ''
      var disabledReason = explicitDirectDisabledReason(ans)
      if (disabledReason) {
        directDisabled = true
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
        fallbackToRoadB(disabledReason, false)
        return null
      }
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          stopForAuthLost(reason || ('signal-' + result.status))
          return null
        }
        fallbackToRoadB(reason || ('signal-' + result.status), true)
        return null
      }
      if (!ans || !ans.ok || !ans.answerSdp) {
        fallbackToRoadB(reason || 'no-answer', true)
        return null
      }
      sessionId = ans.sessionId || sessionId
      return Promise.resolve(peer.setRemoteDescription({ type: ans.answerType || 'answer', sdp: ans.answerSdp })).catch(function (err) {
        throw tagDirectError('sdp-answer-error', err)
      }).then(function () {
        if (pc !== peer || directDisabled || isAuthLost()) return
        if (Array.isArray(ans.candidates)) {
          ans.candidates.forEach(function (c) {
            if (c && c.candidate) {
              var remoteType = classifyIceCandidateType(c)
              stats.remoteCandidatesByType[remoteType || 'other'] += 1
              Promise.resolve(peer.addIceCandidate({ candidate: c.candidate, sdpMid: c.mid || '0' })).catch(function () {
                stats.addIceCandidateErrors += 1
                recordFailure('add-ice-candidate-error')
              })
            }
          })
        }
        if (pc === peer && dc === channel && !directDisabled && !isAuthLost() && channel.readyState !== 'open' && !iceConnectTimer) {
          iceConnectTimer = setTimeout(function () {
            iceConnectTimer = null
            if (pc === peer && dc === channel && channel.readyState !== 'open') {
              fallbackToRoadB('ice-connect-timeout', true)
            }
          }, 8000)
        }
      })
    }).catch(function (err) {
      if (pc !== peer || directDisabled || isAuthLost()) return
      var reason = err && typeof err.directReason === 'string'
        ? err.directReason
        : (err && err.name === 'AbortError' ? 'signal-timeout' : 'signal-error')
      fallbackToRoadB(reason, true)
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

    var signal = (init && init.signal) || (input && input.signal) || null
    if (signal && signal.aborted) {
      return Promise.reject(makeAbortError(signal))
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
    var fallbackInit = init
    if (typeof Request === 'function' && input instanceof Request && input.body != null && (!init || init.body == null)) {
      stats.roadBRequests += 1
      return NativeFetch(input, init)
    }
    if (init && typeof init === 'object') {
      fallbackInit = Object.assign({}, init)
      if (init.headers != null) {
        if (typeof Headers === 'function' && init.headers instanceof Headers) {
          fallbackInit.headers = new Headers(init.headers)
        } else if (Array.isArray(init.headers)) {
          fallbackInit.headers = init.headers.map(function (entry) {
            return Array.isArray(entry) ? entry.slice() : entry
          })
        } else if (typeof init.headers.forEach === 'function') {
          var copiedHeaders = {}
          init.headers.forEach(function (v, k) { copiedHeaders[k] = v })
          fallbackInit.headers = copiedHeaders
        } else if (typeof init.headers === 'object') {
          fallbackInit.headers = Object.assign({}, init.headers)
        }
      }
      if ('signal' in init) {
        fallbackInit.signal = init.signal
      }
      if ('method' in init) {
        fallbackInit.method = init.method
      }
      if ('body' in init) {
        fallbackInit.body = init.body
      }
      if (!Object.prototype.hasOwnProperty.call(fallbackInit, 'credentials')) {
        var initCredentials = init.credentials
        if (initCredentials !== undefined) {
          fallbackInit.credentials = initCredentials
        }
      }
    }
    if (init && init.body != null) {
      if (typeof init.body === 'string') {
        bodyPromise = Promise.resolve(getTextEncoder().encode(init.body))
      } else if (init.body instanceof Uint8Array) {
        var copiedUint8 = init.body.slice()
        fallbackInit.body = copiedUint8
        bodyPromise = Promise.resolve(copiedUint8)
      } else if (init.body instanceof ArrayBuffer) {
        var copiedAb = new Uint8Array(init.body.slice(0))
        fallbackInit.body = copiedAb.buffer
        bodyPromise = Promise.resolve(copiedAb)
      } else {
        stats.roadBRequests += 1
        return NativeFetch(input, init)
      }
    }

    return bodyPromise.then(function (bodyBytes) {
      return new Promise(function (resolve, reject) {
        if (signal && signal.aborted) {
          reject(makeAbortError(signal))
          return
        }
        if (mode !== 'direct' || !dc || dc.readyState !== 'open') {
          stats.roadBRequests += 1
          NativeFetch(input, fallbackInit).then(resolve, reject)
          return
        }
        if (bodyBytes && bodyBytes.length > MAX_CHUNK_BYTES && !dcReqCancelSupported) {
          if (!dcHelloReceived && !dcHelloSent) {
            try {
              dc.send(JSON.stringify({ t: 'hello', v: BINARY_PROTOCOL_VERSION, binary: true, reqCancel: true }))
              dcHelloSent = true
            } catch (e) {}
          }
          stats.roadBRequests += 1
          NativeFetch(input, fallbackInit).then(resolve, reject)
          return
        }
        var channel = dc
        var firstFrameSent = false
        var onHttpAbort = null
        var cancelDrainWaiter = null
        function clearDrainWaiter() {
          var cancelFn = cancelDrainWaiter
          cancelDrainWaiter = null
          if (typeof cancelFn === 'function') {
            try { cancelFn() } catch (e) {}
          }
        }
        function cleanupSignal() {
          clearDrainWaiter()
          if (signal && onHttpAbort && typeof signal.removeEventListener === 'function') {
            try { signal.removeEventListener('abort', onHttpAbort) } catch (e) {}
          }
          onHttpAbort = null
        }
        var httpEntry = {
          path: parsed.pathname,
          started: false,
          nonIdempotent: !isIdempotent,
          firstFrameSent: false,
          authRejected: false,
          streamClosed: false,
          signal: signal || null,
          channel: channel,
          resolve: resolve,
          reject: reject,
          controller: null,
          cleanup: cleanupSignal,
          fallback: function () {
            cleanupSignal()
            stats.roadBRequests += 1
            NativeFetch(input, fallbackInit).then(resolve, reject)
          }
        }
        stats.directRequests += 1
        pendingHttp.set(id, httpEntry)

        function abortPendingHttp() {
          if (!pendingHttp.has(id)) return
          pendingHttp.delete(id)
          cleanupSignal()
          httpEntry.streamClosed = true
          var abortErr = makeAbortError(signal)
          if (!httpEntry.started) {
            try { reject(abortErr) } catch (e) {}
          } else if (httpEntry.controller) {
            var ctrl = httpEntry.controller
            httpEntry.controller = null
            try { ctrl.error(abortErr) } catch (e) {}
          }
          if (firstFrameSent) {
            sendReqCancel(channel, id)
          }
          if (httpEntry.authRejected && mode === 'direct') {
            fallbackToRoadB('direct-auth-rejected', true)
          }
        }

        if (signal && typeof signal.addEventListener === 'function') {
          onHttpAbort = function () {
            abortPendingHttp()
          }
          signal.addEventListener('abort', onHttpAbort, { once: true })
        }

        function handleHttpSendError() {
          if (!pendingHttp.has(id)) return
          pendingHttp.delete(id)
          cleanupSignal()
          if (dc === channel) {
            fallbackToRoadB('req-send-err', true)
          }
          if (!isIdempotent && firstFrameSent) {
            reject(new Error('direct-fallback-non-idempotent:req-send-err'))
            return
          }
          stats.roadBRequests += 1
          NativeFetch(input, fallbackInit).then(resolve, reject)
        }

        function handleHttpDrainError() {
          cancelDrainWaiter = null
          if (signal && signal.aborted) {
            abortPendingHttp()
            return
          }
          if (!pendingHttp.has(id)) return
          handleHttpSendError()
        }

        function waitHttpDrain(nextStep) {
          clearDrainWaiter()
          waitForDcDrain(channel, signal, function (cancelFn) {
            cancelDrainWaiter = cancelFn
          }).then(function () {
            cancelDrainWaiter = null
            nextStep()
          }, handleHttpDrainError)
        }

        function sendHttpPayload(payload, markFirst) {
          if (!pendingHttp.has(id)) return true
          if (mode !== 'direct' || dc !== channel || channel.readyState !== 'open') {
            handleHttpSendError()
            return false
          }
          try {
            channel.send(payload)
            if (markFirst) {
              firstFrameSent = true
              httpEntry.firstFrameSent = true
            }
            return true
          } catch (e) {
            handleHttpSendError()
            return false
          }
        }

        if (bodyBytes && bodyBytes.length > MAX_CHUNK_BYTES) {
          var off = 0
          var startSent = false
          var sendNextHttpStep = function () {
            if (!pendingHttp.has(id)) return
            if (signal && signal.aborted) {
              abortPendingHttp()
              return
            }
            if (mode !== 'direct' || dc !== channel || channel.readyState !== 'open') {
              handleHttpSendError()
              return
            }
            if (!startSent) {
              if (dcOutQueueLength() > 0 || isDcBackpressured(channel)) {
                waitHttpDrain(sendNextHttpStep)
                return
              }
              if (!sendHttpPayload(JSON.stringify({ t: 'reqStart', id: id, method: method, path: parsed.pathname + parsed.search, headers: hdrs }), true)) {
                return
              }
              startSent = true
            }
            while (off < bodyBytes.length) {
              if (!pendingHttp.has(id)) return
              if (signal && signal.aborted) {
                abortPendingHttp()
                return
              }
              if (mode !== 'direct' || dc !== channel || channel.readyState !== 'open') {
                handleHttpSendError()
                return
              }
              if (dcOutQueueLength() > 0 || isDcBackpressured(channel)) {
                waitHttpDrain(sendNextHttpStep)
                return
              }
              var slice = bodyBytes.subarray(off, Math.min(bodyBytes.length, off + MAX_CHUNK_BYTES))
              var reqChunkWire = dcBinaryEnabled ? encodeBinaryDataFrame(BIN_FRAME_REQ_CHUNK, 0, id, slice) : null
              if (!sendHttpPayload(reqChunkWire || JSON.stringify({ t: 'reqChunk', id: id, dataB64: bytesToB64(slice) }), false)) {
                return
              }
              off += MAX_CHUNK_BYTES
            }
            if (!pendingHttp.has(id)) return
            if (signal && signal.aborted) {
              abortPendingHttp()
              return
            }
            if (dcOutQueueLength() > 0 || isDcBackpressured(channel)) {
              waitHttpDrain(sendNextHttpStep)
              return
            }
            sendHttpPayload(JSON.stringify({ t: 'reqEnd', id: id }), false)
          }
          sendNextHttpStep()
        } else {
          var sendSingleHttp = function () {
            if (!pendingHttp.has(id)) return
            if (signal && signal.aborted) {
              abortPendingHttp()
              return
            }
            if (mode !== 'direct' || dc !== channel || channel.readyState !== 'open') {
              handleHttpSendError()
              return
            }
            if (dcOutQueueLength() > 0 || isDcBackpressured(channel)) {
              waitHttpDrain(sendSingleHttp)
              return
            }
            var bodyB64 = bodyBytes && bodyBytes.length > 0 ? bytesToB64(bodyBytes) : ''
            sendHttpPayload(JSON.stringify({ t: 'req', id: id, method: method, path: parsed.pathname + parsed.search, headers: hdrs, bodyB64: bodyB64 }), true)
          }
          sendSingleHttp()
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
    var queuedFrames = 0
    var aborted = false
    var closeDrainTimer = null
    function clearCloseDrainTimer() {
      if (closeDrainTimer) {
        clearTimeout(closeDrainTimer)
        closeDrainTimer = null
      }
    }
    var isWsCancelled = function () { return aborted || wsObj.readyState === WS_CLOSED }
    function dispatchWs(evName, propName, evObj) {
      var propFn = wsObj[propName]
      if (typeof propFn === 'function') {
        try { propFn(evObj) } catch (e) {}
      }
      var list = listeners[evName] ? listeners[evName].slice() : []
      if (listeners[evName]) {
        listeners[evName] = listeners[evName].filter(function (item) {
          return !item.once || list.indexOf(item) === -1
        })
      }
      for (var li = 0; li < list.length; li += 1) {
        try { list[li].fn(evObj) } catch (e) {}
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
        var channel = dc
        var isBin = typeof data !== 'string'
        var bytes = isBin
          ? (data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
          : getTextEncoder().encode(String(data))
        var frames = []
        var totalWireBytes = 0
        var binFlags = isBin ? BIN_FLAG_WS_BINARY : 0
        if (bytes.length <= MAX_CHUNK_BYTES) {
          var singlePayload = dcBinaryEnabled
            ? encodeBinaryDataFrame(BIN_FRAME_WS_FRAME, binFlags, id, bytes)
            : null
          if (!singlePayload) {
            singlePayload = JSON.stringify({ t: 'wsFrame', id: id, dataB64: bytesToB64(bytes), binary: isBin })
          }
          var singleBytes = bytes.length
          var singleWireBytes = typeof singlePayload === 'string' ? singlePayload.length : singlePayload.byteLength
          totalWireBytes = singleWireBytes
          frames.push({
            payload: singlePayload,
            bytes: singleWireBytes,
            errReason: 'ws-send-err',
            isCancelled: isWsCancelled,
            onSent: function () {
              queuedFrames = Math.max(0, queuedFrames - 1)
              wsObj.bufferedAmount = Math.max(0, wsObj.bufferedAmount - singleBytes)
            },
            onAbort: function () {
              queuedFrames = Math.max(0, queuedFrames - 1)
              wsObj.bufferedAmount = Math.max(0, wsObj.bufferedAmount - singleBytes)
            }
          })
        } else {
          var total = Math.ceil(bytes.length / MAX_CHUNK_BYTES)
          for (var seq = 0, off = 0; off < bytes.length; seq += 1, off += MAX_CHUNK_BYTES) {
            var slice = bytes.subarray(off, Math.min(bytes.length, off + MAX_CHUNK_BYTES))
            var chunkPayload = dcBinaryEnabled
              ? encodeBinaryDataFrame(BIN_FRAME_WS_FRAME_CHUNK, binFlags, id, slice, seq, total)
              : null
            if (!chunkPayload) {
              chunkPayload = JSON.stringify({ t: 'wsFrameChunk', id: id, seq: seq, total: total, binary: isBin, dataB64: bytesToB64(slice) })
            }
            var chunkLen = slice.length
            var chunkWireBytes = typeof chunkPayload === 'string' ? chunkPayload.length : chunkPayload.byteLength
            totalWireBytes += chunkWireBytes
            frames.push({
              payload: chunkPayload,
              bytes: chunkWireBytes,
              errReason: 'ws-send-err',
              isCancelled: isWsCancelled,
              onSent: (function (len) {
                return function () {
                  queuedFrames = Math.max(0, queuedFrames - 1)
                  wsObj.bufferedAmount = Math.max(0, wsObj.bufferedAmount - len)
                }
              })(chunkLen),
              onAbort: (function (len) {
                return function () {
                  queuedFrames = Math.max(0, queuedFrames - 1)
                  wsObj.bufferedAmount = Math.max(0, wsObj.bufferedAmount - len)
                }
              })(chunkLen)
            })
          }
        }
        if (dcOutQueueLength() + frames.length > DC_OUT_QUEUE_MAX_ITEMS || dcOutQueuedBytes + totalWireBytes > DC_OUT_QUEUE_MAX_BYTES) {
          fallbackToRoadB('dc-send-overflow', true)
          return
        }
        wsObj.bufferedAmount += bytes.length
        queuedFrames += frames.length
        enqueueDcFrames(channel, frames, totalWireBytes)
      },
      close: function (code, reason) {
        if (wsObj.readyState >= WS_CLOSING) return
        var closeCode = code === undefined ? 1000 : code
        var closeReason = reason || ''
        var isGraceful = closeCode === 1000 || closeCode === 1001 || (closeCode >= 3000 && closeCode <= 4999)
        var closePayload = JSON.stringify({ t: 'wsClose', id: id })
        wsObj.readyState = WS_CLOSING
        if (isGraceful && queuedFrames > 0 && dc && dc.readyState === 'open') {
          var channel = dc
          enqueueDcFrames(channel, [{
            payload: closePayload,
            bytes: closePayload.length,
            errReason: 'ws-send-err',
            isCancelled: isWsCancelled,
            onSent: function () {
              clearCloseDrainTimer()
              pendingWs.delete(id)
              wsObj._closeFromBridge(closeCode, closeReason)
            },
            onAbort: function () {
              clearCloseDrainTimer()
            }
          }], closePayload.length, true)
          if (wsObj.readyState === WS_CLOSING && dc === channel && channel.readyState === 'open') {
            clearCloseDrainTimer()
            closeDrainTimer = setTimeout(function () {
              closeDrainTimer = null
              if (wsObj.readyState !== WS_CLOSING) return
              aborted = true
              queuedFrames = 0
              pendingWs.delete(id)
              wsObj._rxChunks = null
              purgeCancelledDcFrames(channel)
              try { if (dc === channel && dc && dc.readyState === 'open') dc.send(closePayload) } catch (e) {}
              wsObj._closeFromBridge(1006, 'ws-close-drain-timeout')
            }, WS_CLOSE_DRAIN_TIMEOUT_MS)
          }
          return
        }
        aborted = true
        queuedFrames = 0
        clearCloseDrainTimer()
        wsObj.bufferedAmount = 0
        pendingWs.delete(id)
        wsObj._rxChunks = null
        purgeCancelledDcFrames(dc)
        try { if (dc && dc.readyState === 'open') dc.send(closePayload) } catch (e) {}
        wsObj._closeFromBridge(closeCode, closeReason)
      },
      _openFromBridge: function () {
        wsObj.readyState = WS_OPEN
        dispatchWs('open', 'onopen', { type: 'open' })
      },
      _messageFromBridge: function (bytes, isBin) {
        var data = isBin
          ? (wsObj.binaryType === 'blob' && typeof Blob === 'function'
            ? new Blob([bytes])
            : (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer))
          : getTextDecoder().decode(bytes)
        dispatchWs('message', 'onmessage', { type: 'message', data: data })
      },
      _closeFromBridge: function (code, reason) {
        if (wsObj.readyState === WS_CLOSED) return
        aborted = true
        queuedFrames = 0
        clearCloseDrainTimer()
        wsObj.readyState = WS_CLOSED
        wsObj.bufferedAmount = 0
        wsObj._rxChunks = null
        purgeCancelledDcFrames(dc)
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

  function probeDirectOnResume() {
    if (mode !== 'direct' || !dc || dc.readyState !== 'open') return false
    if (resumeProbeTimer) return true
    if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
    var channel = dc
    resumeProbeTimer = setTimeout(function () {
      resumeProbeTimer = null
      if (mode !== 'direct' || dc !== channel) return
      fallbackToRoadB('visibility-liveness-timeout', true, true)
    }, RESUME_PROBE_TIMEOUT_MS)
    try {
      channel.send(JSON.stringify({ t: 'ping', ts: Date.now() }))
    } catch (e) {
      fallbackToRoadB('visibility-ping-failed', true, true)
      return true
    }
    return true
  }

  function explicitDirectDisabledReason(body) {
    if (!body || typeof body !== 'object') return ''
    var candidates = [body.reason, body.error, body.code]
    for (var i = 0; i < candidates.length; i += 1) {
      if (candidates[i] === 'datachannel-unavailable' || candidates[i] === 'direct-unavailable') {
        return candidates[i]
      }
    }
    return ''
  }

  function isHealthyDirectSession() {
    if (mode !== 'direct' || !pc || !dc || dc.readyState !== 'open') return false
    var connectionState = pc.connectionState
    if (connectionState === 'failed' || connectionState === 'closed' || connectionState === 'disconnected') return false
    var iceState = pc.iceConnectionState
    if (iceState === 'failed' || iceState === 'closed' || iceState === 'disconnected') return false
    return true
  }

  function isHandshakeInFlight() {
    if (connecting) return true
    return mode !== 'direct' && pc !== null && dc !== null && dc.readyState !== 'open'
  }

  function triggerForegroundRecovery(reason) {
    if (directDisabled || isAuthLost()) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    restartAttempt = 0
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
    fallbackToRoadB(reason, true, true)
  }

  function triggerNetworkRecovery(reason) {
    if (directDisabled || isAuthLost()) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (isHandshakeInFlight()) return
    resetIcePolicyState()
    if (isHealthyDirectSession()) {
      probeDirectOnResume()
      return
    }
    restartAttempt = 0
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
    fallbackToRoadB(reason, true, true)
  }

  function triggerNetworkChangeRecovery() {
    if (directDisabled || isAuthLost()) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (isHandshakeInFlight()) return
    if (networkChangeTimer) clearTimeout(networkChangeTimer)
    networkChangeTimer = setTimeout(function () {
      networkChangeTimer = null
      triggerNetworkRecovery('network-change')
    }, NETWORK_CHANGE_DEBOUNCE_MS)
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        if (directDisabled || isAuthLost()) return
        hiddenAt = Date.now()
        if (restartTimer) { clearTimeout(restartTimer); restartTimer = null }
        if (resumeProbeTimer) { clearTimeout(resumeProbeTimer); resumeProbeTimer = null }
        if (iceDisconnectTimer) { clearTimeout(iceDisconnectTimer); iceDisconnectTimer = null }
        if (hiddenReleaseTimer) { clearTimeout(hiddenReleaseTimer); hiddenReleaseTimer = null }
        if (mode === 'direct' && dc && dc.readyState === 'open') {
          var channel = dc
          hiddenReleaseTimer = setTimeout(function () {
            hiddenReleaseTimer = null
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden' && dc === channel) {
              fallbackToRoadB('visibility-hidden', false)
            }
          }, HIDDEN_RELEASE_MS)
          return
        }
        fallbackToRoadB('visibility-hidden', false)
      } else {
        var hiddenDuration = hiddenAt > 0 ? Date.now() - hiddenAt : 0
        hiddenAt = 0
        if (hiddenReleaseTimer) { clearTimeout(hiddenReleaseTimer); hiddenReleaseTimer = null }
        if (directDisabled || isAuthLost()) return
        if (mode === 'direct' && dc && dc.readyState === 'open' && hiddenDuration < HIDDEN_RELEASE_MS) {
          if (pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed')) {
            triggerForegroundRecovery('pc-' + pc.connectionState)
            return
          }
          if (pc && (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed')) {
            triggerForegroundRecovery('ice-' + pc.iceConnectionState)
            return
          }
          probeDirectOnResume()
          return
        }
        triggerForegroundRecovery('visibility-resume')
      }
    })
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', function () {
      triggerNetworkRecovery('network-online')
    })
    window.addEventListener('dsh-pwa:auth-lost', function () {
      stopForAuthLost('auth-lost')
    })
  }

  var navConn = typeof navigator !== 'undefined' ? navigator.connection : null
  if (navConn && typeof navConn.addEventListener === 'function') {
    navConn.addEventListener('change', function () {
      triggerNetworkChangeRecovery()
    })
  }

  if (!isAuthLost()) {
    connectDirect()
  }
  }

  var initialUtils = getIceUrlUtils()
  if (initialUtils) {
    bootDirectClient(initialUtils)
    return
  }

  if (isPreloadAuthLost()) return
  if (typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function' || typeof document.head.appendChild !== 'function') {
    return
  }

  var UTILS_RETRY_DELAYS = [1000, 3000, 8000]
  var preloadStopped = false
  var utilsInFlight = false
  var utilsRetryTimer = null
  var utilsRetries = 0

  function clearUtilsRetryTimer() {
    if (utilsRetryTimer) {
      if (typeof clearTimeout === 'function') clearTimeout(utilsRetryTimer)
      utilsRetryTimer = null
    }
  }

  function cleanupPreloadListeners() {
    clearUtilsRetryTimer()
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('dsh-pwa:auth-lost', onPreloadAuthLost)
      window.removeEventListener('online', onPreloadOnline)
    }
  }

  function onPreloadAuthLost() {
    preloadStopped = true
    cleanupPreloadListeners()
  }

  function onPreloadOnline() {
    if (preloadStopped || booted || isPreloadAuthLost() || utilsInFlight) return
    clearUtilsRetryTimer()
    utilsRetries = 0
    loadIceUrlUtilsScript()
  }

  function scheduleUtilsRetry() {
    if (preloadStopped || booted || isPreloadAuthLost() || utilsInFlight || utilsRetryTimer) return
    if (utilsRetries >= UTILS_RETRY_DELAYS.length) return
    if (typeof setTimeout !== 'function') return
    var delay = UTILS_RETRY_DELAYS[utilsRetries]
    utilsRetries += 1
    utilsRetryTimer = setTimeout(function () {
      utilsRetryTimer = null
      loadIceUrlUtilsScript()
    }, delay)
  }

  function loadIceUrlUtilsScript() {
    if (preloadStopped || booted || isPreloadAuthLost() || utilsInFlight) return
    var existing = getIceUrlUtils()
    if (existing) {
      cleanupPreloadListeners()
      bootDirectClient(existing)
      return
    }
    utilsInFlight = true
    var u = document.createElement('script')
    u.src = '/pwa/ice-url-utils.js'
    u.async = false
    u.onload = function () {
      utilsInFlight = false
      if (preloadStopped || booted || isPreloadAuthLost()) return
      var loaded = getIceUrlUtils()
      if (loaded) {
        cleanupPreloadListeners()
        bootDirectClient(loaded)
      } else {
        scheduleUtilsRetry()
      }
    }
    u.onerror = function () {
      utilsInFlight = false
      if (u.parentNode && typeof u.parentNode.removeChild === 'function') {
        try { u.parentNode.removeChild(u) } catch (e) {}
      }
      scheduleUtilsRetry()
    }
    document.head.appendChild(u)
  }

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('dsh-pwa:auth-lost', onPreloadAuthLost)
    window.addEventListener('online', onPreloadOnline)
  }

  loadIceUrlUtilsScript()
})()
