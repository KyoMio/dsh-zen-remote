import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../fs-atomic.js'
import { resolveConfig } from '../config.js'
import type { ConfigSource, ZenRemoteConfig } from '../config.js'

export const ENV_VAR_BY_FIELD: Readonly<Partial<Record<keyof ZenRemoteConfig, string>>> = {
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
}

export interface WriteCliConfigOptions {
  dshHome: string
  profileName?: string | undefined
  row?: Record<string, unknown> | undefined
  env?: NodeJS.ProcessEnv | undefined
  set?: Record<string, unknown> | undefined
  unset?: readonly string[] | undefined
  onAfterWrite?: (() => void) | undefined
}

export type WriteCliConfigResult =
  | { ok: true; values: ZenRemoteConfig }
  | { ok: false; code: 'env-shadowed'; field: string; envVar: string }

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
const unshadowedByHome = new Map<string, Set<string>>()

export function applyUnshadowedRowKeys(dshHome: string, row: Record<string, unknown> | undefined): void {
  if (row === undefined || row === null || typeof row !== 'object') return
  const keys = unshadowedByHome.get(dshHome)
  if (keys === undefined) return
  for (const key of keys) {
    const val = row[key]
    if (val !== null && typeof val === 'object' && typeof (val as { get?: unknown }).get === 'function') {
      delete row[key]
    }
  }
}

export function clearUnshadowedRowKeys(dshHome: string, keys: readonly string[]): void {
  const set = unshadowedByHome.get(dshHome)
  if (set === undefined) return
  for (const key of keys) set.delete(key)
}

function readFileAt(dshHome: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dshHome, 'lan-gate.config.json'), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

function writeJsonAtomic(dshHome: string, body: Record<string, unknown>): void {
  const file = join(dshHome, 'lan-gate.config.json')
  atomicWriteFileSync(file, `${JSON.stringify(body, null, 2)}\n`, {
    mode: 0o600,
    strictChmod: true,
    fallbackDirectWrite: false,
  })
}

function patchFileCandidates(dshHome: string, profileName: string | undefined): string[] {
  const out: string[] = []
  const push = (candidate: string): void => {
    if (!out.includes(candidate) && existsQuiet(candidate)) out.push(candidate)
  }
  if (profileName !== undefined && profileName !== '') {
    push(join(dshHome, 'profiles', profileName, 'cordis.patch.yml'))
  }
  const profilesDir = join(dshHome, 'profiles')
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === 'desktop') continue
      push(join(profilesDir, entry.name, 'cordis.patch.yml'))
    }
  } catch {}
  return out
}

