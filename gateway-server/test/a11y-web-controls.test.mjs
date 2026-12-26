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

  test('EditUserModal runtime switch semantics: positive label, reactive status, aria-checked, and PATCH payload', async () => {
    const jsxRuntime = {
      jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
      jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
      Fragment: Symbol('Fragment'),
    };
    const slotMap = new Map();
    let activeHooks = null;
    let pendingEffects = [];
    let idSeq = 0;

    const getHooks = (key) => {
      let h = slotMap.get(key);
      if (!h) {
        const slots = [];
        let cursor = 0;
        h = {
          begin() { cursor = 0; },
          useState(init) {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = typeof init === 'function' ? init() : init;
            return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
          },
          useRef(init) {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = { current: init };
            return slots[i];
          },
          useCallback(fn) { cursor += 1; return fn; },
          useMemo(fn) { cursor += 1; return fn(); },
          useId() {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = `:id${idSeq++}:`;
            return slots[i];
          },
          useEffect(fn, deps) {
            const i = cursor++;
            const prev = slots[i];
            if (
              prev !== undefined
              && prev.deps !== undefined
              && deps !== undefined
              && prev.deps.length === deps.length
              && deps.every((v, idx) => Object.is(v, prev.deps[idx]))
            ) return;
            const prevCleanup = prev?.cleanup;
            slots[i] = { deps, cleanup: undefined };
            pendingEffects.push(() => {
              if (typeof prevCleanup === 'function') prevCleanup();
              const nextCleanup = fn();
              slots[i].cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
            });
          },
        };
        slotMap.set(key, h);
      }
      return h;
    };

    const hookReact = {
      useState: (init) => activeHooks.useState(init),
      useRef: (init) => activeHooks.useRef(init),
      useCallback: (fn, deps) => activeHooks.useCallback(fn, deps),
      useMemo: (fn, deps) => activeHooks.useMemo(fn, deps),
      useId: () => activeHooks.useId(),
      useEffect: (fn, deps) => activeHooks.useEffect(fn, deps),
    };

    const loadWithHooks = (relPath, overrides = {}) => {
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
          if (id === 'react') return hookReact;
          if (id === 'react/jsx-runtime') return jsxRuntime;
          if (Object.hasOwn(overrides, id)) return overrides[id];
          return require(id);
        },
        mod,
        mod.exports,
      );
      return mod.exports;
    };

    const expand = (node, p = 'root') => {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${p}[${idx}]`));
      if (typeof node.type === 'function') {
        const key = `${p}:${node.type.name || 'anon'}:${node.key ?? ''}`;
        const h = getHooks(key);
        const prev = activeHooks;
        activeHooks = h;
        h.begin();
        const out = node.type(node.props);
        activeHooks = prev;
        return expand(out, key);
      }
      if (node.props && node.props.children !== undefined) {
        return { ...node, props: { ...node.props, children: expand(node.props.children, `${p}.c`) } };
      }
      return node;
    };

    const collect = (node, pred, out = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return out;
      if (Array.isArray(node)) {
        for (const c of node) collect(c, pred, out);
        return out;
      }
      if (pred(node)) out.push(node);
      if (node.props?.children !== undefined) collect(node.props.children, pred, out);
      return out;
    };

    const textOf = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(textOf).join('');
      if (typeof node === 'object') return textOf(node.props?.children);
      return '';
    };

    const formatMod = await import('../dist/web/format.js');
    const storeMod = await import('../dist/web/store/console-store.js');
    const clipboardMod = await import('../dist/web/clipboard.js');
    const formFieldMod = loadWithHooks('components/FormField.tsx');
    const liveRegionMod = loadWithHooks('components/LiveRegion.tsx');
    const modalStub = {
      Modal: ({ title, children }) => jsxRuntime.jsx('dialog', { 'data-title': title, children }),
    };

    const { EditUserModal } = loadWithHooks('components/AdminUsersGroups.tsx', {
      '../clipboard': clipboardMod,
      '../format': formatMod,
      '../i18n/locales': { LOCALES, translate },
      '../store/console-store': storeMod,
      './AdminView': { adminErrorToKey: () => 'error.generic', readLocale: () => 'zh' },
      './FormField': formFieldMod,
      './Icons': new Proxy({}, { get: () => () => null }),
      './LiveRegion': liveRegionMod,
      './LoginView': { PasswordField: () => null },
      './Modal': modalStub,
    });

    const t = (key, vars) => translate('zh', key, vars);
    const groups = [{ id: 'g1', code: 'default', name: 'Default', isDefault: true }];

    // Case 1: active user -> toggle off -> submit must PATCH { active: false }
    {
      slotMap.clear();
      pendingEffects = [];
      const patchCalls = [];
      let saved = 0;
      const client = {
        async updateAdminUser(userId, patch) {
          patchCalls.push({ userId, patch });
        },
      };
      const props = {
        t,
        client,
        groups,
        user: {
          id: 'u-active',
          email: 'alice@example.com',
          role: 'user',
          active: true,
          groupId: 'g1',
          groupName: 'Default',
          groupExpiresAt: null,
        },
        isSelf: false,
        onClose() {},
        onSaved() { saved += 1; },
      };

      let tree = expand(jsxRuntime.jsx(EditUserModal, props));
      const labelEl = collect(tree, (n) => n.props?.id === 'admin-edit-active-label')[0];
      const statusEl = collect(tree, (n) => n.props?.id === 'admin-edit-active-status')[0];
      const switchBtn = collect(tree, (n) => n.type === 'button' && n.props?.role === 'switch')[0];

      assert.ok(labelEl && statusEl && switchBtn);
      assert.equal(textOf(labelEl), t('admin.accountActive'));
      assert.equal(textOf(statusEl), t('admin.activeTag'));
      assert.equal(switchBtn.props['aria-checked'], true);
      assert.equal(switchBtn.props['aria-labelledby'], 'admin-edit-active-label');
      assert.equal(switchBtn.props['aria-describedby'], 'admin-edit-active-status');

      // Toggle off
      switchBtn.props.onClick();
      tree = expand(jsxRuntime.jsx(EditUserModal, props));
      const toggledSwitch = collect(tree, (n) => n.type === 'button' && n.props?.role === 'switch')[0];
      const toggledStatus = collect(tree, (n) => n.props?.id === 'admin-edit-active-status')[0];
      assert.equal(toggledSwitch.props['aria-checked'], false);
      assert.equal(textOf(toggledStatus), t('admin.disabledTag'));

      // Submit form and verify PATCH payload sends active: false
      const form = collect(tree, (n) => n.type === 'form')[0];
      assert.ok(form);
      form.props.onSubmit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(patchCalls, [{ userId: 'u-active', patch: { active: false } }]);
      assert.equal(saved, 1);
    }

    // Case 2: disabled user -> toggle on -> submit must PATCH { active: true }
    {
      slotMap.clear();
      pendingEffects = [];
      const patchCalls = [];
      const client = {
        async updateAdminUser(userId, patch) {
          patchCalls.push({ userId, patch });
        },
      };
      const props = {
        t,
        client,
        groups,
        user: {
          id: 'u-disabled',
          email: 'bob@example.com',
          role: 'user',
          active: false,
          groupId: 'g1',
          groupName: 'Default',
          groupExpiresAt: null,
        },
        isSelf: false,
        onClose() {},
        onSaved() {},
      };

      let tree = expand(jsxRuntime.jsx(EditUserModal, props));
      const switchBtn = collect(tree, (n) => n.type === 'button' && n.props?.role === 'switch')[0];
      const statusEl = collect(tree, (n) => n.props?.id === 'admin-edit-active-status')[0];
      assert.equal(switchBtn.props['aria-checked'], false);
      assert.equal(textOf(statusEl), t('admin.disabledTag'));

      switchBtn.props.onClick();
      tree = expand(jsxRuntime.jsx(EditUserModal, props));
      const toggledSwitch = collect(tree, (n) => n.type === 'button' && n.props?.role === 'switch')[0];
      const toggledStatus = collect(tree, (n) => n.props?.id === 'admin-edit-active-status')[0];
      assert.equal(toggledSwitch.props['aria-checked'], true);
      assert.equal(textOf(toggledStatus), t('admin.activeTag'));

      const form = collect(tree, (n) => n.type === 'form')[0];
      form.props.onSubmit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(patchCalls, [{ userId: 'u-disabled', patch: { active: true } }]);
    }

    for (const key of ['admin.accountActive', 'admin.activeTag', 'admin.disabledTag']) {
      assert.ok(LOCALES.zh[key] && LOCALES.zh[key].trim().length > 0, `missing zh locale key ${key}`);
      assert.ok(LOCALES.en[key] && LOCALES.en[key].trim().length > 0, `missing en locale key ${key}`);
    }
  });

  test('NetworkSettingsModal and NewNetworkModal runtime ARIA field errors, persistent FormError, and in-modal StatusNotice replay', async () => {
    const jsxRuntime = {
      jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
      jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
      Fragment: Symbol('Fragment'),
    };
    const slotMap = new Map();
    let activeHooks = null;
    let pendingEffects = [];
    let idSeq = 0;

    const getHooks = (key) => {
      let h = slotMap.get(key);
      if (!h) {
        const slots = [];
        let cursor = 0;
        h = {
          begin() { cursor = 0; },
          useState(init) {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = typeof init === 'function' ? init() : init;
            return [slots[i], (next) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
          },
          useRef(init) {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = { current: init };
            return slots[i];
          },
          useCallback(fn) { cursor += 1; return fn; },
          useMemo(fn) { cursor += 1; return fn(); },
          useId() {
            const i = cursor++;
            if (slots[i] === undefined) slots[i] = `:id${idSeq++}:`;
            return slots[i];
          },
          useEffect(fn, deps) {
            const i = cursor++;
            const prev = slots[i];
            if (
              prev !== undefined
              && prev.deps !== undefined
              && deps !== undefined
              && prev.deps.length === deps.length
              && deps.every((v, idx) => Object.is(v, prev.deps[idx]))
            ) return;
            const prevCleanup = prev?.cleanup;
            slots[i] = { deps, cleanup: undefined };
            pendingEffects.push(() => {
              if (typeof prevCleanup === 'function') prevCleanup();
              const nextCleanup = fn();
              slots[i].cleanup = typeof nextCleanup === 'function' ? nextCleanup : undefined;
            });
          },
        };
        slotMap.set(key, h);
      }
      return h;
    };

    const flushEffects = () => {
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const fn of toRun) fn();
    };

    const hookReact = {
      useState: (init) => activeHooks.useState(init),
      useRef: (init) => activeHooks.useRef(init),
      useCallback: (fn, deps) => activeHooks.useCallback(fn, deps),
      useMemo: (fn, deps) => activeHooks.useMemo(fn, deps),
      useId: () => activeHooks.useId(),
      useEffect: (fn, deps) => activeHooks.useEffect(fn, deps),
    };

    const loadWithHooks = (relPath, overrides = {}) => {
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
          if (id === 'react') return hookReact;
          if (id === 'react/jsx-runtime') return jsxRuntime;
          if (Object.hasOwn(overrides, id)) return overrides[id];
          return require(id);
        },
        mod,
        mod.exports,
      );
      return mod.exports;
    };

    const expand = (node, p = 'root') => {
      if (node === null || node === undefined || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${p}[${idx}]`));
      if (typeof node.type === 'function') {
        const key = `${p}:${node.type.name || 'anon'}:${node.key ?? ''}`;
        const h = getHooks(key);
        const prev = activeHooks;
        activeHooks = h;
        h.begin();
        const out = node.type(node.props);
        activeHooks = prev;
        return expand(out, key);
      }
      if (node.props && node.props.children !== undefined) {
        return { ...node, props: { ...node.props, children: expand(node.props.children, `${p}.c`) } };
      }
      return node;
    };

    const collect = (node, pred, out = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return out;
      if (Array.isArray(node)) {
        for (const c of node) collect(c, pred, out);
        return out;
      }
      if (pred(node)) out.push(node);
      if (node.props?.children !== undefined) collect(node.props.children, pred, out);
      return out;
    };

    const textOf = (node) => {
      if (node === null || node === undefined || typeof node === 'boolean') return '';
      if (typeof node === 'string' || typeof node === 'number') return String(node);
      if (Array.isArray(node)) return node.map(textOf).join('');
      if (typeof node === 'object') return textOf(node.props?.children);
      return '';
    };

    const formatMod = await import('../dist/web/format.js');
    const storeMod = await import('../dist/web/store/console-store.js');
    const formFieldMod = loadWithHooks('components/FormField.tsx');
    const liveRegionMod = loadWithHooks('components/LiveRegion.tsx');
    const modalStub = {
      Modal: ({ title, children }) => jsxRuntime.jsx('dialog', { 'data-title': title, children }),
    };

    const { NetworkSettingsModal, NewNetworkModal } = loadWithHooks('components/NetworkView.tsx', {
      '../format': formatMod,
      '../i18n/locales': { LOCALES, LOCALE_STORAGE_KEY: 'k', resolveLocale: () => 'zh', translate },
      '../qr-svg': { encodeQrSvgDataUrl: () => '' },
      '../store/console-store': storeMod,
      './AccessibleTable': { handleTableRowPointerClick: () => {} },
      './DeviceDetail': { DeviceDetail: () => null },
      './FormField': formFieldMod,
      './Icons': new Proxy({}, { get: () => () => null }),
      './LiveRegion': liveRegionMod,
      './Modal': modalStub,
      './PwaMobileCard': { PwaMobileCard: () => null },
    });

    const t = (key, vars) => translate('zh', key, vars);

    // 1. NetworkSettingsModal runtime validation & in-modal StatusNotice replay
    {
      slotMap.clear();
      pendingEffects = [];
      let rotateResult = null;
      const ui = {
        dialog: 'network-settings',
        confirmTarget: 'rotate-key',
        draftNetworkName: '',
        networkSwitcherOpen: false,
        accountMenuOpen: false,
      };
      const props = {
        t,
        network: {
          id: 'n1',
          name: 'Home',
          maxPeers: 8,
          peerDirectMaxRttMs: 300,
          admissionMode: 'both',
          joinKey: 'abc',
          joinUri: 'zen-mesh://join?key=abc',
          inviteExpired: false,
          inviteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        busy: false,
        ui,
        onUi(patch) { Object.assign(ui, patch); },
        quota: {
          groupId: 'g1',
          groupName: 'Default',
          maxNetworks: 3,
          usedNetworks: 1,
          maxPeersPerNetwork: 10,
          monthlyRelayQuotaBytes: null,
          monthlyRelayUsedBytes: 0,
          peerSpeedLimitBps: null,
          isExpiredFallback: false,
          groupExpiresAt: null,
        },
        onClose() {},
        async onPatch() { return null; },
        async onDelete() { return null; },
        async onRotate() { return rotateResult; },
      };

      let tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      flushEffects();

      // Persistently mounted status live region inside <dialog> before any action
      const initialStatus = collect(tree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite')[0];
      assert.ok(initialStatus, 'NetworkSettingsModal must persistently mount an in-modal status live region');
      assert.equal(textOf(initialStatus), '');

      // Mutate name -> '' and verify actual rendered ARIA attributes on #network-settings-name
      const nameInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-name')[0];
      assert.ok(nameInput);
      assert.equal(nameInput.props['aria-invalid'], undefined);
      nameInput.props.onChange({ target: { value: '' } });
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const invalidNameInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-name')[0];
      const nameErrEl = collect(tree, (n) => n.props?.id === 'network-settings-name-error' && n.props?.role === 'alert')[0];
      assert.equal(invalidNameInput.props['aria-invalid'], true);
      assert.match(String(invalidNameInput.props['aria-describedby']), /\bnetwork-settings-name-error\b/);
      assert.equal(textOf(nameErrEl), t('network.errorNameRequired'));

      // Mutate maxPeers -> '1' (below min) then '12' (above cap)
      const peersInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-max-peers')[0];
      peersInput.props.onChange({ target: { value: '1' } });
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const invalidPeers1 = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-max-peers')[0];
      const peersErr1 = collect(tree, (n) => n.props?.id === 'network-settings-max-peers-error' && n.props?.role === 'alert')[0];
      assert.equal(invalidPeers1.props['aria-invalid'], true);
      assert.match(String(invalidPeers1.props['aria-describedby']), /\bnetwork-settings-max-peers-error\b/);
      assert.equal(textOf(peersErr1), t('network.errorMaxPeersRange', { max: 10 }));

      invalidPeers1.props.onChange({ target: { value: '12' } });
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const peersErr2 = collect(tree, (n) => n.props?.id === 'network-settings-max-peers-error' && n.props?.role === 'alert')[0];
      assert.equal(textOf(peersErr2), t('network.errorMaxPeersAboveCap', { max: 10 }));

      // Mutate rttCap -> '10001'
      const rttInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-rtt-cap')[0];
      rttInput.props.onChange({ target: { value: '10001' } });
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const invalidRtt = collect(tree, (n) => n.type === 'input' && n.props?.id === 'network-settings-rtt-cap')[0];
      const rttErr = collect(tree, (n) => n.props?.id === 'network-settings-rtt-cap-error' && n.props?.role === 'alert')[0];
      assert.equal(invalidRtt.props['aria-invalid'], true);
      assert.match(String(invalidRtt.props['aria-describedby']), /\bnetwork-settings-rtt-cap-error\b/);
      assert.equal(textOf(rttErr), t('network.errorDirectRttRange'));

      // Rotate invite link success -> in-modal StatusNotice announces toast.inviteReset
      ui.confirmTarget = 'rotate-key';
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const rotateBtn1 = collect(tree, (n) => n.type === 'button' && n.props?.['data-confirm-trigger'] && textOf(n) === t('common.confirmReset'))[0];
      assert.ok(rotateBtn1);
      rotateBtn1.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      flushEffects();
      const statusAfter1 = collect(tree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite')[0];
      assert.equal(textOf(statusAfter1), t('toast.inviteReset'));

      // Repeating rotate with identical copy triggers StatusNotice clear-then-restore replay
      const scheduledFrames = [];
      const origRaf = globalThis.requestAnimationFrame;
      const origCaf = globalThis.cancelAnimationFrame;
      globalThis.requestAnimationFrame = (cb) => { scheduledFrames.push(cb); return scheduledFrames.length; };
      globalThis.cancelAnimationFrame = () => {};
      try {
        ui.confirmTarget = 'rotate-key';
        tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
        const rotateBtn2 = collect(tree, (n) => n.type === 'button' && n.props?.['data-confirm-trigger'] && textOf(n) === t('common.confirmReset'))[0];
        rotateBtn2.props.onClick();
        await new Promise((r) => setTimeout(r, 0));
        tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
        flushEffects(); // sets cleared=true
        tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
        flushEffects(); // schedules rAF restore
        const clearedStatus = collect(tree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite')[0];
        assert.equal(textOf(clearedStatus), '', 'repeated identical rotate notice must clear for one commit to replay');
        assert.equal(scheduledFrames.length, 1);
        scheduledFrames[0]();
        tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
        flushEffects();
        const replayedStatus = collect(tree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite')[0];
        assert.equal(textOf(replayedStatus), t('toast.inviteReset'));
      } finally {
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCaf;
      }

      // Rotate error -> clears status notice and shows persistent FormError
      rotateResult = 'error.generic';
      ui.confirmTarget = 'rotate-key';
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      const rotateBtnErr = collect(tree, (n) => n.type === 'button' && n.props?.['data-confirm-trigger'] && textOf(n) === t('common.confirmReset'))[0];
      rotateBtnErr.props.onClick();
      await new Promise((r) => setTimeout(r, 0));
      tree = expand(jsxRuntime.jsx(NetworkSettingsModal, props));
      flushEffects();
      const statusAfterErr = collect(tree, (n) => n.props?.role === 'status' && n.props?.['aria-live'] === 'polite')[0];
      assert.equal(textOf(statusAfterErr), '');
      const alerts = collect(tree, (n) => n.props?.role === 'alert').map(textOf);
      assert.ok(alerts.includes(t('error.generic')), 'expected persistent FormError on rotate failure');
    }

    // 2. NewNetworkModal runtime validation & server error FormError
    {
      slotMap.clear();
      pendingEffects = [];
      const ui = {
        dialog: 'new-network',
        confirmTarget: null,
        draftNetworkName: '',
        networkSwitcherOpen: false,
        accountMenuOpen: false,
      };
      const props = {
        t,
        ui,
        onUi(patch) { Object.assign(ui, patch); },
        busy: false,
        quota: {
          groupId: 'g1',
          groupName: 'Default',
          maxNetworks: 3,
          usedNetworks: 1,
          maxPeersPerNetwork: 10,
          monthlyRelayQuotaBytes: null,
          monthlyRelayUsedBytes: 0,
          peerSpeedLimitBps: null,
          isExpiredFallback: false,
          groupExpiresAt: null,
        },
        async onCreate() { return 'error.generic'; },
      };

      let tree = expand(jsxRuntime.jsx(NewNetworkModal, props));
      flushEffects();
      const nameInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'new-network-name')[0];
      nameInput.props.onBlur();
      const peersInput = collect(tree, (n) => n.type === 'input' && n.props?.id === 'new-network-max-peers')[0];
      peersInput.props.onChange({ target: { value: '1' } });
      tree = expand(jsxRuntime.jsx(NewNetworkModal, props));

      const invalidName = collect(tree, (n) => n.type === 'input' && n.props?.id === 'new-network-name')[0];
      const nameErr = collect(tree, (n) => n.props?.id === 'new-network-name-error' && n.props?.role === 'alert')[0];
      assert.equal(invalidName.props['aria-invalid'], true);
      assert.match(String(invalidName.props['aria-describedby']), /\bnew-network-name-error\b/);
      assert.equal(textOf(nameErr), t('network.errorNameRequired'));

      const invalidPeers = collect(tree, (n) => n.type === 'input' && n.props?.id === 'new-network-max-peers')[0];
      const peersErr = collect(tree, (n) => n.props?.id === 'new-network-max-peers-error' && n.props?.role === 'alert')[0];
      assert.equal(invalidPeers.props['aria-invalid'], true);
      assert.match(String(invalidPeers.props['aria-describedby']), /\bnew-network-max-peers-error\b/);
      assert.equal(textOf(peersErr), t('network.errorMaxPeersRange', { max: 10 }));
      assert.notEqual(textOf(peersErr), t('error.peerLimitByGroup'));

      // Make fields valid and trigger server error
      ui.draftNetworkName = 'Office';
      invalidPeers.props.onChange({ target: { value: '6' } });
      tree = expand(jsxRuntime.jsx(NewNetworkModal, props));
      const form = collect(tree, (n) => n.type === 'form')[0];
      form.props.onSubmit({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 0));
      tree = expand(jsxRuntime.jsx(NewNetworkModal, props));
      const alerts = collect(tree, (n) => n.props?.role === 'alert').map(textOf);
      assert.ok(alerts.includes(t('error.generic')));
    }

    // Scoped single-JSX-tag static checks (cannot cross JSX tag boundaries)
    const netSrc = fs.readFileSync(path.join(WEB_DIR, 'components/NetworkView.tsx'), 'utf8');
    const settingsStart = netSrc.indexOf('export function NetworkSettingsModal(');
    const newNetStart = netSrc.indexOf('export function NewNetworkModal(');
    assert.ok(settingsStart >= 0 && newNetStart > settingsStart);
    const settingsSrc = netSrc.slice(settingsStart, newNetStart);
    const newNetSrc = netSrc.slice(newNetStart);

    for (const [src, id, errExpr] of [
      [settingsSrc, 'network-settings-name', 'nameError'],
      [settingsSrc, 'network-settings-max-peers', 'maxPeersError'],
      [settingsSrc, 'network-settings-rtt-cap', 'rttCapError'],
      [newNetSrc, 'new-network-name', 'nameError'],
      [newNetSrc, 'new-network-max-peers', 'maxPeersError'],
    ]) {
      const tagRe = new RegExp(`<FormField\\b[^>]*id="${id}"[^>]*>`);
      const match = src.match(tagRe);
      assert.ok(match, `expected single <FormField> opening tag with id="${id}"`);
      assert.match(match[0], new RegExp(`error=\\{${errExpr}\\}`));
      assert.match(match[0], new RegExp(`invalid=\\{${errExpr} !== undefined\\}`));
    }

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

  test('Top-layer Popover Toast sync order, modal-open promotion without timer reset, fallback, and pointer-events: none', async () => {
    const jsxRuntime = {
      jsx: (type, props, key) => ({ type, props: props ?? {}, key }),
      jsxs: (type, props, key) => ({ type, props: props ?? {}, key }),
      Fragment: Symbol('Fragment'),
    };
    const hookSlots = [];
    let cursor = 0;
    let pendingEffects = [];
    const hookReact = {
      useState(init) {
        const i = cursor++;
        if (hookSlots[i] === undefined) hookSlots[i] = typeof init === 'function' ? init() : init;
        return [hookSlots[i], (next) => { hookSlots[i] = typeof next === 'function' ? next(hookSlots[i]) : next; }];
      },
      useRef(init) {
        const i = cursor++;
        if (hookSlots[i] === undefined) hookSlots[i] = { current: init };
        return hookSlots[i];
      },
      useCallback(fn) { cursor += 1; return fn; },
      useId() { cursor += 1; return ':modal-id:'; },
      useEffect(fn, deps) {
        const i = cursor++;
        const prev = hookSlots[i];
        if (
          prev !== undefined
          && prev.deps !== undefined
          && deps !== undefined
          && prev.deps.length === deps.length
          && deps.every((v, idx) => Object.is(v, prev.deps[idx]))
        ) return;
        hookSlots[i] = { deps };
        pendingEffects.push(fn);
      },
    };

    const loadMod = (relPath, overrides = {}) => {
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
          if (id === 'react') return hookReact;
          if (id === 'react/jsx-runtime') return jsxRuntime;
          if (Object.hasOwn(overrides, id)) return overrides[id];
          return require(id);
        },
        mod,
        mod.exports,
      );
      return mod.exports;
    };

    const modalMod = loadMod('components/Modal.tsx', {
      '../i18n/locales': { LOCALE_STORAGE_KEY: 'k', resolveLocale: () => 'zh', translate },
      './Icons': { CloseIcon: () => null },
    });
    const storeMod = await import('../dist/web/store/console-store.js');
    const appMod = loadMod('App.tsx', {
      './components/AccountSettingsModal': { AccountSettingsModal: () => null },
      './components/AdminView': { AdminView: () => null },
      './clipboard': { copyTextToClipboard: async () => true },
      './components/LoginView': { LoginView: () => null },
      './components/Modal': modalMod,
      './components/NetworkView': { NetworkView: () => null, NewNetworkModal: () => null },
      './components/TopBar': { TopBar: () => null },
      './i18n/locales': { LOCALE_STORAGE_KEY: 'k', resolveLocale: () => 'zh', translate },
      './store/console-store': storeMod,
    });

    const { syncToastPopover } = appMod;
    const { Modal, MODAL_OPENED_EVENT } = modalMod;

    // 1. Showing toast strictly resets via hidePopover() before showPopover()
    {
      const calls = [];
      const el = {
        hidePopover() { calls.push('hide'); },
        showPopover() { calls.push('show'); },
      };
      syncToastPopover(el, true);
      assert.deepEqual(calls, ['hide', 'show']);

      calls.length = 0;
      syncToastPopover(el, false);
      assert.deepEqual(calls, ['hide']);
    }

    // 2. Graceful fallback when hidePopover or showPopover throws or Popover API is unavailable
    {
      const calls = [];
      const throwingHideEl = {
        hidePopover() { calls.push('hide-throw'); throw new Error('InvalidStateError'); },
        showPopover() { calls.push('show'); },
      };
      syncToastPopover(throwingHideEl, true);
      assert.deepEqual(calls, ['hide-throw', 'show'], 'showPopover must still run when hidePopover throws');

      const throwingShowEl = {
        hidePopover() {},
        showPopover() { throw new Error('NotSupportedError'); },
      };
      assert.doesNotThrow(() => syncToastPopover(throwingShowEl, true));
      assert.doesNotThrow(() => syncToastPopover({}, true));
      assert.doesNotThrow(() => syncToastPopover(null, true));
    }

    // 3. Opening Modal while a toast is active promotes toast AFTER dialog.showModal()
    {
      const origDoc = globalThis.document;
      const origHtmlEl = globalThis.HTMLElement;
      const listeners = new Map();
      const events = [];
      globalThis.HTMLElement = class FakeHTMLElement {};
      globalThis.document = {
        activeElement: null,
        body: {},
        addEventListener(type, fn) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        removeEventListener(type, fn) {
          const list = listeners.get(type) ?? [];
          listeners.set(type, list.filter((x) => x !== fn));
        },
        dispatchEvent(ev) {
          for (const fn of listeners.get(ev.type) ?? []) fn(ev);
          return true;
        },
      };
      try {
        const toastEl = {
          hidePopover() { events.push('toast.hidePopover'); },
          showPopover() { events.push('toast.showPopover'); },
        };
        globalThis.document.addEventListener(MODAL_OPENED_EVENT, () => {
          syncToastPopover(toastEl, true);
        });

        hookSlots.length = 0;
        cursor = 0;
        pendingEffects = [];
        const tree = Modal({ title: 'Settings', onClose() {}, children: null });
        const fakeDialog = {
          open: false,
          returnValue: '',
          showModal() {
            this.open = true;
            events.push('dialog.showModal');
          },
          close() { this.open = false; },
          contains() { return true; },
          addEventListener() {},
          removeEventListener() {},
        };
        tree.props.ref.current = fakeDialog;
        for (const fn of pendingEffects) fn();

        assert.deepEqual(events, ['dialog.showModal', 'toast.hidePopover', 'toast.showPopover']);
      } finally {
        globalThis.document = origDoc;
        globalThis.HTMLElement = origHtmlEl;
      }
    }

    // 4. Scoped static check: App renders popover="manual", wires MODAL_OPENED_EVENT without resetting toast state, and CSS sets pointer-events: none
    const appSrc = fs.readFileSync(path.join(WEB_DIR, 'App.tsx'), 'utf8');
    assert.match(appSrc, /<div ref=\{toastRef\} className="toast" popover="manual" role="status" aria-live="polite">/);
    assert.match(appSrc, /document\.addEventListener\(MODAL_OPENED_EVENT,\s*onModalOpened\)/);
    assert.match(appSrc, /if\s*\(toastActiveRef\.current\)\s*\{\s*syncToastPopover\(toastRef\.current,\s*true\);\s*\}/);

    const css = fs.readFileSync(path.join(WEB_DIR, 'styles/global.css'), 'utf8');
    const toastBaseRule = css.match(/(?:^|\n)\.toast\s*\{([^}]+)\}/);
    assert.ok(toastBaseRule, 'expected .toast base rule in global.css');
    assert.match(toastBaseRule[1], /pointer-events:\s*none;/);

    const popoverRule = css.match(/\.toast\[popover\]\s*\{([^}]+)\}/);
    assert.ok(popoverRule, 'expected .toast[popover] rule in global.css');
    assert.match(popoverRule[1], /inset:\s*auto auto 24px 50%;/);
    assert.match(popoverRule[1], /margin:\s*0;/);
    assert.match(popoverRule[1], /border:\s*1px solid var\(--line-strong\);/);
    assert.match(popoverRule[1], /background:\s*var\(--surface\);/);
  });
});
