import type { IncomingMessage, ServerResponse } from 'node:http'
import { withPeer } from '../owner-peer.js'
import { decideStream, decideUploadQuery } from '../relay-access.js'
import { isPlainObject } from '../plain-object.js'
import {
  MAX_SNAPSHOTS_GLOBAL,
  MAX_SNAPSHOTS_PER_DEVICE,
  MAX_UPLOADS_PER_DEVICE,
  acquireDeviceSlot,
  releaseDeviceSlot,
} from './context.js'
import {
  PAYLOAD_TOO_LARGE,
  drainUpload,
  evaluateKnownCursor,
  isValidKnownCursor,
  readBodyOrRespond,
  responseCompressedJson,
  responseJson,
} from './http-utils.js'
import type { RelayRequestContext, RelayRoute } from './router.js'

export const UPLOAD_HTTP_PATH = '/api/session/uploadFileBinary'

interface PumpedUploadBody {
  body: ReadableStream<Uint8Array>
  received: () => number
  tooLarge: () => boolean
  detach: () => void
}

function pumpUploadBody(
  req: IncomingMessage,
  res: ServerResponse,
  cap: number,
  hangUp: AbortController,
): PumpedUploadBody {
  let received = 0
  let tooLarge = false
  let ended = false
  const onClientGone = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  const body = new ReadableStream<Uint8Array>(
    {
      start: (controller) => {
        req.pause()
        req.on('data', (chunk: Buffer) => {
          if (tooLarge) return
          received += chunk.byteLength
          if (received > cap) {
            tooLarge = true
            req.pause()
            hangUp.abort()
            try {
              controller.error(new Error('payload-too-large'))
            } catch {
            }
            return
          }
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            req.destroy()
            return
          }
          if (controller.desiredSize !== null && controller.desiredSize <= 0) req.pause()
        })
        req.on('end', () => {
          ended = true
          if (tooLarge) return
          try {
            controller.close()
          } catch {
          }
        })
        req.on('error', () => {
          if (tooLarge) return
          try {
            controller.error(new Error('upload stream failed'))
          } catch {
          }
        })
        req.on('close', () => {
          if (tooLarge || ended) return
          try {
            if (!req.complete) controller.error(new Error('upload stream closed prematurely'))
            else controller.close()
          } catch {
          }
        })
      },
      pull: () => {
        req.resume()
      },
      cancel: () => {
        req.pause()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }),
  )
  return {
    body,
    received: () => received,
    tooLarge: () => tooLarge,
    detach: () => res.off('close', onClientGone),
  }
}

export async function handleUpload(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  if (Number(req.headers['content-length']) > ctx.uploadCapBytes) {
    res.setHeader('Connection', 'close')
    responseJson(res, 413, PAYLOAD_TOO_LARGE)
    await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    return
  }
  const decision = decideUploadQuery(new URL(req.url ?? '/', 'http://dsh.internal').search, ctx.isAccessible)
  if (!decision.allow) {
    await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    responseJson(res, decision.reason === 'not-shared' ? 403 : 400, { ok: false, error: { code: decision.reason } })
    return
  }
  const dispatch = ctx.options.getApiFetch?.()
  if (dispatch === undefined) {
    await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    responseJson(res, 501, { ok: false, error: { code: 'unsupported' } })
    return
  }
  if (!acquireDeviceSlot(ctx.uploadsByDevice, device, MAX_UPLOADS_PER_DEVICE)) {
    await drainUpload(req, 0, ctx.drainDeadlineMs, ctx.drainSlackBytes)
    responseJson(res, 429, { ok: false, error: { code: 'too-many-uploads' } })
    return
  }
  const hangUp = new AbortController()
  const pump = pumpUploadBody(req, res, ctx.uploadCapBytes, hangUp)
  let syntheticReq: Request
  try {
    const init: RequestInit = {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: pump.body,
      signal: hangUp.signal,
    }
    ;(init as { duplex?: string }).duplex = 'half'
    syntheticReq = new Request(`http://relay.local${UPLOAD_HTTP_PATH}?${decision.query}`, init)
  } catch {
    pump.detach()
    releaseDeviceSlot(ctx.uploadsByDevice, device)
    responseJson(res, 502, { ok: false, error: { code: 'internal' } })
    return
  }
  try {
    const upstream = await dispatch(syntheticReq)
    const bodyText = await upstream.text()
    if (pump.tooLarge()) {
      res.setHeader('Connection', 'close')
      responseJson(res, 413, PAYLOAD_TOO_LARGE)
      await drainUpload(req, pump.received(), ctx.drainDeadlineMs, ctx.drainSlackBytes)
      return
    }
    const contentType = upstream.headers.get('content-type') ?? undefined
    responseJson(res, 200, {
      ok: true,
      value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
    })
  } catch {
    if (pump.tooLarge()) {
      res.setHeader('Connection', 'close')
      responseJson(res, 413, PAYLOAD_TOO_LARGE)
      await drainUpload(req, pump.received(), ctx.drainDeadlineMs, ctx.drainSlackBytes)
      return
    }
    responseJson(res, 502, { ok: false, error: { code: 'internal' } })
  } finally {
    pump.detach()
    releaseDeviceSlot(ctx.uploadsByDevice, device)
  }
}

