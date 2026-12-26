// Compat: type re-homing + a structural session-row mirror.
// Most of src/client used to `import type { … } from
// '@deepseek-ai/dsh-client-runtime/client'`, a package DSH 0.1.2 removed.
// Type-only imports vanish at runtime, so each moved type just needs a new
// home; keeping those homes here concentrates every import-path swap in one
// file, and a future upstream rename touches only this file again.
// The one type that cannot be imported from either version is the session
// row: 0.1.1 declares `SessionSummary` in dsh-client-runtime, 0.1.2 in
// dsh-api-session-controller, and the two field sets differ (0.1.2 dropped
// `agentPreset` and `pendingInteraction`). Mirroring the handful of fields
// this plugin actually reads as a structural type (the same trick
// dsh-plugin-subscriptions' upstream compat.ts uses for RpcResult) lets rows
// from both versions assign in, instead of picking one version's type and
// breaking the other.
import type { Context } from '@deepseek-ai/cordis'
// Canonical homes for the two branded ids are the packages' `./types`
// subpaths. This tsconfig still resolves with node10 `moduleResolution:
// "node"`, which ignores package.json `exports` — the subpath only resolves
// because tsconfig.client.json maps it through `paths` to the exact .d.ts
// files; keep those two entries in sync if either package moves.
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'

/**
 * Browser-half cordis context. 0.1.1's `dsh-client-runtime` exported
 * `ClientContext` as the bare `Context` type (lib/types/client/index.d.ts:55);
 * 0.1.2 has no such alias. Re-declared here under the same name so the
 * dozen files that used it only change their import path, not the
 * identifier.
 */
export type ClientContext = Context

/** Session id. Both versions ship it in `@deepseek-ai/dsh-session/types`; re-exported to collect import points. */
export type { SessionId }

/** Workspace id. 0.1.2 lives in `@deepseek-ai/dsh-workspace/types`. */
export type { WorkspaceId }

export interface MobileSessionRow {
  id: SessionId
  title?: string
  displayTitle: string
  cwd?: string
  parentId?: SessionId
  // dsh 0.2.3-alpha.4 widened the durable origin vocabulary to 'subagent' | 'side',
  // and 0.3.0-alpha.1 adds 'rewind' (forked continuation of a retracted turn).
  // The only consumer read is the subagent filter in MobileHome, which compares
  // against 'subagent' either way, so widening the mirror type is safe on every channel.
  origin?: 'subagent' | 'side' | 'rewind'
  running: boolean
  completed?: boolean
  blank: boolean
  updatedAt: number
  /**
   * 0.1.7 的本地引用计数（retainedBy.mainView > 0 即「主视图正打开这个
   * 会话」）。0.1.5 的 SessionListState.current 删掉了，主视图会话从行上
   * 派生——与官方 uiSession.publishMain 同款读法（见 {@link mainSessionIdOf}）。
   */
  retainedBy?: Readonly<{ mainView?: number }>
  /** 宿主投影值；本插件只读 sessionStats.turns，读的地方自己 cast。 */
  projectionValues?: unknown
}

/**
 * 0.1.5 的 `SessionListState.current` 在 0.1.7 删除；主视图会话改为从目录
 * 行派生：被 mainView 来源 retain 的那一行。这正是官方 uiSession
 * publishMain 的挑选方式（client/ui-session index.ts：先看当前绑定是否
 * mainView，否则全表找第一条 mainView retain），本插件读同一条事实。
 * @param byId - 会话目录表（useSessions 的 byId）。
 * @returns 主视图会话 id；没有主视图会话时 undefined。
 */
export function mainSessionIdOf(byId: Readonly<Record<string, MobileSessionRow>>): SessionId | undefined {
  for (const row of Object.values(byId)) {
    if ((row.retainedBy?.mainView ?? 0) > 0) return row.id
  }
  return undefined
}

/**
 * 子代理目录条目的本地镜像（0.1.7 `subagentCatalog` projection 的元素）。
 * 0.1.5 的「按父会话的子代理快照」字段删除；目录改经
 * `projectionsBySession[parentId].values.subagentCatalog` 显式读，条目只
 * 镜像本插件读到的字段（id；运行态按官方派生式从状态表/目录行取，见
 * MobileSessionHeader.tsx）。
 */
export interface SubagentCatalogEntryLike {
  readonly id: SessionId
  readonly mode: 'one-shot' | 'continuable' | 'unknown'
  readonly label?: string
}

/** 0.1.7 job roster 行的本地镜像：本插件只读 status。 */
export interface JobRowLike {
  readonly status: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
}

/**
 * `ctx.jobs` 服务的本地最小接口（0.1.7 `dsh-api-job-controller` 的 client
 * 面）。0.1.5 的「按会话的任务快照」字段删除；任务列表改由 job roster 服务给出，
 * 官方 JobListAction 用同一条路（hooks.jobs + watchRows）。
 */
export interface JobsLike {
  /** Rosters and observations snapshot: `{ rows: Record<sessionId, JobRow[]> }`. */
  readonly state: {
    getSnapshot(): { readonly rows: Readonly<Record<string, readonly JobRowLike[]>> }
    subscribe(listener: () => void): () => void
  }
  /** Keep one session's roster stream open while a viewer is mounted (ref-counted). */
  watchRows(sessionId: SessionId): () => void
}

/**
 * 渲染器把 inject 工厂里 `hooks.jobs`（{@link JobsLike.state} 形状的
 * observable）包装成的标准 hook prop（官方 ui-jobs 同款约定：`jobs` →
 * `useJobs`）。可选：服务缺席（懒查失败）时组件收不到它，任务计数隐藏。
 */
export type UseJobs =
  <S>(sel: (snapshot: { readonly rows: Readonly<Record<string, readonly JobRowLike[]>> }) => S, eq?: (a: S, b: S) => boolean) => S

/** Structural mirror of `ctx.sessions.binding(id)?.session.rename(title)`. */
export type RenameResult = Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly error: { readonly message: string } }
>

/** Optional pending-interaction selector hook when provided by the host slot runtime. */
export type UsePendingInteractions =
  <S>(sel: (m: ReadonlyMap<SessionId, unknown>) => S, eq?: (a: S, b: S) => boolean) => S

/** Minimal structural mirror of `dsh-client-connection`'s connection state. */
export type ConnectionStateLike = 'connected' | 'disconnected' | 'connecting'

/** Optional `ctx.connection` handle resolved lazily when provided by the host. */
export interface ConnectionLike {
  readonly state: {
    getSnapshot(): ConnectionStateLike | undefined
    subscribe(listener: () => void): () => void
  }
  reconnect?(): void
}

/** Slot-injected selector hook matching `hooks: { connectionState }` -> `useConnectionState`. */
export type UseConnectionState =
  <S>(sel: (state: ConnectionStateLike | undefined) => S, eq?: (a: S, b: S) => boolean) => S
