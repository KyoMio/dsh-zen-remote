import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const EGRESS_TAG_DOMAIN = 'zr-edge-egress-v1|';

/**
 * Strict dotted-quad IPv4 parser: rejects non-decimal characters, leading
 * zeros (e.g. `01`, `010`), and out-of-range octets (> 255).
 */
export function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i] ?? '';
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes[i] = value;
  }
  return bytes;
}

export function ipv4Octets(raw: string): [number, number, number, number] | null {
  const bytes = parseIpv4Bytes(raw);
  if (bytes === null) return null;
  return [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
}

export function ipv6Bytes(raw: string): Buffer | null {
  let text = raw.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zoneAt = text.indexOf('%');
  if (zoneAt >= 0) text = text.slice(0, zoneAt);
  if (text.length === 0) return null;
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const groups: number[] = [];
    for (const token of part.split(':')) {
      if (token === '') return null;
      if (token.includes('.')) {
        const octets = ipv4Octets(token);
        if (octets === null) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(parseInt(token, 16));
    }
    return groups;
  };
  const head = parseGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? parseGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;
  let groups: number[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    groups = head;
  } else {
    if (head.length + tail.length >= 8) return null;
    groups = [...head, ...Array.from({ length: 8 - head.length - tail.length }, () => 0), ...tail];
  }
  const bytes = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    bytes[i * 2] = (groups[i] ?? 0) >> 8;
    bytes[i * 2 + 1] = (groups[i] ?? 0) & 0xff;
  }
  return bytes;
}

/**
 * Stateless egress fingerprint: IPv4 /24 or IPv6 /48 prefix under a fixed
 * public domain separator. Raw addresses never leave this function; only
 * the 12-char tag is compared.
 */
export function egressTagForIp(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const value = raw.trim();
  const v4 = ipv4Octets(value);
  if (v4 !== null) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v4[0]}.${v4[1]}.${v4[2]}.0`).digest('hex').slice(0, 12);
  }
  const v6 = ipv6Bytes(value);
  if (v6 === null) return null;
  const mapped = v6.subarray(0, 10).every((byte) => byte === 0) && v6[10] === 0xff && v6[11] === 0xff;
  if (mapped) {
    return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v4|${v6[12]}.${v6[13]}.${v6[14]}.0`).digest('hex').slice(0, 12);
  }
  return createHash('sha256').update(`${EGRESS_TAG_DOMAIN}v6|${v6.subarray(0, 6).toString('hex')}`).digest('hex').slice(0, 12);
}

/** STUN's reflexive endpoint is `ip:port` (IPv6 included), so strip the port first. */
export function egressTagForEndpoint(endpoint: string | null | undefined): string | null {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return null;
  const value = endpoint.trim();
  if (value.startsWith('[')) {
    const close = value.indexOf(']:');
    if (close <= 1) return null;
    return egressTagForIp(value.slice(1, close));
  }
  const colon = value.lastIndexOf(':');
  const ip = colon > 0 ? value.slice(0, colon) : value;
  return egressTagForIp(ip);
}
