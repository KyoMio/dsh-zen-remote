const DEFAULT_ORIGIN = 'https://console.zen-remote.com'

function resolveOfficialOrigin(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (trimmed === 'none' || trimmed === 'off') return ''
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_ORIGIN
}

export const OFFICIAL_PAIRING_ORIGIN: string = resolveOfficialOrigin(process.env.ZR_OFFICIAL_PAIRING_ORIGIN)
