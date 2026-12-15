export type DesktopOnboardingState = {
    readonly kind: 'hidden';
} | {
    readonly kind: 'first_run_unconfigured';
} | {
    readonly kind: 'official_invite_migration';
    readonly gatewayHost: string;
};
export declare const DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY = "zr-desktop-onboarding-dismissed";
export declare const DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY = "zr-desktop-onboarding-snoozed";
export declare const OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY = "zr-official-invite-migration-snoozed";
export declare const OPEN_WIZARD_EVENT = "zr:open-wizard";
export declare const ONBOARDING_REFRESH_EVENT = "zr:onboarding-refresh";
export type OpenWizardFocus = 'default' | 'official_oauth';
export interface OpenWizardEventDetail {
    readonly focus?: OpenWizardFocus | undefined;
}
export declare function setPendingOpenWizardFocus(focus: OpenWizardFocus): void;
export declare function consumePendingOpenWizardFocus(): OpenWizardFocus | null;
export declare function notifyOnboardingRefresh(target?: Pick<EventTarget, 'dispatchEvent'> | null | undefined): void;
export interface DeriveDesktopOnboardingInput {
    readonly viaGateway: boolean;
    readonly isDesktopViewport: boolean;
    readonly loaded: boolean;
    readonly role: 'host' | 'client' | 'peer';
    readonly ingressMode: string | undefined;
    readonly authorizedDevicesCount: number;
    readonly clientPaired: boolean;
    readonly peerView?: {
        readonly configured?: boolean | undefined;
        readonly gatewayOrigin?: string | undefined;
        readonly joinedOfficialViaInvite?: boolean | undefined;
    } | undefined;
    readonly firstRunDismissed?: boolean | undefined;
    readonly firstRunSnoozed?: boolean | undefined;
    readonly migrationSnoozed?: boolean | undefined;
}
export interface OnboardingStorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}
export declare function deriveDesktopOnboardingState(input: DeriveDesktopOnboardingInput): DesktopOnboardingState;
export declare function readOnboardingFlag(storage: OnboardingStorageLike | null | undefined, key: string): boolean;
export declare function writeOnboardingFlag(storage: OnboardingStorageLike | null | undefined, key: string): void;
//# sourceMappingURL=desktop-onboarding.d.ts.map