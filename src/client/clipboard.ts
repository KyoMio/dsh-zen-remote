/**
 * Browser clipboard helper with non-secure-context (plain HTTP) and
 * `<dialog>.showModal()` fallback.
 *
 * `navigator.clipboard` is `undefined` on `http://<lan-ip>:<port>` and blocked
 * when `isSecureContext === false`. When `<dialog>.showModal()` is open,
 * `document.body` becomes inert so the fallback `<textarea>` must mount inside
 * the active/topmost `dialog[open]` container before focusing and copying.
 */
interface CopyContainerLike {
  appendChild(node: unknown): unknown
  removeChild(node: unknown): unknown
}

interface CopyTextareaLike {
  value: string
  readOnly: boolean
  style: {
    position: string
    top: string
    left: string
    opacity: string
    pointerEvents: string
  }
  setAttribute(name: string, value: string): void
  focus(options?: { preventScroll?: boolean }): void
  select(): void
  setSelectionRange?(start: number, end: number): void
}

interface CopyDocumentLike {
  body?: CopyContainerLike | null | undefined
  activeElement?: {
    focus?: ((options?: { preventScroll?: boolean }) => void) | undefined
    closest?: ((selector: string) => CopyContainerLike | null) | undefined
  } | null | undefined
  querySelectorAll?: ((selector: string) => ArrayLike<CopyContainerLike>) | undefined
  createElement(tag: 'textarea'): CopyTextareaLike
  execCommand?(command: 'copy'): boolean
}

interface CopyClipboardOptions {
  /**
   * Optional validity check invoked before attempting clipboard writes or the
   * `execCommand('copy')` fallback after an async `navigator.clipboard.writeText`
   * rejection. Returning `false` aborts without touching the DOM or clipboard.
   */
  shouldContinue?: (() => boolean) | undefined
  isSecureContext?: boolean | undefined
  navigator?: {
    clipboard?: {
      writeText?: ((text: string) => Promise<void>) | undefined
    } | undefined
  } | undefined
  document?: CopyDocumentLike | undefined
}

function resolveCopyContainer(doc: CopyDocumentLike): CopyContainerLike | null {
  try {
    const fromActive = doc.activeElement?.closest?.('dialog[open]') ?? null
    if (fromActive !== null) return fromActive
  } catch {
  }
  try {
    if (typeof doc.querySelectorAll === 'function') {
      const openDialogs = doc.querySelectorAll('dialog[open]')
      if (openDialogs.length > 0) {
        return openDialogs[openDialogs.length - 1] ?? null
      }
    }
  } catch {
  }
  return doc.body ?? null
}

export async function copyTextToClipboard(
  text: string,
  options?: CopyClipboardOptions,
): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false
  const shouldContinue = options?.shouldContinue
  if (shouldContinue !== undefined && !shouldContinue()) return false

  const globalEnv = globalThis as unknown as CopyClipboardOptions
  const isSecureContext = options !== undefined && 'isSecureContext' in options
    ? options.isSecureContext
    : globalEnv.isSecureContext
  const nav = options !== undefined && 'navigator' in options
    ? options.navigator
    : globalEnv.navigator
  const doc = options !== undefined && 'document' in options
    ? options.document
    : globalEnv.document

  const clipboard = isSecureContext === false ? undefined : nav?.clipboard
  if (clipboard !== undefined && clipboard !== null && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText.call(clipboard, text)
      return true
    } catch {
    }
  }

  if (shouldContinue !== undefined && !shouldContinue()) return false

  if (
    doc === undefined
    || doc === null
    || typeof doc.createElement !== 'function'
    || typeof doc.execCommand !== 'function'
  ) {
    return false
  }

  const container = resolveCopyContainer(doc)
  if (container === null) return false

  const previousActive = doc.activeElement ?? null
  let textarea: CopyTextareaLike | null = null
  try {
    textarea = doc.createElement('textarea')
    textarea.value = text
    textarea.readOnly = true
    textarea.setAttribute('readonly', '')
    textarea.setAttribute('aria-hidden', 'true')
    textarea.style.position = 'fixed'
    textarea.style.top = '0'
    textarea.style.left = '0'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    container.appendChild(textarea)
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange?.(0, text.length)
    return doc.execCommand('copy') === true
  } catch {
    return false
  } finally {
    if (textarea !== null) {
      try {
        container.removeChild(textarea)
      } catch {
      }
    }
    try {
      previousActive?.focus?.({ preventScroll: true })
    } catch {
    }
  }
}
