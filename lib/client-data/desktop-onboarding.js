export const DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY = 'zr-desktop-onboarding-dismissed';
export const DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY = 'zr-desktop-onboarding-snoozed';
export const OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY = 'zr-official-invite-migration-snoozed';
export const OPEN_WIZARD_EVENT = 'zr:open-wizard';
export const ONBOARDING_REFRESH_EVENT = 'zr:onboarding-refresh';
let pendingOpenWizardFocus = null;
export function setPendingOpenWizardFocus(focus) {
    pendingOpenWizardFocus = focus;
}
export function consumePendingOpenWizardFocus() {
    const focus = pendingOpenWizardFocus;
    pendingOpenWizardFocus = null;
    return focus;
}
export function notifyOnboardingRefresh(target = typeof window !== 'undefined' ? window : undefined) {
    if (!target || typeof target.dispatchEvent !== 'function' || typeof CustomEvent !== 'function')
        return;
    try {
        target.dispatchEvent(new CustomEvent(ONBOARDING_REFRESH_EVENT));
    }
    catch {
    }
}
function gatewayHostOf(origin) {
    if (typeof origin !== 'string')
        return '';
    const trimmed = origin.trim();
    if (trimmed === '')
        return '';
    try {
        return new URL(trimmed).hostname.toLowerCase();
    }
    catch {
        return trimmed;
    }
}
export function deriveDesktopOnboardingState(input) {
    if (input.viaGateway || !input.isDesktopViewport || !input.loaded) {
        return { kind: 'hidden' };
    }
    if (input.role === 'peer' && input.peerView?.joinedOfficialViaInvite === true) {
        if (input.migrationSnoozed === true)
            return { kind: 'hidden' };
        return {
            kind: 'official_invite_migration',
            gatewayHost: gatewayHostOf(input.peerView.gatewayOrigin),
        };
    }
    if (input.firstRunDismissed === true || input.firstRunSnoozed === true) {
        return { kind: 'hidden' };
    }
    if (input.role === 'host'
        && input.ingressMode === 'off'
        && input.authorizedDevicesCount === 0
        && !input.clientPaired) {
        return { kind: 'first_run_unconfigured' };
    }
    return { kind: 'hidden' };
}
export function readOnboardingFlag(storage, key) {
    if (!storage)
        return false;
    try {
        return storage.getItem(key) === '1';
    }
    catch {
        return false;
    }
}
export function writeOnboardingFlag(storage, key) {
    if (!storage)
        return;
    try {
        storage.setItem(key, '1');
    }
    catch {
    }
}
//# sourceMappingURL=desktop-onboarding.js.map