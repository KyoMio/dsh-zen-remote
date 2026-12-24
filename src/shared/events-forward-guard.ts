import { isPlainObject } from '../plain-object.js'

/** Non-empty string — matches client face remote event identifier validation. */
export function isEventId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

export interface ForwardableWaterfallFrame extends Record<string, unknown> {
  type: 'waterfall'
  event: string
  eventId: string
  agentId: string
  request: Record<string, unknown>
}

export interface ForwardableCancelFrame extends Record<string, unknown> {
  type: 'cancel'
  eventId: string
}

export interface ForwardableSessionEmit {
  sessionId: string
  buildFrame: () => { type: 'emit'; event: string; args: unknown[] }
  buildVirtualFrame: (virtualize: (id: string) => string) => { type: 'emit'; event: string; args: unknown[] }
}

export function isForwardableWaterfall(frame: Record<string, unknown>): frame is ForwardableWaterfallFrame {
  return (
    Reflect.ownKeys(frame).length === 5 &&
    ['type', 'event', 'eventId', 'agentId', 'request'].every((key) => Object.hasOwn(frame, key)) &&
    isEventId(frame.event) &&
    isEventId(frame.eventId) &&
    isEventId(frame.agentId) &&
    isPlainObject(frame.request) &&
    !Object.hasOwn(frame.request, 'agent') &&
    !Object.hasOwn(frame.request, 'signal')
  )
}

export function isForwardableCancel(frame: Record<string, unknown>): frame is ForwardableCancelFrame {
  return (
    Reflect.ownKeys(frame).length === 2 &&
    Object.hasOwn(frame, 'type') &&
    Object.hasOwn(frame, 'eventId') &&
    isEventId(frame.eventId)
  )
}

export function parseForwardableSessionEmit(frame: Record<string, unknown>): ForwardableSessionEmit | null {
  if (
    Reflect.ownKeys(frame).length !== 3 ||
    !['type', 'event', 'args'].every((key) => Object.hasOwn(frame, key)) ||
    !Array.isArray(frame.args)
  ) {
    return null
  }
  const event = frame.event
  const args = frame.args
  if (event === 'goal/activation-changed') {
    if (args.length !== 1 || !isPlainObject(args[0])) return null
    const payload = args[0]
    const sessionId = payload.sessionId
    if (!isEventId(sessionId)) return null
    const keys = Reflect.ownKeys(payload)
    const hasGoal = Object.hasOwn(payload, 'goal')
    if (keys.length !== (hasGoal ? 2 : 1)) return null
    if (hasGoal && !isPlainObject(payload.goal)) return null
    const goal = hasGoal ? { ...(payload.goal as Record<string, unknown>) } : undefined
    return {
      sessionId,
      buildFrame: () => ({
        type: 'emit',
        event,
        args: [hasGoal ? { sessionId, goal } : { sessionId }],
      }),
      buildVirtualFrame: (virtualize) => ({
        type: 'emit',
        event,
        args: [hasGoal ? { sessionId: virtualize(sessionId), goal } : { sessionId: virtualize(sessionId) }],
      }),
    }
  }
  if (args.length !== 2 || !isEventId(args[0])) return null
  const sessionId = args[0]
  const value = args[1]
  const valid =
    event === 'api-session/status'
      ? typeof value === 'boolean'
      : event === 'api-session/activity'
        ? typeof value === 'number' && Number.isFinite(value)
        : event === 'api-session/error'
          ? typeof value === 'string'
          : event === 'agent-preset/selected'
            ? isEventId(value)
            : false
  if (!valid || typeof event !== 'string') return null
  return {
    sessionId,
    buildFrame: () => ({ type: 'emit', event, args: [sessionId, value] }),
    buildVirtualFrame: (virtualize) => ({
      type: 'emit',
      event,
      args: [
        virtualize(sessionId),
        event === 'agent-preset/selected' ? virtualize(value as string) : value,
      ],
    }),
  }
}
