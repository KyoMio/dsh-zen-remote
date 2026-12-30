import { useCallback, useId, useRef, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { ModalDialog } from './a11y/ModalDialog.tsx'

export interface ConfirmDialogRequest {
  readonly title: string
  readonly body: string
  readonly confirmLabel: string
  readonly cancelLabel?: string | undefined
  readonly tone?: 'default' | 'danger' | undefined
}

interface QueuedConfirmEntry {
  readonly id: number
  readonly request: ConfirmDialogRequest
  readonly resolve: (accepted: boolean) => void
}

let nextEntryId = 1
const queue: QueuedConfirmEntry[] = []
const listeners = new Set<() => void>()

let currentEntry: QueuedConfirmEntry | null = null

function emit(): void {
  const next = queue[0] ?? null
  if (currentEntry === next) return
  currentEntry = next
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot(): QueuedConfirmEntry | null {
  return currentEntry
}

function settleEntry(id: number, accepted: boolean): void {
  const head = queue[0]
  if (head === undefined || head.id !== id) return
  queue.shift()
  emit()
  head.resolve(accepted)
}

export function confirmDialog(request: ConfirmDialogRequest): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    queue.push({ id: nextEntryId++, request, resolve })
    emit()
  })
}

export function alertDialog(request: Pick<ConfirmDialogRequest, 'title' | 'body' | 'confirmLabel'>): Promise<void> {
  return confirmDialog({
    title: request.title,
    body: request.body,
    confirmLabel: request.confirmLabel,
    tone: 'default',
  }).then(() => undefined)
}

export function ConfirmDialogHost(): ReactNode {
  const titleId = useId()
  const bodyId = useId()
  const entry = useSyncExternalStore(subscribe, getSnapshot)
  const layerRef = useRef<HTMLDivElement | null>(null)

  const setLayerRef = useCallback((el: HTMLDivElement | null): void => {
    const prev = layerRef.current
    if (prev !== null && prev !== el && typeof prev.hidePopover === 'function') {
      try { prev.hidePopover() } catch {}
    }
    layerRef.current = el
    if (el === null || typeof el.showPopover !== 'function') return
    if (el.getAttribute('popover') !== 'manual') {
      el.setAttribute('popover', 'manual')
    }
    if (typeof el.hidePopover === 'function') {
      try { el.hidePopover() } catch {}
    }
    try {
      el.showPopover()
    } catch {
      el.removeAttribute('popover')
    }
  }, [])

  if (entry === null) return null

  const { request } = entry
  const tone = request.tone ?? 'default'

  return (
    <ModalDialog
      key={entry.id}
      aria-labelledby={titleId}
      onClose={() => settleEntry(entry.id, false)}
      backdropRef={setLayerRef}
      backdropProps={{ 'data-zen-remote': 'confirm-dialog' }}
      dialogClassName="zr-confirm-dialog"
      dialogProps={{
        'aria-describedby': bodyId,
        'data-tone': tone,
      }}
    >
      <div className="zr-confirm-header">
        <p id={titleId} className="zr-confirm-title">{request.title}</p>
      </div>
      <div className="zr-confirm-body">
        <p id={bodyId} className="zr-confirm-text">{request.body}</p>
      </div>
      <div className="zr-confirm-footer">
        {request.cancelLabel !== undefined ? (
          <button
            type="button"
            className="zr-confirm-btn"
            data-confirm-action="cancel"
            onClick={() => settleEntry(entry.id, false)}
          >
            {request.cancelLabel}
          </button>
        ) : null}
        <button
          type="button"
          className={tone === 'danger' ? 'zr-confirm-btn zr-confirm-btnDanger' : 'zr-confirm-btn zr-confirm-btnPrimary'}
          data-confirm-action="confirm"
          onClick={() => settleEntry(entry.id, true)}
        >
          {request.confirmLabel}
        </button>
      </div>
    </ModalDialog>
  )
}

export const CONFIRM_DIALOG_CSS = `
[data-zen-remote="confirm-dialog"] {
  position: fixed;
  inset: 0;
  z-index: 2000;
  width: 100%;
  height: 100%;
  max-width: none;
  max-height: none;
  margin: 0;
  border: 0;
  overflow: visible;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(2px);
  pointer-events: auto;
}
[data-zen-remote="confirm-dialog"]::backdrop {
  background: transparent;
  pointer-events: none;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-dialog {
  width: min(420px, calc(100vw - 32px));
  max-height: min(80vh, 480px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.25));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform, #ffffff));
  color: var(--dsw-alias-label-primary, #111827);
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.28);
  overflow: hidden;
  outline: none;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-header {
  padding: 18px 20px 0;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary, inherit);
}
[data-zen-remote="confirm-dialog"] .zr-confirm-body {
  padding: 10px 20px 18px;
  overflow-y: auto;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-text {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary, rgba(127, 127, 127, 0.9));
  white-space: pre-wrap;
  word-break: break-word;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 20px 16px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.2));
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(127, 127, 127, 0.3));
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.1));
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btn:focus-visible {
  outline: 2px solid var(--zr-focus-ring, #3d5cff);
  outline-offset: 2px;
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btnPrimary {
  border-color: var(--dsw-alias-button-primary-fill, #111827);
  background: var(--dsw-alias-button-primary-fill, #111827);
  color: var(--dsw-alias-label-primary-inverted, #ffffff);
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btnPrimary:hover {
  opacity: 0.9;
  background: var(--dsw-alias-button-primary-fill, #111827);
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btnDanger {
  border-color: var(--zr-n-danger-border, rgba(220, 38, 38, 0.45));
  background: var(--zr-n-danger-bg, rgba(220, 38, 38, 0.12));
  color: var(--zr-n-danger-accent, #dc2626);
}
[data-zen-remote="confirm-dialog"] .zr-confirm-btnDanger:hover {
  border-color: var(--zr-n-danger-accent, #dc2626);
}
`
