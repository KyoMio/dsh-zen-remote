//   - inject: [] — only the Cordis event bus (ctx.on), no hard service deps,
//     so 0811 strict injection can never block loading. The push_notify tool
//     and the system-prompt reinforcement are attached via ctx.inject() and
//     no-op when the host provides no such service.
export const name = 'dsh-zen-remote-push'
export const inject = []

import { defineTool } from '@deepseek-ai/dsh-tools'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readFileConfig, resolveConfig } from './lib/config.js'

// Notification language. The gateway resolves the same `lang` key to the
// requesting browser's Accept-Language when it is "auto"; a notification has
// no such reader signal, and the host process has no usable locale either
// (launchd starts it with no LANG — Intl reports en-US on a Chinese machine),
// so anything other than "en" here means Chinese. DSH_PUSH_LANG keeps
// precedence over the resolved `lang` field. Resolved at call time (not at
// import) so policy tests can flip the variable per call.
const resolveLang = (lang) => String(process.env.DSH_PUSH_LANG ?? lang ?? 'zh') === 'en' ? 'en' : 'zh'
const COPY = {
  zh: {
    lastTool: '最后执行了 {tool}',
    approvalTitle: 'DSH 等你授权',
    approvalBody: '{tool} 需要授权才能继续',
    approvalBodyPlain: '有操作需要授权才能继续',
    questionTitle: 'DSH 等你回答',
    questionBody: '智能体提了一个问题，正在等你回答',
    turnEndTitle: 'DSH 任务完成',
    turnEndBody: '智能体已完成当前回合',
    sessionPrefix: '来源会话：{name}'
  },
  en: {
    lastTool: 'Last executed: {tool}',
    approvalTitle: 'DSH needs your approval',
    approvalBody: '{tool} needs approval to continue',
    approvalBodyPlain: 'An action needs approval to continue',
    questionTitle: 'DSH is waiting for your answer',
    questionBody: 'The agent asked a question and is waiting for your answer',
    turnEndTitle: 'DSH task finished',
    turnEndBody: 'The agent finished the current turn',
    sessionPrefix: 'Session: {name}'
  }
}

// The model-facing tool of @deepseek-ai/dsh-tool-ask-user. Its `tool/call`
// session event is appended BEFORE dispatch (dsh-agent-loop appendToolCall),
// and the call then blocks in ctx.userQuestions.ask() until a human answers —
// so the call event IS the "a question is pending" signal.
const ASK_USER_TOOL = 'ask_user_question'

// @deepseek-ai/dsh-user-approval appends `approval/asked` before consulting
// the answerer chain and `approval/decided` after — so only an ask still
// undecided after this grace period is actually waiting on a human.
// The window used to be 1500ms on the assumption that "a policy-resolved or
// hook-answered request settles in the same tick". That held while every
// answerer was synchronous. A model-backed answerer (dsh-auto-approve and
// anything like it) takes seconds: measured 2.4s average, 3.4s worst on a
// small model, and more on a slower one. At 1500ms the timer won the race and
// pushed "waiting for your approval" for requests that were auto-approved a
// second later — the notification arrived, the prompt never did.
// 5000ms covers a machine answerer with margin while still reaching a phone
// promptly when a human really is needed. Raise it if your answerer is slower
// than that; the cost of a longer window is only that genuine prompts notify
// later. Not part of the T12 config table: DSH_PUSH_APPROVAL_GRACE_MS and the
// legacy `pushApprovalGraceMs` file key keep working as before, read per
// apply() so tests can shrink the window.
function approvalPendingMs(fileConfig) {
  const raw = Number(process.env.DSH_PUSH_APPROVAL_GRACE_MS ?? fileConfig.pushApprovalGraceMs ?? 5000)
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000
}

function resolveGatewayPort(fallbackPort) {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const meta = JSON.parse(readFileSync(join(home, 'lan-gate-runtime.json'), 'utf8'))
    const p = meta && Number(meta.port)
    if (!Number.isInteger(p) || p < 1 || p > 65535) return fallbackPort
    if (typeof meta.pid === 'number' && Number.isInteger(meta.pid) && meta.pid > 0) {
      try {
        process.kill(meta.pid, 0)
      } catch (e) {
        if (!e || e.code !== 'EPERM') return fallbackPort
      }
    }
    return p
  } catch {
    return fallbackPort
  }
}

