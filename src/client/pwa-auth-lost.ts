/**
 * Pairing-revoked marker shared by the browser half. Once the service worker
 * revokes this device, persistent client caches stay cleared for the life of
 * the page: late catalog frames or DOM mutations must not repopulate them.
 */
let authLostObserved = false

export function markPwaAuthLost(): void {
  authLostObserved = true
}

export function isPwaAuthLost(): boolean {
  if (authLostObserved) return true
  try {
    if (typeof window === 'undefined') return false
    return (window as { __DSH_PWA__?: { authLost?: unknown } }).__DSH_PWA__?.authLost === true
  } catch {
    return false
  }
}

try {
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('dsh-pwa:auth-lost', markPwaAuthLost as EventListener)
  }
} catch {
  // Restricted embeds may deny listener registration.
}
