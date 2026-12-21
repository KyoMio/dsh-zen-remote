import { networkInterfaces as osNetworkInterfaces } from 'node:os';
export function safeNetworkInterfaces(reader) {
    try {
        const result = (reader ?? osNetworkInterfaces)();
        if (result === null || typeof result !== 'object' || Array.isArray(result))
            return null;
        return result;
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=network-interfaces.js.map