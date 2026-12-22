const PWA_INSTALL_SNOOZE_KEY = 'dsh-pwa-install-snooze'

export const PWA_INSTALL_SNOOZE_MS = 7 * 24 * 60 * 60 * 1000

export type PwaInstallPlatform =
  | 'native-prompt'
  | 'in-app-webview'
  | 'ios-safari'
  | 'ios-alt-browser'
  | 'android-firefox'
  | 'android-cn-vendor'
  | 'other-mobile'

const IN_APP_WEBVIEW_RE = /MicroMessenger|QQ\/|Qzone|Lark|Feishu|DingTalk|Xiaohongshu|xhslink|discover\/|\bxhs\b|BytedanceWebview|aweme|Douyin|Weibo|FBAN|FBAV|FB_IAB|FBIOS|FB4A|Instagram|Line\/|Twitter|LinkedInApp|Snapchat|Telegram|Slack|Discord|;\s*wv\)/i
const IOS_ALT_BROWSER_RE = /CriOS|EdgiOS|FxiOS|OPiOS/i
const ANDROID_CN_VENDOR_RE = /HuaweiBrowser|MiuiBrowser|XiaoMi|HeyTapBrowser|OPPO|VivoBrowser|Quark|UCBrowser|baidubrowser|MQQBrowser/i

/** True when the User-Agent represents iOS or iPadOS 13+ (desktop Macintosh UA with touch screen). */
export function isIosOrIpadOsUserAgent(ua: string, maxTouchPoints = 0): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return true
  return /Macintosh/i.test(ua) && typeof maxTouchPoints === 'number' && Number.isFinite(maxTouchPoints) && maxTouchPoints > 1
}

/** True when an Apple mobile/iPadOS UA lacks Safari/ and is not a known alternative iOS browser. */
function isUnlistedIosWebViewUserAgent(ua: string, maxTouchPoints = 0): boolean {
  return isIosOrIpadOsUserAgent(ua, maxTouchPoints)
    && !/Safari\//i.test(ua)
    && !IOS_ALT_BROWSER_RE.test(ua)
}

/** True when the User-Agent belongs to an in-app WebView (Chinese/global apps, Android wv, or unlisted iOS WKWebView). */
export function isInAppWebViewUserAgent(ua: string, maxTouchPoints = 0): boolean {
  return IN_APP_WEBVIEW_RE.test(ua) || isUnlistedIosWebViewUserAgent(ua, maxTouchPoints)
}

export interface StandaloneCheckWindow {
  matchMedia?: (query: string) => { matches?: boolean }
  navigator?: { standalone?: boolean; userAgent?: string; maxTouchPoints?: number }
  __DSH_PWA__?: { deferredInstallPrompt?: unknown } | unknown
}

export interface PwaContextDocument {
  referrer?: string
  querySelector?: (selector: string) => unknown
}

export interface PwaInstallEligibilityInput {
  phone: boolean
  desktopShell: boolean
  lanDevice?: string | undefined
  standalone: boolean
  pwaContext: boolean
  view: 'home' | 'session'
}

export interface PwaInstallVisibilityInput extends PwaInstallEligibilityInput {
  snoozedUntil: number | null
  now: number
  manualOpen?: boolean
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

/** Detect the Zen Remote gateway specifically, excluding DSH's own manifest link. */
export function isViaGatewayContext(
  win?: StandaloneCheckWindow,
  doc?: PwaContextDocument,
): boolean {
  try {
    if (win && typeof win === 'object') {
      const pwa = win.__DSH_PWA__
      if (pwa !== null && typeof pwa === 'object') {
        const viaGateway = (pwa as { viaGateway?: unknown }).viaGateway
        if (typeof viaGateway === 'boolean') return viaGateway
      }
    }
    if (win && typeof win === 'object' && Boolean(win.__DSH_PWA__)) return true
    if (typeof doc?.querySelector === 'function') {
      const manifest = doc.querySelector('link[rel="manifest"]')
      if (Boolean(manifest)) {
        const element = manifest as { getAttribute?: (name: string) => string | null; href?: unknown }
        let href: string | undefined
        if (typeof element.getAttribute === 'function') {
          const attribute = element.getAttribute('href')
          if (typeof attribute === 'string') href = attribute
        }
        if (href === undefined && typeof element.href === 'string') href = element.href
        if (href === undefined) return true
        return /(?:^|\/)pwa\/manifest\.json(?:$|[?#])/iu.test(href.trim())
      }
    }
  } catch (err) {
    void err
  }
  return false
}

/** Classify mobile browser install flow from User-Agent and captured beforeinstallprompt state. */
export function detectPwaInstallPlatform(
  ua: string,
  hasDeferredPrompt: boolean,
  maxTouchPoints = 0,
): PwaInstallPlatform {
  // In-app WebViews never install cleanly and can burn one-time pairing links;
  // they always come first, even when a deferred prompt was captured.
  if (isInAppWebViewUserAgent(ua, maxTouchPoints)) return 'in-app-webview'
  if (hasDeferredPrompt) return 'native-prompt'
  if (isIosOrIpadOsUserAgent(ua, maxTouchPoints)) {
    if (IOS_ALT_BROWSER_RE.test(ua)) return 'ios-alt-browser'
    return /Safari\//i.test(ua) ? 'ios-safari' : 'in-app-webview'
  }
  if (/Android/i.test(ua)) {
    if (/Firefox\//i.test(ua)) return 'android-firefox'
    if (ANDROID_CN_VENDOR_RE.test(ua)) return 'android-cn-vendor'
  }
  return 'other-mobile'
}

/** Branches that recommend switching to Safari / Chrome and therefore offer one-click copy. */
export function shouldOfferCopyLink(platform: PwaInstallPlatform): boolean {
  return platform === 'in-app-webview'
    || platform === 'ios-alt-browser'
    || platform === 'android-cn-vendor'
    || platform === 'other-mobile'
}

/** Common gate for both the first-screen prompt and the manual re-open entry. */
export function isPwaInstallGuideEligible(input: PwaInstallEligibilityInput): boolean {
  if (!input.phone) return false
  if (input.desktopShell) return false
  if (input.lanDevice === 'desktop') return false
  if (!input.pwaContext) return false
  if (input.standalone) return false
  if (input.view !== 'home') return false
  return true
}

/** Decide whether the mobile PWA install guide should render. Manual re-open bypasses snooze only. */
export function shouldShowPwaInstallGuide(input: PwaInstallVisibilityInput): boolean {
  if (!isPwaInstallGuideEligible(input)) return false
  if (input.manualOpen === true) return true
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
