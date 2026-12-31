import type { ClientContext } from '../compat/types.ts'
import { copyTextToClipboard } from '../clipboard.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import {
  CLIENT_PEER_STATUS_ROUTE,
  derivePeerStatusView,
  shouldShowLegacyGatewayModal,
  type PeerStatusView,
} from '../../client-data/settings-form.ts'
import { en, zh } from '../locales.ts'

const UPGRADE_COMMAND = 'docker compose pull && docker compose up -d'
const CONNECTING_RETRY_DELAYS_MS = [1500, 3000, 6000] as const
const BRAND_MARK_SVG =
  '<svg viewBox="0 0 256 256" width="16" height="16" aria-hidden="true">' +
  '<circle cx="128" cy="128" r="128" fill="#3D5CFF"/>' +
  '<g transform="translate(35.84 35.84) scale(0.72)" fill="#FFFFFF">' +
  '<path d="M74 35 H182 L236 128 L224 149 H136 L181 71 H53 Z"/>' +
  '<path d="M182 221 H74 L20 128 L32 107 H120 L75 185 H203 Z"/>' +
  '</g></svg>'

const MODAL_CSS = `
dialog[data-zen-remote="legacy-gateway-modal"] {
  max-width: min(460px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 20px 22px;
  border: none;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, #ffffff));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
  box-shadow: var(--zr-n-card-shadow, 0 20px 48px rgba(0, 0, 0, 0.24));
  font-family: inherit;
}
dialog[data-zen-remote="legacy-gateway-modal"]::backdrop {
  background: rgba(0, 0, 0, 0.48);
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-brand-icon {
  display: block;
  width: 16px;
  height: 16px;
  flex: none;
  border-radius: 50%;
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-brand-icon svg {
  display: block;
  width: 16px;
  height: 16px;
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-brand-name {
  font-size: 11.5px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
  letter-spacing: 0.01em;
}
dialog[data-zen-remote="legacy-gateway-modal"] h3 {
  margin: 0 0 8px;
  font-size: 16px;
  line-height: 1.35;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
dialog[data-zen-remote="legacy-gateway-modal"] p {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-cmd-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 16px;
}
dialog[data-zen-remote="legacy-gateway-modal"] p.zr-lgw-copy-error {
  margin: -8px 0 12px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
}
dialog[data-zen-remote="legacy-gateway-modal"] code {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: none;
  background: var(--zr-n-neutral-bg, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8)));
  color: var(--zr-n-neutral-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  white-space: nowrap;
}
dialog[data-zen-remote="legacy-gateway-modal"] .zr-lgw-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
}
dialog[data-zen-remote="legacy-gateway-modal"] button,
dialog[data-zen-remote="legacy-gateway-modal"] a.zr-lgw-link {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 30px;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  font-weight: 500;
  padding: 0 14px;
  border-radius: 999px;
  border: none;
  background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
  color: var(--zr-n-btn-secondary-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  cursor: pointer;
  text-decoration: none;
}
dialog[data-zen-remote="legacy-gateway-modal"] button:hover,
dialog[data-zen-remote="legacy-gateway-modal"] a.zr-lgw-link:hover {
  background: var(--zr-n-btn-secondary-hover, rgba(15, 17, 21, 0.13));
}
dialog[data-zen-remote="legacy-gateway-modal"] button.zr-lgw-primary {
  background: var(--zr-n-btn-primary-bg, #3D5CFF);
  color: var(--zr-n-btn-primary-fg, #ffffff);
  font-weight: 600;
}
dialog[data-zen-remote="legacy-gateway-modal"] button.zr-lgw-primary:hover {
  background: var(--zr-n-btn-primary-bg, #3D5CFF);
  opacity: 0.9;
}
dialog[data-zen-remote="legacy-gateway-modal"] button.zr-lgw-subtle {
  background: transparent;
  color: var(--zr-n-btn-subtle-fg, var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b)));
  padding: 0 10px;
}
dialog[data-zen-remote="legacy-gateway-modal"] button.zr-lgw-subtle:hover {
  background: var(--zr-n-btn-subtle-hover, rgba(15, 17, 21, 0.06));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
dialog[data-zen-remote="legacy-gateway-modal"] button:focus-visible,
dialog[data-zen-remote="legacy-gateway-modal"] a.zr-lgw-link:focus-visible {
  outline: 2px solid var(--zr-focus-ring, #2f55c6);
  outline-offset: 2px;
}
@media (forced-colors: active) {
  dialog[data-zen-remote="legacy-gateway-modal"] {
    border: 1px solid CanvasText;
  }
  dialog[data-zen-remote="legacy-gateway-modal"] button:focus-visible,
  dialog[data-zen-remote="legacy-gateway-modal"] a.zr-lgw-link:focus-visible {
    outline: 2px solid Highlight;
  }
}
`

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

interface DialogElementLike extends HTMLElement {
  open?: boolean
  showModal?: () => void
  close?: () => void
}

