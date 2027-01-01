export type HostedPwaTunnelMode = 'tls-passthrough' | 'gateway-tls'

export interface HostedPwaGuidance {
  mode: HostedPwaTunnelMode
  status: 'ready' | 'unconfigured_external' | 'disabled' | 'misconfigured' | string
  reason: string | null
  tlsMode: 'native' | 'external' | string | null
  baseDomain: string | null
  suggestedBaseDomain: string | null
  tutorialUrl: string | null
  networkId?: string | null
  gatewayConsoleUrl?: string | null
  fqdn?: string | null
  publicUrl?: string | null
  hostedRoutesUsed?: number | null
  hostedRoutesLimit?: number | null
  updatedAt?: number
}
