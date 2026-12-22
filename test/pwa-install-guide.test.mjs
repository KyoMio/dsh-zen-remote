import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import {
  PWA_INSTALL_SNOOZE_MS,
  detectPwaInstallPlatform,
  isInAppWebViewUserAgent,
  isIosOrIpadOsUserAgent,
  isPwaInstallGuideEligible,
  isPwaGatewayContext,
  isViaGatewayContext,
  isStandaloneDisplayMode,
  readPwaInstallSnooze,
  shouldOfferCopyLink,
  shouldShowPwaInstallGuide,
  writePwaInstallSnooze,
} from '../src/client/pwa-install-guide.ts'
import { en, zh } from '../src/client/locales.ts'

const require = createRequire(import.meta.url)
const { startGateway, request, stopAll, pairDevice, REMOTE_HEADERS } = require('./util.cjs')

test('shouldShowPwaInstallGuide: strictly gated to phone non-standalone gateway home screen', () => {
  const base = {
    phone: true,
    desktopShell: false,
    lanDevice: 'phone',
    standalone: false,
    pwaContext: true,
    view: 'home',
    snoozedUntil: null,
    now: 1_000_000,
  }
  assert.equal(shouldShowPwaInstallGuide(base), true)
  assert.equal(shouldShowPwaInstallGuide({ ...base, lanDevice: undefined }), true)
  assert.equal(shouldShowPwaInstallGuide({ ...base, standalone: true }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, phone: false }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, desktopShell: true }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, lanDevice: 'desktop' }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, pwaContext: false }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, view: 'session' }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, snoozedUntil: 1_000_001 }), false)
  assert.equal(shouldShowPwaInstallGuide({ ...base, snoozedUntil: 1_000_000 }), true)
})

test('manual re-open bypasses snooze only; install success / standalone immediately closes the guide', () => {
  const base = {
    phone: true,
    desktopShell: false,
    lanDevice: 'phone',
    standalone: false,
    pwaContext: true,
    view: 'home',
    snoozedUntil: 2_000_000,
    now: 1_000_000,
  }
  assert.equal(isPwaInstallGuideEligible(base), true)
  assert.equal(shouldShowPwaInstallGuide(base), false, 'snoozed auto prompt stays hidden')
  assert.equal(shouldShowPwaInstallGuide({ ...base, manualOpen: true }), true, 'manual open bypasses snooze')
  assert.equal(
    shouldShowPwaInstallGuide({ ...base, manualOpen: true, standalone: true }),
    false,
    'manual open must never bypass the non-standalone precondition',
  )
  for (const ineligible of [
    { phone: false },
    { desktopShell: true },
    { lanDevice: 'desktop' },
    { pwaContext: false },
    { view: 'session' },
  ]) {
    assert.equal(
      shouldShowPwaInstallGuide({ ...base, ...ineligible, manualOpen: true }),
      false,
      `manual open must not bypass ${JSON.stringify(ineligible)}`,
    )
  }
  // Manual open -> install accepted / standalone: guide closes and stays closed.
  const opened = { ...base, manualOpen: true }
  assert.equal(shouldShowPwaInstallGuide(opened), true)
  const afterInstall = { ...opened, standalone: true, manualOpen: false }
  assert.equal(shouldShowPwaInstallGuide(afterInstall), false)
  assert.equal(shouldShowPwaInstallGuide({ ...afterInstall, snoozedUntil: null }), false)
})

