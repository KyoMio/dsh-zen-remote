/**
 * Relay client for the sub-client half: assembles the explicit transport
 * connection state machine, wire exchange layer, stateless protocol client,
 * and NDJSON stream runner while keeping the public `createRelayClient`
 * contract 100% backward compatible.
 */

import type { RelayCompatVerdict } from './fingerprint.js'
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  PEER_UPLOAD_RECOVERY_MARGIN_MS,
  RelayError,
  defaultClock,
  relayCredentialsDigest,
  uploadBudgetMs,
  volatileUpdateTouchesServerName,
  type CreateRelayClientOptions,
  type FetchSessionSnapshotResult,
  type RelayClient,
  type RelayClock,
  type RelayHandshake,
  type RelayHttpResult,
  type RelayPluginRequest,
  type RelayState,
  type RelayStreamOptions,
  type RelayUploadOptions,
  type SessionSnapshotRequest,
} from './relay-client/types.js'
import {
  createRelayTransportStateMachine,
  type RelayTransportStateMachine,
} from './relay-client/transport-state-machine.js'
import { createExchangeTransport } from './relay-client/wire.js'
import { createRelayProtocolClient } from './relay-client/protocol.js'
import { openRelayStream } from './relay-client/stream.js'

export {
  PEER_UPLOAD_RECOVERY_MARGIN_MS,
  RelayError,
  defaultClock,
  relayCredentialsDigest,
  uploadBudgetMs,
  volatileUpdateTouchesServerName,
  createRelayTransportStateMachine,
}

export type {
  CreateRelayClientOptions,
  FetchSessionSnapshotResult,
  RelayClient,
  RelayClock,
  RelayHandshake,
  RelayHttpResult,
  RelayPluginRequest,
  RelayState,
  RelayStreamOptions,
  RelayUploadOptions,
  SessionSnapshotRequest,
  RelayTransportStateMachine,
}

/**
 * Build one relay client by composing the explicit transport state machine,
 * HTTP wire exchange transport, protocol client, and stream runner.
 */
export function createRelayClient(options: CreateRelayClientOptions): RelayClient {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const peerRecoveryMarginMs = Math.max(
    0,
    Number.isFinite(options.peerRecoveryMarginMs) ? options.peerRecoveryMarginMs! : 0,
    Number.isFinite(options.uploadRecoveryMarginMs) ? options.uploadRecoveryMarginMs! : 0,
  )
  const defaultFirstFrameTimeoutMs =
    options.firstFrameTimeoutMs ?? Math.max(requestTimeoutMs, 30_000) + peerRecoveryMarginMs
  const fetchImpl: typeof fetch = options.fetchImpl ?? ((url, init) => fetch(url, init))

  const stateMachine = createRelayTransportStateMachine({
    getServerUrl: options.getServerUrl,
    getToken: options.getToken,
    clock: options.clock ?? defaultClock,
    infoRefreshMs: options.infoRefreshMs,
    computeOwnFingerprints: options.computeOwnFingerprints,
  })

  const transport = createExchangeTransport({
    fetchImpl,
    requestTimeoutMs,
    peerRecoveryMarginMs,
    hooks: {
      setState: (next) => stateMachine.setState(next),
      noteFailure: (code) => stateMachine.noteFailure(code),
      clearLastError: () => stateMachine.clearLastError(),
    },
  })

  const protocol = createRelayProtocolClient({
    fetchImpl,
    requestTimeoutMs,
    peerRecoveryMarginMs,
    stateMachine,
    transport,
  })

  stateMachine.setHooks(protocol.transportHooks)

  const streamConfig = {
    fetchImpl,
    idleTimeoutMs,
    requestTimeoutMs,
    peerRecoveryMarginMs,
    defaultFirstFrameTimeoutMs,
    stateMachine,
    transport,
  }

  return {
    get state(): RelayState {
      return stateMachine.state
    },
    get handshakeInfo(): RelayHandshake | undefined {
      return stateMachine.handshakeInfo
    },
    get lastHandshakeDigest(): string | undefined {
      return stateMachine.lastHandshakeDigest
    },
    get nextRetryAt(): number | null {
      return stateMachine.nextRetryAt
    },
    get lastError(): string | undefined {
      return stateMachine.lastError
    },
    get compat(): RelayCompatVerdict | undefined {
      return stateMachine.compat
    },
    get deviceNameSyncing(): boolean {
      return stateMachine.deviceNameSyncing
    },
    subscribe: (listener) => stateMachine.subscribe(listener),
    queueDeviceName: (name) => stateMachine.queueDeviceName(name),
    connect: () => stateMachine.connect(),
    reconnect: () => stateMachine.reconnect(),
    probeHealth: () => protocol.probeHealth(),
    networkRestored: () => stateMachine.networkRestored(),
    credentialsChanged: () => stateMachine.credentialsChanged(),
    stop: () => stateMachine.stop(),
    invoke: (namespace, method, args, signal) => protocol.invoke(namespace, method, args, signal),
    fetchSessionSnapshot: (request, signal) => protocol.fetchSessionSnapshot(request, signal),
    unshare: (sessionId, signal) => protocol.unshare(sessionId, signal),
    postEventResult: (eventId, result, signal) => protocol.postEventResult(eventId, result, signal),
    openStream: (namespace, method, args, signal, streamOptions) =>
      openRelayStream(streamConfig, namespace, method, args, signal, streamOptions),
    http: (route, query, signal) => protocol.http(route, query, signal),
    upload: (uploadOptions, signal) => protocol.upload(uploadOptions, signal),
    pluginRequest: (request, signal) => protocol.pluginRequest(request, signal),
    pluginTunnelOpen: (request, signal) => protocol.pluginTunnelOpen(request, signal),
    pluginTunnelSend: (tunnel, seq, bytes, signal) => protocol.pluginTunnelSend(tunnel, seq, bytes, signal),
    pluginTunnelClose: (tunnel, signal) => protocol.pluginTunnelClose(tunnel, signal),
  }
}
