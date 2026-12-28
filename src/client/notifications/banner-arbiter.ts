let hostConnBannerVisible = false
const listeners = new Set<() => void>()

export function isHostConnBannerVisible(): boolean {
  return hostConnBannerVisible
}

export function subscribeHostConnBanner(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function setHostConnBannerVisible(visible: boolean): void {
  if (hostConnBannerVisible === visible) return
  hostConnBannerVisible = visible
  for (const listener of [...listeners]) {
    listener()
  }
}
