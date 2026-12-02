const DEFAULT_ORIGIN = 'https://console.zen-remote.com'

function resolveOfficialOrigin(raw: string | undefined): string {
  const trimmed = raw?.trim()
  if (trimmed === 'none' || trimmed === 'off') return ''
  const candidate = trimmed && trimmed.length > 0 ? trimmed : DEFAULT_ORIGIN
  try {
    return new URL(candidate).origin
  } catch {
    return candidate
  }
}

export const OFFICIAL_PAIRING_ORIGIN: string = resolveOfficialOrigin(process.env.ZR_OFFICIAL_PAIRING_ORIGIN)
