export interface SidebarRewriteContext {
  virtualize(id: string): string
  isVirtual(value: unknown): boolean
}

type SidebarInnerRewrite = (value: unknown, ctx: SidebarRewriteContext) => unknown

/** 剥 `{ok:true, value}` 信封 → 改写 value → 包回去；无信封原样改写。
 *  `writeOk`（lib/index.js:889）给每个 /sidebar/api 成功响应都包了这层。 */
function rewriteEnveloped(body: unknown, inner: SidebarInnerRewrite, ctx: SidebarRewriteContext): unknown {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>
    if (record.ok === true && record.value !== null && typeof record.value === 'object' && !Array.isArray(record.value)) {
      return { ...record, value: inner(record.value, ctx) }
    }
  }
  return inner(body, ctx)
}

export interface SidebarMethodSpec {
  sessionField?: 'sessionId' | 'rootSessionId' | 'childId'
  kind: 'read' | 'write'
  local?: true
  rewrite?: (body: unknown, ctx: SidebarRewriteContext) => unknown
}

const forward = (kind: 'read' | 'write', sessionField: 'sessionId' | 'rootSessionId' | 'childId' = 'sessionId'): SidebarMethodSpec => ({ kind, sessionField })

export const SIDEBAR_METHODS: Readonly<Record<string, SidebarMethodSpec>> = {
  'session.phase': forward('read'),
  'session.cwd': {
    kind: 'read',
    sessionField: 'sessionId',
    rewrite: (body, ctx) => rewriteEnveloped(body, (v) => rewriteTopLevel(v, 'sessionId', ctx), ctx),
  },

  'fs.tree': forward('read'),
  'fs.trees': forward('read'),
  'fs.search': forward('read'),
  'fs.read': forward('read'),
  'fs.readPage': forward('read'),
  'fs.write': forward('write'),
  'fs.rename': forward('write'),
  'fs.mkdir': forward('write'),
  'fs.createFile': forward('write'),
  'fs.remove': forward('write'),

  'git.worktrees': forward('read'),
  'git.status': forward('read'),
  'git.diff': forward('read'),
  'git.diff-head': forward('read'),
  'git.branch': forward('read'),
  'git.log': forward('read'),
  // 0.28.0-alpha.0：只读拓扑提交图（lib/index.js:8626），sessionId 定位，响应无会话 id。
  'git.graph': forward('read'),
  'git.history': forward('read'),
  'git.commit-diff': forward('read'),
  'git.show': forward('read'),
  'git.blame': forward('read'),
  'git.stage': forward('write'),
  'git.unstage': forward('write'),
  'git.commit': forward('write'),
  'git.push': forward('write'),
  'git.pull': forward('write'),
  'git.checkout': forward('write'),
  'git.discard': forward('write'),
  'git.revert': forward('write'),
  'git.cherry-pick': forward('write'),
  // 提交信息生成：消耗主服务端的模型额度（产品决定：跟随会话，接）。
  'git.suggest-message': forward('write'),
  'git.commit-model': forward('read'),
  'git.models': forward('read'),

  'changes.ops': forward('read'),

  'subagents.live': {
    kind: 'read',
    sessionField: 'rootSessionId',
    // 响应的 live 映射以会话 id 为键（lib/index.js:4513）。
    rewrite: (body, ctx) => rewriteEnveloped(body, rewriteLiveKeys, ctx),
  },
  'workflows.list': {
    kind: 'read',
    sessionField: 'rootSessionId',
    // 每行的 originSessionId（4666）与 members[].childId（4686）。
    rewrite: (body, ctx) => rewriteEnveloped(body, rewriteWorkflowsBody, ctx),
  },
  'teams.taskCreate': forward('write', 'rootSessionId'),
  'teams.taskUpdate': forward('write', 'rootSessionId'),

  'archive.build': forward('write'),
  'archive.status': forward('read'),

  'settings.get': { kind: 'read', local: true },
  'settings.update': { kind: 'write', local: true },

  // 会话是虚拟 id」拒绝；这里登记是让方法比对认识它）。请求体不带会话
  // 字段（client.js:9383-9392 只发 action/path/url）。
  'open.external': { kind: 'write', sessionField: 'sessionId' },

  // PB-13 起转发：sidechat 的子会话带 `meta.parentSession = 调用会话 id`
  // （lib/index.js:5012），zen-remote 的共享按祖先链判定，所以侧聊线程
  // 自动继承父会话的共享——闭环是 start 的响应 childId 换成虚拟 id，
  // 浏览器拿它发后续调用时经体定位回本适配器，服务端按继承校验放行。
  'sidechat.start': {
    kind: 'write',
    sessionField: 'sessionId',
    // 响应 `{ childId }`（lib/index.js:5050，外面还有 writeOk 信封）——
    // 服务端真实 id 换虚拟。
    rewrite: (body, ctx) => rewriteEnveloped(body, (v) => rewriteTopLevel(v, 'childId', ctx), ctx),
  },
  'sidechat.prompt': forward('write', 'childId'),
  'sidechat.cancel': forward('write', 'childId'),
  'sidechat.dispose': forward('write', 'childId'),
  'sidechat.info': forward('read', 'childId'),
  'sidechat.events': forward('read', 'childId'),
  'sidechat.dequeue': forward('write', 'childId'),
  'sidechat.models': { kind: 'read', local: true },
  'sidechat.model': forward('write', 'childId'),
}

