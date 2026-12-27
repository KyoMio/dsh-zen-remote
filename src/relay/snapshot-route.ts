import type { IncomingMessage, ServerResponse } from 'node:http'
import { withPeer } from '../owner-peer.js'
import { isPlainObject } from '../plain-object.js'
import { decideStream } from '../relay-access.js'
import type { RelaySubHandler } from './control-routes.js'
import {
  evaluateKnownCursor,
  headerValue,
  isValidKnownCursor,
  type RelayGateway,
} from './http-helpers.js'

const MAX_SNAPSHOTS_PER_DEVICE = 2
const MAX_SNAPSHOTS_GLOBAL = 3

export interface SnapshotRouteHandlerOptions {
  readonly prefix: string
  readonly gateway: RelayGateway
  readonly openStreamKills: Set<() => void>
  readonly getServerClosedReason: () => string | null
  readonly isAccessible: (sessionId: string) => boolean
  readonly getPeer?: () => unknown
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
  readonly sendCompressedJson: (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    payload: unknown,
  ) => Promise<void>
}

function parseSnapshotRequest(
  body: Record<string, unknown>,
): { cleanRequest: Record<string, unknown>; knownCursor?: number } | null {
  const reqObj = isPlainObject(body.request) ? body.request : body
  let knownCursor: number | undefined
  if (body.knownCursor !== undefined) {
    if (!isValidKnownCursor(body.knownCursor)) return null
    knownCursor = body.knownCursor
  }
  const cleanRequest: Record<string, unknown> = {
    address: reqObj.address,
  }
  if (reqObj.maxMessages !== undefined) {
    if (typeof reqObj.maxMessages !== 'number' || !Number.isSafeInteger(reqObj.maxMessages) || reqObj.maxMessages < 1) {
      return null
    }
    cleanRequest.maxMessages = reqObj.maxMessages
  }
  if (reqObj.turnWindow !== undefined) {
    if (!isPlainObject(reqObj.turnWindow)) return null
    const tw: Record<string, unknown> = {}
    if (reqObj.turnWindow.minMessages !== undefined) {
      if (
        typeof reqObj.turnWindow.minMessages !== 'number' ||
        !Number.isSafeInteger(reqObj.turnWindow.minMessages) ||
        reqObj.turnWindow.minMessages < 0
      ) {
        return null
      }
      tw.minMessages = reqObj.turnWindow.minMessages
    }
    if (reqObj.turnWindow.minTurns !== undefined) {
      if (
        typeof reqObj.turnWindow.minTurns !== 'number' ||
        !Number.isSafeInteger(reqObj.turnWindow.minTurns) ||
        reqObj.turnWindow.minTurns < 0
      ) {
        return null
      }
      tw.minTurns = reqObj.turnWindow.minTurns
    }
    cleanRequest.turnWindow = tw
  }
  if (reqObj.assistantStream !== undefined) {
    if (typeof reqObj.assistantStream !== 'boolean') return null
    cleanRequest.assistantStream = reqObj.assistantStream
  } else {
    cleanRequest.assistantStream = true
  }
  return { cleanRequest, knownCursor }
}

export function createSnapshotRouteHandler(options: SnapshotRouteHandlerOptions): RelaySubHandler {
  const {
    prefix,
    gateway,
    openStreamKills,
    getServerClosedReason,
    isAccessible,
    getPeer,
    readBody,
    sendJson,
    sendCompressedJson,
  } = options

  const snapshotsByDevice = new Map<string, number>()
  let activeSnapshotsTotal = 0

  async function handleSnapshot(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return

    const parsed = parseSnapshotRequest(body)
    if (parsed === null) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }

    const { cleanRequest, knownCursor } = parsed
    const decision = decideStream('session', 'follow', { request: cleanRequest }, isAccessible)
    if (!decision.allow) {
      sendJson(
        res,
        decision.reason === 'not-shared' ? 403 : 400,
        { ok: false, error: { code: decision.reason === 'not-shared' ? 'not-shared' : 'bad-request' } },
      )
      return
    }

    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    if ((snapshotsByDevice.get(device) ?? 0) >= MAX_SNAPSHOTS_PER_DEVICE || activeSnapshotsTotal >= MAX_SNAPSHOTS_GLOBAL) {
      sendJson(res, 429, { ok: false, error: { code: 'too-many-snapshots' } })
      return
    }
    snapshotsByDevice.set(device, (snapshotsByDevice.get(device) ?? 0) + 1)
    activeSnapshotsTotal += 1

    const hangUp = new AbortController()
    const onClientGone = (): void => {
      if (!res.writableEnded) hangUp.abort()
    }
    res.on('close', onClientGone)
    res.on('error', onClientGone)
    const killSnapshot = (): void => {
      hangUp.abort()
    }
    openStreamKills.add(killSnapshot)

    let iterator: AsyncIterator<unknown> | undefined
    try {
      if (getServerClosedReason() !== null) {
        sendJson(res, 502, { ok: false, error: { code: 'internal' } })
        return
      }
      const iterable = await gateway.stream(
        withPeer(
          {
            namespace: 'session',
            method: 'follow',
            args: { request: cleanRequest },
            signal: hangUp.signal,
          },
          getPeer,
        ),
      )
      iterator = iterable[Symbol.asyncIterator]()
      const first = await iterator.next()
      await Promise.resolve(iterator.return?.()).catch(() => {})
      iterator = undefined

      if (hangUp.signal.aborted || res.writableEnded || res.destroyed) return
      if (getServerClosedReason() !== null) {
        sendJson(res, 502, { ok: false, error: { code: 'internal' } })
        return
      }
      if (!decision.sessionIds.every((id) => isAccessible(id))) {
        sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
        return
      }
      if (first.done || !isPlainObject(first.value) || first.value.type !== 'snapshot') {
        sendJson(res, 502, { ok: false, error: { code: 'internal' } })
        return
      }
      const evaluated = evaluateKnownCursor(first.value, knownCursor)
      const value = evaluated.mode === 'full' ? { mode: 'full', snapshot: evaluated.snapshot } : evaluated
      await sendCompressedJson(req, res, 200, { ok: true, value })
    } catch {
      if (!hangUp.signal.aborted && !res.writableEnded && !res.destroyed && !res.headersSent) {
        sendJson(res, 502, { ok: false, error: { code: 'internal' } })
      }
    } finally {
      if (iterator !== undefined) {
        await Promise.resolve(iterator.return?.()).catch(() => {})
      }
      openStreamKills.delete(killSnapshot)
      res.off('close', onClientGone)
      res.off('error', onClientGone)
      const remaining = (snapshotsByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) snapshotsByDevice.delete(device)
      else snapshotsByDevice.set(device, remaining)
      activeSnapshotsTotal = Math.max(0, activeSnapshotsTotal - 1)
    }
  }

  return function handleSnapshotRoute(req, res, pathname): Promise<void> | false {
    if (req.method !== 'POST' || pathname !== `${prefix}/v1/session-snapshot`) return false
    return handleSnapshot(req, res)
  }
}
