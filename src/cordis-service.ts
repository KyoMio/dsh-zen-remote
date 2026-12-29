/**
 * Compatibility helpers for Cordis service keys renamed in DSH >=0.4.0.
 *
 * DSH 0.4 moved `timer` to `std:timer` and associated dotted service keys
 * `a.b` to colon-namespaced keys `a:b`. Always query/inject the colon key
 * first and fall back to the legacy key on DSH <=0.3.x.
 */

function legacyServiceKeyFor(colonKey: string): string {
  if (colonKey === 'std:timer') return 'timer'
  const idx = colonKey.indexOf(':')
  if (idx > 0) return `${colonKey.slice(0, idx)}.${colonKey.slice(idx + 1)}`
  return colonKey
}

/**
 * Look up a Cordis service preferring its DSH >=0.4.0 colon-namespaced key
 * (`std:timer` or `a:b`) and falling back to its legacy key (`timer` or `a.b`).
 */
export function getCompatService<T = unknown>(
  ctx: { get(name: string): unknown },
  colonKey: string,
  legacyKey: string = legacyServiceKeyFor(colonKey),
): T | undefined {
  const primary = ctx.get(colonKey) as T | null | undefined
  if (primary !== undefined && primary !== null) return primary
  if (legacyKey === colonKey) return undefined
  const fallback = ctx.get(legacyKey) as T | null | undefined
  return fallback === null ? undefined : fallback
}

/**
 * Register paired optional sub-fibers for a DSH >=0.4.0 colon-namespaced
 * service key (`a:b`) and its legacy dotted counterpart (`a.b`) so a single
 * host only needs to provide one of the two keys.
 */
export function injectCompatService<C extends { inject: (...args: never[]) => unknown }>(
  ctx: C,
  colonKey: string,
  callback: (scopedCtx: C, keyKind: 'colon' | 'legacy') => void,
  legacyKey: string = legacyServiceKeyFor(colonKey),
): void {
  const injectDynamic = ctx.inject as unknown as (
    deps: readonly string[],
    cb: (scopedCtx: C) => void,
  ) => unknown
  injectDynamic.call(ctx, [colonKey], (scopedCtx) => {
    callback(scopedCtx, 'colon')
  })
  if (legacyKey !== colonKey) {
    injectDynamic.call(ctx, [legacyKey], (scopedCtx) => {
      callback(scopedCtx, 'legacy')
    })
  }
}
