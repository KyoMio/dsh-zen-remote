import { readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { compareVersionDirection } from './compat-policy.js'
import { isPlainObject } from './plain-object.js'
import {
  adapterOwnsRegistryEntry,
  assertValidRuntimeAdapter,
  normalizeAdapter,
} from './plugin-adapter-core.js'
import type { BridgeAdapterDefinition, NormalizedAdapter } from './plugin-adapter-core.js'
import type { BridgeRegistry } from './plugin-bridge.js'

const DEFAULT_RECONCILE_INTERVAL_MS = 2_000
const MAX_ANCESTOR_STEPS = 10
const MAX_RESOLUTION_DEPTH = 2

export interface LocalPluginSnapshot {
  plugin: string
  version: string
  adapted: boolean
  stagedVersion?: string
}

export interface AdapterReconciler<
  TAdapter extends {
    plugin: string
    versions: readonly string[]
    routes: readonly { requiresSurface?: unknown }[]
    surfaceExtractor?: unknown
    backendFiles?: unknown
    viaGatewayRefusals?: unknown
    refusalTelemetry?: unknown
  } = BridgeAdapterDefinition,
> {
  reconcileNow(force?: boolean): boolean
  getAdapters(): readonly NormalizedAdapter[]
  getAllAdapterDefs(): readonly TAdapter[]
  addAdapter(adapter: TAdapter): () => void
  getLocalPlugins(): LocalPluginSnapshot[]
  getStagedVersion(plugin: string): string | undefined
  dispose(): void
}

interface PackageLookupResult {
  version?: unknown
  dir?: unknown
}

interface PluginPackagesServiceLike {
  packageOf?: (specifier: string, parentURL: string) => unknown
  resolution?: {
    computeLatestResolution?: () => unknown
  }
}

interface AdapterSlot {
  running?: NormalizedAdapter
  dispose?: () => void
  stagedVersion?: string
  lastOutcomeKey?: string
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function readPackageJsonVersion(pkgDir: string, expectedPlugin: string): string | undefined {
  try {
    const raw = readFileSync(join(pkgDir, 'package.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return undefined
    const name = nonEmptyString(parsed.name)
    if (name !== undefined && name !== expectedPlugin) return undefined
    return nonEmptyString(parsed.version)
  } catch {
    return undefined
  }
}

function readPackageJsonFileVersion(filePath: string, expectedPlugin: string): string | undefined {
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return undefined
    const name = nonEmptyString(parsed.name)
    if (name !== undefined && name !== expectedPlugin) return undefined
    return nonEmptyString(parsed.version)
  } catch {
    return undefined
  }
}

function isThenable(value: unknown): boolean {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
}

function readLatestResolution(packages: PluginPackagesServiceLike | undefined): unknown {
  const compute = packages?.resolution?.computeLatestResolution
  if (typeof compute !== 'function') return undefined
  try {
    const result = compute.call(packages?.resolution)
    if (isThenable(result)) {
      const catchFn = (result as { catch?: unknown }).catch
      if (typeof catchFn === 'function') {
        try {
          (catchFn as (fn: () => void) => unknown).call(result, () => {})
        } catch {
        }
      }
      return undefined
    }
    return result
  } catch {
    return undefined
  }
}

function entryNameOf(record: Record<string, unknown>): string | undefined {
  const direct = nonEmptyString(record.name) ?? nonEmptyString(record.packageName) ?? nonEmptyString(record.plugin)
  if (direct !== undefined) return direct
  if (isPlainObject(record.packageJson)) return nonEmptyString(record.packageJson.name)
  return undefined
}

function inspectResolutionEntry(
  entry: unknown,
  keyHint: string | undefined,
  pluginName: string,
  out: string[],
): boolean {
  if (typeof entry === 'string') {
    if (keyHint !== pluginName) return false
    const trimmed = entry.trim()
    if (trimmed === '') return false
    out.push(trimmed)
    const fromDir = readPackageJsonVersion(trimmed, pluginName)
    if (fromDir !== undefined) out.push(fromDir)
    return true
  }
  if (typeof entry !== 'object' || entry === null) return false
  const record = entry as Record<string, unknown>
  const name = entryNameOf(record)
  if (name !== undefined && name !== pluginName) return true
  const matched = name === pluginName || keyHint === pluginName
  if (!matched) return false

  const version = nonEmptyString(record.version)
  if (version !== undefined) out.push(version)
  if (isPlainObject(record.packageJson)) {
    const pkgVersion = nonEmptyString(record.packageJson.version)
    if (pkgVersion !== undefined) out.push(pkgVersion)
  }
  for (const dirField of [record.dir, record.path, record.root, record.packageDir]) {
    const dir = nonEmptyString(dirField)
    if (dir === undefined) continue
    const fromDir = readPackageJsonVersion(dir, pluginName)
    if (fromDir !== undefined) out.push(fromDir)
  }
  const pkgJsonPath = nonEmptyString(record.packageJsonPath)
  if (pkgJsonPath !== undefined) {
    const fromFile = readPackageJsonFileVersion(pkgJsonPath, pluginName)
    if (fromFile !== undefined) out.push(fromFile)
  }
  return true
}

function collectResolutionCandidates(
  value: unknown,
  pluginName: string,
  out: string[],
  depth = 0,
  seen = new WeakSet<object>(),
): void {
  if (typeof value !== 'object' || value === null || isThenable(value)) return
  if (seen.has(value)) return
  seen.add(value)

  if (value instanceof Map) {
    if (value.has(pluginName)) {
      inspectResolutionEntry(value.get(pluginName), pluginName, pluginName, out)
    }
    for (const [key, entry] of value.entries()) {
      const keyHint = typeof key === 'string' ? key : undefined
      if (keyHint === pluginName) continue
      const handled = inspectResolutionEntry(entry, keyHint, pluginName, out)
      if (!handled && depth < MAX_RESOLUTION_DEPTH) {
        collectResolutionCandidates(entry, pluginName, out, depth + 1, seen)
      }
    }
    return
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const handled = inspectResolutionEntry(item, undefined, pluginName, out)
      if (!handled && depth < MAX_RESOLUTION_DEPTH) {
        collectResolutionCandidates(item, pluginName, out, depth + 1, seen)
      }
    }
    return
  }

  const record = value as Record<string, unknown>
  if (Object.hasOwn(record, pluginName)) {
    inspectResolutionEntry(record[pluginName], pluginName, pluginName, out)
  }
  const entryName = entryNameOf(record)
  if (entryName !== undefined) {
    if (entryName === pluginName) {
      inspectResolutionEntry(record, undefined, pluginName, out)
    }
    return
  }
  if (depth >= MAX_RESOLUTION_DEPTH) return
  for (const [key, nested] of Object.entries(record)) {
    if (key === pluginName) continue
    if (typeof nested !== 'object' || nested === null) continue
    const handled = inspectResolutionEntry(nested, key, pluginName, out)
    if (!handled) {
      collectResolutionCandidates(nested, pluginName, out, depth + 1, seen)
    }
  }
}

function collectProfileNodeModulesDirs(profileContext: unknown, foundDir: string | undefined): Set<string> {
  const dirs = new Set<string>()
  if (typeof profileContext === 'object' && profileContext !== null) {
    const record = profileContext as Record<string, unknown>
    for (const field of [record.dir, record.root, record.path, record.profileDir]) {
      const candidate = nonEmptyString(field)
      if (candidate !== undefined) dirs.add(join(candidate, 'node_modules'))
    }
  }
  if (foundDir !== undefined) {
    let current = resolve(foundDir)
    for (let step = 0; step < MAX_ANCESTOR_STEPS; step += 1) {
      if (basename(current) === 'node_modules') {
        dirs.add(current)
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return dirs
}

function probeStagedVersion(
  pluginName: string,
  installedVersion: string,
  foundDir: string | undefined,
  latestResolution: unknown,
  profileContext: unknown,
): string | undefined {
  const candidates: string[] = []
  try {
    if (latestResolution !== undefined) {
      collectResolutionCandidates(latestResolution, pluginName, candidates)
    }
    if (foundDir !== undefined) {
      const inPlace = readPackageJsonVersion(foundDir, pluginName)
      if (inPlace !== undefined) candidates.push(inPlace)
    }
    const pluginParts = pluginName.split('/')
    for (const nodeModulesDir of collectProfileNodeModulesDirs(profileContext, foundDir)) {
      const fromProfile = readPackageJsonVersion(join(nodeModulesDir, ...pluginParts), pluginName)
      if (fromProfile !== undefined) candidates.push(fromProfile)
    }
  } catch {
  }

  let best: string | undefined
  for (const candidate of candidates) {
    if (compareVersionDirection(installedVersion, candidate) !== 'local-older') continue
    if (best === undefined || compareVersionDirection(best, candidate) === 'local-older') {
      best = candidate
    }
  }
  return best
}

function readServiceSafely(
  holder: { get?: (name: string) => unknown },
  serviceName: string,
): unknown {
  try {
    return holder.get?.(serviceName)
  } catch {
    return undefined
  }
}

export function createAdapterReconciler<
  TAdapter extends {
    plugin: string
    versions: readonly string[]
    routes: readonly { requiresSurface?: unknown }[]
    surfaceExtractor?: unknown
    backendFiles?: unknown
    viaGatewayRefusals?: unknown
    refusalTelemetry?: unknown
  },
>(options: {
  readonly adapters: readonly TAdapter[]
  readonly registry: BridgeRegistry
  readonly getContext: () => { get?: (name: string) => unknown; baseUrl?: string }
  readonly resolveSurfaceDigest: (
    adapter: TAdapter,
    installedVersion: string,
    found: { version?: unknown; dir?: unknown } | undefined,
    warn: (text: string) => void,
  ) => string | undefined
  readonly resolveBackendDigest: (
    adapter: TAdapter,
    found: { version?: unknown; dir?: unknown } | undefined,
    warn: (text: string) => void,
  ) => string | undefined
  readonly logInfo?: (format: string, ...args: unknown[]) => void
  readonly logWarn?: (format: string, ...args: unknown[]) => void
  readonly onChange?: () => void
  readonly minIntervalMs?: number
  readonly now?: () => number
}): AdapterReconciler<TAdapter> {
  const {
    adapters,
    registry,
    getContext,
    resolveSurfaceDigest,
    resolveBackendDigest,
    logInfo,
    logWarn,
    onChange,
  } = options
  const minIntervalMs =
    options.minIntervalMs !== undefined && Number.isFinite(options.minIntervalMs) && options.minIntervalMs >= 0
      ? options.minIntervalMs
      : DEFAULT_RECONCILE_INTERVAL_MS
  const now = options.now ?? Date.now

  const staticPluginNames = new Set(adapters.map((adapter) => adapter.plugin))
  const dynamicAdapters: Array<{ readonly token: object; readonly adapter: TAdapter }> = []
  const slots = new Map<string, AdapterSlot>()
  for (const adapter of adapters) {
    slots.set(adapter.plugin, {})
  }

  let lastReconcileAt: number | undefined
  let disposed = false

  const emitWarn = (text: string): void => {
    logWarn?.('dsh-zen-remote adapter: %s', text)
  }

  const notifyChange = (): void => {
    try {
      onChange?.()
    } catch (error) {
      emitWarn(`onChange listener failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const getAllAdapterDefs = (): readonly TAdapter[] => [
    ...adapters,
    ...dynamicAdapters.map((entry) => entry.adapter),
  ]

  const clearRunning = (slot: AdapterSlot, pluginName: string): boolean => {
    if (slot.running === undefined) return false
    if (adapterOwnsRegistryEntry(slot.running, registry.get(pluginName))) {
      slot.dispose?.()
    }
    slot.running = undefined
    slot.dispose = undefined
    return true
  }

  const reconcileNow = (force = false): boolean => {
    if (disposed) return false
    const ts = now()
    if (!force && lastReconcileAt !== undefined && ts >= lastReconcileAt && ts - lastReconcileAt < minIntervalMs) {
      return false
    }
    lastReconcileAt = ts
    const allAdapters = getAllAdapterDefs()
    if (allAdapters.length === 0) return false

    const holder = getContext()
    const packages = readServiceSafely(holder, 'pluginPackages') as PluginPackagesServiceLike | undefined
    const profileContext = readServiceSafely(holder, 'profileContext')
    const baseUrl = typeof holder.baseUrl === 'string' ? holder.baseUrl : ''
    const latestResolution = readLatestResolution(packages)

    let changed = false
    for (const adapter of allAdapters) {
      const slot = slots.get(adapter.plugin) ?? (() => {
        const created: AdapterSlot = {}
        slots.set(adapter.plugin, created)
        return created
      })()

      const bufferedWarnings: string[] = []
      const collectWarn = (text: string): void => {
        bufferedWarnings.push(text)
      }

      try {
        let found: PackageLookupResult | undefined
        try {
          const raw = packages?.packageOf?.(adapter.plugin, baseUrl)
          if (raw !== null && typeof raw === 'object') {
            found = raw as PackageLookupResult
          }
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error))
        }

        const installedVersion = nonEmptyString(found?.version)
        const foundDir = nonEmptyString(found?.dir)
        if (installedVersion === undefined) {
          if (slot.stagedVersion !== undefined) {
            slot.stagedVersion = undefined
            changed = true
          }
          if (clearRunning(slot, adapter.plugin)) {
            changed = true
          }
          const outcomeKey = 'not-found'
          if (slot.lastOutcomeKey !== outcomeKey) {
            slot.lastOutcomeKey = outcomeKey
            emitWarn(`${adapter.plugin}: target package (or its version) not found; not registered`)
          }
          continue
        }

        const nextStaged = probeStagedVersion(
          adapter.plugin,
          installedVersion,
          foundDir,
          latestResolution,
          profileContext,
        )
        if (slot.stagedVersion !== nextStaged) {
          slot.stagedVersion = nextStaged
          changed = true
        }

        const existingEntry = registry.get(adapter.plugin)
        const ownedByUs = slot.running !== undefined && adapterOwnsRegistryEntry(slot.running, existingEntry)
        if (existingEntry !== undefined && !ownedByUs) {
          if (slot.running !== undefined) {
            slot.running = undefined
            slot.dispose = undefined
            changed = true
          }
          const outcomeKey = `yield:${existingEntry.version}:${existingEntry.digest}`
          if (slot.lastOutcomeKey !== outcomeKey) {
            slot.lastOutcomeKey = outcomeKey
            emitWarn(`${adapter.plugin}: the plugin registers its own bridge declaration; the adapter yields`)
          }
          continue
        }

        const unlisted = !adapter.versions.includes(installedVersion)
        const surfaceDigest = resolveSurfaceDigest(adapter, installedVersion, found, collectWarn)
        const backendDigest = resolveBackendDigest(adapter, found, collectWarn)
        const normalized = normalizeAdapter(adapter, installedVersion, { surfaceDigest, backendDigest })

        const latestEntry = registry.get(normalized.plugin)
        const stillOwnedByUs = slot.running !== undefined && adapterOwnsRegistryEntry(slot.running, latestEntry)
        if (latestEntry !== undefined && !stillOwnedByUs) {
          if (slot.running !== undefined) {
            slot.running = undefined
            slot.dispose = undefined
            changed = true
          }
          const outcomeKey = `yield:${latestEntry.version}:${latestEntry.digest}`
          if (slot.lastOutcomeKey !== outcomeKey) {
            slot.lastOutcomeKey = outcomeKey
            emitWarn(`${normalized.plugin}: the plugin registers its own bridge declaration; the adapter yields`)
          }
          continue
        }

        const sameRunning =
          stillOwnedByUs
          && slot.running !== undefined
          && slot.running.declaration.version === normalized.declaration.version
          && slot.running.digest === normalized.digest
          && slot.running.declaration.surfaceDigest === normalized.declaration.surfaceDigest
          && slot.running.declaration.backendDigest === normalized.declaration.backendDigest

        const okKey = `ok:${normalized.declaration.version}:${normalized.digest}:${normalized.declaration.surfaceDigest ?? ''}:${normalized.declaration.backendDigest ?? ''}`
        if (sameRunning) {
          if (slot.lastOutcomeKey !== okKey) {
            slot.lastOutcomeKey = okKey
            for (const text of bufferedWarnings) emitWarn(text)
          }
          continue
        }

        const dispose = registry.registerNormalized(normalized.declaration)
        slot.running = normalized
        slot.dispose = dispose
        slot.lastOutcomeKey = okKey
        changed = true
        for (const text of bufferedWarnings) emitWarn(text)
        if (unlisted && surfaceDigest !== undefined) {
          logInfo?.(
            'dsh-zen-remote adapter: %s bridged by surface digest %s (version %s unlisted)',
            normalized.plugin,
            surfaceDigest,
            installedVersion,
          )
        } else {
          logInfo?.('dsh-zen-remote adapter: %s adapted at version %s', normalized.plugin, installedVersion)
        }
      } catch (error) {
        if (clearRunning(slot, adapter.plugin)) {
          changed = true
        }
        const detail = error instanceof Error ? error.message : String(error)
        const outcomeKey = `refused:${detail}`
        if (slot.lastOutcomeKey !== outcomeKey) {
          slot.lastOutcomeKey = outcomeKey
          for (const text of bufferedWarnings) emitWarn(text)
          emitWarn(`${adapter.plugin} refused: ${detail}`)
        }
      }
    }
    return changed
  }

  const addAdapter = (adapter: TAdapter): (() => void) => {
    if (disposed) {
      throw new Error('runtime adapter: adapter reconciler is disposed')
    }
    const validated = assertValidRuntimeAdapter(adapter, getAllAdapterDefs()) as unknown as TAdapter
    const token = {}
    dynamicAdapters.push({ token, adapter: validated })
    if (!slots.has(validated.plugin)) {
      slots.set(validated.plugin, {})
    }
    reconcileNow(true)
    notifyChange()
    let entryDisposed = false
    return () => {
      if (entryDisposed) return
      entryDisposed = true
      const idx = dynamicAdapters.findIndex((entry) => entry.token === token)
      if (idx === -1) return
      dynamicAdapters.splice(idx, 1)
      const slot = slots.get(validated.plugin)
      if (slot !== undefined) {
        clearRunning(slot, validated.plugin)
        if (!staticPluginNames.has(validated.plugin)) {
          slots.delete(validated.plugin)
        }
      }
      notifyChange()
    }
  }

  return {
    reconcileNow,
    getAdapters(): readonly NormalizedAdapter[] {
      const live: NormalizedAdapter[] = []
      for (const adapter of getAllAdapterDefs()) {
        const running = slots.get(adapter.plugin)?.running
        if (running !== undefined && adapterOwnsRegistryEntry(running, registry.get(running.plugin))) {
          live.push(running)
        }
      }
      return live
    },
    getAllAdapterDefs,
    addAdapter,
    getLocalPlugins(): LocalPluginSnapshot[] {
      return registry.list().map((declaration) => {
        const slot = slots.get(declaration.plugin)
        const adapted = slot?.running !== undefined && adapterOwnsRegistryEntry(slot.running, declaration)
        const staged = slot?.stagedVersion
        const hasNewerStaged =
          typeof staged === 'string'
          && staged !== ''
          && compareVersionDirection(declaration.version, staged) === 'local-older'
        return {
          plugin: declaration.plugin,
          version: declaration.version,
          adapted,
          ...(hasNewerStaged ? { stagedVersion: staged } : {}),
        }
      })
    },
    getStagedVersion(plugin: string): string | undefined {
      const staged = slots.get(plugin)?.stagedVersion
      if (typeof staged !== 'string' || staged === '') return undefined
      const entry = registry.get(plugin)
      if (entry !== undefined && compareVersionDirection(entry.version, staged) !== 'local-older') {
        return undefined
      }
      return staged
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      dynamicAdapters.length = 0
      for (const [pluginName, slot] of slots.entries()) {
        clearRunning(slot, pluginName)
        slot.stagedVersion = undefined
        slot.lastOutcomeKey = undefined
      }
      for (const pluginName of [...slots.keys()]) {
        if (!staticPluginNames.has(pluginName)) {
          slots.delete(pluginName)
        }
      }
    },
  }
}
