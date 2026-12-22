import type {
  HTMLAttributes,
  MouseEvent as ReactMouseEvent,
  TableHTMLAttributes,
  TdHTMLAttributes,
  ThHTMLAttributes,
} from 'react';

export const ACCESSIBLE_TABLE_ROLES = {
  table: 'table',
  rowgroup: 'rowgroup',
  row: 'row',
  columnheader: 'columnheader',
  cell: 'cell',
} as const;

export function AccessibleTable(props: TableHTMLAttributes<HTMLTableElement>) {
  return <table role={ACCESSIBLE_TABLE_ROLES.table} {...props} />;
}

export function AccessibleThead(props: HTMLAttributes<HTMLTableSectionElement>) {
  return <thead role={ACCESSIBLE_TABLE_ROLES.rowgroup} {...props} />;
}

export function AccessibleTbody(props: HTMLAttributes<HTMLTableSectionElement>) {
  return <tbody role={ACCESSIBLE_TABLE_ROLES.rowgroup} {...props} />;
}

export function AccessibleTr(props: HTMLAttributes<HTMLTableRowElement>) {
  return <tr role={ACCESSIBLE_TABLE_ROLES.row} {...props} />;
}

export function AccessibleTh(props: ThHTMLAttributes<HTMLTableCellElement>) {
  return <th role={ACCESSIBLE_TABLE_ROLES.columnheader} {...props} />;
}

export function AccessibleTd(props: TdHTMLAttributes<HTMLTableCellElement>) {
  return <td role={ACCESSIBLE_TABLE_ROLES.cell} {...props} />;
}

/**
 * Delegates pointer clicks anywhere on a device row to the row's activation
 * callback without attaching interactive handlers to <tr> or using a
 * stretched ::after overlay that can escape table bounds in Safari.
 */
export function handleTableRowPointerClick(
  event: Pick<ReactMouseEvent<HTMLTableSectionElement>, 'target'>,
  onActivate: (deviceId: string) => void,
  getSelectionText?: () => string,
): void {
  const target = event.target;
  if (target === null || typeof (target as Element).closest !== 'function') return;
  const element = target as Element;
  if (element.closest('button, a, input, select, textarea') !== null) return;
  const selected =
    getSelectionText !== undefined
      ? getSelectionText()
      : typeof window !== 'undefined'
        ? (window.getSelection()?.toString() ?? '')
        : '';
  if (selected.length > 0) return;
  const row = element.closest('tr[data-device-id]');
  const deviceId = row?.getAttribute('data-device-id');
  if (deviceId) onActivate(deviceId);
}
