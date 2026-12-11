import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveConfig } from '../config.js';
export const ENV_VAR_BY_FIELD = {
    port: 'LAN_GATE_PORT',
    host: 'LAN_GATE_HOST',
    targetPort: 'LAN_GATE_TARGET_PORT',
    rateLimit: 'LAN_GATE_RATE_LIMIT',
    trustedProxies: 'LAN_GATE_TRUSTED_PROXIES',
    vapidSubject: 'LAN_GATE_VAPID_SUBJECT',
    lang: 'LAN_GATE_LANG',
    pushEvents: 'DSH_PUSH_EVENTS',
    pushDebounceMs: 'DSH_PUSH_DEBOUNCE_MS',
    pushSummary: 'DSH_PUSH_SUMMARY',
    pushTurnEnd: 'DSH_PUSH_TURN_END',
    pushTool: 'DSH_PUSH_TOOL',
    pushEnabled: 'DSH_PUSH_ENABLED',
    pushSessionName: 'DSH_PUSH_SESSION_NAME',
    maxServers: 'LAN_GATE_MAX_SERVERS',
    logLevel: 'LAN_GATE_LOG_LEVEL',
    telemetryEnabled: 'ZR_TELEMETRY',
};
/**
 * Keys that CLI explicitly wrote to `lan-gate.config.json` and unshadowed in
 * `cordis.patch.yml` during this process lifetime, keyed by `dshHome`. When
 * `fiber.restart()` reloads the plugin row, `cordis-plugin-loader` re-hydrates
 * the new `config` object from its in-memory patch snapshot (without
 * re-reading `cordis.patch.yml` from disk), which would otherwise re-shadow
 * the file layer with stale `{ get() }` wrappers. `applyUnshadowedRowKeys`
 * strips those stale wrappers on the reloaded `apply()`, and a subsequent
 * Web UI save (`loader/volatile-update`) clears them via
 * `clearUnshadowedRowKeys`.
 */
const unshadowedByHome = new Map();
export function applyUnshadowedRowKeys(dshHome, row) {
    if (row === undefined || row === null || typeof row !== 'object')
        return;
    const keys = unshadowedByHome.get(dshHome);
    if (keys === undefined)
        return;
    for (const key of keys) {
        const val = row[key];
        if (val !== null && typeof val === 'object' && typeof val.get === 'function') {
            delete row[key];
        }
    }
}
export function clearUnshadowedRowKeys(dshHome, keys) {
    const set = unshadowedByHome.get(dshHome);
    if (set === undefined)
        return;
    for (const key of keys)
        set.delete(key);
}
function readFileAt(dshHome) {
    try {
        const parsed = JSON.parse(readFileSync(join(dshHome, 'lan-gate.config.json'), 'utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        return parsed;
    }
    catch {
        return {};
    }
}
function writeJsonAtomic(dshHome, body) {
    const file = join(dshHome, 'lan-gate.config.json');
    try {
        mkdirSync(dshHome, { recursive: true });
    }
    catch { }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
}
function patchFileCandidates(dshHome, profileName) {
    const out = [];
    const push = (candidate) => {
        if (!out.includes(candidate) && existsQuiet(candidate))
            out.push(candidate);
    };
    if (profileName !== undefined && profileName !== '') {
        push(join(dshHome, 'profiles', profileName, 'cordis.patch.yml'));
    }
    const profilesDir = join(dshHome, 'profiles');
    try {
        for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
            if (!entry.isDirectory())
                continue;
            if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === 'desktop')
                continue;
            push(join(profilesDir, entry.name, 'cordis.patch.yml'));
        }
    }
    catch { }
    return out;
}
function existsQuiet(path) {
    try {
        statSync(path);
        return true;
    }
    catch {
        return false;
    }
}
function leadingSpaces(line) {
    const match = /^[ \t]*/u.exec(line);
    return match === null ? 0 : match[0].length;
}
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}
/**
 * Remove `keys` from EVERY `- id: dsh-zen-remote` (or bare `id:`) entry's
 * `config:` block, purely textually: a key line and its deeper-indented
 * children disappear, every other line — comments, other plugins' blocks,
 * formatting — survives byte for byte. A block emptied by the removal keeps
 * a `config: {}` line (an entry with no config key at all changes loader
 * semantics). No match, no change: the same string comes back.
 */
