import type { ReactNode } from 'react'
import type { SessionId } from './compat/types.ts'
import type { ClientContext } from './compat/types.ts'
import { getSharesStore } from '../client-data/shares.ts'
import type { SharesStore } from '../client-data/shares.ts'
import { CLIENT_CONFIG_ROUTE, savedRowRole, settingsRoleOf } from '../client-data/settings-form.ts'
import type { ClientConfigBody } from '../client-data/settings-form.ts'
import { NS } from './locales.ts'
import { REMOTE_SHARE_CSS } from './remote-share-css.ts'
import { SETTINGS_ENTRY_ID } from './settings/register-settings.ts'
import type { RemoteHeaderIconProps } from './RemoteHeaderIcon.tsx'
import type { RemoteShareMenuProps } from './RemoteShareMenu.tsx'

/** The `[open, setOpen]` pair the workspace Menu hands every row entry. */
export type SessionMenuOpenState = readonly [boolean, (open: boolean) => void]

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.workspaces.session.menu.item': {
      kind: 'list'
      scope: 'root'
      owner: { sessionId: SessionId, displayTitle: string }
      hookContext: SessionMenuOpenState
      inject: { hooks: { menuOpenState: (context: unknown) => () => SessionMenuOpenState } }
    }
  }
}

/** The header icon component (a .tsx factory result; parameter for Node). */
export type RemoteHeaderIconComponent = (props: RemoteHeaderIconProps) => ReactNode
/** The menu-item component (a .tsx factory result; parameter for Node). */
export type RemoteShareMenuComponent = (props: RemoteShareMenuProps) => ReactNode

let probeAnswer: 'host' | 'client' | 'peer' | undefined
let probeInFlight: Promise<'host' | 'client' | 'peer' | undefined> | undefined
let probeGeneration = 0
export function probeClientConfigRole(refetch = false): Promise<'host' | 'client' | 'peer' | undefined> {
  if (!refetch) {
    if (probeAnswer !== undefined) return Promise.resolve(probeAnswer)
    if (probeInFlight !== undefined) return probeInFlight
  } else {
    probeAnswer = undefined
  }
  const generation = ++probeGeneration
  const req = fetch(CLIENT_CONFIG_ROUTE)
    .then((res) => (res.ok ? res.json() as Promise<ClientConfigBody> : undefined))
    .then((body) => {
      const answer: 'host' | 'client' | 'peer' | undefined =
        body === undefined ? undefined : body.role === 'client' ? 'client' : body.role === 'peer' ? 'peer' : 'host'
      if (generation === probeGeneration && answer !== undefined) {
        probeAnswer = answer
      }
      return answer
    })
    .catch(() => undefined)
    .finally(() => {
      if (probeInFlight === req) probeInFlight = undefined
    })
  probeInFlight = req
  return req
}

/** How one probe is issued — the real route reader, or the check/test
 * double. `refetch` mirrors {@link probeClientConfigRole}: true drops any
 * cached answer and asks again. */
export type ClientConfigProbe = (refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>

export interface WireSharesRoleOptions {
  /** Called once a definite verdict was applied (the no-configForms
   * fallback checks this before trusting its own probe). */
  onVerdict?: () => void
  /** The probe to consult while the row document is silent. Defaults to
   * the real client-config reader; tests inject a controllable double so
   * they never depend on module-level probe state. */
  probe?: ClientConfigProbe
}

/**
 * Wire a shares store's role off one configForms scope: the saved row role
 * wins (settingsRoleOf), while the row is silent the client-config probe
 * fills the gap, and every scope update re-decides. Verdicts of
 * `'unknown'` — snapshot still loading, probe pending or FAILED — leave
 * the store untouched: nothing polls and nothing renders (never a guessed
 * host). A scope STATUS change (loading→ready, a mirror resync) drops the
 * probe answer and probes again, the same two signals the settings page's
 * probe effect re-runs on.
 * @param scope - the plugin row's shared configuration form scope.
 * @param store - the shares store whose role this wiring drives.
 * @param options - verdict callback and probe injection.
 * @returns disposer releasing the scope subscription.
 */
export function wireSharesRole(
  scope: {
    getSnapshot(): { status: 'loading' | 'ready' | 'unavailable', value?: unknown, user?: unknown }
    subscribe(listener: () => void): () => void
  },
  store: Pick<SharesStore, 'setRole'>,
  options: WireSharesRoleOptions = {},
): () => void {
  const { onVerdict, probe = probeClientConfigRole } = options
  let probed: 'host' | 'client' | 'peer' | undefined
  let lastStatus: 'loading' | 'ready' | 'unavailable' | undefined
  let probing = false
  const evaluate = (fromProbe: boolean): void => {
    const snap = scope.getSnapshot()
    const statusChanged = lastStatus !== undefined && snap.status !== lastStatus
    lastStatus = snap.status
    if (statusChanged) probed = undefined
    const rowRole = savedRowRole(snap)
    if (!fromProbe && snap.status !== 'loading' && rowRole === undefined && !probing) {
      probing = true
      void probe(statusChanged).then((answer) => {
        probing = false
        if (answer === undefined) return
        probed = answer
        evaluate(true)
      })
    }
    const verdict = settingsRoleOf(snap.status, snap, probed)
    if (verdict === 'unknown') return
    onVerdict?.()
    store.setRole(verdict === 'client' ? 'client' : 'host')
  }
  const apply = (): void => { evaluate(false) }
  apply()
  return scope.subscribe(apply)
}

/**
 * Register the stylesheet and the two sharing parts. Gate-independent by
 * design — the caller (apply) places this before its desktop gate.
 * @param ctx - client root context.
 * @param headerIcon - the title-row icon component.
 * @param menuItem - the session-menu toggle component.
 */
export function registerRemoteShareUi(
  ctx: ClientContext,
  headerIcon: RemoteHeaderIconComponent,
  menuItem: RemoteShareMenuComponent,
): void {
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-remote-share'
    tag.textContent = REMOTE_SHARE_CSS
    document.head.appendChild(tag)
    return () => { tag.remove() }
  }, 'dsh-zen-remote: remote-share styles')

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'remote-share-icon',
    order: 25,
    locale: NS,
    inject: () => ({ shares: getSharesStore() }),
  }, headerIcon))

  ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
    name: 'sidebar.workspaces.session.menu.item',
    id: 'remote-share',
    order: 500,
    locale: NS,
    inject: () => ({ shares: getSharesStore() }),
  }, menuItem))

  const store = getSharesStore()
  let snapshotAnswered = false
  ctx.inject(['configForms'], (formsCtx) => {
    const scope = formsCtx.configForms.get(SETTINGS_ENTRY_ID)
    const off = wireSharesRole(scope, store, { onVerdict: () => { snapshotAnswered = true } })
    formsCtx.effect(() => off, 'dsh-zen-remote: remote-share role')
  })
  void probeClientConfigRole().then((answer) => {
    if (snapshotAnswered || answer === undefined) return
    store.setRole(answer === 'client' ? 'client' : 'host')
  })
}