test('detectPwaInstallPlatform: seven mobile buckets, in-app WebView wins over deferred prompt', () => {
  const androidChromeUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
  const iosSafariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
  const iosChromeUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'
  const iosWeChatUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50'
  const androidFirefoxUa = 'Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0'
  const androidHuaweiUa = 'Mozilla/5.0 (Linux; Android 14; HarmonyOS) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Mobile Safari/537.36 HuaweiBrowser/14.0'
  const androidMiuiUa = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23127PN0CC) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/112.0.0.0 Mobile Safari/537.36 XiaoMi/MiuiBrowser/17.0'
  const androidQqBrowserUa = 'Mozilla/5.0 (Linux; U; Android 14; zh-cn) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/109.0.0.0 Mobile Safari/537.36 MQQBrowser/14.5'
  const androidQqInAppUa = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 MQQBrowser/14.5 QQ/9.0.0.0'

  assert.equal(detectPwaInstallPlatform(androidChromeUa, true), 'native-prompt')
  assert.equal(detectPwaInstallPlatform(androidChromeUa, false), 'other-mobile')
  assert.equal(detectPwaInstallPlatform(iosSafariUa, false), 'ios-safari')
  assert.equal(detectPwaInstallPlatform(iosChromeUa, false), 'ios-alt-browser')
  assert.equal(detectPwaInstallPlatform(iosWeChatUa, false), 'in-app-webview')
  assert.equal(detectPwaInstallPlatform(iosWeChatUa, true), 'in-app-webview', 'in-app WebView wins over a deferred prompt')
  assert.equal(detectPwaInstallPlatform(androidFirefoxUa, false), 'android-firefox')
  assert.equal(detectPwaInstallPlatform(androidHuaweiUa, false), 'android-cn-vendor')
  assert.equal(detectPwaInstallPlatform(androidMiuiUa, false), 'android-cn-vendor')
  assert.equal(detectPwaInstallPlatform(androidQqBrowserUa, false), 'android-cn-vendor')
  assert.equal(detectPwaInstallPlatform(androidQqInAppUa, false), 'in-app-webview')

  for (const ua of [
    'Mozilla/5.0 (Linux; Android 14) Mobile MicroMessenger/8.0',
    'Mozilla/5.0 (Linux; Android 14) QQ/9.0 MQQBrowser/14.5',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Lark/7.0',
    'Mozilla/5.0 (Linux; Android 14) Feishu/7.0',
    'Mozilla/5.0 (Linux; Android 14) DingTalk/7.0',
    'Mozilla/5.0 (Linux; Android 14) xhslink/1.0 Xiaohongshu',
    'Mozilla/5.0 (Linux; Android 14) BytedanceWebview/1.0 aweme/30.0',
    'Mozilla/5.0 (Linux; Android 14) Weibo/14.0',
  ]) {
    assert.equal(isInAppWebViewUserAgent(ua), true, ua)
    assert.equal(detectPwaInstallPlatform(ua, false), 'in-app-webview', ua)
  }

  for (const platform of ['in-app-webview', 'ios-alt-browser', 'android-cn-vendor', 'other-mobile']) {
    assert.equal(shouldOfferCopyLink(platform), true, platform)
  }
  for (const platform of ['native-prompt', 'ios-safari', 'android-firefox']) {
    assert.equal(shouldOfferCopyLink(platform), false, platform)
  }
})

test('isStandaloneDisplayMode & isPwaGatewayContext & snooze storage helpers handle sandbox gaps cleanly', () => {
  assert.equal(isStandaloneDisplayMode(undefined, undefined), false)
  assert.equal(isStandaloneDisplayMode({ navigator: { standalone: true } }, undefined), true)
  assert.equal(
    isStandaloneDisplayMode({ matchMedia: (q) => ({ matches: q.includes('standalone') }) }, undefined),
    true,
  )
  assert.equal(isStandaloneDisplayMode(undefined, { referrer: 'android-app://com.example' }), true)

  assert.equal(isPwaGatewayContext(undefined, undefined), false)
  assert.equal(isPwaGatewayContext({ __DSH_PWA__: { lang: 'zh' } }, undefined), true)
  assert.equal(isPwaGatewayContext(undefined, { querySelector: (s) => (s.includes('manifest') ? {} : null) }), true)
  const manifestDoc = (href) => ({ querySelector: (s) => (s.includes('manifest') ? { getAttribute: (name) => (name === 'href' ? href : null) } : null) })
  assert.equal(isViaGatewayContext(undefined, undefined), false)
  assert.equal(isViaGatewayContext({ __DSH_PWA__: { lang: 'zh' } }, undefined), true, '__DSH_PWA__ identifies the gateway')
  assert.equal(isViaGatewayContext(undefined, manifestDoc('./manifest.webmanifest')), false, 'local DSH manifest is not the gateway context')
  assert.equal(isViaGatewayContext(undefined, manifestDoc('/manifest.webmanifest')), false, 'rooted local DSH manifest is not the gateway context')
  assert.equal(isViaGatewayContext(undefined, manifestDoc('/pwa/manifest.json')), true, 'gateway manifest identifies the gateway context')
  assert.equal(isViaGatewayContext(undefined, manifestDoc('/pwa/manifest.json?handoff=abc')), true, 'gateway handoff manifest identifies the gateway context')
  assert.equal(isViaGatewayContext({ __DSH_PWA__: { viaGateway: false } }, undefined), false, 'explicit viaGateway=false is a local gateway loopback')
  assert.equal(isViaGatewayContext({ __DSH_PWA__: { viaGateway: false } }, manifestDoc('/pwa/manifest.json')), false, 'explicit viaGateway=false wins over the gateway manifest')
  assert.equal(isViaGatewayContext({ __DSH_PWA__: { viaGateway: true } }, undefined), true, 'explicit viaGateway=true marks a remote gateway browser')
  assert.equal(isViaGatewayContext({ __DSH_PWA__: { viaGateway: true } }, { querySelector: () => null }), true, 'explicit viaGateway=true does not depend on the manifest')
  assert.equal(isPwaGatewayContext({ __DSH_PWA__: { viaGateway: false } }, manifestDoc('/pwa/manifest.json')), true, 'isPwaGatewayContext stays unchanged for home-install behavior')

  const map = new Map()
  const storage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  }
  assert.equal(readPwaInstallSnooze(storage), null)
  const until = writePwaInstallSnooze(50_000, storage)
  assert.equal(until, 50_000 + PWA_INSTALL_SNOOZE_MS)
  assert.equal(readPwaInstallSnooze(storage), until)
  map.set('dsh-pwa-install-snooze', 'not-a-number')
  assert.equal(readPwaInstallSnooze(storage), null)
})