export const SIDEBAR_API_PREFIX = '/sidebar/api/'

/** 从请求 pathname 取出 API 方法名（`/sidebar/api/fs.tree` → `fs.tree`）。 */
export function sidebarMethodNameOf(pathname: string): string | undefined {
  if (!pathname.startsWith(SIDEBAR_API_PREFIX)) return undefined
  const name = pathname.slice(SIDEBAR_API_PREFIX.length)
  if (name === '' || name.includes('/')) return undefined
  return name
}

function rewriteTopLevel(body: unknown, field: string, ctx: SidebarRewriteContext): unknown {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return body
  const record = body as Record<string, unknown>
  const value = record[field]
  if (typeof value !== 'string' || value === '' || ctx.isVirtual(value)) return body
  return { ...record, [field]: ctx.virtualize(value) }
}

function rewriteLiveKeys(value: unknown, ctx: SidebarRewriteContext): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const live = (value as Record<string, unknown>).live
  if (live === null || typeof live !== 'object' || Array.isArray(live)) return value
  const rewritten: Record<string, unknown> = {}
  for (const [id, view] of Object.entries(live as Record<string, unknown>)) {
    rewritten[ctx.isVirtual(id) ? id : ctx.virtualize(id)] = view
  }
  return { ...(value as Record<string, unknown>), live: rewritten }
}

function rewriteWorkflowsBody(value: unknown, ctx: SidebarRewriteContext): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const runs = (value as Record<string, unknown>).runs
  if (!Array.isArray(runs)) return value
  return {
    ...(value as Record<string, unknown>),
    runs: runs.map((run) => rewriteWorkflowRun(run, ctx)),
  }
}

function rewriteWorkflowRun(run: unknown, ctx: SidebarRewriteContext): unknown {
  if (run === null || typeof run !== 'object' || Array.isArray(run)) return run
  const record = run as Record<string, unknown>
  const rewritten: Record<string, unknown> = { ...record }
  const origin = record.originSessionId
  if (typeof origin === 'string' && origin !== '' && !ctx.isVirtual(origin)) rewritten.originSessionId = ctx.virtualize(origin)
  if (Array.isArray(record.phases)) {
    rewritten.phases = record.phases.map((phase) => {
      if (phase === null || typeof phase !== 'object' || Array.isArray(phase)) return phase
      const phaseRecord = phase as Record<string, unknown>
      if (!Array.isArray(phaseRecord.members)) return phase
      return {
        ...phaseRecord,
        members: phaseRecord.members.map((member) => {
          if (member === null || typeof member !== 'object' || Array.isArray(member)) return member
          const memberRecord = member as Record<string, unknown>
          const childId = memberRecord.childId
          if (typeof childId !== 'string' || childId === '' || ctx.isVirtual(childId)) return member
          return { ...memberRecord, childId: ctx.virtualize(childId) }
        }),
      }
    })
  }
  return rewritten
}
