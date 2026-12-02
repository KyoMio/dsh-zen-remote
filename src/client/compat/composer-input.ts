/**
 * Single source of truth for locating the composer's editing element across
 * legacy <textarea> hosts and DSH >= 0.1.5 Lexical [data-composer-input] hosts.
 */
export const COMPOSER_INPUT_SELECTOR = ':is(textarea, [data-composer-input])'

export function findComposerField(node: unknown, containerSelector?: string): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null
  if (containerSelector !== undefined && node.closest(containerSelector) === null) return null
  const editable = node.closest<HTMLElement>('[data-composer-input]')
  if (editable !== null) return editable
  return node.tagName === 'TEXTAREA' ? node : null
}

export function findComposerInput(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR)
}
