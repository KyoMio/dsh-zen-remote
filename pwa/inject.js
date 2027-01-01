(function () {
  'use strict'
  if (!window.__DSH_PWA__) window.__DSH_PWA__ = {}
  if (typeof window.__DSH_PWA__.quotaBannerMounted !== 'boolean') window.__DSH_PWA__.quotaBannerMounted = false
  if (typeof window.__DSH_PWA__.quotaBannerOwned !== 'boolean') window.__DSH_PWA__.quotaBannerOwned = false
  var VAPID_PAGE_ID = 'p' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  var vapidSentWorkers = typeof WeakMap === 'function' ? new WeakMap() : null

  window.addEventListener('beforeinstallprompt', function (e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    window.__DSH_PWA__.deferredInstallPrompt = e
    window.dispatchEvent(new CustomEvent('dsh-pwa:install-prompt-ready'))
  })
  window.addEventListener('appinstalled', function () {
    window.__DSH_PWA__.deferredInstallPrompt = null
    window.dispatchEvent(new CustomEvent('dsh-pwa:app-installed'))
  })

  var LANG = window.__DSH_PWA__.lang === 'en' || window.__DSH_PWA__.lang === 'zh'
    ? window.__DSH_PWA__.lang
    : (String(navigator.language || '').toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en')
  var T_TABLES = {
    zh: {
      unsupported: '当前浏览器不支持推送通知',
      unsupportedPush: '当前浏览器不支持 Web Push 通知',
      denied: '通知权限已被拒绝，请到浏览器/系统的站点设置里重新允许',
      failed: '开启失败：',
      pushUnavailableTitle: '推送暂不可用',
      pushReasonUnsupported: '当前浏览器不支持 Web Push，或尚未把页面添加到主屏幕。',
      pushReasonChannelUnreachable: '无法连接推送通道（常见于无 Google 服务的安卓设备或网络受限环境）。',
      pushReasonPermissionDenied: '通知权限已被拒绝，请到浏览器或系统的站点设置里重新允许。',
      pushReasonVapidInvalid: '服务器推送配置无效（VAPID 公钥或联系地址不合法）。请打开 DSH 设置 → Zen Remote → 推送，把「推送联系人」设为真实邮箱（mailto:you@example.com）。',
      pushReasonVapidMissing: '服务器推送联系人配置无效（如 localhost 或格式错误），当前已自动回退使用内置默认联系人（mailto:support@zen-remote.com）以保持 iOS 推送可用。请打开 DSH 设置 → Zen Remote → 推送，把「推送联系人」修正为真实邮箱（mailto:you@example.com），或留空恢复默认。',
      pushBrowserGuidance: '建议改用系统浏览器（Safari / Chrome）打开并添加到主屏幕后再开启推送；推送不可用期间，应用内前台提醒会继续工作。',
      pushReminderBody: '智能体已完成当前任务',
      cardTitle: '任务完成提醒',
      cardBody: '开启后，智能体干完活会推送通知到这台设备，即使你切到别的 App。通知不含对话内容。',
      iosBody: '在 iPhone 上，推送通知只对「添加到主屏幕」后的应用生效。请先通过浏览器分享菜单添加到主屏幕（推荐使用 Safari），再从主屏图标打开本页。',
      on: '开启',
      off: '暂不',
      close: '知道了',
      preparing: '正在准备工作区…',
      slow: '加载时间较长，可以继续等待或重试',
      bootFailed: '页面加载失败，请重试',
      offline: '网络已断开，请检查网络连接',
      desktopOffline: '电脑端未在线，请确认电脑已唤醒',
      edgeOutage: '暂时无法连接，请稍后重试',
      paused: '托管接入已暂停，请检查电脑端状态',
      authLost: '配对已失效，请重新配对',
      pair: '重新配对',
      updateAvailable: 'PWA应用可更新',
      refresh: '刷新',
      later: '稍后',
      retry: '重试',
      retrying: '正在重试…',
      stillUnreachable: '仍无法连接，请检查网络后重试',
      quotaWarn: '本月中转流量已用 {pct}%',
      quotaCritical: '本月中转流量即将用尽（已用 {pct}%）',
      quotaPackWarn: '高速流量包已用 {pct}%',
      quotaPackCritical: '高速流量包即将用尽（{pct}%）',
      quotaExhaustedSoft: '本月流量已达上限，当前连接速率受限',
      quotaExhaustedSoftTopup: '本月流量已达上限，购买流量包以恢复高速连接',
      quotaExhaustedSoftUpgrade: '本月流量已达上限，升级套餐以恢复高速连接',
      quotaExhaustedHard: '中转流量已耗尽，中转已暂停',
      quotaLegacyExhausted: '本月网关中转流量限额已用尽，中转已暂停；局域网与端到端直连通道不受影响。',
      quotaActionTopup: '流量包',
      quotaActionPlans: '查看套餐',
      quotaDismiss: '今日不再提示',
      quotaSnooze7d: '7天不再提醒',
      quotaClose: '关闭'
    },
    en: {
      unsupported: 'This browser does not support push notifications',
      unsupportedPush: 'This browser does not support Web Push notifications',
      denied: 'Notification permission was denied. Please allow it again in the browser or system site settings.',
      failed: 'Enable failed: ',
      pushUnavailableTitle: 'Push unavailable',
      pushReasonUnsupported: 'This browser does not support Web Push, or the page has not been added to the Home Screen yet.',
      pushReasonChannelUnreachable: 'Cannot reach the push channel (common on Android devices without Google services or on restricted networks).',
      pushReasonPermissionDenied: 'Notification permission was denied. Please allow it again in the browser or system site settings.',
      pushReasonVapidInvalid: 'The server push configuration is invalid (VAPID public key or contact subject). Open DSH Settings → Zen Remote → Push and set "Push contact" to a real email (mailto:you@example.com).',
      pushReasonVapidMissing: 'The server push contact is invalid (for example localhost or a malformed address). The built-in default contact (mailto:support@zen-remote.com) is used automatically so iOS push keeps working. Open DSH Settings → Zen Remote → Push and fix "Push contact" to a real email (mailto:you@example.com), or clear it to restore the default.',
      pushBrowserGuidance: 'Open this page in your system browser (Safari / Chrome), add it to the Home Screen, and enable push again. In-app foreground reminders keep working while push is unavailable.',
      pushReminderBody: 'Your agent finished the current task',
      cardTitle: 'Task Completion Reminder',
      cardBody: 'When enabled, the agent will push a notification to this device when it finishes work, even if you switch to another app. Notifications do not include conversation content.',
      iosBody: 'On iPhone, push notifications only work for apps added to the Home Screen. First add this page to your Home Screen from your browser’s Share menu (Safari recommended), then open it from the Home Screen icon.',
      on: 'Enable',
      off: 'Not now',
      close: 'Got it',
      preparing: 'Preparing your workspace…',
      slow: 'This is taking longer than usual. You can wait or retry.',
      bootFailed: 'The page couldn’t load. Please try again.',
      offline: 'You’re offline. Check your connection.',
      desktopOffline: 'Your computer is offline. Check that it’s awake.',
      edgeOutage: 'Unable to connect. Please try again later.',
      paused: 'Hosted access is paused. Check your computer.',
      authLost: 'Your pairing has expired. Pair this device again.',
      pair: 'Pair again',
      updateAvailable: 'PWA update available',
      refresh: 'Refresh',
      later: 'Later',
      retry: 'Retry',
      retrying: 'Retrying…',
      stillUnreachable: 'Still unable to connect. Check your network and try again.',
      quotaWarn: 'Relay data {pct}% used this month',
      quotaCritical: 'Relay data almost used up ({pct}% used)',
      quotaPackWarn: 'Traffic pack {pct}% used',
      quotaPackCritical: 'Traffic pack almost used up ({pct}%)',
      quotaExhaustedSoft: 'Monthly traffic limit reached. Relay speed is currently limited.',
      quotaExhaustedSoftTopup: 'Monthly traffic limit reached. Purchase a traffic pack to restore high-speed relay.',
      quotaExhaustedSoftUpgrade: 'Monthly traffic limit reached. Upgrade your plan to restore high-speed relay.',
      quotaExhaustedHard: 'Relay data is exhausted — relay is paused',
      quotaLegacyExhausted: 'Monthly gateway relay quota is exhausted — relay is paused; LAN and direct peer links keep working.',
      quotaActionTopup: 'Traffic pack',
      quotaActionPlans: 'Plans',
      quotaDismiss: 'Dismiss today',
      quotaSnooze7d: 'Hide 7d',
      quotaClose: 'Close'
    }
  }
  var T = T_TABLES[LANG] || T_TABLES.zh
  function quotaText(key, params) {
    var current = T && T[key] !== undefined ? T[key] : undefined
    if (current === undefined) {
      var fallback = T_TABLES.en[key] !== undefined ? T_TABLES.en[key] : T_TABLES.zh[key]
      current = fallback !== undefined ? fallback : key
    }
    var text = String(current)
    if (params) {
      for (var name in params) {
        if (Object.prototype.hasOwnProperty.call(params, name)) {
          text = text.split('{' + name + '}').join(String(params[name]))
        }
      }
    }
    return text
  }

  // Explicit scope: '/' — the script lives at /pwa/sw.js, so its default
  // scope is only /pwa/ and it would never control the app itself (start_url
  // "/"). The gateway sends Service-Worker-Allowed: / with the sw.js
  // response so Chrome permits a scope wider than the script's own directory.
  var shellWarmReady = false
  var shellWarmWaiters = []
  var shellWarmFallbackTimer = null
  var wsObserved = false
  var wsReady = false
  var warmSignalGeneration = 0

  function activeSwWorker() {
    try {
      var pwa = window.__DSH_PWA__
      var reg = pwa && pwa.reg
      if (reg && reg.active && typeof reg.active.postMessage === 'function') return Promise.resolve(reg.active)
      var ctrl = navigator.serviceWorker && navigator.serviceWorker.controller
      if (ctrl && typeof ctrl.postMessage === 'function') return Promise.resolve(ctrl)
      if (navigator.serviceWorker && navigator.serviceWorker.ready && typeof navigator.serviceWorker.ready.then === 'function') {
        return navigator.serviceWorker.ready.then(function (readyReg) {
          return (readyReg && readyReg.active) || null
        }).catch(function () { return null })
      }
    } catch (e) {}
    return Promise.resolve(null)
  }
  function postToActiveSw(payload) {
    if (authLost) return Promise.resolve(false)
    var generation = warmSignalGeneration
    var worker = null
    try {
      var pwa = window.__DSH_PWA__
      var reg = pwa && pwa.reg
      if (reg && reg.active && typeof reg.active.postMessage === 'function') worker = reg.active
      else {
        var ctrl = navigator.serviceWorker && navigator.serviceWorker.controller
        if (ctrl && typeof ctrl.postMessage === 'function') worker = ctrl
      }
    } catch (e) {}
    if (worker) {
      try {
        worker.postMessage(payload)
        return Promise.resolve(true)
      } catch (e) {}
    }
    return activeSwWorker().then(function (readyWorker) {
      if (authLost || generation !== warmSignalGeneration) return false
      if (readyWorker && typeof readyWorker.postMessage === 'function') {
        try { readyWorker.postMessage(payload) } catch (e) {}
      }
      return true
    })
  }
  function postVapidToSw(worker) {
    if (authLost) return
    var pwa = window.__DSH_PWA__
    if (!pwa || !pwa.vapid) return
    if (!worker || typeof worker.postMessage !== 'function') return
    if (vapidSentWorkers && vapidSentWorkers.get(worker) === pwa.vapid) return
    try {
      worker.postMessage({ type: 'dsh-pwa-vapid', vapid: pwa.vapid, pageId: VAPID_PAGE_ID })
      if (vapidSentWorkers) vapidSentWorkers.set(worker, pwa.vapid)
    } catch (e) {}
  }
  function collectObservedAssets() {
    var out = []
    var seen = {}
    function add(raw) {
      if (typeof raw !== 'string' || raw === '' || out.length >= 64) return
      var resolved
      try {
        resolved = new URL(raw, window.location.origin).href
      } catch (e) { return }
      if (resolved.indexOf(window.location.origin + '/') !== 0) return
      var parsed
      try { parsed = new URL(resolved) } catch (e) { return }
      if (parsed.pathname.indexOf('/assets/') !== 0 && parsed.pathname.indexOf('/plugins/') !== 0) return
      if (seen[resolved]) return
      seen[resolved] = true
      out.push(resolved)
    }
    try {
      if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
        var entries = performance.getEntriesByType('resource') || []
        for (var i = 0; i < entries.length; i += 1) add(entries[i] && entries[i].name)
      }
    } catch (e) {}
    try {
      if (typeof document.querySelectorAll === 'function') {
        var nodes = document.querySelectorAll('script[src],link[href]')
        for (var j = 0; j < nodes.length; j += 1) {
          var node = nodes[j]
          if (!node) continue
          add(node.src || node.getAttribute('href') || '')
        }
      }
    } catch (e) {}
    return out
  }
  function markShellWarmReady() {
    if (authLost) {
      cancelShellWarmReady()
      return
    }
    if (shellWarmReady) return
    shellWarmReady = true
    if (shellWarmFallbackTimer !== null) {
      clearTimeout(shellWarmFallbackTimer)
      shellWarmFallbackTimer = null
    }
    var assets = collectObservedAssets()
    postToActiveSw({ type: 'dsh-pwa-shell-ready', assets: assets, launchId: currentLaunchId() })
    var waiters = shellWarmWaiters.splice(0)
    for (var i = 0; i < waiters.length; i += 1) {
      try { waiters[i](assets) } catch (e) {}
    }
  }
  function whenShellWarmReady(fn) {
    if (authLost) return
    if (shellWarmReady) {
      try { fn(collectObservedAssets()) } catch (e) {}
      return
    }
    shellWarmWaiters.push(fn)
  }
  function armShellWarmFallback() {
    if (authLost || shellWarmReady || shellWarmFallbackTimer !== null || typeof setTimeout !== 'function') return
    shellWarmFallbackTimer = setTimeout(function () {
      shellWarmFallbackTimer = null
      if (authLost) return
      markShellWarmReady()
    }, 10000)
  }
  function cancelShellWarmReady() {
    if (shellWarmFallbackTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(shellWarmFallbackTimer)
      shellWarmFallbackTimer = null
    }
    shellWarmWaiters = []
  }
  window.__DSH_PWA__.markShellWarmReady = markShellWarmReady

  try {
    if (typeof window !== 'undefined' && typeof window.WebSocket === 'function') {
      var NativeWebSocket = window.WebSocket
      var WrappedWebSocket = function (url, protocols) {
        var socket = arguments.length > 1 ? new NativeWebSocket(url, protocols) : new NativeWebSocket(url)
        try {
          var target = new URL(String(url), window.location.origin)
          var wsOrigin = (target.protocol === 'wss:' ? 'https://' : 'http://') + target.host
          var sameOrigin = (target.host && target.host === window.location.host) ||
            (window.location.origin && wsOrigin === window.location.origin)
          if (sameOrigin && (target.protocol === 'ws:' || target.protocol === 'wss:')) {
            wsObserved = true
            var onOpen = function () {
              if (authLost) return
              wsReady = true
              markShellWarmReady('ws')
              try { retryPendingPushResync() } catch (e) {}
            }
            if (socket.readyState === 1) onOpen()
            else if (typeof socket.addEventListener === 'function') socket.addEventListener('open', onOpen, { once: true })
          }
        } catch (e) {}
        return socket
      }
      WrappedWebSocket.prototype = NativeWebSocket.prototype
      WrappedWebSocket.CONNECTING = NativeWebSocket.CONNECTING
      WrappedWebSocket.OPEN = NativeWebSocket.OPEN
      WrappedWebSocket.CLOSING = NativeWebSocket.CLOSING
      WrappedWebSocket.CLOSED = NativeWebSocket.CLOSED
      window.WebSocket = WrappedWebSocket
    }
  } catch (e) {}

  var AUTH_LOST_REDIRECT_KEY = 'dsh_auth_lost_redirect_at'
  var AUTH_LOST_REDIRECT_WINDOW_MS = 15000
  function canRedirectAuthLost() {
    try {
      if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.getItem === 'function') {
        var rawPrev = sessionStorage.getItem(AUTH_LOST_REDIRECT_KEY)
        var prevAt = rawPrev === null || rawPrev === '' ? NaN : Number(rawPrev)
        var now = Date.now()
        if (!isNaN(prevAt) && now >= prevAt && now - prevAt < AUTH_LOST_REDIRECT_WINDOW_MS) return false
        if (typeof sessionStorage.setItem === 'function') {
          sessionStorage.setItem(AUTH_LOST_REDIRECT_KEY, String(now))
        }
      }
    } catch (e) {}
    return true
  }

  if ('serviceWorker' in navigator) {
    var bootSw = function () {
      armShellWarmFallback()
      if (window.__DSH_PWA__ && window.__DSH_PWA__.hosted && window.__DSH_PWA__.hosted.statusUrl && typeof caches !== 'undefined') {
        caches.open('dsh-mobile-pwa-meta-v1').then(function (cache) {
          return cache.put('/__dsh_pwa_meta.json', new Response(JSON.stringify({
            statusUrl: window.__DSH_PWA__.hosted.statusUrl,
            lang: LANG
          }), { headers: { 'Content-Type': 'application/json' } }))
        }).catch(function () {})
      }
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (!ev || !ev.data) return
        if (ev.data.type === 'dsh-pwa-auth-lost') {
          authLost = true
          sessionListPrefetch = null
          if (window.__DSH_PWA__) {
            window.__DSH_PWA__.pendingNotificationSession = null
            window.__DSH_PWA__.pendingRouteSession = null
            window.__DSH_PWA__.authLost = true
          }
          reportPwaDiag('sw-auth-lost', '')
          warmSignalGeneration += 1
          cancelShellWarmReady()
          stopBootGuard()
          pendingShellUpdate = false
          pendingShellVersionKey = null
          dismissedShellVersionKey = null
          hideUpdateBanner()
          stopQuotaWatcher()
          stopPendingShellWatcher()
          showBoot('issue', T.authLost)
          try {
            localStorage.removeItem('dsh-mobile-nav.session-list')
            localStorage.removeItem('dsh-mobile-nav.harvested-chips')
            localStorage.removeItem('dsh-mobile-nav.workspace')
            localStorage.removeItem('dsh-mobile-nav.workspace-title')
          } catch (e) {}
          if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            try {
              window.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
            } catch (e) {}
          }
          if (canRedirectAuthLost()) location.replace('/')
          else if (isNonDesktop && isDesktopWidth()) installBootViewportWatcher()
          return
        }
        if (ev.data.type === 'dsh-pwa-revalidation-status') {
          window.__DSH_PWA__.revalidationStatus = ev.data
          if (ev.data.status === 'unreachable') reportPwaDiag('sw-unreachable', ev.data.reason || '')
          if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            try {
              window.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: ev.data }))
            } catch (e) {}
          }
          return
        }
        if (ev.data.type === 'dsh-pwa-launch-meta') {
          var priorMeta = window.__DSH_PWA__.launchMeta || {}
          var nextMeta = Object.assign({}, ev.data)
          var identityKeys = ['assets', 'bootSig', 'etag']
          for (var ik = 0; ik < identityKeys.length; ik += 1) {
            var identityKey = identityKeys[ik]
            if (Object.prototype.hasOwnProperty.call(priorMeta, identityKey)) nextMeta[identityKey] = priorMeta[identityKey]
            else delete nextMeta[identityKey]
          }
          window.__DSH_PWA__.launchMeta = nextMeta
          applyLaunchMetaToBootShell(nextMeta)
          return
        }
        if (ev.data.type === 'dsh-pwa-notification-click') {
          if (authLost || (window.__DSH_PWA__ && window.__DSH_PWA__.authLost === true)) return
          var clickedSessionId = typeof ev.data.sessionId === 'string' && ev.data.sessionId ? ev.data.sessionId : null
          var clickedUrl = typeof ev.data.url === 'string' && ev.data.url.charAt(0) === '/' && ev.data.url.charAt(1) !== '/' ? ev.data.url : '/'
          if (window.__DSH_PWA__) {
            window.__DSH_PWA__.pendingNotificationSession = { sessionId: clickedSessionId, url: clickedUrl }
          }
          if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
            try {
              window.dispatchEvent(new CustomEvent('dsh-pwa:notification-click', {
                detail: {
                  sessionId: clickedSessionId,
                  url: clickedUrl
                }
              }))
            } catch (e) {}
          }
          return
        }
        if (ev.data.type === 'dsh-pwa-shell-updated' || ev.data.type === 'dsh-pwa-entry-changed') {
          reportPwaDiag('sw-shell-updated', '')
          handleShellUpdatedReload(ev.data.type === 'dsh-pwa-entry-changed', ev.data)
        }
      })
      var SW_UPDATE_THROTTLE_MS = 60000
      var lastSwUpdateAt = 0
      function sendHostedMeta(targetSw) {
        if (authLost) return
        if (!(window.__DSH_PWA__ && window.__DSH_PWA__.hosted && window.__DSH_PWA__.hosted.statusUrl)) return
        var payload = {
          type: 'dsh-hosted-meta',
          statusUrl: window.__DSH_PWA__.hosted.statusUrl,
          lang: LANG
        }
        if (targetSw && typeof targetSw.postMessage === 'function') {
          try {
            targetSw.postMessage(payload)
            return
          } catch (e) {}
        }
        postToActiveSw(payload)
      }
      function sendVapidKey(targetSw) {
        if (authLost) return
        if (!(window.__DSH_PWA__ && window.__DSH_PWA__.vapid)) return
        if (targetSw && typeof targetSw.postMessage === 'function') {
          postVapidToSw(targetSw)
          return
        }
        postToActiveSw({
          type: 'dsh-pwa-vapid',
          vapid: window.__DSH_PWA__.vapid,
          pageId: VAPID_PAGE_ID
        })
      }
      function sendWarmShell(targetSw) {
        if (authLost || !document.getElementById('root')) return
        var entry = typeof document.querySelector === 'function' && document.querySelector('script[type="module"][src]')
        var payload = {
          type: 'dsh-warm-shell',
          entry: entry && entry.src,
          bootSig: currentBootSig(),
          launchId: currentLaunchId()
        }
        whenShellWarmReady(function (assets) {
          if (authLost) return
          if (!payload.launchId) payload.launchId = currentLaunchId()
          payload.assets = assets || collectObservedAssets()
          if (targetSw && typeof targetSw.postMessage === 'function') {
            try {
              targetSw.postMessage(payload)
              return
            } catch (e) {}
          }
          postToActiveSw(payload)
        })
      }
      function requestSwUpdate() {
        if (authLost) return
        if (typeof navigator !== 'undefined' && navigator.onLine === false) return
        var reg = window.__DSH_PWA__ && window.__DSH_PWA__.reg
        if (!reg || typeof reg.update !== 'function') return
        var now = Date.now()
        if (lastSwUpdateAt > 0 && now - lastSwUpdateAt < SW_UPDATE_THROTTLE_MS) return
        lastSwUpdateAt = now
        try {
          var p = reg.update()
          if (p && typeof p.catch === 'function') p.catch(function () {})
        } catch (e) {}
      }
      if (typeof navigator.serviceWorker.addEventListener === 'function') {
        navigator.serviceWorker.addEventListener('controllerchange', function () {
          if (authLost) return
          var reg = window.__DSH_PWA__ && window.__DSH_PWA__.reg
          var ctrl = navigator.serviceWorker.controller || (reg && reg.active) || null
          sendHostedMeta(ctrl)
          sendVapidKey(ctrl)
          if (shellWarmReady) {
            var readyPayload = {
              type: 'dsh-pwa-shell-ready',
              assets: collectObservedAssets(),
              launchId: currentLaunchId()
            }
            if (ctrl && typeof ctrl.postMessage === 'function') {
              try { ctrl.postMessage(readyPayload) } catch (e) {}
            } else {
              postToActiveSw(readyPayload)
            }
          }
          if (!(window.__DSH_PWA__ && window.__DSH_PWA__.shellChecked)) sendWarmShell(ctrl)
        })
      }
      if (typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', function () {
          if (document.visibilityState === 'visible' || (document.visibilityState === undefined && document.hidden === false)) {
            requestSwUpdate()
          }
        })
      }
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('online', requestSwUpdate)
      }
      navigator.serviceWorker.register('/pwa/sw.js', { scope: '/' }).then(function (reg) {
        window.__DSH_PWA__.reg = reg
        var targetSw = reg.active || reg.waiting || reg.installing
        sendHostedMeta(targetSw)
        sendVapidKey(targetSw)
        return navigator.serviceWorker.ready
      }).then(function (readyReg) {
        sendVapidKey(readyReg && readyReg.active)
        if (window.__DSH_PWA__.shellChecked || !document.getElementById('root')) return
        sendWarmShell(null)
      }).catch(function (err) {
        console.warn('[dsh-pwa] SW registration failed:', err)
      })
    }
  }

  // A paired device defaults to kind "auto" — the gateway never sets
  // data-lan-device for it (see lan-gate-server.cjs), only for an
  // explicit "phone" or "desktop". Gating on the literal "phone" value meant
  // this never loaded on a real phone left at its default kind. Matching
  // app.css's own `:not([data-lan-device="desktop"])` gate here instead:
  // anything that isn't explicitly desktop gets touch gestures.
  var isNonDesktop = document.documentElement.getAttribute('data-lan-device') !== 'desktop'
  function isDesktopWidth() {
    if (typeof window.matchMedia === 'function') {
      try {
        return window.matchMedia('(min-width: 1024px)').matches
      } catch (e) {}
    }
    return typeof window.innerWidth === 'number' ? window.innerWidth >= 1024 : false
  }
  function isRealUiMounted() {
    var root = typeof document.getElementById === 'function' ? document.getElementById('root') : null
    if (!root || !root.childElementCount) return false
    if (
      root.childElementCount === 1 &&
      root.firstElementChild &&
      typeof root.firstElementChild.hasAttribute === 'function' &&
      root.firstElementChild.hasAttribute('data-dsh-boot')
    ) {
      return false
    }
    // React can mount the frame before the phone has rows or an empty state.
    // An older client bundle signals this gap with its loading placeholder.
    var home = typeof root.querySelector === 'function' && root.querySelector('[data-mobile-nav="home"]')
    if (!home) return !(typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches)
    if (home.getAttribute('aria-hidden') === 'true') return true
    if (home.getAttribute('aria-busy') === 'true' || home.querySelector('[data-mobile-nav="home-loading"]')) return false
    return Boolean(home.querySelector('[data-mobile-nav="home-row"]') || home.querySelector('[data-mobile-nav="home-empty"]'))
  }
  function isBootPageFailed() {
    var root = typeof document.getElementById === 'function' ? document.getElementById('root') : null
    if (!root || typeof root.querySelector !== 'function') return false
    var bootEl = root.querySelector('[data-dsh-boot]')
    if (!bootEl) return false
    var txt = String(bootEl.textContent || '')
    return txt.indexOf('Failed to load') !== -1 || txt.indexOf('web boot:') !== -1
  }
  var bootShell = null
  var launchMetaPathCleared = false
  var waitPhase = 'starting'
  var bootGuardStopped = false
  var authLost = false
  var sessionListPrefetch = null
  function isAuthLost() {
    if (authLost) return true
    try {
      return Boolean(window.__DSH_PWA__ && window.__DSH_PWA__.authLost === true)
    } catch (e) {
      return false
    }
  }
  function isSwAuthLostHandled() {
    return authLost === true
  }
  var unreachableReason = null
  var preparingTimer = null
  var slowTimer = null
  var guardPollTimer = null
  var guardObserver = null
  var postMountBlankObserver = null
  var postMountBlankCheckTimer = null
  var POST_MOUNT_BLANK_COALESCE_MS = 250
  var postMountBlankTimer = null
  var postMountBlankConfirmTimer = null
  var postMountBlankSignature = ''
  var postMountRouteKey = ''
  var retryPending = false
  var retryResetTimer = null
  var RETRY_RESET_MS = 6000
  var DIAG_WINDOW_MS = 60000
  var DIAG_MAX_PER_WINDOW = 25
  var DIAG_RTC_MAX_PER_WINDOW = 25
  var DIAG_RING_LIMIT = 50
  var diagGeneralTimestamps = []
  var diagRtcTimestamps = []
  var diagRing = []
  // Closed vocabularies for /pwa/diag. External strings (signaling responses,
  // URLs, getStats()) never reach the ring or the network verbatim.
  var DIAG_EVENTS = {
    'sw-auth-lost': true,
    'sw-unreachable': true,
    'sw-shell-updated': true,
    'guard-blank': true,
    'ui-mounted': true,
    'boot-failed': true,
    'boot': true,
    'pageerror': true,
    'rtc-connecting': true,
    'rtc-direct': true,
    'rtc-road-b': true,
    'rtc-reconnecting': true,
    'rtc-ice-config-fallback': true
  }
  var DIAG_DETAILS = {
    'retry': true,
    'interactive': true,
    'entry': true,
    'plugins': true,
    'error': true,
    'empty-post-mount': true,
    'edge_outage': true,
    'desktop_offline': true,
    'entitlement_paused': true,
    'boot': true,
    'ice-restart': true,
    'channel-open': true,
    'ice-config-fallback': true,
    'add-ice-candidate-error': true,
    'sdp-offer-error': true,
    'sdp-answer-error': true,
    'signal-timeout': true,
    'signal-network-error': true,
    'signal-parse-error': true,
    'signal-error': true,
    'no-answer': true,
    'dc-closed': true,
    'dc-error': true,
    'pc-init-error': true,
    'pc-failed': true,
    'pc-closed': true,
    'ice-failed': true,
    'ice-closed': true,
    'ice-disconnected': true,
    'ice-connect-timeout': true,
    'heartbeat-timeout': true,
    'ping-send-failed': true,
    'direct-auth-rejected': true,
    'ws-chunk-mismatch': true,
    'missing-offer': true,
    'invalid-offer': true,
    'pc-init-failed': true,
    'bridge-closed': true,
    'revoked': true,
    'device-revoked': true,
    'session-closed': true,
    'answer-timeout': true,
    'visibility-hidden': true,
    'visibility-resume': true,
    'visibility-liveness-timeout': true,
    'visibility-ping-failed': true,
    'network-online': true,
    'network-change': true,
    'session-cap-reached': true,
    'datachannel-unavailable': true,
    'direct-unavailable': true,
    'fallback': true,
    'no-fetch': true,
    'timeout': true,
    'fetch-error': true,
    'invalid-response': true,
    'http-error': true,
    'other': true
  }
  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key)
  }
  function sanitizeDiagEvent(ev) {
    var raw = String(ev || '')
    return hasOwn(DIAG_EVENTS, raw) ? raw : 'other'
  }
  function sanitizeDiagDetail(detail) {
    var raw = String(detail || '')
    if (raw === '') return ''
    if (hasOwn(DIAG_DETAILS, raw)) return raw
    if (/^http-\d{3}$/.test(raw)) return raw
    return 'other'
  }
  function sanitizeDiagMode(st, pwaObj) {
    var raw = st && st.mode
      ? String(st.mode)
      : (pwaObj && pwaObj.connectionState && pwaObj.connectionState.mode ? String(pwaObj.connectionState.mode) : '')
    return raw === 'direct' || raw === 'road-b' ? raw : 'unknown'
  }
  var BOOT_FSM = {
    starting: { action: false },
    preparing: { action: false },
    slow: { action: true },
    issue: { action: true },
    retrying: { action: true }
  }

  function connectionIssue() {
    if (navigator.onLine === false) return T.offline
    if (unreachableReason === 'desktop_offline') return T.desktopOffline
    if (unreachableReason === 'entitlement_paused') return T.paused
    return unreachableReason !== null ? T.edgeOutage : ''
  }
  function shouldSurfaceConnectionIssue() {
    if (navigator.onLine === false) return true
    if (entryFailed || isBootPageFailed()) return true
    if (bootGuardStopped) return true
    if (waitPhase === 'slow') return true
    if (!bootShell || !bootShell.el || typeof bootShell.el.getAttribute !== 'function') return false
    var state = bootShell.el.getAttribute('data-state')
    return state === 'issue' || state === 'retrying'
  }

  function reportPwaDiag(ev, detail) {
    try {
      var evStr = sanitizeDiagEvent(ev)
      var detailStr = sanitizeDiagDetail(detail)
      var now = Date.now()
      var pwaObj = window.__DSH_PWA__
      var st = pwaObj && typeof pwaObj.directStats === 'function' ? pwaObj.directStats() : null
      var modeVal = sanitizeDiagMode(st, pwaObj)
      if (diagRing.length >= DIAG_RING_LIMIT) diagRing.shift()
      diagRing.push({ t: now, ev: evStr, detail: detailStr, mode: modeVal })

      if (authLost || (pwaObj && pwaObj.authLost === true)) return

      var fetchFn = window && typeof window.fetch === 'function'
        ? window.fetch.bind(window)
        : (typeof fetch === 'function' ? fetch : null)
      if (!fetchFn) return

      var isRtc = evStr.indexOf('rtc-') === 0
      var bucket = isRtc ? diagRtcTimestamps : diagGeneralTimestamps
      var limit = isRtc ? DIAG_RTC_MAX_PER_WINDOW : DIAG_MAX_PER_WINDOW
      while (bucket.length > 0 && now - bucket[0] >= DIAG_WINDOW_MS) {
        bucket.shift()
      }
      if (bucket.length >= limit) return
      bucket.push(now)

      var root = typeof document.getElementById === 'function' ? document.getElementById('root') : null
      var home = typeof document.querySelector === 'function' ? document.querySelector('[data-mobile-nav="home"]') : null
      var txtRaw = root && typeof root.innerText === 'string'
        ? root.innerText
        : (document.body && typeof document.body.innerText === 'string' ? document.body.innerText : '')
      fetchFn('/pwa/diag', {
        method: 'POST',
        credentials: 'same-origin',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ev: evStr,
          detail: detailStr,
          mode: modeVal,
          rootCount: root ? root.childElementCount : -1,
          hasHome: Boolean(home),
          textLen: txtRaw.trim().length
        })
      }).catch(function () {})
    } catch (e) {}
  }
  window.__DSH_PWA__.diag = reportPwaDiag
  window.__DSH_PWA__.diagHistory = function () {
    return diagRing.slice()
  }

  function isPostMountUiVisuallyBlank() {
    var home = typeof document.querySelector === 'function' ? document.querySelector('[data-mobile-nav="home"]') : null
    if (home && home.getAttribute('aria-hidden') !== 'true') return false
    if (!isRealUiMounted()) return true
    var root = document.getElementById('root')
    // A fixed workspace can be visible even when its parent has no height.
    if (typeof root.innerText === 'string') return !root.innerText.trim()
    if (typeof root.getBoundingClientRect !== 'function') return false
    var rect = root.getBoundingClientRect()
    return !rect || rect.height < 40
  }

  var BOOT_ID = ['dsh', 'zen', 'boot'].join('-')
  var retrySearch = '?__dsh_pwa_retry=1'
  var entryRetrySearch = '?__dsh_pwa_retry=2'
  var retryStarted = false
  var userInteracted = false
  var entryFailed = false

  function setOrRemoveBootAttr(el, name, value) {
    if (!el || typeof el.setAttribute !== 'function') return
    if (value === undefined || value === null || value === '') {
      if (typeof el.removeAttribute === 'function') el.removeAttribute(name)
      else el.setAttribute(name, '')
      return
    }
    el.setAttribute(name, String(value))
  }

  function parseBootTiming(raw) {
    var out = { path: '', edge: '', home: '', cache: '' }
    var re = /zr-(edge|home|path|cache)\s*;\s*desc="([^"]*)"/gi
    var m
    while ((m = re.exec(String(raw || '')))) {
      var key = m[1].toLowerCase()
      var value = m[2]
      if (key === 'edge' || key === 'home') {
        if (/^[a-z0-9][a-z0-9-]{0,47}$/.test(value)) out[key] = value
      } else if (key === 'path') {
        if (value === 'hosted' || value === 'lan') out.path = value
      } else if (key === 'cache') {
        if (value === 'cached' || value === 'live') out.cache = value
      }
    }
    return out
  }
  function validRelayId(value) {
    return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/.test(value)
  }

  function navigationServerTiming() {
    try {
      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return ''
      var entries = performance.getEntriesByType('navigation')
      if (!entries || !entries.length) return ''
      var list = entries[0].serverTiming
      if (!list || !list.length) return ''
      var parts = []
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i]
        if (!item || !item.name) continue
        parts.push(String(item.name) + ';desc="' + String(item.description || '') + '"')
      }
      return parts.join(', ')
    } catch (e) { return '' }
  }

  function syncBootPathAttrs() {
    if (!bootShell || !bootShell.el || typeof bootShell.el.getAttribute !== 'function') return
    var el = bootShell.el
    var rawPath = el.getAttribute('data-zr-path') || ''
    var rawEdge = el.getAttribute('data-zr-edge') || ''
    var rawHome = el.getAttribute('data-zr-home') || ''
    var timingRaw = el.getAttribute('data-zr-timing') || ''
    if (!timingRaw && !launchMetaPathCleared) timingRaw = navigationServerTiming()
    var timing = parseBootTiming(timingRaw)
    var timingHasPath = Boolean(timingRaw && (timing.path || timing.edge || timing.home))
    var path = 'lan'
    var edge = ''
    var home = ''
    if (timingHasPath) {
      edge = timing.edge || ''
      home = timing.home || ''
      path = timing.path || (edge || home ? 'hosted' : 'lan')
    } else if (launchMetaPathCleared) {
      path = 'lan'
      edge = ''
      home = ''
    } else {
      path = rawPath || 'lan'
      edge = validRelayId(rawEdge) ? rawEdge : ''
      home = validRelayId(rawHome) ? rawHome : ''
      if (path !== 'hosted' && path !== 'lan') path = 'lan'
    }
    if (path === 'lan') edge = home = ''
    if (typeof el.setAttribute === 'function' && !launchMetaPathCleared && (timingHasPath || rawPath || rawEdge || rawHome)) {
      setOrRemoveBootAttr(el, 'data-zr-path', path)
      setOrRemoveBootAttr(el, 'data-zr-edge', edge)
      setOrRemoveBootAttr(el, 'data-zr-home', home)
    }
  }

  function applyLaunchMetaToBootShell(meta) {
    if (!meta) return
    if (bootShell && bootShell.el) {
      var serverTiming = meta.serverTiming ? String(meta.serverTiming) : ''
      var parsed = serverTiming ? parseBootTiming(serverTiming) : null
      var hasTimingPath = Boolean(parsed && (parsed.path || parsed.edge || parsed.home))
      var hasPathField = meta.path === 'hosted' || meta.path === 'lan'
      var clearPath = !serverTiming && !hasPathField && !validRelayId(meta.edge) && !validRelayId(meta.home)
      launchMetaPathCleared = clearPath
      var path
      var edge
      var home
      if (hasTimingPath) {
        edge = parsed.edge || ''
        home = parsed.home || ''
        path = parsed.path || (edge || home ? 'hosted' : 'lan')
      } else if (!clearPath) {
        edge = validRelayId(meta.edge) ? meta.edge : ''
        home = validRelayId(meta.home) ? meta.home : ''
        path = meta.path === 'hosted' || meta.path === 'lan' ? meta.path : (edge || home ? 'hosted' : 'lan')
      } else {
        path = ''
        edge = ''
        home = ''
      }
      if (path === 'lan') {
        edge = ''
        home = ''
      }
      if (meta.cache) setOrRemoveBootAttr(bootShell.el, 'data-zr-cache', meta.cache)
      setOrRemoveBootAttr(bootShell.el, 'data-zr-timing', clearPath ? '' : serverTiming)
      setOrRemoveBootAttr(bootShell.el, 'data-zr-path', path)
      setOrRemoveBootAttr(bootShell.el, 'data-zr-edge', edge)
      setOrRemoveBootAttr(bootShell.el, 'data-zr-home', home)
    }
    syncBootPathAttrs()
    try {
      if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('dsh-pwa:launch-meta', { detail: meta }))
      }
    } catch (e) {}
  }

  function clearRetryState() {
    retryPending = false
    if (retryResetTimer !== null) {
      clearTimeout(retryResetTimer)
      retryResetTimer = null
    }
    if (bootShell && bootShell.action) {
      bootShell.action.disabled = false
      if (!authLost) bootShell.action.textContent = T.retry
    }
  }

  function isRetryNavigation() {
    return window.location && /(?:^\?|&)__dsh_pwa_retry=(?:1|2)(?:&|$)/.test(window.location.search)
  }

  function extractSessionFromSearch(rawSearch) {
    if (typeof rawSearch !== 'string' || !rawSearch) return ''
    var query = rawSearch.charAt(0) === '?' ? rawSearch.slice(1) : rawSearch
    if (!query) return ''
    try {
      if (typeof URLSearchParams === 'function') {
        var val = new URLSearchParams(query).get('session')
        return typeof val === 'string' && val.trim() !== '' ? val : ''
      }
    } catch (e) {}
    try {
      if (typeof URL === 'function') {
        var parsed = new URL('http://local/?' + query)
        if (parsed.searchParams && typeof parsed.searchParams.get === 'function') {
          var uval = parsed.searchParams.get('session')
          return typeof uval === 'string' && uval.trim() !== '' ? uval : ''
        }
      }
    } catch (e) {}
    var parts = query.split('&')
    for (var i = 0; i < parts.length; i += 1) {
      var part = parts[i]
      if (!part) continue
      var eq = part.indexOf('=')
      var rawKey = eq >= 0 ? part.slice(0, eq) : part
      var key
      try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')) } catch (e) { continue }
      if (key !== 'session') continue
      var rawVal = eq >= 0 ? part.slice(eq + 1) : ''
      try {
        var decoded = decodeURIComponent(rawVal.replace(/\+/g, ' '))
        return decoded.trim() !== '' ? decoded : ''
      } catch (e) {
        return rawVal.trim() !== '' ? rawVal : ''
      }
    }
    return ''
  }

  function extractSessionFromUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.charAt(0) !== '/' || rawUrl.charAt(1) === '/') return ''
    var hashIdx = rawUrl.indexOf('#')
    var clean = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl
    var qIdx = clean.indexOf('?')
    if (qIdx < 0) return ''
    var pathname = clean.slice(0, qIdx)
    if (pathname !== '/') return ''
    return extractSessionFromSearch(clean.slice(qIdx))
  }

  function extractPendingNotificationSession() {
    var pending = window.__DSH_PWA__ && window.__DSH_PWA__.pendingNotificationSession
    if (!pending || typeof pending !== 'object') return ''
    if (typeof pending.sessionId === 'string' && pending.sessionId.trim() !== '') {
      return pending.sessionId.trim()
    }
    if (typeof pending.url === 'string') {
      return extractSessionFromUrl(pending.url)
    }
    return ''
  }

  function extractPendingRouteSession() {
    var pending = window.__DSH_PWA__ && window.__DSH_PWA__.pendingRouteSession
    return typeof pending === 'string' && pending.trim() !== '' ? pending.trim() : ''
  }

  function buildRetryTarget(search) {
    var nextSearch = typeof search === 'string' && search ? search : retrySearch
    if (isAuthLost()) return '/' + nextSearch
    var session = ''
    if (window.location && window.location.pathname === '/') {
      if (!isRealUiMounted()) {
        session = extractPendingNotificationSession()
      }
      if (!session) {
        session = extractPendingRouteSession()
      }
      if (!session) {
        session = extractSessionFromSearch(window.location.search)
      }
    }
    if (!session) return '/' + nextSearch
    var suffix = nextSearch.charAt(0) === '?' ? nextSearch.slice(1) : nextSearch
    return '/?session=' + encodeURIComponent(session) + (suffix ? '&' + suffix : '')
  }

  function retryFromNetwork(search) {
    if (!window.location || typeof window.location.replace !== 'function') return
    var target = buildRetryTarget(search)
    if (bootShell && bootShell.action && !authLost) {
      if (retryPending) {
        if (!isRetryNavigation()) return
        clearRetryState()
      }
      var previousState = typeof bootShell.el.getAttribute === 'function'
        ? bootShell.el.getAttribute('data-state')
        : null
      retryPending = true
      if (retryResetTimer !== null) clearTimeout(retryResetTimer)
      bootShell.action.hidden = false
      bootShell.action.disabled = true
      bootShell.action.textContent = T.retrying
      if (typeof bootShell.el.setAttribute === 'function') bootShell.el.setAttribute('data-state', 'retrying')
      syncBootPathAttrs()
      if (typeof setTimeout === 'function') {
        retryResetTimer = setTimeout(function () {
          retryResetTimer = null
          retryPending = false
          if (!bootShell) return
          if (bootShell.action) {
            bootShell.action.disabled = false
            if (!authLost) bootShell.action.textContent = T.retry
          }
          if (authLost) return
          showBoot('issue', T.stillUnreachable)
        }, RETRY_RESET_MS)
      } else {
        retryPending = false
        bootShell.action.disabled = false
      }
    }
    try {
      window.location.replace(target)
    } catch (e) {
      retryPending = false
      if (retryResetTimer !== null) {
        clearTimeout(retryResetTimer)
        retryResetTimer = null
      }
      if (bootShell && bootShell.action) {
        bootShell.action.disabled = false
        bootShell.action.textContent = authLost ? T.pair : T.retry
      }
      if (bootShell && typeof bootShell.el.setAttribute === 'function') {
        bootShell.el.setAttribute('data-state', previousState && previousState !== 'retrying' ? previousState : 'issue')
      }
      syncBootPathAttrs()
    }
  }

  function currentBootSig() {
    try {
      var graph = window.__DSH_BOOT__
      if (!graph || typeof graph !== 'object' || !Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return ''
      var entries = []
      for (var i = 0; i < graph.entries.length; i++) {
        var row = graph.entries[i]
        entries.push([String(row && row.id || ''), String(row && row.rev || ''), String(row && row.url || '')])
      }
      var batches = []
      for (var j = 0; j < graph.batches.length; j++) {
        var batch = graph.batches[j]
        var ids = []
        if (batch && Array.isArray(batch.entries)) {
          for (var k = 0; k < batch.entries.length; k++) ids.push(String(batch.entries[k]))
        }
        batches.push([String(batch && batch.phase || ''), String(batch && batch.url || ''), String(batch && batch.rev || ''), ids])
      }
      var release = graph.release && typeof graph.release === 'object'
        ? [String(graph.release.version || ''), String(graph.release.commit || '')]
        : null
      return JSON.stringify({
        rev: typeof graph.rev === 'string' ? graph.rev : '',
        release: release,
        entries: entries,
        batches: batches
      })
    } catch (e) { return '' }
  }

  function runningEntrySrc() {
    try {
      var el = typeof document.querySelector === 'function' ? document.querySelector('script[type="module"][src]') : null
      return el && el.src ? String(el.src) : ''
    } catch (e) { return '' }
  }
  function currentLaunchId() {
    try {
      if (bootShell && bootShell.el && typeof bootShell.el.getAttribute === 'function') {
        var attr = bootShell.el.getAttribute('data-zr-launch-id')
        if (attr) return String(attr)
      }
      if (typeof document.querySelector === 'function') {
        var meta = document.querySelector('meta[name="dsh-pwa-launch-id"]')
        if (meta) {
          var value = typeof meta.getAttribute === 'function' ? meta.getAttribute('content') : (meta.content || '')
          if (value) return String(value)
        }
      }
      var pwa = window.__DSH_PWA__
      if (pwa && pwa.launchId) return String(pwa.launchId)
    } catch (e) {}
    return ''
  }
  function normalizeVersionEntry(raw) {
    if (!raw) return ''
    try {
      var parsed = new URL(String(raw), window.location.origin)
      if (parsed.origin === window.location.origin) return parsed.pathname + parsed.search
      return parsed.href
    } catch (e) { return String(raw) }
  }
  function runningShellEtag() {
    try {
      if (bootShell && bootShell.el && typeof bootShell.el.getAttribute === 'function') {
        var attr = bootShell.el.getAttribute('data-zr-etag')
        if (attr) return String(attr)
      }
      var meta = window.__DSH_PWA__ && window.__DSH_PWA__.launchMeta
      if (meta && meta.etag) return String(meta.etag)
    } catch (e) {}
    return ''
  }
  function runningShellAssets() {
    try {
      if (bootShell && bootShell.el && typeof bootShell.el.getAttribute === 'function') {
        var attr = bootShell.el.getAttribute('data-zr-assets') ||
          bootShell.el.getAttribute('data-zr-asset-signature') ||
          bootShell.el.getAttribute('data-zr-signature')
        if (attr) return String(attr)
      }
      var meta = window.__DSH_PWA__ && window.__DSH_PWA__.launchMeta
      if (meta && meta.assets) return String(meta.assets)
    } catch (e) {}
    return ''
  }
  function runningBootSig() {
    try {
      if (bootShell && bootShell.el && typeof bootShell.el.getAttribute === 'function') {
        var attr = bootShell.el.getAttribute('data-zr-boot-sig') ||
          bootShell.el.getAttribute('data-zr-boot') ||
          bootShell.el.getAttribute('data-zr-boot-signature')
        if (attr) return String(attr)
      }
      var meta = window.__DSH_PWA__ && window.__DSH_PWA__.launchMeta
      if (meta && meta.bootSig) return String(meta.bootSig)
    } catch (e) {}
    return ''
  }
  function isSameRunningShellVersion(detail) {
    if (!detail || typeof detail !== 'object') return false
    var compared = 0
    if (typeof detail.assets === 'string' && detail.assets !== '') {
      var ownAssets = runningShellAssets()
      if (!ownAssets || ownAssets !== detail.assets) return false
      compared += 1
    }
    if (typeof detail.bootSig === 'string' && detail.bootSig !== '') {
      var ownBoot = currentBootSig() || runningBootSig()
      if (!ownBoot || ownBoot !== detail.bootSig) return false
      compared += 1
    }
    if (typeof detail.entry === 'string' && detail.entry !== '') {
      var ownEntry = normalizeVersionEntry(runningEntrySrc())
      var targetEntry = normalizeVersionEntry(detail.entry)
      if (!ownEntry || !targetEntry || ownEntry !== targetEntry) return false
      compared += 1
    }
    if (typeof detail.etag === 'string' && detail.etag !== '') {
      var ownEtag = runningShellEtag()
      if (!ownEtag || ownEtag !== detail.etag) return false
      compared += 1
    }
    return compared > 0
  }

  var shellRecheckAt = 0
  function requestShellRecheck() {
    if (authLost || !('serviceWorker' in navigator)) return
    var now = Date.now()
    if (shellRecheckAt > 0 && now - shellRecheckAt < 2000) return
    shellRecheckAt = now
    var entryEl = typeof document.querySelector === 'function' ? document.querySelector('script[type="module"][src]') : null
    var payload = {
      type: 'dsh-warm-shell',
      entry: entryEl && entryEl.src ? String(entryEl.src) : '',
      bootSig: currentBootSig(),
      launchId: currentLaunchId()
    }
    whenShellWarmReady(function (assets) {
      if (!payload.launchId) payload.launchId = currentLaunchId()
      payload.assets = assets || collectObservedAssets()
      postToActiveSw(payload)
    })
  }

  // Retain the gateway's element when detached. A later blank page or a
  // lost pairing reuses its status, action and theme without a second layer.
  function clearOfflineRetryBackoff() {
    try {
      if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.removeItem === 'function') {
        sessionStorage.removeItem('dsh_offline_retry')
      }
    } catch (e) {}
  }
  var bootShellCandidate = null
  function bootShellElement() {
    var el = typeof document.getElementById === 'function' ? document.getElementById(BOOT_ID) : null
    return el || bootShellCandidate
  }
  function releaseInlineBootShell(el) {
    var cleanup = el && typeof el.__dshBootCleanup === 'function' ? el.__dshBootCleanup : null
    if (!cleanup && window.__DSH_PWA__ && typeof window.__DSH_PWA__.__bootShellFallbackCleanup === 'function') {
      cleanup = window.__DSH_PWA__.__bootShellFallbackCleanup
    }
    if (!cleanup) return
    try { cleanup() } catch (e) {}
    try { delete el.__dshBootCleanup } catch (e) { el.__dshBootCleanup = null }
    try {
      if (window.__DSH_PWA__ && window.__DSH_PWA__.__bootShellFallbackCleanup === cleanup) {
        window.__DSH_PWA__.__bootShellFallbackCleanup = null
      }
    } catch (e) {}
  }
  function startBootShell(el) {
    if (!el || !isNonDesktop) return false
    if (!bootShellCandidate) bootShellCandidate = el
    if (isDesktopWidth() || bootShell) return false
    var msg = (typeof el.querySelector === 'function' ? el.querySelector('.zb-msg') : null) ||
      el.__dshBootMsg || document.getElementById(BOOT_ID + '-msg')
    var action = (typeof el.querySelector === 'function' ? el.querySelector('[data-act="retry"]') : null) ||
      el.__dshBootAction
    if (!msg || !action) return false
    var inlineState = typeof el.getAttribute === 'function' ? el.getAttribute('data-state') : null
    var recordedStart = typeof el.__dshBootStartedAt === 'number' && isFinite(el.__dshBootStartedAt)
      ? el.__dshBootStartedAt
      : (window.__DSH_PWA__ && typeof window.__DSH_PWA__.__bootShellStartedAt === 'number' && isFinite(window.__DSH_PWA__.__bootShellStartedAt)
        ? window.__DSH_PWA__.__bootShellStartedAt
        : null)
    var startedAt = recordedStart === null ? Date.now() : recordedStart
    var elapsed = recordedStart === null ? 0 : Math.max(0, Date.now() - recordedStart)
    var alreadySlow = inlineState === 'slow' || elapsed >= 12000
    releaseInlineBootShell(el)
    try { el.__dshBootStartedAt = startedAt } catch (e) {}
    bootShell = { el: el, msg: msg, action: action, initial: msg.textContent, startedAt: startedAt }
    action.addEventListener('click', function () {
      clearOfflineRetryBackoff()
      if (authLost) location.replace('/')
      else retryFromNetwork()
    })
    if (alreadySlow) {
      waitPhase = 'slow'
    } else {
      waitPhase = elapsed >= 8000 ? 'preparing' : 'starting'
      preparingTimer = setTimeout(function () {
        if (waitPhase === 'slow') return
        waitPhase = 'preparing'
        syncBootGuardState()
      }, Math.max(0, 8000 - elapsed))
      slowTimer = setTimeout(function () {
        waitPhase = 'slow'
        syncBootGuardState()
      }, Math.max(0, 12000 - elapsed))
    }
    if (window.__DSH_PWA__.launchMeta) applyLaunchMetaToBootShell(window.__DSH_PWA__.launchMeta)
    syncBootPathAttrs()
    if (navigator.onLine === false) showBoot('issue', T.offline)
    else if (alreadySlow) showBoot('slow', T.slow)
    return true
  }
  if (isNonDesktop) window.__DSH_PWA__.startBootShell = startBootShell

  function showBoot(state, text) {
    if (isDesktopWidth()) return
    if (!bootShell) {
      var fallbackEl = bootShellElement()
      if (fallbackEl) startBootShell(fallbackEl)
    }
    if (!bootShell) return
    var el = bootShell.el
    var def = BOOT_FSM[state] || BOOT_FSM.starting
    if (bootShell.msg.textContent !== text) bootShell.msg.textContent = text
    if (el.getAttribute('data-state') !== state) el.setAttribute('data-state', state)
    var hidden = !def.action
    if (bootShell.action.hidden !== hidden) bootShell.action.hidden = hidden
    if (authLost) bootShell.action.textContent = T.pair
    else if (!retryPending && (state === 'slow' || state === 'issue')) bootShell.action.textContent = T.retry
    if (state === 'retrying') {
      if (!bootShell.action.disabled) bootShell.action.disabled = true
    } else if (!retryPending && bootShell.action.disabled) {
      bootShell.action.disabled = false
    }
    syncBootPathAttrs()
    if (!el.parentNode) document.body.appendChild(el)
  }

  function currentRouteKey() {
    try {
      return String(window.location.pathname || '') + String(window.location.search || '')
    } catch (e) { return '' }
  }
  function postMountBlankSignatureOf() {
    var root = typeof document.getElementById === 'function' ? document.getElementById('root') : null
    if (!root) return '0'
    return String(root.childElementCount || 0) + ':' + String(typeof root.innerText === 'string' ? root.innerText.trim().length : 0)
  }
  function clearPostMountBlankCheckTimer() {
    if (postMountBlankCheckTimer) {
      clearTimeout(postMountBlankCheckTimer)
      postMountBlankCheckTimer = null
    }
  }
  function clearPostMountBlankTimers() {
    clearPostMountBlankCheckTimer()
    if (postMountBlankTimer) {
      clearTimeout(postMountBlankTimer)
      postMountBlankTimer = null
    }
    if (postMountBlankConfirmTimer) {
      clearTimeout(postMountBlankConfirmTimer)
      postMountBlankConfirmTimer = null
    }
    postMountBlankSignature = ''
  }
  function syncPostMountBlankState() {
    clearPostMountBlankCheckTimer()
    if (authLost || !bootShell) return
    var route = currentRouteKey()
    if (route !== postMountRouteKey) {
      postMountRouteKey = route
      clearPostMountBlankTimers()
    }
    if (!isPostMountUiVisuallyBlank()) {
      clearPostMountBlankTimers()
      if (bootShell.el.parentNode) bootShell.el.remove()
      return
    }
    if (bootShell.el.parentNode) return
    var sig = postMountBlankSignatureOf()
    if (postMountBlankTimer || postMountBlankConfirmTimer) {
      if (postMountBlankSignature === sig) return
      clearPostMountBlankTimers()
    }
    postMountBlankSignature = sig
    postMountBlankTimer = setTimeout(function () {
      postMountBlankTimer = null
      if (authLost || !isPostMountUiVisuallyBlank()) { clearPostMountBlankTimers(); return }
      if (currentRouteKey() !== route || postMountBlankSignatureOf() !== sig) {
        clearPostMountBlankTimers()
        syncPostMountBlankState()
        return
      }
      postMountBlankConfirmTimer = setTimeout(function () {
        postMountBlankConfirmTimer = null
        if (authLost || !isPostMountUiVisuallyBlank()) { clearPostMountBlankTimers(); return }
        if (currentRouteKey() !== route || postMountBlankSignatureOf() !== sig) {
          clearPostMountBlankTimers()
          syncPostMountBlankState()
          return
        }
        reportPwaDiag('guard-blank', unreachableReason || 'empty-post-mount')
        showBoot('issue', connectionIssue() || T.bootFailed)
      }, 1500)
    }, 1500)
  }

  function shouldCheckPostMountBlank(records) {
    for (var i = 0; i < records.length; i += 1) {
      var rec = records[i]
      if (!rec) return true
      if (rec.type === 'attributes') {
        if (!rec.attributeName || rec.attributeName === 'aria-hidden') return true
        continue
      }
      if (rec.type === 'childList') {
        if (rec.removedNodes && rec.removedNodes.length > 0) return true
        continue
      }
      return true
    }
    return false
  }

  function schedulePostMountBlankCheck(records) {
    if (authLost || !bootShell) return
    if (bootShell.el.parentNode || postMountBlankTimer || postMountBlankConfirmTimer || !records || !records.length) {
      syncPostMountBlankState()
      return
    }
    if (!shouldCheckPostMountBlank(records)) return
    if (postMountBlankCheckTimer) return
    postMountBlankCheckTimer = setTimeout(function () {
      postMountBlankCheckTimer = null
      syncPostMountBlankState()
    }, POST_MOUNT_BLANK_COALESCE_MS)
  }

  function stopBootGuard() {
    bootGuardStopped = true
    clearTimeout(preparingTimer)
    clearTimeout(slowTimer)
    clearRetryState()
    if (guardPollTimer) clearInterval(guardPollTimer)
    if (guardObserver) guardObserver.disconnect()
    if (postMountBlankObserver) {
      postMountBlankObserver.disconnect()
      postMountBlankObserver = null
    }
    clearPostMountBlankTimers()
  }

  function refreshBootWaitPhaseByElapsed() {
    if (!bootShell || authLost || retryPending) return
    var startedAt = bootShell.startedAt
    if (typeof startedAt !== 'number' || !isFinite(startedAt)) return
    var elapsed = Date.now() - startedAt
    if (elapsed >= 12000) waitPhase = 'slow'
    else if (elapsed >= 8000 && waitPhase === 'starting') waitPhase = 'preparing'
  }

  function onUiMounted() {
    stopBootGuard()
    stopBootViewportWatcher()
    clearPostMountBlankTimers()
    clearOfflineRetryBackoff()
    if (!wsObserved || wsReady) markShellWarmReady('ui')
    if (bootShell) bootShell.el.remove()
    reportPwaDiag('ui-mounted', '')
    var root = document.getElementById('root')
    if (!root || !bootShell || typeof MutationObserver !== 'function') return
    postMountBlankObserver = new MutationObserver(schedulePostMountBlankCheck)
    postMountBlankObserver.observe(root, { childList: true, subtree: true, attributeFilter: ['aria-hidden'] })
    syncPostMountBlankState()
  }

  function syncBootGuardState() {
    if (bootGuardStopped) return
    if (isRealUiMounted()) {
      onUiMounted()
      return
    }
    if (entryFailed || isBootPageFailed()) {
      if (!retryPending) showBoot('issue', T.bootFailed)
      if (!retryStarted && !isRetryNavigation()) {
        retryStarted = true
        reportPwaDiag('boot-failed', entryFailed ? 'entry' : 'plugins')
        retryFromNetwork(entryFailed ? entryRetrySearch : retrySearch)
      }
      return
    }
    if (!bootShell) return
    if (retryPending) return
    refreshBootWaitPhaseByElapsed()
    var issue = connectionIssue()
    if (issue && shouldSurfaceConnectionIssue()) showBoot('issue', issue)
    else showBoot(waitPhase, waitPhase === 'starting' ? bootShell.initial : T[waitPhase])
  }

  var pendingShellUpdate = false
  var pendingShellVersionKey = null
  var dismissedShellVersionKey = null
  var updateBanner = null
  var pendingShellWatcher = false
  var pendingShellObserver = null
  var pendingShellTimer = null
  var pendingShellVisibilityListener = null
  var pendingShellPopstateListener = null
  var UPDATE_BANNER_CSS =
    '#dsh-zen-update-banner{position:fixed;top:calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px);left:calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);transform:translateX(-50%);z-index:2147483008;box-sizing:border-box;display:inline-flex;align-items:center;gap:8px;width:max-content;max-width:calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));padding:6px 8px 6px 14px;border-radius:999px;border:none;background:rgba(255,255,255,.94);color:#111318;font:12.5px/1.35 -apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;box-shadow:0 8px 28px rgba(15,17,21,.12),0 2px 8px rgba(15,17,21,.06);-webkit-backdrop-filter:blur(16px) saturate(1.2);backdrop-filter:blur(16px) saturate(1.2);pointer-events:none}' +
    '#dsh-zen-update-banner[data-avoid-conn="1"],body:has([data-mobile-nav="session-conn-banner"]:not([aria-hidden="true"])) #dsh-zen-update-banner{top:calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)}' +
    '#dsh-zen-update-banner span{min-width:0;flex:0 1 auto}' +
    '#dsh-zen-update-banner button{appearance:none;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:999px;padding:0 12px;min-height:28px;flex-shrink:0;background:#3D5CFF;color:#fff;font:inherit;font-size:12px;line-height:1;font-weight:600;cursor:pointer;touch-action:manipulation;pointer-events:auto}' +
    '#dsh-zen-update-banner button[data-act="dismiss"]{background:rgba(15,17,21,.08);color:#111318;font-weight:500}' +
    '@media (prefers-color-scheme:dark){#dsh-zen-update-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}#dsh-zen-update-banner button{background:#8299ff;color:#151517}#dsh-zen-update-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}}' +
    'body[data-ds-dark-theme] #dsh-zen-update-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}body[data-ds-dark-theme] #dsh-zen-update-banner button{background:#8299ff;color:#151517}body[data-ds-dark-theme] #dsh-zen-update-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}' +
    'html[data-ds-theme-source="light"] #dsh-zen-update-banner{background:rgba(255,255,255,.94);color:#111318;box-shadow:0 8px 28px rgba(15,17,21,.12),0 2px 8px rgba(15,17,21,.06)}html[data-ds-theme-source="light"] #dsh-zen-update-banner button{background:#3D5CFF;color:#fff}html[data-ds-theme-source="light"] #dsh-zen-update-banner button[data-act="dismiss"]{background:rgba(15,17,21,.08);color:#111318}' +
    'html[data-ds-theme-source="dark"] #dsh-zen-update-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}html[data-ds-theme-source="dark"] #dsh-zen-update-banner button{background:#8299ff;color:#151517}html[data-ds-theme-source="dark"] #dsh-zen-update-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}' +
    '@media (min-width:768px) and (max-width:1023.98px){#dsh-zen-update-banner{max-width:min(520px,calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))}}' +
    '@media (min-width:1024px){#dsh-zen-update-banner{display:none!important}}' +
    '@media (forced-colors:active){#dsh-zen-update-banner{border:1px solid CanvasText}}'
  var NOTIF_BELL_SVG =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>' +
    '<path d="M13.73 21a2 2 0 0 1-3.46 0"/>' +
    '</svg>'
  var QUOTA_CAUTION_SVG =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M8 2.2 14.2 13H1.8L8 2.2Z"/><path d="M8 6.2v3.3"/><circle cx="8" cy="11.4" r=".7" fill="currentColor" stroke="none"/>' +
    '</svg>'
  var QUOTA_DANGER_SVG =
    '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="6.2"/><path d="M8 4.8v3.8"/><circle cx="8" cy="11.2" r=".75" fill="currentColor" stroke="none"/>' +
    '</svg>'
  var QUOTA_BANNER_CSS =
    '#dsh-zen-quota-banner{position:fixed;top:calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px);left:calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);transform:translateX(-50%);z-index:2147482990;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;gap:7px;width:max-content;max-width:calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));padding:9px 14px;border-radius:22px;border:none;background:rgba(255,255,255,.94);color:#111318;font:12px/1.38 -apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;box-shadow:0 8px 28px rgba(15,17,21,.12),0 2px 8px rgba(15,17,21,.06);-webkit-backdrop-filter:blur(16px) saturate(1.25);backdrop-filter:blur(16px) saturate(1.25);pointer-events:none}' +
    '#dsh-zen-quota-banner[data-tone="caution"]{background:rgba(255,245,222,.92);color:#4a3208;box-shadow:none}' +
    '#dsh-zen-quota-banner[data-tone="danger"]{background:rgba(255,236,236,.92);color:#4a1111;box-shadow:none}' +
    '#dsh-zen-quota-banner[data-avoid-conn="1"],body:has([data-mobile-nav="session-conn-banner"]:not([aria-hidden="true"])) #dsh-zen-quota-banner{top:calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 130px)}' +
    '#dsh-zen-quota-banner .dsh-zen-quota-head{display:inline-flex;align-items:center;justify-content:center;gap:6px;max-width:100%}' +
    '#dsh-zen-quota-banner .dsh-zen-quota-icon{flex:none;width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;color:currentColor}' +
    '#dsh-zen-quota-banner[data-tone="caution"] .dsh-zen-quota-icon{color:#8a5508}' +
    '#dsh-zen-quota-banner[data-tone="danger"] .dsh-zen-quota-icon{color:#c23b3b}' +
    '#dsh-zen-quota-banner .dsh-zen-quota-text{min-width:0;flex:0 1 auto;text-align:center;text-wrap:balance}' +
    '#dsh-zen-quota-banner .dsh-zen-quota-actions{display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;max-width:100%}' +
    '#dsh-zen-quota-banner a,#dsh-zen-quota-banner button{appearance:none;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:999px;padding:0 11px;min-height:26px;flex-shrink:0;background:#3D5CFF;color:#fff;font:inherit;font-size:11.5px;line-height:1;font-weight:600;cursor:pointer;touch-action:manipulation;text-decoration:none;pointer-events:auto}' +
    '#dsh-zen-quota-banner button[data-act="snooze-7d"],#dsh-zen-quota-banner button[data-act="dismiss"]{background:rgba(15,17,21,.08);color:#111318;font-weight:500}' +
    '#dsh-zen-quota-banner button[data-act="close"]{background:rgba(15,17,21,.06);color:#4d5664;font-weight:500}' +
    '@media (prefers-color-scheme:dark){#dsh-zen-quota-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}#dsh-zen-quota-banner[data-tone="caution"]{background:rgba(56,42,16,.90);color:#fde8bf;box-shadow:none}#dsh-zen-quota-banner[data-tone="caution"] .dsh-zen-quota-icon{color:#d9a14a}#dsh-zen-quota-banner[data-tone="danger"]{background:rgba(62,22,25,.90);color:#ffd7d7;box-shadow:none}#dsh-zen-quota-banner[data-tone="danger"] .dsh-zen-quota-icon{color:#e06666}#dsh-zen-quota-banner a,#dsh-zen-quota-banner button{background:#8299ff;color:#151517}#dsh-zen-quota-banner button[data-act="snooze-7d"],#dsh-zen-quota-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}#dsh-zen-quota-banner button[data-act="close"]{background:rgba(255,255,255,.09);color:#cbd5e1}}' +
    'body[data-ds-dark-theme] #dsh-zen-quota-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}body[data-ds-dark-theme] #dsh-zen-quota-banner[data-tone="caution"]{background:rgba(56,42,16,.90);color:#fde8bf;box-shadow:none}body[data-ds-dark-theme] #dsh-zen-quota-banner[data-tone="caution"] .dsh-zen-quota-icon{color:#d9a14a}body[data-ds-dark-theme] #dsh-zen-quota-banner[data-tone="danger"]{background:rgba(62,22,25,.90);color:#ffd7d7;box-shadow:none}body[data-ds-dark-theme] #dsh-zen-quota-banner[data-tone="danger"] .dsh-zen-quota-icon{color:#e06666}body[data-ds-dark-theme] #dsh-zen-quota-banner a,body[data-ds-dark-theme] #dsh-zen-quota-banner button{background:#8299ff;color:#151517}body[data-ds-dark-theme] #dsh-zen-quota-banner button[data-act="snooze-7d"],body[data-ds-dark-theme] #dsh-zen-quota-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}body[data-ds-dark-theme] #dsh-zen-quota-banner button[data-act="close"]{background:rgba(255,255,255,.09);color:#cbd5e1}' +
    'html[data-ds-theme-source="light"] #dsh-zen-quota-banner{background:rgba(255,255,255,.94);color:#111318;box-shadow:0 8px 28px rgba(15,17,21,.12),0 2px 8px rgba(15,17,21,.06)}html[data-ds-theme-source="light"] #dsh-zen-quota-banner[data-tone="caution"]{background:rgba(255,245,222,.92);color:#4a3208;box-shadow:none}html[data-ds-theme-source="light"] #dsh-zen-quota-banner[data-tone="caution"] .dsh-zen-quota-icon{color:#8a5508}html[data-ds-theme-source="light"] #dsh-zen-quota-banner[data-tone="danger"]{background:rgba(255,236,236,.92);color:#4a1111;box-shadow:none}html[data-ds-theme-source="light"] #dsh-zen-quota-banner[data-tone="danger"] .dsh-zen-quota-icon{color:#c23b3b}html[data-ds-theme-source="light"] #dsh-zen-quota-banner a,html[data-ds-theme-source="light"] #dsh-zen-quota-banner button{background:#3D5CFF;color:#fff}html[data-ds-theme-source="light"] #dsh-zen-quota-banner button[data-act="snooze-7d"],html[data-ds-theme-source="light"] #dsh-zen-quota-banner button[data-act="dismiss"]{background:rgba(15,17,21,.08);color:#111318}html[data-ds-theme-source="light"] #dsh-zen-quota-banner button[data-act="close"]{background:rgba(15,17,21,.06);color:#4d5664}' +
    'html[data-ds-theme-source="dark"] #dsh-zen-quota-banner{background:rgba(28,31,38,.94);color:#f4f5f7;box-shadow:0 12px 34px rgba(0,0,0,.48)}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner[data-tone="caution"]{background:rgba(56,42,16,.90);color:#fde8bf;box-shadow:none}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner[data-tone="caution"] .dsh-zen-quota-icon{color:#d9a14a}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner[data-tone="danger"]{background:rgba(62,22,25,.90);color:#ffd7d7;box-shadow:none}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner[data-tone="danger"] .dsh-zen-quota-icon{color:#e06666}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner a,html[data-ds-theme-source="dark"] #dsh-zen-quota-banner button{background:#8299ff;color:#151517}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner button[data-act="snooze-7d"],html[data-ds-theme-source="dark"] #dsh-zen-quota-banner button[data-act="dismiss"]{background:rgba(255,255,255,.12);color:#f4f5f7}html[data-ds-theme-source="dark"] #dsh-zen-quota-banner button[data-act="close"]{background:rgba(255,255,255,.09);color:#cbd5e1}' +
    '@media (min-width:768px) and (max-width:1023.98px){#dsh-zen-quota-banner{max-width:min(520px,calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))}}' +
    '@media (min-width:1024px){#dsh-zen-quota-banner{display:none!important}}' +
    '@media (forced-colors:active){#dsh-zen-quota-banner{border:1px solid CanvasText}}'
  var NOTIF_THEME_LIGHT =
    '--n-bg:rgba(255,255,255,.97);--n-fg:#111318;--n-sub:#5c6470;' +
    '--n-shadow:0 8px 28px rgba(15,17,21,.12),0 2px 8px rgba(15,17,21,.06);--n-badge-bg:rgba(61,92,255,.10);--n-badge-fg:#3D5CFF;' +
    '--n-primary-bg:#3D5CFF;--n-primary-fg:#fff;--n-secondary-bg:rgba(15,17,21,.08);--n-secondary-fg:#111318'
  var NOTIF_THEME_DARK =
    '--n-bg:rgba(28,31,38,.96);--n-fg:#f4f5f7;--n-sub:#a3aab8;' +
    '--n-shadow:0 12px 34px rgba(0,0,0,.48);--n-badge-bg:rgba(130,153,255,.16);--n-badge-fg:#8299ff;' +
    '--n-primary-bg:#8299ff;--n-primary-fg:#151517;--n-secondary-bg:rgba(255,255,255,.12);--n-secondary-fg:#f4f5f7'
  var NOTIF_HINT_CSS =
    '#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{' + NOTIF_THEME_LIGHT + '}' +
    '#dsh-pwa-notif-hint{position:fixed;left:max(12px,env(safe-area-inset-left));right:max(12px,env(safe-area-inset-right));bottom:max(96px,calc(env(safe-area-inset-bottom) + 96px));z-index:2147483005;max-width:420px;margin:0 auto;box-sizing:border-box;padding:16px;border:none;border-radius:16px;background:var(--n-bg);color:var(--n-fg);font:13px/1.55 -apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;box-shadow:var(--n-shadow);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-head{display:flex;align-items:center;gap:10px;margin-bottom:8px}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-badge{flex:none;width:32px;height:32px;border-radius:10px;display:grid;place-items:center;background:var(--n-badge-bg);color:var(--n-badge-fg)}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-badge svg{width:17px;height:17px;display:block}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-title{flex:1 1 auto;min-width:0;color:var(--n-fg);font-size:15px;font-weight:650;line-height:1.35}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-body{color:var(--n-sub);font-size:13px;line-height:1.55}' +
    '#dsh-pwa-notif-hint .dsh-pwa-notif-actions{display:flex;gap:10px;margin-top:14px}' +
    '#dsh-pwa-notif-hint button.dsh-pwa-notif-btn{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;flex:1 1 0;min-height:36px;padding:0 16px;border:0;border-radius:999px;font:inherit;font-size:13px;font-weight:600;line-height:1;cursor:pointer;touch-action:manipulation;-webkit-tap-highlight-color:transparent}' +
    '#dsh-pwa-notif-hint button.dsh-pwa-notif-primary{background:var(--n-primary-bg);color:var(--n-primary-fg)}' +
    '#dsh-pwa-notif-hint button.dsh-pwa-notif-secondary{background:var(--n-secondary-bg);color:var(--n-secondary-fg);font-weight:500}' +
    '#dsh-pwa-notif-hint button.dsh-pwa-notif-btn:active{opacity:.82}' +
    '#dsh-pwa-foreground-reminder{position:fixed;left:calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);transform:translateX(-50%);bottom:max(96px,calc(env(safe-area-inset-bottom) + 96px));z-index:2147483004;width:max-content;max-width:calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));box-sizing:border-box;display:inline-flex;align-items:center;gap:10px;padding:8px 16px 8px 10px;border:none;border-radius:999px;background:var(--n-bg);color:var(--n-fg);font:12.5px/1.4 -apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;box-shadow:var(--n-shadow);-webkit-backdrop-filter:blur(12px);backdrop-filter:blur(12px)}' +
    '#dsh-pwa-foreground-reminder .dsh-pwa-notif-badge{flex:none;width:26px;height:26px;border-radius:999px;display:grid;place-items:center;background:var(--n-badge-bg);color:var(--n-badge-fg)}' +
    '#dsh-pwa-foreground-reminder .dsh-pwa-notif-badge svg{width:14px;height:14px;display:block}' +
    '#dsh-pwa-foreground-reminder .dsh-pwa-notif-reminder-text{flex:0 1 auto;min-width:0;color:var(--n-fg)}' +
    '@media (prefers-color-scheme:dark){#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{' + NOTIF_THEME_DARK + '}}' +
    '@media (max-width:1023px){body[data-ds-dark-theme] #dsh-pwa-notif-hint,body[data-ds-dark-theme] #dsh-pwa-foreground-reminder{' + NOTIF_THEME_DARK + '}}' +
    'html[data-ds-theme-source="light"] #dsh-pwa-notif-hint,html[data-ds-theme-source="light"] #dsh-pwa-foreground-reminder{' + NOTIF_THEME_LIGHT + '}' +
    'html[data-ds-theme-source="dark"] #dsh-pwa-notif-hint,html[data-ds-theme-source="dark"] #dsh-pwa-foreground-reminder{' + NOTIF_THEME_DARK + '}' +
    '@media (forced-colors:active){#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{border:1px solid CanvasText}}'
  function ensureNotifStyle() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return
    if (typeof document.getElementById === 'function' && document.getElementById('dsh-pwa-notif-style')) return
    var style = document.createElement('style')
    style.id = 'dsh-pwa-notif-style'
    style.textContent = NOTIF_HINT_CSS
    var parent = document.head || document.body
    if (parent && typeof parent.appendChild === 'function') {
      parent.appendChild(style)
    }
  }

  function isIdleOnHome() {
    if (!isRealUiMounted()) return false
    var home = typeof document.querySelector === 'function' ? document.querySelector('[data-mobile-nav="home"]') : null
    if (!home || home.getAttribute('aria-hidden') === 'true') return false
    if (home.getAttribute('aria-busy') === 'true') return false
    if (typeof home.querySelector === 'function' && home.querySelector('[data-mobile-nav="home-loading"]')) return false
    var active = document.activeElement
    if (active && active !== document.body) {
      var tag = String(active.tagName || '').toUpperCase()
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) return false
    }
    return true
  }

  function reloadOnce() {
    try {
      if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.getItem === 'function') {
        var prevAt = Number(sessionStorage.getItem('dsh_shell_reload_at') || 0)
        if (prevAt > 0 && Date.now() - prevAt < 15000) return false
        sessionStorage.setItem('dsh_shell_reload_at', String(Date.now()))
      }
    } catch (e) {}
    retryStarted = true
    clearRetryState()
    retryFromNetwork()
    return true
  }

  function shellUpdateVersionKey(detail) {
    if (!detail || typeof detail !== 'object') return '__anonymous__'
    var assets = typeof detail.assets === 'string' ? detail.assets : ''
    var bootSig = typeof detail.bootSig === 'string' ? detail.bootSig : ''
    var entry = typeof detail.entry === 'string' ? normalizeVersionEntry(detail.entry) : ''
    var etag = typeof detail.etag === 'string' ? detail.etag : ''
    if (!assets && !bootSig && !entry && !etag) return '__anonymous__'
    return JSON.stringify([assets, bootSig, entry, etag])
  }

  function hasVisibleSessionConnBanner() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false
    var conn = document.querySelector('[data-mobile-nav="session-conn-banner"]')
    return Boolean(conn && (typeof conn.getAttribute !== 'function' || conn.getAttribute('aria-hidden') !== 'true'))
  }

  function syncUpdateBannerLayout() {
    if (updateBanner && updateBanner.parentNode) {
      setOrRemoveBootAttr(updateBanner, 'data-avoid-conn', hasVisibleSessionConnBanner() ? '1' : '')
    }
  }

  function hideUpdateBanner() {
    if (updateBanner && updateBanner.parentNode) updateBanner.remove()
    updateBanner = null
    syncQuotaBannerLayout()
  }

  function showUpdateBanner() {
    if (!isNonDesktop || isDesktopWidth() || authLost) return
    if (updateBanner && updateBanner.parentNode) {
      syncUpdateBannerLayout()
      syncQuotaBannerLayout()
      return
    }
    var existing = typeof document.getElementById === 'function' ? document.getElementById('dsh-zen-update-banner') : null
    if (existing) {
      updateBanner = existing
      syncUpdateBannerLayout()
      syncQuotaBannerLayout()
      return
    }
    if (!document.body || typeof document.createElement !== 'function') return
    if (typeof document.getElementById === 'function' && !document.getElementById('dsh-zen-update-banner-style')) {
      var style = document.createElement('style')
      style.id = 'dsh-zen-update-banner-style'
      style.textContent = UPDATE_BANNER_CSS
      if (document.head && typeof document.head.appendChild === 'function') document.head.appendChild(style)
    }
    var el = document.createElement('div')
    el.id = 'dsh-zen-update-banner'
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    var label = document.createElement('span')
    label.textContent = T.updateAvailable
    var button = document.createElement('button')
    button.type = 'button'
    button.setAttribute('data-act', 'refresh')
    button.textContent = T.refresh
    if (typeof button.addEventListener === 'function') {
      button.addEventListener('click', function () {
        if (reloadOnce()) {
          pendingShellUpdate = false
          pendingShellVersionKey = null
          dismissedShellVersionKey = null
          hideUpdateBanner()
          stopPendingShellWatcher()
        }
      })
    }
    var dismissButton = document.createElement('button')
    dismissButton.type = 'button'
    dismissButton.setAttribute('data-act', 'dismiss')
    dismissButton.textContent = T.later
    if (typeof dismissButton.addEventListener === 'function') {
      dismissButton.addEventListener('click', function () {
        dismissedShellVersionKey = pendingShellVersionKey || '__anonymous__'
        hideUpdateBanner()
      })
    }
    el.appendChild(label)
    el.appendChild(button)
    el.appendChild(dismissButton)
    document.body.appendChild(el)
    updateBanner = el
    syncUpdateBannerLayout()
    syncQuotaBannerLayout()
  }

  var QUOTA_STATUS_PATH = '/_dsh/zen-remote/client/remote-status'
  var QUOTA_POLL_INTERVAL_MS = 30000
  var QUOTA_FETCH_TIMEOUT_MS = 8000
  var QUOTA_STACK_GAP_PX = 8
  var quotaBannerEl = null
  var quotaPollTimer = null
  var quotaFetchTimer = null
  var quotaAbortController = null
  var quotaPollGen = 0
  var quotaInFlight = false
  var quotaPageSuspended = false
  var quotaPollStopped = false
  var quotaWatcherStarted = false
  var quotaLifecycleInstalled = false
  var quotaBannerSignature = ''
  var quotaLayoutObserver = null
  var quotaResizeObserver = null
  var quotaResizeObserved = []
  var quotaTrackedElements = []
  var quotaLayoutRafId = null
  var quotaLastAvoidConn = ''
  var quotaLastAvoidUpdate = ''
  var quotaLastTop = ''
  var quotaLastRootOffset = null
  var quotaLastDesktopWidth = null
  var quotaMatchMedia = null
  var quotaMemoryDismissed = {}
  var quotaLastPayload = null
  var quotaBannerViewMounted = false
  var quotaLastSyncedSeq = 0
  var QUOTA_BANNER_CHANGE_EVENT = 'dsh-zen-quota-banner-change'
  var QUOTA_SYNC_KEY = '__DSH_ZEN_QUOTA_SYNC__'
  var QUOTA_SYNC_EVENT = 'dsh-zen-quota-status-sync'

  function quotaSyncStateJs() {
    try {
      var existing = window[QUOTA_SYNC_KEY]
      if (existing && typeof existing === 'object' && Object.prototype.toString.call(existing) !== '[object Array]') {
        if (typeof existing.nextReqId !== 'number' || !isFinite(existing.nextReqId)) existing.nextReqId = 0
        if (typeof existing.appliedReqId !== 'number' || !isFinite(existing.appliedReqId)) existing.appliedReqId = 0
        if (typeof existing.seq !== 'number' || !isFinite(existing.seq)) existing.seq = 0
        if (existing.latest === undefined) existing.latest = null
        return existing
      }
    } catch (e) {}
    var created = { nextReqId: 0, appliedReqId: 0, seq: 0, latest: null }
    try {
      window[QUOTA_SYNC_KEY] = created
    } catch (e) {}
    return created
  }

  function beginQuotaSyncReqJs() {
    var sync = quotaSyncStateJs()
    sync.nextReqId += 1
    return sync.nextReqId
  }

  function extractQuotaSyncPayloadJs(body) {
    if (!body || typeof body !== 'object') return null
    var origins = []
    function addOrigin(rawOrigin) {
      if (typeof rawOrigin !== 'string') return
      try {
        var parsedOrigin = new URL(rawOrigin.replace(/^\s+|\s+$/g, ''))
        if ((parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') && parsedOrigin.origin !== 'null' && origins.indexOf(parsedOrigin.origin) === -1) {
          origins.push(parsedOrigin.origin)
        }
      } catch (e) {}
    }
    if (Object.prototype.toString.call(body.relayQuotaActionOrigins) === '[object Array]') {
      for (var i = 0; i < body.relayQuotaActionOrigins.length; i += 1) addOrigin(body.relayQuotaActionOrigins[i])
    }
    addOrigin(body.gatewayOrigin)
    addOrigin(body.gatewayConsoleUrl)
    return {
      relayQuotaState: body.relayQuotaState !== undefined ? body.relayQuotaState : undefined,
      relayQuotaExhausted: body.relayQuotaExhausted === true,
      relayQuotaActionOrigins: origins
    }
  }

  function publishQuotaSyncJs(reqId, body) {
    var sync = quotaSyncStateJs()
    if (typeof reqId === 'number' && reqId > 0 && reqId < sync.appliedReqId) {
      return sync.latest
    }
    if (typeof reqId === 'number' && reqId > sync.appliedReqId) {
      sync.appliedReqId = reqId
    }
    var payload = extractQuotaSyncPayloadJs(body)
    sync.seq += 1
    sync.latest = payload
    quotaLastSyncedSeq = sync.seq
    try {
      if (typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(QUOTA_SYNC_EVENT, { detail: { seq: sync.seq, source: 'pwa' } }))
      }
    } catch (e) {}
    return payload
  }

  function syncQuotaFromSharedJs() {
    var sync = quotaSyncStateJs()
    if (sync.seq > 0) {
      quotaLastSyncedSeq = sync.seq
      quotaLastPayload = sync.latest
      applyQuotaStatusBody(sync.latest)
      return true
    }
    return false
  }

  function handleQuotaExternalSync(ev) {
    if (quotaPollStopped || authLost || isAuthLost()) return
    if (ev && ev.detail && ev.detail.source === 'pwa') return
    var sync = quotaSyncStateJs()
    if (sync.seq === quotaLastSyncedSeq) return
    quotaLastSyncedSeq = sync.seq
    quotaLastPayload = sync.latest
    if (!isDesktopWidth() && !quotaPageSuspended && document.visibilityState !== 'hidden') {
      applyQuotaStatusBody(sync.latest)
    }
  }

  function quotaMemStoreJs() {
    try {
      var existing = window.__DSH_ZEN_QUOTA_DISMISSED__
      if (existing && typeof existing === 'object' && Object.prototype.toString.call(existing) !== '[object Array]') return existing
    } catch (e) {}
    try {
      window.__DSH_ZEN_QUOTA_DISMISSED__ = quotaMemoryDismissed
    } catch (e) {}
    return quotaMemoryDismissed
  }

  function syncQuotaBannerOwnership(mounted) {
    try {
      if (window.__DSH_PWA__) {
        window.__DSH_PWA__.quotaBannerMounted = mounted === true
        window.__DSH_PWA__.quotaBannerOwned = mounted === true
      }
    } catch (e) {}
    try {
      if (window.__DSH_PWA__ && typeof window.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent(QUOTA_BANNER_CHANGE_EVENT, { detail: { mounted: mounted === true } }))
      }
    } catch (e) {}
  }

  function safeQuotaActionHrefJs(actionUrl, allowedOrigins) {
    if (typeof actionUrl !== 'string') return null
    var trimmed = actionUrl.replace(/^\s+|\s+$/g, '')
    if (trimmed === '' || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
    var parsed
    try { parsed = new URL(trimmed) } catch (e) { return null }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname || parsed.origin === 'null' || parsed.username || parsed.password) return null
    if (!allowedOrigins || allowedOrigins.length === 0) return null
    for (var i = 0; i < allowedOrigins.length; i += 1) {
      var candidate = allowedOrigins[i]
      if (typeof candidate !== 'string') continue
      var allowedTrimmed = candidate.replace(/^\s+|\s+$/g, '')
      if (allowedTrimmed === '') continue
      try {
        var allowedUrl = new URL(allowedTrimmed)
        if ((allowedUrl.protocol === 'http:' || allowedUrl.protocol === 'https:') && allowedUrl.origin === parsed.origin) {
          return parsed.href
        }
      } catch (e) {}
    }
    return null
  }

  function classifyQuotaStateJs(quota, exhaustedFlag) {
    if (exhaustedFlag === true || quota.hardStopped === true) {
      return {
        state: Object.assign({}, quota, { level: 'exhausted', softThrottled: false, hardStopped: true }),
        level: 'exhausted',
        hardStop: true,
        softThrottle: false
      }
    }
    if (quota.level === 'ok') {
      return {
        state: Object.assign({}, quota, { softThrottled: false, hardStopped: false }),
        level: 'ok',
        hardStop: false,
        softThrottle: false
      }
    }
    if (quota.softThrottled === true && quota.hardStopped !== true) {
      return {
        state: Object.assign({}, quota, { level: 'exhausted', softThrottled: true, hardStopped: false }),
        level: 'exhausted',
        hardStop: false,
        softThrottle: true
      }
    }
    if (quota.level === 'exhausted') {
      return {
        state: Object.assign({}, quota, { level: 'exhausted', softThrottled: false, hardStopped: true }),
        level: 'exhausted',
        hardStop: true,
        softThrottle: false
      }
    }
    return {
      state: Object.assign({}, quota, { softThrottled: false, hardStopped: false }),
      level: quota.level,
      hardStop: false,
      softThrottle: false
    }
  }

  function parseQuotaStateJs(raw, allowedOrigins) {
    if (!raw || typeof raw !== 'object' || Object.prototype.toString.call(raw) === '[object Array]') return null
    var level = raw.level
    if (level !== 'ok' && level !== 'warning' && level !== 'critical' && level !== 'exhausted') return null
    function safeInt(v) {
      return typeof v === 'number' && isFinite(v) && Math.floor(v) === v && v >= 0 && v <= 9007199254740991
    }
    if (!safeInt(raw.pct) || !safeInt(raw.usedBytes) || !safeInt(raw.baseQuotaBytes) || raw.baseQuotaBytes <= 0 || !safeInt(raw.packRemainingBytes)) {
      return null
    }
    if (typeof raw.softThrottled !== 'boolean' || typeof raw.hardStopped !== 'boolean') return null
    var out = {
      level: level,
      pct: raw.pct,
      usedBytes: raw.usedBytes,
      baseQuotaBytes: raw.baseQuotaBytes,
      packRemainingBytes: raw.packRemainingBytes,
      softThrottled: raw.softThrottled,
      hardStopped: raw.hardStopped
    }
    var rawPackTotal = raw.packTotalBytes
    if (safeInt(rawPackTotal) && rawPackTotal > 0 && rawPackTotal >= raw.packRemainingBytes && raw.packRemainingBytes > 0) {
      out.packTotalBytes = rawPackTotal
    }
    if (typeof raw.softThrottleRateKbps === 'number' && isFinite(raw.softThrottleRateKbps) && raw.softThrottleRateKbps > 0 && raw.softThrottleRateKbps <= 1000000000) {
      out.softThrottleRateKbps = raw.softThrottleRateKbps
    }
    if (raw.actionKind === 'topup' || raw.actionKind === 'upgrade') out.actionKind = raw.actionKind
    if (raw.actionUrl !== undefined && raw.actionUrl !== null) {
      var href = safeQuotaActionHrefJs(raw.actionUrl, allowedOrigins)
      if (href !== null) out.actionUrl = href
    }
    return classifyQuotaStateJs(out, false).state
  }

  function deriveQuotaViewJs(quota, exhaustedFlag, allowedOrigins) {
    if (!quota) {
      if (exhaustedFlag !== true) return null
      return {
        tone: 'danger',
        level: 'exhausted',
        activePool: 'exhausted',
        packTotalBytes: null,
        legacy: true,
        pct: null,
        softThrottled: false,
        hardStopped: true,
        rate: null,
        actionHref: null,
        actionKind: 'upgrade'
      }
    }
    var classified = classifyQuotaStateJs(quota, exhaustedFlag === true)
    if (classified.level === 'ok') return null
    var danger = classified.level === 'exhausted'
    var activePool = danger
      ? 'exhausted'
      : (quota.usedBytes >= quota.baseQuotaBytes && quota.packRemainingBytes > 0 ? 'pack' : 'base')
    var packTotalBytes = !danger
      && quota.packRemainingBytes > 0
      && typeof quota.packTotalBytes === 'number'
      && isFinite(quota.packTotalBytes)
      && Math.floor(quota.packTotalBytes) === quota.packTotalBytes
      && quota.packTotalBytes > 0
      && quota.packTotalBytes >= quota.packRemainingBytes
      ? quota.packTotalBytes
      : null
    return {
      tone: danger ? 'danger' : 'caution',
      level: classified.level,
      activePool: activePool,
      packTotalBytes: packTotalBytes,
      legacy: false,
      pct: classified.state.pct,
      softThrottled: classified.softThrottle,
      hardStopped: classified.hardStop,
      rate: classified.softThrottle && typeof quota.softThrottleRateKbps === 'number' ? quota.softThrottleRateKbps : null,
      actionHref: quota.actionUrl ? safeQuotaActionHrefJs(quota.actionUrl, allowedOrigins) : null,
      actionKind: quota.actionKind === 'topup' ? 'topup' : 'upgrade'
    }
  }

  function quotaDateStampJs(now) {
    var d = new Date(now)
    function pad(n) { return n < 10 ? '0' + n : String(n) }
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
  }

  var QUOTA_SNOOZE_7D_MS = 7 * 24 * 60 * 60 * 1000
  var QUOTA_FLOAT_BASE_TOP_PX = 12

  function quotaDismissKeyJs(origin, level, now) {
    return 'dsh-zen-quota-banner-dismissed:' + origin + ':' + quotaDateStampJs(now) + ':' + level
  }

  function quotaSnoozeKeyJs(origin, level) {
    return 'dsh-zen-quota-banner-snooze:' + origin + ':' + level
  }

  function quotaClosedKeyJs(origin, level) {
    return 'dsh-zen-quota-banner-closed:' + origin + ':' + level
  }

  function isQuotaDismissedJs(origin, level) {
    var now = Date.now()
    var mem = quotaMemStoreJs()
    var closedKey = quotaClosedKeyJs(origin, level)
    if (mem[closedKey] === true) return true
    try {
      var sess = window.sessionStorage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
      if (sess && sess.getItem(closedKey) === '1') return true
    } catch (e) {}
    var snoozeKey = quotaSnoozeKeyJs(origin, level)
    if (typeof mem[snoozeKey] === 'number' && mem[snoozeKey] > now) return true
    try {
      var storage = window.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null)
      if (storage) {
        var rawUntil = storage.getItem(snoozeKey)
        if (rawUntil) {
          var until = Number(rawUntil)
          if (isFinite(until) && until > now) return true
        }
      }
    } catch (e) {}
    if (level === 'warning' || level === 'critical') {
      var key = quotaDismissKeyJs(origin, level, now)
      if (mem[key] === true) return true
      try {
        var dailyStorage = window.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null)
        if (dailyStorage && dailyStorage.getItem(key) === '1') return true
      } catch (e) {}
    }
    return false
  }

  function closeQuotaForSessionJs(origin, level) {
    var key = quotaClosedKeyJs(origin, level)
    quotaMemStoreJs()[key] = true
    try {
      var sess = window.sessionStorage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
      if (sess) sess.setItem(key, '1')
    } catch (e) {}
  }

  function snoozeQuotaFor7DaysJs(origin, level) {
    var now = Date.now()
    var until = now + QUOTA_SNOOZE_7D_MS
    var key = quotaSnoozeKeyJs(origin, level)
    quotaMemStoreJs()[key] = until
    try {
      var storage = window.localStorage || (typeof localStorage !== 'undefined' ? localStorage : null)
      if (storage) storage.setItem(key, String(until))
    } catch (e) {}
    if (level === 'warning' || level === 'critical') {
      var dailyKey = quotaDismissKeyJs(origin, level, now)
      quotaMemStoreJs()[dailyKey] = true
    }
  }

  function quotaCopyForViewJs(view) {
    if (view.activePool === 'pack') {
      if (view.level === 'warning') return quotaText('quotaPackWarn', { pct: String(view.pct) })
      if (view.level === 'critical') return quotaText('quotaPackCritical', { pct: String(view.pct) })
    }
    if (view.level === 'warning') return quotaText('quotaWarn', { pct: String(view.pct) })
    if (view.level === 'critical') return quotaText('quotaCritical', { pct: String(view.pct) })
    if (view.legacy) return quotaText('quotaLegacyExhausted')
    if (view.softThrottled) {
      if (view.actionHref !== null) {
        return quotaText(view.actionKind === 'upgrade' ? 'quotaExhaustedSoftUpgrade' : 'quotaExhaustedSoftTopup')
      }
      return quotaText('quotaExhaustedSoft')
    }
    return quotaText('quotaExhaustedHard')
  }

  function quotaActionLabelForViewJs(view) {
    return quotaText(view.actionKind === 'topup' ? 'quotaActionTopup' : 'quotaActionPlans')
  }

  function quotaElementHeight(el) {
    if (!el) return 0
    try {
      if (typeof el.getBoundingClientRect === 'function') {
        var rect = el.getBoundingClientRect()
        if (rect && typeof rect.height === 'number' && isFinite(rect.height) && rect.height > 0) return rect.height
      }
    } catch (e) {}
    if (typeof el.offsetHeight === 'number' && el.offsetHeight > 0) return el.offsetHeight
    if (typeof el.clientHeight === 'number' && el.clientHeight > 0) return el.clientHeight
    return 0
  }

  function readQuotaCssPx(name) {
    try {
      if (typeof getComputedStyle !== 'function' || typeof document === 'undefined' || !document.documentElement) return 0
      var raw = getComputedStyle(document.documentElement).getPropertyValue(name)
      var parsed = parseFloat(raw)
      return isFinite(parsed) ? parsed : 0
    } catch (e) {
      return 0
    }
  }

  function setRootQuotaOffset(offsetPx) {
    var nextValue = offsetPx > 0 ? offsetPx + 'px' : '0px'
    if (quotaLastRootOffset === nextValue) return
    try {
      var root = document.documentElement
      if (root && root.style && typeof root.style.setProperty === 'function') {
        root.style.setProperty('--zr-quota-banner-offset', nextValue)
        quotaLastRootOffset = nextValue
      }
    } catch (e) {}
  }

  var QUOTA_AVOID_SELECTORS = [
    '[data-mobile-nav="conn-banner"]',
    '[data-mobile-nav="compat-soft-wrap"]',
    '[data-mobile-nav="compat-hard-wrap"]',
    '[data-mobile-nav="compat-pill"]',
    '[data-mobile-nav="compat-card"]',
    '[data-mobile-nav="tablet-compat-wrap"]'
  ]
  var QUOTA_AVOID_COMBINED_SELECTOR = QUOTA_AVOID_SELECTORS.join(', ')
  var QUOTA_RELEVANT_SELECTORS = [
    '#dsh-zen-update-banner',
    '[data-mobile-nav="session-conn-banner"]',
    '[data-mobile-nav="home"]'
  ].concat(QUOTA_AVOID_SELECTORS)
  var QUOTA_RELEVANT_COMBINED_SELECTOR = QUOTA_RELEVANT_SELECTORS.join(', ')
  var QUOTA_AVOID_SUBTREE_MOBILE_NAV = {
    'session-conn-banner': true,
    'conn-banner': true,
    'compat-soft-wrap': true,
    'compat-hard-wrap': true,
    'compat-pill': true,
    'compat-card': true,
    'tablet-compat-wrap': true
  }
  var QUOTA_RELEVANT_MOBILE_NAV = {
    'session-conn-banner': true,
    home: true,
    'conn-banner': true,
    'compat-soft-wrap': true,
    'compat-hard-wrap': true,
    'compat-pill': true,
    'compat-card': true,
    'tablet-compat-wrap': true
  }

  function getVisibleQuotaAvoidRect(el) {
    if (!el) return null
    try {
      var node = el
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.getAttribute && node.getAttribute('aria-hidden') === 'true') return null
        if (node.getAttribute && node.getAttribute('data-mobile-nav') === 'home' && node.getAttribute('data-view') === 'session') return null
        if (node.hidden === true || (node.hasAttribute && node.hasAttribute('hidden'))) return null
        node = node.parentNode || node.parentElement
      }
      if (typeof el.getBoundingClientRect !== 'function') return null
      var rect = el.getBoundingClientRect()
      if (rect && rect.height > 0 && rect.width > 0 && rect.bottom > 0) return rect
      return null
    } catch (e) {
      return null
    }
  }

  function queryQuotaAvoidElements() {
    var out = []
    try {
      if (typeof document.querySelectorAll === 'function') {
        var list = document.querySelectorAll(QUOTA_AVOID_COMBINED_SELECTOR)
        if (list) {
          for (var i = 0; i < list.length; i += 1) out.push(list[i])
        }
        return out
      }
      if (typeof document.querySelector === 'function') {
        for (var j = 0; j < QUOTA_AVOID_SELECTORS.length; j += 1) {
          var one = document.querySelector(QUOTA_AVOID_SELECTORS[j])
          if (one) out.push(one)
        }
      }
    } catch (e) {}
    return out
  }

  function quotaHomeElement() {
    try {
      if (typeof document.querySelector !== 'function') return null
      var home = document.querySelector('[data-mobile-nav="home"]')
      if (!home) return null
      if (home.getAttribute && home.getAttribute('aria-hidden') === 'true') return null
      if (home.getAttribute && home.getAttribute('data-view') === 'session') return null
      return home
    } catch (e) {
      return null
    }
  }

  function collectQuotaAvoidElements() {
    var elements = []
    var maxBottom = 0
    var matches = queryQuotaAvoidElements()
    for (var i = 0; i < matches.length; i += 1) {
      var el = matches[i]
      if (!el || elements.indexOf(el) !== -1) continue
      elements.push(el)
      var rect = getVisibleQuotaAvoidRect(el)
      if (!rect) continue
      if (isFinite(rect.bottom) && rect.bottom > maxBottom) maxBottom = rect.bottom
    }
    var home = quotaHomeElement()
    if (home && elements.indexOf(home) === -1) elements.push(home)
    return { elements: elements, maxBottom: maxBottom }
  }

  function cancelScheduledQuotaBannerLayout() {
    if (quotaLayoutRafId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        try { cancelAnimationFrame(quotaLayoutRafId) } catch (e) {}
      }
      quotaLayoutRafId = null
    }
  }

  function scheduleQuotaBannerLayout() {
    if (!quotaBannerEl || !quotaBannerEl.parentNode) return
    if (typeof requestAnimationFrame === 'function') {
      if (quotaLayoutRafId !== null) return
      var flushedSync = false
      var id = requestAnimationFrame(function () {
        flushedSync = true
        quotaLayoutRafId = null
        syncQuotaBannerLayout()
      })
      if (!flushedSync) {
        quotaLayoutRafId = id
      }
      return
    }
    syncQuotaBannerLayout()
  }

  function isQuotaTrackedNode(node) {
    if (!node || node === quotaBannerEl) return false
    return quotaTrackedElements.indexOf(node) !== -1 || quotaResizeObserved.indexOf(node) !== -1
  }

  function isInsideQuotaAvoidSubtree(node) {
    var cur = node
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur === quotaBannerEl) return false
      if (cur.id === 'dsh-zen-update-banner') return true
      try {
        if (typeof cur.getAttribute === 'function') {
          var mnav = cur.getAttribute('data-mobile-nav')
          if (mnav && QUOTA_AVOID_SUBTREE_MOBILE_NAV[mnav] === true) return true
        }
      } catch (e) {}
      cur = cur.parentNode || cur.parentElement
    }
    return false
  }

  function nodeMatchesQuotaRelevant(node) {
    if (!node) return false
    if (typeof node.nodeType === 'number' && node.nodeType !== 1) return false
    if (node.id === 'dsh-zen-update-banner') return true
    try {
      if (typeof node.getAttribute === 'function') {
        var mnav = node.getAttribute('data-mobile-nav')
        if (mnav && QUOTA_RELEVANT_MOBILE_NAV[mnav] === true) return true
      }
      if (typeof node.matches === 'function' && node.matches(QUOTA_RELEVANT_COMBINED_SELECTOR)) return true
    } catch (e) {}
    return false
  }

  function nodeHasChildElements(node) {
    if (!node) return false
    if (typeof node.childElementCount === 'number') return node.childElementCount > 0
    return Boolean(node.children && node.children.length > 0)
  }

  function nodeContainsQuotaRelevant(node) {
    if (!node) return false
    if (typeof node.nodeType === 'number' && node.nodeType !== 1 && node.nodeType !== 11) return false
    if (isQuotaTrackedNode(node) || nodeMatchesQuotaRelevant(node)) return true
    if (!nodeHasChildElements(node) || typeof node.querySelector !== 'function') return false
    try {
      if (typeof document.querySelectorAll === 'function') {
        return Boolean(node.querySelector(QUOTA_RELEVANT_COMBINED_SELECTOR))
      }
      for (var i = 0; i < QUOTA_RELEVANT_SELECTORS.length; i += 1) {
        if (node.querySelector(QUOTA_RELEVANT_SELECTORS[i])) return true
      }
    } catch (e) {}
    return false
  }

  function isAncestorOfTrackedQuotaNode(container) {
    if (!container || container === document.body || container === document.documentElement) return false
    var trackedList = quotaTrackedElements.length ? quotaTrackedElements : quotaResizeObserved
    for (var i = 0; i < trackedList.length; i += 1) {
      var tracked = trackedList[i]
      if (!tracked || tracked === quotaBannerEl) continue
      if (typeof container.contains === 'function') {
        try {
          if (container.contains(tracked)) return true
        } catch (e) {}
      } else {
        var cur = tracked.parentNode || tracked.parentElement
        while (cur && cur !== document.body && cur !== document.documentElement) {
          if (cur === container) return true
          cur = cur.parentNode || cur.parentElement
        }
      }
    }
    return false
  }

  function isQuotaMutationRelevant(mutations) {
    if (!mutations || Object.prototype.toString.call(mutations) !== '[object Array]' || mutations.length === 0) {
      return true
    }
    for (var i = 0; i < mutations.length; i += 1) {
      var rec = mutations[i]
      if (!rec) continue
      if (rec.type === 'attributes') {
        if (rec.attributeName === 'data-mobile-nav') return true
        if (isQuotaTrackedNode(rec.target) || nodeMatchesQuotaRelevant(rec.target) || isInsideQuotaAvoidSubtree(rec.target)) return true
        if ((rec.attributeName === 'aria-hidden' || rec.attributeName === 'hidden') && isAncestorOfTrackedQuotaNode(rec.target)) {
          return true
        }
        continue
      }
      if (isQuotaTrackedNode(rec.target) || nodeMatchesQuotaRelevant(rec.target) || isInsideQuotaAvoidSubtree(rec.target)) return true
      if (rec.addedNodes && rec.addedNodes.length) {
        for (var a = 0; a < rec.addedNodes.length; a += 1) {
          if (nodeContainsQuotaRelevant(rec.addedNodes[a])) return true
        }
      }
      if (rec.removedNodes && rec.removedNodes.length) {
        for (var r = 0; r < rec.removedNodes.length; r += 1) {
          if (nodeContainsQuotaRelevant(rec.removedNodes[r])) return true
        }
      }
    }
    return false
  }

  function stopQuotaDomObserver() {
    cancelScheduledQuotaBannerLayout()
    if (quotaLayoutObserver) {
      try { quotaLayoutObserver.disconnect() } catch (e) {}
      quotaLayoutObserver = null
    }
  }

  function stopQuotaResizeObserver() {
    if (quotaResizeObserver) {
      try { quotaResizeObserver.disconnect() } catch (e) {}
    }
    quotaResizeObserver = null
    quotaResizeObserved = []
  }

  function startQuotaDomObserver() {
    if (quotaLayoutObserver || typeof MutationObserver !== 'function' || !document.body) return
    try {
      quotaLayoutObserver = new MutationObserver(function (mutations) {
        if (!isQuotaMutationRelevant(mutations)) return
        scheduleQuotaBannerLayout()
      })
      quotaLayoutObserver.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-hidden', 'data-mobile-nav', 'data-state', 'data-view', 'hidden']
      })
    } catch (e) {
      quotaLayoutObserver = null
    }
  }

  function sameQuotaObservedElements(a, b) {
    if (a.length !== b.length) return false
    for (var i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  function observeQuotaResize(updateEl, avoidElements) {
    if (typeof ResizeObserver !== 'function' || !quotaBannerEl) return
    var desired = [quotaBannerEl]
    if (updateEl && updateEl.parentNode && desired.indexOf(updateEl) === -1) desired.push(updateEl)
    if (avoidElements && avoidElements.length) {
      for (var i = 0; i < avoidElements.length; i += 1) {
        var el = avoidElements[i]
        if (el && desired.indexOf(el) === -1) desired.push(el)
      }
    }
    if (quotaResizeObserver !== null && sameQuotaObservedElements(quotaResizeObserved, desired)) return
    if (quotaResizeObserver) {
      try { quotaResizeObserver.disconnect() } catch (e) {}
    }
    quotaResizeObserver = new ResizeObserver(function () {
      scheduleQuotaBannerLayout()
    })
    quotaResizeObserved = desired.slice()
    try {
      for (var j = 0; j < desired.length; j += 1) quotaResizeObserver.observe(desired[j])
    } catch (e) {}
  }

  function syncQuotaBannerLayout() {
    cancelScheduledQuotaBannerLayout()
    if (!quotaBannerEl || !quotaBannerEl.parentNode) {
      return
    }
    var connVisible = hasVisibleSessionConnBanner()
    var update = typeof document.getElementById === 'function' ? document.getElementById('dsh-zen-update-banner') : null
    var hasUpdate = Boolean(update && update.parentNode)
    var updateHeight = hasUpdate ? quotaElementHeight(update) : 0
    var avoid = collectQuotaAvoidElements()
    var safeArea = avoid.maxBottom > 0 ? readQuotaCssPx('--mnav-sat') + readQuotaCssPx('--mnav-vvt') : 0
    var bannerHeight = quotaElementHeight(quotaBannerEl)

    var avoidConnValue = connVisible ? '1' : ''
    var avoidUpdateValue = hasUpdate ? '1' : ''
    var offset = connVisible ? 130 : QUOTA_FLOAT_BASE_TOP_PX
    if (hasUpdate && updateHeight > 0) {
      offset += updateHeight + QUOTA_STACK_GAP_PX
    }
    if (avoid.maxBottom > 0) {
      var avoidOffset = avoid.maxBottom + QUOTA_STACK_GAP_PX - safeArea
      if (avoidOffset > offset) offset = avoidOffset
    }
    var nextTop = 'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + ' +
      (Math.round(offset * 100) / 100) + 'px)'
    var rootOffset = Math.max(0, Math.round((offset + bannerHeight + QUOTA_STACK_GAP_PX - 82) * 100) / 100)

    if (quotaLastAvoidConn !== avoidConnValue) {
      setOrRemoveBootAttr(quotaBannerEl, 'data-avoid-conn', avoidConnValue)
      quotaLastAvoidConn = avoidConnValue
    }
    if (quotaLastAvoidUpdate !== avoidUpdateValue) {
      setOrRemoveBootAttr(quotaBannerEl, 'data-avoid-update', avoidUpdateValue)
      quotaLastAvoidUpdate = avoidUpdateValue
    }
    if (quotaBannerEl.style && quotaLastTop !== nextTop) {
      quotaBannerEl.style.top = nextTop
      quotaLastTop = nextTop
    }
    setRootQuotaOffset(rootOffset)
    var tracked = []
    if (update && update.parentNode) tracked.push(update)
    for (var ti = 0; ti < avoid.elements.length; ti += 1) {
      var tel = avoid.elements[ti]
      if (tel && tracked.indexOf(tel) === -1) tracked.push(tel)
    }
    quotaTrackedElements = tracked
    observeQuotaResize(update, avoid.elements)
  }

  function hideQuotaBanner() {
    cancelScheduledQuotaBannerLayout()
    stopQuotaDomObserver()
    stopQuotaResizeObserver()
    quotaTrackedElements = []
    if (quotaBannerEl && quotaBannerEl.parentNode) quotaBannerEl.remove()
    else if (typeof document.getElementById === 'function') {
      var old = document.getElementById('dsh-zen-quota-banner')
      if (old && old.parentNode && typeof old.remove === 'function') old.remove()
    }
    quotaBannerEl = null
    quotaBannerSignature = ''
    quotaLastAvoidConn = ''
    quotaLastAvoidUpdate = ''
    quotaLastTop = ''
    quotaLastRootOffset = null
    setRootQuotaOffset(0)
    if (quotaBannerViewMounted) {
      quotaBannerViewMounted = false
      syncQuotaBannerOwnership(false)
    }
  }

  function ensureQuotaBannerStyle() {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') return
    if (typeof document.getElementById === 'function' && document.getElementById('dsh-zen-quota-banner-style')) return
    var style = document.createElement('style')
    style.id = 'dsh-zen-quota-banner-style'
    style.textContent = QUOTA_BANNER_CSS
    var parent = document.head || document.body
    if (parent && typeof parent.appendChild === 'function') parent.appendChild(style)
  }

  function renderQuotaBanner(view) {
    if (!view || authLost || quotaPollStopped || !isNonDesktop || isDesktopWidth()) {
      hideQuotaBanner()
      return
    }
    var copy = quotaCopyForViewJs(view)
    var signature = [view.tone, view.level, view.activePool, view.pct, view.rate, view.actionHref, view.actionKind, view.legacy ? '1' : '0', copy].join('|')
    if (quotaBannerEl && quotaBannerEl.parentNode && quotaBannerSignature === signature) {
      if (!quotaBannerViewMounted) {
        quotaBannerViewMounted = true
        syncQuotaBannerOwnership(true)
      }
      syncQuotaBannerLayout()
      return
    }
    hideQuotaBanner()
    if (!document.body || typeof document.createElement !== 'function') return
    ensureQuotaBannerStyle()
    var el = document.createElement('div')
    el.id = 'dsh-zen-quota-banner'
    el.setAttribute('role', 'status')
    el.setAttribute('aria-live', 'polite')
    el.setAttribute('data-zen-remote', 'quota-banner')
    el.setAttribute('data-tone', view.tone)
    el.setAttribute('data-level', view.level)
    el.setAttribute('data-pool', view.activePool)
    var head = document.createElement('div')
    head.className = 'dsh-zen-quota-head'
    var icon = document.createElement('span')
    icon.className = 'dsh-zen-quota-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = view.tone === 'caution' ? QUOTA_CAUTION_SVG : QUOTA_DANGER_SVG
    head.appendChild(icon)
    var label = document.createElement('span')
    label.className = 'dsh-zen-quota-text'
    label.textContent = copy
    head.appendChild(label)
    el.appendChild(head)
    var actions = document.createElement('div')
    actions.className = 'dsh-zen-quota-actions'
    if (view.actionHref !== null) {
      var action = document.createElement('a')
      action.setAttribute('href', view.actionHref)
      action.setAttribute('target', '_blank')
      action.setAttribute('rel', 'noopener noreferrer')
      action.setAttribute('data-act', 'action')
      action.textContent = quotaActionLabelForViewJs(view)
      actions.appendChild(action)
    }
    var snooze7d = document.createElement('button')
    snooze7d.type = 'button'
    snooze7d.setAttribute('data-act', 'snooze-7d')
    snooze7d.textContent = quotaText('quotaSnooze7d')
    if (typeof snooze7d.addEventListener === 'function') {
      snooze7d.addEventListener('click', function () {
        var origin = window.location && window.location.origin ? String(window.location.origin) : ''
        if (view.level === 'warning' || view.level === 'critical' || view.level === 'exhausted') {
          snoozeQuotaFor7DaysJs(origin, view.level)
        }
        hideQuotaBanner()
      })
    }
    actions.appendChild(snooze7d)
    var closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.setAttribute('data-act', 'close')
    closeBtn.textContent = quotaText('quotaClose')
    if (typeof closeBtn.addEventListener === 'function') {
      closeBtn.addEventListener('click', function () {
        var origin = window.location && window.location.origin ? String(window.location.origin) : ''
        if (view.level === 'warning' || view.level === 'critical' || view.level === 'exhausted') {
          closeQuotaForSessionJs(origin, view.level)
        }
        hideQuotaBanner()
      })
    }
    actions.appendChild(closeBtn)
    el.appendChild(actions)
    document.body.appendChild(el)
    quotaBannerEl = el
    quotaBannerSignature = signature
    quotaBannerViewMounted = true
    syncQuotaBannerOwnership(true)
    startQuotaDomObserver()
    syncQuotaBannerLayout()
  }

  function applyQuotaStatusBody(body) {
    if (!body || typeof body !== 'object') {
      quotaLastPayload = null
      renderQuotaBanner(null)
      return
    }
    quotaLastPayload = body
    var allowed = []
    function addQuotaOrigin(rawOrigin) {
      if (typeof rawOrigin !== 'string') return
      try {
        var parsedOrigin = new URL(rawOrigin.replace(/^\s+|\s+$/g, ''))
        if ((parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:') && parsedOrigin.origin !== 'null' && allowed.indexOf(parsedOrigin.origin) === -1) {
          allowed.push(parsedOrigin.origin)
        }
      } catch (e) {}
    }
    if (Object.prototype.toString.call(body.relayQuotaActionOrigins) === '[object Array]') {
      for (var i = 0; i < body.relayQuotaActionOrigins.length; i += 1) addQuotaOrigin(body.relayQuotaActionOrigins[i])
    }
    addQuotaOrigin(body.gatewayOrigin)
    addQuotaOrigin(body.gatewayConsoleUrl)
    var quota = parseQuotaStateJs(body.relayQuotaState, allowed)
    var view = deriveQuotaViewJs(quota, body.relayQuotaExhausted === true, allowed)
    if (view && (view.level === 'warning' || view.level === 'critical' || view.level === 'exhausted')) {
      var origin = window.location && window.location.origin ? String(window.location.origin) : ''
      if (isQuotaDismissedJs(origin, view.level)) view = null
    }
    renderQuotaBanner(view)
  }

  function clearQuotaPollTimer() {
    if (quotaPollTimer !== null && typeof clearTimeout === 'function') {
      try { clearTimeout(quotaPollTimer) } catch (e) {}
    }
    quotaPollTimer = null
  }

  function clearQuotaFetchTimer() {
    if (quotaFetchTimer !== null && typeof clearTimeout === 'function') {
      try { clearTimeout(quotaFetchTimer) } catch (e) {}
    }
    quotaFetchTimer = null
  }

  function cancelQuotaInFlight() {
    quotaPollGen += 1
    if (quotaAbortController && typeof quotaAbortController.abort === 'function') {
      try { quotaAbortController.abort() } catch (e) {}
    }
    quotaAbortController = null
    quotaInFlight = false
    clearQuotaFetchTimer()
    clearQuotaPollTimer()
  }

  function canQuotaPollNow() {
    return quotaWatcherStarted &&
      !quotaPollStopped &&
      !authLost &&
      !isAuthLost() &&
      !quotaPageSuspended &&
      !isDesktopWidth() &&
      document.visibilityState !== 'hidden'
  }

  function scheduleQuotaPoll(delay) {
    if (quotaPollStopped || typeof setTimeout !== 'function') return
    clearQuotaPollTimer()
    quotaPollTimer = setTimeout(function () {
      quotaPollTimer = null
      refreshQuotaStatus()
    }, delay)
    if (quotaPollTimer && typeof quotaPollTimer.unref === 'function') {
      try { quotaPollTimer.unref() } catch (e) {}
    }
  }

  function finishQuotaRefresh(gen) {
    if (gen !== quotaPollGen) return
    clearQuotaFetchTimer()
    quotaInFlight = false
    quotaAbortController = null
    if (canQuotaPollNow()) scheduleQuotaPoll(QUOTA_POLL_INTERVAL_MS)
  }

  function refreshQuotaStatus() {
    if (quotaPollStopped || authLost || isAuthLost()) return
    if (isDesktopWidth()) {
      cancelQuotaInFlight()
      hideQuotaBanner()
      return
    }
    if (document.visibilityState === 'hidden' || quotaPageSuspended) return
    if (quotaInFlight) return
    var fetchFn = window && typeof window.fetch === 'function'
      ? window.fetch.bind(window)
      : (typeof fetch === 'function' ? fetch : null)
    if (!fetchFn) {
      hideQuotaBanner()
      return
    }
    quotaInFlight = true
    var gen = ++quotaPollGen
    var syncReqId = beginQuotaSyncReqJs()
    var controller = typeof AbortController === 'function' ? new AbortController() : null
    quotaAbortController = controller
    if (typeof setTimeout === 'function') {
      quotaFetchTimer = setTimeout(function () {
        quotaFetchTimer = null
        if (gen !== quotaPollGen) return
        quotaPollGen += 1
        if (controller && typeof controller.abort === 'function') {
          try { controller.abort() } catch (e) {}
        }
        quotaAbortController = null
        quotaInFlight = false
        if (canQuotaPollNow()) scheduleQuotaPoll(QUOTA_POLL_INTERVAL_MS)
      }, QUOTA_FETCH_TIMEOUT_MS)
      if (quotaFetchTimer && typeof quotaFetchTimer.unref === 'function') {
        try { quotaFetchTimer.unref() } catch (e) {}
      }
    }
    function stale() {
      return gen !== quotaPollGen ||
        quotaPollStopped ||
        authLost ||
        isAuthLost() ||
        quotaPageSuspended ||
        isDesktopWidth() ||
        document.visibilityState === 'hidden'
    }
    var options = {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json' }
    }
    if (controller) options.signal = controller.signal
    var request
    try {
      request = fetchFn(QUOTA_STATUS_PATH, options)
    } catch (e) {
      finishQuotaRefresh(gen)
      return
    }
    Promise.resolve(request).then(function (res) {
      if (stale()) return
      if (!res || res.ok !== true) {
        if (res && (res.status === 401 || res.status === 403)) {
          var effectiveAfterAuthErr = publishQuotaSyncJs(syncReqId, null)
          applyQuotaStatusBody(effectiveAfterAuthErr)
        }
        return
      }
      if (typeof res.json !== 'function') return
      return res.json().then(function (body) {
        if (stale()) return
        var effective = publishQuotaSyncJs(syncReqId, body)
        applyQuotaStatusBody(effective)
      })
    }).catch(function () {}).then(function () {
      finishQuotaRefresh(gen)
    }, function () {
      finishQuotaRefresh(gen)
    })
  }

  function handleQuotaViewportChange() {
    var desktop = isDesktopWidth()
    if (quotaLastDesktopWidth === desktop) return
    quotaLastDesktopWidth = desktop
    if (desktop) {
      cancelQuotaInFlight()
      hideQuotaBanner()
      return
    }
    if (quotaWatcherStarted && !quotaPollStopped && !authLost && !isAuthLost() && !quotaPageSuspended) {
      if (document.visibilityState !== 'hidden') {
        if (!syncQuotaFromSharedJs() && quotaLastPayload !== null) applyQuotaStatusBody(quotaLastPayload)
      }
      refreshQuotaStatus()
    }
  }

  function installQuotaLifecycle() {
    if (quotaLifecycleInstalled || typeof window === 'undefined') return
    quotaLifecycleInstalled = true
    quotaLastDesktopWidth = isDesktopWidth()
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('online', function () {
        if (quotaWatcherStarted && !quotaPollStopped && !authLost && !isAuthLost() && !quotaPageSuspended) {
          refreshQuotaStatus()
        }
      })
      window.addEventListener('pageshow', function () {
        quotaPageSuspended = false
        if (quotaWatcherStarted && !quotaPollStopped && !authLost && !isAuthLost()) {
          if (!isDesktopWidth() && document.visibilityState !== 'hidden') syncQuotaFromSharedJs()
          refreshQuotaStatus()
        }
      })
      window.addEventListener('pagehide', function () {
        quotaPageSuspended = true
        cancelQuotaInFlight()
      })
      window.addEventListener('beforeunload', function () {
        quotaPageSuspended = true
        cancelQuotaInFlight()
      })
      window.addEventListener('resize', function () {
        handleQuotaViewportChange()
      })
      window.addEventListener(QUOTA_SYNC_EVENT, handleQuotaExternalSync)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (!quotaWatcherStarted || quotaPollStopped || authLost || isAuthLost()) return
        if (document.visibilityState === 'visible' || (document.visibilityState === undefined && document.hidden === false)) {
          quotaPageSuspended = false
          if (!isDesktopWidth()) syncQuotaFromSharedJs()
          refreshQuotaStatus()
        } else {
          cancelQuotaInFlight()
        }
      })
    }
    if (typeof window.matchMedia === 'function') {
      try {
        quotaMatchMedia = window.matchMedia('(min-width: 1024px)')
        if (quotaMatchMedia && typeof quotaMatchMedia.addEventListener === 'function') {
          quotaMatchMedia.addEventListener('change', handleQuotaViewportChange)
        } else if (quotaMatchMedia && typeof quotaMatchMedia.addListener === 'function') {
          quotaMatchMedia.addListener(handleQuotaViewportChange)
        }
      } catch (e) {}
    }
  }

  function startQuotaWatcher() {
    if (quotaWatcherStarted || quotaPollStopped || authLost || isAuthLost()) return
    var hasFetch = (window && typeof window.fetch === 'function') || (typeof fetch === 'function')
    if (!isNonDesktop || !hasFetch) return
    quotaWatcherStarted = true
    installQuotaLifecycle()
    if (!isDesktopWidth() && document.visibilityState !== 'hidden') {
      syncQuotaFromSharedJs()
      refreshQuotaStatus()
    }
  }

  function stopQuotaWatcher() {
    quotaPollStopped = true
    quotaWatcherStarted = false
    quotaLastPayload = null
    cancelQuotaInFlight()
    hideQuotaBanner()
  }

  function stopPendingShellWatcher() {
    pendingShellWatcher = false
    var observer = pendingShellObserver
    var timer = pendingShellTimer
    var visibilityListener = pendingShellVisibilityListener
    var popstateListener = pendingShellPopstateListener
    pendingShellObserver = null
    pendingShellTimer = null
    pendingShellVisibilityListener = null
    pendingShellPopstateListener = null
    if (observer && typeof observer.disconnect === 'function') {
      try { observer.disconnect() } catch (e) {}
    }
    if (timer !== null && typeof clearInterval === 'function') {
      try { clearInterval(timer) } catch (e) {}
    }
    if (visibilityListener && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      try { document.removeEventListener('visibilitychange', visibilityListener) } catch (e) {}
    }
    if (popstateListener && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      try { window.removeEventListener('popstate', popstateListener) } catch (e) {}
    }
  }

  function maybeReloadPendingShell() {
    if (!pendingShellUpdate || authLost || retryStarted || isRetryNavigation()) return
    syncUpdateBannerLayout()
    if (isDesktopWidth() || !isIdleOnHome()) return
    if (reloadOnce()) {
      pendingShellUpdate = false
      pendingShellVersionKey = null
      dismissedShellVersionKey = null
      hideUpdateBanner()
      stopPendingShellWatcher()
    }
  }

  var PENDING_SHELL_RELEVANT_MOBILE_NAV = {
    home: true,
    'home-loading': true,
    'home-row': true,
    'home-empty': true,
    'session-conn-banner': true
  }
  var PENDING_SHELL_RELEVANT_SELECTORS = [
    '[data-mobile-nav="home"]',
    '[data-mobile-nav="home-loading"]',
    '[data-mobile-nav="home-row"]',
    '[data-mobile-nav="home-empty"]',
    '[data-mobile-nav="session-conn-banner"]'
  ]
  var PENDING_SHELL_RELEVANT_COMBINED_SELECTOR = PENDING_SHELL_RELEVANT_SELECTORS.join(', ')

  function nodeMatchesPendingShellRelevant(node) {
    if (!node) return false
    if (typeof node.nodeType === 'number' && node.nodeType !== 1) return false
    try {
      if (typeof node.getAttribute === 'function') {
        var mnav = node.getAttribute('data-mobile-nav')
        if (mnav && PENDING_SHELL_RELEVANT_MOBILE_NAV[mnav] === true) return true
      }
      if (typeof node.matches === 'function' && node.matches(PENDING_SHELL_RELEVANT_COMBINED_SELECTOR)) return true
    } catch (e) {}
    return false
  }

  function nodeContainsPendingShellRelevant(node) {
    if (!node) return false
    if (typeof node.nodeType === 'number' && node.nodeType !== 1 && node.nodeType !== 11) return false
    if (nodeMatchesPendingShellRelevant(node)) return true
    if (!nodeHasChildElements(node) || typeof node.querySelector !== 'function') return false
    try {
      if (typeof document.querySelectorAll === 'function') {
        return Boolean(node.querySelector(PENDING_SHELL_RELEVANT_COMBINED_SELECTOR))
      }
      for (var i = 0; i < PENDING_SHELL_RELEVANT_SELECTORS.length; i += 1) {
        if (node.querySelector(PENDING_SHELL_RELEVANT_SELECTORS[i])) return true
      }
    } catch (e) {}
    return false
  }

  function isPendingShellMutationRelevant(mutations) {
    if (!mutations || Object.prototype.toString.call(mutations) !== '[object Array]' || mutations.length === 0) {
      return true
    }
    for (var i = 0; i < mutations.length; i += 1) {
      var rec = mutations[i]
      if (!rec) continue
      if (rec.type === 'attributes') {
        if (rec.attributeName === 'data-mobile-nav') return true
        if (nodeMatchesPendingShellRelevant(rec.target)) return true
        continue
      }
      if (nodeMatchesPendingShellRelevant(rec.target)) return true
      if (rec.addedNodes && rec.addedNodes.length) {
        for (var a = 0; a < rec.addedNodes.length; a += 1) {
          if (nodeContainsPendingShellRelevant(rec.addedNodes[a])) return true
        }
      }
      if (rec.removedNodes && rec.removedNodes.length) {
        for (var r = 0; r < rec.removedNodes.length; r += 1) {
          if (nodeContainsPendingShellRelevant(rec.removedNodes[r])) return true
        }
      }
    }
    return false
  }

  function startPendingShellWatcher() {
    if (pendingShellWatcher) return
    pendingShellWatcher = true
    if (typeof MutationObserver === 'function') {
      try {
        var root = typeof document !== 'undefined' && typeof document.getElementById === 'function' ? document.getElementById('root') : null
        if (root) {
          var observer = new MutationObserver(function (mutations) {
            if (!isPendingShellMutationRelevant(mutations)) return
            maybeReloadPendingShell()
          })
          observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-hidden', 'aria-busy', 'data-mobile-nav'] })
          pendingShellObserver = observer
        }
      } catch (e) {}
    }
    if (typeof setInterval === 'function') {
      pendingShellTimer = setInterval(function () {
        if (!pendingShellUpdate || authLost) {
          stopPendingShellWatcher()
          return
        }
        maybeReloadPendingShell()
      }, 1000)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      pendingShellVisibilityListener = function () {
        if (document.visibilityState === 'visible') maybeReloadPendingShell()
      }
      document.addEventListener('visibilitychange', pendingShellVisibilityListener)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      pendingShellPopstateListener = maybeReloadPendingShell
      window.addEventListener('popstate', pendingShellPopstateListener)
    }
  }

  function handleShellUpdatedReload(entryChanged, detail) {
    if (!isNonDesktop || isDesktopWidth() || authLost || retryStarted || isRetryNavigation()) return
    if (isSameRunningShellVersion(detail)) return
    if (!isRealUiMounted()) {
      // A verified cached launch keeps its own startup path; a stale pre-mount
      // tab still recovers with the guarded reload.
      if (window.__DSH_PWA__ && window.__DSH_PWA__.shellChecked) return
      if (reloadOnce()) return
    } else if (isIdleOnHome()) {
      if (reloadOnce()) {
        pendingShellUpdate = false
        pendingShellVersionKey = null
        dismissedShellVersionKey = null
        hideUpdateBanner()
        stopPendingShellWatcher()
        return
      }
    }
    var versionKey = shellUpdateVersionKey(detail)
    pendingShellUpdate = true
    pendingShellVersionKey = versionKey
    if (dismissedShellVersionKey !== null && dismissedShellVersionKey !== versionKey) {
      dismissedShellVersionKey = null
    }
    if (dismissedShellVersionKey !== versionKey) {
      showUpdateBanner()
    }
    startPendingShellWatcher()
  }

  var bootGuardInstalled = false
  var bootViewportWatched = false
  var bootViewportMedia = null
  var bootViewportListener = null
  function stopBootViewportWatcher() {
    if (!bootViewportWatched) return
    bootViewportWatched = false
    var mq = bootViewportMedia
    var listener = bootViewportListener
    bootViewportMedia = null
    bootViewportListener = null
    if (!mq || !listener) return
    try {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', listener)
      else if (typeof mq.removeListener === 'function') mq.removeListener(listener)
    } catch (e) {}
  }
  function recoverAuthLostBootShell() {
    if (!authLost) return
    var el = bootShellElement()
    if (el) {
      releaseInlineBootShell(el)
      if (!bootShell) startBootShell(el)
    }
    if (!bootShell) return
    stopBootGuard()
    showBoot('issue', T.authLost)
  }
  function handleBootViewportPortrait() {
    if (!isNonDesktop || isDesktopWidth()) return
    if (authLost) {
      recoverAuthLostBootShell()
      return
    }
    if (bootGuardStopped) return
    if (!bootGuardInstalled) {
      installBootConnectionGuard()
      return
    }
    refreshBootWaitPhaseByElapsed()
    syncBootGuardState()
  }
  function installBootViewportWatcher() {
    if (!isNonDesktop || bootViewportWatched || typeof window.matchMedia !== 'function') return
    var mq = window.matchMedia('(min-width: 1024px)')
    if (!mq) return
    bootViewportWatched = true
    bootViewportMedia = mq
    bootViewportListener = function (ev) {
      var desktopNow = ev && typeof ev.matches === 'boolean' ? ev.matches : Boolean(mq.matches)
      if (desktopNow) return
      handleBootViewportPortrait()
    }
    try {
      if (typeof mq.addEventListener === 'function') mq.addEventListener('change', bootViewportListener)
      else if (typeof mq.addListener === 'function') mq.addListener(bootViewportListener)
    } catch (e) {}
  }
  function installBootConnectionGuard() {
    if (!isNonDesktop || !document.body) return
    installBootViewportWatcher()
    if (bootGuardInstalled) return
    if (isDesktopWidth()) {
      if (!bootShellCandidate && typeof document.getElementById === 'function') {
        bootShellCandidate = document.getElementById(BOOT_ID)
      }
      return
    }
    if (typeof document.getElementById !== 'function' || bootGuardStopped) return
    if (!document.getElementById('root')) {
      stopBootGuard()
      stopBootViewportWatcher()
      if (bootShell) bootShell.el.remove()
      return
    }
    bootGuardInstalled = true
    if (!bootShell) startBootShell(bootShellElement())
    reportPwaDiag('boot', isRetryNavigation() ? 'retry' : 'interactive')
    if (typeof window.addEventListener === 'function') {
      var noteInteraction = function () { userInteracted = true }
      window.addEventListener('pointerdown', noteInteraction, { once: true, capture: true })
      window.addEventListener('keydown', noteInteraction, { once: true, capture: true })
      window.addEventListener('error', function (ev) {
        var target = ev && ev.target
        if (!bootGuardStopped && target && target.tagName === 'SCRIPT' && target.type === 'module' &&
            target === document.querySelector('script[type="module"][src]')) {
          entryFailed = true
          syncBootGuardState()
          return
        }
        reportPwaDiag('pageerror', 'error')
      }, true)
    }
    function syncConnection() {
      if (authLost) return
      if (!bootGuardStopped) syncBootGuardState()
      else if (bootShell && bootShell.el.parentNode) showBoot('issue', connectionIssue() || T.bootFailed)
    }
    window.addEventListener('offline', syncConnection)
    window.addEventListener('online', function () {
      syncConnection()
      requestShellRecheck()
    })
    if (typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') requestShellRecheck()
      })
    }
    window.addEventListener('dsh-pwa:connection-state', function (ev) {
      var phase = ev && ev.detail && ev.detail.phase
      if (phase === 'direct' || phase === 'connected' || phase === 'ready') markShellWarmReady(phase)
      if (phase === 'direct' || phase === 'road-b' || phase === 'connected' || phase === 'ready') requestShellRecheck()
    })
    window.addEventListener('dsh-pwa:revalidation-status', function (ev) {
      var detail = ev && ev.detail
      if (!detail) return
      if (detail.status === 'reachable') unreachableReason = null
      else if (detail.status === 'unreachable') unreachableReason = detail.reason || ''
      else return
      syncConnection()
      if (detail.status === 'reachable') requestShellRecheck()
    })
    if (typeof MutationObserver === 'function') {
      guardObserver = new MutationObserver(syncBootGuardState)
      guardObserver.observe(document.getElementById('root'), {
        childList: true, subtree: true, characterData: true, attributeFilter: ['data-dsh-boot', 'aria-busy', 'aria-hidden']
      })
    } else if (typeof setInterval === 'function') {
      guardPollTimer = setInterval(syncBootGuardState, 500)
    }
    syncBootGuardState()
  }

  function startBoot() {
    installBootConnectionGuard()
    if (typeof bootSw === 'function') bootSw()
  }
  if (document.readyState !== 'loading') startBoot()
  else if (typeof document.addEventListener === 'function') {
    // The parser reaches interactive before deferred modules finish downloading.
    document.addEventListener('readystatechange', startBoot, { once: true })
  }

  if (isNonDesktop) {
    var g = document.createElement('script')
    g.src = '/pwa/touch-gestures.js'
    g.async = true
    document.head.appendChild(g)
  }
  if (window.__DSH_PWA__ && window.__DSH_PWA__.hosted) {
    var DIRECT_SCRIPT_RETRY_DELAYS = [1000, 3000, 8000]
    var directLoaderStopped = false
    var directScriptInFlight = false
    var directScriptRetryTimer = null
    var directScriptRetries = 0
    var directClientLoaded = false

    function clearDirectScriptRetryTimer() {
      if (directScriptRetryTimer) {
        if (typeof clearTimeout === 'function') clearTimeout(directScriptRetryTimer)
        directScriptRetryTimer = null
      }
    }

    function stopDirectScriptLoader() {
      directLoaderStopped = true
      clearDirectScriptRetryTimer()
    }

    function scheduleDirectScriptRetry() {
      if (directLoaderStopped || isAuthLost() || directClientLoaded || directScriptInFlight || directScriptRetryTimer) return
      if (directScriptRetries >= DIRECT_SCRIPT_RETRY_DELAYS.length) return
      if (typeof setTimeout !== 'function') return
      var delay = DIRECT_SCRIPT_RETRY_DELAYS[directScriptRetries]
      directScriptRetries += 1
      directScriptRetryTimer = setTimeout(function () {
        directScriptRetryTimer = null
        loadHostedDirectScripts()
      }, delay)
    }

    function loadHostedDirectScripts() {
      if (directLoaderStopped || isAuthLost() || directClientLoaded || directScriptInFlight) return
      if (!document.head || typeof document.createElement !== 'function' || typeof document.head.appendChild !== 'function') return
      if (window.__DSH_ICE_URL_UTILS__) {
        directScriptInFlight = true
        var d = document.createElement('script')
        d.src = '/pwa/direct-client.js'
        d.async = false
        d.onload = function () {
          directScriptInFlight = false
          directClientLoaded = true
          directScriptRetries = 0
          clearDirectScriptRetryTimer()
        }
        d.onerror = function () {
          directScriptInFlight = false
          if (d.parentNode && typeof d.parentNode.removeChild === 'function') {
            try { d.parentNode.removeChild(d) } catch (e) {}
          }
          scheduleDirectScriptRetry()
        }
        document.head.appendChild(d)
        return
      }
      directScriptInFlight = true
      var u = document.createElement('script')
      u.src = '/pwa/ice-url-utils.js'
      u.async = false
      u.onload = function () {
        directScriptInFlight = false
        if (directLoaderStopped || isAuthLost()) return
        if (window.__DSH_ICE_URL_UTILS__) {
          directScriptRetries = 0
          clearDirectScriptRetryTimer()
          loadHostedDirectScripts()
        } else {
          scheduleDirectScriptRetry()
        }
      }
      u.onerror = function () {
        directScriptInFlight = false
        if (u.parentNode && typeof u.parentNode.removeChild === 'function') {
          try { u.parentNode.removeChild(u) } catch (e) {}
        }
        scheduleDirectScriptRetry()
      }
      document.head.appendChild(u)
    }

    if (typeof window.addEventListener === 'function') {
      window.addEventListener('dsh-pwa:auth-lost', stopDirectScriptLoader)
      window.addEventListener('online', function () {
        if (directLoaderStopped || isAuthLost() || directClientLoaded || directScriptInFlight) return
        clearDirectScriptRetryTimer()
        directScriptRetries = 0
        loadHostedDirectScripts()
      })
    }

    if (!isAuthLost()) {
      loadHostedDirectScripts()
    }
  }

  if (isNonDesktop && typeof window.fetch === 'function' && typeof window.Response === 'function') {
    var origFetch = window.fetch.bind(window)
    if (!isAuthLost()) {
      var prefetchPromise = origFetch('/api/session/list', {
        method: 'POST',
        priority: 'high',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: 'dsh-boot-prefetch-session-list',
          method: 'session/list',
          payload: { args: { _request: {} } }
        })
      }).then(function (res) {
        if (isAuthLost() || !res || !res.ok) return null
        var ct = res.headers ? String(res.headers.get('content-type') || '').toLowerCase() : ''
        if (ct.indexOf('application/json') === -1) return null
        return res.json()
      }).then(function (data) {
        if (isAuthLost()) return null
        return data && data.type === 'server-response' && data.result && data.result.ok ? data : null
      }).catch(function () {
        return null
      })
      sessionListPrefetch = { expiresAt: Date.now() + 15000, promise: prefetchPromise }
    }

    function consumeSessionListPrefetch(input, init) {
      if (!sessionListPrefetch) return null
      if (isAuthLost()) {
        sessionListPrefetch = null
        return null
      }
      if (Date.now() > sessionListPrefetch.expiresAt) {
        sessionListPrefetch = null
        return null
      }
      var u = typeof input === 'string' ? input : (input && input.url ? input.url : '')
      var parsed
      try { parsed = new URL(u, window.location.origin) } catch (e) { return null }
      if (parsed.origin !== window.location.origin || parsed.pathname !== '/api/session/list') return null
      var method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
      if (method !== 'POST') return null
      var rawBody = init && typeof init.body === 'string' ? init.body : ''
      if (!rawBody) return null
      var reqBody
      try { reqBody = JSON.parse(rawBody) } catch (e) { return null }
      if (!reqBody || reqBody.type !== 'client-request' || reqBody.method !== 'session/list' || typeof reqBody.rpcId !== 'string') {
        return null
      }
      var args = reqBody.payload && reqBody.payload.args
      if (!args || !args._request || typeof args._request !== 'object' || Object.keys(args._request).length !== 0) {
        return null
      }
      var entry = sessionListPrefetch
      sessionListPrefetch = null
      return entry.promise.then(function (data) {
        if (data && !isAuthLost()) {
          return new Response(JSON.stringify(Object.assign({}, data, { rpcId: reqBody.rpcId })), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        return origFetch(input, init)
      })
    }

    window.__DSH_PWA__.consumeSessionListPrefetch = consumeSessionListPrefetch
    window.fetch = function (input, init) {
      var prefetched = consumeSessionListPrefetch(input, init)
      if (prefetched) return prefetched
      return origFetch(input, init)
    }
  }

  // Deliberately NOT gated on device kind: a device left at the default
  // "auto" carries no data-lan-device attribute, and desktop browsers do
  // Web Push too. Gating this on isPhone silently disabled push for every
  // device that was never explicitly marked as a phone.
  var pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  var SNOOZE_KEY = 'dsh-pwa-notif-snooze'
  var SNOOZE_MS = 7 * 24 * 3600 * 1000
  // iOS / iPadOS 13+ Safari grants Web Push only to home-screen installs, never to a Safari tab.
  var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1)
  var isStandalone = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)

  function pushError(reason, message) {
    var err = new Error(message || reason)
    err.pushReason = reason
    return err
  }

  function pushContext() {
    var permission = ''
    try {
      permission = window.Notification && window.Notification.permission ? String(window.Notification.permission) : ''
    } catch (e) {}
    return {
      isIOS: isIOS,
      isStandalone: isStandalone,
      permission: permission,
      onLine: navigator.onLine !== false,
      vapidMissing: !(window.__DSH_PWA__ && window.__DSH_PWA__.vapid)
    }
  }

  function classifyPushFailure(err, ctx) {
    var c = ctx || pushContext()
    var hint = String((err && (err.pushReason || err.reason)) || '')
    if (hint === 'unsupported' || hint === 'permission-denied' ||
        hint === 'channel-unreachable' || hint === 'vapid-invalid') return hint
    var name = String((err && err.name) || '')
    var msg = String((err && err.message) || err || '')
    var text = name + ' ' + msg
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported'
    if (c.isIOS && !c.isStandalone) return 'unsupported'
    if (c.permission === 'denied' || /notallowed|permission|denied/i.test(text)) return 'permission-denied'
    if (c.onLine === false || name === 'AbortError' || name === 'NetworkError' || name === 'TimeoutError' ||
        /network|timeout|abort|failed to fetch|load failed|offline|unreachable/i.test(text)) return 'channel-unreachable'
    if (c.vapidMissing === true || name === 'InvalidStateError' || /vapid|applicationserverkey|invalidaccesserror|invalidstateerror|badjwttoken|invalid.*(?:key|subject)/i.test(text)) return 'vapid-invalid'
    return 'channel-unreachable'
  }

  function pushReasonText(reason) {
    if (reason === 'unsupported') return T.pushReasonUnsupported
    if (reason === 'permission-denied') return T.pushReasonPermissionDenied
    if (reason === 'vapid-invalid') {
      return (window.__DSH_PWA__ && window.__DSH_PWA__.vapidSubjectStatus === 'missing')
        ? T.pushReasonVapidMissing
        : T.pushReasonVapidInvalid
    }
    return T.pushReasonChannelUnreachable
  }

  function vapidMissingHintHtml() {
    if (!window.__DSH_PWA__ || window.__DSH_PWA__.vapidSubjectStatus !== 'missing') return ''
    return '<div style="margin-top:6px">' + T.pushReasonVapidMissing + '</div>'
  }

  function markPushFailure(reason) {
    window.__DSH_PWA__.pushFailure = { reason: reason, at: Date.now() }
    window.__DSH_PWA__.pushFallback = { active: true, reason: reason }
    return reason
  }

  function clearPushFailure() {
    window.__DSH_PWA__.pushFailure = null
    window.__DSH_PWA__.pushFallback = null
    pushFailureRetryable = false
    try {
      if (typeof sessionStorage !== 'undefined' && typeof sessionStorage.removeItem === 'function') {
        sessionStorage.removeItem('dsh-pwa-push-fail-shown')
      }
    } catch (e) {}
    try {
      clearNotifCard()
    } catch (e) {}
  }

  var foregroundReminderEl = null
  var foregroundReminderTimer = 0
  var foregroundBaseTitle = null

  function clearForegroundTitle() {
    try {
      if (foregroundBaseTitle !== null && typeof document !== 'undefined' && typeof document.title === 'string') {
        document.title = foregroundBaseTitle
      }
    } catch (e) {}
    foregroundBaseTitle = null
  }

  function showForegroundReminder(text) {
    var visible = typeof document === 'undefined' || typeof document.visibilityState !== 'string' || document.visibilityState === 'visible'
    if (!visible) return
    var bodyText = text || T.pushReminderBody
    try {
      if (typeof document !== 'undefined' && typeof document.title === 'string' && foregroundBaseTitle === null) {
        foregroundBaseTitle = document.title
        document.title = '● ' + (document.title || 'DSH')
      }
    } catch (e) {}
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
        if (foregroundReminderEl && foregroundReminderEl.parentNode) foregroundReminderEl.remove()
        ensureNotifStyle()
        var el = document.createElement('div')
        el.id = 'dsh-pwa-foreground-reminder'
        el.setAttribute('role', 'status')
        el.setAttribute('aria-live', 'polite')
        var escapedBody = String(bodyText)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
        el.innerHTML =
          '<span class="dsh-pwa-notif-badge" aria-hidden="true">' + NOTIF_BELL_SVG + '</span>' +
          '<span class="dsh-pwa-notif-reminder-text">' + escapedBody + '</span>'
        document.body.appendChild(el)
        foregroundReminderEl = el
        if (foregroundReminderTimer) clearTimeout(foregroundReminderTimer)
        foregroundReminderTimer = setTimeout(function () {
          foregroundReminderTimer = 0
          if (foregroundReminderEl && foregroundReminderEl.parentNode) foregroundReminderEl.remove()
          foregroundReminderEl = null
          clearForegroundTitle()
        }, 8000)
      }
    } catch (e) {}
  }

  window.__DSH_PWA__.classifyPushFailure = classifyPushFailure
  window.__DSH_PWA__.pushFailure = window.__DSH_PWA__.pushFailure || null
  window.__DSH_PWA__.pushFallback = window.__DSH_PWA__.pushFallback || null
  window.__DSH_PWA__.clearPushFailure = clearPushFailure
  window.__DSH_PWA__.remindForeground = function () {
    var fallback = window.__DSH_PWA__.pushFallback
    if (!fallback || fallback.active !== true) return
    showForegroundReminder(T.pushReminderBody)
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') clearForegroundTitle()
    })
  }

  function showPushFailureCard(reason, manual) {
    markPushFailure(reason)
    var body = '<div>' + pushReasonText(reason) + '</div>' +
      '<div style="margin-top:6px">' + T.pushBrowserGuidance + '</div>' +
      (reason === 'vapid-invalid' ? '' : vapidMissingHintHtml())
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
        var old = document.getElementById('dsh-pwa-notif-hint')
        if (old && typeof old.remove === 'function') old.remove()
        var el = card(T.pushUnavailableTitle, body, BTN_CLOSE)
        var close = el.querySelector('[data-act="off"]')
        if (close && typeof close.addEventListener === 'function') {
          close.addEventListener('click', function () {
            if (typeof el.__dshDismiss === 'function') el.__dshDismiss(false)
            else if (el.parentNode) el.remove()
          })
        }
        return
      }
    } catch (e) {}
    if (manual) alert(T.pushUnavailableTitle + ': ' + pushReasonText(reason) + ' ' + T.pushBrowserGuidance)
  }

  function showPushAuthFailureCard(manual) {
    clearPushFailure()
    var body = '<div>' + T.authLost + '</div>'
    try {
      if (typeof document !== 'undefined' && document.body && typeof document.createElement === 'function') {
        var old = document.getElementById('dsh-pwa-notif-hint')
        if (old && typeof old.remove === 'function') old.remove()
        var el = card(T.pushUnavailableTitle, body, BTN_CLOSE)
        var close = el.querySelector('[data-act="off"]')
        if (close && typeof close.addEventListener === 'function') {
          close.addEventListener('click', function () {
            if (typeof el.__dshDismiss === 'function') el.__dshDismiss(false)
            else if (el.parentNode) el.remove()
          })
        }
        return
      }
    } catch (e) {}
    if (manual && typeof alert === 'function') alert(T.pushUnavailableTitle + ': ' + T.authLost)
  }

  function pushAuthLostError(status) {
    var authErr = new Error(status ? ('push subscribe auth lost (' + status + ')') : 'push subscribe auth lost')
    authErr.authLost = true
    if (status) authErr.status = status
    return authErr
  }

  window.__DSH_PWA__.subscribe = function subscribe() {
    if (isAuthLost()) {
      pushResyncPending = false
      pushFailureRetryable = false
      pushAuthStopped = true
      resyncRecoveryQueued = false
      pushResyncRetryAttempt = 0
      clearPushResyncRetryTimer()
      clearPushFailure()
      if (isSwAuthLostHandled()) return Promise.resolve(null)
      return Promise.reject(pushAuthLostError(0))
    }
    if (!pushSupported) {
      markPushFailure('unsupported')
      return Promise.reject(pushError('unsupported', T.unsupported))
    }
    if (isIOS && !isStandalone) {
      markPushFailure('unsupported')
      return Promise.reject(pushError('unsupported', T.pushReasonUnsupported))
    }
    if (window.Notification.permission === 'denied') {
      markPushFailure('permission-denied')
      return Promise.reject(pushError('permission-denied', T.denied))
    }
    // Ask for permission inside the click gesture: Safari only honours
    // requestPermission() while user activation is still live, and this
    // function is called straight from the button's click handler.
    var perm = window.Notification.permission === 'granted'
      ? Promise.resolve('granted')
      : (typeof window.Notification.requestPermission === 'function'
        ? window.Notification.requestPermission()
        : Promise.resolve('denied'))
    // Then wait for an ACTIVE worker. register() resolves before install
    // finishes, so `__DSH_PWA__.reg` set from its .then() may still have a
    // null `active` — WebKit rejects pushManager.subscribe() on it with
    // "Subscribing for push requires an active service worker" (seen on a
    // real iPhone PWA 2026-10-21; it worked after a restart, i.e. a race).
    // navigator.serviceWorker.ready is the only reliable gate.
    return perm.then(function (state) {
      if (isAuthLost()) {
        if (isSwAuthLostHandled()) return null
        throw pushAuthLostError(0)
      }
      if (state !== 'granted') throw pushError('permission-denied', T.denied)
      return navigator.serviceWorker.ready
    }).then(function (reg) {
      if (isAuthLost()) {
        if (isSwAuthLostHandled()) return null
        throw pushAuthLostError(0)
      }
      if (!reg) return null
      window.__DSH_PWA__.reg = reg
      return doSubscribe(reg)
    }).catch(function (err) {
      if (isSwAuthLostHandled()) {
        pushResyncPending = false
        pushFailureRetryable = false
        resyncRecoveryQueued = false
        clearPushResyncRetryTimer()
        clearPushFailure()
        return null
      }
      if (isAuthLost() || (err && err.authLost)) {
        pushResyncPending = false
        pushFailureRetryable = false
        pushAuthStopped = true
        resyncRecoveryQueued = false
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        clearPushFailure()
        throw (err && err.authLost) ? err : pushAuthLostError(0)
      }
      var retryable = isTransientPushError(err)
      pushFailureRetryable = retryable
      if (!retryable) {
        pushResyncPending = false
        resyncRecoveryQueued = false
        clearPushResyncRetryTimer()
      } else if (navigator.onLine !== false) {
        schedulePushResyncBackoff()
      }
      var reason = classifyPushFailure(err, pushContext())
      markPushFailure(reason)
      throw pushError(reason, (err && err.message) || reason)
    })
  }

  function vapidKeyBytes() {
    var s = String((window.__DSH_PWA__ && window.__DSH_PWA__.vapid) || '')
    if (!s) throw pushError('vapid-invalid', T.pushReasonVapidInvalid)
    s = s.replace(/-/g, '+').replace(/_/g, '/')
    while (s.length % 4) s += '='
    try {
      var raw = atob(s)
      var a = new Uint8Array(raw.length)
      for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i)
      return a
    } catch (e) {
      throw pushError('vapid-invalid', T.pushReasonVapidInvalid)
    }
  }

  var pushResyncPending = false
  var pushFailureRetryable = false
  var pushAuthStopped = false
  var resyncInFlight = null
  var resyncInFlightReady = null
  var resyncInFlightManual = false
  var resyncRecoveryQueued = false
  var PUSH_RESYNC_BACKOFF_MS = [5000, 15000, 30000, 60000]
  var pushResyncRetryTimer = null
  var pushResyncRetryAttempt = 0

  function clearPushResyncRetryTimer() {
    if (pushResyncRetryTimer !== null && typeof clearTimeout === 'function') {
      clearTimeout(pushResyncRetryTimer)
    }
    pushResyncRetryTimer = null
  }

  function schedulePushResyncBackoff() {
    if (isAuthLost() || pushAuthStopped) {
      clearPushResyncRetryTimer()
      return
    }
    if (!pushSupported || !window.Notification || window.Notification.permission !== 'granted') return
    if (navigator.onLine === false) {
      clearPushResyncRetryTimer()
      return
    }
    if (!pushResyncPending && !pushFailureRetryable) return
    if (resyncInFlight || pushResyncRetryTimer !== null) return
    if (pushResyncRetryAttempt >= PUSH_RESYNC_BACKOFF_MS.length) return
    if (typeof setTimeout !== 'function') return
    var delay = PUSH_RESYNC_BACKOFF_MS[pushResyncRetryAttempt]
    pushResyncRetryAttempt += 1
    pushResyncRetryTimer = setTimeout(function () {
      pushResyncRetryTimer = null
      retryPendingPushResync({ fromTimer: true })
    }, delay)
  }

  function isTransientPushError(err) {
    if (!err) return navigator.onLine === false
    if (err.authLost) return false
    var status = typeof err.status === 'number' ? err.status : 0
    if (status >= 500 && status < 600) return true
    if (status >= 400 && status < 500) return false
    if (err.transient === true) return true
    var hint = String(err.pushReason || err.reason || '')
    if (hint === 'vapid-invalid' || hint === 'permission-denied' || hint === 'unsupported') return false
    var name = String(err.name || '')
    var msg = String(err.message || err || '')
    var text = name + ' ' + msg
    if (name === 'InvalidStateError' || name === 'InvalidAccessError' || name === 'NotAllowedError' ||
        /vapid|applicationserverkey|invalidaccesserror|invalidstateerror|badjwttoken|invalid.*(?:key|subject)|notallowed|permission|denied/i.test(text)) {
      return false
    }
    if (navigator.onLine === false) return true
    if (name === 'AbortError' || name === 'NetworkError' || name === 'TimeoutError') return true
    if (/network|timeout|abort|failed to fetch|load failed|offline|unreachable|econnrefused|econnreset|etimedout/i.test(text)) return true
    return false
  }

  function postSubscription(sub) {
    if (!sub) return Promise.resolve(null)
    if (isAuthLost()) {
      pushResyncPending = false
      pushFailureRetryable = false
      pushAuthStopped = true
      resyncRecoveryQueued = false
      pushResyncRetryAttempt = 0
      clearPushResyncRetryTimer()
      if (isSwAuthLostHandled()) return Promise.resolve(null)
      return Promise.reject(pushAuthLostError(0))
    }
    return fetch('/pwa/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() })
    }).then(function (res) {
      if (isAuthLost()) {
        pushResyncPending = false
        pushFailureRetryable = false
        pushAuthStopped = true
        resyncRecoveryQueued = false
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        if (isSwAuthLostHandled()) return null
        var authStatus = res && (res.status === 401 || res.status === 403) ? Number(res.status) : 0
        throw pushAuthLostError(authStatus)
      }
      if (!res || res.ok) {
        pushResyncPending = false
        pushFailureRetryable = false
        pushAuthStopped = false
        resyncRecoveryQueued = false
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        clearPushFailure()
        return res
      }
      var status = Number(res.status) || 0
      if (status === 401 || status === 403) {
        pushResyncPending = false
        pushFailureRetryable = false
        pushAuthStopped = true
        resyncRecoveryQueued = false
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        throw pushAuthLostError(status)
      }
      return res.json().catch(function () { return null }).then(function (data) {
        var reason = data && typeof data.reason === 'string' ? data.reason : ''
        if (/vapid/i.test(reason)) {
          var vapidErr = pushError('vapid-invalid', reason)
          if (status) vapidErr.status = status
          throw vapidErr
        }
        var err = pushError('channel-unreachable', reason || ('push subscribe status ' + status))
        if (status) err.status = status
        if (status >= 500 && status < 600) err.transient = true
        throw err
      })
    })
  }

  function keyBytesFrom(raw) {
    if (!raw) return null
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(raw)) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
    }
    if (typeof raw.byteLength === 'number') {
      try { return new Uint8Array(raw) } catch (e) {}
    }
    return null
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false
    }
    return true
  }

  function subscriptionKeyMatches(sub, expectedKey) {
    if (!sub || !expectedKey) return false
    var existing = keyBytesFrom(sub.options && sub.options.applicationServerKey)
    if (!existing) return false
    return bytesEqual(existing, expectedKey)
  }

  function hasSubscriptionServerKey(sub) {
    return Boolean(sub && sub.options && 'applicationServerKey' in sub.options)
  }

  function resubscribeWithKey(reg, sub, key) {
    if (isAuthLost()) {
      if (isSwAuthLostHandled()) return Promise.resolve(null)
      return Promise.reject(pushAuthLostError(0))
    }
    var unsub = sub && typeof sub.unsubscribe === 'function'
      ? Promise.resolve(sub.unsubscribe())
      : Promise.resolve()
    return unsub.then(function () {
      if (isAuthLost()) {
        if (isSwAuthLostHandled()) return null
        throw pushAuthLostError(0)
      }
      return reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key
      })
    })
  }

  function doSubscribe(reg) {
    if (isAuthLost()) {
      if (isSwAuthLostHandled()) return Promise.resolve(null)
      return Promise.reject(pushAuthLostError(0))
    }
    var key
    try { key = vapidKeyBytes() } catch (err) { return Promise.reject(err) }
    var getSub = reg && reg.pushManager && typeof reg.pushManager.getSubscription === 'function'
      ? reg.pushManager.getSubscription()
      : Promise.resolve(null)
    return getSub.then(function (existing) {
      if (isAuthLost()) {
        if (isSwAuthLostHandled()) return null
        throw pushAuthLostError(0)
      }
      if (existing && hasSubscriptionServerKey(existing)) {
        if (subscriptionKeyMatches(existing, key)) return existing
        return resubscribeWithKey(reg, existing, key)
      }
      return reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: key
      })
    }).then(function (sub) {
      if (isAuthLost()) {
        if (isSwAuthLostHandled()) return null
        throw pushAuthLostError(0)
      }
      if (!sub) return null
      return postSubscription(sub)
    })
  }

  function resyncPush(opts) {
    var manual = Boolean(opts && opts.manual === true)
    if (isAuthLost() || (!manual && pushAuthStopped)) {
      pushResyncPending = false
      pushFailureRetryable = false
      resyncRecoveryQueued = false
      clearPushResyncRetryTimer()
      if (manual && isAuthLost() && !isSwAuthLostHandled()) {
        clearPushFailure()
        showPushAuthFailureCard(true)
      }
      return Promise.resolve()
    }
    if (!pushSupported || window.Notification.permission !== 'granted') return Promise.resolve()
    if (!manual && navigator.onLine === false) {
      pushResyncPending = true
      clearPushResyncRetryTimer()
      return Promise.resolve()
    }
    var ready = navigator.serviceWorker.ready
    if (resyncInFlight && resyncInFlightReady === ready) {
      if (manual) resyncInFlightManual = true
      return resyncInFlight
    }
    clearPushResyncRetryTimer()
    resyncInFlightManual = manual
    resyncRecoveryQueued = false
    var p = ready.then(function (reg) {
      if (isAuthLost() || (!resyncInFlightManual && pushAuthStopped)) {
        pushResyncPending = false
        pushFailureRetryable = false
        resyncRecoveryQueued = false
        if (resyncInFlightManual && isAuthLost() && !isSwAuthLostHandled()) throw pushAuthLostError(0)
        return
      }
      if (!reg) return
      if (!resyncInFlightManual && navigator.onLine === false) {
        pushResyncPending = true
        return
      }
      return reg.pushManager.getSubscription().then(function (sub) {
        if (isAuthLost() || (!resyncInFlightManual && pushAuthStopped)) {
          pushResyncPending = false
          pushFailureRetryable = false
          resyncRecoveryQueued = false
          if (resyncInFlightManual && isAuthLost() && !isSwAuthLostHandled()) throw pushAuthLostError(0)
          return
        }
        if (!resyncInFlightManual && navigator.onLine === false) {
          pushResyncPending = true
          return
        }
        if (sub) {
          if (window.__DSH_PWA__ && window.__DSH_PWA__.vapid && hasSubscriptionServerKey(sub)) {
            var key = vapidKeyBytes()
            if (!subscriptionKeyMatches(sub, key)) {
              return resubscribeWithKey(reg, sub, key).then(function (newSub) {
                if (isAuthLost()) {
                  if (resyncInFlightManual && !isSwAuthLostHandled()) throw pushAuthLostError(0)
                  return
                }
                if ((!resyncInFlightManual && pushAuthStopped) || !newSub) return
                return postSubscription(newSub)
              })
            }
          }
          if (isAuthLost()) {
            if (resyncInFlightManual && !isSwAuthLostHandled()) throw pushAuthLostError(0)
            return
          }
          if (!resyncInFlightManual && pushAuthStopped) return
          return postSubscription(sub)
        }
        if (isAuthLost()) {
          if (resyncInFlightManual && !isSwAuthLostHandled()) throw pushAuthLostError(0)
          return
        }
        if (!resyncInFlightManual && pushAuthStopped) return
        return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes() }).then(function (created) {
          if (isAuthLost()) {
            if (resyncInFlightManual && !isSwAuthLostHandled()) throw pushAuthLostError(0)
            return
          }
          if ((!resyncInFlightManual && pushAuthStopped) || !created) return
          return postSubscription(created)
        })
      })
    }).catch(function (err) {
      if (isSwAuthLostHandled()) {
        pushResyncPending = false
        pushFailureRetryable = false
        resyncRecoveryQueued = false
        clearPushResyncRetryTimer()
        clearPushFailure()
        return
      }
      if (isAuthLost() || (err && err.authLost)) {
        pushResyncPending = false
        pushFailureRetryable = false
        pushAuthStopped = true
        resyncRecoveryQueued = false
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        clearPushFailure()
        if (resyncInFlightManual) {
          console.warn('[dsh-pwa] push resync failed (auth-lost):', err)
          showPushAuthFailureCard(true)
        }
        return
      }
      if (!resyncInFlightManual && isTransientPushError(err)) {
        pushResyncPending = true
        pushFailureRetryable = false
        console.warn('[dsh-pwa] push resync deferred (transient error):', err)
        return
      }
      var retryable = resyncInFlightManual && isTransientPushError(err)
      pushResyncPending = false
      pushFailureRetryable = retryable
      if (!retryable) {
        resyncRecoveryQueued = false
        clearPushResyncRetryTimer()
      }
      var reason = classifyPushFailure(err, pushContext())
      markPushFailure(reason)
      console.warn('[dsh-pwa] push resync failed (' + reason + '):', err)
      if (resyncInFlightManual) {
        showPushFailureCard(reason, true)
        return
      }
      var shownKey = 'dsh-pwa-push-fail-shown'
      var shown = false
      try { shown = sessionStorage.getItem(shownKey) === '1' } catch (e) {}
      if (!shown) {
        try { sessionStorage.setItem(shownKey, '1') } catch (e) {}
        showPushFailureCard(reason, false)
      }
    }).then(function (result) {
      var shouldFollowUp = false
      var shouldScheduleBackoff = false
      if (resyncInFlight === p) {
        resyncInFlight = null
        resyncInFlightReady = null
        resyncInFlightManual = false
        var canRetryNow = !isAuthLost() && !pushAuthStopped && pushSupported &&
          window.Notification && window.Notification.permission === 'granted' &&
          navigator.onLine !== false && (pushResyncPending || pushFailureRetryable)
        if (canRetryNow && resyncRecoveryQueued) {
          resyncRecoveryQueued = false
          shouldFollowUp = true
        } else {
          resyncRecoveryQueued = false
          if (canRetryNow) shouldScheduleBackoff = true
        }
      }
      if (shouldFollowUp) {
        pushResyncRetryAttempt = 0
        clearPushResyncRetryTimer()
        resyncPush()
      } else if (shouldScheduleBackoff) {
        schedulePushResyncBackoff()
      }
      return result
    })
    resyncInFlight = p
    resyncInFlightReady = ready
    return p
  }
  window.__DSH_PWA__.resyncPush = resyncPush

  function retryPendingPushResync(opts) {
    if (isAuthLost() || pushAuthStopped) {
      clearPushResyncRetryTimer()
      pushResyncPending = false
      pushFailureRetryable = false
      resyncRecoveryQueued = false
      return
    }
    if (!pushSupported || window.Notification.permission !== 'granted') return
    if (navigator.onLine === false) {
      clearPushResyncRetryTimer()
      return
    }
    var fromTimer = Boolean(opts && opts.fromTimer === true)
    if (!fromTimer) {
      pushResyncRetryAttempt = 0
      clearPushResyncRetryTimer()
    }
    if (resyncInFlight && resyncInFlightReady === navigator.serviceWorker.ready) {
      if (!fromTimer) resyncRecoveryQueued = true
      return
    }
    if (!pushResyncPending && !pushFailureRetryable) return
    resyncPush()
  }

  if (pushSupported && typeof window.addEventListener === 'function') {
    window.addEventListener('offline', function () {
      clearPushResyncRetryTimer()
    })
    window.addEventListener('online', function () {
      retryPendingPushResync()
    })
    window.addEventListener('pageshow', function () {
      retryPendingPushResync()
    })
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible') retryPendingPushResync()
      })
    }
    window.addEventListener('dsh-pwa:revalidation-status', function (ev) {
      var detail = ev && ev.detail
      if (detail && detail.status === 'reachable') retryPendingPushResync()
    })
    window.addEventListener('dsh-pwa:connection-state', function (ev) {
      var phase = ev && ev.detail && ev.detail.phase
      if (phase === 'direct' || phase === 'connected' || phase === 'ready') retryPendingPushResync()
    })
    window.addEventListener('dsh-pwa:auth-lost', function () {
      pushResyncPending = false
      pushFailureRetryable = false
      pushAuthStopped = true
      resyncRecoveryQueued = false
      pushResyncRetryAttempt = 0
      clearPushResyncRetryTimer()
    })
  }

  var notifCardCleanup = null
  function clearNotifCard() {
    if (typeof notifCardCleanup === 'function') {
      var fn = notifCardCleanup
      notifCardCleanup = null
      fn()
    }
    var old = document.getElementById('dsh-pwa-notif-hint')
    if (old && typeof old.remove === 'function') old.remove()
  }

  function card(title, bodyHtml, buttonsHtml, onDismiss) {
    ensureNotifStyle()
    clearNotifCard()
    var prevFocus = (typeof document !== 'undefined' && document.activeElement && typeof document.activeElement.focus === 'function')
      ? document.activeElement
      : null
    var el = document.createElement('div')
    el.id = 'dsh-pwa-notif-hint'
    el.setAttribute('role', 'dialog')
    el.setAttribute('aria-labelledby', 'dsh-pwa-notif-title')
    el.innerHTML =
      '<div class="dsh-pwa-notif-head">' +
        '<span class="dsh-pwa-notif-badge" aria-hidden="true">' + NOTIF_BELL_SVG + '</span>' +
        '<div class="dsh-pwa-notif-title" id="dsh-pwa-notif-title">' + title + '</div>' +
      '</div>' +
      '<div class="dsh-pwa-notif-body">' + bodyHtml + '</div>' +
      '<div class="dsh-pwa-notif-actions">' + buttonsHtml + '</div>'
    document.body.appendChild(el)

    var cleaned = false
    function cleanup() {
      if (cleaned) return
      cleaned = true
      if (notifCardCleanup === cleanup) notifCardCleanup = null
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown)
      }
    }
    function dismiss(runCallback) {
      var hadFocus = typeof document !== 'undefined'
        && document.activeElement
        && typeof el.contains === 'function'
        && el.contains(document.activeElement)
      cleanup()
      if (runCallback && typeof onDismiss === 'function') onDismiss()
      if (typeof el.remove === 'function') el.remove()
      if (hadFocus && prevFocus && prevFocus.isConnected !== false && typeof prevFocus.focus === 'function') {
        prevFocus.focus()
      }
    }
    function onKeyDown(event) {
      if (!event || event.key !== 'Escape') return
      // A modal dialog owns Escape while it is open; the non-modal hint below
      // must not dismiss itself in the same keystroke.
      if (typeof document.querySelector === 'function' && document.querySelector('[aria-modal="true"]')) return
      if (!el.parentNode || (typeof document.getElementById === 'function' && document.getElementById('dsh-pwa-notif-hint') !== el)) {
        cleanup()
        return
      }
      if (typeof event.preventDefault === 'function') event.preventDefault()
      dismiss(true)
    }
    notifCardCleanup = cleanup
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown)
    }
    el.__dshDismiss = dismiss
    return el
  }
  var BTN_ON = '<button type="button" class="dsh-pwa-notif-btn dsh-pwa-notif-primary" data-act="on">' + T.on + '</button>'
  var BTN_OFF = '<button type="button" class="dsh-pwa-notif-btn dsh-pwa-notif-secondary" data-act="off">' + T.off + '</button>'
  var BTN_CLOSE = '<button type="button" class="dsh-pwa-notif-btn dsh-pwa-notif-secondary" data-act="off">' + T.close + '</button>'

  window.__DSH_PWA__.askPush = function askPush(manual) {
    clearNotifCard()
    function snoozePrompt() {
      try { localStorage.setItem(SNOOZE_KEY, String(Date.now())) } catch (e) {}
    }
    if (manual && window.__DSH_PWA__.vapidSubjectStatus === 'missing') {
      showPushFailureCard('vapid-invalid', true)
      return
    }
    if (!pushSupported || (isIOS && !isStandalone)) {
      if (isIOS && !isStandalone) {
        markPushFailure('unsupported')
        var iosCard = card(T.cardTitle, T.iosBody + '<div style="margin-top:6px">' + T.pushBrowserGuidance + '</div>' + vapidMissingHintHtml(), BTN_CLOSE, snoozePrompt)
        var iosClose = iosCard.querySelector('[data-act="off"]')
        if (iosClose && typeof iosClose.addEventListener === 'function') {
          iosClose.addEventListener('click', function () {
            if (typeof iosCard.__dshDismiss === 'function') iosCard.__dshDismiss(true)
            else { snoozePrompt(); clearNotifCard() }
          })
        }
      } else if (manual) {
        showPushFailureCard('unsupported', true)
      } else {
        markPushFailure('unsupported')
      }
      return
    }
    if (window.Notification.permission === 'denied') {
      if (manual) showPushFailureCard('permission-denied', true)
      else markPushFailure('permission-denied')
      return
    }
    if (window.Notification.permission === 'granted') { resyncPush({ manual: Boolean(manual) }); return }

    var el = card(T.cardTitle, T.cardBody + vapidMissingHintHtml(), BTN_ON + BTN_OFF, snoozePrompt)
    el.querySelector('[data-act="on"]').addEventListener('click', function () {
      if (typeof el.__dshDismiss === 'function') el.__dshDismiss(false)
      else clearNotifCard()
      // Must run inside the click gesture: Safari rejects subscribe() otherwise.
      window.__DSH_PWA__.subscribe().catch(function (err) {
        if (isSwAuthLostHandled()) return
        if (isAuthLost() || (err && err.authLost)) {
          console.warn('[dsh-pwa] subscribe failed (auth-lost):', err)
          showPushAuthFailureCard(true)
          return
        }
        var reason = (err && err.pushReason) || classifyPushFailure(err, pushContext())
        console.warn('[dsh-pwa] subscribe failed (' + reason + '):', err)
        showPushFailureCard(reason, true)
      })
    })
    el.querySelector('[data-act="off"]').addEventListener('click', function () {
      if (typeof el.__dshDismiss === 'function') el.__dshDismiss(true)
      else { snoozePrompt(); clearNotifCard() }
    })
  }

  if (!window.__DSH_PWA__.pushFallback) {
    if (!pushSupported || (isIOS && !isStandalone)) {
      window.__DSH_PWA__.pushFallback = { active: true, reason: 'unsupported' }
    } else if (window.Notification.permission === 'denied') {
      window.__DSH_PWA__.pushFallback = { active: true, reason: 'permission-denied' }
    }
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'complete') startQuotaWatcher()
    else if (typeof window.addEventListener === 'function') window.addEventListener('load', startQuotaWatcher)
  }

  var isPhoneViewport = Boolean(window.matchMedia && window.matchMedia('(max-width: 767px)').matches)
  if (pushSupported || (isIOS && !isStandalone && !isPhoneViewport)) {
    var snoozedAt = 0
    try { snoozedAt = Number(localStorage.getItem(SNOOZE_KEY) || 0) } catch (e) {}
    // Migrate the old permanent dismissal to a snooze so previously dismissed
    // devices get another chance instead of being silenced forever.
    try {
      if (localStorage.getItem('dsh-pwa-notif-hint')) { localStorage.removeItem('dsh-pwa-notif-hint'); snoozedAt = 0 }
    } catch (e) {}
    if (pushSupported && window.Notification.permission === 'granted') resyncPush()
    else if (Date.now() - snoozedAt > SNOOZE_MS) {
      if (document.readyState === 'complete') window.__DSH_PWA__.askPush()
      else window.addEventListener('load', function () { window.__DSH_PWA__.askPush() })
    }
  }
})()
