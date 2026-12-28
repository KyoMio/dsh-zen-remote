import { COMPAT_WINDOW_DEFAULTS } from './compat-window-defaults.ts'
import { isPlainObject } from './plain-object.ts'

export type SupportVerdict = 'supported' | 'deprecated' | 'unsupported' | 'unknown'

export type VersionDirection = 'local-older' | 'server-older' | 'equal' | 'unknown'

export interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (number | string)[]
}

export interface CompatWindowPolicy {
  readonly minSupported: string
  readonly sunsetBefore: string
  readonly nextMinSupported: string
  readonly nextMinTrigger: string
}

export interface AdapterCompatWindowPolicy extends CompatWindowPolicy {
  readonly plugin: string
}

export interface CompatPolicyBundle {
  readonly dsh: CompatWindowPolicy
  readonly adapters: Readonly<Record<string, AdapterCompatWindowPolicy>>
}

function freezeAdapterMap(
  entries: Readonly<Record<string, AdapterCompatWindowPolicy>>,
): Readonly<Record<string, AdapterCompatWindowPolicy>> {
  const out: Record<string, AdapterCompatWindowPolicy> = {}
  for (const [plugin, policy] of Object.entries(entries)) {
    out[plugin] = Object.freeze({
      plugin: policy.plugin,
      minSupported: policy.minSupported,
      sunsetBefore: policy.sunsetBefore,
      nextMinSupported: policy.nextMinSupported,
      nextMinTrigger: policy.nextMinTrigger,
    })
  }
  return Object.freeze(out)
}

export const DEFAULT_COMPAT_POLICY: CompatPolicyBundle = Object.freeze({
  dsh: Object.freeze({
    minSupported: COMPAT_WINDOW_DEFAULTS.dsh.minSupported,
    sunsetBefore: COMPAT_WINDOW_DEFAULTS.dsh.sunsetBefore,
    nextMinSupported: COMPAT_WINDOW_DEFAULTS.dsh.nextMinSupported,
    nextMinTrigger: COMPAT_WINDOW_DEFAULTS.dsh.nextMinTrigger,
  }),
  adapters: freezeAdapterMap(COMPAT_WINDOW_DEFAULTS.adapters),
})

export const DSH_COMPAT_POLICY: CompatWindowPolicy = DEFAULT_COMPAT_POLICY.dsh

export const COMPAT_WINDOW_ENV_KEYS = {
  dshMinSupported: 'ZR_COMPAT_DSH_MIN',
  dshSunsetBefore: 'ZR_COMPAT_DSH_SUNSET',
  dshNextMinSupported: 'ZR_COMPAT_DSH_NEXT_MIN',
  nextMinTrigger: 'ZR_COMPAT_NEXT_TRIGGER',
  dshNextMinTrigger: 'ZR_COMPAT_DSH_NEXT_TRIGGER',
} as const

function normalizeAdapterEnvSlug(plugin: string): string {
  return plugin
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
}

export function adapterCompatEnvKeys(plugin: string): {
  readonly minSupported: string
  readonly sunsetBefore: string
  readonly nextMinSupported: string
  readonly nextMinTrigger: string
} {
  const slug = normalizeAdapterEnvSlug(plugin)
  const prefix = `ZR_COMPAT_ADAPTER_${slug}`
  return {
    minSupported: `${prefix}_MIN`,
    sunsetBefore: `${prefix}_SUNSET`,
    nextMinSupported: `${prefix}_NEXT_MIN`,
    nextMinTrigger: `${prefix}_NEXT_TRIGGER`,
  }
}

function legacyDshPrefixAdapterEnvKeys(plugin: string): {
  readonly minSupported: string
  readonly sunsetBefore: string
  readonly nextMinSupported: string
  readonly nextMinTrigger: string
} | undefined {
  const trimmed = plugin.trim()
  if (!/^dsh-/iu.test(trimmed)) return undefined
  const slug = normalizeAdapterEnvSlug(trimmed)
  if (!slug.startsWith('DSH_') || slug.length <= 4) return undefined
  const shortPrefix = `ZR_COMPAT_${slug.slice(4)}`
  return {
    minSupported: `${shortPrefix}_MIN`,
    sunsetBefore: `${shortPrefix}_SUNSET`,
    nextMinSupported: `${shortPrefix}_NEXT_MIN`,
    nextMinTrigger: `${shortPrefix}_NEXT_TRIGGER`,
  }
}

