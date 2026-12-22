(function () {
  'use strict'
  if (window.matchMedia('(pointer: coarse)').matches === false) return

  const FONT_KEY = 'dsh-pwa-fontscale'
  const MIN_SCALE = 1
  const MAX_SCALE = 2
  const root = document.documentElement

  function clampScale(value) {
    if (!Number.isFinite(value)) return MIN_SCALE
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
  }

  let baseScale = clampScale(parseFloat(localStorage.getItem(FONT_KEY)))
  applyFont(baseScale)

  function applyFont(scale) {
    root.style.setProperty('--dsh-pwa-font-scale', String(scale))
  }

  if (baseScale !== 1) {
    const reset = document.createElement('button')
    reset.type = 'button'
    var zh = String(navigator.language || '').toLowerCase().indexOf('zh') === 0
    reset.textContent = zh ? '字AA' : 'AA'
    reset.setAttribute('aria-label', zh ? '恢复默认字号' : 'Reset font size')
    reset.style.cssText =
      'position:fixed;right:max(10px,env(safe-area-inset-right));' +
      'bottom:max(110px,calc(env(safe-area-inset-bottom) + 110px));z-index:2147483002;' +
      'min-width:44px;min-height:44px;padding:8px 12px;' +
      'background:rgba(76,141,255,.92);color:#fff;border:0;border-radius:999px;' +
      'font:600 12px/1 system-ui;box-shadow:0 6px 20px rgba(0,0,0,.4)'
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
