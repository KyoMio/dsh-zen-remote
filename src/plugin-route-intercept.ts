/**
 * Plugin route interception facade: preserves the external `checkWebServerShape`
 * and `installPluginRouteIntercept` contracts while delegating shared HTTP/WS
 * proxy mechanics and the 5 route/upgrade strategies to `./plugin-route-intercept/*`.
 */

import {
  pluginCompatFields,
  routeDeniesRemoteOf,
  routeHeaderTimeoutMsOf,
  routeLocatorOf,
  routeMaxBodyOf,
  routeMethodsOf,
  routePrefixOf,
  routeRequestHeadersOf,
  routeResponseHeadersOf,
  routeRewriteFieldsOf,
  routeRewritesIdsOf,
  routeUpgradesOf,
} from './plugin-bridge.js'
import type { NormalizedAdapter, NormalizedAdapterRoute } from './plugin-adapter-core.js'
import { adapterOwnsRegistryEntry, adapterPathMatches } from './plugin-adapter-core.js'
import { isPlainObject as isRecord } from './plain-object.js'
import {
  bridgeRouteAsAdapterRoute,
  createProxyContext,
  handlerOf,
  resourceOf,
  wrapResourceSurrogate,
} from './plugin-route-intercept/http-pipeline.js'
import { createSurrogateV1Handler } from './plugin-route-intercept/surrogate-v1.js'
import { createSurrogateV2Handler } from './plugin-route-intercept/surrogate-v2.js'
import { createAdapterSurrogateHandler } from './plugin-route-intercept/surrogate-adapter.js'
import { createSurrogateUpgradeHandler } from './plugin-route-intercept/ws-surrogate.js'
import type {
  DeclaredHit,
  DeclaredUpgrade,
  InstallPluginRouteInterceptOptions,
  OriginalHttpHandler,
  PluginRouteFailureRecord,
  PluginRouteInterceptDiagnostics,
  PluginRouteInterceptHandle,
  WebServerShapeCheck,
} from './plugin-route-intercept/types.js'

export type {
  InstallPluginRouteInterceptOptions,
  PluginRouteFailureRecord,
  PluginRouteInterceptDiagnostics,
  PluginRouteInterceptHandle,
  WebServerShapeCheck,
}

/** Pure inspection of the RAW webServer instance — nothing is mutated, so a
 * failed check leaves every route exactly as it was. */
export function checkWebServerShape(webServer: unknown): WebServerShapeCheck {
  if (!isRecord(webServer)) return { ok: false, reasons: ['webServer: not an object'] }
  const reasons: string[] = []
  if (typeof webServer.match !== 'function') reasons.push('match: not a function')
  if (!(webServer.exact instanceof Map)) reasons.push('exact: not a Map')
  if (!(webServer.prefixes instanceof Map)) reasons.push('prefixes: not a Map')
  if (!(webServer.upgrades instanceof Map)) reasons.push('upgrades: not a Map')
  if (reasons.length > 0) return { ok: false, reasons }
  return { ok: true }
}