export function getAdapterCompatPolicy(
  bundle: CompatPolicyBundle | undefined,
  plugin: string | undefined,
): AdapterCompatWindowPolicy | undefined {
  if (bundle === undefined || typeof plugin !== 'string' || plugin === '') return undefined
  return Object.prototype.hasOwnProperty.call(bundle.adapters, plugin)
    ? bundle.adapters[plugin]
    : undefined
}

const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const DIGITS_RE = /^\d+$/
const COMPAT_TRIGGER_RE = /^[\x21-\x7e]+$/u

export function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 64) return null
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null

  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null
  }

  const preRaw = match[4]
  const prerelease: (number | string)[] = []
  if (preRaw !== undefined) {
    for (const part of preRaw.split('.')) {
      if (part.length === 0) return null
      if (DIGITS_RE.test(part)) {
        if (part.length > 1 && part.startsWith('0')) return null
        const num = Number(part)
        if (!Number.isSafeInteger(num)) return null
        prerelease.push(num)
      } else {
        prerelease.push(part)
      }
    }
  }

  return { major, minor, patch, prerelease }
}

function validSemverValue(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return parseSemver(trimmed) !== null ? trimmed : fallback
}

function validTriggerValue(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 32) return undefined
  return COMPAT_TRIGGER_RE.test(trimmed) ? trimmed : undefined
}

function maxSemver(a: string, b: string): string {
  const cmp = compareSemver(a, b)
  return cmp !== null && cmp < 0 ? b : a
}

function normalizeWindowPolicy(policy: CompatWindowPolicy): CompatWindowPolicy {
  const minSupported = policy.minSupported
  const sunsetBefore = maxSemver(policy.sunsetBefore, minSupported)
  const nextMinSupported = maxSemver(policy.nextMinSupported, sunsetBefore)
  return {
    minSupported,
    sunsetBefore,
    nextMinSupported,
    nextMinTrigger: policy.nextMinTrigger,
  }
}

function validSemverFromCandidates(candidates: readonly unknown[], fallback: string): string {
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (parseSemver(trimmed) !== null) return trimmed
  }
  return fallback
}

function validTriggerFromCandidates(candidates: readonly unknown[], fallback: string): string {
  for (const raw of candidates) {
    const valid = validTriggerValue(raw)
    if (valid !== undefined) return valid
  }
  return fallback
}

function isSafePluginKey(plugin: string): boolean {
  return plugin.length > 0
    && plugin.length <= 128
    && plugin.trim() === plugin
    && plugin !== '__proto__'
    && plugin !== 'constructor'
    && plugin !== 'prototype'
}

export function resolveCompatPolicy(
  env?: Readonly<Record<string, string | undefined>>,
  base: CompatPolicyBundle = DEFAULT_COMPAT_POLICY,
): CompatPolicyBundle {
  const sharedTrigger = validTriggerValue(env?.[COMPAT_WINDOW_ENV_KEYS.nextMinTrigger])
  const dsh = normalizeWindowPolicy({
    minSupported: validSemverValue(env?.[COMPAT_WINDOW_ENV_KEYS.dshMinSupported], base.dsh.minSupported),
    sunsetBefore: validSemverValue(env?.[COMPAT_WINDOW_ENV_KEYS.dshSunsetBefore], base.dsh.sunsetBefore),
    nextMinSupported: validSemverValue(env?.[COMPAT_WINDOW_ENV_KEYS.dshNextMinSupported], base.dsh.nextMinSupported),
    nextMinTrigger:
      validTriggerValue(env?.[COMPAT_WINDOW_ENV_KEYS.dshNextMinTrigger])
      ?? sharedTrigger
      ?? base.dsh.nextMinTrigger,
  })
  const adapters: Record<string, AdapterCompatWindowPolicy> = {}
  for (const [plugin, basePolicy] of Object.entries(base.adapters)) {
    const keys = adapterCompatEnvKeys(plugin)
    const legacyKeys = legacyDshPrefixAdapterEnvKeys(plugin)
    const adapterWindow = normalizeWindowPolicy({
      minSupported: validSemverFromCandidates(
        [env?.[keys.minSupported], legacyKeys ? env?.[legacyKeys.minSupported] : undefined],
        basePolicy.minSupported,
      ),
      sunsetBefore: validSemverFromCandidates(
        [env?.[keys.sunsetBefore], legacyKeys ? env?.[legacyKeys.sunsetBefore] : undefined],
        basePolicy.sunsetBefore,
      ),
      nextMinSupported: validSemverFromCandidates(
        [env?.[keys.nextMinSupported], legacyKeys ? env?.[legacyKeys.nextMinSupported] : undefined],
        basePolicy.nextMinSupported,
      ),
      nextMinTrigger: validTriggerFromCandidates(
        [env?.[keys.nextMinTrigger], legacyKeys ? env?.[legacyKeys.nextMinTrigger] : undefined, sharedTrigger],
        basePolicy.nextMinTrigger,
      ),
    })
    adapters[plugin] = {
      plugin,
      ...adapterWindow,
    }
  }
  return {
    dsh,
    adapters,
  }
}

