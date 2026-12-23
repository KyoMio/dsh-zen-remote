import { isPlainObject } from '../plain-object.js'
import { decideInvoke } from '../relay-access.js'
import { referencedSessionIds } from './http-utils.js'

export interface InvokeAclContext {
  readonly isAccessible: (sessionId: string) => boolean
  readonly sharedCount: () => number
  readonly allowRemoteEnvironments: () => boolean
  readonly hasRewind: () => boolean
}

export type InvokePreAclDecision =
  | { kind: 'allow'; normalizedArgs?: Record<string, unknown> }
  | { kind: 'deny'; status: number; code: string }
  | { kind: 'short-circuit'; status: number; body: Record<string, unknown> }
  | { kind: 'require-job-ownership'; sessionId: string; jobId: string }
  | { kind: 'require-workspace'; workspaceId: string; revalidateInvoke: boolean; sanitizeCreateRequest: boolean }

export type InvokeRewindPostDecision =
  | { kind: 'allow'; createdSessionId: string }
  | { kind: 'deny'; status: number; code: string }

export type InvokeRewindErrorDecision =
  | { kind: 'passthrough' }
  | { kind: 'deny'; status: number; code: string }

function stringField(record: unknown, key: string): string | undefined {
  if (!isPlainObject(record)) return undefined
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Pure ACL evaluator for `/v1/invoke` special rules that run after
 * `decideInvoke` and before forwarding to the host gateway.
 */
export function evaluateInvokePreAcl(
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  acl: InvokeAclContext,
): InvokePreAclDecision {
  if (namespace === 'job' && method === 'kill') {
    const request = args.request
    const jobId = stringField(request, 'jobId')
    const sessionId = stringField(request, 'sessionId')
    if (jobId === undefined || sessionId === undefined) {
      return { kind: 'deny', status: 403, code: 'forbidden' }
    }
    return { kind: 'require-job-ownership', sessionId, jobId }
  }

  if (namespace === 'agentPresets' && (method === 'list' || method === 'read')) {
    if (acl.sharedCount() === 0) {
      if (method === 'list') {
        return { kind: 'short-circuit', status: 200, body: { ok: true, value: { presets: [] } } }
      }
      return { kind: 'deny', status: 403, code: 'not-shared' }
    }
  }

  if (namespace === 'environmentOption' || namespace === 'execHostOption') {
    if (!acl.allowRemoteEnvironments()) {
      return { kind: 'deny', status: 403, code: 'forbidden-method' }
    }
    if (method === 'listDirectories' && acl.sharedCount() === 0) {
      return { kind: 'deny', status: 403, code: 'not-shared' }
    }
  }

  if (namespace === 'workspace' && method === 'insertSessionBefore') {
    const workspaceId = stringField(args.request, 'workspaceId')
    if (workspaceId === undefined) {
      return { kind: 'deny', status: 403, code: 'workspace/not-found' }
    }
    return { kind: 'require-workspace', workspaceId, revalidateInvoke: true, sanitizeCreateRequest: false }
  }

  if (namespace === 'session' && method === 'create') {
    const workspaceId = stringField(args.request, 'workspaceId')
    if (workspaceId === undefined) {
      return { kind: 'deny', status: 403, code: 'workspace/not-found' }
    }
    return { kind: 'require-workspace', workspaceId, revalidateInvoke: false, sanitizeCreateRequest: true }
  }

  if (namespace === 'rewind' && method === 'rewind' && !acl.hasRewind()) {
    return { kind: 'short-circuit', status: 200, body: { ok: false, error: { code: 'gateway/invocation-unavailable' } } }
  }

  if (referencedSessionIds(namespace, method, args).some((id) => !acl.isAccessible(id))) {
    return { kind: 'deny', status: 403, code: 'not-shared' }
  }

  return { kind: 'allow' }
}

/**
 * Secondary check for injectable `dsh-session:` references after async probes
 * (such as job ownership or workspace existence) complete.
 */
export function evaluateInvokeReferences(
  namespace: string,
  method: string,
  args: Record<string, unknown>,
  isAccessible: (sessionId: string) => boolean,
): { allow: true } | { allow: false; status: number; code: string } {
  if (referencedSessionIds(namespace, method, args).some((id) => !isAccessible(id))) {
    return { allow: false, status: 403, code: 'not-shared' }
  }
  return { allow: true }
}

export function sanitizeSessionCreateRequest(
  workspaceId: string,
  request: unknown,
): Record<string, unknown> {
  return {
    workspaceId,
    ...(isPlainObject(request) && typeof request.agentPreset === 'string' ? { agentPreset: request.agentPreset } : {}),
  }
}

export function evaluateInvokePostRewindAcl(
  args: Record<string, unknown>,
  value: unknown,
  unsharedDuringRewind: ReadonlySet<string> | undefined,
  isAccessible: (sessionId: string) => boolean,
): InvokeRewindPostDecision {
  if (!decideInvoke('rewind', 'rewind', args, isAccessible).allow) {
    return { kind: 'deny', status: 403, code: 'not-shared' }
  }
  const created =
    isPlainObject(value) && typeof value.newSessionId === 'string' && value.newSessionId !== ''
      ? value.newSessionId
      : undefined
  if (created === undefined) {
    return { kind: 'deny', status: 200, code: 'gateway/internal' }
  }
  if (unsharedDuringRewind?.has(created)) {
    return { kind: 'deny', status: 403, code: 'not-shared' }
  }
  return { kind: 'allow', createdSessionId: created }
}

export function evaluateInvokeRewindErrorAcl(
  args: Record<string, unknown>,
  errorEnvelope: { ok: false; error: Record<string, unknown> },
  unsharedDuringRewind: ReadonlySet<string> | undefined,
  isAccessible: (sessionId: string) => boolean,
): InvokeRewindErrorDecision {
  if (!decideInvoke('rewind', 'rewind', args, isAccessible).allow) {
    return { kind: 'deny', status: 403, code: 'not-shared' }
  }
  if (errorEnvelope.error.code !== 'session/workspace-attach-failed') {
    return { kind: 'passthrough' }
  }
  const partialChild =
    isPlainObject(errorEnvelope.error.details) &&
    typeof errorEnvelope.error.details.sessionId === 'string' &&
    errorEnvelope.error.details.sessionId !== ''
      ? errorEnvelope.error.details.sessionId
      : undefined
  if (partialChild !== undefined && unsharedDuringRewind?.has(partialChild)) {
    return { kind: 'deny', status: 403, code: 'not-shared' }
  }
  if (partialChild === undefined || !isAccessible(partialChild)) {
    return { kind: 'deny', status: 200, code: 'gateway/internal' }
  }
  return { kind: 'passthrough' }
}