function pushTargetUrl(sessionId) {
  return typeof sessionId === 'string' && sessionId !== ''
    ? '/?session=' + encodeURIComponent(sessionId)
    : '/'
}

function pushEventTag(kind, sessionId) {
  const safeKind = String(kind || 'turn-end').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24) || 'turn-end'
  const safeSession = typeof sessionId === 'string' && sessionId !== ''
    ? sessionId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48)
    : ''
  return safeSession ? `dsh-${safeKind}-${safeSession}` : `dsh-${safeKind}`
}

async function sendPush(title, body, gatewayPort, meta) {
  const livePort = resolveGatewayPort(gatewayPort)
  const payload = { title, body: body || '' }
  if (meta && typeof meta === 'object') {
    if (typeof meta.sessionId === 'string' && meta.sessionId !== '') payload.sessionId = meta.sessionId
    if (typeof meta.url === 'string' && meta.url.startsWith('/')) payload.url = meta.url
    if (typeof meta.tag === 'string' && meta.tag !== '') payload.tag = meta.tag
  }
  const res = await fetch(`http://127.0.0.1:${livePort}/pwa/push/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
  if (!res.ok) throw new Error(`push send failed: HTTP ${res.status}`)
  return res.json()
}

const SUMMARY_MAX = 120
const clip = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, SUMMARY_MAX)

// Session-title cap for the push body's prefix line (P55-1): a session title
// is a one-line context hint on a lock screen, not the whole story — shorter
// than the summary cap on purpose. clipTitle shares clip's whitespace
// collapsing but keeps its own bound.
const SESSION_TITLE_MAX = 40
const clipTitle = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, SESSION_TITLE_MAX)

function titleFromProjections(ctx, session) {
  try {
    const projections = ctx && ctx.reflect && typeof ctx.reflect.get === 'function'
      ? ctx.reflect.get('sessionProjections')
      : undefined
    if (!projections || !session) return { hit: false, title: '' }
    const readValues = (proj) => (proj && proj.values && typeof proj.values === 'object' ? proj.values : undefined)
    let values = typeof projections.cachedSnapshot === 'function'
      ? readValues(projections.cachedSnapshot(session, ['title']))
      : undefined
    if (!values || !Object.prototype.hasOwnProperty.call(values, 'title')) {
      values = typeof projections.snapshot === 'function'
        ? readValues(projections.snapshot(session, ['title']))
        : undefined
    }
    if (!values || !Object.prototype.hasOwnProperty.call(values, 'title')) {
      return { hit: false, title: '' }
    }
    return {
      hit: true,
      title: typeof values.title === 'string' ? clipTitle(values.title) : ''
    }
  } catch {
    return { hit: false, title: '' }
  }
}

// The display name of a session, from its append-only event log: the LAST
// `session/title` event, whitespace-collapsed and clipped. Blank titles are
// skipped (an older named one still answers); garbage in, '' out.
export function sessionTitle(events) {
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && ev.type === 'session/title' && ev.data && typeof ev.data.title === 'string') {
      const clipped = clipTitle(ev.data.title)
      if (clipped !== '') return clipped
    }
  }
  return ''
}

// Model-facing TEXT of one assistant message: `type: 'text'` blocks only.
// Reasoning arrives as `{ type: 'reasoning', text }` blocks on the very same
// message (@deepseek-ai/dsh-llm ContentBlockMap) — taking every part that
// happens to own a `.text` is what made DSH_PUSH_SUMMARY quote the model's
// thinking instead of its answer.
export function assistantText(message) {
  const c = message && message.content !== undefined ? message.content : message
  if (typeof c === 'string') return clip(c)
  if (!Array.isArray(c)) return ''
  const parts = []
  for (const p of c) {
    if (typeof p === 'string') parts.push(p)
    else if (p && p.type === 'text' && typeof p.text === 'string') parts.push(p.text)
  }
  return clip(parts.join(' '))
}

// Summary of the closing turn, from the session's append-only event log:
// the LAST assistant message that produced real text, or — when the whole
// turn was tool work with no prose — the last tool name. Never thinking text.
// lang is the resolved language ('en' | 'zh'); omitted (tests, ad-hoc calls)
// it falls back to DSH_PUSH_LANG, then Chinese.
export function turnSummary(events, turn, lang) {
  const copy = COPY[resolveLang(lang)]
  if (!Array.isArray(events)) return ''
  let lastTool = ''
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (!ev || !ev.data) continue
    if (turn !== undefined && ev.data.turn !== undefined && ev.data.turn !== turn) break
    if (ev.type === 'assistant/message') {
      const text = assistantText(ev.data.message)
      if (text) return text
    } else if (!lastTool && ev.type === 'tool/call' && typeof ev.data.name === 'string') {
      lastTool = ev.data.name
    }
  }
  return lastTool ? copy.lastTool.replace('{tool}', lastTool) : ''
}

export function pendingQuestionText(rawArguments) {
  try {
    const q = JSON.parse(String(rawArguments)).questions
    return Array.isArray(q) && q[0] && typeof q[0].question === 'string' ? clip(q[0].question) : ''
  } catch { return '' }
}

/**
 * Session event log, read compatibly across both DSH versions: 0.1.1 exposes
 * `session.events` as an array getter; 0.1.2 replaced it with the
 * `session.snapshotEvents()` method. When neither is available, return [] so
 * turnSummary walks its own "not an array → ''" path.
 * @param session - the session object, possibly undefined.
 * @returns the event array.
 */
export function sessionEvents(session) {
  if (session && Array.isArray(session.events)) return session.events
  if (session && typeof session.snapshotEvents === 'function') {
    // ponytail: snapshotEvents() with no argument copies the WHOLE event log
    // on every call. That is acceptable here — this branch only runs when
    // includeSummary is on (off by default) and at most once per turn end. Slicing would need the turn's start seq, and the
    // agent/turn-stopping payload carries none: its emitter (0.1.2
    // dsh-agent-loop) sends only `{ turn, signal }` plus the injected
    // `agent` — a turn NUMBER, not an event-log seq, and the two are not the
    // same thing. If a future payload adds a start seq, pass it as fromSeq.
    return session.snapshotEvents()
  }
  return []
}

const skip = (reason) => ({ shouldNotify: false, title: '', body: '', reason })

/**
 * The whole notification policy, as one pure function.
 *
 * @param {object} input
 *   kind            'turn-end' | 'approval' | 'question'
 *   now             current epoch ms
 *   lastSent        epoch ms of the previous push (0 for none)
 *   delegationDepth session header's delegationDepth (undefined = top level)
 *   summary         already-extracted turn summary  ('turn-end')
 *   toolName        tool awaiting approval          ('approval')
 *   question        pending question text           ('question')
 *   sessionName     source session's display title  (all kinds, P55-1)
 * @param {object} cfg { turnEndEnabled, debounceMs, includeSummary, lang,
 *   pushEnabled, includeSessionName }
 *   lang is the resolved notification language ('en' | 'zh'); when absent
 *   (policy tests build their own cfg) DSH_PUSH_LANG decides, else Chinese.
 *   pushEnabled absent reads as true (legacy cfg objects stay valid);
 *   includeSessionName absent reads as off.
 * @returns {{shouldNotify: boolean, title: string, body: string, reason: string}}
 */
export function decideNotification(input, cfg) {
  if (cfg && cfg.pushEnabled === false) return skip('push-disabled')
  const copy = COPY[resolveLang(cfg.lang)]
  const debounced = (input.now - input.lastSent) < cfg.debounceMs

  const withSessionName = (coreBody) => {
    if (cfg && cfg.includeSessionName === true && typeof input.sessionName === 'string') {
      const name = clipTitle(input.sessionName)
      if (name !== '') return `${copy.sessionPrefix.replace('{name}', name)}\n${coreBody}`
    }
    return coreBody
  }

  switch (input.kind) {
    case 'approval':
      return {
        shouldNotify: true,
        title: copy.approvalTitle,
        body: withSessionName(input.toolName ? copy.approvalBody.replace('{tool}', input.toolName) : copy.approvalBodyPlain),
        reason: 'approval-pending'
      }
    case 'question':
      return {
        shouldNotify: true,
        title: copy.questionTitle,
        body: withSessionName((cfg.includeSummary && input.question) || copy.questionBody),
        reason: 'question-pending'
      }

    case 'turn-end':
      if (!cfg.turnEndEnabled) return skip('turn-end-disabled')
      if ((input.delegationDepth ?? 0) !== 0) return skip('subagent')
      if (debounced) return skip('debounced')
      return {
        shouldNotify: true,
        title: copy.turnEndTitle,
        body: withSessionName((cfg.includeSummary !== false ? input.summary : '') || copy.turnEndBody),
        reason: 'turn-end'
      }

    default:
      return skip('unknown-kind')
  }
}

export const PUSH_NOTIFY_GUIDANCE =
  'Notify the user when: (1) they asked to be told once something is finished or a result is ready; ' +
  '(2) you cannot go on without them — a question that needs answering, an operation that needs ' +
  'authorization, a call only they can make; (3) something happened they almost certainly want to know ' +
  'immediately — the task failed, or you hit a blocker you cannot route around. ' +
  'Do NOT call this for: an ordinary end of turn, progress or status reports, intermediate milestones, ' +
  'or anything you can keep making headway on by yourself. Finishing a turn is not by itself a reason ' +
  'to buzz someone\'s phone.'

const PUSH_NOTIFY_DESCRIPTION =
  'Push a notification to the user\'s phone lock screen via the DSH mobile PWA. ' +
  PUSH_NOTIFY_GUIDANCE +
  ' Pushes are throttled (at most 1 per 60 seconds in this session, 20 total per hour across all sessions) ' +
  'specifically to keep them meaningful; calling it too often gets it silently dropped instead of sent. ' +
  '`title` must be a short, complete sentence that fits on one lock-screen line; `body` is optional extra ' +
  'detail shown when the notification is expanded. Delivery is end-to-end encrypted (aes128gcm) — the push ' +
  'provider (FCM/APNs/Mozilla) only ever sees ciphertext, and the only exposure is the phone\'s own lock ' +
  'screen / notification center. Sends to every device the user has paired and subscribed; returns how many ' +
  'actually received it, or throttled:true if the rate limit dropped the call before sending.'

export const PUSH_NOTIFY_SECTION =
  'Reaching the user away from the screen: this deployment can push to the user\'s phone lock screen ' +
  'with the `push_notify` tool. ' + PUSH_NOTIFY_GUIDANCE +
  ' The harness already pushes on its own whenever a tool is waiting for authorization or an ' +
  '`ask_user_question` is unanswered, so you never need `push_notify` for those two.'

const PUSH_TOOL_SESSION_WINDOW_MS = 60_000
const PUSH_TOOL_GLOBAL_WINDOW_MS = 60 * 60_000
const PUSH_TOOL_GLOBAL_MAX = 20

function registerPushTool(ctx, gate, pushToolEnabled, gatewayPort, onPushTelemetry) {
  if (!pushToolEnabled) {
    console.log('[dsh-zen-remote-push] push_notify disabled (DSH_PUSH_TOOL=0 / pushTool:false)')
    return
  }
  // ctx.inject, NOT ctx.get: the tools service may be provided by a plugin
  // that loads AFTER this one, and get() reads the registry at call time —
  // measured live 2026-08-17: get() came back empty and the tool was never
  // registered. inject() defers the callback until the service exists (the
  // same pattern vision-toolkit uses for webServer) and still degrades
  // gracefully: hosts without a tools service simply never fire it.
  ctx.inject(['tools'], (toolsCtx) => registerPushToolWith(toolsCtx, toolsCtx.tools, gate, gatewayPort, onPushTelemetry))

  ctx.inject(['systemPrompt'], (promptCtx) => {
    if (!promptCtx.systemPrompt) return
    try {
      promptCtx.systemPrompt.section({ name: 'dsh-zen-remote-push', order: 150, text: PUSH_NOTIFY_SECTION })
      console.log('[dsh-zen-remote-push] notification guidance added to the system prompt')
    } catch (e) {
      console.warn(`[dsh-zen-remote-push] cannot register prompt section: ${String(e && e.message || e)}`)
    }
  })
}

function registerPushToolWith(ctx, tools, gate, gatewayPort, onPushTelemetry) {
  if (!tools) {
    console.log('[dsh-zen-remote-push] "tools" service not present — push_notify not registered')
    return
  }

  const lastSentBySession = new Map()
  let globalSends = []

  const isThrottled = (sessionId, now) => {
    const last = lastSentBySession.get(sessionId)
    if (last !== undefined && now - last < PUSH_TOOL_SESSION_WINDOW_MS) return true
    globalSends = globalSends.filter((t) => now - t < PUSH_TOOL_GLOBAL_WINDOW_MS)
    return globalSends.length >= PUSH_TOOL_GLOBAL_MAX
  }
  const reserve = (sessionId, now) => {
    lastSentBySession.set(sessionId, now)
    globalSends.push(now)
  }

  ctx.effect(() => tools.register(defineTool({
    name: 'push_notify',
    description: PUSH_NOTIFY_DESCRIPTION,
    parameters: {
      title: {
        type: 'string',
        required: true,
        description: 'Short, complete-sentence notification title that fits on one lock-screen line (roughly 40-60 characters). This is the only part guaranteed visible without expanding the notification.'
      },
      body: {
        type: 'string',
        description: 'Optional extra detail shown below the title once the notification is expanded. Omit for a title-only push.'
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          delivered: {
            type: 'integer',
            required: true,
            description: 'Number of subscribed devices that actually received the push. 0 if nothing is subscribed, delivery failed, or the call was throttled.'
          },
          throttled: {
            type: 'boolean',
            description: 'Present and true only when the rate limiter dropped the call instead of sending it.'
          }
        }
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.throttled
          ? 'push_notify: not sent — rate limit hit (max 1 per 60s per session, 20/hour total).'
          : `push_notify: delivered to ${value.delivered} device(s).`
      }]
    },
    execute: async (args, exec) => {
      exec.signal.throwIfAborted()
      if (exec.agent === undefined) throw new Error('push_notify requires an initiating agent')
      const sessionId = exec.agent.session.id
      const now = Date.now()
      if (isThrottled(sessionId, now)) return { delivered: 0, throttled: true }
      reserve(sessionId, now)
      gate.arm(now)
      try {
        const result = await sendPush(args.title, args.body, gatewayPort, {
          sessionId,
          url: pushTargetUrl(sessionId),
          tag: pushEventTag('tool', sessionId)
        })
        const delivered = (result && typeof result.sent === 'number') ? result.sent : 0
        if (onPushTelemetry) {
          try { onPushTelemetry({ ok: true, sent: delivered }) } catch {}
        }
        return { delivered }
      } catch (e) {
        if (onPushTelemetry) {
          try { onPushTelemetry({ ok: false }) } catch {}
        }
        console.warn(`[dsh-zen-remote-push] push_notify send failed: ${String(e && e.message || e)}`)
        return { delivered: 0 }
      }
    }
  })))
  console.log('[dsh-zen-remote-push] push_notify tool registered')
}

export function apply(ctx, config) {
  const onPushTelemetry = typeof config?.onPushTelemetry === 'function' ? config.onPushTelemetry : undefined
  const values = resolveConfig(config ?? {}, readFileConfig(), process.env).values
  const pushEnabled = values.pushEnabled !== false
  if (!pushEnabled) {
    console.log('[dsh-zen-remote-push] notifications disabled (DSH_PUSH_ENABLED=0 / pushEnabled:false)')
    return
  }
  const gatewayPort = Number(values.port ?? 3088)
  const events = String(values.pushEvents ?? 'agent/turn-stopping').split(',').map((s) => s.trim()).filter(Boolean)
  const lang = resolveLang(values.lang)
  const graceMs = approvalPendingMs(readFileConfig())
  const cfg = {
    turnEndEnabled: values.pushTurnEnd === true,
    debounceMs: Number(values.pushDebounceMs ?? 15000),
    includeSummary: values.pushSummary === true,
    pushEnabled: true,
    includeSessionName: values.pushSessionName === true,
    lang
  }

  const MAX_TITLE_CACHE = 500
  const titlesBySession = new Map()
  const cacheSessionTitle = (sessionId, title) => {
    if (!sessionId || typeof title !== 'string') return
    if (titlesBySession.has(sessionId)) titlesBySession.delete(sessionId)
    else if (titlesBySession.size >= MAX_TITLE_CACHE) {
      const oldest = titlesBySession.keys().next().value
      if (oldest !== undefined) titlesBySession.delete(oldest)
    }
    titlesBySession.set(sessionId, title)
  }
  const resolveSessionName = (session, preloadedEvents) => {
    if (!cfg.includeSessionName || !session) return ''
    if (session.id && titlesBySession.has(session.id)) {
      return titlesBySession.get(session.id) ?? ''
    }
    const fromProj = titleFromProjections(ctx, session)
    if (fromProj.hit) {
      if (session.id) cacheSessionTitle(session.id, fromProj.title)
      return fromProj.title
    }
    const evs = Array.isArray(preloadedEvents) ? preloadedEvents : sessionEvents(session)
    const extracted = sessionTitle(evs)
    if (session.id) cacheSessionTitle(session.id, extracted)
    return extracted
  }

  let lastSent = 0
  const gate = {
    decide(input) {
      const decision = decideNotification({ ...input, now: Date.now(), lastSent }, cfg)
      if (decision.shouldNotify) lastSent = Date.now()
      return decision
    },
    arm(now) { lastSent = now }
  }
  const fire = (input) => {
    const decision = gate.decide(input)
    if (decision.shouldNotify) {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
      const meta = {
        sessionId,
        url: pushTargetUrl(sessionId),
        tag: pushEventTag(input.kind, sessionId)
      }
      sendPush(decision.title, decision.body, gatewayPort, meta).then(
        (result) => {
          if (onPushTelemetry) {
            try { onPushTelemetry({ ok: true, sent: (result && typeof result.sent === 'number') ? result.sent : 0 }) } catch {}
          }
        },
        () => {
          if (onPushTelemetry) {
            try { onPushTelemetry({ ok: false }) } catch {}
          }
        },
      )
    }
    return decision
  }

  const onTurnEnd = (payload) => {
    if (!cfg.turnEndEnabled) return
    const session = payload && payload.agent && payload.agent.session
    const header = session && session.header
    // An ABSENT delegationDepth on a PRESENT header means top level, and the
    // decision function reads it that way. A missing header is a different
    // thing entirely — "could not tell whose turn this was" — and passing its
    // undefined through would be read as top level too, failing OPEN and
    // letting subagent turn ends back in. Turn-end is the low-value leg, so
    // when the session cannot be identified, stay quiet.
    if (!header) return
    if ((header.delegationDepth ?? 0) !== 0) return
    if (Date.now() - lastSent < cfg.debounceMs) return
    const evs = cfg.includeSummary ? sessionEvents(session) : undefined
    fire({
      kind: 'turn-end',
      sessionId: typeof session.id === 'string' ? session.id : '',
      delegationDepth: header.delegationDepth,
      summary: cfg.includeSummary ? turnSummary(evs, payload && payload.turn, lang) : '',
      sessionName: resolveSessionName(session, evs)
    })
  }
  for (const event of events) {
    try {
      ctx.on(event, onTurnEnd)
    } catch (e) {
      console.warn(`[dsh-zen-remote-push] cannot listen on "${event}": ${String(e && e.message || e)}`)
    }
  }

  // `session/event` is the post-commit append feed for EVERY session, subagent
  // children included — those notify through here, they just never notify on
  // turn end.
  const armed = new Map()
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      for (const t of armed.values()) clearTimeout(t)
      armed.clear()
    })
  }
  try {
    ctx.on('session/event', (_session, event) => {
      if (!event || !event.data) return
      if (event.type === 'session/title' && typeof event.data.title === 'string' && _session && _session.id) {
        const clipped = clipTitle(event.data.title)
        if (clipped !== '') cacheSessionTitle(_session.id, clipped)
      }
      if (event.type === 'approval/asked') {
        const id = event.data.id
        const prev = armed.get(id)
        if (prev !== undefined) clearTimeout(prev)
        const toolName = event.data.toolName
        const timer = setTimeout(() => {
          armed.delete(id)
          fire({
            kind: 'approval',
            sessionId: _session && typeof _session.id === 'string' ? _session.id : '',
            toolName,
            sessionName: resolveSessionName(_session)
          })
        }, graceMs)
        if (typeof timer.unref === 'function') timer.unref()
        armed.set(id, timer)
      } else if (event.type === 'approval/decided') {
        const timer = armed.get(event.data.id)
        if (timer !== undefined) { clearTimeout(timer); armed.delete(event.data.id) }
      } else if (event.type === 'tool/call' && event.data.name === ASK_USER_TOOL) {
        fire({
          kind: 'question',
          sessionId: _session && typeof _session.id === 'string' ? _session.id : '',
          question: pendingQuestionText(event.data.arguments),
          sessionName: resolveSessionName(_session)
        })
      }
    })
  } catch (e) {
    console.warn(`[dsh-zen-remote-push] cannot listen on "session/event": ${String(e && e.message || e)}`)
  }

  console.log(`[dsh-zen-remote-push] approval/question notifications on (approval grace ${graceMs}ms); turn-end (${events.join(', ')}) ${cfg.turnEndEnabled ? 'on' : 'off — set DSH_PUSH_TURN_END=1 to enable'}`)

  registerPushTool(ctx, gate, values.pushTool !== false, gatewayPort, onPushTelemetry)
}