function existsQuiet(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function leadingSpaces(line: string): number {
  const match = /^[ \t]*/u.exec(line)
  return match === null ? 0 : match[0].length
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

/**
 * Remove `keys` from EVERY `- id: dsh-zen-remote` (or bare `id:`) entry's
 * `config:` block, purely textually: a key line and its deeper-indented
 * children disappear, every other line — comments, other plugins' blocks,
 * formatting — survives byte for byte. A block emptied by the removal keeps
 * a `config: {}` line (an entry with no config key at all changes loader
 * semantics). No match, no change: the same string comes back.
 */
function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

export function unshadowPatchYml(text: string, keys: readonly string[]): string {
  if (keys.length === 0) return text
  const lines = text.split('\n')
  const toDelete = new Set<number>()
  const toReplace = new Map<number, string>()

  for (let i = 0; i < lines.length; i += 1) {
    const idMatch = /^([ \t]*(?:-[ \t]+)?)(id):[ \t]*dsh-zen-remote[ \t]*(?:#.*)?$/u.exec(stripTrailingCr(lines[i]))
    if (idMatch === null) continue
    const keyIndent = idMatch[1].length

    let configLine = -1
    let configIndent = -1
    for (let j = i + 1; j < lines.length; j += 1) {
      const bare = stripTrailingCr(lines[j])
      if (bare.trim() === '') continue
      const indent = leadingSpaces(bare)
      if (indent < keyIndent) break
      if (indent === keyIndent && /^[ \t]*config[ \t]*:(\s|$|#)/u.test(bare)) {
        configLine = j
        configIndent = indent
        break
      }
    }
    if (configLine === -1) continue

    let blockEnd = configLine + 1
    let minIndent = Number.POSITIVE_INFINITY
    while (blockEnd < lines.length) {
      const bare = stripTrailingCr(lines[blockEnd])
      if (bare.trim() === '') {
        blockEnd += 1
        continue
      }
      const indent = leadingSpaces(bare)
      if (indent <= configIndent) break
      if (indent < minIndent) minIndent = indent
      blockEnd += 1
    }
    if (!Number.isFinite(minIndent)) continue

    for (const key of keys) {
      const keyLine = new RegExp(`^([ \\t]*)${escapeRegExp(key)}[ \\t]*:(\\s|$|#)`, 'u')
      for (let j = configLine + 1; j < blockEnd; j += 1) {
        if (toDelete.has(j)) continue
        const bare = stripTrailingCr(lines[j])
        if (bare.trim() === '') continue
        const indent = leadingSpaces(bare)
        if (indent !== minIndent || !keyLine.test(bare)) continue
        toDelete.add(j)
        for (let q = j + 1; q < blockEnd; q += 1) {
          const childBare = stripTrailingCr(lines[q])
          if (childBare.trim() === '') continue
          if (leadingSpaces(childBare) <= indent) break
          toDelete.add(q)
        }
      }
    }
    let remains = false
    for (let j = configLine + 1; j < blockEnd; j += 1) {
      if (!toDelete.has(j) && stripTrailingCr(lines[j]).trim() !== '') {
        remains = true
        break
      }
    }
    if (!remains) {
      const eol = lines[configLine].endsWith('\r') ? '\r' : ''
      toReplace.set(configLine, `${' '.repeat(configIndent)}config: {}${eol}`)
    }
  }

  if (toDelete.size === 0 && toReplace.size === 0) return text
  const out: string[] = []
  for (let i = 0; i < lines.length; i += 1) {
    const replacement = toReplace.get(i)
    if (replacement !== undefined) out.push(replacement)
    else if (!toDelete.has(i)) out.push(lines[i])
  }
  return out.join('\n')
}

export function writeCliConfig(options: WriteCliConfigOptions): WriteCliConfigResult {
  const env = options.env ?? process.env
  const row = options.row ?? {}
  const set = options.set ?? {}
  const unset = options.unset ?? []
  const setKeys = Object.keys(set)
  const targetKeys = [...setKeys, ...unset]

  if (targetKeys.length > 0) {
    const snapshot = resolveConfig(row, readFileAt(options.dshHome), env)
    const sources = snapshot.sources as Record<string, ConfigSource>
    for (const key of targetKeys) {
      if (sources[key] !== 'env') continue
      let envVar = ENV_VAR_BY_FIELD[key as keyof ZenRemoteConfig] ?? key
      if (key === 'telemetryEnabled') {
        const dnt = env.DO_NOT_TRACK?.trim().toLowerCase()
        if (dnt === '1' || dnt === 'true') envVar = 'DO_NOT_TRACK'
      }
      return { ok: false, code: 'env-shadowed', field: key, envVar }
    }

    const merged: Record<string, unknown> = { ...readFileAt(options.dshHome) }
    for (const key of setKeys) merged[key] = set[key]
    for (const key of unset) delete merged[key]
    writeJsonAtomic(options.dshHome, merged)

    let remembered = unshadowedByHome.get(options.dshHome)
    if (remembered === undefined) {
      remembered = new Set<string>()
      unshadowedByHome.set(options.dshHome, remembered)
    }
    for (const key of targetKeys) {
      remembered.add(key)
      if (key in row) delete row[key]
    }

    for (const file of patchFileCandidates(options.dshHome, options.profileName)) {
      try {
        const before = readFileSync(file, 'utf8')
        const after = unshadowPatchYml(before, targetKeys)
        if (after === before) continue
        let mode = 0o644
        try {
          mode = statSync(file).mode & 0o777
        } catch {}
        atomicWriteFileSync(file, after, { mode })
      } catch {}
    }

    options.onAfterWrite?.()
  }

  return { ok: true, values: resolveConfig(row, readFileAt(options.dshHome), env).values }
}
