const PWA_INSTALL_SNOOZE_KEY = 'dsh-pwa-install-snooze'

export const PWA_INSTALL_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000

export type PwaInstallPlatform = 'native-prompt' | 'ios-safari' | 'ios-other' | 'other-mobile'

export interface StandaloneCheckWindow {
  matchMedia?: (query: string) => { matches?: boolean }
  navigator?: { standalone?: boolean; userAgent?: string; maxTouchPoints?: number }
  __DSH_PWA__?: { deferredInstallPrompt?: unknown } | unknown
}

export interface PwaContextDocument {
  referrer?: string
  querySelector?: (selector: string) => unknown
}

export interface PwaInstallVisibilityInput {
  phone: boolean
  desktopShell: boolean
  lanDevice?: string | undefined
  standalone: boolean
  pwaContext: boolean
  view: 'home' | 'session'
  snoozedUntil: number | null
  now: number
}

/** Detect whether the page is already running in an installed PWA / standalone window. */
export function isStandaloneDisplayMode(
  win?: StandaloneCheckWindow,
  doc?: PwaContextDocument,
): boolean {
  try {
    if (win?.matchMedia?.('(display-mode: standalone)')?.matches) return true
    if (win?.matchMedia?.('(display-mode: fullscreen)')?.matches) return true
    if (win?.navigator?.standalone === true) return true
    if (typeof doc?.referrer === 'string' && doc.referrer.startsWith('android-app://')) return true
  } catch (err) {
    void err
  }
  return false
}

/** Detect whether the current page is served by Zen Remote's PWA gateway rather than plain local web UI. */
export function isPwaGatewayContext(
  win?: StandaloneCheckWindow,
  doc?: PwaContextDocument,
): boolean {
  try {
    if (win && typeof win === 'object' && Boolean(win.__DSH_PWA__)) return true
    if (typeof doc?.querySelector === 'function' && Boolean(doc.querySelector('link[rel="manifest"]'))) return true
  } catch (err) {
    void err
  }
  return false
}

/** Classify mobile browser install flow from User-Agent and captured beforeinstallprompt state. */
export function detectPwaInstallPlatform(
  ua: string,
  hasDeferredPrompt: boolean,
): PwaInstallPlatform {
  if (hasDeferredPrompt) return 'native-prompt'
  if (/iPhone|iPad|iPod/i.test(ua)) {
    const isSafari = /Safari/i.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|MicroMessenger|QQ\//i.test(ua)
    return isSafari ? 'ios-safari' : 'ios-other'
  }
  return 'other-mobile'
}

/** Decide whether the first-screen mobile PWA install prompt should render. */
export function shouldShowPwaInstallGuide(input: PwaInstallVisibilityInput): boolean {
  if (!input.phone) return false
  if (input.desktopShell) return false
  if (input.lanDevice === 'desktop') return false
  if (!input.pwaContext) return false
  if (input.standalone) return false
  if (input.view !== 'home') return false
  if (input.snoozedUntil !== null && input.now < input.snoozedUntil) return false
  return true
}

/** Read persisted snooze deadline (epoch ms), returning null when absent or invalid. */
export function readPwaInstallSnooze(storage?: Pick<Storage, 'getItem'> | null): number | null {
  try {
    const raw = storage?.getItem(PWA_INSTALL_SNOOZE_KEY)
    if (raw === null || raw === undefined || raw === '') return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  } catch (err) {
    void err
    return null
  }
}

/** Persist a snooze deadline `PWA_INSTALL_SNOOZE_MS` ahead of `now`. */
export function writePwaInstallSnooze(
  now: number,
  storage?: Pick<Storage, 'setItem'> | null,
): number {
  const until = now + PWA_INSTALL_SNOOZE_MS
  try {
    storage?.setItem(PWA_INSTALL_SNOOZE_KEY, String(until))
  } catch (err) {
    void err
  }
  return until
}