export function serializeCompatPolicyBundle(
  bundle: CompatPolicyBundle,
  legacyWireKeys: Readonly<Record<string, string>> = COMPAT_WINDOW_DEFAULTS.legacyWireKeys,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    dsh: bundle.dsh,
    adapters: bundle.adapters,
  }
  for (const [plugin, wireKey] of Object.entries(legacyWireKeys)) {
    if (wireKey === 'dsh' || wireKey === 'adapters' || !isSafePluginKey(wireKey)) continue
    const adapterPolicy = getAdapterCompatPolicy(bundle, plugin)
    if (adapterPolicy !== undefined) {
      out[wireKey] = adapterPolicy
    }
  }
  return out
}

export function parseCompatPolicyBundle(
  raw: unknown,
  fallback: CompatPolicyBundle = DEFAULT_COMPAT_POLICY,
  legacyWireKeys: Readonly<Record<string, string>> = COMPAT_WINDOW_DEFAULTS.legacyWireKeys,
): CompatPolicyBundle {
  const normalizeFallbackAdapters = (): Record<string, AdapterCompatWindowPolicy> => {
    const out: Record<string, AdapterCompatWindowPolicy> = {}
    for (const [plugin, fallbackPolicy] of Object.entries(fallback.adapters)) {
      out[plugin] = {
        plugin,
        ...normalizeWindowPolicy(fallbackPolicy),
      }
    }
    return out
  }
  if (!isPlainObject(raw)) {
    return {
      dsh: normalizeWindowPolicy(fallback.dsh),
      adapters: normalizeFallbackAdapters(),
    }
  }
  const rawDsh = isPlainObject(raw.dsh) ? raw.dsh : undefined
  const rawAdapters = isPlainObject(raw.adapters) ? raw.adapters : undefined
  const readLegacyRawEntry = (plugin: string): Record<string, unknown> | undefined => {
    if (!Object.prototype.hasOwnProperty.call(legacyWireKeys, plugin)) return undefined
    const wireKey = legacyWireKeys[plugin]
    if (typeof wireKey !== 'string' || wireKey === 'dsh' || wireKey === 'adapters' || !isSafePluginKey(wireKey)) {
      return undefined
    }
    return Object.prototype.hasOwnProperty.call(raw, wireKey) && isPlainObject(raw[wireKey])
      ? raw[wireKey]
      : undefined
  }
  const dsh = normalizeWindowPolicy({
    minSupported: validSemverValue(rawDsh?.minSupported, fallback.dsh.minSupported),
    sunsetBefore: validSemverValue(rawDsh?.sunsetBefore, fallback.dsh.sunsetBefore),
    nextMinSupported: validSemverValue(rawDsh?.nextMinSupported, fallback.dsh.nextMinSupported),
    nextMinTrigger: validTriggerValue(rawDsh?.nextMinTrigger) ?? fallback.dsh.nextMinTrigger,
  })
  const adapters: Record<string, AdapterCompatWindowPolicy> = {}
  for (const [plugin, fallbackPolicy] of Object.entries(fallback.adapters)) {
    const rawEntry = (
      rawAdapters !== undefined
      && Object.prototype.hasOwnProperty.call(rawAdapters, plugin)
      && isPlainObject(rawAdapters[plugin])
        ? rawAdapters[plugin]
        : undefined
    ) ?? readLegacyRawEntry(plugin)
    const adapterWindow = normalizeWindowPolicy({
      minSupported: validSemverValue(rawEntry?.minSupported, fallbackPolicy.minSupported),
      sunsetBefore: validSemverValue(rawEntry?.sunsetBefore, fallbackPolicy.sunsetBefore),
      nextMinSupported: validSemverValue(rawEntry?.nextMinSupported, fallbackPolicy.nextMinSupported),
      nextMinTrigger: validTriggerValue(rawEntry?.nextMinTrigger) ?? fallbackPolicy.nextMinTrigger,
    })
    adapters[plugin] = {
      plugin,
      ...adapterWindow,
    }
  }
  const parseExtraAdapterEntry = (plugin: string, rawValue: unknown): void => {
    if (Object.prototype.hasOwnProperty.call(adapters, plugin)) return
    if (!isSafePluginKey(plugin) || !isPlainObject(rawValue)) return
    const minRaw = typeof rawValue.minSupported === 'string' ? rawValue.minSupported.trim() : ''
    const sunsetRaw = typeof rawValue.sunsetBefore === 'string' ? rawValue.sunsetBefore.trim() : ''
    const nextMinRaw = typeof rawValue.nextMinSupported === 'string' ? rawValue.nextMinSupported.trim() : ''
    if (parseSemver(minRaw) === null || parseSemver(sunsetRaw) === null || parseSemver(nextMinRaw) === null) {
      return
    }
    const adapterWindow = normalizeWindowPolicy({
      minSupported: minRaw,
      sunsetBefore: sunsetRaw,
      nextMinSupported: nextMinRaw,
      nextMinTrigger: validTriggerValue(rawValue.nextMinTrigger) ?? dsh.nextMinTrigger,
    })
    adapters[plugin] = {
      plugin,
      ...adapterWindow,
    }
  }
  if (rawAdapters !== undefined) {
    for (const [plugin, rawValue] of Object.entries(rawAdapters)) {
      parseExtraAdapterEntry(plugin, rawValue)
    }
  }
  for (const plugin of Object.keys(legacyWireKeys)) {
    const legacyRaw = readLegacyRawEntry(plugin)
    if (legacyRaw !== undefined) {
      parseExtraAdapterEntry(plugin, legacyRaw)
    }
  }
  return {
    dsh,
    adapters,
  }
}

