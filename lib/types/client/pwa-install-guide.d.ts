export declare const PWA_INSTALL_SNOOZE_MS: number;
export type PwaInstallPlatform = 'native-prompt' | 'in-app-webview' | 'ios-safari' | 'ios-alt-browser' | 'android-firefox' | 'android-cn-vendor' | 'other-mobile';
/** True when the User-Agent belongs to an in-app WebView (WeChat, QQ, Feishu, ...). */
export declare function isInAppWebViewUserAgent(ua: string): boolean;
export interface StandaloneCheckWindow {
    matchMedia?: (query: string) => {
        matches?: boolean;
    };
    navigator?: {
        standalone?: boolean;
        userAgent?: string;
        maxTouchPoints?: number;
    };
    __DSH_PWA__?: {
        deferredInstallPrompt?: unknown;
    } | unknown;
}
export interface PwaContextDocument {
    referrer?: string;
    querySelector?: (selector: string) => unknown;
}
export interface PwaInstallEligibilityInput {
    phone: boolean;
    desktopShell: boolean;
    lanDevice?: string | undefined;
    standalone: boolean;
    pwaContext: boolean;
    view: 'home' | 'session';
}
export interface PwaInstallVisibilityInput extends PwaInstallEligibilityInput {
    snoozedUntil: number | null;
    now: number;
    manualOpen?: boolean;
}
/** Detect whether the page is already running in an installed PWA / standalone window. */
export declare function isStandaloneDisplayMode(win?: StandaloneCheckWindow, doc?: PwaContextDocument): boolean;
/** Detect whether the current page is served by Zen Remote's PWA gateway rather than plain local web UI. */
export declare function isPwaGatewayContext(win?: StandaloneCheckWindow, doc?: PwaContextDocument): boolean;
/** Detect the Zen Remote gateway specifically, excluding DSH's own manifest link. */
export declare function isViaGatewayContext(win?: StandaloneCheckWindow, doc?: PwaContextDocument): boolean;
/** Classify mobile browser install flow from User-Agent and captured beforeinstallprompt state. */
export declare function detectPwaInstallPlatform(ua: string, hasDeferredPrompt: boolean): PwaInstallPlatform;
/** Branches that recommend switching to Safari / Chrome and therefore offer one-click copy. */
export declare function shouldOfferCopyLink(platform: PwaInstallPlatform): boolean;
/** Common gate for both the first-screen prompt and the manual re-open entry. */
export declare function isPwaInstallGuideEligible(input: PwaInstallEligibilityInput): boolean;
/** Decide whether the mobile PWA install guide should render. Manual re-open bypasses snooze only. */
export declare function shouldShowPwaInstallGuide(input: PwaInstallVisibilityInput): boolean;
/** Read persisted snooze deadline (epoch ms), returning null when absent or invalid. */
export declare function readPwaInstallSnooze(storage?: Pick<Storage, 'getItem'> | null): number | null;
/** Persist a snooze deadline `PWA_INSTALL_SNOOZE_MS` ahead of `now`. */
export declare function writePwaInstallSnooze(now: number, storage?: Pick<Storage, 'setItem'> | null): number;
//# sourceMappingURL=pwa-install-guide.d.ts.map