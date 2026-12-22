/**
 * WCAG 2.2 Level A & AA accessibility contract tests for the gateway web console.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('WCAG 2.2 (1) Gateway Modal uses native <dialog> showModal(), Escape dismissal, and focus restoration', () => {
  const modal = read('src/web/components/Modal.tsx');
  assert.match(modal, /<dialog/);
  assert.match(modal, /showModal\(\)/);
  assert.match(modal, /aria-labelledby=\{titleId\}/);
  assert.match(modal, /previouslyFocused/);
  assert.match(modal, /\.focus\(\)/);
});

test('WCAG 2.2 (2) Gateway LiveRegion primitives stay mounted and announce errors/status', () => {
  const live = read('src/web/components/LiveRegion.tsx');
  assert.match(live, /export function FormError/);
  assert.match(live, /export function StatusNotice/);
  assert.match(live, /export function useAnnouncer/);
  assert.match(live, /role="alert"/);
  assert.match(live, /role="status"/);
  assert.match(live, /aria-live="polite"/);

  for (const file of [
    'src/web/components/LoginView.tsx',
    'src/web/components/AccountSettingsModal.tsx',
    'src/web/components/AdminGatewaySettings.tsx',
    'src/web/components/AdminUsersGroups.tsx',
    'src/web/components/AdminAdvancedSettings.tsx',
    'src/web/components/PwaMobileCard.tsx',
    'src/web/components/NetworkView.tsx',
  ]) {
    const src = read(file);
    assert.match(src, /FormError|StatusNotice|useAnnouncer|role="alert"|role="status"/, `${file} should announce dynamic status/errors`);
  }
});

test('WCAG 2.2 (3) AccessibleTable preserves table semantics across mobile card layout & landmarks/headings are valid', () => {
  const table = read('src/web/components/AccessibleTable.tsx');
  assert.match(table, /role="table"/);
  assert.match(table, /role="rowgroup"/);
  assert.match(table, /role="row"/);
  assert.match(table, /role="columnheader"/);
  assert.match(table, /role="cell"/);

  for (const file of [
    'src/web/components/NetworkView.tsx',
    'src/web/components/DeviceDetail.tsx',
    'src/web/components/AdminUsersGroups.tsx',
  ]) {
    const src = read(file);
    assert.match(src, /<AccessibleTable/, `${file} should use AccessibleTable`);
    assert.match(src, /data-label=/, `${file} should set data-label for mobile card headers`);
  }

  const networkView = read('src/web/components/NetworkView.tsx');
  assert.match(networkView, /className="row-trigger-btn/);
  assert.match(networkView, /<h1 className="[^"]*">/);
  const deviceDetail = read('src/web/components/DeviceDetail.tsx');
  assert.match(deviceDetail, /className="row-trigger-btn/);
  assert.match(deviceDetail, /<h1 className="detail-name">/);

  const app = read('src/web/App.tsx');
  assert.match(app, /<main id="main-content" className="app-content"/);
  const login = read('src/web/components/LoginView.tsx');
  assert.match(login, /<main className="login-view">/);
});

test('WCAG 2.2 (4, 7) Global CSS enforces >= 24px targets, AA contrast tokens, sr-only, and focus-visible', () => {
  const css = read('src/web/styles/global.css');
  assert.match(css, /--target-min:\s*24px/);
  assert.match(css, /\.sr-only\s*\{/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /forced-colors:\s*active/);
  assert.match(css, /--ink-3:\s*#636c79/);
  assert.match(css, /--ink-3:\s*#8d95a1/);
});

test('WCAG 2.2 (5) TopBar menus and LoginView tabs implement ARIA keyboard navigation', () => {
  const topBar = read('src/web/components/TopBar.tsx');
  assert.match(topBar, /aria-haspopup="menu"/);
  assert.match(topBar, /role="menu"/);
  assert.match(topBar, /role="menuitem"/);
  assert.match(topBar, /ArrowDown/);
  assert.match(topBar, /ArrowUp/);

  const login = read('src/web/components/LoginView.tsx');
  assert.match(login, /role="tablist"/);
  assert.match(login, /role="tab"/);
  assert.match(login, /role:\s*'tabpanel'/);
  assert.match(login, /aria-controls=/);
  assert.match(login, /ArrowLeft/);
  assert.match(login, /ArrowRight/);
});

test('WCAG 2.2 (6) Programmatic form associations and accessible control names in gateway console', () => {
  const formField = read('src/web/components/FormField.tsx');
  assert.match(formField, /aria-invalid/);
  assert.match(formField, /aria-describedby/);

  const login = read('src/web/components/LoginView.tsx');
  assert.match(login, /aria-label=\{props\.t\('auth\.passwordShow'\)\}/);
  assert.doesNotMatch(login, /aria-label=\{visible \? props\.t\('auth\.passwordHide'\)/);

  const adminGw = read('src/web/components/AdminGatewaySettings.tsx');
  assert.match(adminGw, /aria-label=\{t\('auth\.passwordShow'\)\}/);
  assert.doesNotMatch(adminGw, /aria-label=\{passwordVisible \? t\('auth\.passwordHide'\)/);

  const network = read('src/web/components/NetworkView.tsx');
  assert.match(network, /network\.partGatewayUrl/);
  assert.match(network, /network\.partNetworkId/);
  assert.match(network, /network\.partJoinPassphrase/);
  assert.match(network, /network\.partHeadlessCommand/);
});
