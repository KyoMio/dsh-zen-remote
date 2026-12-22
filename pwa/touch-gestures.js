(function () {
  'use strict'
  if (window.matchMedia('(pointer: coarse)').matches === false) return

  const FONT_KEY = 'dsh-pwa-fontscale'
  const SPACES = [10, 11, 12, 13, 14, 15, 16, 17, 18]
  const root = document.documentElement
  let baseScale = parseFloat(localStorage.getItem(FONT_KEY)) || 1
  applyFont(baseScale)

  let pinchStartDist = null
  let pinchStartScale = baseScale
  document.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      pinchStartDist = Math.hypot(
        e.touches[0].clientX - e.touches[1].clientX,
        e.touches[0].clientY - e.touches[1].clientY
      )
      pinchStartScale = baseScale
    }
  }, { passive: true })

  document.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 2 || pinchStartDist == null) return
    e.preventDefault()
    const d = Math.hypot(
      e.touches[0].clientX - e.touches[1].clientX,
      e.touches[0].clientY - e.touches[1].clientY
    )
    const ratio = d / pinchStartDist
    const candidates = SPACES.map((s) => s * 0.1 * ratio)
    const next = Math.min(1.8, Math.max(0.9, pinchStartScale * ratio))
    const snapped = snapTo(next)
    if (snapped !== baseScale) {
      baseScale = snapped
      applyFont(baseScale)
      localStorage.setItem(FONT_KEY, String(baseScale))
    }
  }, { passive: false })

  function snapTo(v) {
    const sorted = [...SPACES].sort((a, b) => Math.abs(a - v * 10) - Math.abs(b - v * 10))
    return sorted[0] / 10
  }

  document.addEventListener('touchend', () => { pinchStartDist = null }, { passive: true })

  function applyFont(scale) {
    root.style.setProperty('--dsh-pwa-font-scale', String(scale))
  }

  if (baseScale !== 1) {
    const reset = document.createElement('button')
    var zh = String(navigator.language || '').toLowerCase().indexOf('zh') === 0
    reset.textContent = zh ? '字AA' : 'AA'
    reset.setAttribute('aria-label', zh ? '恢复默认字号' : 'Reset font size')
    reset.style.cssText =
      'position:fixed;right:max(10px,env(safe-area-inset-right));' +
      'bottom:max(110px,calc(env(safe-area-inset-bottom) + 110px));z-index:2147483002;' +
      'background:rgba(47, 85, 198, 0.96);color:#fff;border:0;border-radius:999px;' +
      'padding:8px 12px;font:600 12px/1 system-ui;box-shadow:0 6px 20px rgba(0,0,0,.4)'
    reset.addEventListener('click', () => {
      baseScale = 1
      applyFont(1)
      localStorage.setItem(FONT_KEY, '1')
      reset.remove()
    })
    if (document.body) {
      document.body.appendChild(reset)
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        if (document.body && !reset.isConnected && baseScale !== 1) {
          document.body.appendChild(reset)
        }
      }, { once: true })
    }
  }
})()