export function installPluginRouteIntercept(options: InstallPluginRouteInterceptOptions): PluginRouteInterceptHandle {
  const shape = checkWebServerShape(options.webServer)
  if (!shape.ok) {
    options.log?.('plugin route intercept refused: %s', shape.reasons.join('; '))
    return {
      uninstall() {},
      diagnostics(): PluginRouteInterceptDiagnostics {
        return {
          installed: false,
          shape,
          forwarded: 0,
          refused: 0,
          refusalsByReason: {},
          recentFailures: [],
          adapterForwarded: 0,
          adapterResponseRewrites: 0,
          adapterResponsePassthroughs: 0,
          tunnelsCurrent: 0,
          tunnelsOpened: 0,
          tunnelsClosed: 0,
        }
      },
    }
  }

  const { webServer, registry } = options
  const ctx = createProxyContext(options, () => checkWebServerShape(webServer))
  const target = webServer as { match: (this: unknown, pathname: string) => unknown }
  const savedMatch = target.match
  const targetWithUpgrades = webServer as { upgrades: Map<string, unknown> }
  const savedUpgradesGet = targetWithUpgrades.upgrades.get

  const declaredRouteOf = (pathname: string): DeclaredHit | undefined => {
    for (const declaration of registry.list()) {
      for (const route of declaration.routes) {
        const view = bridgeRouteAsAdapterRoute(route)
        if (!adapterPathMatches(view, pathname)) continue
        return {
          plugin: declaration.plugin,
          version: declaration.version,
          digest: declaration.digest,
          path: route.path,
          locator: routeLocatorOf(route),
          prefix: routePrefixOf(route),
          methods: routeMethodsOf(route),
          maxBody: routeMaxBodyOf(route),
          deny: routeDeniesRemoteOf(route),
          rewriteIds: routeRewritesIdsOf(route),
          rewriteFields: routeRewriteFieldsOf(route),
          headerTimeoutMs: routeHeaderTimeoutMsOf(route),
          requestHeaders: routeRequestHeadersOf(route),
          responseHeaders: routeResponseHeadersOf(route),
          view,
        }
      }
    }
    return undefined
  }

  const adapterRouteOf = (pathname: string): { adapter: NormalizedAdapter; route: NormalizedAdapterRoute } | undefined => {
    if (!ctx.isInstalled() || ctx.adapters.length === 0) return undefined
    for (const adapter of ctx.adapters) {
      if (!adapterOwnsRegistryEntry(adapter, registry.get(adapter.plugin))) continue
      for (const route of adapter.routes) {
        if (route.local) continue
        if (adapterPathMatches(route, pathname)) return { adapter, route }
      }
    }
    return undefined
  }

  const upgradeRoutesOf = (pathname: string): DeclaredUpgrade | undefined => {
    if (!ctx.isInstalled()) return undefined
    for (const declaration of registry.list()) {
      for (const route of declaration.routes) {
        if (route.path === pathname && routeUpgradesOf(route)) {
          const adapterHit = adapterRouteOf(pathname)
          const matchedAdapter = adapterHit?.adapter.plugin === declaration.plugin ? adapterHit : undefined
          return {
            plugin: declaration.plugin,
            version: declaration.version,
            digest: declaration.digest,
            ...pluginCompatFields(declaration),
            path: route.path,
            sessionParam: route.sessionParam,
            deny: routeDeniesRemoteOf(route),
            locator: routeLocatorOf(route),
            rewriteIds: routeRewritesIdsOf(route),
            rewriteFields: routeRewriteFieldsOf(route),
            headerTimeoutMs: routeHeaderTimeoutMsOf(route),
            requestHeaders: routeRequestHeadersOf(route),
            view: bridgeRouteAsAdapterRoute(route),
            adapter: matchedAdapter?.adapter,
            ...(matchedAdapter?.route.deny !== undefined ? { adapterDeny: matchedAdapter.route.deny } : {}),
          }
        }
      }
    }
    return undefined
  }

  const surrogateV2 = (declared: DeclaredHit, originalHandler: OriginalHttpHandler | undefined): OriginalHttpHandler =>
    createSurrogateV2Handler(ctx, declared, originalHandler)

  const wrapMatchedRoute = (
    route: unknown,
    pathname: string,
    buildSurrogate: (originalHandler: OriginalHttpHandler | undefined) => OriginalHttpHandler,
  ): unknown => {
    const authProp = route !== undefined && isRecord(route) && 'auth' in route && route.auth !== undefined
      ? { auth: route.auth }
      : {}
    const originalResource = resourceOf(route)
    return {
      kind: 'exact',
      path: pathname,
      ...authProp,
      ...(originalResource !== undefined
        ? { resource: wrapResourceSurrogate(ctx, (orig) => buildSurrogate(orig), originalResource) }
        : { handler: buildSurrogate(handlerOf(route)) }),
    }
  }

  const wrappedMatch = function match(this: unknown, pathname: string): unknown {
    const route = savedMatch.call(this, pathname)
    if (!ctx.isInstalled()) return route
    if (typeof pathname !== 'string' || !pathname.startsWith('/')) return route
    const adapterHit = adapterRouteOf(pathname)
    if (adapterHit !== undefined) {
      return wrapMatchedRoute(route, pathname, (orig) =>
        createAdapterSurrogateHandler(ctx, adapterHit.adapter, adapterHit.route, orig),
      )
    }
    const declared = declaredRouteOf(pathname)
    if (declared === undefined) return route
    return wrapMatchedRoute(route, pathname, (orig) =>
      createSurrogateV1Handler(ctx, surrogateV2, declared, orig),
    )
  }

  const wrappedUpgradesGet = function get(this: Map<string, unknown>, pathname: string): unknown {
    const entry = savedUpgradesGet.call(this, pathname)
    if (!ctx.isInstalled()) return entry
    if (typeof pathname !== 'string' || !pathname.startsWith('/')) return entry
    const declared = upgradeRoutesOf(pathname)
    if (declared === undefined) return entry
    const originalHandler =
      entry !== undefined && isRecord(entry) && typeof (entry as { handler?: unknown }).handler === 'function'
        ? (entry as { handler: unknown }).handler
        : undefined
    const authProp =
      entry !== undefined && isRecord(entry) && 'auth' in entry && entry.auth !== undefined
        ? { auth: entry.auth }
        : {}
    return {
      path: pathname,
      ...authProp,
      handler: createSurrogateUpgradeHandler(ctx, declared, originalHandler),
    }
  } as unknown as typeof targetWithUpgrades.upgrades.get

  target.match = wrappedMatch as typeof target.match
  targetWithUpgrades.upgrades.get = wrappedUpgradesGet

  return {
    uninstall() {
      if (!ctx.isInstalled()) return
      ctx.setInstalled(false)
      if (target.match === wrappedMatch) target.match = savedMatch
      if (targetWithUpgrades.upgrades.get === wrappedUpgradesGet) {
        targetWithUpgrades.upgrades.get = savedUpgradesGet
      }
    },
    diagnostics: () => ctx.diagnostics(),
  }
}
