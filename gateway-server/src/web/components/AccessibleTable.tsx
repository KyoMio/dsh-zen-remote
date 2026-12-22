/** Pointer event fields the row delegate reads; structural so `tsconfig.json` needs no DOM lib. */
export interface RowPointerEvent {
  readonly target: unknown;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly defaultPrevented?: boolean;
  readonly button?: number;
}

interface RowQueryElement {
  getAttribute(name: string): string | null;
}

interface ClosestTarget {
  closest(selector: string): RowQueryElement | null;
}

interface SelectionHost {
  getSelection?: () => { toString(): string } | null;
}

function defaultSelectionText(): string {
  const host = globalThis as unknown as SelectionHost & { window?: SelectionHost };
  const source = typeof host.getSelection === 'function' ? host : host.window;
  if (source === undefined || typeof source.getSelection !== 'function') return '';
  return source.getSelection()?.toString() ?? '';
}

/**
 * Delegates pointer clicks anywhere on a device row to the row's activation
 * callback without attaching interactive handlers to <tr> or using a
 * stretched ::after overlay that can escape table bounds in Safari.
 *
 * 表格语义直接写在原生 <table>/<thead>/<tbody>/<tr>/<th>/<td> 上（响应式
 * display: block/grid 下 Safari/WebKit 会丢表格语义，需显式 role），本文件
 * 只留这个委托工具。
 */
export function handleTableRowPointerClick(
  event: RowPointerEvent,
  onActivate: (deviceId: string) => void,
  getSelectionText?: () => string,
): void {
  if (
    event.defaultPrevented ||
    (event.button !== undefined && event.button !== 0) ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  const target = event.target;
  if (target === null || target === undefined || typeof (target as Partial<ClosestTarget>).closest !== 'function') return;
  const element = target as ClosestTarget;
  if (element.closest('button, a, input, select, textarea') !== null) return;
  const selected = getSelectionText !== undefined ? getSelectionText() : defaultSelectionText();
  if (selected.length > 0) return;
  const row = element.closest('tr[data-device-id]');
  const deviceId = row?.getAttribute('data-device-id');
  if (deviceId) onActivate(deviceId);
}
