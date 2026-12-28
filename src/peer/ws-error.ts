export type WsHandshakeErrorCode =
  | 'ws_handshake_failed'
  | 'ws_handshake_timeout'
  | 'ws_handshake_tls_error'
  | 'ws_handshake_auth_failed'
  | 'ws_handshake_protocol_error'
  | 'ws_handshake_network_error'
  | 'gateway_unavailable'
  | 'rate_limited'

export interface WsHandshakeErrorLike {
  code?: unknown
  httpStatus?: unknown
  name?: unknown
  message?: unknown
}

const TLS_ERROR_CODE = /^(?:CERT_|DEPTH_ZERO_|SELF_SIGNED_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|HOSTNAME_MISMATCH|ERR_PROTO)/

export function classifyWsHandshakeError(err: unknown): WsHandshakeErrorCode {
  const info: WsHandshakeErrorLike = typeof err === 'object' && err !== null
    ? (err as WsHandshakeErrorLike)
    : {}
  const code = typeof info.code === 'string' ? info.code : ''
  const name = typeof info.name === 'string' ? info.name : ''
  const message = typeof info.message === 'string' ? info.message : ''
  const httpStatus = typeof info.httpStatus === 'number' ? info.httpStatus : 0

  if (code === 'WS_HANDSHAKE_TIMEOUT' || code === 'ETIMEDOUT' || name === 'TimeoutError') {
    return 'ws_handshake_timeout'
  }
  if (httpStatus === 401 || httpStatus === 403) return 'ws_handshake_auth_failed'
  if (httpStatus === 426) return 'ws_handshake_protocol_error'
  if (httpStatus === 429) return 'rate_limited'
  if (httpStatus >= 500 && httpStatus <= 599) return 'gateway_unavailable'
  if (httpStatus >= 300 && httpStatus <= 499) return 'ws_handshake_protocol_error'
  if (code === 'WS_PROTOCOL_ERROR' || code === 'WS_UPGRADE_REFUSED') return 'ws_handshake_protocol_error'
  if (TLS_ERROR_CODE.test(code)) return 'ws_handshake_tls_error'
  if (
    code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' ||
    code === 'EPIPE' || code === 'ECONNABORTED'
  ) {
    return 'ws_handshake_network_error'
  }
  if (/handshake timeout/i.test(message)) return 'ws_handshake_timeout'
  if (/invalid upgrade|upgrade refused/i.test(message)) return 'ws_handshake_protocol_error'
  if (/certificate|self[- ]signed|tls/i.test(message)) return 'ws_handshake_tls_error'
  return 'ws_handshake_failed'
}