test('zh and en locale key sets stay symmetric and carry the install guide / push fallback copy', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of [
    'pwaInstallEntry',
    'pwaInstallContinue',
    'pwaInstallContinueHint',
    'pwaInstallCopyLink',
    'pwaInstallCopied',
    'pwaInstallWebviewHint',
    'pwaInstallIosAltStep1',
    'pwaInstallFirefoxStep1',
    'pwaInstallCnVendorHint',
    'homeMenuTitle',
  ]) {
    assert.ok(typeof zh[key] === 'string' && zh[key].length > 0, `zh missing ${key}`)
    assert.ok(typeof en[key] === 'string' && en[key].length > 0, `en missing ${key}`)
  }
})

test('KMN-35: iOS non-Safari install guidance is no longer Safari-only and inject copy is softened', () => {
  assert.equal(
    zh.pwaInstallIosSafariHint,
    '在 iOS 的 Chrome / Edge 等浏览器中，也可直接点地址栏「分享 → 添加到主屏幕」保存为桌面应用；如当前浏览器找不到该入口或遇到推送异常，可复制链接改用 Safari 添加。',
  )
  assert.equal(
    en.pwaInstallIosSafariHint,
    'On iOS 16.4+, Chrome and Edge also let you tap Share → "Add to Home Screen" directly. If that option is missing or push notifications misbehave, copy this link and add it from Safari instead.',
  )
  assert.equal(zh.pwaInstallIosAltStep1, '点按当前浏览器地址栏的「分享」按钮（或复制链接改用 Safari 打开）')
  assert.equal(en.pwaInstallIosAltStep1, 'Tap the Share button in your current browser’s address bar (or copy the link and open it in Safari)')
  assert.equal(zh.pwaInstallIosAltStep2, '向上滑动并选「添加到主屏幕」，再点右上角「添加」')
  assert.equal(en.pwaInstallIosAltStep2, 'Scroll down, tap "Add to Home Screen", then tap "Add"')
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
  assert.ok(injectSrc.includes("iosBody: '在 iPhone 上，推送通知只对「添加到主屏幕」后的应用生效。请先通过浏览器分享菜单添加到主屏幕（推荐使用 Safari），再从主屏图标打开本页。'"))
  assert.ok(injectSrc.includes("iosBody: 'On iPhone, push notifications only work for apps added to the Home Screen. First add this page to your Home Screen from your browser’s Share menu (Safari recommended), then open it from the Home Screen icon.'"))
})

