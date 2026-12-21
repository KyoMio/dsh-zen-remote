import type { NetworkInterfaceInfo } from 'node:os';
/**
 * 跨平台网卡枚举单源。
 *
 * 语义：
 * - 返回对象（含 `{}`）表示系统调用成功，空对象就是真实的空网卡表；
 * - 返回 `null` 表示系统调用瞬态失败（状态未知），调用方必须保留已有缓存
 *   或保持连接存活，绝不能把失败折叠成空表。
 */
export type NetworkInterfacesMap = NodeJS.Dict<NetworkInterfaceInfo[]>;
export interface NetworkInterfaceEntryLike {
    address: string;
    family: string | number;
    internal: boolean;
}
export type NetworkInterfacesDict = Record<string, ReadonlyArray<NetworkInterfaceEntryLike> | undefined>;
export declare function safeNetworkInterfaces(): NetworkInterfacesMap | null;
export declare function safeNetworkInterfaces(reader: (() => NetworkInterfacesDict) | undefined): NetworkInterfacesDict | null;
//# sourceMappingURL=network-interfaces.d.ts.map