function windowPolicyEquals(a: CompatWindowPolicy, b: CompatWindowPolicy): boolean {
  return a.minSupported === b.minSupported
    && a.sunsetBefore === b.sunsetBefore
    && a.nextMinSupported === b.nextMinSupported
    && a.nextMinTrigger === b.nextMinTrigger
}

export function compatPolicyEquals(
  a: CompatPolicyBundle | undefined,
  b: CompatPolicyBundle | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  if (!windowPolicyEquals(a.dsh, b.dsh)) return false
  const aKeys = Object.keys(a.adapters)
  const bKeys = Object.keys(b.adapters)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b.adapters, key)) return false
    const ap = a.adapters[key]!
    const bp = b.adapters[key]!
    if (ap.plugin !== bp.plugin || !windowPolicyEquals(ap, bp)) return false
  }
  return true
}

export function compareSemver(a: string | undefined, b: string | undefined): -1 | 0 | 1 | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return null

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i]!
    const bi = bPre[i]!
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai < bi ? -1 : 1
    if (aNum !== bNum) return aNum ? -1 : 1
    return (ai as string) < (bi as string) ? -1 : 1
  }
  if (aPre.length === bPre.length) return 0
  return aPre.length < bPre.length ? -1 : 1
}

export function sameMajorMinorTrack(a: string | undefined, b: string | undefined): boolean {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return false
  if (pa.major !== pb.major || pa.minor !== pb.minor) return false
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return true
  if (pa.prerelease.length === 0 || pb.prerelease.length === 0) return false
  return pa.prerelease[0] === pb.prerelease[0]
}

function evaluateSupport(
  version: string | undefined,
  policy: Pick<CompatWindowPolicy, 'minSupported' | 'sunsetBefore'>,
): SupportVerdict {
  const cmpMin = compareSemver(version, policy.minSupported)
  if (cmpMin === null) return 'unknown'
  if (cmpMin < 0) return 'unsupported'
  const cmpSunset = compareSemver(version, policy.sunsetBefore)
  if (cmpSunset !== null && cmpSunset < 0) return 'deprecated'
  return 'supported'
}

export function evaluateDshSupport(
  version: string | undefined,
  policy: Pick<CompatWindowPolicy, 'minSupported' | 'sunsetBefore'> = DSH_COMPAT_POLICY,
): SupportVerdict {
  return evaluateSupport(version, policy)
}

export function evaluateAdapterSupport(
  version: string | undefined,
  policy: Pick<CompatWindowPolicy, 'minSupported' | 'sunsetBefore'>,
): SupportVerdict {
  return evaluateSupport(version, policy)
}

export function compareVersionDirection(
  localVersion: string | undefined,
  serverVersion: string | undefined,
): VersionDirection {
  const cmp = compareSemver(localVersion, serverVersion)
  if (cmp === null) return 'unknown'
  if (cmp < 0) return 'local-older'
  if (cmp > 0) return 'server-older'
  return 'equal'
}

export function olderSideOfDirection(direction: VersionDirection): 'local' | 'server' | 'unknown' {
  return direction === 'local-older' ? 'local' : direction === 'server-older' ? 'server' : 'unknown'
}
