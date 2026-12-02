(function () {
  'use strict'
  if (!window.__DSH_PWA__) window.__DSH_PWA__ = {}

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
  var T = {
    zh: {
      unsupported: '当前浏览器不支持推送通知',
      unsupportedPush: '当前浏览器不支持 Web Push 通知',
      denied: '通知权限已被拒绝，请到浏览器/系统的站点设置里重新允许',
      failed: '开启失败：',
      cardTitle: '🔔 任务完成提醒',
      cardBody: '开启后，智能体干完活会推送通知到这台设备，即使你切到别的 App。通知不含对话内容。',
      iosBody: '在 iPhone 上，推送通知只对「添加到主屏幕」后的应用生效。请先用 Safari 的分享菜单添加到主屏幕，再从主屏图标打开本页。',
      on: '开启',
      off: '暂不',
      close: '知道了'
    },
    en: {
      unsupported: 'This browser does not support push notifications',
      unsupportedPush: 'This browser does not support Web Push notifications',
      denied: 'Notification permission was denied. Please allow it again in the browser or system site settings.',
      failed: 'Enable failed: ',
      cardTitle: '🔔 Task Completion Reminder',
      cardBody: 'When enabled, the agent will push a notification to this device when it finishes work, even if you switch to another app. Notifications do not include conversation content.',
      iosBody: 'On iPhone, push notifications only work for apps added to the Home Screen. First use Safari’s Share menu to add this page to the Home Screen, then open it from the Home Screen icon.',
      on: 'Enable',
      off: 'Not now',
      close: 'Got it'
    }
  }[LANG]

  // Explicit scope: '/' — the script lives at /pwa/sw.js, so its default
  // scope is only /pwa/ and it would never control the app itself (start_url
  // "/"). The gateway sends Service-Worker-Allowed: / with the sw.js
  // response so Chrome permits a scope wider than the script's own directory.
  if ('serviceWorker' in navigator) {
    var bootSw = function () {
      if (window.__DSH_PWA__ && window.__DSH_PWA__.hosted && window.__DSH_PWA__.hosted.statusUrl && typeof caches !== 'undefined') {
        caches.open('dsh-mobile-pwa-meta-v1').then(function (cache) {
          return cache.put('/__dsh_pwa_meta.json', new Response(JSON.stringify({
            statusUrl: window.__DSH_PWA__.hosted.statusUrl,
            lang: LANG
          }), { headers: { 'Content-Type': 'application/json' } }))
        }).catch(function () {})
      }
      navigator.serviceWorker.addEventListener('message', function (ev) {
        if (ev && ev.data && ev.data.type === 'dsh-pwa-auth-lost') {
          try {
            localStorage.removeItem('dsh-mobile-nav.session-list')
            localStorage.removeItem('dsh-mobile-nav.harvested-chips')
            localStorage.removeItem('dsh-mobile-nav.workspace')
            localStorage.removeItem('dsh-mobile-nav.workspace-title')
          } catch (e) {}
          location.replace('/')
        }
      })
      navigator.serviceWorker.register('/pwa/sw.js', { scope: '/' }).then(function (reg) {
        window.__DSH_PWA__.reg = reg
        if (window.__DSH_PWA__ && window.__DSH_PWA__.hosted && window.__DSH_PWA__.hosted.statusUrl) {
          var targetSw = reg.active || reg.waiting || reg.installing
          if (targetSw && typeof targetSw.postMessage === 'function') {
            targetSw.postMessage({ type: 'dsh-hosted-meta', statusUrl: window.__DSH_PWA__.hosted.statusUrl, lang: LANG })
          }
        }
        return navigator.serviceWorker.ready
      }).then(function (readyReg) {
        if (!document.getElementById('root')) return
        var active = (readyReg && readyReg.active) || navigator.serviceWorker.controller
        if (active && typeof active.postMessage === 'function') {
          active.postMessage({ type: 'dsh-warm-shell' })
        }
      }).catch(function (err) {
        console.warn('[dsh-pwa] SW registration failed:', err)
      })
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bootSw)
    else bootSw()
  }

  // A paired device defaults to kind "auto" — the gateway never sets
  // data-lan-device for it (see lib/lan-gate-server.cjs), only for an
  // explicit "phone" or "desktop". Gating on the literal "phone" value meant
  // this never loaded on a real phone left at its default kind. Matching
  // app.css's own `:not([data-lan-device="desktop"])` gate here instead:
  // anything that isn't explicitly desktop gets touch gestures.
  var isNonDesktop = document.documentElement.getAttribute('data-lan-device') !== 'desktop'
  if (isNonDesktop) {
    var g = document.createElement('script')
    g.src = '/pwa/touch-gestures.js'
    g.async = true
    document.head.appendChild(g)
  }
  if (window.__DSH_PWA__ && window.__DSH_PWA__.hosted) {
    var d = document.createElement('script')
    d.src = '/pwa/direct-client.js'
    d.async = true
    document.head.appendChild(d)
  }

  if (isNonDesktop && typeof window.fetch === 'function' && typeof window.Response === 'function') {
    var origFetch = window.fetch.bind(window)
    var prefetchPromise = origFetch('/api/session/list', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'dsh-boot-prefetch-session-list',
        method: 'session/list',
        payload: { args: { _request: {} } }
      })
    }).then(function (res) {
      if (!res || !res.ok) return null
      var ct = res.headers ? String(res.headers.get('content-type') || '').toLowerCase() : ''
      if (ct.indexOf('application/json') === -1) return null
      return res.json()
    }).then(function (data) {
      return data && data.type === 'server-response' && data.result && data.result.ok ? data : null
    }).catch(function () {
      return null
    })
    var sessionListPrefetch = { expiresAt: Date.now() + 15000, promise: prefetchPromise }

    function consumeSessionListPrefetch(input, init) {
      if (!sessionListPrefetch) return null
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
        if (data) {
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

  window.__DSH_PWA__.subscribe = function subscribe() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
      alert(T.unsupported)
      return Promise.reject(new Error('push unsupported'))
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
      if (state !== 'granted') throw new Error(T.denied)
      return navigator.serviceWorker.ready
    }).then(function (reg) {
      window.__DSH_PWA__.reg = reg
      return doSubscribe(reg)
    })
  }

  function vapidKeyBytes() {
    var s = String(window.__DSH_PWA__.vapid || '')
    if (!s) return undefined
    s = s.replace(/-/g, '+').replace(/_/g, '/')
    while (s.length % 4) s += '='
    var raw = atob(s)
    var a = new Uint8Array(raw.length)
    for (var i = 0; i < raw.length; i++) a[i] = raw.charCodeAt(i)
    return a
  }

  function doSubscribe(reg) {
    return reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: vapidKeyBytes()
    }).then(function (sub) {
      return fetch('/pwa/push/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON() })
      })
    })
  }

  // Deliberately NOT gated on device kind: a device left at the default
  // "auto" carries no data-lan-device attribute, and desktop browsers do
  // Web Push too. Gating this on isPhone silently disabled push for every
  // device that was never explicitly marked as a phone.
  var pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  var SNOOZE_KEY = 'dsh-pwa-notif-snooze'
  var SNOOZE_MS = 7 * 24 * 3600 * 1000
  // iOS grants Web Push only to home-screen installs, never to a Safari tab.
  var isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  var isStandalone = window.navigator.standalone === true ||
    (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)

  function postSubscription(sub) {
    return fetch('/pwa/push/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscription: sub.toJSON() })
    })
  }

  function resyncPush() {
    if (!pushSupported || window.Notification.permission !== 'granted') return
    navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription().then(function (sub) {
        if (sub) return postSubscription(sub)
        return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidKeyBytes() }).then(postSubscription)
      })
    }).catch(function (err) { console.warn('[dsh-pwa] push resync failed:', err) })
  }

  function card(title, bodyHtml, buttonsHtml) {
    var el = document.createElement('div')
    el.id = 'dsh-pwa-notif-hint'
    el.style.cssText =
      'position:fixed;left:max(12px,env(safe-area-inset-left));right:max(12px,env(safe-area-inset-right));' +
      'bottom:max(96px,calc(env(safe-area-inset-bottom) + 96px));z-index:2147483005;max-width:420px;margin:0 auto;' +
      'background:rgba(22,26,34,.96);border:1px solid #2a2f3a;border-radius:14px;' +
      'padding:14px 16px;color:#e6e8ec;font:13px/1.6 system-ui;' +
      '-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 10px 30px rgba(0,0,0,.5)'
    el.innerHTML = '<div style="font-weight:600;margin-bottom:4px">' + title + '</div>' +
      '<div style="color:#9aa3b2;margin-bottom:10px">' + bodyHtml + '</div>' +
      '<div style="display:flex;gap:8px">' + buttonsHtml + '</div>'
    document.body.appendChild(el)
    return el
  }
  var BTN_ON = '<button data-act="on" style="flex:1;background:#4c8dff;color:#fff;border:0;border-radius:9px;padding:9px 0;font-weight:600">' + T.on + '</button>'
  var BTN_OFF = '<button data-act="off" style="flex:1;background:#2a2f3a;color:#9aa3b2;border:0;border-radius:9px;padding:9px 0">' + T.off + '</button>'
  var BTN_CLOSE = '<button data-act="off" style="flex:1;background:#2a2f3a;color:#9aa3b2;border:0;border-radius:9px;padding:9px 0">' + T.close + '</button>'

  window.__DSH_PWA__.askPush = function askPush(manual) {
    var old = document.getElementById('dsh-pwa-notif-hint')
    if (old) old.remove()
    if (!pushSupported) {
      if (isIOS && !isStandalone) {
        card(T.cardTitle, T.iosBody, BTN_CLOSE)
          .querySelector('[data-act="off"]').addEventListener('click', function () { document.getElementById('dsh-pwa-notif-hint').remove() })
      } else if (manual) {
        alert(T.unsupportedPush)
      }
      return
    }
    if (window.Notification.permission === 'denied') {
      if (manual) alert(T.denied)
      return
    }
    if (window.Notification.permission === 'granted') { resyncPush(); return }

    var el = card(T.cardTitle, T.cardBody, BTN_ON + BTN_OFF)
    el.querySelector('[data-act="on"]').addEventListener('click', function () {
      el.remove()
      // Must run inside the click gesture: Safari rejects subscribe() otherwise.
      window.__DSH_PWA__.subscribe().catch(function (err) {
        console.warn('[dsh-pwa] subscribe failed:', err)
        alert(T.failed + (err && err.message ? err.message : err))
      })
    })
    el.querySelector('[data-act="off"]').addEventListener('click', function () {
      try { localStorage.setItem(SNOOZE_KEY, String(Date.now())) } catch (e) {}
      el.remove()
    })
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