test('gateway pairing page & mobile boot shell include first-load note in zh and en', async (t) => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head></head><body><div id="root"></div></body></html>')
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, upstream.address().port)
  t.after(async () => {
    upstream.closeAllConnections?.()
    await stopAll(upstream, gw.child)
  })
  const port = await gw.ready

  const zhPair = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, 'accept-language': 'zh-CN,zh;q=0.9', accept: 'text/html' },
  })
  assert.equal(zhPair.status, 401)
  assert.match(zhPair.body, /data-pwa-load-hint="1"/)
  assert.match(zhPair.body, /data-pwa-load-hint="1">首次加载需耐心等待，后续加载将会更快</)

  const enPair = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
  })
  assert.equal(enPair.status, 401)
  assert.match(enPair.body, /data-pwa-load-hint="1"/)
  assert.match(enPair.body, /First load may take a moment/)

  const { cookie } = await pairDevice(port, 'TestPhone')
  const zhApp = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie, 'accept-language': 'zh-CN,zh;q=0.9', accept: 'text/html' },
  })
  assert.equal(zhApp.status, 200)
  assert.doesNotMatch(zhApp.body, /zb-list|prepareLaunchList|zen-launch/, 'only the mobile app may render session rows')
  assert.match(zhApp.body, /class="zb-tip">首次加载需耐心等待，后续加载将会更快</)
  assert.match(zhApp.body, /id="dsh-zen-boot-msg"[^>]*>正在启动…</)
  assert.match(zhApp.body, /data-act="retry"[^>]*>重试</)
  assert.match(zhApp.body, /dsh-pwa:install-prompt-ready/)

  const enApp = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
  })
  assert.equal(enApp.status, 200)
  assert.match(enApp.body, /class="zb-tip">First load may take a moment. Subsequent visits will be much faster.</)
  assert.match(enApp.body, /id="dsh-zen-boot-msg"[^>]*>Starting…</)
  assert.match(enApp.body, /data-act="retry"[^>]*>Retry</)
})

