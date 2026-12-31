import type { IncomingMessage, ServerResponse } from 'node:http'
import { responseJson } from '../http.js'
import type { TelemetryClient } from '../telemetry/client.js'
import {
  HEX_16_RE,
  TELEMETRY_DURATION_BUCKETS,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_ROLES,
  TELEMETRY_SETUP_OUTCOMES,
  TELEMETRY_SETUP_PATHS,
  TELEMETRY_SETUP_STAGES,
  TELEMETRY_SUBSYSTEMS,
  TELEMETRY_SURFACES,
  type TelemetryDailyCounters,
  type TelemetryDurationBucket,
  type TelemetryErrorCode,
  type TelemetryRole,
  type TelemetrySetupOutcome,
  type TelemetrySetupPath,
  type TelemetrySetupStage,
  type TelemetrySubsystem,
  type TelemetrySurface,
} from '../telemetry/schema.js'
import {
  CLIENT_TELEMETRY_ACK_ROUTE,
  CLIENT_TELEMETRY_PREVIEW_ROUTE,
  CLIENT_TELEMETRY_STEP_ROUTE,
} from './constants.js'
import { readJsonBody, requireMethod, requireSameOriginPost, respondNotFound } from './http-helpers.js'

export interface TelemetryRoutesContext {
  readonly telemetry?: TelemetryClient | undefined
}

const TELEMETRY_COUNTER_KEYS: ReadonlySet<keyof TelemetryDailyCounters> = new Set([
  'mobileVisits',
  'shareImageExports',
  'remoteUploads',
  'pushesSent',
  'cliSetupRuns',
  'cliStatusRuns',
])

function isAllowedEnum<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
}

export function isTelemetryRoute(route: string): boolean {
  return (
    route === CLIENT_TELEMETRY_PREVIEW_ROUTE
    || route === CLIENT_TELEMETRY_ACK_ROUTE
    || route === CLIENT_TELEMETRY_STEP_ROUTE
  )
}

async function handleTelemetryAck(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  telemetry: TelemetryClient,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  if (typeof body.enabled !== 'boolean') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`enabled` boolean is required' } })
    return
  }
  if (body.disclosed !== undefined && typeof body.disclosed !== 'boolean') {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: '`disclosed` must be a boolean' } })
    return
  }
  const persist = body.persist === false ? false : true
  const disclosed = body.disclosed === true
  const result = await telemetry.ack({ enabled: body.enabled, persist, disclosed })
  if (!result.persisted || !result.applied) {
    responseJson(res, 500, {
      ok: false,
      error: { code: 'telemetry-persist-failed', message: 'Failed to persist telemetry setting' },
      data: result,
    })
    return
  }
  responseJson(res, 200, result)
}

async function handleTelemetryStep(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  telemetry: TelemetryClient,
): Promise<void> {
  requireSameOriginPost(req, res, method)
  const body = await readJsonBody(req)
  if (body.kind === 'counter') {
    const counter = body.counter
    if (typeof counter !== 'string' || !TELEMETRY_COUNTER_KEYS.has(counter as keyof TelemetryDailyCounters)) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter' } })
      return
    }
    const deltaRaw = body.delta === undefined ? 1 : body.delta
    if (typeof deltaRaw !== 'number' || !Number.isInteger(deltaRaw) || deltaRaw < 1 || deltaRaw > 100) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry counter delta' } })
      return
    }
    telemetry.incrementCounter(counter as keyof TelemetryDailyCounters, deltaRaw)
    responseJson(res, 200, { ok: true })
    return
  }
  if (body.kind === 'error') {
    if (
      !isAllowedEnum(body.subsystem, TELEMETRY_SUBSYSTEMS)
      || !isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)
    ) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry error event' } })
      return
    }
    let httpStatus: number | undefined
    if (body.httpStatus !== undefined) {
      if (typeof body.httpStatus !== 'number' || !Number.isInteger(body.httpStatus) || body.httpStatus < 100 || body.httpStatus > 599) {
        responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid httpStatus' } })
        return
      }
      httpStatus = body.httpStatus
    }
    telemetry.recordError({
      subsystem: body.subsystem as TelemetrySubsystem,
      errorCode: body.errorCode as TelemetryErrorCode,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    })
    responseJson(res, 200, { ok: true })
    return
  }
  if (
    typeof body.flowId !== 'string'
    || !HEX_16_RE.test(body.flowId)
    || !isAllowedEnum(body.surface, TELEMETRY_SURFACES)
    || !isAllowedEnum(body.path, TELEMETRY_SETUP_PATHS)
    || !isAllowedEnum(body.stage, TELEMETRY_SETUP_STAGES)
    || !isAllowedEnum(body.outcome, TELEMETRY_SETUP_OUTCOMES)
  ) {
    responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry setup step' } })
    return
  }
  let role: TelemetryRole | undefined
  if (body.role !== undefined) {
    if (!isAllowedEnum(body.role, TELEMETRY_ROLES)) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry role' } })
      return
    }
    role = body.role
  }
  let errorCode: TelemetryErrorCode | undefined
  if (body.errorCode !== undefined) {
    if (!isAllowedEnum(body.errorCode, TELEMETRY_ERROR_CODES)) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry errorCode' } })
      return
    }
    errorCode = body.errorCode
  }
  let durationBucket: TelemetryDurationBucket | undefined
  if (body.durationBucket !== undefined) {
    if (!isAllowedEnum(body.durationBucket, TELEMETRY_DURATION_BUCKETS)) {
      responseJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'Invalid telemetry durationBucket' } })
      return
    }
    durationBucket = body.durationBucket
  }
  telemetry.recordSetupStep({
    flowId: body.flowId,
    surface: body.surface as TelemetrySurface,
    ...(role !== undefined ? { role } : {}),
    path: body.path as TelemetrySetupPath,
    stage: body.stage as TelemetrySetupStage,
    outcome: body.outcome as TelemetrySetupOutcome,
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(durationBucket !== undefined ? { durationBucket } : {}),
  })
  responseJson(res, 200, { ok: true })
}

export async function handleTelemetryRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: string,
  method: string,
  ctx: TelemetryRoutesContext,
): Promise<boolean> {
  if (!isTelemetryRoute(route)) return false
  const telemetry = ctx.telemetry
  if (telemetry === undefined) {
    respondNotFound(res)
    return true
  }
  if (route === CLIENT_TELEMETRY_PREVIEW_ROUTE) {
    requireMethod(res, method, 'GET')
    responseJson(res, 200, telemetry.preview())
    return true
  }
  if (route === CLIENT_TELEMETRY_ACK_ROUTE) {
    await handleTelemetryAck(req, res, method, telemetry)
    return true
  }
  await handleTelemetryStep(req, res, method, telemetry)
  return true
}
