import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { LOCALES, translate } from '../dist/web/i18n/locales.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../src/web');
const require = createRequire(import.meta.url);

function loadTsxModule(relPath) {
  const absPath = path.join(WEB_DIR, relPath);
  const src = fs.readFileSync(absPath, 'utf8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', transpiled.outputText);
  fn(
    (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return require('react/jsx-runtime');
      return require(id);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

describe('Gateway Web A11y: FormField, accessible names, toggle states, and .sr-only', () => {
  test('FormField renders matching label[for], aria-invalid, role="alert", and merged aria-describedby for multiple hints + error', () => {
    const { FormField } = loadTsxModule('components/FormField.tsx');

    const html = renderToStaticMarkup(
      React.createElement(
        FormField,
        {
          id: 'admin-group-quota',
          label: 'Monthly Quota',
          hints: ['Hint one', 'Hint two'],
          error: 'Invalid quota value',
          describedBy: 'extra-desc',
        },
        (controlProps) => React.createElement('input', { ...controlProps, type: 'number', value: '0', readOnly: true }),
      ),
    );

    assert.match(html, /<label[^>]*for="admin-group-quota"[^>]*>Monthly Quota<\/label>/);
    assert.match(html, /<input[^>]*id="admin-group-quota"/);
    assert.match(html, /aria-invalid="true"/);
    assert.match(
      html,
      /aria-describedby="admin-group-quota-hint admin-group-quota-hint-1 admin-group-quota-error extra-desc"/,
    );
    assert.match(html, /<p[^>]*id="admin-group-quota-error"[^>]*role="alert"[^>]*>Invalid quota value<\/p>/);
    assert.match(html, /<p[^>]*id="admin-group-quota-hint"[^>]*>Hint one<\/p>/);
    assert.match(html, /<p[^>]*id="admin-group-quota-hint-1"[^>]*>Hint two<\/p>/);

    // Valid state with no hints/error omits aria-invalid and aria-describedby
    const validHtml = renderToStaticMarkup(
      React.createElement(
        FormField,
        {
          id: 'admin-group-code',
          label: 'Group Code',
        },
        (controlProps) => React.createElement('input', { ...controlProps, type: 'text', value: 'vip', readOnly: true }),
      ),
    );
    assert.doesNotMatch(validHtml, /aria-invalid=/);
    assert.doesNotMatch(validHtml, /aria-describedby=/);
  });

  test('LoginView and AdminGatewaySettings password toggles keep constant aria-label alongside aria-pressed', () => {
    const loginSrc = fs.readFileSync(path.join(WEB_DIR, 'components/LoginView.tsx'), 'utf8');
    assert.match(loginSrc, /aria-label=\{props\.t\('auth\.passwordShow'\)\}/);
    assert.match(loginSrc, /aria-pressed=\{visible\}/);
    assert.doesNotMatch(loginSrc, /aria-label=\{props\.t\(visible \? 'auth\.passwordHide'/);

    const adminGwSrc = fs.readFileSync(path.join(WEB_DIR, 'components/AdminGatewaySettings.tsx'), 'utf8');
    assert.match(adminGwSrc, /aria-label=\{t\('auth\.passwordShow'\)\}/);
    assert.match(adminGwSrc, /aria-pressed=\{passwordVisible\}/);
    assert.doesNotMatch(adminGwSrc, /aria-label=\{t\(passwordVisible \? 'auth\.passwordHide'/);
    assert.match(adminGwSrc, /<FormField[\s\S]*?id="admin-public-url"/);
    assert.match(adminGwSrc, /<FormField[\s\S]*?id="admin-default-group"/);
    assert.match(adminGwSrc, /<FormField[\s\S]*?id="admin-session-ttl"/);
    assert.match(adminGwSrc, /<FormField[\s\S]*?id="admin-smtp-password"/);
  });

  test('NetworkView uses FormField for max-peers/rtt-cap and assigns distinct contextual aria-label starting with common.copy to all 4 copy buttons', () => {
    const netSrc = fs.readFileSync(path.join(WEB_DIR, 'components/NetworkView.tsx'), 'utf8');
    assert.match(netSrc, /<FormField[\s\S]*?id="new-network-max-peers"/);
    assert.match(netSrc, /<FormField[\s\S]*?id="network-settings-max-peers"/);
    assert.match(netSrc, /<FormField[\s\S]*?id="network-settings-rtt-cap"/);

    // Verify all 4 invite copy buttons have distinct contextual aria-labels starting with t('common.copy')
    const copyAriaLabels = [...netSrc.matchAll(/aria-label=\{\`\$\{t\('common\.copy'\)\}[^`]+\`\}/g)].map((m) => m[0]);
    assert.equal(copyAriaLabels.length, 4, `expected 4 contextual copy aria-labels, found ${copyAriaLabels.length}`);
    assert.equal(new Set(copyAriaLabels).size, 4, 'all 4 invite copy aria-labels must be unique');
  });

  test('AdminUsersGroups and AdminAdvancedSettings wire FormField hints, distinct quota unit label, and .sr-only user count unit', () => {
    const usersSrc = fs.readFileSync(path.join(WEB_DIR, 'components/AdminUsersGroups.tsx'), 'utf8');
    assert.match(usersSrc, /<FormField[\s\S]*?id="admin-user-expiry"/);
    assert.match(usersSrc, /<FormField[\s\S]*?id="admin-edit-expiry"/);
    assert.match(usersSrc, /<FormField[\s\S]*?id="admin-group-code"/);
    assert.match(usersSrc, /<FormField[\s\S]*?id="admin-group-quota"/);
    assert.match(usersSrc, /aria-label=\{t\('admin\.monthlyQuotaUnit'\)\}/);
    assert.match(usersSrc, /<span className="sr-only">\s*\{t\('admin\.groupUsersUnit'\)\}<\/span>/);

    const advSrc = fs.readFileSync(path.join(WEB_DIR, 'components/AdminAdvancedSettings.tsx'), 'utf8');
    assert.match(advSrc, /<FormField[\s\S]*?id=\{inputId\}[\s\S]*?hint=\{/);

    // Locale keys exist in both ZH and EN
    for (const key of ['admin.monthlyQuotaUnit', 'admin.groupUsersUnit']) {
      assert.ok(LOCALES.zh[key] && LOCALES.zh[key].trim().length > 0, `missing zh locale key ${key}`);
      assert.ok(LOCALES.en[key] && LOCALES.en[key].trim().length > 0, `missing en locale key ${key}`);
      assert.equal(translate('en', key), LOCALES.en[key]);
    }
  });

  test('global.css defines .sr-only with top: 0 and left: 0 to avoid horizontal overflow', () => {
    const css = fs.readFileSync(path.join(WEB_DIR, 'styles/global.css'), 'utf8');
    const match = css.match(/\.sr-only\s*\{([^}]+)\}/);
    assert.ok(match, 'expected .sr-only rule in global.css');
    const body = match[1];
    assert.match(body, /position:\s*absolute;/);
    assert.match(body, /top:\s*0;/);
    assert.match(body, /left:\s*0;/);
    assert.match(body, /overflow:\s*hidden;/);
  });

  test('global.css keeps .switch at fixed 36x20px without shrinking and allows .setting-row text to wrap cleanly', () => {
    const css = fs.readFileSync(path.join(WEB_DIR, 'styles/global.css'), 'utf8');

    const switchMatch = css.match(/\.switch\s*\{([^}]+)\}/);
    assert.ok(switchMatch, 'expected .switch rule in global.css');
    assert.match(switchMatch[1], /flex-shrink:\s*0;/);
    assert.match(switchMatch[1], /width:\s*36px;/);
    assert.match(switchMatch[1], /height:\s*20px;/);

    const rowMatch = css.match(/\.setting-row\s*\{([^}]+)\}/);
    assert.ok(rowMatch, 'expected .setting-row rule in global.css');
    assert.match(rowMatch[1], /gap:\s*\d+px;/);

    const firstChildMatch = css.match(/\.setting-row\s*>\s*:first-child\s*\{([^}]+)\}/);
    assert.ok(firstChildMatch, 'expected .setting-row > :first-child rule in global.css');
    assert.match(firstChildMatch[1], /min-width:\s*0;/);
    assert.match(firstChildMatch[1], /overflow-wrap:\s*anywhere;/);
  });

  test('OneTimeSecret focuses its step heading on mount and Modal recovers focus on in-place step transitions', () => {
    const usersSrc = fs.readFileSync(path.join(WEB_DIR, 'components/AdminUsersGroups.tsx'), 'utf8');
    const oneTimeStart = usersSrc.indexOf('export function OneTimeSecret(');
    assert.ok(oneTimeStart >= 0, 'expected OneTimeSecret in AdminUsersGroups.tsx');
    const oneTimeEnd = usersSrc.indexOf('function CreateUserModal(', oneTimeStart);
    assert.ok(oneTimeEnd > oneTimeStart, 'expected CreateUserModal after OneTimeSecret');
    const oneTimeSrc = usersSrc.slice(oneTimeStart, oneTimeEnd);

    assert.match(oneTimeSrc, /const headingRef = useRef<HTMLHeadingElement \| null>\(null\);/);
    assert.match(oneTimeSrc, /headingRef\.current\?\.focus\(\);/);
    assert.match(oneTimeSrc, /<h3[^>]*ref=\{headingRef\}[^>]*tabIndex=\{-1\}[^>]*className="section-title"/);

    const modalSrc = fs.readFileSync(path.join(WEB_DIR, 'components/Modal.tsx'), 'utf8');
    const dialogOpenTag = modalSrc.match(/<dialog\b[\s\S]*?>/);
    assert.ok(dialogOpenTag, 'expected <dialog> tag in Modal.tsx');
    assert.doesNotMatch(dialogOpenTag[0], /tabIndex=/);
    assert.match(modalSrc, /<h2[\s\S]*tabIndex=\{-1\}/);
    assert.match(
      modalSrc,
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?if\s*\(dialog === null \|\| !dialog\.open\)\s*return;[\s\S]*?!dialog\.contains\(active\)[\s\S]*?titleRef\.current\?\.focus\(\);[\s\S]*?\},\s*\[children\]\);/,
    );
  });

  test('EditUserModal binds account switch to positive label and reactive active/disabled status', () => {
    const usersSrc = fs.readFileSync(path.join(WEB_DIR, 'components/AdminUsersGroups.tsx'), 'utf8');
    assert.match(usersSrc, /id="admin-edit-active-label">\{t\('admin\.accountActive'\)\}<\/span>/);
    assert.match(usersSrc, /id="admin-edit-active-status"[\s\S]*?\{active \? t\('admin\.activeTag'\) : t\('admin\.disabledTag'\)\}/);
    assert.match(usersSrc, /aria-labelledby="admin-edit-active-label"/);
    assert.match(usersSrc, /aria-describedby="admin-edit-active-status"/);
    assert.doesNotMatch(usersSrc, /user\.active \? t\('admin\.disable'\) : t\('admin\.enable'\)/);

    for (const key of ['admin.accountActive', 'admin.activeTag', 'admin.disabledTag']) {
      assert.ok(LOCALES.zh[key] && LOCALES.zh[key].trim().length > 0, `missing zh locale key ${key}`);
      assert.ok(LOCALES.en[key] && LOCALES.en[key].trim().length > 0, `missing en locale key ${key}`);
    }
  });

  test('NetworkSettingsModal and NewNetworkModal wire FormField inline errors and persistent FormError', () => {
    const netSrc = fs.readFileSync(path.join(WEB_DIR, 'components/NetworkView.tsx'), 'utf8');
    assert.match(netSrc, /<FormField[\s\S]*?id="network-settings-name"[\s\S]*?error=\{nameError\}[\s\S]*?invalid=\{nameError !== undefined\}/);
    assert.match(netSrc, /<FormField[\s\S]*?id="network-settings-max-peers"[\s\S]*?error=\{maxPeersError\}[\s\S]*?invalid=\{maxPeersError !== undefined\}/);
    assert.match(netSrc, /<FormField[\s\S]*?id="network-settings-rtt-cap"[\s\S]*?error=\{rttCapError\}[\s\S]*?invalid=\{rttCapError !== undefined\}/);
    assert.match(netSrc, /<FormField[\s\S]*?id="new-network-name"[\s\S]*?error=\{nameError\}[\s\S]*?invalid=\{nameError !== undefined\}/);
    assert.match(netSrc, /<FormField[\s\S]*?id="new-network-max-peers"[\s\S]*?error=\{maxPeersError\}[\s\S]*?invalid=\{maxPeersError !== undefined\}/);
    assert.match(netSrc, /<FormError>\{actionErrorKey !== null \? t\(actionErrorKey\) : null\}<\/FormError>/);
    assert.match(netSrc, /<FormError>\{submitErrorKey !== null \? t\(submitErrorKey\) : null\}<\/FormError>/);
    assert.doesNotMatch(netSrc, /error=\{!maxPeersValid \? t\('error\.peerLimitByGroup'\)/);

    for (const key of [
      'network.errorNameRequired',
      'network.errorNameTooLong',
      'network.errorMaxPeersRange',
      'network.errorMaxPeersAboveCap',
      'network.errorDirectRttRequired',
      'network.errorDirectRttRange',
    ]) {
      assert.ok(LOCALES.zh[key] && LOCALES.zh[key].trim().length > 0, `missing zh locale key ${key}`);
      assert.ok(LOCALES.en[key] && LOCALES.en[key].trim().length > 0, `missing en locale key ${key}`);
    }
  });

  test('App renders global toast with popover="manual" top-layer sync and global.css resets .toast[popover] defaults', () => {
    const appSrc = fs.readFileSync(path.join(WEB_DIR, 'App.tsx'), 'utf8');
    assert.match(appSrc, /<div ref=\{toastRef\} className="toast" popover="manual" role="status" aria-live="polite">/);
    assert.match(appSrc, /typeof el\.showPopover === 'function' && typeof el\.hidePopover === 'function'/);
    assert.match(appSrc, /el\.hidePopover\(\);[\s\S]*?el\.showPopover\(\);/);

    const css = fs.readFileSync(path.join(WEB_DIR, 'styles/global.css'), 'utf8');
    const popoverRule = css.match(/\.toast\[popover\]\s*\{([^}]+)\}/);
    assert.ok(popoverRule, 'expected .toast[popover] rule in global.css');
    assert.match(popoverRule[1], /inset:\s*auto auto 24px 50%;/);
    assert.match(popoverRule[1], /margin:\s*0;/);
    assert.match(popoverRule[1], /border:\s*1px solid var\(--line-strong\);/);
    assert.match(popoverRule[1], /background:\s*var\(--surface\);/);
  });
});