export interface LegacyGatewayPromptOptions {
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
  fetchImpl?: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>
  doc?: Pick<Document, 'head' | 'body' | 'createElement'>
  sessionStore?: StorageLike | null
  localStore?: StorageLike | null
  isViaGateway?: () => boolean
  retryDelaysMs?: readonly number[]
}

function legacyDismissStorageKeys(consoleUrl: string | null): { sessionKey: string; permanentKey: string } {
  const scope = consoleUrl ?? 'global'
  return {
    sessionKey: `zr:legacy-gw-modal:session:${scope}`,
    permanentKey: `zr:legacy-gw-modal:never:${scope}`,
  }
}

function readStorageFlag(store: StorageLike | null | undefined, key: string): boolean {
  try {
    return store?.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeStorageFlag(store: StorageLike | null | undefined, key: string): void {
  try {
    store?.setItem(key, '1')
  } catch {
  }
}

function pickDict(): Record<string, string> {
  try {
    const lang = (document.documentElement?.lang || navigator.language || '').toLowerCase()
    return lang.startsWith('zh') ? zh : en
  } catch {
    return en
  }
}

/**
 * Mounts a one-time upgrade guidance modal when `role === 'peer'` connects to a
 * legacy `0.1.0` gateway that lacks hot-update support. Silent on `host`,
 * `client`, `via-gateway`, and `>= 0.2.0` gateways.
 * Must be registered before the `isDesktopShell()` gate in `src/client/index.tsx`.
 */
export function mountLegacyGatewayUpgradePrompt(
  ctx: ClientContext,
  options: LegacyGatewayPromptOptions = {},
): void {
  const probeRole = options.probeRole ?? probeClientConfigRole
  const retryDelays = options.retryDelaysMs ?? CONNECTING_RETRY_DELAYS_MS

  ctx.effect(() => {
    let disposed = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let mountedStyle: Element | undefined
    let mountedDialog: DialogElementLike | undefined

    const unmountNodes = (): void => {
      if (mountedDialog !== undefined) {
        try {
          mountedDialog.remove()
        } catch {
        }
        mountedDialog = undefined
      }
      if (mountedStyle !== undefined) {
        try {
          mountedStyle.remove()
        } catch {
        }
        mountedStyle = undefined
      }
    }

    const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined)
    const sessionStore =
      options.sessionStore !== undefined
        ? options.sessionStore
        : typeof sessionStorage !== 'undefined'
          ? sessionStorage
          : null
    const localStore =
      options.localStore !== undefined
        ? options.localStore
        : typeof localStorage !== 'undefined'
          ? localStorage
          : null
    const fetchImpl: ((url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>) | undefined =
      options.fetchImpl ??
      (typeof fetch === 'function' ? (url, init) => fetch(url, init) : undefined)

    const isViaGateway = (): boolean => {
      if (options.isViaGateway !== undefined) return options.isViaGateway()
      return typeof document !== 'undefined' && document.documentElement?.hasAttribute?.('data-lan-device') === true
    }

    if (doc === undefined || fetchImpl === undefined || isViaGateway()) {
      return () => {
        disposed = true
      }
    }

    const showModalForView = (view: PeerStatusView): void => {
      if (disposed || mountedDialog !== undefined) return
      const consoleUrl = view.versionSync?.gatewayConsoleUrl ?? null
      const { sessionKey, permanentKey } = legacyDismissStorageKeys(consoleUrl)
      if (
        !shouldShowLegacyGatewayModal(view, {
          sessionDismissed: readStorageFlag(sessionStore, sessionKey),
          permanentDismissed: readStorageFlag(localStore, permanentKey),
        })
      ) {
        return
      }

      const dict = pickDict()
      const styleEl = doc.createElement('style')
      styleEl.dataset.zenRemote = 'legacy-gateway-modal-style'
      styleEl.textContent = MODAL_CSS
      doc.head.appendChild(styleEl)
      mountedStyle = styleEl

      const dialog = doc.createElement('dialog') as unknown as DialogElementLike
      dialog.className = 'zr-u-dialog'
      dialog.dataset.zenRemote = 'legacy-gateway-modal'

      const brand = doc.createElement('div')
      brand.className = 'zr-lgw-brand'
      brand.setAttribute?.('data-zen-remote', 'brand-header')
      const brandIcon = doc.createElement('span')
      brandIcon.className = 'zr-lgw-brand-icon'
      brandIcon.setAttribute?.('aria-hidden', 'true')
      brandIcon.innerHTML = BRAND_MARK_SVG
      const brandName = doc.createElement('span')
      brandName.className = 'zr-lgw-brand-name'
      brandName.textContent = 'Zen Remote'
      brand.appendChild?.(brandIcon)
      brand.appendChild?.(brandName)

      const title = doc.createElement('h3')
      title.textContent = dict['legacyGatewayModal.title'] ?? ''
      const body = doc.createElement('p')
      body.textContent = dict['legacyGatewayModal.body'] ?? ''
      const cmdLabel = doc.createElement('p')
      cmdLabel.textContent = dict['legacyGatewayModal.commandLabel'] ?? ''

      const cmdRow = doc.createElement('div')
      cmdRow.className = 'zr-lgw-cmd-row'
      const code = doc.createElement('code')
      code.textContent = UPGRADE_COMMAND
      const copyError = doc.createElement('p')
      copyError.className = 'zr-lgw-copy-error'
      copyError.setAttribute?.('role', 'alert')
      copyError.hidden = true
      const copyBtn = doc.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'zr-lgw-primary'
      const copyDefaultLabel = dict['legacyGatewayModal.copy'] ?? 'Copy'
      copyBtn.textContent = copyDefaultLabel
      let copyAttempt = 0
      copyBtn.addEventListener('click', () => {
        const attempt = ++copyAttempt
        copyError.hidden = true
        copyError.textContent = ''
        const isAttemptActive = (): boolean => !disposed && mountedDialog === dialog && copyAttempt === attempt
        void copyTextToClipboard(UPGRADE_COMMAND, { shouldContinue: isAttemptActive }).then((ok) => {
          if (!isAttemptActive()) return
          if (ok) {
            copyError.hidden = true
            copyError.textContent = ''
            copyBtn.textContent = dict['legacyGatewayModal.copied'] ?? 'Copied'
            return
          }
          copyBtn.textContent = copyDefaultLabel
          copyError.textContent = dict['legacyGatewayModal.copyFailed'] ?? 'Auto-copy blocked. Select and copy the command above manually.'
          copyError.hidden = false
          try {
            const selection = typeof window !== 'undefined' ? window.getSelection?.() : null
            const docWithRange = doc as unknown as { createRange?: Document['createRange'] }
            const createRange = typeof docWithRange.createRange === 'function'
              ? docWithRange.createRange.bind(docWithRange)
              : typeof document !== 'undefined' && typeof document.createRange === 'function'
                ? document.createRange.bind(document)
                : undefined
            if (selection && createRange !== undefined) {
              selection.removeAllRanges()
              const range = createRange()
              range.selectNodeContents(code)
              selection.addRange(range)
            }
          } catch {
            // Ignore selection errors in restricted WebViews.
          }
        })
      })
      cmdRow.appendChild?.(code)
      cmdRow.appendChild?.(copyBtn)

      const actions = doc.createElement('div')
      actions.className = 'zr-lgw-actions'

      const finish = (store: StorageLike | null, key: string): void => {
        writeStorageFlag(store, key)
        unmountNodes()
      }

      if (consoleUrl !== null) {
        const link = doc.createElement('a') as HTMLAnchorElement
        link.className = 'zr-lgw-link'
        link.href = consoleUrl
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
        link.textContent = dict['legacyGatewayModal.openConsole'] ?? 'Open console'
        actions.appendChild?.(link)
      }

      const remindBtn = doc.createElement('button')
      remindBtn.type = 'button'
      remindBtn.textContent = dict['legacyGatewayModal.remindLater'] ?? 'Later'
      remindBtn.addEventListener('click', () => finish(sessionStore, sessionKey))

      const neverBtn = doc.createElement('button')
      neverBtn.type = 'button'
      neverBtn.className = 'zr-lgw-subtle'
      neverBtn.textContent = dict['legacyGatewayModal.neverShow'] ?? 'Never'
      neverBtn.addEventListener('click', () => finish(localStore, permanentKey))

      actions.appendChild?.(remindBtn)
      actions.appendChild?.(neverBtn)

      dialog.appendChild?.(brand)
      dialog.appendChild?.(title)
      dialog.appendChild?.(body)
      dialog.appendChild?.(cmdLabel)
      dialog.appendChild?.(cmdRow)
      dialog.appendChild?.(copyError)
      dialog.appendChild?.(actions)

      dialog.addEventListener('cancel', (ev) => {
        ev.preventDefault?.()
        finish(sessionStore, sessionKey)
      })
      dialog.addEventListener('close', () => {
        unmountNodes()
      })

      doc.body.appendChild(dialog)
      mountedDialog = dialog
      if (typeof dialog.showModal === 'function') {
        dialog.showModal()
      } else {
        dialog.setAttribute('open', 'true')
      }
    }

    const pollOnce = async (retryIndex: number): Promise<void> => {
      if (disposed || isViaGateway()) return
      try {
        const res = await fetchImpl(CLIENT_PEER_STATUS_ROUTE)
        if (disposed || res.status === 403 || !res.ok) return
        const body = await res.json()
        if (disposed) return
        const view = derivePeerStatusView(body)
        if (view.gatewayState === 'connecting' && retryIndex < retryDelays.length) {
          const delay = retryDelays[retryIndex] ?? 3000
          retryTimer = setTimeout(() => {
            void pollOnce(retryIndex + 1)
          }, delay)
          return
        }
        showModalForView(view)
      } catch {
      }
    }

    void probeRole().then((role) => {
      if (disposed || role !== 'peer' || isViaGateway()) return
      void pollOnce(0)
    })

    return () => {
      disposed = true
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      unmountNodes()
    }
  }, 'dsh-zen-remote: legacy gateway prompt')
}
