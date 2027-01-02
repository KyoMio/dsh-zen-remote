import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Readable } from 'node:stream'
import { atomicWriteFileSync } from '../fs-atomic.js'
import { isPlainObject } from '../plain-object.js'
import {
  assertValidAdapters,
  normalizeAdapter,
  type AdapterRegistryEntry,
  type NormalizedAdapter,
  type NormalizedAdapterRoute,
} from '../plugin-adapter-core.js'
import { resolveAdapterBackendDigest, resolveAdapterSurfaceDigest } from '../plugin-adapter-fs.js'
import {
  BRIDGE_METHODS,
  createBridgePolicyRegistry,
  createBridgeRegistry,
  isValidBridgeRequestHeaderName,
  normalizeDeclaration,
  routeDeniesRemoteOf,
  routeLocatorOf,
  routeMethodsOf,
  routePrefixOf,
  routeRequestHeadersOf,
  routeResponseHeadersOf,
  routeRewriteFieldsOf,
  routeRewritesIdsOf,
  routeUpgradesOf,
  sanitizeForwardedHeaderValue,
  type BridgeDeclaration,
  type BridgeLocator,
  type BridgePolicyEvaluator,
  type BridgeReason,
  type BridgeRoute,
  type BridgeScope,
  type BridgeStatus,
  type NormalizedBridgeRoute,
  type NormalizedDeclaration,
} from '../plugin-bridge.js'
import type { PluginLoopback, PluginLoopbackHeaders } from '../plugin-loopback.js'
import { installPluginRouteIntercept } from '../plugin-route-intercept.js'
import { validatePluginCall } from '../plugin-tunnel.js'
import type { RelayClient, RelayPluginRequest } from '../relay-client.js'
import { createPluginRoutesHandler } from '../relay/plugin-routes.js'
import { toVirtual } from '../virtual-id.js'
import type { ParsedCliArgs } from './args.js'
import type { CliPrompter } from './bootstrap.js'
import type { CliTranslator } from './i18n.js'
import type { CliTheme } from './ui.js'

export interface BridgeCommandContext {
  args: ParsedCliArgs
  cwd: string
  interactive: boolean
  prompter?: CliPrompter
  t: CliTranslator
  stdout: { isTTY?: boolean; write(text: string): void }
  theme: CliTheme
  builtInAdapters: readonly unknown[]
}

interface BridgeCheckItem {
  readonly id: string
  readonly ok: boolean
  readonly detail: string
  readonly fix?: string
}

type BridgeLocatorKind = 'query' | 'path-segment' | 'json-body' | 'server'
type BridgePolicyMode = 'allow-all' | 'deny-all' | 'read-only'

const PLUGIN_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
const MAX_PLUGIN_NAME_LENGTH = 214
const SIM_SERVER_ID = 'abcd1234'
const SIM_REAL_SESSION_ID = 'sess-1'
const SIM_VIRTUAL_SESSION_ID = toVirtual(SIM_SERVER_ID, SIM_REAL_SESSION_ID)
const SIM_DEVICE = 'dev-bridge-check'
const SIM_RELAY_PREFIX = '/_dsh/zen-remote/relay'
const HOST_SCOPE = 'server' as const

interface PackageJsonInfo {
  readonly path: string
  readonly raw: Record<string, unknown>
  readonly name?: string
  readonly version?: string
}

type PackageJsonRead =
  | { readonly kind: 'missing' }
  | { readonly kind: 'ok'; readonly info: PackageJsonInfo }
  | { readonly kind: 'invalid'; readonly path: string; readonly error: string }

