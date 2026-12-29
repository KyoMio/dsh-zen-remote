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
import {
  createHookRuntime,
  findAll,
  findOne,
  loadClientModules,
  makeJsxRuntime,
  textOf,
} from './helpers/client-bundle-harness.mjs'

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

  // iPadOS 13+ Safari reports a desktop Macintosh UA with maxTouchPoints > 1.
  const ipadOsSafariUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
  assert.equal(detectPwaInstallPlatform(ipadOsSafariUa, false, 5), 'ios-safari', 'iPadOS 13+ Safari with multi-touch maps to ios-safari')
  assert.equal(detectPwaInstallPlatform(ipadOsSafariUa, false, 0), 'other-mobile', 'macOS desktop Safari without multi-touch is not treated as iOS')
  assert.equal(detectPwaInstallPlatform(ipadOsSafariUa, false, 1), 'other-mobile', 'single touch point is not treated as iPadOS')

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

  // Overseas in-app WebViews and Android WebView wv marker.
  for (const ua of [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS]',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 FBAV/450.0.0.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Line/15.0.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
  ]) {
    assert.equal(isInAppWebViewUserAgent(ua), true, ua)
    assert.equal(detectPwaInstallPlatform(ua, false), 'in-app-webview', ua)
  }

  // Negatives: an app named ExampleXhsClient is not Xiaohongshu, and an iOS
  // standalone PWA without "Safari/" must not be mistaken for a WebView.
  const exampleXhsClient = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36 ExampleXhsClient/1.0'
  const iosStandaloneNoSafari = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
  for (const ua of [exampleXhsClient, iosStandaloneNoSafari]) {
    assert.equal(isInAppWebViewUserAgent(ua), false, ua)
    assert.notEqual(detectPwaInstallPlatform(ua, false), 'in-app-webview', ua)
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
    'pwaInstallCopyFailed',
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

test('gateway pairing page labels inputs, drops repeated first-load note, and mobile boot shell keeps first-load note in zh and en', async (t) => {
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
  assert.doesNotMatch(zhPair.body, /data-pwa-load-hint="1"/, 'pairing page omits repeated bottom first-load disclaimer')
  assert.match(zhPair.body, /<label for="code">配对码<\/label>/)
  assert.match(zhPair.body, /<label for="name">设备名（可选）<\/label>/)
  assert.match(zhPair.body, /input#code::placeholder\{[^}]*letter-spacing:0/)
  assert.match(zhPair.body, /<button class="btn" id="go">确认连接<\/button>/)
  assert.match(zhPair.body, /DeepSeek Harness/)
  assert.doesNotMatch(zhPair.body, /电脑端 DSH/)

  const enPair = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
  })
  assert.equal(enPair.status, 401)
  assert.doesNotMatch(enPair.body, /data-pwa-load-hint="1"/, 'English pairing page omits repeated bottom first-load disclaimer')
  assert.match(enPair.body, /<label for="code">Pairing code<\/label>/)
  assert.match(enPair.body, /<label for="name">Device name \(optional\)<\/label>/)
  assert.match(enPair.body, /<button class="btn" id="go">Connect<\/button>/)
  assert.match(enPair.body, /DeepSeek Harness/)
  assert.doesNotMatch(enPair.body, /on the DSH Plugins page/)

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

test('MobileHome: pwa-install-sheet joins history-nav with one-direction dismiss and no extra popstate on session entry', () => {
  const mobileHomeSrc = readFileSync(new URL('../src/client/MobileHome.tsx', import.meta.url), 'utf8')
  assert.match(mobileHomeSrc, /const PWA_INSTALL_LAYER = 'pwa-install-sheet'/)
  assert.match(mobileHomeSrc, /if \(hasLayer\(PWA_INSTALL_LAYER\)\) \{\s*popLayer\(PWA_INSTALL_LAYER\)/)
  assert.match(mobileHomeSrc, /if \(showPwaInstallGuide && !hasLayer\(SESSION_LAYER\) && !isPwaAuthLost\(\)\) \{\s*pushLayer\(\{\s*id: PWA_INSTALL_LAYER/)
  assert.match(mobileHomeSrc, /if \(view === 'home' && hasLayer\(PWA_INSTALL_LAYER\) && !hasLayer\(SESSION_LAYER\)\) \{\s*popLayer\(PWA_INSTALL_LAYER\)/)
})

test('MobileHome: PWA install guide copy failure surfaces neutral alert, safely focuses/selects once, suppresses stale attempts, and resets on close/retry', async (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const savedLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const savedHistory = Object.getOwnPropertyDescriptor(globalThis, 'history')
  const savedIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
  const savedFetch = globalThis.fetch
  let runtime = null
  t.after(() => {
    runtime?.cleanup()
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    restore('window', savedWindow)
    restore('document', savedDocument)
    restore('navigator', savedNavigator)
    restore('location', savedLocation)
    restore('localStorage', savedLocalStorage)
    restore('history', savedHistory)
    restore('isSecureContext', savedIsSecureContext)
    globalThis.fetch = savedFetch
  })

  // Neutral bilingual wording must not falsely claim text is already selected (M6).
  assert.doesNotMatch(zh.pwaInstallCopyFailed, /已为你选中/)
  assert.doesNotMatch(en.pwaInstallCopyFailed, /\bis selected\b/i)

  const pendingWrites = []
  let execCommandCalls = 0
  let execCommandResult = false
  const localData = new Map()
  const localStore = {
    getItem: (k) => (localData.has(k) ? localData.get(k) : null),
    setItem: (k, v) => { localData.set(k, String(v)) },
    removeItem: (k) => { localData.delete(k) },
  }
  const navStub = {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.40',
    maxTouchPoints: 5,
    onLine: true,
    clipboard: {
      writeText: (text) => new Promise((resolve, reject) => {
        pendingWrites.push({ text, resolve, reject })
      }),
    },
  }
  const appendedTextareas = []
  const bodyStub = {
    appendChild(node) { appendedTextareas.push(node); return node },
    removeChild(node) { return node },
  }
  const docStub = {
    referrer: '',
    visibilityState: 'visible',
    documentElement: { dataset: { lanDevice: '1' } },
    body: bodyStub,
    head: { appendChild() {}, querySelector: () => null },
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
    createElement(tag) {
      if (tag === 'textarea') {
        return {
          value: '',
          readOnly: false,
          style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
          setAttribute() {},
          focus() {},
          select() {},
          setSelectionRange() {},
        }
      }
      return { style: {}, setAttribute() {} }
    },
    execCommand(cmd) {
      if (cmd === 'copy') execCommandCalls += 1
      return execCommandResult
    },
    addEventListener() {},
    removeEventListener() {},
  }
  const windowStub = {
    __DSH_PWA__: { viaGateway: true },
    innerWidth: 390,
    location: {
      href: 'https://pwa.example.test/?session=s1',
      origin: 'https://pwa.example.test',
      protocol: 'https:',
      pathname: '/',
      search: '?session=s1',
      hash: '',
      reload() {},
    },
    matchMedia: (q) => ({ matches: String(q).includes('max-width'), addEventListener() {}, removeEventListener() {} }),
    localStorage: localStore,
    navigator: navStub,
    document: docStub,
    history: { pushState() {}, replaceState() {}, back() {} },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (id) => globalThis.clearInterval(id),
  }
  Object.defineProperty(globalThis, 'window', { value: windowStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: navStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: localStore, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'history', { value: windowStub.history, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true })
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })

  runtime = createHookRuntime()
  const mods = loadClientModules({ home: './client/MobileHome.js' }, {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, windowStub)

  const storeState = { view: 'home', workspace: 'all' }
  const props = {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
    useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel('connected'),
    actions: { filter() {}, show(v) { storeState.view = v } },
    openSession() {},
    startSession() {},
    downloadSessionLog() {},
    archiveSession: async () => {},
    openPluginsPanel() {},
    t: (key) => zh[key] ?? key,
  }

  let focusCalls = 0
  let selectCalls = 0
  let selectShouldThrow = false
  let currentTree = null
  const inputNode = {
    isConnected: true,
    focus() {
      focusCalls += 1
      const inputEl = findOne(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-url')
      inputEl?.props?.onFocus?.({ currentTarget: inputNode })
    },
    select() {
      selectCalls += 1
      if (selectShouldThrow) throw new Error('WebView select blocked')
    },
  }
  const render = () => {
    currentTree = runtime.render(mods.home.MobileHome, props)
    const inputEl = findAll(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-url')[0]
    if (inputEl && inputEl.props?.ref) {
      inputEl.props.ref.current = inputNode
    }
    return currentTree
  }
  const flush = async () => {
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
      render()
    }
  }

  await flush()
  const copyBtn = () => findOne(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-copy')
  const copyHint = () => findOne(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-copy-hint')
  assert.ok(copyBtn(), 'PWA install copy button renders')
  assert.equal(copyHint().props['data-tone'], undefined)

  // 1) Real copy failure: writeText rejects AND execCommand('copy') returns false -> error hint + focus/select once.
  copyBtn().props.onClick()
  assert.equal(pendingWrites.length, 1)
  assert.equal(pendingWrites[0].text, 'https://pwa.example.test/?session=s1')
  pendingWrites[0].reject(new Error('denied'))
  await flush()
  assert.equal(execCommandCalls, 1, 'execCommand fallback path was actually executed')
  assert.equal(copyHint().props['data-tone'], 'error')
  assert.equal(copyHint().props.role, 'alert')
  assert.equal(textOf(copyHint()), zh.pwaInstallCopyFailed)
  assert.equal(focusCalls, 1, 'focus called once on real copy failure')
  assert.equal(selectCalls, 1, 'select called exactly once (no double select via onFocus)')

  // 2) Restricted WebView where select() throws: neither copy failure nor direct onFocus leaks an uncaught error (M5).
  selectShouldThrow = true
  const urlInputEl = findOne(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-url')
  assert.doesNotThrow(() => urlInputEl.props.onFocus({ currentTarget: inputNode }))
  assert.equal(selectCalls, 2)
  copyBtn().props.onClick()
  pendingWrites[1].reject(new Error('denied again'))
  await flush()
  assert.equal(focusCalls, 2)
  assert.equal(selectCalls, 3, 'copy failure calls select once even when select throws')
  assert.equal(copyHint().props['data-tone'], 'error')
  selectShouldThrow = false

  // 3) Stale out-of-order attempt: click #1 pending, click #2 succeeds first, then click #1 settles -> must NOT steal focus/selection or set error (M1).
  copyBtn().props.onClick()
  copyBtn().props.onClick()
  assert.equal(pendingWrites.length, 4)
  pendingWrites[3].resolve()
  await flush()
  assert.equal(copyHint().props['data-tone'], undefined, 'successful retry clears error hint')
  assert.equal(textOf(copyBtn()), zh.pwaInstallCopied)
  const focusBeforeStale = focusCalls
  const selectBeforeStale = selectCalls
  pendingWrites[2].resolve()
  await flush()
  assert.equal(focusCalls, focusBeforeStale, 'stale request must not steal focus')
  assert.equal(selectCalls, selectBeforeStale, 'stale request must not trigger selection')
  assert.equal(copyHint().props['data-tone'], undefined)

  // 4) Closing guide while copy is in-flight prevents fallback/error/focus on reopen (M1 + reset).
  copyBtn().props.onClick()
  assert.equal(pendingWrites.length, 5)
  const dismissBtn = findOne(currentTree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-secondary')
  dismissBtn.props.onClick()
  await flush()
  const execBeforeCloseReject = execCommandCalls
  pendingWrites[4].reject(new Error('late reject after close'))
  await flush()
  assert.equal(execCommandCalls, execBeforeCloseReject, 'closed guide aborts execCommand fallback')
  assert.equal(focusCalls, focusBeforeStale, 'closed guide does not focus input')
  assert.equal(selectCalls, selectBeforeStale, 'closed guide does not select input')

  const homeCssSrc = readFileSync(new URL('../src/client/styles/home.css.ts', import.meta.url), 'utf8')
  assert.match(homeCssSrc, /\[data-mobile-nav="pwa-install-copy-hint"\]\[data-tone="error"\]/)
})

test('MobileHome: crossing 768px breakpoint in both directions on the same mounted instance keeps hook count/order invariant and resets copy state', async (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const savedLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const savedHistory = Object.getOwnPropertyDescriptor(globalThis, 'history')
  const savedIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
  const savedFetch = globalThis.fetch
  const runtimes = []
  t.after(() => {
    for (const rt of runtimes) rt.cleanup()
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    restore('window', savedWindow)
    restore('document', savedDocument)
    restore('navigator', savedNavigator)
    restore('location', savedLocation)
    restore('localStorage', savedLocalStorage)
    restore('history', savedHistory)
    restore('isSecureContext', savedIsSecureContext)
    globalThis.fetch = savedFetch
  })

  const runBreakpointScenario = async (initialWidth, widthsToVisit, { exerciseCopyError = false } = {}) => {
    let viewportWidth = initialWidth
    const mqlEntries = []
    const evaluateQuery = (q) => {
      const s = String(q)
      if (s.includes('max-width: 767px')) return viewportWidth <= 767
      if (s.includes('min-width: 768px') && s.includes('max-width: 1023px')) {
        return viewportWidth >= 768 && viewportWidth <= 1023
      }
      return false
    }
    const localData = new Map()
    const localStore = {
      getItem: (k) => (localData.has(k) ? localData.get(k) : null),
      setItem: (k, v) => { localData.set(k, String(v)) },
      removeItem: (k) => { localData.delete(k) },
    }
    const navStub = {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) MicroMessenger/8.0.40',
      maxTouchPoints: 5,
      onLine: true,
      clipboard: {
        writeText: () => Promise.reject(new Error('denied')),
      },
    }
    const docStub = {
      referrer: '',
      visibilityState: 'visible',
      documentElement: { dataset: { lanDevice: '1' } },
      body: { appendChild: (n) => n, removeChild: (n) => n },
      head: { appendChild() {}, querySelector: () => null },
      querySelector: () => null,
      querySelectorAll: () => [],
      activeElement: null,
      createElement: () => ({
        value: '',
        readOnly: false,
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      }),
      execCommand: () => false,
      addEventListener() {},
      removeEventListener() {},
    }
    const windowStub = {
      __DSH_PWA__: { viaGateway: true },
      get innerWidth() { return viewportWidth },
      location: {
        href: 'https://pwa.example.test/?session=s1',
        origin: 'https://pwa.example.test',
        protocol: 'https:',
        pathname: '/',
        search: '?session=s1',
        hash: '',
        reload() {},
      },
      matchMedia: (q) => {
        const listeners = new Set()
        const entry = {
          query: q,
          get matches() { return evaluateQuery(q) },
          addEventListener(type, fn) { if (type === 'change') listeners.add(fn) },
          removeEventListener(type, fn) { if (type === 'change') listeners.delete(fn) },
          notify() {
            const matches = evaluateQuery(q)
            for (const fn of [...listeners]) fn({ matches, media: q })
          },
        }
        mqlEntries.push(entry)
        return entry
      },
      localStorage: localStore,
      navigator: navStub,
      document: docStub,
      history: { pushState() {}, replaceState() {}, back() {} },
      addEventListener() {},
      removeEventListener() {},
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (id) => globalThis.clearTimeout(id),
      setInterval: (...args) => globalThis.setInterval(...args),
      clearInterval: (id) => globalThis.clearInterval(id),
    }
    Object.defineProperty(globalThis, 'window', { value: windowStub, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', { value: navStub, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'localStorage', { value: localStore, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'history', { value: windowStub.history, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true })
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })

    const runtime = createHookRuntime()
    runtimes.push(runtime)
    let expectedHooks = null
    let currentRenderHooks = []
    const strictReact = {}
    for (const [name, fn] of Object.entries(runtime.react)) {
      strictReact[name] = typeof fn === 'function'
        ? (...args) => {
            currentRenderHooks.push(name)
            return fn(...args)
          }
        : fn
    }

    const mods = loadClientModules({ home: './client/MobileHome.js' }, {
      react: strictReact,
      'react/jsx-runtime': makeJsxRuntime(),
      '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
    }, windowStub)

    const storeState = { view: 'home', workspace: 'all' }
    const props = {
      useStore: (sel) => sel(storeState),
      useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
      useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
      useSessionPendingInteraction: (sel) => sel(new Map()),
      useConnectionState: (sel) => sel('connected'),
      actions: { filter() {}, show(v) { storeState.view = v } },
      openSession() {},
      startSession() {},
      downloadSessionLog() {},
      archiveSession: async () => {},
      openPluginsPanel() {},
      t: (key) => zh[key] ?? key,
    }

    let tree = null
    const renderStrict = () => {
      currentRenderHooks = []
      tree = runtime.render(mods.home.MobileHome, props)
      if (expectedHooks === null) {
        expectedHooks = [...currentRenderHooks]
      } else {
        if (currentRenderHooks.length < expectedHooks.length) {
          throw new Error(`Rendered fewer hooks than expected (${currentRenderHooks.length} < ${expectedHooks.length}) at ${viewportWidth}px`)
        }
        if (currentRenderHooks.length > expectedHooks.length) {
          throw new Error(`Rendered more hooks than during the previous render (${currentRenderHooks.length} > ${expectedHooks.length}) at ${viewportWidth}px`)
        }
        assert.deepEqual(currentRenderHooks, expectedHooks, `hook order changed at ${viewportWidth}px`)
      }
      return tree
    }
    const flush = async () => {
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve()
        renderStrict()
      }
    }
    const resizeTo = async (nextWidth) => {
      viewportWidth = nextWidth
      for (const entry of mqlEntries) entry.notify()
      await flush()
    }

    await flush()
    if (exerciseCopyError) {
      const copyBtn = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-copy')
      copyBtn.props.onClick()
      await flush()
      const hint = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-copy-hint')
      assert.equal(hint.props['data-tone'], 'error')
    }

    for (const width of widthsToVisit) {
      await resizeTo(width)
    }

    if (exerciseCopyError) {
      const hintAfterReturn = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-copy-hint')
      assert.equal(hintAfterReturn.props['data-tone'], undefined, 'leaving phone breakpoint resets stale copy error')
    }
  }

  // Phone -> Tablet/Desktop -> Phone (390 -> 844 -> 1200 -> 767 -> 768 -> 767)
  await runBreakpointScenario(390, [844, 1200, 767, 768, 767], { exerciseCopyError: true })
  // Tablet/Desktop -> Phone -> Tablet (844 -> 390 -> 768 -> 767 -> 768)
  await runBreakpointScenario(844, [390, 768, 767, 768])
})

test('MobileHome: PWA install guide uses simplified title, single description without callout boxes, and dismisses on Escape (even after stale history reload)', async (t) => {
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const savedLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const savedHistory = Object.getOwnPropertyDescriptor(globalThis, 'history')
  const savedFetch = globalThis.fetch
  let runtime = null
  t.after(() => {
    runtime?.cleanup()
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    restore('window', savedWindow)
    restore('document', savedDocument)
    restore('navigator', savedNavigator)
    restore('location', savedLocation)
    restore('localStorage', savedLocalStorage)
    restore('history', savedHistory)
    globalThis.fetch = savedFetch
  })

  assert.equal(zh.pwaInstallTitle, '添加到主屏幕')
  assert.equal(en.pwaInstallTitle, 'Add to Home Screen')

  const localData = new Map()
  const localStore = {
    getItem: (k) => (localData.has(k) ? localData.get(k) : null),
    setItem: (k, v) => { localData.set(k, String(v)) },
    removeItem: (k) => { localData.delete(k) },
  }
  const winListeners = new Map()
  const docListeners = new Map()
  const historyEntries = [{ state: { dshNav: 1 } }]
  let historyIdx = 0
  const historyStub = {
    get state() { return historyEntries[historyIdx]?.state ?? null },
    pushState(state) {
      historyEntries.length = historyIdx + 1
      historyEntries.push({ state })
      historyIdx += 1
    },
    replaceState(state) {
      historyEntries[historyIdx] = { state }
    },
    back() {
      if (historyIdx <= 0) return
      historyIdx -= 1
      for (const fn of [...(winListeners.get('popstate') ?? [])]) {
        fn({ state: historyEntries[historyIdx].state })
      }
    },
  }
  const navStub = {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    maxTouchPoints: 5,
    onLine: true,
  }
  const docStub = {
    referrer: '',
    visibilityState: 'visible',
    documentElement: { dataset: { lanDevice: '1' } },
    body: { appendChild: (n) => n, removeChild: (n) => n },
    head: { appendChild() {}, querySelector: () => null },
    querySelector: () => null,
    querySelectorAll: () => [],
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }
  const windowStub = {
    __DSH_PWA__: { viaGateway: true },
    innerWidth: 390,
    location: { href: 'https://pwa.example.test/', origin: 'https://pwa.example.test', protocol: 'https:', pathname: '/', search: '', hash: '', reload() {} },
    matchMedia: (q) => ({ matches: String(q).includes('max-width'), addEventListener() {}, removeEventListener() {} }),
    localStorage: localStore,
    navigator: navStub,
    document: docStub,
    history: historyStub,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn)
    },
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (id) => globalThis.clearInterval(id),
  }
  Object.defineProperty(globalThis, 'window', { value: windowStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: navStub, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'location', { value: windowStub.location, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: localStore, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'history', { value: historyStub, configurable: true, writable: true })
  globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({}) })

  runtime = createHookRuntime()
  const mods = loadClientModules({ home: './client/MobileHome.js' }, {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }, windowStub)

  const storeState = { view: 'home', workspace: 'all' }
  const props = {
    useStore: (sel) => sel(storeState),
    useSessions: (sel) => sel({ ids: [], byId: {}, phase: 'ready' }),
    useWorkspaces: (sel) => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null }),
    useSessionPendingInteraction: (sel) => sel(new Map()),
    useConnectionState: (sel) => sel('connected'),
    actions: { filter() {}, show(v) { storeState.view = v } },
    openSession() {},
    startSession() {},
    downloadSessionLog() {},
    archiveSession: async () => {},
    openPluginsPanel() {},
    t: (key) => zh[key] ?? key,
  }

  let tree = null
  const flush = async () => {
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve()
      tree = runtime.render(mods.home.MobileHome, props)
    }
  }

  await flush()
  const sheet = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-sheet')
  assert.ok(sheet, 'PWA install guide sheet is open initially')
  assert.equal(textOf(findOne(sheet, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-title')), '添加到主屏幕')
  assert.equal(textOf(findOne(sheet, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-desc')), zh.pwaInstallDesc)
  assert.equal(findAll(sheet, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-note').length, 0, 'stacked blue callout boxes are removed')

  // Escape via document keydown dismisses even when initial history.state carried stale { dshNav: 1 }.
  let prevented = false
  for (const fn of [...(docListeners.get('keydown') ?? [])]) {
    fn({ key: 'Escape', preventDefault() { prevented = true }, stopPropagation() {} })
  }
  await flush()
  assert.equal(prevented, true)
  assert.equal(findAll(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-sheet').length, 0, 'document Escape dismisses PWA install guide')
  assert.ok(localData.has('dsh-pwa-install-snooze'), 'Escape dismissal writes snooze')

  // Reopen manually and dismiss via sheet onKeyDown Escape.
  findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'home-install').props.onClick()
  await flush()
  const reopened = findOne(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-sheet')
  assert.ok(reopened, 'manual open shows PWA install guide again')
  let sheetPrevented = false
  let nativeStopped = false
  reopened.props.onKeyDown({
    key: 'Escape',
    preventDefault() { sheetPrevented = true },
    stopPropagation() {},
    nativeEvent: { stopPropagation() { nativeStopped = true } },
  })
  await flush()
  assert.equal(sheetPrevented, true)
  assert.equal(nativeStopped, true)
  assert.equal(findAll(tree, (n) => n.props?.['data-mobile-nav'] === 'pwa-install-sheet').length, 0, 'sheet onKeyDown Escape dismisses PWA install guide')
})
