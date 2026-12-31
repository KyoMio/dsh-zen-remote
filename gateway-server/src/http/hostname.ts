/**
 * 内网/回环主机判定：gateway-server 子包内唯一实现。
 * 原先 routes-networks.ts 与 routes-admin.ts 各有一份，注释要求「改动判定规则必须两处同步」；
 * 现在两处都从这里导入。
 *
 * 主仓 src/peer/invite.ts 有一份对应实现，两边不能直接共享代码，
 * 一致性由 test/hostname-privacy-parity.test.mjs 用同一组主机名比对钉住。
 */
function parseIpv6Hextets(addr: string): number[] | null {
  if (!addr.includes(':')) return null;
  const dbl = addr.indexOf('::');
  if (dbl >= 0 && addr.indexOf('::', dbl + 2) >= 0) return null;
  const leftStr = dbl >= 0 ? addr.slice(0, dbl) : addr;
  const rightStr = dbl >= 0 ? addr.slice(dbl + 2) : '';
  const leftParts = leftStr === '' ? [] : leftStr.split(':');
  const rightParts = rightStr === '' ? [] : rightStr.split(':');

  const expand = (parts: string[], allowEmbeddedIpv4OnLast: boolean): number[] | null => {
    const out: number[] = [];
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      if (part === undefined) return null;
      if (allowEmbeddedIpv4OnLast && i === parts.length - 1 && part.includes('.')) {
        const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part);
        if (!m4) return null;
        const a = Number(m4[1]);
        const b = Number(m4[2]);
        const c = Number(m4[3]);
        const d = Number(m4[4]);
        if (a > 255 || b > 255 || c > 255 || d > 255) return null;
        out.push((a << 8) | b, (c << 8) | d);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      out.push(Number.parseInt(part, 16));
    }
    return out;
  };

  const left = expand(leftParts, dbl < 0);
  if (left === null) return null;
  const right = expand(rightParts, dbl >= 0);
  if (right === null) return null;

  if (dbl < 0) {
    return left.length === 8 ? left : null;
  }
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function normalizeHostname(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : hostname.toLowerCase();
}

function classifyNonIpv6PrivateHostname(h: string): boolean | null {
  if (h === 'localhost') return true;
  if (h.endsWith('.local') || h.endsWith('.lan')) return true; // mDNS 名 / 家用路由后缀（与 src/peer/invite.ts 对齐）
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (v4 !== null) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a > 255 || b > 255) return false;
    if (a === 127 || a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return null;
}

export function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  const nonV6 = classifyNonIpv6PrivateHostname(h);
  if (nonV6 !== null) return nonV6;
  const v6 = parseIpv6Hextets(h);
  if (v6 !== null) {
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0 && v6[6] === 0 && v6[7] === 1) {
      return true; // IPv6 回环 ::1
    }
    const first = v6[0];
    if (first !== undefined && (first & 0xfe00) === 0xfc00) return true; // IPv6 ULA fc00::/7
    if (first !== undefined && (first & 0xffc0) === 0xfe80) return true; // IPv6 link-local fe80::/10
  }
  return false;
}

/**
 * 旧版（gateway-v0.2.13 / 插件 v3.1.12 及之前）私网主机判定，仅用于邀请链接 `?tls=0|1`
 * 的跨版本兼容判定：网关与插件独立发版，新旧版本对同一主机的默认 TLS 推断不同时
 * （如 `fc`/`fd`/`fe80` 开头公网域名、`fc::1`、展开写法的 IPv6 回环或 `fe81::/10`..`febf::/10`），
 * 生成邀请必须显式携带 `?tls=1` 或 `?tls=0`，避免旧插件误选明文 `ws://` 或误选 `wss://`。
 */
function isLegacyLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  const nonV6 = classifyNonIpv6PrivateHostname(h);
  if (nonV6 !== null) return nonV6;
  return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80');
}

export function formatInviteTlsQuery(hostname: string, isTls: boolean): '' | '?tls=0' | '?tls=1' {
  const inferredTls = !isLoopbackOrPrivateHostname(hostname);
  const legacyInferredTls = !isLegacyLoopbackOrPrivateHostname(hostname);
  if (isTls === inferredTls && isTls === legacyInferredTls) {
    return '';
  }
  return isTls ? '?tls=1' : '?tls=0';
}