export function unshadowPatchYml(text, keys) {
    if (keys.length === 0)
        return text;
    const lines = text.split('\n');
    const toDelete = new Set();
    const toReplace = new Map();
    for (let i = 0; i < lines.length; i += 1) {
        const idMatch = /^([ \t]*(?:-[ \t]+)?)(id):[ \t]*dsh-zen-remote[ \t]*(?:#.*)?$/u.exec(lines[i]);
        if (idMatch === null)
            continue;
        const keyIndent = idMatch[1].length;
        let configLine = -1;
        let configIndent = -1;
        for (let j = i + 1; j < lines.length; j += 1) {
            const line = lines[j];
            if (line.trim() === '')
                continue;
            const indent = leadingSpaces(line);
            if (indent < keyIndent)
                break;
            if (indent === keyIndent && /^[ \t]*config[ \t]*:(\s|$|#)/u.test(line)) {
                configLine = j;
                configIndent = indent;
                break;
            }
        }
        if (configLine === -1)
            continue;
        let blockEnd = configLine + 1;
        let minIndent = Number.POSITIVE_INFINITY;
        while (blockEnd < lines.length) {
            const line = lines[blockEnd];
            if (line.trim() === '') {
                blockEnd += 1;
                continue;
            }
            const indent = leadingSpaces(line);
            if (indent <= configIndent)
                break;
            if (indent < minIndent)
                minIndent = indent;
            blockEnd += 1;
        }
        if (!Number.isFinite(minIndent))
            continue;
        for (const key of keys) {
            const keyLine = new RegExp(`^([ \\t]*)${escapeRegExp(key)}[ \\t]*:(\\s|$|#)`, 'u');
            for (let j = configLine + 1; j < blockEnd; j += 1) {
                if (toDelete.has(j))
                    continue;
                const line = lines[j];
                if (line.trim() === '')
                    continue;
                const indent = leadingSpaces(line);
                if (indent !== minIndent || !keyLine.test(line))
                    continue;
                toDelete.add(j);
                for (let q = j + 1; q < blockEnd; q += 1) {
                    const child = lines[q];
                    if (child.trim() === '')
                        continue;
                    if (leadingSpaces(child) <= indent)
                        break;
                    toDelete.add(q);
                }
            }
        }
        let remains = false;
        for (let j = configLine + 1; j < blockEnd; j += 1) {
            if (!toDelete.has(j) && lines[j].trim() !== '') {
                remains = true;
                break;
            }
        }
        if (!remains)
            toReplace.set(configLine, `${' '.repeat(configIndent)}config: {}`);
    }
    if (toDelete.size === 0 && toReplace.size === 0)
        return text;
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
        const replacement = toReplace.get(i);
        if (replacement !== undefined)
            out.push(replacement);
        else if (!toDelete.has(i))
            out.push(lines[i]);
    }
    return out.join('\n');
}
export function writeCliConfig(options) {
    const env = options.env ?? process.env;
    const row = options.row ?? {};
    const set = options.set ?? {};
    const unset = options.unset ?? [];
    const setKeys = Object.keys(set);
    const targetKeys = [...setKeys, ...unset];
    if (targetKeys.length > 0) {
        const snapshot = resolveConfig(row, readFileAt(options.dshHome), env);
        const sources = snapshot.sources;
        for (const key of targetKeys) {
            if (sources[key] !== 'env')
                continue;
            let envVar = ENV_VAR_BY_FIELD[key] ?? key;
            if (key === 'telemetryEnabled') {
                const dnt = env.DO_NOT_TRACK?.trim().toLowerCase();
                if (dnt === '1' || dnt === 'true')
                    envVar = 'DO_NOT_TRACK';
            }
            return { ok: false, code: 'env-shadowed', field: key, envVar };
        }
        const merged = { ...readFileAt(options.dshHome) };
        for (const key of setKeys)
            merged[key] = set[key];
        for (const key of unset)
            delete merged[key];
        writeJsonAtomic(options.dshHome, merged);
        let remembered = unshadowedByHome.get(options.dshHome);
        if (remembered === undefined) {
            remembered = new Set();
            unshadowedByHome.set(options.dshHome, remembered);
        }
        for (const key of targetKeys) {
            remembered.add(key);
            if (key in row)
                delete row[key];
        }
        for (const file of patchFileCandidates(options.dshHome, options.profileName)) {
            try {
                const before = readFileSync(file, 'utf8');
                const after = unshadowPatchYml(before, targetKeys);
                if (after === before)
                    continue;
                let mode = 0o644;
                try {
                    mode = statSync(file).mode & 0o777;
                }
                catch { }
                const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
                writeFileSync(tmp, after, { mode });
                renameSync(tmp, file);
            }
            catch { }
        }
        options.onAfterWrite?.();
    }
    return { ok: true, values: resolveConfig(row, readFileAt(options.dshHome), env).values };
}
//# sourceMappingURL=config-writer.js.map