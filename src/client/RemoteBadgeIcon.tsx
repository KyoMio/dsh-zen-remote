/**
 * Shared globe icon with a distinct inline SVG corner badge so remote
 * connection and share states never rely on color alone (WCAG 2.2 SC 1.4.1).
 * Keeps the inner icon at 16x16 so host 28x28 title-row buttons do not shift.
 */

import { IconGlobeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'

export type RemoteBadgeShape = 'none' | 'dot' | 'slash' | 'warning' | 'check'
export type RemoteBadgeTone = 'inherit' | 'ok'

export interface RemoteBadgeIconProps {
  badge: RemoteBadgeShape
  tone?: RemoteBadgeTone
  size?: number
}

export function RemoteBadgeIcon({ badge, tone = 'inherit', size = 16 }: RemoteBadgeIconProps) {
  return (
    <span className="zr-badge-icon" data-badge={badge}>
      <IconGlobeOutlineRegular size={size} />
      {badge === 'none' ? null : (
        <svg
          className="zr-badge-icon-glyph"
          data-badge-shape={badge}
          data-tone={tone}
          viewBox="0 0 10 10"
          width={10}
          height={10}
          aria-hidden="true"
          focusable="false"
        >
          {badge === 'dot' ? (
            <>
              <circle className="zr-badge-knockout" cx="5" cy="5" r="4.4" strokeWidth="0" />
              <circle cx="5" cy="5" r="3.2" fill="currentColor" />
            </>
          ) : null}
          {badge === 'slash' ? (
            <>
              <circle className="zr-badge-knockout" cx="5" cy="5" r="4.5" strokeWidth="0" />
              <line
                x1="2.2"
                y1="7.8"
                x2="7.8"
                y2="2.2"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
              />
            </>
          ) : null}
          {badge === 'warning' ? (
            <>
              <path
                className="zr-badge-knockout"
                d="M5 0.4L9.8 9.2H0.2Z"
                strokeWidth="1.2"
                strokeLinejoin="round"
              />
              <path d="M5 1.4L9 8.6H1Z" fill="currentColor" />
              <rect className="zr-badge-knockout" x="4.45" y="3.7" width="1.1" height="2.4" rx="0.4" strokeWidth="0" />
              <circle className="zr-badge-knockout" cx="5" cy="7.3" r="0.65" strokeWidth="0" />
            </>
          ) : null}
          {badge === 'check' ? (
            <>
              <circle className="zr-badge-knockout" cx="5" cy="5" r="4.6" strokeWidth="0" />
              <path
                d="M2.2 5.2L4.2 7.2L7.9 2.8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          ) : null}
        </svg>
      )}
    </span>
  )
}
