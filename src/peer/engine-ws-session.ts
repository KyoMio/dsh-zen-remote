import { readPeerNetwork } from '../state-store.js'
import { isHostedFrameBuffer } from '../hosted-pwa/protocol.js'
import { computeBackoffDelay, createAttemptMetricGuard, createTimerSlot } from '../timer-primitives.js'
import { WsClient } from './ws-client.js'
import { classifyWsHandshakeError } from './ws-error.js'
import { parseRelayQuotaState, sanitizeConsoleOrigin } from './version-sync.js'
import type { PeerEngineOptions, PeerGatewayState } from './engine.js'

export interface WsClientLike {
  readonly state: 'connecting' | 'open' | 'closed'
  readonly localAddress: string | undefined
  send(data: string | Uint8Array, highPriority?: boolean): void
  close(code?: number, reason?: string): void
  abandon(): void
  on(event: 'open', listener: () => void): unknown
  on(event: 'message', listener: (data: Buffer, isBinary: boolean) => void): unknown
  on(event: 'close', listener: (code: number, reason: string) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
}

export interface PeerWsSessionDeps {
  stateFile: string
  clock: { now(): number; setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void }
  hasCustomClock: boolean
  wsBaseMs: number
  wsMaxMs: number
  wsAuthTimeoutMs: number
  isStopped: () => boolean
  setNetworkId: (networkId: string | null) => void
  getGatewayState: () => PeerGatewayState
  setGatewayState: (state: PeerGatewayState) => void
  onControlMessage: (message: Record<string, unknown>) => void
  onBinaryRelayFrame: (data: Buffer) => void
  onHostedFrame?: (bytes: Buffer) => void
  hasMux: () => boolean
  onWsOpenResetStunEpoch: () => void
  onWsCloseCleanup: () => void
  onTelemetryError?: PeerEngineOptions['onTelemetryError']
  onTelemetryMetric?: PeerEngineOptions['onTelemetryMetric']
  log: (line: string) => void
  createWsClient?: (
    url: string,
    headers: Record<string, string>,
    opts: { maxPendingBytes: number },
  ) => WsClientLike
}

export interface PeerWsSession {
  connect(): void
  scheduleReconnect(): void
  scheduleIncompatibleRetry(): void
  reconnectNow(): void
  prepareJoinOrResume(): void
  clearAuthDeadline(): void
  closeCurrent(): void
  sendControl(message: Record<string, unknown>): boolean
  sendBinary(bytes: Uint8Array, highPriority?: boolean): boolean
  sendRawBinary(bytes: Uint8Array): boolean
  getWs(): WsClientLike | null
  isOpen(): boolean
  getConnEpoch(): number
  bumpConnEpoch(): number
  getSelfWsReanchorEpoch(): number
  isSelfWsResumed(): boolean
  onWelcomeAccepted(status: 'authorized' | 'pending' | 'mismatch' | 'paused', continuityId: string | null): void
  emitConnectedMetric(): void
  clearSelfContinuity(): void
  setReconnectable(reconnectable: boolean): void
  recordClockSkew(): number
  isClockSkewDetected(): boolean
  cancelScheduling(): void
  disposeScheduling(): void
  closeTransport(): void
  resetPostCloseState(): void
  resetSession(): void
  stop(): void
}

const CLOCK_SKEW_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const

function normalizeControlQuotaFields(message: Record<string, unknown>, stateFile: string): Record<string, unknown> {
  const type = message['type']
  if (type !== 'welcome' && type !== 'auth-ok' && type !== 'relay-quota-status') return message
  const net = readPeerNetwork(stateFile)
  const gatewayOrigin = net?.gatewayHttpOrigin
  const next: Record<string, unknown> = { ...message }
  delete next['gatewayOrigin']
  delete next['gatewayConsoleUrl']
  delete next['gatewayConsoleOrigin']
  delete next['relayQuotaActionOrigins']
  const consoleSource = net?.gatewayConsoleOrigin ?? gatewayOrigin
  const gatewayConsoleUrl = consoleSource !== undefined ? sanitizeConsoleOrigin(consoleSource) : null
  if (gatewayOrigin !== undefined && gatewayOrigin !== '') next['gatewayOrigin'] = gatewayOrigin
  if (gatewayConsoleUrl !== null) next['gatewayConsoleUrl'] = gatewayConsoleUrl
  if (Object.prototype.hasOwnProperty.call(message, 'quotaState')) {
    const allowedOrigins = [gatewayOrigin, net?.gatewayConsoleOrigin, gatewayConsoleUrl]
      .filter((value): value is string => typeof value === 'string' && value.trim() !== '')
    const parsed = parseRelayQuotaState(
      message['quotaState'],
      allowedOrigins.length > 0 ? allowedOrigins : undefined,
    )
    if (parsed === null) delete next['quotaState']
    else next['quotaState'] = parsed
  }
  return next
}

export function createPeerWsSession(deps: PeerWsSessionDeps): PeerWsSession {
  const createClient = deps.createWsClient ?? ((url, headers, opts) => new WsClient(url, headers, opts))

  let ws: WsClientLike | null = null
  let wsAttempt = 0
  let wsAuthTimer: unknown = null
  let wsReconnectable = true
  let wsHadOpen = false
  let wsClosedAfterOpen = false
  let selfWsReanchorEpoch = 0
  let selfContinuityId: string | null = null
  let selfWsResumed = false
  let connEpoch = 0
  let clockSkewDetected = false
  let clockSkewStreak = 0

  const wsAttemptMetric = createAttemptMetricGuard<'connected' | 'handshake_failed'>((dimension) => {
    deps.onTelemetryMetric?.({ metricKey: 'peer_ws', dimension })
  })

  const emitWsAttemptMetric = (dimension: 'connected' | 'handshake_failed'): void => {
    wsAttemptMetric.emit(dimension)
  }

  const wsReconnectSlot = createTimerSlot(() => {
    if (!deps.isStopped()) connect()
  }, deps.clock)

  const incompatibleRetrySlot = createTimerSlot(() => {
    if (!deps.isStopped() && deps.getGatewayState() === 'incompatible') {
      wsReconnectable = true
      deps.setGatewayState('offline')
      connect()
    }
  }, deps.clock)

  const clearAuthDeadline = (): void => {
    if (wsAuthTimer !== null) deps.clock.clearTimeout(wsAuthTimer)
    wsAuthTimer = null
  }

  const scheduleReconnect = (): void => {
    if (deps.isStopped() || !wsReconnectable || wsReconnectSlot.isScheduled()) return
    const isClockSkew = clockSkewDetected && clockSkewStreak > 0
    const delay = isClockSkew
      ? computeBackoffDelay(CLOCK_SKEW_BACKOFF_MS, clockSkewStreak, {
          minMs: CLOCK_SKEW_BACKOFF_MS[0],
          jitter: !deps.hasCustomClock ? 'upward' : 'none',
        })
      : (() => {
          const baseDelay = Math.min(deps.wsBaseMs * 2 ** wsAttempt, deps.wsMaxMs)
          return !deps.hasCustomClock
            ? Math.max(50, Math.round(baseDelay * (0.7 + Math.random() * 0.3)))
            : baseDelay
        })()
    wsAttempt += 1
    wsReconnectSlot.schedule(delay)
  }

  const connect = (): void => {
    if (deps.isStopped() || ws !== null) return
    const net = readPeerNetwork(deps.stateFile)
    if (net === undefined) {
      deps.setGatewayState('unconfigured')
      return
    }
    deps.setNetworkId(net.networkId)
    deps.setGatewayState('connecting')
    wsAttemptMetric.reset()
    let client: WsClientLike
    try {
      client = createClient(`${net.gatewayWsUrl.replace(/\/+$/, '')}/peer/v1/ws`, {}, { maxPendingBytes: 16 * 1024 * 1024 })
    } catch (err) {
      deps.log(`peer engine: ws dial failed: ${err instanceof Error ? err.message : String(err)}`)
      try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: classifyWsHandshakeError(err) }) } catch {}
      emitWsAttemptMetric('handshake_failed')
      deps.setGatewayState('offline')
      scheduleReconnect()
      return
    }
    ws = client
    let authTimedOut = false
    client.on('open', () => {
      if (ws !== client) return
      deps.onWsOpenResetStunEpoch()
      if (wsClosedAfterOpen) {
        wsClosedAfterOpen = false
        selfWsReanchorEpoch += 1
      }
      wsHadOpen = true
      if (deps.getGatewayState() !== 'connecting') return
      wsAuthTimer = deps.clock.setTimeout(() => {
        if (deps.isStopped() || ws !== client || deps.getGatewayState() !== 'connecting') return
        clearAuthDeadline()
        authTimedOut = true
        deps.setGatewayState('offline')
        deps.log('peer engine: gateway authentication timeout')
        try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_keepalive_timeout' }) } catch {}
        emitWsAttemptMetric('handshake_failed')
        client.close(1000, 'authentication timeout')
      }, deps.wsAuthTimeoutMs)
    })
    client.on('message', (data, isBinary) => {
      if (ws !== client || authTimedOut) return
      if (isBinary) {
        if (deps.getGatewayState() !== 'authorized') return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
        if (isHostedFrameBuffer(buf)) {
          deps.onHostedFrame?.(buf)
          return
        }
        // 二进制帧只属于已入网连接；网关对挂起连接本来就不路由，这里再
        // 过一遍 TOFU 闸：非 eligible 成员的帧一律不进 mux。
        if (!deps.hasMux()) return
        deps.onBinaryRelayFrame(data)
        return
      }
      let message: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(data.toString('utf8'))
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        message = parsed as Record<string, unknown>
      } catch {
        return
      }
      deps.onControlMessage(normalizeControlQuotaFields(message, deps.stateFile))
    })
    client.on('close', (code, reason) => {
      deps.log(`peer engine: gateway ws closed (code=${code} reason=${reason || '—'} state=${deps.getGatewayState()})`)
      if (ws !== client) return
      clearAuthDeadline()
      ws = null
      if (wsHadOpen) wsClosedAfterOpen = true
      connEpoch += 1
      deps.onWsCloseCleanup()
      if (deps.isStopped()) return
      // paused 不再豁免重连——暂停期间保持的是受限控制连接，断线后
      // 沿既有有界退避恢复控制通道（auth 时按网关最新授权决定挂起或放行）。
      // 旧网关 deny 出的 paused 由 wsReconnectable=false 兜底，不在此重连。
      const gwState = deps.getGatewayState()
      if (wsReconnectable && gwState !== 'revoked' && gwState !== 'unconfigured') {
        deps.setGatewayState('offline')
        scheduleReconnect()
      }
    })
    client.on('error', (err) => {
      deps.log(`peer engine: gateway ws error: ${err.message}`)
      if (ws !== client) return
      const rawCode = (err as { code?: unknown }).code
      const errCode = typeof rawCode === 'string' ? rawCode : ''
      if (errCode === 'WS_KEEPALIVE_TIMEOUT') {
        try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: 'ws_keepalive_timeout' }) } catch {}
        return
      }
      if (client.state !== 'connecting') return
      try { deps.onTelemetryError?.({ subsystem: 'peer_ws', errorCode: classifyWsHandshakeError(err) }) } catch {}
      emitWsAttemptMetric('handshake_failed')
    })
  }

  const sendControl = (message: Record<string, unknown>): boolean => {
    if (ws === null || ws.state !== 'open') return false
    try {
      ws.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  const sendBinary = (bytes: Uint8Array, highPriority = false): boolean => {
    if (ws === null || ws.state !== 'open') return false
    try {
      ws.send(bytes, highPriority)
      return true
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'ERR_PEER_BACKPRESSURE') return false
      deps.log(`peer engine: gateway ws send failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }

  const sendRawBinary = (bytes: Uint8Array): boolean => {
    if (ws !== null && ws.state === 'open' && deps.getGatewayState() === 'authorized') {
      try {
        ws.send(bytes)
        return true
      } catch {
        return false
      }
    }
    return false
  }

  const onWelcomeAccepted = (
    status: 'authorized' | 'pending' | 'mismatch' | 'paused',
    continuityId: string | null,
  ): void => {
    if (wsClosedAfterOpen) {
      wsClosedAfterOpen = false
      selfWsReanchorEpoch += 1
    }
    wsHadOpen = true
    wsAttempt = 0
    clockSkewDetected = false
    clockSkewStreak = 0
    clearAuthDeadline()
    if (status === 'authorized') {
      selfWsResumed = continuityId !== null && continuityId === selfContinuityId
      selfContinuityId = continuityId
    } else {
      selfContinuityId = null
    }
  }

  const emitConnectedMetric = (): void => {
    emitWsAttemptMetric('connected')
  }

  const bumpConnEpoch = (): number => {
    connEpoch += 1
    return connEpoch
  }

  const cancelScheduling = (): void => {
    wsReconnectSlot.cancel()
    incompatibleRetrySlot.cancel()
    wsReconnectable = false
    wsHadOpen = false
    wsClosedAfterOpen = false
    selfWsReanchorEpoch = 0
    selfContinuityId = null
    selfWsResumed = false
  }

  const disposeScheduling = (): void => {
    clearAuthDeadline()
    clockSkewDetected = false
    clockSkewStreak = 0
    wsReconnectSlot.dispose()
    incompatibleRetrySlot.dispose()
  }

  const closeTransport = (): void => {
    try { ws?.close() } catch {}
    ws = null
  }

  const resetPostCloseState = (): void => {
    // 换代：resetActiveSession 先把 ws 置 null，旧连接的 close 事件因此不会
    // 走到 close 回调里的换代（ws !== client 早退）——这里必须自己换代，
    // 换网/leave 之后在途探测的迟到结果才不会写进新会话。
    connEpoch += 1
    clockSkewDetected = false
    clockSkewStreak = 0
    wsAttemptMetric.reset()
  }

  const resetSession = (): void => {
    clearAuthDeadline()
    cancelScheduling()
    closeTransport()
    resetPostCloseState()
  }

  const stop = (): void => {
    disposeScheduling()
    closeTransport()
  }

  return {
    connect,
    scheduleReconnect,
    scheduleIncompatibleRetry: () => { incompatibleRetrySlot.schedule(5 * 60_000, { unref: true }) },
    reconnectNow: () => {
      wsReconnectSlot.cancel()
      wsAttempt = 0
      wsReconnectable = true
      connect()
    },
    prepareJoinOrResume: () => {
      wsReconnectable = true
      wsAttempt = 0
    },
    clearAuthDeadline,
    closeCurrent: () => {
      try { ws?.close() } catch {}
    },
    sendControl,
    sendBinary,
    sendRawBinary,
    getWs: () => ws,
    isOpen: () => ws !== null && ws.state === 'open',
    getConnEpoch: () => connEpoch,
    bumpConnEpoch,
    getSelfWsReanchorEpoch: () => selfWsReanchorEpoch,
    isSelfWsResumed: () => selfWsResumed,
    onWelcomeAccepted,
    emitConnectedMetric,
    clearSelfContinuity: () => { selfContinuityId = null },
    setReconnectable: (reconnectable: boolean) => { wsReconnectable = reconnectable },
    recordClockSkew: () => {
      clockSkewDetected = true
      clockSkewStreak += 1
      return clockSkewStreak
    },
    isClockSkewDetected: () => clockSkewDetected,
    cancelScheduling,
    disposeScheduling,
    closeTransport,
    resetPostCloseState,
    resetSession,
    stop,
  }
}