function readPackageJson(dir: string): PackageJsonRead {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return { kind: 'missing' }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (error) {
    return {
      kind: 'invalid',
      path: pkgPath,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  if (!isPlainObject(parsed)) {
    return { kind: 'invalid', path: pkgPath, error: 'package.json root must be a JSON object' }
  }
  const name = typeof parsed.name === 'string' && parsed.name.trim() !== '' ? parsed.name.trim() : undefined
  const version = typeof parsed.version === 'string' && parsed.version.trim() !== '' ? parsed.version.trim() : undefined
  return {
    kind: 'ok',
    info: {
      path: pkgPath,
      raw: parsed,
      ...(name === undefined ? {} : { name }),
      ...(version === undefined ? {} : { version }),
    },
  }
}

function isValidPluginName(value: string): boolean {
  return value !== '' && value.length <= MAX_PLUGIN_NAME_LENGTH && PLUGIN_NAME_RE.test(value)
}

function sanitizePluginName(dirPath: string): string {
  const base = basename(dirPath)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, '-')
    .replace(/^[^a-z0-9]+/u, '')
    .replace(/-+$/u, '')
  if (isValidPluginName(base)) return base
  return 'my-dsh-plugin'
}

function defaultRoutePrefixFor(plugin: string): string {
  const unscoped = plugin.includes('/') ? plugin.slice(plugin.indexOf('/') + 1) : plugin
  const slug = unscoped.replace(/[^a-zA-Z0-9._-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'my-plugin'
  const safeSlug = slug.startsWith('api') || slug.startsWith('_dsh') ? `plugin-${slug}` : slug
  return `/${safeSlug}`
}

function normalizeRoutePrefix(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('/')) return undefined
  const stripped = trimmed.length > 1 ? trimmed.replace(/\/+$/u, '') : trimmed
  if (stripped.length <= 1) return undefined
  if (stripped.includes('?') || stripped.includes('#') || stripped.includes('..') || /\s/u.test(stripped)) {
    return undefined
  }
  if (stripped.startsWith('/_dsh/') || stripped === '/_dsh' || stripped.startsWith('/api')) {
    return undefined
  }
  return stripped
}

function parseScope(raw: string): BridgeScope | undefined {
  if (raw === 'session' || raw === 'server') return raw
  return undefined
}

function parseLocatorKind(raw: string): BridgeLocatorKind | undefined {
  if (raw === 'query' || raw === 'path-segment' || raw === 'json-body' || raw === 'server') {
    return raw
  }
  return undefined
}

function parsePolicyMode(raw: string | undefined): BridgePolicyMode | undefined {
  if (raw === undefined) return 'read-only'
  if (raw === 'allow-all' || raw === 'deny-all' || raw === 'read-only') return raw
  return undefined
}

function buildStarterRoutes(prefix: string, scope: BridgeScope, locator: BridgeLocatorKind): BridgeRoute[] {
  if (locator === 'query') {
    return [{ path: `${prefix}/data`, scope, methods: ['GET'], rewriteIds: true }]
  }
  if (locator === 'path-segment') {
    return [{
      path: `${prefix}/sessions`,
      scope,
      prefix: true,
      methods: ['GET'],
      locator: { in: 'path-segment', index: 0 },
      rewriteIds: true,
    }]
  }
  if (locator === 'json-body') {
    return [{
      path: `${prefix}/action`,
      scope,
      methods: ['POST'],
      locator: { in: 'json-body', fields: ['sessionId'] },
      rewriteIds: true,
    }]
  }
  return [{
    path: `${prefix}/roster`,
    scope: HOST_SCOPE,
    methods: ['GET'],
    locator: { in: HOST_SCOPE, from: 'query', name: 'targetHost' },
    rewriteIds: { fields: ['items[].sessionId'] },
  }]
}

function buildWiringTemplate(plugin: string, typescript: boolean): string {
  const effectLabel = JSON.stringify(`${plugin}: zen-remote bridge`)
  if (typescript) {
    return [
      "import { readFileSync } from 'node:fs'",
      "import type { Context } from '@deepseek-ai/cordis'",
      "import type { BridgeDeclaration, ZenRemoteService } from 'dsh-zen-remote'",
      '',
      'const declaration = JSON.parse(',
      "  readFileSync(new URL('./zen-remote.bridge.json', import.meta.url), 'utf8'),",
      ') as BridgeDeclaration',
      '',
      'export function registerZenRemoteBridge(ctx: Context): void {',
      "  ctx.inject(['zenRemote'], (rawSub) => {",
      '    const sub = rawSub as Context & { zenRemote: ZenRemoteService }',
      '    sub.effect(() => {',
      '      const dispose = sub.zenRemote.bridge(declaration)',
      "      return typeof dispose === 'function' ? dispose : undefined",
      `    }, ${effectLabel})`,
      '  })',
      '}',
      '',
    ].join('\n')
  }
  return [
    "import { readFileSync } from 'node:fs'",
    '',
    'const declaration = JSON.parse(',
    "  readFileSync(new URL('./zen-remote.bridge.json', import.meta.url), 'utf8'),",
    ')',
    '',
    'export function registerZenRemoteBridge(ctx) {',
    "  ctx.inject(['zenRemote'], (sub) => {",
    '    sub.effect(() => {',
    '      const dispose = sub.zenRemote.bridge(declaration)',
    "      return typeof dispose === 'function' ? dispose : undefined",
    `    }, ${effectLabel})`,
    '  })',
    '}',
    '',
  ].join('\n')
}

function writeInitError(
  ctx: BridgeCommandContext,
  errorCode: string,
  message: string,
  extra?: Record<string, unknown>,
): number {
  if (ctx.args.options.json) {
    ctx.stdout.write(`${JSON.stringify({ ok: false, error: errorCode, message, ...extra }, null, 2)}\n`)
  } else {
    ctx.stdout.write(`${ctx.theme.red(message)}\n`)
  }
  return 1
}

export async function runBridgeInitCommand(ctx: BridgeCommandContext): Promise<number> {
  const { args, t, stdout, theme, interactive, prompter } = ctx
  const opts = args.options
  const targetDir = resolve(ctx.cwd, opts.outDir ?? args.target ?? '.')
  const pkgRead = readPackageJson(targetDir)
  const pkgInfo = pkgRead.kind === 'ok' ? pkgRead.info : undefined
  const hasTsConfig = existsSync(join(targetDir, 'tsconfig.json'))

  const defaultPlugin =
    pkgInfo?.name !== undefined && isValidPluginName(pkgInfo.name)
      ? pkgInfo.name
      : sanitizePluginName(targetDir)
  const defaultVersion = pkgInfo?.version ?? '0.1.0'

  let plugin: string
  if (opts.pluginName !== undefined) {
    plugin = opts.pluginName.trim()
  } else if (interactive && prompter !== undefined) {
    plugin = (await prompter.inputText(
      t('bridge.init.prompt.plugin'),
      defaultPlugin,
      (value) => (isValidPluginName(value.trim()) ? undefined : t('bridge.init.err.invalidPlugin', { value })),
    )).trim()
  } else {
    plugin = defaultPlugin
  }
  if (!isValidPluginName(plugin)) {
    return writeInitError(ctx, 'invalid-plugin', t('bridge.init.err.invalidPlugin', { value: plugin }))
  }

  let version: string
  if (opts.pluginVersion !== undefined) {
    version = opts.pluginVersion.trim()
  } else if (interactive && prompter !== undefined) {
    version = (await prompter.inputText(
      t('bridge.init.prompt.version'),
      defaultVersion,
      (value) => (value.trim() !== '' ? undefined : t('bridge.init.err.invalidVersion')),
    )).trim()
  } else {
    version = defaultVersion
  }
  if (version === '') {
    return writeInitError(ctx, 'invalid-version', t('bridge.init.err.invalidVersion'))
  }

  const defaultPrefix = defaultRoutePrefixFor(plugin)
  let rawPrefix: string
  if (opts.routePrefix !== undefined) {
    rawPrefix = opts.routePrefix
  } else if (interactive && prompter !== undefined) {
    rawPrefix = await prompter.inputText(
      t('bridge.init.prompt.prefix'),
      defaultPrefix,
      (value) => (normalizeRoutePrefix(value) !== undefined ? undefined : t('bridge.init.err.invalidPrefix', { value })),
    )
  } else {
    rawPrefix = defaultPrefix
  }
  const prefix = normalizeRoutePrefix(rawPrefix)
  if (prefix === undefined) {
    return writeInitError(ctx, 'invalid-prefix', t('bridge.init.err.invalidPrefix', { value: rawPrefix }))
  }

  let scope: BridgeScope
  if (opts.scope !== undefined) {
    const parsedScope = parseScope(opts.scope.trim())
    if (parsedScope === undefined) {
      return writeInitError(
        ctx,
        'invalid-scope',
        t('bridge.init.err.invalidScope', { value: opts.scope, session: 'session', host: HOST_SCOPE }),
      )
    }
    scope = parsedScope
  } else if (interactive && prompter !== undefined) {
    const picked = await prompter.selectOne(
      t('bridge.init.prompt.scope'),
      [
        t('bridge.init.scopeSession', { value: 'session' }),
        t('bridge.init.scopeHost', { value: HOST_SCOPE }),
      ],
      0,
    )
    scope = picked === 1 ? HOST_SCOPE : 'session'
  } else {
    scope = 'session'
  }

  const defaultLocator: BridgeLocatorKind = scope === HOST_SCOPE ? HOST_SCOPE : 'query'
  let locator: BridgeLocatorKind
  if (opts.locator !== undefined) {
    const parsedLocator = parseLocatorKind(opts.locator.trim())
    if (parsedLocator === undefined) {
      return writeInitError(
        ctx,
        'invalid-locator',
        t('bridge.init.err.invalidLocator', { value: opts.locator, host: HOST_SCOPE }),
      )
    }
    locator = parsedLocator
  } else if (interactive && prompter !== undefined) {
    const locatorChoices: BridgeLocatorKind[] =
      scope === HOST_SCOPE
        ? [HOST_SCOPE, 'query', 'path-segment', 'json-body']
        : ['query', 'path-segment', 'json-body']
    const labels = locatorChoices.map((kind) => {
      switch (kind) {
        case 'query': return t('bridge.init.locatorQuery')
        case 'path-segment': return t('bridge.init.locatorPathSegment')
        case 'json-body': return t('bridge.init.locatorJsonBody')
        case 'server': return t('bridge.init.locatorHost', { value: HOST_SCOPE })
      }
    })
    const picked = await prompter.selectOne(t('bridge.init.prompt.locator'), labels, 0)
    locator = locatorChoices[picked] ?? defaultLocator
  } else {
    locator = defaultLocator
  }

  if (scope === 'session' && locator === HOST_SCOPE) {
    return writeInitError(
      ctx,
      'invalid-locator-scope',
      t('bridge.init.err.locatorScopeConflict', { locator: HOST_SCOPE, hostScope: HOST_SCOPE }),
    )
  }

  const declaration: BridgeDeclaration = {
    plugin,
    version,
    routes: buildStarterRoutes(prefix, scope, locator),
  }

  let normalized: NormalizedDeclaration
  try {
    normalized = normalizeDeclaration(declaration)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return writeInitError(ctx, 'invalid-declaration', msg)
  }

  const manifestPath = join(targetDir, 'zen-remote.bridge.json')
  const wiringFileName = hasTsConfig ? 'zen-remote-bridge.ts' : 'zen-remote-bridge.mjs'
  const wiringPath = join(targetDir, wiringFileName)
  const existingFiles = [manifestPath, wiringPath].filter((filePath) => existsSync(filePath))
  if (existingFiles.length > 0 && !opts.force) {
    return writeInitError(
      ctx,
      'exists',
      t('bridge.init.err.exists', { files: existingFiles.join(', ') }),
      { existing: existingFiles },
    )
  }

  try {
    mkdirSync(targetDir, { recursive: true })
    atomicWriteFileSync(manifestPath, `${JSON.stringify(declaration, null, 2)}\n`)
    atomicWriteFileSync(wiringPath, buildWiringTemplate(plugin, hasTsConfig))
  } catch (error) {
    return writeInitError(
      ctx,
      'write-failed',
      t('bridge.init.err.writeFailed', { error: error instanceof Error ? error.message : String(error) }),
    )
  }

  const files = [manifestPath, wiringPath]
  if (opts.json) {
    stdout.write(`${JSON.stringify({
      ok: true,
      dir: targetDir,
      files,
      plugin: normalized.plugin,
      version: normalized.version,
      digest: normalized.digest,
      declaration,
    }, null, 2)}\n`)
    return 0
  }

  const nextTarget = args.options.outDir ?? args.target ?? '.'
  const lines = [
    theme.bold(theme.green(t('bridge.init.title'))),
    `  ${t('bridge.init.pluginLine', { plugin: normalized.plugin, version: normalized.version, digest: normalized.digest })}`,
    `  ${t('bridge.init.filesHeader')}`,
    ...files.map((filePath) => `    ${theme.cyan(filePath)}`),
    `  ${theme.dim(t('bridge.init.nextStep', { target: nextTarget }))}`,
  ]
  stdout.write(`${lines.join('\n')}\n`)
  return 0
}

function classifySchemaErrorFix(message: string, t: CliTranslator): string {
  if (message.includes('host-owned prefix (/_dsh/ or /api)')) return t('bridge.check.fix.forbiddenPrefix')
  if (message.includes('duplicate path')) return t('bridge.check.fix.duplicatePath')
  if (message.includes('locator is only allowed when scope is')) {
    return t('bridge.check.fix.hostLocatorScope', { hostScope: HOST_SCOPE })
  }
  if (message.includes('numeric array index segment') || message.includes('rewriteIds.fields')) {
    return t('bridge.check.fix.rewriteNumericIndex')
  }
  if (message.includes('requestHeaders')) return t('bridge.check.fix.requestHeaders')
  if (message.includes('responseHeaders')) return t('bridge.check.fix.responseHeaders')
  if (message.includes('upgrade') || message.includes('cannot be combined with upgrade')) {
    return t('bridge.check.fix.upgradeConflict')
  }
  if (message.includes('path-segment locating needs prefix: true')) {
    return t('bridge.check.fix.pathSegmentPrefix')
  }
  if (message.includes('cannot be combined with sessionParam')) {
    return t('bridge.check.fix.locatorSessionParam')
  }
  if (message.includes('cannot be combined with stream')) return t('bridge.check.fix.rewriteStream')
  if (message.includes('unknown field (typo guard)')) return t('bridge.check.fix.unknownField')
  if (message.includes('is not an npm package name') || message.includes('declaration, plugin:')) {
    return t('bridge.check.fix.pluginName')
  }
  if (message.includes('headerTimeoutMs')) return t('bridge.check.fix.headerTimeout')
  if (message.includes('maxBody')) return t('bridge.check.fix.maxBody')
  return t('bridge.check.fix.genericSchema')
}

function classifyAdapterErrorFix(message: string, t: CliTranslator): string {
  if (message.includes('surface') || message.includes('versions') || message.includes('requiresSurface')) {
    return t('bridge.check.fix.adapterSurface')
  }
  if (message.includes('host-owned prefix (/_dsh/ or /api)')) return t('bridge.check.fix.forbiddenPrefix')
  if (message.includes('duplicate path')) return t('bridge.check.fix.duplicatePath')
  return t('bridge.check.fix.adapterGeneric')
}

interface AdapterCandidate extends AdapterRegistryEntry {
  readonly plugin: string
  readonly versions?: readonly string[]
  readonly routes?: readonly { requiresSurface?: unknown }[]
  readonly surfaces?: Record<string, string>
  readonly surfaceExtractor?: { readonly entryFile?: unknown }
  readonly backendFiles?: readonly string[]
}

function isAdapterCandidate(value: unknown): value is AdapterCandidate {
  return isPlainObject(value) && typeof value.plugin === 'string' && value.plugin.trim() !== ''
}

function findBuiltInAdapter(adapters: readonly unknown[], name: string): AdapterCandidate | undefined {
  for (const entry of adapters) {
    if (isAdapterCandidate(entry) && entry.plugin === name) return entry
  }
  return undefined
}

function availableAdapterNames(adapters: readonly unknown[]): string[] {
  const names: string[] = []
  for (const entry of adapters) {
    if (isAdapterCandidate(entry)) names.push(entry.plugin)
  }
  return names
}

interface ReplayRouteDescriptor {
  readonly path: string
  readonly scope: BridgeScope
  readonly isPrefix: boolean
  readonly methods: readonly string[]
  readonly locator: BridgeLocator
  readonly deny: boolean
  readonly upgrade: boolean
  readonly stream: boolean
  readonly rewriteIds: boolean
  readonly rewriteFields: readonly string[] | undefined
  readonly requestHeaders: readonly string[]
  readonly responseHeaders: readonly string[]
  readonly adapterDeny?: NormalizedAdapterRoute['deny']
}

function descriptorsFromCooperative(declaration: NormalizedDeclaration): ReplayRouteDescriptor[] {
  return declaration.routes.map((route: NormalizedBridgeRoute) => ({
    path: route.path,
    scope: route.scope,
    isPrefix: routePrefixOf(route),
    methods: routeMethodsOf(route),
    locator: routeLocatorOf(route),
    deny: routeDeniesRemoteOf(route),
    upgrade: routeUpgradesOf(route),
    stream: route.stream,
    rewriteIds: routeRewritesIdsOf(route),
    rewriteFields: routeRewriteFieldsOf(route),
    requestHeaders: routeRequestHeadersOf(route),
    responseHeaders: routeResponseHeadersOf(route),
  }))
}

function descriptorsFromAdapter(adapter: NormalizedAdapter): ReplayRouteDescriptor[] {
  return adapter.routes
    .filter((route) => !route.local)
    .map((route) => ({
      path: route.path,
      scope: HOST_SCOPE,
      isPrefix: route.match === 'prefix',
      methods: route.methods,
      locator: route.locator as BridgeLocator,
      deny: false,
      upgrade: route.upgrade,
      stream: route.stream,
      rewriteIds: false,
      rewriteFields: undefined,
      requestHeaders: [],
      responseHeaders: [],
      ...(route.deny === undefined ? {} : { adapterDeny: route.deny }),
    }))
}

interface SyntheticRequestSpec {
  readonly method: string
  readonly pathname: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly body?: string
}

function pickPrimaryMethod(route: ReplayRouteDescriptor): string {
  if (route.locator.in === 'json-body') {
    const bodyMethod = route.methods.find((method) => method !== 'GET' && method !== 'HEAD')
    if (bodyMethod !== undefined) return bodyMethod
  }
  return route.methods[0] ?? 'GET'
}

function pickDisallowedMethod(route: ReplayRouteDescriptor): string | undefined {
  const candidates =
    route.locator.in === 'json-body'
      ? (['DELETE', 'PUT', 'PATCH', 'POST'] as const)
      : (['DELETE', 'PUT', 'PATCH', 'POST', 'HEAD', 'GET'] as const)
  return candidates.find((method) => !route.methods.includes(method) && (BRIDGE_METHODS as readonly string[]).includes(method))
}

function syntheticHeaderValueFor(name: string): string {
  if (name === 'if-none-match') return '"sim-etag-v1"'
  if (name === 'if-modified-since') return 'Wed, 21 Oct 2015 07:28:00 GMT'
  if (name === 'last-event-id') return 'evt-1'
  return 'sim-header-val'
}

function syntheticResponseHeaderValueFor(name: string): string {
  switch (name) {
    case 'etag': return '"sim-resp-etag"'
    case 'last-modified': return 'Wed, 21 Oct 2015 07:28:00 GMT'
    case 'content-disposition': return 'inline; filename="probe.json"'
    case 'content-security-policy': return "default-src 'none'"
    case 'accept-ranges': return 'bytes'
    case 'content-range': return 'bytes 0-1/2'
    case 'x-content-type-options': return 'nosniff'
    case 'referrer-policy': return 'no-referrer'
    case 'retry-after': return '5'
    case 'vary': return 'Accept'
    default: return 'sim'
  }
}

function buildSyntheticRequest(
  route: ReplayRouteDescriptor,
  mode: 'virtual' | 'local',
  overrideMethod?: string,
): SyntheticRequestSpec {
  const method = overrideMethod ?? pickPrimaryMethod(route)
  const hasBody = method !== 'GET' && method !== 'HEAD'
  const sessionId = mode === 'virtual' ? SIM_VIRTUAL_SESSION_ID : 'local-sess-1'
  const headers: Record<string, string> = { accept: 'application/json' }
  if (mode === 'virtual') {
    for (const headerName of route.requestHeaders) {
      headers[headerName] = syntheticHeaderValueFor(headerName)
    }
  }
  const locator = route.locator
  if (locator.in === 'query') {
    const pathname = route.isPrefix ? `${route.path}/probe` : route.path
    const url = `${pathname}?${encodeURIComponent(locator.name)}=${encodeURIComponent(sessionId)}`
    if (hasBody) {
      headers['content-type'] = 'application/json'
      return { method, pathname, url, headers, body: JSON.stringify({ probe: true }) }
    }
    return { method, pathname, url, headers }
  }
  if (locator.in === 'path-segment') {
    const prefixSegs: string[] = []
    for (let i = 0; i < locator.index; i += 1) prefixSegs.push(`seg${i}`)
    const tail = [...prefixSegs, encodeURIComponent(sessionId), 'item'].join('/')
    const pathname = `${route.path}/${tail}`
    if (hasBody) {
      headers['content-type'] = 'application/json'
      return { method, pathname, url: pathname, headers, body: JSON.stringify({ probe: true }) }
    }
    return { method, pathname, url: pathname, headers }
  }
  if (locator.in === 'json-body') {
    const pathname = route.isPrefix ? `${route.path}/probe` : route.path
    if (hasBody) {
      headers['content-type'] = 'application/json'
      return {
        method,
        pathname,
        url: pathname,
        headers,
        body: JSON.stringify({ [locator.fields[0] ?? 'sessionId']: sessionId }),
      }
    }
    return { method, pathname, url: pathname, headers }
  }
  const pathname = route.isPrefix ? `${route.path}/probe` : route.path
  let url = pathname
  if (mode === 'virtual') {
    if (locator.from === 'query') {
      url = `${pathname}?${encodeURIComponent(locator.name)}=${encodeURIComponent(SIM_SERVER_ID)}&probe=1`
    } else {
      headers[locator.name] = SIM_SERVER_ID
    }
  }
  if (hasBody) {
    headers['content-type'] = 'application/json'
    return { method, pathname, url, headers, body: JSON.stringify({ probe: true }) }
  }
  return { method, pathname, url, headers }
}

interface ParsedRewriteSegment {
  readonly key: string
  readonly arrayDepth: number
}

function parseRewriteSegment(segment: string): ParsedRewriteSegment {
  let end = segment.length
  let arrayDepth = 0
  while (end >= 2 && segment.slice(end - 2, end) === '[]') {
    arrayDepth += 1
    end -= 2
  }
  return { key: segment.slice(0, end), arrayDepth }
}

function wrapArrayDepth(value: unknown, depth: number): unknown {
  let out: unknown = value
  for (let i = 0; i < depth; i += 1) out = [out]
  return out
}

function unwrapArrayDepth(value: unknown, depth: number): unknown {
  let current: unknown = value
  for (let i = 0; i < depth; i += 1) {
    if (!Array.isArray(current) || current.length === 0) return undefined
    current = current[0]
  }
  return current
}

function populateRewriteField(root: Record<string, unknown>, field: string, leafValue: string): boolean {
  const segments = field.split('.').map(parseRewriteSegment)
  if (segments.length === 0 || segments[0]!.key === '') return false
  let current: Record<string, unknown> = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    const isLast = i === segments.length - 1
    if (seg.key === '') return false
    if (isLast) {
      if (seg.arrayDepth === 0) {
        current[seg.key] = leafValue
      } else {
        current[seg.key] = wrapArrayDepth(leafValue, seg.arrayDepth)
      }
      return true
    }
    if (seg.arrayDepth === 0) {
      const existing = current[seg.key]
      if (isPlainObject(existing)) {
        current = existing
      } else {
        const nextObj: Record<string, unknown> = {}
        current[seg.key] = nextObj
        current = nextObj
      }
    } else {
      let arr = current[seg.key]
      if (!Array.isArray(arr)) {
        arr = []
        current[seg.key] = arr
      }
      let cursor = arr as unknown[]
      for (let d = 1; d < seg.arrayDepth; d += 1) {
        if (!Array.isArray(cursor[0])) cursor[0] = []
        cursor = cursor[0] as unknown[]
      }
      if (!isPlainObject(cursor[0])) cursor[0] = {}
      current = cursor[0] as Record<string, unknown>
    }
  }
  return true
}

function readRewriteFieldLeaf(root: unknown, field: string): unknown {
  const segments = field.split('.').map(parseRewriteSegment)
  let current: unknown = root
  for (const seg of segments) {
    if (seg.key !== '') {
      if (!isPlainObject(current) || !Object.hasOwn(current, seg.key)) return undefined
      current = current[seg.key]
    }
    if (seg.arrayDepth > 0) {
      current = unwrapArrayDepth(current, seg.arrayDepth)
    }
  }
  return current
}

async function readStreamText(stream: IncomingMessage | Readable | null): Promise<string> {
  if (stream === null) return ''
  const chunks: Buffer[] = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      }
      if (!res.writableEnded) res.end(JSON.stringify({ ok: false, error: { code: 'internal' } }))
    })
  })
  server.keepAliveTimeout = 0
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0
  return { server, port }
}

