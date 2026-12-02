export declare const PWA_INSTALL_SNOOZE_MS: number;
export type PwaInstallPlatform = 'native-prompt' | 'ios-safari' | 'ios-other' | 'other-mobile';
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
export interface PwaInstallVisibilityInput {
    phone: boolean;
    desktopShell: boolean;
    lanDevice?: string | undefined;
    standalone: boolean;
    pwaContext: boolean;
    view: 'home' | 'session';
    snoozedUntil: number | null;
    now: number;
}
/** Detect whether the page is already running in an installed PWA / standalone window. */
export declare function isStandaloneDisplayMode(win?: StandaloneCheckWindow, doc?: PwaContextDocument): boolean;
/** Detect whether the current page is served by Zen Remote's PWA gateway rather than plain local web UI. */
export declare function isPwaGatewayContext(win?: StandaloneCheckWindow, doc?: PwaContextDocument): boolean;
/** Classify mobile browser install flow from User-Agent and captured beforeinstallprompt state. */
export declare function detectPwaInstallPlatform(ua: string, hasDeferredPrompt: boolean): PwaInstallPlatform;
/** Decide whether the first-screen mobile PWA install prompt should render. */
export declare function shouldShowPwaInstallGuide(input: PwaInstallVisibilityInput): boolean;
/** Read persisted snooze deadline (epoch ms), returning null when absent or invalid. */
export declare function readPwaInstallSnooze(storage?: Pick<Storage, 'getItem'> | null): number | null;
/** Persist a snooze deadline `PWA_INSTALL_SNOOZE_MS` ahead of `now`. */
export declare function writePwaInstallSnooze(now: number, storage?: Pick<Storage, 'setItem'> | null): number;
//# sourceMappingURL=pwa-install-guide.d.ts.map