const DEFAULT_ORIGIN = 'https://console.zen-remote.com';
function resolveOfficialOrigin(raw) {
    const trimmed = raw?.trim();
    if (trimmed === 'none' || trimmed === 'off')
        return '';
    const candidate = trimmed && trimmed.length > 0 ? trimmed : DEFAULT_ORIGIN;
    try {
        return new URL(candidate).origin;
    }
    catch {
        return candidate;
    }
}
export const OFFICIAL_PAIRING_ORIGIN = "https://console.zen-remote.com";
//# sourceMappingURL=official-pairing-origin.js.map