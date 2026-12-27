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
  readonly betterSidebar: AdapterCompatWindowPolicy
}

export const DEFAULT_COMPAT_POLICY: CompatPolicyBundle = Object.freeze({
  dsh: Object.freeze({
    minSupported: COMPAT_WINDOW_DEFAULTS.dsh.minSupported,
    sunsetBefore: COMPAT_WINDOW_DEFAULTS.dsh.sunsetBefore,
    nextMinSupported: COMPAT_WINDOW_DEFAULTS.dsh.nextMinSupported,
    nextMinTrigger: COMPAT_WINDOW_DEFAULTS.dsh.nextMinTrigger,
  }),
  betterSidebar: Object.freeze({
    plugin: COMPAT_WINDOW_DEFAULTS.betterSidebar.plugin,
    minSupported: COMPAT_WINDOW_DEFAULTS.betterSidebar.minSupported,
    sunsetBefore: COMPAT_WINDOW_DEFAULTS.betterSidebar.sunsetBefore,
    nextMinSupported: COMPAT_WINDOW_DEFAULTS.betterSidebar.nextMinSupported,
    nextMinTrigger: COMPAT_WINDOW_DEFAULTS.betterSidebar.nextMinTrigger,
  }),
})

export const DSH_COMPAT_POLICY: CompatWindowPolicy = DEFAULT_COMPAT_POLICY.dsh

export const BETTER_SIDEBAR_COMPAT_POLICY: AdapterCompatWindowPolicy = DEFAULT_COMPAT_POLICY.betterSidebar

export const COMPAT_WINDOW_ENV_KEYS = {
  dshMinSupported: 'ZR_COMPAT_DSH_MIN',
  dshSunsetBefore: 'ZR_COMPAT_DSH_SUNSET',
  dshNextMinSupported: 'ZR_COMPAT_DSH_NEXT_MIN',
  nextMinTrigger: 'ZR_COMPAT_NEXT_TRIGGER',
  dshNextMinTrigger: 'ZR_COMPAT_DSH_NEXT_TRIGGER',
  betterSidebarMinSupported: 'ZR_COMPAT_BETTER_SIDEBAR_MIN',
  betterSidebarSunsetBefore: 'ZR_COMPAT_BETTER_SIDEBAR_SUNSET',
  betterSidebarNextMinSupported: 'ZR_COMPAT_BETTER_SIDEBAR_NEXT_MIN',
  betterSidebarNextMinTrigger: 'ZR_COMPAT_BETTER_SIDEBAR_NEXT_TRIGGER',
} as const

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
  const betterSidebarWindow = normalizeWindowPolicy({
    minSupported: validSemverValue(
      env?.[COMPAT_WINDOW_ENV_KEYS.betterSidebarMinSupported],
      base.betterSidebar.minSupported,
    ),
    sunsetBefore: validSemverValue(
      env?.[COMPAT_WINDOW_ENV_KEYS.betterSidebarSunsetBefore],
      base.betterSidebar.sunsetBefore,
    ),
    nextMinSupported: validSemverValue(
      env?.[COMPAT_WINDOW_ENV_KEYS.betterSidebarNextMinSupported],
      base.betterSidebar.nextMinSupported,
    ),
    nextMinTrigger:
      validTriggerValue(env?.[COMPAT_WINDOW_ENV_KEYS.betterSidebarNextMinTrigger])
      ?? sharedTrigger
      ?? base.betterSidebar.nextMinTrigger,
  })
  return {
    dsh,
    betterSidebar: {
      plugin: base.betterSidebar.plugin,
      ...betterSidebarWindow,
    },
  }
}

export function parseCompatPolicyBundle(
  raw: unknown,
  fallback: CompatPolicyBundle = DEFAULT_COMPAT_POLICY,
): CompatPolicyBundle {
  if (!isPlainObject(raw)) {
    return {
      dsh: normalizeWindowPolicy(fallback.dsh),
      betterSidebar: {
        plugin: fallback.betterSidebar.plugin,
        ...normalizeWindowPolicy(fallback.betterSidebar),
      },
    }
  }
  const rawDsh = isPlainObject(raw.dsh) ? raw.dsh : undefined
  const rawBs = isPlainObject(raw.betterSidebar) ? raw.betterSidebar : undefined
  const dsh = normalizeWindowPolicy({
    minSupported: validSemverValue(rawDsh?.minSupported, fallback.dsh.minSupported),
    sunsetBefore: validSemverValue(rawDsh?.sunsetBefore, fallback.dsh.sunsetBefore),
    nextMinSupported: validSemverValue(rawDsh?.nextMinSupported, fallback.dsh.nextMinSupported),
    nextMinTrigger: validTriggerValue(rawDsh?.nextMinTrigger) ?? fallback.dsh.nextMinTrigger,
  })
  const betterSidebarWindow = normalizeWindowPolicy({
    minSupported: validSemverValue(rawBs?.minSupported, fallback.betterSidebar.minSupported),
    sunsetBefore: validSemverValue(rawBs?.sunsetBefore, fallback.betterSidebar.sunsetBefore),
    nextMinSupported: validSemverValue(rawBs?.nextMinSupported, fallback.betterSidebar.nextMinSupported),
    nextMinTrigger: validTriggerValue(rawBs?.nextMinTrigger) ?? fallback.betterSidebar.nextMinTrigger,
  })
  return {
    dsh,
    betterSidebar: {
      plugin: fallback.betterSidebar.plugin,
      ...betterSidebarWindow,
    },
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
  return windowPolicyEquals(a.dsh, b.dsh)
    && a.betterSidebar.plugin === b.betterSidebar.plugin
    && windowPolicyEquals(a.betterSidebar, b.betterSidebar)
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

export function evaluateBetterSidebarSupport(
  version: string | undefined,
  policy: Pick<CompatWindowPolicy, 'minSupported' | 'sunsetBefore'> = BETTER_SIDEBAR_COMPAT_POLICY,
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
