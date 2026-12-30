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

import { useEffect, useId } from 'react'
import type { ReactNode } from 'react'
import { ModalDialog } from '../a11y/ModalDialog.tsx'
import { useAnnouncer } from '../LiveRegion.tsx'
import { useCopyFeedback } from '../use-copy-feedback.ts'

export interface WizardCardProps {
  title: string
  children: ReactNode
  copyText?: string | null
  copyLabel: string
  copiedLabel: string
  copyFailedLabel?: string
  onCopyFailed?: () => void
  closeLabel: string
  primaryAction?: ReactNode
  onClose: () => void
}

export function WizardCard({ title, children, copyText, copyLabel, copiedLabel, copyFailedLabel, onCopyFailed, closeLabel, primaryAction, onClose }: WizardCardProps): ReactNode {
  const titleId = useId()
  const { announce, announcer } = useAnnouncer()
  const copyFeedback = useCopyFeedback({
    resetMs: 2000,
    onCopied: () => announce(copiedLabel),
    onCopyFailed,
  })

  useEffect(() => {
    copyFeedback.reset()
  }, [copyText, copyFeedback.reset])

  const copy = async (): Promise<void> => {
    if (copyText === undefined || copyText === null || copyText === '') return
    await copyFeedback.copy(copyText)
  }

  return (
    <ModalDialog
      aria-labelledby={titleId}
      onClose={onClose}
      backdropProps={{ 'data-zen-remote': 'wizard-card' }}
      dialogClassName="zr-wizard-cardPanel"
    >
      <div className="zr-wizard-cardHeader">
        <p id={titleId} className="zr-wizard-cardTitle">{title}</p>
        <button type="button" className="zr-wizard-cardCloseIcon" aria-label={closeLabel} onClick={onClose}>×</button>
      </div>
      <div className="zr-wizard-cardBody">
        {children}
      </div>
      {copyFeedback.failed ? (
        <p className="zr-wizard-notice" data-tone="error" role="alert">
          {copyFailedLabel ?? 'Copy failed. Select and copy the text above manually.'}
        </p>
      ) : null}
      <div className="zr-wizard-cardActions">
        <button type="button" className="zr-wizard-btn" onClick={onClose}>{closeLabel}</button>
        {copyText !== undefined && copyText !== null && copyText !== '' ? (
          <button type="button" className="zr-wizard-btn" onClick={() => { void copy() }}>{copyFeedback.copied ? copiedLabel : copyLabel}</button>
        ) : null}
        {primaryAction}
      </div>
      {announcer}
    </ModalDialog>
  )
}
