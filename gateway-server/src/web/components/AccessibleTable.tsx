/**
 * Lightweight stateless ARIA table primitives that preserve explicit table,
 * rowgroup, row, columnheader, and cell semantics even when responsive CSS
 * switches table elements to block or grid card layouts on narrow viewports.
 */

import type { ComponentPropsWithoutRef, ReactNode } from 'react';

export function AccessibleTable(props: ComponentPropsWithoutRef<'table'>): ReactNode {
  return <table role="table" {...props} />;
}

export function AccessibleThead(props: ComponentPropsWithoutRef<'thead'>): ReactNode {
  return <thead role="rowgroup" {...props} />;
}

export function AccessibleTbody(props: ComponentPropsWithoutRef<'tbody'>): ReactNode {
  return <tbody role="rowgroup" {...props} />;
}

export function AccessibleTr(props: ComponentPropsWithoutRef<'tr'>): ReactNode {
  return <tr role="row" {...props} />;
}

export function AccessibleTh(props: ComponentPropsWithoutRef<'th'>): ReactNode {
  return <th role="columnheader" {...props} />;
}

export function AccessibleTd(props: ComponentPropsWithoutRef<'td'>): ReactNode {
  return <td role="cell" {...props} />;
}