async function stopLocalServer(server: Server | undefined): Promise<void> {
  if (server === undefined) return
  server.closeAllConnections?.()
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose())
  })
}

function createPolicyEvaluatorForMode(mode: BridgePolicyMode): BridgePolicyEvaluator {
  if (mode === 'allow-all') return () => ({ allow: true })
  if (mode === 'deny-all') return () => ({ allow: false, reason: 'policy-denied' })
  return (policyCtx) => (
    policyCtx.method === 'GET' || policyCtx.method === 'HEAD'
      ? { allow: true }
      : { allow: false, reason: 'policy-read-only' }
  )
}

interface ReplayHttpResponse {
  readonly status: number
  readonly headers: Headers
  readonly text: string
  readonly json: Record<string, unknown> | undefined
}

async function sendSimHttp(port: number, spec: SyntheticRequestSpec): Promise<ReplayHttpResponse> {
  const init: RequestInit = {
    method: spec.method,
    headers: { ...spec.headers, connection: 'close' },
    ...(spec.body !== undefined ? { body: spec.body } : {}),
  }
  const response = await fetch(`http://127.0.0.1:${port}${spec.url}`, init)
  const text = spec.method === 'HEAD' ? '' : await response.text()
  let json: Record<string, unknown> | undefined
  if (text !== '') {
    try {
      const parsed: unknown = JSON.parse(text)
      if (isPlainObject(parsed)) json = parsed
    } catch {}
  }
  return { status: response.status, headers: response.headers, text, json }
}

