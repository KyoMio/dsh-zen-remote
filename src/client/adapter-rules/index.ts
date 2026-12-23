/**
 * The client adapter-rules registry — the ONE door between
 * `src/client/adapter-rules/` and the rest of the client codebase, mirroring
 * `src/adapters/index.ts`. Only `src/client/index.tsx` may import from this
 * file, and no file outside `src/client/adapter-rules/` may import any
 * submodule here (enforced by `test/adapters-pluggable.test.cjs`).
 */

import { bridgeStampAttribute } from '../../client-data/remote-status.ts'
import type { ClientAdapterRule } from './types.ts'
import { DSH_BETTER_SIDEBAR_RULE } from './dsh-better-sidebar.ts'

/**
 * Reject two client adapter rules that would fight over the SAME page-level
 * slot. The session guard writes exactly one html attribute per rule
 * ({@link bridgeStampAttribute}) and one inline variable per rule
 * (`unbridgedNote.cssVar`), and clears both by that same name, so a collision
 * means the rules overwrite and clear each other: the last one wins, the
 * other plugin's surfaces are un-hidden or mislabelled, and a duplicate
 * stylesheet silently replaces its twin.
 *
 * `stamp` is injectable so a test can prove the collision branch fires; the
 * default is the real encoder.
 */
export function assertValidClientAdapterRules(
  rules: readonly ClientAdapterRule[],
  stamp: (plugin: string) => string = bridgeStampAttribute,
): void {
  const byName = new Set<string>()
  const byStamp = new Map<string, string>()
  const byCssVar = new Map<string, string>()
  for (const rule of rules) {
    const plugin = rule.plugin
    if (typeof plugin !== 'string' || plugin === '') {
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
    const cssVar = rule.unbridgedNote?.cssVar
    if (cssVar !== undefined) {
      const writtenBy = byCssVar.get(cssVar)
      if (writtenBy !== undefined) {
        throw new Error(`client adapter rules: "${plugin}" and "${writtenBy}" both write ${cssVar} — one note cannot serve two adapters`)
      }
      byCssVar.set(cssVar, plugin)
    }
  }
}

export const CLIENT_ADAPTER_RULES: readonly ClientAdapterRule[] = [DSH_BETTER_SIDEBAR_RULE]

assertValidClientAdapterRules(CLIENT_ADAPTER_RULES)
