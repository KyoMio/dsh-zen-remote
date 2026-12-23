import { randomBytes } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ensureServerIdMigrated, readStateFile, STATE_FILE_NAME, writeStateFile } from './state-store.js'
import { MAX_UPLOAD_BYTES } from './upload-limits.js'
import {
  createRelayServerContext,
  MAX_STREAM_UPLINK_BYTES,
  type RelayGateway,
  type RelayHandlerOptions,
  type RelayServerContext,
  type RelayServerInfo,
  type RelayUplinkWindow,
} from './relay-server/context.js'
import {
  acceptsZrGzip,
  evaluateKnownCursor,
  responseCompressedJson,
  type KnownCursorEvalResult,
} from './relay-server/http-utils.js'
import { createRelayRouter } from './relay-server/router.js'
import { createControlRoutes } from './relay-server/routes-control.js'
import { createInvokeRoutes } from './relay-server/routes-invoke.js'
import { createHttpPluginRoutes } from './relay-server/routes-http-plugin.js'
import { createUploadSnapshotRoutes, UPLOAD_HTTP_PATH } from './relay-server/routes-upload-snapshot.js'
import { createStreamRoutes } from './relay-server/routes-stream.js'

/**
 * Registration prefix on the host webServer. Deliberately WITHOUT the
 * trailing slash: the webserver matches a prefix route as `pathname === p ||
 * pathname.startsWith(p + '/')`.
 */
export const RELAY_PREFIX = '/_dsh/zen-remote/relay'

export {
  MAX_UPLOAD_BYTES,
  UPLOAD_HTTP_PATH,
  MAX_STREAM_UPLINK_BYTES,
  acceptsZrGzip,
  responseCompressedJson,
  evaluateKnownCursor,
  createRelayServerContext,
}

export type {
  RelayUplinkWindow,
  RelayGateway,
  RelayServerInfo,
  RelayHandlerOptions,
  RelayServerContext,
  KnownCursorEvalResult,
}

/**
 * The relay route handler plus its introspection and teardown surface.
 */
export interface RelayHandler {
  (req: IncomingMessage, res: ServerResponse): Promise<void>
  viewerCount(sessionId: string): number
  closeAll(reason: string): void
}

const SERVER_ID_PATTERN = /^[0-9a-f]{8}$/
const SERVER_ID_FILE = STATE_FILE_NAME

/**
 * Read the persisted server id, creating (and persisting) one on first use.
 */
export function loadServerId(home: string): string {
  const file = join(home, SERVER_ID_FILE)
  ensureServerIdMigrated(file)
  try {
    const state = readStateFile(file)
    if (state.serverId !== undefined && SERVER_ID_PATTERN.test(state.serverId)) return state.serverId
  } catch {
  }
  const id = randomBytes(4).toString('hex')
  try {
    writeStateFile(file, (current) => ({ ...current, version: 1, serverId: id }))
  } catch {
  }
  return id
}

/**
 * The DSH version reported in the handshake: `DSH_CLIENT_VERSION` when set,
 * else the version of `@deepseek-ai/dsh`, or `'unknown'`. Never throws.
 */
export function resolveDshVersion(): string {
  const fromEnv = process.env.DSH_CLIENT_VERSION
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv
  const anchors: string[] = []
  const entry = process.argv[1]
  if (typeof entry === 'string' && entry !== '') {
    try {
      anchors.push(pathToFileURL(realpathSync(resolve(entry))).href)
    } catch {
    }
  }
  anchors.push(import.meta.url)
  for (const anchor of anchors) {
    try {
      const require = createRequire(anchor)
      const pkg = require('@deepseek-ai/dsh/package.json') as { version?: unknown }
      if (pkg !== null && typeof pkg === 'object' && typeof pkg.version === 'string') return pkg.version
    } catch {
    }
  }
  return 'unknown'
}

/**
 * Build the relay route handler mounted under {@link RELAY_PREFIX}.
 * Assembles the explicit runtime context, auth preflight middleware, and
 * domain-grouped declarative route table.
 */
export function createRelayHandler(options: RelayHandlerOptions): RelayHandler {
  const ctx = createRelayServerContext(options)
  const router = createRelayRouter(ctx, RELAY_PREFIX, [
    ...createControlRoutes(),
    ...createInvokeRoutes(),
    ...createHttpPluginRoutes(),
    ...createUploadSnapshotRoutes(),
    ...createStreamRoutes(),
  ])

  const handle: RelayHandler = async function handleRelay(req, res) {
    await router.dispatch(req, res)
  }
  handle.viewerCount = (sessionId: string): number => ctx.viewerCount(sessionId)
  handle.closeAll = (reason: string): void => ctx.closeAll(reason)
  return handle
}

export {
  SESSION_REFERENCE_URI,
  collectReferenceTexts,
  decodeSessionReferenceUri,
  encodeSessionReferenceUri,
  mapReferenceTexts,
} from './session-reference.js'
