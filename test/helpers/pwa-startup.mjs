// Pass a fresh Playwright page in an isolated paired context with enough
// existing sessions to scroll. No clicks, pairing data or row text leave it.
export async function measurePwaStartup(page, startUrl) {
  await page.addInitScript(() => {
    if (window !== window.top) return
    const result = window.__zenStartup = { ready: false, error: '', splash: false }
    const visible = (el) => el && el.getClientRects().length &&
      getComputedStyle(el).visibility !== 'hidden' && Number(getComputedStyle(el).opacity) > 0
    function sample() {
      const shell = document.getElementById('dsh-zen-boot')
      const home = document.querySelector('#root [data-mobile-nav="home"][aria-hidden="false"]')
      const list = home?.querySelector('[data-mobile-nav="home-list"]')
      const row = list?.querySelector('[data-mobile-nav="home-row"]')
      if (visible(shell)) {
        result.splash = true
        if (shell.querySelector('.zb-list, [role="list"], ul, ol')) result.error = 'provisional list'
        else if (result.ready) result.error = 'splash returned'
      } else if (visible(home?.querySelector('[data-mobile-nav="home-loading"]'))) {
        result.error = 'skeleton'
      } else if (home?.getAttribute('aria-busy') !== 'true' && visible(row) && !row.disabled && row.innerText.trim()) {
        const box = row.getBoundingClientRect()
        const target = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        if (!row.contains(target)) {
          if (result.ready) result.error = 'list covered'
        } else if (!result.ready || performance.now() - result.since >= 20_000) {
          const before = list.scrollTop
          list.scrollTop = before + (before > 16 ? -16 : 16)
          const moved = list.scrollTop !== before && /^(auto|scroll|overlay)$/.test(getComputedStyle(list).overflowY)
          list.scrollTop = before
          if (moved && !result.ready) {
            result.ready = true
            result.since = performance.now()
          } else if (result.ready) {
            if (!moved) result.error = 'list stopped scrolling'
            result.stable = moved
          }
        }
      } else if (result.ready || result.splash) {
        result.error = 'home missing or incomplete'
      }
      if (!result.error && !result.stable) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
  // Use one driver clock across the manifest redirect and any document retry.
  const start = performance.now()
  await page.goto(startUrl, { waitUntil: 'commit' })
  const first = await page.waitForFunction(() => {
    const s = window.__zenStartup
    return s?.error || (s?.ready && performance.timeOrigin)
  }, null, { timeout: 45_000 })
  const interactiveMs = Math.ceil(performance.now() - start)
  const origin = await first.jsonValue()
  await first.dispose()
  if (typeof origin === 'string') throw new Error(origin)
  const settled = await page.waitForFunction((original) => {
    if (original !== performance.timeOrigin) return 'home reloaded'
    const s = window.__zenStartup
    return s?.error || s?.stable
  }, origin, { timeout: 25_000 })
  const outcome = await settled.jsonValue()
  await settled.dispose()
  if (outcome !== true) throw new Error(outcome)
  return { interactiveMs, withinTwoSeconds: interactiveMs <= 2000 }
}