interface LoopbackHit {
  readonly method: string
  readonly path: string
  readonly query: string
  readonly headers: PluginLoopbackHeaders
  readonly bodyText: string
}

async function runContractReplay(params: {
  mode: 'cooperative' | 'adapter'
  declaration: NormalizedDeclaration
  rawDeclaration?: unknown
  adapter?: NormalizedAdapter
  policyMode: BridgePolicyMode
  t: CliTranslator
}): Promise<BridgeCheckItem[]> {
  const { mode, declaration, rawDeclaration, adapter, policyMode, t } = params
  const checks: BridgeCheckItem[] = []
  const plugin = declaration.plugin
  const version = declaration.version
  const descriptors = mode === 'adapter' && adapter !== undefined
    ? descriptorsFromAdapter(adapter)
    : descriptorsFromCooperative(declaration)
  const adapterList = adapter !== undefined ? [adapter] : []

  const hostRegistry = createBridgeRegistry()
  const clientRegistry = createBridgeRegistry()
  if (mode === 'adapter' && adapter !== undefined) {
    hostRegistry.registerNormalized(adapter.declaration)
    clientRegistry.registerNormalized(adapter.declaration)
  } else {
    hostRegistry.register(rawDeclaration)
    clientRegistry.register(rawDeclaration)
  }

  const policyRegistry = createBridgePolicyRegistry()
  const loopbackHits: LoopbackHit[] = []
  let customResponseBuilder: ((hit: LoopbackHit) => unknown) | undefined
  let activeResponseHeaders: Record<string, string> = {}
  let relayCalls = 0
  let localCalls = 0
  let currentStatus: BridgeStatus = { plugin, bridged: true, localVersion: version, serverVersion: version }
  let currentSessionId: string | undefined

  const mockLoopback: PluginLoopback = {
    async cookieHeader() {
      return 'dsh_session=sim-cookie'
    },
    async request(method, routePath, query, headers, body) {
      const bodyText = await readStreamText(body)
      const hit: LoopbackHit = { method, path: routePath, query, headers, bodyText }
      loopbackHits.push(hit)
      const payload =
        customResponseBuilder !== undefined
          ? customResponseBuilder(hit)
          : { ok: true, echoedSessionId: SIM_REAL_SESSION_ID, path: routePath, query }
      const buf = method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(JSON.stringify(payload), 'utf8')
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        contentLength: String(buf.length),
        cacheControl: 'no-store',
        extraHeaders: { ...activeResponseHeaders },
        stream: Readable.from(buf.length > 0 ? [buf] : []) as unknown as IncomingMessage,
      }
    },
  }

  const sendJson = (res: ServerResponse, status: number, body: unknown): void => {
    const bytes = Buffer.from(JSON.stringify(body), 'utf8')
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('content-length', String(bytes.length))
    res.writeHead(status)
    res.end(bytes)
  }

  const relayHandler = createPluginRoutesHandler({
    prefix: SIM_RELAY_PREFIX,
    pluginBridge: {
      registry: hostRegistry,
      getConsent: () => ({ [plugin]: true }),
      loopback: mockLoopback,
      adapters: adapterList,
      evaluatePolicy: (policyCtx) => policyRegistry.evaluate(policyCtx),
    },
    isAccessible: (sessionId) => sessionId === SIM_REAL_SESSION_ID,
    endDrainTimeoutMs: 2_000,
    drainDeadlineMs: 2_000,
    drainSlackBytes: 1024 * 1024,
    sendJson,
  })

  let relayServer: Server | undefined
  let clientServer: Server | undefined
  let uninstallIntercept: (() => void) | undefined

  try {
    const startedRelay = await startLocalServer(async (req, res) => {
      relayCalls += 1
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handled = relayHandler(req, res, pathname)
      if (handled === false) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
      } else {
        await handled
      }
    })
    relayServer = startedRelay.server
    const relayPort = startedRelay.port

    const fakeRelayClient = {
      async pluginRequest(request: RelayPluginRequest, signal?: AbortSignal): Promise<Response> {
        const headers: Record<string, string> = {
          accept: request.accept ?? 'application/json',
          connection: 'close',
          'x-zen-remote-device': SIM_DEVICE,
          'x-zr-plugin': request.plugin,
          'x-zr-plugin-version': request.version,
          'x-zr-plugin-digest': request.digest,
          'x-zr-path': request.path,
          'x-zr-query': request.query,
          'x-zr-method': request.method ?? 'GET',
        }
        if (request.adapterCompat === true) headers['x-zr-plugin-adapter-compat'] = '1'
        if (request.routeTableDigest !== undefined) headers['x-zr-plugin-route-digest'] = request.routeTableDigest
        if (request.surfaceDigest !== undefined) headers['x-zr-plugin-surface-digest'] = request.surfaceDigest
        if (request.backendDigest !== undefined) headers['x-zr-plugin-backend-digest'] = request.backendDigest
        if (request.range !== undefined) headers.range = request.range
        if (request.requestHeaders !== undefined) {
          for (const [rawName, rawValue] of Object.entries(request.requestHeaders)) {
            const name = rawName.toLowerCase()
            if (!isValidBridgeRequestHeaderName(name)) continue
            const clean = sanitizeForwardedHeaderValue(rawValue)
            if (clean !== undefined) headers[`x-zr-fwd-${name}`] = clean
          }
        }
        let bodyBytes: Uint8Array | undefined
        if (request.body !== undefined && request.body !== null) {
          const reader = request.body.getReader()
          const chunks: Uint8Array[] = []
          while (true) {
            const step = await reader.read()
            if (step.done) break
            if (step.value !== undefined) chunks.push(step.value)
          }
          bodyBytes = Buffer.concat(chunks)
          if (request.contentType !== undefined) headers['content-type'] = request.contentType
          headers['content-length'] = String(bodyBytes.byteLength)
        }
        return await fetch(`http://127.0.0.1:${relayPort}${SIM_RELAY_PREFIX}/v1/plugin`, {
          method: 'POST',
          headers,
          ...(bodyBytes !== undefined ? { body: new Uint8Array(bodyBytes) } : {}),
          ...(signal === undefined ? {} : { signal }),
        })
      },
    }

    const fakeWebServer = {
      exact: new Map<string, unknown>(),
      prefixes: new Map<string, unknown>(),
      upgrades: new Map<string, unknown>(),
      match(pathname: string) {
        return {
          kind: 'exact',
          path: pathname,
          handler: async (req: IncomingMessage, res: ServerResponse) => {
            localCalls += 1
            await readStreamText(req)
            sendJson(res, 200, { ok: true, local: true, path: pathname })
          },
        }
      },
    }

    const intercept = installPluginRouteIntercept({
      webServer: fakeWebServer,
      registry: clientRegistry,
      adapters: adapterList,
      relay: fakeRelayClient as unknown as RelayClient,
      getServerId: () => SIM_SERVER_ID,
      getStatus: () => [currentStatus],
      getCurrentSession: () => currentSessionId,
    })
    uninstallIntercept = () => intercept.uninstall()

    const startedClient = await startLocalServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const matched = fakeWebServer.match(pathname) as {
        handler?: (r: IncomingMessage, s: ServerResponse) => Promise<void> | void
      } | undefined
      if (matched?.handler === undefined) {
        sendJson(res, 404, { ok: false, error: { code: 'not-found' } })
        return
      }
      await matched.handler(req, res)
    })
    clientServer = startedClient.server
    const clientPort = startedClient.port

    const httpRoutes = descriptors.filter((route) => !route.upgrade && !route.deny)
    const forwardedRoutes: ReplayRouteDescriptor[] = []
    let hookRefusedCount = 0

    // 1. virtual-roundtrip
    if (httpRoutes.length === 0) {
      const upgradeRoutes = descriptors.filter((route) => route.upgrade)
      let upgradeOk = true
      let upgradeDetail = 'no forwardable HTTP routes declared'
      if (upgradeRoutes.length > 0) {
        for (const upRoute of upgradeRoutes) {
          const query = upRoute.locator.in === 'query'
            ? `${upRoute.locator.name}=${encodeURIComponent(SIM_REAL_SESSION_ID)}`
            : ''
          const validation = await validatePluginCall(
            {
              registry: hostRegistry,
              getConsent: () => ({ [plugin]: true }),
            },
            {
              pluginName: plugin,
              pluginVersion: version,
              pluginDigest: declaration.digest,
              routePath: upRoute.path,
              rawQuery: query,
              method: 'GET',
              upgrade: true,
            },
            (id) => id === SIM_REAL_SESSION_ID,
            undefined,
            SIM_DEVICE,
          )
          if (!validation.ok) {
            upgradeOk = false
            upgradeDetail = `upgrade route ${upRoute.path} failed host validation (${validation.status} ${validation.code})`
            break
          }
        }
        if (upgradeOk) {
          upgradeDetail = `${upgradeRoutes.length} upgrade route(s) passed host validation`
        }
      }
      checks.push({
        id: 'virtual-roundtrip',
        ok: upgradeOk,
        detail: upgradeDetail,
        ...(upgradeOk ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    } else {
      const failures: string[] = []
      for (const route of httpRoutes) {
        localCalls = 0
        loopbackHits.length = 0
        activeResponseHeaders = {}
        for (const respHeader of route.responseHeaders) {
          activeResponseHeaders[respHeader] = syntheticResponseHeaderValueFor(respHeader)
        }
        const spec = buildSyntheticRequest(route, 'virtual')
        const resp = await sendSimHttp(clientPort, spec)
        if (
          mode === 'adapter'
          && resp.status === 503
          && resp.headers.get('x-zen-remote') === 'unbridged'
          && localCalls === 0
        ) {
          hookRefusedCount += 1
          continue
        }
        if (resp.status !== 200 || localCalls !== 0 || loopbackHits.length !== 1) {
          failures.push(`${route.path} (${spec.method}): status=${resp.status}, localCalls=${localCalls}, loopbackHits=${loopbackHits.length}`)
          continue
        }
        const hit = loopbackHits[0]!
        if (hit.path.includes('zr~') || hit.query.includes('zr~') || hit.bodyText.includes('zr~')) {
          failures.push(`${route.path}: loopback received unstripped virtual id`)
          continue
        }
        if (route.locator.in === 'server' && route.locator.from === 'query') {
          if (new URLSearchParams(hit.query).has(route.locator.name)) {
            failures.push(`${route.path}: host target query parameter "${route.locator.name}" was not stripped`)
            continue
          }
        } else if (route.locator.in === 'query') {
          if (new URLSearchParams(hit.query).get(route.locator.name) !== SIM_REAL_SESSION_ID) {
            failures.push(`${route.path}: expected stripped real session id in query "${route.locator.name}"`)
            continue
          }
        } else if (route.locator.in === 'path-segment') {
          if (!hit.path.includes(SIM_REAL_SESSION_ID)) {
            failures.push(`${route.path}: expected stripped real session id in path`)
            continue
          }
        } else if (route.locator.in === 'json-body') {
          if (!hit.bodyText.includes(SIM_REAL_SESSION_ID)) {
            failures.push(`${route.path}: expected stripped real session id in JSON body`)
            continue
          }
        }
        for (const reqHeader of route.requestHeaders) {
          if (hit.headers.extraHeaders?.[reqHeader] !== syntheticHeaderValueFor(reqHeader)) {
            failures.push(`${route.path}: declared requestHeader "${reqHeader}" did not reach loopback`)
          }
        }
        for (const respHeader of route.responseHeaders) {
          if (resp.headers.get(respHeader) !== syntheticResponseHeaderValueFor(respHeader)) {
            failures.push(`${route.path}: declared responseHeader "${respHeader}" did not reach client`)
          }
        }
        forwardedRoutes.push(route)
      }
      activeResponseHeaders = {}
      const ok = failures.length === 0 && (forwardedRoutes.length > 0 || hookRefusedCount > 0)
      const detail = ok
        ? `${forwardedRoutes.length} route(s) forwarded with real IDs stripped and localCalls=0${hookRefusedCount > 0 ? ` (${hookRefusedCount} hook-gated route(s) safely refused)` : ''}`
        : failures.join('; ') || 'no routes completed virtual roundtrip'
      checks.push({
        id: 'virtual-roundtrip',
        ok,
        detail,
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }

    const primaryRoute = forwardedRoutes[0] ?? httpRoutes[0]

    // 2. local-passthrough
    if (primaryRoute !== undefined) {
      localCalls = 0
      relayCalls = 0
      currentSessionId = undefined
      const localSpec = buildSyntheticRequest(primaryRoute, 'local')
      const resp = await sendSimHttp(clientPort, localSpec)
      const ok = resp.status === 200 && localCalls === 1 && relayCalls === 0
      checks.push({
        id: 'local-passthrough',
        ok,
        detail: ok
          ? `${primaryRoute.path} (${localSpec.method}) stayed local (localCalls=1, relayCalls=0)`
          : `${primaryRoute.path}: status=${resp.status}, localCalls=${localCalls}, relayCalls=${relayCalls}`,
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }

    // 3. unbridged-503
    if (primaryRoute !== undefined) {
      const hasHostScope = descriptors.some((route) => route.scope === HOST_SCOPE)
      const reasons: BridgeReason[] = hasHostScope
        ? ['not-on-server', 'version-mismatch', 'offline', 'consent-off']
        : ['not-on-server', 'version-mismatch', 'offline']
      const failures: string[] = []
      for (const reason of reasons) {
        currentStatus = { plugin, bridged: false, reason, localVersion: version }
        localCalls = 0
        relayCalls = 0
        const resp = await sendSimHttp(clientPort, buildSyntheticRequest(primaryRoute, 'virtual'))
        const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
        const matched =
          resp.status === 503
          && resp.headers.get('x-zen-remote') === 'unbridged'
          && errObj?.code === 'zr-plugin-unbridged'
          && errObj?.reason === reason
          && localCalls === 0
          && relayCalls === 0
        if (!matched) {
          failures.push(`${reason}: status=${resp.status}, header=${resp.headers.get('x-zen-remote')}, reason=${String(errObj?.reason)}, localCalls=${localCalls}`)
        }
      }
      currentStatus = { plugin, bridged: true, localVersion: version, serverVersion: version }
      const ok = failures.length === 0
      checks.push({
        id: 'unbridged-503',
        ok,
        detail: ok
          ? `503 zr-plugin-unbridged verified for ${reasons.join(', ')} (localCalls=0)`
          : failures.join('; '),
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }

    // 4. deny-wall
    const denyRoutes = descriptors.filter((route) => {
      if (route.upgrade) return false
      if (route.deny) return true
      if (route.adapterDeny !== undefined) {
        const sample = buildSyntheticRequest(route, 'local')
        return route.adapterDeny({
          pathname: sample.pathname,
          method: sample.method,
          currentSessionId: SIM_VIRTUAL_SESSION_ID,
        }) !== undefined
      }
      return false
    })
    if (denyRoutes.length > 0) {
      currentSessionId = SIM_VIRTUAL_SESSION_ID
      const failures: string[] = []
      for (const route of denyRoutes) {
        localCalls = 0
        relayCalls = 0
        const resp = await sendSimHttp(clientPort, buildSyntheticRequest(route, 'local'))
        const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
        if (
          resp.status !== 503
          || resp.headers.get('x-zen-remote') !== 'unbridged'
          || errObj?.code !== 'zr-plugin-unbridged'
          || localCalls !== 0
          || relayCalls !== 0
        ) {
          failures.push(`${route.path}: status=${resp.status}, localCalls=${localCalls}, relayCalls=${relayCalls}`)
        }
      }
      currentSessionId = undefined
      const ok = failures.length === 0
      checks.push({
        id: 'deny-wall',
        ok,
        detail: ok
          ? `${denyRoutes.length} deny route(s) refused remote session with 503 (localCalls=0)`
          : failures.join('; '),
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }

    // 5. rewrite-ids
    const rewriteRoutes = mode === 'cooperative'
      ? forwardedRoutes.filter((route) => route.rewriteIds && route.methods.some((m) => m !== 'HEAD'))
      : []
    if (rewriteRoutes.length > 0) {
      const failures: string[] = []
      const doubleWrapPrefix = `zr~${SIM_SERVER_ID}~zr~`
      for (const route of rewriteRoutes) {
        const nonHeadMethod = route.methods.find((m) => m !== 'HEAD') ?? 'GET'
        const fields = route.rewriteFields ?? []
        const objectFields = fields.filter((field) => !field.startsWith('[]'))
        const arrayRootFields = fields.filter((field) => field.startsWith('[]'))
        const mintedByField = new Map<string, string>()

        customResponseBuilder = () => {
          const payload: Record<string, unknown> = {
            ok: true,
            echoedSessionId: SIM_REAL_SESSION_ID,
            alreadyVirtual: toVirtual(SIM_SERVER_ID, 'kept-once'),
          }
          objectFields.forEach((field, idx) => {
            const realId = `minted-${idx}`
            if (populateRewriteField(payload, field, realId)) {
              mintedByField.set(field, realId)
            }
          })
          return payload
        }
        const resp = await sendSimHttp(clientPort, buildSyntheticRequest(route, 'virtual', nonHeadMethod))
        if (resp.status !== 200 || resp.json === undefined) {
          failures.push(`${route.path}: expected 200 JSON response, got ${resp.status}`)
          continue
        }
        if (resp.text.includes(doubleWrapPrefix)) {
          failures.push(`${route.path}: response contained double-wrapped virtual id`)
          continue
        }
        if (route.locator.in !== HOST_SCOPE && resp.json.echoedSessionId !== SIM_VIRTUAL_SESSION_ID) {
          failures.push(`${route.path}: echoedSessionId was not virtualized`)
          continue
        }
        if (resp.json.alreadyVirtual !== toVirtual(SIM_SERVER_ID, 'kept-once')) {
          failures.push(`${route.path}: already-virtual id was altered`)
          continue
        }
        for (const [field, realId] of mintedByField) {
          const actual = readRewriteFieldLeaf(resp.json, field)
          const expected = toVirtual(SIM_SERVER_ID, realId)
          if (actual !== expected) {
            failures.push(`${route.path}: field "${field}" expected ${expected}, got ${JSON.stringify(actual)}`)
          }
        }
        for (const arrayField of arrayRootFields) {
          const seg = parseRewriteSegment(arrayField.split('.')[0] ?? '[]')
          const realId = 'minted-arr'
          customResponseBuilder = () => wrapArrayDepth(realId, seg.arrayDepth)
          const arrResp = await sendSimHttp(clientPort, buildSyntheticRequest(route, 'virtual', nonHeadMethod))
          if (arrResp.status !== 200 || arrResp.text.includes(doubleWrapPrefix)) {
            failures.push(`${route.path}: top-level array rewrite failed for "${arrayField}"`)
            continue
          }
          let parsedArr: unknown
          try {
            parsedArr = JSON.parse(arrResp.text)
          } catch {
            parsedArr = undefined
          }
          const actualLeaf = readRewriteFieldLeaf(parsedArr, arrayField)
          if (actualLeaf !== toVirtual(SIM_SERVER_ID, realId)) {
            failures.push(`${route.path}: array field "${arrayField}" was not virtualized`)
          }
        }
      }
      customResponseBuilder = undefined
      const ok = failures.length === 0
      checks.push({
        id: 'rewrite-ids',
        ok,
        detail: ok
          ? `${rewriteRoutes.length} rewriteIds route(s) virtualized IDs without double-wrapping`
          : failures.join('; '),
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }

    // 6. method-gate
    if (primaryRoute !== undefined) {
      const disallowedMethod = pickDisallowedMethod(primaryRoute)
      if (disallowedMethod !== undefined) {
        localCalls = 0
        relayCalls = 0
        const resp = await sendSimHttp(clientPort, buildSyntheticRequest(primaryRoute, 'virtual', disallowedMethod))
        const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
        const ok =
          resp.status === 503
          && resp.headers.get('x-zen-remote') === 'unbridged'
          && errObj?.code === 'zr-plugin-unbridged'
          && errObj?.reason === 'method-not-bridged'
          && localCalls === 0
          && relayCalls === 0
        checks.push({
          id: 'method-gate',
          ok,
          detail: ok
            ? `${primaryRoute.path} rejected undeclared ${disallowedMethod} with 503 method-not-bridged (localCalls=0)`
            : `${primaryRoute.path} (${disallowedMethod}): status=${resp.status}, reason=${String(errObj?.reason)}, localCalls=${localCalls}`,
          ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
        })
      }
    }

    // 7. policy-gate
    if (primaryRoute !== undefined) {
      const disposePolicy = policyRegistry.register(createPolicyEvaluatorForMode(policyMode))
      const failures: string[] = []
      const notes: string[] = []
      try {
        if (policyMode === 'allow-all') {
          loopbackHits.length = 0
          localCalls = 0
          const resp = await sendSimHttp(clientPort, buildSyntheticRequest(primaryRoute, 'virtual'))
          if (resp.status !== 200 || loopbackHits.length !== 1 || localCalls !== 0) {
            failures.push(`allow-all expected 200 + loopback hit, got status=${resp.status}, loopbackHits=${loopbackHits.length}`)
          } else {
            notes.push(`allow-all permitted ${pickPrimaryMethod(primaryRoute)} (200)`)
          }
        } else if (policyMode === 'deny-all') {
          loopbackHits.length = 0
          localCalls = 0
          const resp = await sendSimHttp(clientPort, buildSyntheticRequest(primaryRoute, 'virtual'))
          const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
          if (
            resp.status !== 503
            || resp.headers.get('x-zen-remote') !== 'unbridged'
            || errObj?.reason !== 'policy-denied'
            || loopbackHits.length !== 0
            || localCalls !== 0
          ) {
            failures.push(`deny-all expected 503 policy-denied with 0 loopback hits, got status=${resp.status}, reason=${String(errObj?.reason)}, loopbackHits=${loopbackHits.length}`)
          } else {
            notes.push(`deny-all blocked ${pickPrimaryMethod(primaryRoute)} (503 policy-denied, loopback=0)`)
          }
        } else {
          const readRoute = forwardedRoutes.find((route) => route.methods.includes('GET') || route.methods.includes('HEAD'))
          const writeRoute = forwardedRoutes.find((route) => route.methods.some((m) => m !== 'GET' && m !== 'HEAD'))
          if (readRoute !== undefined) {
            const readMethod = readRoute.methods.includes('GET') ? 'GET' : 'HEAD'
            loopbackHits.length = 0
            localCalls = 0
            const resp = await sendSimHttp(clientPort, buildSyntheticRequest(readRoute, 'virtual', readMethod))
            if (resp.status !== 200 || loopbackHits.length !== 1 || localCalls !== 0) {
              failures.push(`read-only expected ${readMethod} 200, got status=${resp.status}, loopbackHits=${loopbackHits.length}`)
            } else {
              notes.push(`read-only permitted ${readMethod} (200)`)
            }
          }
          if (writeRoute !== undefined) {
            const writeMethod = writeRoute.methods.find((m) => m !== 'GET' && m !== 'HEAD')!
            loopbackHits.length = 0
            localCalls = 0
            const resp = await sendSimHttp(clientPort, buildSyntheticRequest(writeRoute, 'virtual', writeMethod))
            const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
            if (
              resp.status !== 503
              || resp.headers.get('x-zen-remote') !== 'unbridged'
              || errObj?.reason !== 'policy-read-only'
              || loopbackHits.length !== 0
              || localCalls !== 0
            ) {
              failures.push(`read-only expected ${writeMethod} 503 policy-read-only with 0 loopback hits, got status=${resp.status}, reason=${String(errObj?.reason)}, loopbackHits=${loopbackHits.length}`)
            } else {
              notes.push(`read-only blocked ${writeMethod} (503 policy-read-only, loopback=0)`)
            }
          } else {
            const disposeDeny = policyRegistry.register(() => ({ allow: false, reason: 'policy-denied' }))
            try {
              loopbackHits.length = 0
              localCalls = 0
              const resp = await sendSimHttp(clientPort, buildSyntheticRequest(primaryRoute, 'virtual'))
              const errObj = isPlainObject(resp.json?.error) ? resp.json.error : undefined
              if (
                resp.status !== 503
                || resp.headers.get('x-zen-remote') !== 'unbridged'
                || errObj?.reason !== 'policy-denied'
                || loopbackHits.length !== 0
                || localCalls !== 0
              ) {
                failures.push(`deny probe expected 503 policy-denied with 0 loopback hits, got status=${resp.status}, reason=${String(errObj?.reason)}, loopbackHits=${loopbackHits.length}`)
              } else {
                notes.push('deny probe blocked request (503 policy-denied, loopback=0)')
              }
            } finally {
              disposeDeny()
            }
          }
        }
      } finally {
        disposePolicy()
      }
      const ok = failures.length === 0
      checks.push({
        id: 'policy-gate',
        ok,
        detail: ok ? notes.join('; ') : failures.join('; '),
        ...(ok ? {} : { fix: t('bridge.check.fix.replayGeneric') }),
      })
    }
  } finally {
    uninstallIntercept?.()
    await stopLocalServer(clientServer)
    await stopLocalServer(relayServer)
  }

  return checks
}

function deduplicateFixes(checks: readonly BridgeCheckItem[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of checks) {
    if (!item.ok && item.fix !== undefined && item.fix !== '' && !seen.has(item.fix)) {
      seen.add(item.fix)
      out.push(item.fix)
    }
  }
  return out
}

function emitCheckResult(
  ctx: BridgeCommandContext,
  payload: {
    mode: 'cooperative' | 'adapter'
    source: string
    plugin?: string
    version?: string
    digest?: string
    policy: BridgePolicyMode
    checks: readonly BridgeCheckItem[]
    startedAt: number
  },
): number {
  const durationMs = Math.max(1, Math.round(performance.now() - payload.startedAt))
  const ok = payload.checks.length > 0 && payload.checks.every((item) => item.ok)
  const fixes = deduplicateFixes(payload.checks)
  if (ctx.args.options.json) {
    ctx.stdout.write(`${JSON.stringify({
      ok,
      mode: payload.mode,
      source: payload.source,
      ...(payload.plugin === undefined ? {} : { plugin: payload.plugin }),
      ...(payload.version === undefined ? {} : { version: payload.version }),
      ...(payload.digest === undefined ? {} : { digest: payload.digest }),
      policy: payload.policy,
      durationMs,
      checks: payload.checks,
      fixes,
    }, null, 2)}\n`)
    return ok ? 0 : 1
  }

  const { t, theme } = ctx
  const lines: string[] = [theme.bold(theme.cyan(t('bridge.check.title')))]
  if (payload.plugin !== undefined) {
    lines.push(
      `  ${t('bridge.check.meta', {
        plugin: payload.plugin,
        version: payload.version ?? '?',
        mode: t(`bridge.check.mode.${payload.mode}`),
        policy: payload.policy,
      })}`,
    )
  }
  if (payload.digest !== undefined) {
    lines.push(`  ${t('bridge.check.digest', { digest: payload.digest })}`)
  }
  lines.push(`  ${theme.dim(t('bridge.check.source', { source: payload.source }))}`)
  lines.push('')
  for (const item of payload.checks) {
    const badge = item.ok ? theme.green(t('bridge.check.pass')) : theme.red(t('bridge.check.fail'))
    lines.push(`  [${badge}] ${theme.bold(item.id)}  ${item.detail}`)
    if (!item.ok && item.fix !== undefined) {
      lines.push(`         ${theme.yellow(t('bridge.check.fixLabel', { fix: item.fix }))}`)
    }
  }
  const passed = payload.checks.filter((item) => item.ok).length
  const failed = payload.checks.length - passed
  lines.push('')
  lines.push(
    ok
      ? theme.green(t('bridge.check.summaryPass', { passed, total: payload.checks.length, durationMs }))
      : theme.red(t('bridge.check.summaryFail', { passed, total: payload.checks.length, failed, durationMs })),
  )
  ctx.stdout.write(`${lines.join('\n')}\n`)
  return ok ? 0 : 1
}

export async function runBridgeCheckCommand(ctx: BridgeCommandContext): Promise<number> {
  const startedAt = performance.now()
  const { args, t } = ctx
  const opts = args.options
  const policyMode = parsePolicyMode(opts.policy)
  if (policyMode === undefined) {
    const detail = t('bridge.check.err.invalidPolicy', { value: opts.policy ?? '' })
    return emitCheckResult(ctx, {
      mode: 'cooperative',
      source: opts.manifest ?? opts.adapter ?? resolve(ctx.cwd, args.target ?? '.'),
      policy: 'read-only',
      checks: [{ id: 'policy-option', ok: false, detail, fix: detail }],
      startedAt,
    })
  }

  const pluginDir = resolve(ctx.cwd, args.target ?? '.')
  const checks: BridgeCheckItem[] = []

  // Discovery order: --adapter -> --manifest -> zen-remote.bridge.json -> package.json#zenRemoteBridge -> matching built-in adapter.
  if (opts.adapter !== undefined) {
    const adapter = findBuiltInAdapter(ctx.builtInAdapters, opts.adapter)
    if (adapter === undefined) {
      const available = availableAdapterNames(ctx.builtInAdapters)
      return emitCheckResult(ctx, {
        mode: 'adapter',
        source: `adapter:${opts.adapter}`,
        policy: policyMode,
        checks: [{
          id: 'discovery',
          ok: false,
          detail: t('bridge.check.err.adapterNotFound', {
            name: opts.adapter,
            available: available.length > 0 ? available.join(', ') : 'none',
          }),
          fix: t('bridge.check.fix.noManifest'),
        }],
        startedAt,
      })
    }
    return await runAdapterCheck(ctx, adapter, pluginDir, args.target !== undefined, policyMode, startedAt)
  }

  if (opts.manifest !== undefined) {
    const manifestPath = resolve(ctx.cwd, opts.manifest)
    const pkgDir = args.target !== undefined ? pluginDir : dirname(manifestPath)
    return await runCooperativeManifestFileCheck(ctx, manifestPath, pkgDir, policyMode, startedAt)
  }

  const defaultManifestPath = join(pluginDir, 'zen-remote.bridge.json')
  if (existsSync(defaultManifestPath)) {
    return await runCooperativeManifestFileCheck(ctx, defaultManifestPath, pluginDir, policyMode, startedAt)
  }

  const pkgRead = readPackageJson(pluginDir)
  if (pkgRead.kind === 'invalid') {
    checks.push({
      id: 'manifest',
      ok: false,
      detail: t('bridge.check.err.packageJson', { path: pkgRead.path, error: pkgRead.error }),
      fix: t('bridge.check.fix.packageJson'),
    })
    return emitCheckResult(ctx, {
      mode: 'cooperative',
      source: pkgRead.path,
      policy: policyMode,
      checks,
      startedAt,
    })
  }

  if (pkgRead.kind === 'ok') {
    const embedded = pkgRead.info.raw.zenRemoteBridge
    if (isPlainObject(embedded)) {
      const merged: Record<string, unknown> = {
        ...(pkgRead.info.name === undefined ? {} : { plugin: pkgRead.info.name }),
        ...(pkgRead.info.version === undefined ? {} : { version: pkgRead.info.version }),
        ...embedded,
      }
      return await runCooperativeCheck(
        ctx,
        merged,
        `${pkgRead.info.path}#zenRemoteBridge`,
        pkgRead.info,
        policyMode,
        startedAt,
      )
    }
    if (pkgRead.info.name !== undefined) {
      const matchedAdapter = findBuiltInAdapter(ctx.builtInAdapters, pkgRead.info.name)
      if (matchedAdapter !== undefined) {
        return await runAdapterCheck(ctx, matchedAdapter, pluginDir, true, policyMode, startedAt)
      }
    }
  }

  checks.push({
    id: 'manifest',
    ok: false,
    detail: t('bridge.check.err.noManifest', { dir: pluginDir }),
    fix: t('bridge.check.fix.noManifest'),
  })
  return emitCheckResult(ctx, {
    mode: 'cooperative',
    source: pluginDir,
    policy: policyMode,
    checks,
    startedAt,
  })
}

async function runCooperativeManifestFileCheck(
  ctx: BridgeCommandContext,
  manifestPath: string,
  pkgDir: string,
  policyMode: BridgePolicyMode,
  startedAt: number,
): Promise<number> {
  const { t } = ctx
  let rawText: string
  try {
    rawText = readFileSync(manifestPath, 'utf8')
  } catch (error) {
    return emitCheckResult(ctx, {
      mode: 'cooperative',
      source: manifestPath,
      policy: policyMode,
      checks: [{
        id: 'manifest',
        ok: false,
        detail: t('bridge.check.err.manifestRead', {
          path: manifestPath,
          error: error instanceof Error ? error.message : String(error),
        }),
        fix: t('bridge.check.fix.manifestRead'),
      }],
      startedAt,
    })
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return emitCheckResult(ctx, {
      mode: 'cooperative',
      source: manifestPath,
      policy: policyMode,
      checks: [{
        id: 'manifest',
        ok: false,
        detail: t('bridge.check.err.manifestJson', {
          path: manifestPath,
          error: error instanceof Error ? error.message : String(error),
        }),
        fix: t('bridge.check.fix.manifestJson'),
      }],
      startedAt,
    })
  }

  const pkgRead = readPackageJson(pkgDir)
  const pkgInfo = pkgRead.kind === 'ok' ? pkgRead.info : undefined
  return await runCooperativeCheck(ctx, parsed, manifestPath, pkgInfo, policyMode, startedAt)
}

async function runCooperativeCheck(
  ctx: BridgeCommandContext,
  rawDeclaration: unknown,
  source: string,
  pkgInfo: PackageJsonInfo | undefined,
  policyMode: BridgePolicyMode,
  startedAt: number,
): Promise<number> {
  const { t } = ctx
  const checks: BridgeCheckItem[] = []
  let normalized: NormalizedDeclaration
  try {
    normalized = normalizeDeclaration(rawDeclaration)
    checks.push({
      id: 'schema',
      ok: true,
      detail: t('bridge.check.detail.schemaOk', {
        count: normalized.routes.length,
        digest: normalized.digest,
      }),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    checks.push({
      id: 'schema',
      ok: false,
      detail: message,
      fix: classifySchemaErrorFix(message, t),
    })
    return emitCheckResult(ctx, {
      mode: 'cooperative',
      source,
      plugin: isPlainObject(rawDeclaration) && typeof rawDeclaration.plugin === 'string' ? rawDeclaration.plugin : undefined,
      version: isPlainObject(rawDeclaration) && typeof rawDeclaration.version === 'string' ? rawDeclaration.version : undefined,
      policy: policyMode,
      checks,
      startedAt,
    })
  }

  if (pkgInfo !== undefined && (pkgInfo.name !== undefined || pkgInfo.version !== undefined)) {
    const nameMatch = pkgInfo.name === undefined || normalized.plugin === pkgInfo.name
    const versionMatch = pkgInfo.version === undefined || normalized.version === pkgInfo.version
    if (nameMatch && versionMatch) {
      checks.push({
        id: 'package-sync',
        ok: true,
        detail: t('bridge.check.detail.packageSyncOk', {
          name: pkgInfo.name ?? normalized.plugin,
          version: pkgInfo.version ?? normalized.version,
        }),
      })
    } else {
      checks.push({
        id: 'package-sync',
        ok: false,
        detail: t('bridge.check.detail.packageSyncMismatch', {
          declPlugin: normalized.plugin,
          declVersion: normalized.version,
          pkgName: pkgInfo.name ?? '?',
          pkgVersion: pkgInfo.version ?? '?',
        }),
        fix: t('bridge.check.fix.packageSync', {
          pkgName: pkgInfo.name ?? normalized.plugin,
          pkgVersion: pkgInfo.version ?? normalized.version,
        }),
      })
    }
  } else {
    checks.push({
      id: 'package-sync',
      ok: true,
      detail: t('bridge.check.detail.packageSyncSkipped'),
    })
  }

  const replayChecks = await runContractReplay({
    mode: 'cooperative',
    declaration: normalized,
    rawDeclaration,
    policyMode,
    t,
  })
  checks.push(...replayChecks)

  return emitCheckResult(ctx, {
    mode: 'cooperative',
    source,
    plugin: normalized.plugin,
    version: normalized.version,
    digest: normalized.digest,
    policy: policyMode,
    checks,
    startedAt,
  })
}

async function runAdapterCheck(
  ctx: BridgeCommandContext,
  adapter: AdapterCandidate,
  pluginDir: string,
  explicitDir: boolean,
  policyMode: BridgePolicyMode,
  startedAt: number,
): Promise<number> {
  const { t } = ctx
  const checks: BridgeCheckItem[] = []
  const warnings: string[] = []

  try {
    assertValidAdapters([adapter])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    checks.push({
      id: 'schema',
      ok: false,
      detail: message,
      fix: classifyAdapterErrorFix(message, t),
    })
    return emitCheckResult(ctx, {
      mode: 'adapter',
      source: `adapter:${adapter.plugin}`,
      plugin: adapter.plugin,
      policy: policyMode,
      checks,
      startedAt,
    })
  }

  const pkgRead = readPackageJson(pluginDir)
  const matchingPkg =
    pkgRead.kind === 'ok' && pkgRead.info.name === adapter.plugin
      ? pkgRead.info
      : undefined
  const entryFile =
    isPlainObject(adapter.surfaceExtractor) && typeof adapter.surfaceExtractor.entryFile === 'string'
      ? adapter.surfaceExtractor.entryFile
      : undefined
  const hasEntryOnDisk = entryFile !== undefined && existsSync(join(pluginDir, entryFile))
  const hasInstalledDir = matchingPkg !== undefined || (explicitDir && hasEntryOnDisk)

  const versions = Array.isArray(adapter.versions) ? adapter.versions : []
  const installedVersion =
    matchingPkg?.version
    ?? (versions.length > 0 ? versions[versions.length - 1]! : '0.0.0')

  const foundDir = hasInstalledDir ? { dir: pluginDir } : undefined
  let surfaceDigest: string | undefined
  let backendDigest: string | undefined
  let simulatedSurface = false

  if (Array.isArray(adapter.routes)) {
    surfaceDigest = resolveAdapterSurfaceDigest(
      {
        plugin: adapter.plugin,
        versions,
        routes: adapter.routes,
        surfaceExtractor: adapter.surfaceExtractor,
        backendFiles: adapter.backendFiles,
      },
      installedVersion,
      foundDir,
      (msg) => { warnings.push(msg) },
    )
  }
  backendDigest = resolveAdapterBackendDigest(
    { plugin: adapter.plugin, backendFiles: adapter.backendFiles },
    foundDir,
    (msg) => { warnings.push(msg) },
  )

  if (surfaceDigest === undefined && !hasInstalledDir && isPlainObject(adapter.surfaces)) {
    const whitelisted = Object.keys(adapter.surfaces)
    if (whitelisted.length > 0) {
      surfaceDigest = whitelisted[whitelisted.length - 1]
      simulatedSurface = true
    }
  }

  let normalizedAdapter: NormalizedAdapter
  try {
    normalizedAdapter = normalizeAdapter(adapter, installedVersion, {
      ...(surfaceDigest === undefined ? {} : { surfaceDigest }),
      ...(backendDigest === undefined ? {} : { backendDigest }),
    })
    checks.push({
      id: 'schema',
      ok: true,
      detail: t(
        simulatedSurface ? 'bridge.check.detail.adapterSchemaSimulated' : 'bridge.check.detail.adapterSchemaOk',
        { count: normalizedAdapter.routes.length, digest: normalizedAdapter.digest },
      ),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const detail = warnings.length > 0 ? `${message} (${warnings.join('; ')})` : message
    checks.push({
      id: 'schema',
      ok: false,
      detail,
      fix: classifyAdapterErrorFix(detail, t),
    })
    return emitCheckResult(ctx, {
      mode: 'adapter',
      source: hasInstalledDir ? pluginDir : `adapter:${adapter.plugin}`,
      plugin: adapter.plugin,
      version: installedVersion,
      policy: policyMode,
      checks,
      startedAt,
    })
  }

  const replayChecks = await runContractReplay({
    mode: 'adapter',
    declaration: normalizedAdapter.declaration,
    adapter: normalizedAdapter,
    policyMode,
    t,
  })
  checks.push(...replayChecks)

  return emitCheckResult(ctx, {
    mode: 'adapter',
    source: hasInstalledDir ? pluginDir : `adapter:${adapter.plugin}`,
    plugin: normalizedAdapter.plugin,
    version: normalizedAdapter.declaration.version,
    digest: normalizedAdapter.digest,
    policy: policyMode,
    checks,
    startedAt,
  })
}