test('offline page localizes its action and supports both automatic and manual retry', () => {
  const page = readFileSync(new URL('../pwa/offline.html', import.meta.url), 'utf8')
  const script = page.match(/<script>([\s\S]*?)<\/script>/)[1]
  assert.match(page, /<button[^>]*data-act="retry"/)
  assert.match(page, /prefers-color-scheme:\s*dark/)
  assert.match(page, /prefers-reduced-motion:\s*reduce/)
  assert.doesNotMatch(page, /(?:src|href)=|url\(/)
  for (const [language, reason, title, label, manual] of [
    ['zh-CN', 'desktop_offline', '电脑端未在线', '重试', true],
    ['en-US', 'entitlement_paused', 'Hosted Access Paused', 'Retry', false],
    ['zh-CN', 'edge_outage', '接入节点暂不可达', '重试', false],
    ['en-US', '', 'Offline', 'Retry', true],
  ]) {
    const nodes = { h1: {}, p: {}, button: {} }
    let reloads = 0
    let timer
    vm.runInNewContext(script, {
      navigator: { language },
      window: { __DSH_OFFLINE_REASON__: reason },
      document: { documentElement: {}, querySelector: (selector) => nodes[selector] },
      location: { search: '', reload: () => { reloads++ } },
      URLSearchParams,
      setTimeout(fn, delay) { timer = { fn, delay } },
    })
    assert.equal(nodes.h1.textContent, title)
    assert.equal(nodes.button.textContent, label)
    assert.ok(timer.delay >= 4000 && timer.delay <= 6000)
    assert.equal(reloads, 0)
    if (manual) {
      nodes.button.onclick()
      assert.equal(reloads, 1)
    }
    timer.fn()
    assert.equal(reloads, 1, 'automatic retry never races an existing manual reload')
  }
})

test('MobileHome: home-settings opens Settings directly without a drawer sheet and home-install is gated on installGuideEligible', () => {
  const mobileHomeSrc = readFileSync(new URL('../src/client/MobileHome.tsx', import.meta.url), 'utf8')
  const chipsCssSrc = readFileSync(new URL('../src/client/styles/chips.css.ts', import.meta.url), 'utf8')

  assert.doesNotMatch(mobileHomeSrc, /setSheet\(['"]menu['"]\)/, 'home-settings must not open a bottom drawer menu')
  assert.doesNotMatch(mobileHomeSrc, /sheet\s*===\s*['"]menu['"]/, 'legacy home-menu drawer branch must be removed')

  const settingsBtnMatch = mobileHomeSrc.match(/<button\b[^>]*data-mobile-nav="home-settings"[^>]*>/)
  assert.ok(settingsBtnMatch, 'home-settings button exists in MobileHome.tsx')
  assert.match(settingsBtnMatch[0], /onClick=\{openSettings\}/, 'home-settings calls openSettings directly')
  assert.doesNotMatch(settingsBtnMatch[0], /aria-haspopup="menu"/, 'home-settings is a direct settings button, not a menu trigger')

  assert.match(
    mobileHomeSrc,
    /\{installGuideEligible && \([\s\S]*?data-mobile-nav="home-install"[\s\S]*?setInstallGuideOpen\(true\)/,
    'standalone home-install button is rendered only when installGuideEligible is true',
  )
  assert.match(chipsCssSrc, /\[data-mobile-nav="home-install"\],\s*\[data-mobile-nav="home-settings"\]/)
  assert.match(chipsCssSrc, /\[data-mobile-nav="home-install"\] \+ \[data-mobile-nav="home-settings"\]/)
})

test('iPadOS 13+ touch heuristics, global WebViews, unlisted iOS WKWebViews, and anchored tokens', () => {
  const macSafariUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
  const ipadChromeUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'
  const ipadEdgeUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/131.0.0.0 Mobile/15E148 Safari/605.1.15'
  const ipadFirefoxUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148 Safari/605.1.15'
  const ipadUnlistedWkWebViewUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  const iosUnlistedWkWebViewUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  const iosFirefoxNoSafariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148'
  const macDesktopCustomUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CustomDesktopApp/1.0'

  // iPadOS 13+ (Macintosh UA + maxTouchPoints > 1)
  assert.equal(isIosOrIpadOsUserAgent(macSafariUa, 5), true)
  assert.equal(detectPwaInstallPlatform(macSafariUa, false, 5), 'ios-safari')
  assert.equal(detectPwaInstallPlatform(ipadChromeUa, false, 5), 'ios-alt-browser')
  assert.equal(detectPwaInstallPlatform(ipadEdgeUa, false, 5), 'ios-alt-browser')
  assert.equal(detectPwaInstallPlatform(ipadFirefoxUa, false, 5), 'ios-alt-browser')
  assert.equal(isInAppWebViewUserAgent(ipadUnlistedWkWebViewUa, 5), true)
  assert.equal(detectPwaInstallPlatform(ipadUnlistedWkWebViewUa, false, 5), 'in-app-webview')
  assert.equal(detectPwaInstallPlatform(ipadUnlistedWkWebViewUa, true, 5), 'in-app-webview')

  // Desktop macOS (maxTouchPoints <= 1) is never classified as iPadOS or WebView
  for (const touchPoints of [0, 1, undefined]) {
    assert.equal(isIosOrIpadOsUserAgent(macSafariUa, touchPoints), false)
    assert.equal(isInAppWebViewUserAgent(macSafariUa, touchPoints), false)
    assert.notEqual(detectPwaInstallPlatform(macSafariUa, false, touchPoints), 'ios-safari')
    assert.equal(isInAppWebViewUserAgent(macDesktopCustomUa, touchPoints), false)
  }

  // Unlisted iOS WKWebView vs alternative iOS browsers
  assert.equal(isInAppWebViewUserAgent(iosUnlistedWkWebViewUa), true)
  assert.equal(detectPwaInstallPlatform(iosUnlistedWkWebViewUa, false), 'in-app-webview')
  assert.equal(detectPwaInstallPlatform(iosUnlistedWkWebViewUa, true), 'in-app-webview')
  assert.equal(isInAppWebViewUserAgent(iosFirefoxNoSafariUa), false)
  assert.equal(detectPwaInstallPlatform(iosFirefoxNoSafariUa, false), 'ios-alt-browser')

  // Global in-app WebViews and Android "; wv)" WebViews
  const globalAndWvUas = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0.0.0]',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/480.0.0.0]',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Line/14.15.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 LinkedInApp/9.29',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1 Snapchat/13.10',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Telegram/11.2',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Slack/24.10',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Discord/250.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 xhs/8.40.0',
  ]
  for (const ua of globalAndWvUas) {
    assert.equal(isInAppWebViewUserAgent(ua), true, `expected in-app WebView: ${ua}`)
    assert.equal(detectPwaInstallPlatform(ua, false), 'in-app-webview', ua)
    assert.equal(detectPwaInstallPlatform(ua, true), 'in-app-webview', `in-app WebView wins over deferred prompt: ${ua}`)
  }

  // Anchored xhs and Line/ avoid false positives on ordinary browser tokens
  const nonWebViewUas = [
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 maxhs/1.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 xhsbrowser/2.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 OnlineReader/1.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 MQQBrowser/14.5',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
    macSafariUa,
  ]
  for (const ua of nonWebViewUas) {
    assert.equal(isInAppWebViewUserAgent(ua), false, `must not false-positive as WebView: ${ua}`)
  }
})

test('client pwa-install-guide.ts and server lan-gate-server.cjs WebView detection stay in exact sync', () => {
  const clientSrc = readFileSync(new URL('../src/client/pwa-install-guide.ts', import.meta.url), 'utf8')
  const serverSrc = readFileSync(new URL('../lan-gate-server.cjs', import.meta.url), 'utf8')
  const clientReMatch = clientSrc.match(/const IN_APP_WEBVIEW_RE = (\/.*\/[a-z]*)/)
  const serverReMatch = serverSrc.match(/var IN_APP_WEBVIEW_UA_RE = (\/.*\/[a-z]*)/)
  assert.ok(clientReMatch && serverReMatch, 'both client and server define IN_APP_WEBVIEW regex')
  assert.equal(serverReMatch[1], clientReMatch[1], 'client and server IN_APP_WEBVIEW regexes must match identically')

  const serverFnMatch = serverSrc.match(/var IN_APP_WEBVIEW_UA_RE = [\s\S]*?^}/m)
  assert.ok(serverFnMatch, 'extract server isInAppWebViewUA')
  const serverIsInAppWebViewUA = vm.runInNewContext(`(function(){ ${serverFnMatch[0]}; return isInAppWebViewUA })()`)

  const matrix = [
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50', true],
    ['Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36 MQQBrowser/14.5 QQ/9.0', true],
    ['Mozilla/5.0 (Linux; Android 14) Feishu/7.0', true],
    ['Mozilla/5.0 (Linux; Android 14) DingTalk/7.0', true],
    ['Mozilla/5.0 (Linux; Android 14) xhslink/1.0 Xiaohongshu', true],
    ['Mozilla/5.0 (Linux; Android 14) xhs/8.0', true],
    ['Mozilla/5.0 (Linux; Android 14) BytedanceWebview/1.0 aweme/30.0', true],
    ['Mozilla/5.0 (Linux; Android 14) Weibo/14.0', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0]', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 Instagram 350.0', true],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 Line/14.15', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 Twitter for iPhone', true],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 LinkedInApp/9.29', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1 Snapchat/13.10', true],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 Telegram/11.2', true],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 Slack/24.10', true],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 Discord/250.0', true],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148', true],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1', false],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 CriOS/131.0 Mobile/15E148 Safari/604.1', false],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15', false],
    ['Mozilla/5.0 (Linux; Android 14) Chrome/131.0 Mobile Safari/537.36 maxhs/1.0 OnlineReader/1.0', false],
  ]
  for (const [ua, expected] of matrix) {
    assert.equal(isInAppWebViewUserAgent(ua), expected, `client mismatch for ${ua}`)
    assert.equal(serverIsInAppWebViewUA(ua), expected, `server mismatch for ${ua}`)
  }
})

