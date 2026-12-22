/**
 * Shared globe icon with an inline SVG corner badge so remote connection and
 * sharing states are distinguishable by shape without relying on color alone
 * (WCAG 2.2 SC 1.4.1 Use of Color).
 */

import type { ReactNode } from 'react'
import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

export type RemoteBadgeShape = 'none' | 'dot' | 'slash' | 'warning' | 'check'

export interface RemoteBadgeIconProps {
  badge: RemoteBadgeShape
  size?: number | undefined
}

export function RemoteBadgeIcon({ badge, size = 16 }: RemoteBadgeIconProps): ReactNode {
  return (
    <span className="zr-badge-icon" aria-hidden="true">
      <IconGlobeOutlineRegular size={size} />
      {badge === 'dot' ? (
        <svg className="zr-badge-overlay" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="12.5" cy="12.5" r="3.2" fill="var(--dsw-alias-bg-module-platform, #ffffff)" />
          <circle cx="12.5" cy="12.5" r="2.2" fill="currentColor" />
        </svg>
      ) : badge === 'slash' ? (
        <svg className="zr-badge-overlay" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M2.5 13.5L13.5 2.5" stroke="var(--dsw-alias-bg-module-platform, #ffffff)" strokeWidth="3.2" strokeLinecap="round" />
          <path d="M2.5 13.5L13.5 2.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      ) : badge === 'warning' ? (
        <svg className="zr-badge-overlay" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path
            d="M12 8.2L15.4 14.5H8.6L12 8.2Z"
            fill="currentColor"
            stroke="var(--dsw-alias-bg-module-platform, #ffffff)"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      ) : badge === 'check' ? (
        <svg className="zr-badge-overlay" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="12.2" cy="12.2" r="3.5" fill="var(--dsw-alias-bg-module-platform, #ffffff)" />
          <circle cx="12.2" cy="12.2" r="2.7" fill="currentColor" />
          <path d="M10.9 12.2L11.8 13.1L13.5 11.3" stroke="#ffffff" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : null}
    </span>
  )
}
