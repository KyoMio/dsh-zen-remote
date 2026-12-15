export type DesktopOnboardingState =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'first_run_unconfigured' }
  | { readonly kind: 'official_invite_migration'; readonly gatewayHost: string }

export const DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY = 'zr-desktop-onboarding-dismissed'
export const DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY = 'zr-desktop-onboarding-snoozed'
export const OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY = 'zr-official-invite-migration-snoozed'
export const OPEN_WIZARD_EVENT = 'zr:open-wizard'
export const ONBOARDING_REFRESH_EVENT = 'zr:onboarding-refresh'

export type OpenWizardFocus = 'default' | 'official_oauth'

export interface OpenWizardEventDetail {
  readonly focus?: OpenWizardFocus | undefined
}

let pendingOpenWizardFocus: OpenWizardFocus | null = null

export function setPendingOpenWizardFocus(focus: OpenWizardFocus): void {
  pendingOpenWizardFocus = focus
}

export function consumePendingOpenWizardFocus(): OpenWizardFocus | null {
  const focus = pendingOpenWizardFocus
  pendingOpenWizardFocus = null
  return focus
}

export function notifyOnboardingRefresh(target: Pick<EventTarget, 'dispatchEvent'> | null | undefined = typeof window !== 'undefined' ? window : undefined): void {
  if (!target || typeof target.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return
  try {
    target.dispatchEvent(new CustomEvent(ONBOARDING_REFRESH_EVENT))
  } catch {
  }
}

export interface DeriveDesktopOnboardingInput {
  readonly viaGateway: boolean
  readonly isDesktopViewport: boolean
  readonly loaded: boolean
  readonly role: 'host' | 'client' | 'peer'
  readonly ingressMode: string | undefined
  readonly authorizedDevicesCount: number
  readonly clientPaired: boolean
  readonly peerView?: {
    readonly configured?: boolean | undefined
    readonly gatewayOrigin?: string | undefined
    readonly joinedOfficialViaInvite?: boolean | undefined
  } | undefined
  readonly firstRunDismissed?: boolean | undefined
  readonly firstRunSnoozed?: boolean | undefined
  readonly migrationSnoozed?: boolean | undefined
}

export interface OnboardingStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

function gatewayHostOf(origin: string | undefined): string {
  if (typeof origin !== 'string') return ''
  const trimmed = origin.trim()
  if (trimmed === '') return ''
  try {
    return new URL(trimmed).hostname.toLowerCase()
  } catch {
    return trimmed
  }
}

export function deriveDesktopOnboardingState(input: DeriveDesktopOnboardingInput): DesktopOnboardingState {
  if (input.viaGateway || !input.isDesktopViewport || !input.loaded) {
    return { kind: 'hidden' }
  }
  if (input.role === 'peer' && input.peerView?.joinedOfficialViaInvite === true) {
    if (input.migrationSnoozed === true) return { kind: 'hidden' }
    return {
      kind: 'official_invite_migration',
      gatewayHost: gatewayHostOf(input.peerView.gatewayOrigin),
    }
  }
  if (input.firstRunDismissed === true || input.firstRunSnoozed === true) {
    return { kind: 'hidden' }
  }
  if (
    input.role === 'host'
    && input.ingressMode === 'off'
    && input.authorizedDevicesCount === 0
    && !input.clientPaired
  ) {
    return { kind: 'first_run_unconfigured' }
  }
  return { kind: 'hidden' }
}

export function readOnboardingFlag(storage: OnboardingStorageLike | null | undefined, key: string): boolean {
  if (!storage) return false
  try {
    return storage.getItem(key) === '1'
  } catch {
    return false
  }
}

export function writeOnboardingFlag(storage: OnboardingStorageLike | null | undefined, key: string): void {
  if (!storage) return
  try {
    storage.setItem(key, '1')
  } catch {
  }
}