test('pwa/inject.js detects iPadOS 13+, excludes desktop macOS, and evaluates standalone mode dynamically', async () => {
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
  const macSafariUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'

  const createInjectEnv = ({ userAgent, maxTouchPoints = 0, standalone = false, displayModes = [], referrer = '', permission = 'default' }) => {
    const activeModes = new Set(displayModes)
    const bodyChildren = []
    const makeEl = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        id: '',
        innerHTML: '',
        textContent: '',
        style: {},
        children: [],
        parentNode: null,
        attributes: {},
        setAttribute(k, v) { this.attributes[k] = v },
        getAttribute(k) { return this.attributes[k] ?? null },
        removeAttribute(k) { delete this.attributes[k] },
        appendChild(child) { child.parentNode = this; this.children.push(child); return child },
        remove() {
          if (this.parentNode) {
            const idx = this.parentNode.children.indexOf(this)
            if (idx >= 0) this.parentNode.children.splice(idx, 1)
            this.parentNode = null
          }
        },
        querySelector() { return { addEventListener() {} } },
        addEventListener() {},
      }
      return el
    }
    const head = makeEl('head')
    const body = makeEl('body')
    body.children = bodyChildren
    const doc = {
      referrer,
      readyState: 'loading',
      visibilityState: 'visible',
      title: 'DSH',
      head,
      body,
      documentElement: makeEl('html'),
      createElement: makeEl,
      getElementById(id) { return [...head.children, ...body.children].find((c) => c.id === id) || null },
      addEventListener() {},
    }
    const nav = {
      language: 'en-US',
      userAgent,
      maxTouchPoints,
      standalone,
      onLine: true,
      serviceWorker: {
        addEventListener() {},
        register: async () => ({}),
        ready: Promise.resolve({}),
      },
    }
    const win = {
      location: { origin: 'https://zen.example.test', href: 'https://zen.example.test/', pathname: '/', search: '' },
      matchMedia: (q) => ({ matches: activeModes.has(q) }),
      PushManager: function PushManager() {},
      Notification: Object.assign(function FakeNotification() {}, {
        permission,
        requestPermission: async () => permission,
      }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {} },
      navigator: nav,
      document: doc,
      addEventListener() {},
      dispatchEvent: () => true,
      fetch: async () => new Response('{}', { status: 200 }),
      __DSH_PWA__: { lang: 'en', vapid: 'test-vapid-key' },
    }
    const sandbox = {
      window: win,
      location: win.location,
      document: doc,
      navigator: nav,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Number,
      Boolean,
      String,
      Error,
      isFinite,
      fetch: (...args) => win.fetch(...args),
      setTimeout: () => 1,
      clearTimeout() {},
      setInterval: () => 1,
      clearInterval() {},
      atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
      console,
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    return { win, nav, doc, body, activeModes, pwa: win.__DSH_PWA__ }
  }

  // 1. iPadOS 13+ Safari (non-standalone): treated as iOS needing Home Screen install
  const ipadEnv = createInjectEnv({ userAgent: macSafariUa, maxTouchPoints: 5, permission: 'denied' })
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'unsupported')
  await assert.rejects(() => ipadEnv.pwa.subscribe(), (err) => err.pushReason === 'unsupported')
  ipadEnv.pwa.askPush(true)
  const iosCard = ipadEnv.body.children.find((c) => c.id === 'dsh-pwa-notif-hint')
  assert.ok(iosCard && iosCard.innerHTML.includes('Home Screen'), 'iPadOS Safari shows Home Screen push guidance')

  // 2. Dynamic standalone evaluation in inject.js: fullscreen, standalone, navigator.standalone, android-app://
  ipadEnv.activeModes.add('(display-mode: fullscreen)')
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'permission-denied', 'fullscreen display-mode unlocks iPadOS push dynamically')
  await assert.rejects(() => ipadEnv.pwa.subscribe(), (err) => err.pushReason === 'permission-denied')
  ipadEnv.activeModes.clear()
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'unsupported')

  ipadEnv.activeModes.add('(display-mode: standalone)')
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'permission-denied')
  ipadEnv.activeModes.clear()

  ipadEnv.nav.standalone = true
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'permission-denied')
  ipadEnv.nav.standalone = false

  ipadEnv.doc.referrer = 'android-app://com.example.zen'
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'permission-denied')
  ipadEnv.doc.referrer = ''
  assert.equal(ipadEnv.pwa.classifyPushFailure(new Error('x')), 'unsupported')

  // 3. Desktop macOS Safari (maxTouchPoints <= 1): NOT treated as iOS
  for (const touchPoints of [0, 1]) {
    const macEnv = createInjectEnv({ userAgent: macSafariUa, maxTouchPoints: touchPoints, permission: 'denied' })
    assert.equal(macEnv.pwa.classifyPushFailure(new Error('x')), 'permission-denied', `desktop macOS (touchPoints=${touchPoints}) must not be treated as iOS`)
    await assert.rejects(() => macEnv.pwa.subscribe(), (err) => err.pushReason === 'permission-denied')
  }
})
