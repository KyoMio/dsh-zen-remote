(function () {
  'use strict'
  if (window.matchMedia('(pointer: coarse)').matches === false) return

  const FONT_KEY = 'dsh-pwa-fontscale'
  const SPACES = [10, 11, 12, 13, 14, 15, 16, 17, 18]
  const root = document.documentElement
  let baseScale = parseFloat(localStorage.getItem(FONT_KEY)) || 1
  let resetBtn = null
  let pendingDomMount = false
  applyFont(baseScale)
  syncResetButton(baseScale)

  let pinchStartDist = null
  let pinchStartScale = baseScale
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      const dist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      )
      if (dist > 0) {
        pinchStartDist = dist
        pinchStartScale = baseScale
      } else {
        pinchStartDist = null
      }
    }
  }, { passive: true })

  document.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2 || pinchStartDist == null) return
    e.preventDefault()
    if (pinchStartDist <= 0) return
    const d = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    )
    const ratio = d / pinchStartDist
    const next = Math.min(1.8, Math.max(0.9, pinchStartScale * ratio))
    const snapped = snapTo(next)
    if (snapped !== baseScale) {
      baseScale = snapped
      applyFont(baseScale)
      localStorage.setItem(FONT_KEY, String(baseScale))
      syncResetButton(baseScale)
    }
  }, { passive: false })

  function snapTo(v) {
    const sorted = [...SPACES].sort((a, b) => Math.abs(a - v * 10) - Math.abs(b - v * 10))
    return sorted[0] / 10
  }

  document.addEventListener('touchend', () => { pinchStartDist = null }, { passive: true })
  document.addEventListener('touchcancel', () => { pinchStartDist = null }, { passive: true })

  function applyFont(scale) {
    root.style.setProperty('--dsh-pwa-font-scale', String(scale))
  }

  function createResetButton() {
    const btn = document.createElement('button')
    const zh = String(navigator.language || '').toLowerCase().indexOf('zh') === 0
    btn.textContent = zh ? '字AA' : 'AA'
    btn.setAttribute('aria-label', zh ? '恢复默认字号' : 'Reset font size')
    btn.style.cssText =
      'position:fixed;right:max(10px,env(safe-area-inset-right));' +
      'bottom:max(110px,calc(env(safe-area-inset-bottom) + 110px));z-index:2147483002;' +
      'background:rgba(47, 85, 198, 0.96);color:#fff;border:0;border-radius:999px;' +
      'padding:8px 12px;font:600 12px/1 system-ui;box-shadow:0 6px 20px rgba(0,0,0,.4)'
    btn.addEventListener('click', () => {
      baseScale = 1
      applyFont(1)
      localStorage.setItem(FONT_KEY, '1')
      syncResetButton(baseScale)
    })
    return btn
  }

  function syncResetButton(scale) {
    if (scale === 1) {
      if (resetBtn && resetBtn.isConnected) {
        resetBtn.remove()
      }
      return
    }
    if (!resetBtn) {
      resetBtn = createResetButton()
    }
    if (document.body) {
      if (!resetBtn.isConnected) {
        document.body.appendChild(resetBtn)
      }
    } else if (!pendingDomMount) {
      pendingDomMount = true
      document.addEventListener('DOMContentLoaded', () => {
        pendingDomMount = false
        if (document.body && resetBtn && !resetBtn.isConnected && baseScale !== 1) {
          document.body.appendChild(resetBtn)
        }
      }, { once: true })
    }
  }
})()
