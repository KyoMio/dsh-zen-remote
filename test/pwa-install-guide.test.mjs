import assert from 'node:assert/strict'
import http from 'node:http'
import { createRequire } from 'node:module'
import test from 'node:test'
import {
  PWA_INSTALL_SNOOZE_MS,
  detectPwaInstallPlatform,
  isPwaGatewayContext,
  isStandaloneDisplayMode,
  readPwaInstallSnooze,
  shouldShowPwaInstallGuide,
  writePwaInstallSnooze,
} from '../src/client/pwa-install-guide.ts'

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

test('detectPwaInstallPlatform: distinguishes native prompt, iOS Safari, iOS non-Safari, and other browsers', () => {
  const androidChromeUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
  const iosSafariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
  const iosChromeUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1'
  const iosWeChatUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50'

  assert.equal(detectPwaInstallPlatform(androidChromeUa, true), 'native-prompt')
  assert.equal(detectPwaInstallPlatform(iosSafariUa, false), 'ios-safari')
  assert.equal(detectPwaInstallPlatform(iosChromeUa, false), 'ios-other')
  assert.equal(detectPwaInstallPlatform(iosWeChatUa, false), 'ios-other')
  assert.equal(detectPwaInstallPlatform(androidChromeUa, false), 'other-mobile')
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
  assert.match(zhPair.body, /首次加载需耐心等待/)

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
  assert.match(zhApp.body, /class="zb-tip">首次加载需耐心等待，后续加载将会更快</)
  assert.match(zhApp.body, /dsh-pwa:install-prompt-ready/)

  const enApp = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie, 'accept-language': 'en-US,en;q=0.9', accept: 'text/html' },
  })
  assert.equal(enApp.status, 200)
  assert.match(enApp.body, /class="zb-tip">First load may take a moment; subsequent visits will be much faster</)
})