export async function handleStreamUplink(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  const { streamId, seq, items, end } = body
  if (
    typeof streamId !== 'string' ||
    streamId === '' ||
    typeof seq !== 'number' ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    (items !== undefined && !Array.isArray(items)) ||
    (end !== undefined && typeof end !== 'boolean') ||
    !((Array.isArray(items) && items.length > 0) || end === true)
  ) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const entry = ctx.liveUplinkStreams.get(streamId)
  if (entry === undefined || entry.device !== device) {
    responseJson(res, 404, { ok: false, error: { code: 'unknown-stream' } })
    return
  }
  if (!entry.sessionIds.every((id) => ctx.isAccessible(id))) {
    responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
    return
  }
  if (seq !== entry.nextSeq) {
    responseJson(res, 409, { ok: false, error: { code: 'out-of-order' } })
    return
  }
  entry.nextSeq += 1
  if (Array.isArray(items)) {
    for (const item of items) {
      const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8')
      const status = entry.queue.push(item, itemBytes)
      if (status === 'after-end') {
        responseJson(res, 400, { ok: false, error: { code: 'uplink-after-end' } })
        return
      }
      if (status === 'overflow') {
        responseJson(res, 413, { ok: false, error: { code: 'uplink-overflow' } })
        return
      }
    }
  }
  if (end === true) entry.queue.end()
  responseJson(res, 200, { ok: true })
}

function parseSnapshotRequest(
  body: Record<string, unknown>,
): { cleanRequest: Record<string, unknown>; knownCursor: number | undefined } | null {
  const reqObj = isPlainObject(body.request) ? body.request : body
  let knownCursor: number | undefined
  if (body.knownCursor !== undefined) {
    if (!isValidKnownCursor(body.knownCursor)) return null
    knownCursor = body.knownCursor
  }
  const cleanRequest: Record<string, unknown> = { address: reqObj.address }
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
      const minMessages = reqObj.turnWindow.minMessages
      if (typeof minMessages !== 'number' || !Number.isSafeInteger(minMessages) || minMessages < 0) return null
      tw.minMessages = minMessages
    }
    if (reqObj.turnWindow.minTurns !== undefined) {
      const minTurns = reqObj.turnWindow.minTurns
      if (typeof minTurns !== 'number' || !Number.isSafeInteger(minTurns) || minTurns < 0) return null
      tw.minTurns = minTurns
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

export async function handleSessionSnapshot(request: RelayRequestContext): Promise<void> {
  const { req, res, device, ctx } = request
  const body = await readBodyOrRespond(req, res)
  if (body === undefined) return
  const parsed = parseSnapshotRequest(body)
  if (parsed === null) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request' } })
    return
  }
  const decision = decideStream('session', 'follow', { request: parsed.cleanRequest }, ctx.isAccessible)
  if (!decision.allow) {
    responseJson(res, decision.reason === 'not-shared' ? 403 : 400, {
      ok: false,
      error: { code: decision.reason === 'not-shared' ? 'not-shared' : 'bad-request' },
    })
    return
  }
  if (
    (ctx.snapshotsByDevice.get(device) ?? 0) >= MAX_SNAPSHOTS_PER_DEVICE ||
    ctx.activeSnapshotsTotal >= MAX_SNAPSHOTS_GLOBAL
  ) {
    responseJson(res, 429, { ok: false, error: { code: 'too-many-snapshots' } })
    return
  }
  ctx.snapshotsByDevice.set(device, (ctx.snapshotsByDevice.get(device) ?? 0) + 1)
  ctx.activeSnapshotsTotal += 1

  const hangUp = new AbortController()
  const onClientGone = (): void => {
    if (!res.writableEnded) hangUp.abort()
  }
  res.on('close', onClientGone)
  res.on('error', onClientGone)
  const killSnapshot = (): void => hangUp.abort()
  ctx.openStreamKills.add(killSnapshot)

  let iterator: AsyncIterator<unknown> | undefined
  try {
    if (ctx.serverClosedReason !== null) {
      responseJson(res, 502, { ok: false, error: { code: 'internal' } })
      return
    }
    const iterable = await ctx.gateway.stream(
      withPeer(
        { namespace: 'session', method: 'follow', args: { request: parsed.cleanRequest }, signal: hangUp.signal },
        ctx.options.getPeer,
      ),
    )
    iterator = iterable[Symbol.asyncIterator]()
    const first = await iterator.next()
    await Promise.resolve(iterator.return?.()).catch(() => {})
    iterator = undefined

    if (hangUp.signal.aborted || res.writableEnded || res.destroyed) return
    if (ctx.serverClosedReason !== null) {
      responseJson(res, 502, { ok: false, error: { code: 'internal' } })
      return
    }
    if (!decision.sessionIds.every((id) => ctx.isAccessible(id))) {
      responseJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return
    }
    if (first.done || !isPlainObject(first.value) || first.value.type !== 'snapshot') {
      responseJson(res, 502, { ok: false, error: { code: 'internal' } })
      return
    }
    const evaluated = evaluateKnownCursor(first.value, parsed.knownCursor)
    const value = evaluated.mode === 'full' ? { mode: 'full', snapshot: evaluated.snapshot } : evaluated
    await responseCompressedJson(req, res, 200, { ok: true, value })
  } catch {
    if (!hangUp.signal.aborted && !res.writableEnded && !res.destroyed && !res.headersSent) {
      responseJson(res, 502, { ok: false, error: { code: 'internal' } })
    }
  } finally {
    if (iterator !== undefined) {
      await Promise.resolve(iterator.return?.()).catch(() => {})
    }
    ctx.openStreamKills.delete(killSnapshot)
    res.off('close', onClientGone)
    res.off('error', onClientGone)
    releaseDeviceSlot(ctx.snapshotsByDevice, device)
    ctx.activeSnapshotsTotal = Math.max(0, ctx.activeSnapshotsTotal - 1)
  }
}

export function createUploadSnapshotRoutes(): readonly RelayRoute[] {
  return [
    { method: 'POST', path: '/v1/upload', handler: handleUpload },
    { method: 'POST', path: '/v1/stream-uplink', handler: handleStreamUplink },
    { method: 'POST', path: '/v1/session-snapshot', handler: handleSessionSnapshot },
  ]
}
