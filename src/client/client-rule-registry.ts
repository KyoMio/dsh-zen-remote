import { bridgeStampAttribute } from '../client-data/remote-status.ts'
import type { ClientAdapterRule } from './remote-fetch.ts'

export interface ClientRuleRegistry {
  getRules(): readonly ClientAdapterRule[]
  registerRule(rule: ClientAdapterRule): () => void
  subscribe(listener: () => void): () => void
  dispose(): void
}

export interface ZenRemoteClientService {
  readonly apiVersion: number
  registerRule(rule: ClientAdapterRule): () => void
  listRules(): readonly string[]
}

/**
 * Reject client adapter rules that are malformed or contend for the same
 * page-level slot (`plugin`, bridge stamp attribute, or `unbridgedNote.cssVar`).
 * `stamp` is injectable so tests can prove the stamp-collision branch fires.
 */
export function assertValidClientAdapterRules(
  rules: readonly ClientAdapterRule[],
  stamp: (plugin: string) => string = bridgeStampAttribute,
): void {
  const byName = new Set<string>()
  const byStamp = new Map<string, string>()
  const byCssVar = new Map<string, string>()
  for (const rule of rules) {
    if (rule === null || typeof rule !== 'object') {
      throw new Error('client adapter rules: every rule must be an object')
    }
    const plugin = rule.plugin
    if (typeof plugin !== 'string' || plugin.trim() === '' || plugin !== plugin.trim()) {
      throw new Error('client adapter rules: every rule needs a non-empty string plugin')
    }
    if (byName.has(plugin)) {
      throw new Error(`client adapter rules: duplicate plugin "${plugin}" — two adapters cannot share one rule slot`)
    }
    byName.add(plugin)
    const attribute = stamp(plugin)
    const stampedBy = byStamp.get(attribute)
    if (stampedBy !== undefined) {
      throw new Error(`client adapter rules: "${plugin}" and "${stampedBy}" both stamp ${attribute} — the stamp must be injective`)
    }
    byStamp.set(attribute, plugin)
    if (rule.fetchBlockRules !== undefined) {
      if (!Array.isArray(rule.fetchBlockRules)) {
        throw new Error(`client adapter rules: "${plugin}" fetchBlockRules must be an array`)
      }
      for (const blockRule of rule.fetchBlockRules) {
        if (
          blockRule === null
          || typeof blockRule !== 'object'
          || typeof blockRule.matchPath !== 'function'
          || typeof blockRule.refusalBody !== 'function'
        ) {
          throw new Error(`client adapter rules: "${plugin}" fetchBlockRules entries need matchPath and refusalBody functions`)
        }
      }
    }
    if (rule.wsMatchPath !== undefined && typeof rule.wsMatchPath !== 'function') {
      throw new Error(`client adapter rules: "${plugin}" wsMatchPath must be a function`)
    }
    if (rule.remoteSessionCss !== undefined && typeof rule.remoteSessionCss !== 'string') {
      throw new Error(`client adapter rules: "${plugin}" remoteSessionCss must be a string`)
    }
    if (rule.unbridgedNote !== undefined) {
      if (rule.unbridgedNote === null || typeof rule.unbridgedNote !== 'object') {
        throw new Error(`client adapter rules: "${plugin}" unbridgedNote must be an object`)
      }
      const cssVar = rule.unbridgedNote.cssVar
      if (typeof cssVar !== 'string' || !cssVar.startsWith('--') || cssVar.length <= 2) {
        throw new Error(`client adapter rules: "${plugin}" unbridgedNote.cssVar must be a CSS custom property starting with "--"`)
      }
      const writtenBy = byCssVar.get(cssVar)
      if (writtenBy !== undefined) {
        throw new Error(`client adapter rules: "${plugin}" and "${writtenBy}" both write ${cssVar} — one note cannot serve two adapters`)
      }
      byCssVar.set(cssVar, plugin)
    }
  }
}

function snapshotRule(rule: unknown): ClientAdapterRule {
  if (rule === null || typeof rule !== 'object') {
    return rule as ClientAdapterRule
  }
  const raw = rule as Record<string, unknown>
  const plugin = raw.plugin
  const rawFetchBlockRules = raw.fetchBlockRules
  const wsMatchPath = raw.wsMatchPath
  const remoteSessionCss = raw.remoteSessionCss
  const rawUnbridgedNote = raw.unbridgedNote
  let fetchBlockRules: unknown = rawFetchBlockRules
  if (Array.isArray(rawFetchBlockRules)) {
    const cloned: unknown[] = []
    for (let i = 0; i < rawFetchBlockRules.length; i += 1) {
      const entry: unknown = rawFetchBlockRules[i]
      if (entry !== null && typeof entry === 'object') {
        const { matchPath, refusalBody, status, annotateLocalHeader } = entry as Record<string, unknown>
        cloned.push(Object.freeze({
          matchPath,
          refusalBody,
          ...(status !== undefined ? { status } : {}),
          ...(annotateLocalHeader !== undefined ? { annotateLocalHeader } : {}),
        }))
      } else {
        cloned.push(entry)
      }
    }
    fetchBlockRules = Object.freeze(cloned)
  }
  let unbridgedNote: unknown = rawUnbridgedNote
  if (rawUnbridgedNote !== null && typeof rawUnbridgedNote === 'object') {
    const { cssVar, zh, en } = rawUnbridgedNote as Record<string, unknown>
    unbridgedNote = Object.freeze({ cssVar, zh, en })
  }
  return Object.freeze({
    plugin,
    ...(rawFetchBlockRules !== undefined ? { fetchBlockRules } : {}),
    ...(wsMatchPath !== undefined ? { wsMatchPath } : {}),
    ...(remoteSessionCss !== undefined ? { remoteSessionCss } : {}),
    ...(rawUnbridgedNote !== undefined ? { unbridgedNote } : {}),
  }) as ClientAdapterRule
}

/**
 * Create a live browser-side client adapter rule registry combining immutable
 * built-in rules with dynamically registered runtime rules.
 */
export function createClientRuleRegistry(
  initialRules: readonly ClientAdapterRule[] = [],
  stamp: (plugin: string) => string = bridgeStampAttribute,
): ClientRuleRegistry {
  const staticRules = initialRules.map(snapshotRule)
  assertValidClientAdapterRules(staticRules, stamp)
  const dynamic = new Map<object, ClientAdapterRule>()
  const listeners = new Set<() => void>()
  let snapshot: readonly ClientAdapterRule[] = Object.freeze([...staticRules])
  let disposed = false

  const rebuildSnapshot = (): void => {
    snapshot = Object.freeze([...staticRules, ...dynamic.values()])
  }

  const notify = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
      }
    }
  }

  const getRules = (): readonly ClientAdapterRule[] => snapshot

  const registerRule = (rule: ClientAdapterRule): (() => void) => {
    if (disposed) {
      throw new Error('client adapter rules: registry has been disposed')
    }
    const candidate = snapshotRule(rule)
    assertValidClientAdapterRules([...snapshot, candidate], stamp)
    const token: object = {}
    dynamic.set(token, candidate)
    rebuildSnapshot()
    notify()
    return () => {
      if (!dynamic.delete(token)) return
      rebuildSnapshot()
      notify()
    }
  }

  const subscribe = (listener: () => void): (() => void) => {
    if (disposed) return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    const hadDynamic = dynamic.size > 0
    dynamic.clear()
    if (hadDynamic) {
      rebuildSnapshot()
      notify()
    }
    listeners.clear()
  }

  return {
    getRules,
    registerRule,
    subscribe,
    dispose,
  }
}
