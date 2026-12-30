import type { CompatWarningItem } from './compat-warnings.ts'
import type { RelayQuotaWarningView } from './settings-form.ts'

export type DesktopOnboardingState =
  | { readonly kind: 'hidden' }
  | { readonly kind: 'first_run_unconfigured' }
  | { readonly kind: 'official_invite_migration'; readonly gatewayHost: string }
  | { readonly kind: 'relay_quota'; readonly warning: RelayQuotaWarningView }
  | { readonly kind: 'compat_hard'; readonly items: readonly CompatWarningItem[] }
  | { readonly kind: 'compat_soft'; readonly items: readonly CompatWarningItem[] }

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
  readonly quotaWarning?: RelayQuotaWarningView | null | undefined
  readonly firstRunDismissed?: boolean | undefined
  readonly firstRunSnoozed?: boolean | undefined
  readonly migrationSnoozed?: boolean | undefined
  readonly compatHardItems?: readonly CompatWarningItem[] | undefined
  readonly compatSoftItems?: readonly CompatWarningItem[] | undefined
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
  if (!input.isDesktopViewport || !input.loaded) {
    return { kind: 'hidden' }
  }
  const compatHard = input.compatHardItems ?? []
  const compatSoft = input.compatSoftItems ?? []
  if (compatHard.length > 0) {
    return {
      kind: 'compat_hard',
      items: [...compatHard, ...compatSoft],
    }
  }
  if (input.quotaWarning !== undefined && input.quotaWarning !== null) {
    return {
      kind: 'relay_quota',
      warning: input.quotaWarning,
    }
  }
  if (!input.viaGateway) {
    if (input.role === 'peer' && input.peerView?.joinedOfficialViaInvite === true) {
      if (input.migrationSnoozed !== true) {
        return {
          kind: 'official_invite_migration',
          gatewayHost: gatewayHostOf(input.peerView.gatewayOrigin),
        }
      }
    } else if (
      input.firstRunDismissed !== true
      && input.firstRunSnoozed !== true
      && input.role === 'host'
      && input.ingressMode === 'off'
      && input.authorizedDevicesCount === 0
      && !input.clientPaired
    ) {
      return { kind: 'first_run_unconfigured' }
    }
  }
  if (compatSoft.length > 0) {
    return {
      kind: 'compat_soft',
      items: compatSoft,
    }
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
