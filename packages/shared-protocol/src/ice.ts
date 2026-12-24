export type IceUrlScheme = 'stun' | 'stuns' | 'turn' | 'turns';

export const ICE_URL_SCHEMES: ReadonlySet<string> = new Set<IceUrlScheme>([
  'stun',
  'stuns',
  'turn',
  'turns',
]);
export const ICE_URL_RE = /^([a-z]+):([^\s]+)$/i;
export const ICE_CONTROL_RE = /[\u0000-\u001f\u007f]/;
export const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
export const MAX_ICE_SERVERS = 16;
export const MAX_ICE_URLS_PER_SERVER = 8;
export const MAX_STUN_SERVERS = 16;
export const MAX_ICE_SERVERS_JSON_BYTES = 16_384;
