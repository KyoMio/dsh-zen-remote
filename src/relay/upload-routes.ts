import type { IncomingMessage, ServerResponse } from 'node:http'
import { decideUploadQuery } from '../relay-access.js'
import {
  drainUpload,
  headerValue,
  PAYLOAD_TOO_LARGE,
  type RelaySubHandler,
} from './http-helpers.js'
import type { ActiveUplinkStream } from './runtime-state.js'

const MAX_UPLOADS_PER_DEVICE = 8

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
  const body = new ReadableStream<Uint8Array>({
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
        if (!req.complete) {
          try {
            controller.error(new Error('upload stream closed prematurely'))
          } catch {
          }
          return
        }
        try {
          controller.close()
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
  }, new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 }))
  return {
    body,
    received: () => received,
    tooLarge: () => tooLarge,
    detach: () => {
      res.off('close', onClientGone)
    },
  }
}

export interface UploadRoutesHandlerOptions {
  readonly prefix: string
  readonly uploadHttpPath: string
  readonly uploadCapBytes: number
  readonly drainDeadlineMs: number
  readonly drainSlackBytes: number
  readonly isAccessible: (sessionId: string) => boolean
  readonly getApiFetch?: () => ((request: Request) => Promise<Response>) | undefined
  readonly liveUplinkStreams: ReadonlyMap<string, ActiveUplinkStream>
  readonly readBody: (req: IncomingMessage, res: ServerResponse) => Promise<Record<string, unknown> | undefined>
  readonly sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

export function createUploadRoutesHandler(options: UploadRoutesHandlerOptions): RelaySubHandler {
  const {
    prefix,
    uploadHttpPath,
    uploadCapBytes,
    drainDeadlineMs,
    drainSlackBytes,
    isAccessible,
    getApiFetch,
    liveUplinkStreams,
    readBody,
    sendJson,
  } = options

  const uploadsByDevice = new Map<string, number>()

  async function handleUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (Number(req.headers['content-length']) > uploadCapBytes) {
      res.setHeader('Connection', 'close')
      sendJson(res, 413, PAYLOAD_TOO_LARGE)
      await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      return
    }
    const decision = decideUploadQuery(new URL(req.url ?? '/', 'http://dsh.internal').search, isAccessible)
    if (!decision.allow) {
      await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      sendJson(res, decision.reason === 'not-shared' ? 403 : 400, { ok: false, error: { code: decision.reason } })
      return
    }
    const dispatch = getApiFetch?.()
    if (dispatch === undefined) {
      await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      sendJson(res, 501, { ok: false, error: { code: 'unsupported' } })
      return
    }
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    if ((uploadsByDevice.get(device) ?? 0) >= MAX_UPLOADS_PER_DEVICE) {
      await drainUpload(req, 0, drainDeadlineMs, drainSlackBytes)
      sendJson(res, 429, { ok: false, error: { code: 'too-many-uploads' } })
      return
    }
    const hangUp = new AbortController()
    const pump = pumpUploadBody(req, res, uploadCapBytes, hangUp)
    let request: Request
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: pump.body,
        signal: hangUp.signal,
      }
      // `duplex: 'half'` is mandatory for a streaming request body; the
      // resolved RequestInit type hides the field (the DOM-vs-undici
      // conditional in @types/node), so the assignment carries its own
      // cast.
      ;(init as { duplex?: string }).duplex = 'half'
      request = new Request(`http://relay.local${uploadHttpPath}?${decision.query}`, init)
    } catch {
      sendJson(res, 502, { ok: false, error: { code: 'internal' } })
      return
    }
    uploadsByDevice.set(device, (uploadsByDevice.get(device) ?? 0) + 1)
    try {
      const upstream = await dispatch(request)
      const bodyText = await upstream.text()
      if (pump.tooLarge()) {
        res.setHeader('Connection', 'close')
        sendJson(res, 413, PAYLOAD_TOO_LARGE)
        await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes)
        return
      }
      const contentType = upstream.headers.get('content-type') ?? undefined
      sendJson(res, 200, {
        ok: true,
        value: { status: upstream.status, ...(contentType !== undefined ? { contentType } : {}), body: bodyText },
      })
    } catch {
      if (pump.tooLarge()) {
        res.setHeader('Connection', 'close')
        sendJson(res, 413, PAYLOAD_TOO_LARGE)
        await drainUpload(req, pump.received(), drainDeadlineMs, drainSlackBytes)
        return
      }
      sendJson(res, 502, { ok: false, error: { code: 'internal' } })
    } finally {
      pump.detach()
      const remaining = (uploadsByDevice.get(device) ?? 1) - 1
      if (remaining <= 0) uploadsByDevice.delete(device)
      else uploadsByDevice.set(device, remaining)
    }
  }

  async function handleStreamUplink(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req, res)
    if (body === undefined) return
    const streamId = body.streamId
    const seq = body.seq
    const items = body.items
    const end = body.end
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
      sendJson(res, 400, { ok: false, error: { code: 'bad-request' } })
      return
    }
    const device = headerValue(req, 'x-zen-remote-device') ?? ''
    const entry = liveUplinkStreams.get(streamId)
    if (entry === undefined || entry.device !== device) {
      sendJson(res, 404, { ok: false, error: { code: 'unknown-stream' } })
      return
    }
    if (!entry.sessionIds.every((id) => isAccessible(id))) {
      sendJson(res, 403, { ok: false, error: { code: 'not-shared' } })
      return
    }
    if (seq !== entry.nextSeq) {
      sendJson(res, 409, { ok: false, error: { code: 'out-of-order' } })
      return
    }
    entry.nextSeq += 1
    if (Array.isArray(items)) {
      for (const item of items) {
        const itemBytes = Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8')
        const status = entry.queue.push(item, itemBytes)
        if (status === 'after-end') {
          sendJson(res, 400, { ok: false, error: { code: 'uplink-after-end' } })
          return
        }
        if (status === 'overflow') {
          sendJson(res, 413, { ok: false, error: { code: 'uplink-overflow' } })
          return
        }
      }
    }
    if (end === true) entry.queue.end()
    sendJson(res, 200, { ok: true })
  }

  return function handleUploadRoutes(req, res, pathname): Promise<void> | false {
    if (req.method !== 'POST') return false
    if (pathname === `${prefix}/v1/upload`) return handleUpload(req, res)
    if (pathname === `${prefix}/v1/stream-uplink`) return handleStreamUplink(req, res)
    return false
  }
}
