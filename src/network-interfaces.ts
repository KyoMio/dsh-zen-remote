import { networkInterfaces as osNetworkInterfaces } from 'node:os'
import type { NetworkInterfaceInfo } from 'node:os'

/**
 * 跨平台网卡枚举单源。
 *
 * 语义：
 * - 返回对象（含 `{}`）表示系统调用成功，空对象就是真实的空网卡表；
 * - 返回 `null` 表示系统调用瞬态失败（状态未知），调用方必须保留已有缓存
 *   或保持连接存活，绝不能把失败折叠成空表。
 */
export type NetworkInterfacesMap = NodeJS.Dict<NetworkInterfaceInfo[]>

export interface NetworkInterfaceEntryLike {
  address: string
  family: string | number
  internal: boolean
}

export type NetworkInterfacesDict = Record<string, ReadonlyArray<NetworkInterfaceEntryLike> | undefined>

export const EXCLUDED_VIRTUAL_INTERFACE_RE =
  /^(?:docker\d*|br-|veth|cni\d*|flannel|virbr\d*|cali|awdl\d*|llw\d*|anpi\d*|vEthernet|WSL|Loopback)/iu

/**
 * 统一虚拟网卡排除判定：过滤容器、虚拟化与 macOS 本地虚拟接口，
 * 同时保留真实物理网卡及 Tailscale / utun / WireGuard / ZeroTier 等 overlay VPN 接口。
 */
export function isExcludedVirtualInterface(name: string): boolean {
  return EXCLUDED_VIRTUAL_INTERFACE_RE.test(name)
}

export function safeNetworkInterfaces(): NetworkInterfacesMap | null
export function safeNetworkInterfaces(reader: (() => NetworkInterfacesDict) | undefined): NetworkInterfacesDict | null
export function safeNetworkInterfaces(
  reader?: (() => NetworkInterfacesDict) | undefined,
): NetworkInterfacesMap | NetworkInterfacesDict | null {
  try {
    const result = (reader ?? osNetworkInterfaces)()
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return null
    return result
  } catch {
    return null
  }
}
