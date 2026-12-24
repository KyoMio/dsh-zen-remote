export {
  FRAME_TYPE_MAX,
  FRAME_TYPE_MIN,
  PEER_FRAME_MAGIC as RELAY_FRAME_MAGIC,
  PEER_FRAME_VERSION as RELAY_FRAME_VERSION,
  PEER_HEADER_BYTES as RELAY_HEADER_BYTES,
  PEER_MAX_FRAME_BYTES as RELAY_MAX_FRAME_BYTES,
  PEER_MIN_FRAME_BYTES as RELAY_MIN_FRAME_BYTES,
  PEER_WS_MAX_FRAME_BYTES as RELAY_WS_MAX_FRAME_BYTES,
  PeerFrameType,
  RELAY_FRAME_TYPE_HELLO,
  RELAY_MAX_NON_HELLO_CONTROL_FRAME_BYTES,
  decodeFrameHeader,
  encodeFrameHeader,
  readRelayHeader,
} from '#shared-protocol/relay-frame';
export type { PeerFrameHeader, PeerFrameTypeValue, RelayFrameHeader } from '#shared-protocol/relay-frame';
