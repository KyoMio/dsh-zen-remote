/**
 * Case-insensitive iOS / iPadOS User-Agent helpers shared by the browser half.
 *
 * remote-file-save and pwa-install-guide both need the same predicate
 * (iPhone|iPad|iPod, or Macintosh with multi-touch). phone-chrome.ts keeps a
 * separate case-sensitive isIosDevice — merging would change its semantics for
 * non-canonical UA casing, so it is intentionally left alone. pwa/inject.js
 * cannot import client modules and likewise keeps its own case-sensitive copy.
 */
export function isIosUserAgent(userAgent: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPad|iPod/iu.test(userAgent)
    || (/Macintosh/iu.test(userAgent) && maxTouchPoints > 1)
}
