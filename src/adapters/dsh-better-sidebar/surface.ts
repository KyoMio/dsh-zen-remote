import { createHash } from 'node:crypto'

export interface BetterSidebarSurface {
  routes: string[]
  methods: string[]
}

const NAMESPACE_PATTERN = /^(session|fs|git|changes|subagents|workflows|teams|settings|open|archive|sidechat)\./u

export const MIN_SURFACE_METHODS = 45

/** Every `/sidebar/…` literal in the bundle — registered routes (the upload
 * prefix, the deeper media route) plus prefix checks and comment mentions.
 * Lowercase only on purpose: the routes themselves are lowercase, and a
 * case-insensitive scan would swallow uppercase prose noise for no gain
 * (PB-18 review nit — the `i` flag is deliberately absent). */
const ROUTE_PATTERN = /\/sidebar\/[a-z0-9./:-]+/gu

const METHOD_PATTERN = /"([a-zA-Z]+\.[a-zA-Z-]+)":\s*(?:async\s*)?\(/gu

export function extractBetterSidebarSurface(source: string): BetterSidebarSurface {
  const routes = new Set<string>()
  for (const match of source.matchAll(ROUTE_PATTERN)) {
    // A literal matched through a sentence like "/sidebar/api/foo." would drag
    // a sentence-period into the set — trim one trailing dot so prose mentions
    // normalize to the same literal the code registers.
    routes.add(match[0].replace(/\.$/u, ''))
  }
  const methods = new Set<string>()
  for (const match of source.matchAll(METHOD_PATTERN)) {
    if (NAMESPACE_PATTERN.test(match[1])) methods.add(match[1])
  }
  return { routes: [...routes].sort(), methods: [...methods].sort() }
}

export function surfaceLooksHealthy(surface: BetterSidebarSurface): boolean {
  return surface.methods.length >= MIN_SURFACE_METHODS && surface.routes.length > 0
}

export function betterSidebarSurfaceDigest(surface: BetterSidebarSurface): string {
  const canonical = JSON.stringify({ routes: surface.routes, methods: surface.methods })
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)
}
