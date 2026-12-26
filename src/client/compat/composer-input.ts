export const COMPOSER_INPUT_SELECTOR = '[data-composer-input]'

export function findComposerField(node: unknown, containerSelector?: string): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null
  if (containerSelector !== undefined && node.closest(containerSelector) === null) return null
  return node.closest<HTMLElement>(COMPOSER_INPUT_SELECTOR)
}

export function findComposerInput(root: ParentNode = document): HTMLElement | null {
  return root.querySelector<HTMLElement>(COMPOSER_INPUT_SELECTOR)
}
