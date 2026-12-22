/**
 * WizardCard (GW-10): the modal popup for steps the user must perform
 * ELSEWHERE — creating the Cloudflare token, configuring their own
 * reverse proxy. Numbered steps in the page locale, copy-to-clipboard for
 * the value or snippet at hand, Esc / backdrop / button to close. Scoped
 * under `[data-zen-remote="wizard-card"]`.
 *
 * Deliberately NO react-dom portal: `react-dom` is not a seed word of the
 * host browser module table (GW-fix-4 — `test/repo-hygiene.test.mjs` gates the
 * allowlist), so the overlay renders IN PLACE as a `position: fixed`
 * layer. That keeps the plugin version-agnostic; the z-index floor of
 * 1000 clears the Plugins page chrome, and no ancestor of the detail page
 * establishes a containing block that could clip it.
 */

import { useEffect, useRef, useState } from 'react'
import { useSafeId } from '../a11y/useFocusTrap.ts'
import type { ReactNode } from 'react'
import { copyTextToClipboard } from '../clipboard.ts'
import { ModalDialog } from '../a11y/ModalDialog.tsx'
import { useAnnouncer } from '../a11y/LiveRegion.tsx'

export interface WizardCardProps {
  title: string
  children: ReactNode
  copyText?: string | null
  copyLabel: string
  copiedLabel: string
  closeLabel: string
  primaryAction?: ReactNode
  onClose: () => void
}

export function WizardCard({ title, children, copyText, copyLabel, copiedLabel, closeLabel, primaryAction, onClose }: WizardCardProps): ReactNode {
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const titleId = useSafeId('zr-wiz-card')
  const { announce, AnnouncerRegion } = useAnnouncer()

  useEffect(() => () => {
    if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
  }, [])

  const copy = async (): Promise<void> => {
    if (copyText === undefined || copyText === null || copyText === '') return
    if (await copyTextToClipboard(copyText)) {
      setCopied(true)
      announce(copiedLabel)
      if (copiedTimer.current !== undefined) clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 2000)
    }
  }

  return (
    <ModalDialog
      ariaLabelledBy={titleId}
      onClose={onClose}
      backdropDataAttr={{ 'data-zen-remote': 'wizard-card' }}
      panelClassName="zr-wizard-cardPanel"
    >
      <div className="zr-wizard-cardHeader">
        <p id={titleId} className="zr-wizard-cardTitle">{title}</p>
        <button type="button" className="zr-wizard-cardCloseIcon" aria-label={closeLabel} onClick={onClose}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
      <div className="zr-wizard-cardBody">
        {children}
      </div>
      <div className="zr-wizard-cardActions">
        <button type="button" className="zr-wizard-btn" onClick={onClose}>{closeLabel}</button>
        {copyText !== undefined && copyText !== null && copyText !== '' ? (
          <button type="button" className="zr-wizard-btn" onClick={() => { void copy() }}>{copied ? copiedLabel : copyLabel}</button>
        ) : null}
        {primaryAction}
      </div>
      <AnnouncerRegion />
    </ModalDialog>
  )
}
