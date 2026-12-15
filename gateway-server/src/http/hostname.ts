/**
 * 内网/回环主机判定（GC-6a）：gateway-server 子包内唯一实现。
 * 原先 routes-networks.ts 与 routes-admin.ts 各有一份，注释要求「改动判定规则必须两处同步」；
 * 现在两处都从这里导入。
 *
 * 主仓 src/peer/invite.ts 有一份对应实现，两边不能直接共享代码，
 * 一致性由 test/hostname-privacy-parity.test.mjs 用同一组主机名比对钉住。
 */
export function isLoopbackOrPrivateHostname(hostname: string): boolean {
  const h = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1).toLowerCase() : hostname.toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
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
  if (h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}
