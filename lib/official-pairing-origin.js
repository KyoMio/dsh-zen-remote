const DEFAULT_ORIGIN = 'https://console.zen-remote.com';
function resolveOfficialOrigin(raw) {
    const trimmed = raw?.trim();
    if (trimmed === 'none' || trimmed === 'off')
        return '';
    return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_ORIGIN;
}
export const OFFICIAL_PAIRING_ORIGIN = "https://console.zen-remote.com";
//# sourceMappingURL=official-pairing-origin.js.map