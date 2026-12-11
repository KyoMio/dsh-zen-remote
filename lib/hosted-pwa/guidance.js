export function parseHostedPwaGuidance(raw) {
    if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const obj = raw;
    if (typeof obj['status'] !== 'string')
        return null;
    return {
        mode: obj['mode'] === 'gateway-tls' ? 'gateway-tls' : 'tls-passthrough',
        status: obj['status'],
        reason: typeof obj['reason'] === 'string' ? obj['reason'] : null,
        tlsMode: typeof obj['tlsMode'] === 'string' ? obj['tlsMode'] : null,
        baseDomain: typeof obj['baseDomain'] === 'string' ? obj['baseDomain'] : null,
        suggestedBaseDomain: typeof obj['suggestedBaseDomain'] === 'string' ? obj['suggestedBaseDomain'] : null,
        tutorialUrl: typeof obj['tutorialUrl'] === 'string' ? obj['tutorialUrl'] : null,
        fqdn: typeof obj['fqdn'] === 'string' ? obj['fqdn'] : null,
        publicUrl: typeof obj['publicUrl'] === 'string' ? obj['publicUrl'] : null,
        updatedAt: Date.now(),
    };
}
export function normalizeStunServerList(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (typeof item === 'string') {
            const s = item.trim();
            if (s !== '')
                out.push(s);
        }
        else if (item !== null && typeof item === 'object' && 'urls' in item) {
            const urls = item.urls;
            if (typeof urls === 'string') {
                const s = urls.trim();
                if (s !== '')
                    out.push(s);
            }
            else if (Array.isArray(urls)) {
                for (const u of urls) {
                    if (typeof u === 'string' && u.trim() !== '')
                        out.push(u.trim());
                }
            }
        }
    }
    return out;
}
//# sourceMappingURL=guidance.js.map