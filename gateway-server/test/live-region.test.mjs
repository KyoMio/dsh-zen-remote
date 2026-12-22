import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, '../src/web');
const LIVE_REGION_PATH = path.join(WEB_DIR, 'components/LiveRegion.tsx');

const Fragment = Symbol('Fragment');

function createMiniReactRuntime() {
  let rootFiber = null;
  let rootComponent = null;
  let rootProps = null;
  let currentFiber = null;
  let hookIndex = 0;
  let scheduledEffects = [];

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function unmountFiber(fiber) {
    if (!fiber) return;
    if (fiber.children) {
      for (const child of fiber.children) unmountFiber(child);
    }
    if (fiber.hooks) {
      for (const hook of fiber.hooks) {
        if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
          hook.cleanup();
        }
      }
    }
  }

  function normalizeChildren(children) {
    if (children === null || children === undefined || typeof children === 'boolean') return [];
    const arr = Array.isArray(children) ? children : [children];
    const flat = [];
    for (const item of arr) {
      if (item === null || item === undefined || typeof item === 'boolean') continue;
      if (Array.isArray(item)) flat.push(...normalizeChildren(item));
      else flat.push(item);
    }
    return flat;
  }

  function extractText(children) {
    let out = '';
    for (const child of normalizeChildren(children)) {
      if (typeof child === 'string' || typeof child === 'number') out += String(child);
    }
    return out;
  }

  function reconcile(prevFiber, element) {
    if (element === null || element === undefined || typeof element === 'boolean') {
      unmountFiber(prevFiber);
      return null;
    }
    if (typeof element === 'string' || typeof element === 'number') {
      if (prevFiber && prevFiber.kind === 'text') {
        prevFiber.text = String(element);
        return prevFiber;
      }
      unmountFiber(prevFiber);
      return { kind: 'text', text: String(element) };
    }

    if (element.type === Fragment) {
      const nextChildren = normalizeChildren(element.props?.children);
      const prevChildren = prevFiber && prevFiber.type === Fragment ? prevFiber.children : [];
      if (prevFiber && prevFiber.type !== Fragment) unmountFiber(prevFiber);
      const children = [];
      const maxLen = Math.max(prevChildren.length, nextChildren.length);
      for (let i = 0; i < maxLen; i += 1) {
        if (i >= nextChildren.length) {
          unmountFiber(prevChildren[i]);
        } else {
          children.push(reconcile(prevChildren[i] ?? null, nextChildren[i]));
        }
      }
      return { kind: 'fragment', type: Fragment, children };
    }

    if (typeof element.type === 'function') {
      const sameType = prevFiber && prevFiber.type === element.type;
      if (!sameType) unmountFiber(prevFiber);
      const fiber = sameType
        ? prevFiber
        : { kind: 'component', type: element.type, hooks: [], children: [] };
      const prevCurrent = currentFiber;
      const prevHookIdx = hookIndex;
      currentFiber = fiber;
      hookIndex = 0;
      const rendered = element.type(element.props ?? {});
      currentFiber = prevCurrent;
      hookIndex = prevHookIdx;
      const childFiber = reconcile(fiber.children[0] ?? null, rendered);
      fiber.children = childFiber ? [childFiber] : [];
      return fiber;
    }

    // Intrinsic host element (e.g. 'span', 'p', 'div')
    const sameTag = prevFiber && prevFiber.kind === 'host' && prevFiber.type === element.type;
    if (!sameTag) unmountFiber(prevFiber);
    const domNode = sameTag
      ? prevFiber.domNode
      : {
          tagName: String(element.type).toUpperCase(),
          props: {},
          textContent: '',
          children: [],
        };
    const nextProps = { ...(element.props ?? {}) };
    delete nextProps.children;
    domNode.props = nextProps;

    const nextChildren = normalizeChildren(element.props?.children);
    const prevChildren = sameTag ? prevFiber.children : [];
    const children = [];
    const maxLen = Math.max(prevChildren.length, nextChildren.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= nextChildren.length) {
        unmountFiber(prevChildren[i]);
      } else {
        children.push(reconcile(prevChildren[i] ?? null, nextChildren[i]));
      }
    }
    domNode.children = children
      .map((c) => (c?.kind === 'host' ? c.domNode : null))
      .filter(Boolean);
    domNode.textContent = extractText(element.props?.children);
    return { kind: 'host', type: element.type, domNode, children };
  }

  function flushEffects() {
    const queue = scheduledEffects;
    scheduledEffects = [];
    for (const item of queue) {
      if (typeof item.hook.cleanup === 'function') item.hook.cleanup();
      const cleanup = item.fn();
      item.hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function rerender() {
    if (!rootComponent) return;
    rootFiber = reconcile(rootFiber, { type: rootComponent, props: rootProps });
    flushEffects();
  }

  const react = {
    useState(initial) {
      const fiber = currentFiber;
      const idx = hookIndex++;
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
        };
      }
      const hook = fiber.hooks[idx];
      const setState = (next) => {
        const val = typeof next === 'function' ? next(hook.value) : next;
        if (!Object.is(val, hook.value)) {
          hook.value = val;
          rerender();
        }
      };
      return [hook.value, setState];
    },
    useRef(initial) {
      const fiber = currentFiber;
      const idx = hookIndex++;
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: 'ref', ref: { current: initial } };
      }
      return fiber.hooks[idx].ref;
    },
    useCallback(fn, deps) {
      const fiber = currentFiber;
      const idx = hookIndex++;
      const prev = fiber.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        fiber.hooks[idx] = { kind: 'callback', fn, deps };
      }
      return fiber.hooks[idx].fn;
    },
    useEffect(fn, deps) {
      const fiber = currentFiber;
      const idx = hookIndex++;
      const prev = fiber.hooks[idx];
      if (!prev) {
        const hook = { kind: 'effect', deps, cleanup: undefined };
        fiber.hooks[idx] = hook;
        scheduledEffects.push({ hook, fn });
      } else if (depsChanged(prev.deps, deps)) {
        prev.deps = deps;
        scheduledEffects.push({ hook: prev, fn });
      }
    },
  };

  const jsxRuntime = {
    jsx: (type, props) => ({ type, props: props ?? {} }),
    jsxs: (type, props) => ({ type, props: props ?? {} }),
    Fragment,
  };

  function collectHostNodes(fiber, out = []) {
    if (!fiber) return out;
    if (fiber.kind === 'host') out.push(fiber.domNode);
    if (fiber.children) {
      for (const child of fiber.children) collectHostNodes(child, out);
    }
    return out;
  }

  return {
    react,
    jsxRuntime,
    mount(Component, props = {}) {
      rootComponent = Component;
      rootProps = props;
      rerender();
    },
    update(props = {}) {
      rootProps = props;
      rerender();
    },
    unmount() {
      unmountFiber(rootFiber);
      rootFiber = null;
      rootComponent = null;
      rootProps = null;
    },
    findByRole(role) {
      return collectHostNodes(rootFiber).find((n) => n.props.role === role) ?? null;
    },
  };
}

function loadLiveRegionModule(runtime, globals = {}) {
  const source = fs.readFileSync(LIVE_REGION_PATH, 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: LIVE_REGION_PATH,
  }).outputText;

  const moduleObj = { exports: {} };
  const requireFn = (id) => {
    if (id === 'react') return runtime.react;
    if (id === 'react/jsx-runtime') return runtime.jsxRuntime;
    throw new Error(`Unexpected import in LiveRegion.tsx: ${id}`);
  };
  const fn = new Function(
    'require',
    'module',
    'exports',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    transpiled,
  );
  fn(
    requireFn,
    moduleObj,
    moduleObj.exports,
    globals.requestAnimationFrame,
    globals.cancelAnimationFrame,
  );
  return moduleObj.exports;
}

test('gateway useAnnouncer keeps exact DOM element identity across multiple and repeated identical announcements', () => {
  const rafQueue = new Map();
  let nextRafId = 1;
  const runtime = createMiniReactRuntime();
  const { useAnnouncer } = loadLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
  });

  let api = null;
  function Harness() {
    api = useAnnouncer();
    return runtime.jsxRuntime.jsx('div', { children: api.announcer });
  }

  runtime.mount(Harness);
  const initialNode = runtime.findByRole('status');
  assert.ok(initialNode, 'live region mounts before any announcement');
  assert.equal(initialNode.tagName, 'SPAN');
  assert.equal(initialNode.props['aria-live'], 'polite');
  assert.equal(initialNode.props['aria-atomic'], 'true');
  assert.equal(initialNode.props.className, 'sr-only');
  assert.equal(initialNode.textContent, '');

  // First announcement
  api.announce('Copied');
  const afterFirst = runtime.findByRole('status');
  assert.strictEqual(afterFirst, initialNode, 'DOM node identity must remain identical after first announce');
  assert.equal(afterFirst.textContent, 'Copied');

  // Distinct second announcement
  api.announce('Saved');
  const afterSecond = runtime.findByRole('status');
  assert.strictEqual(afterSecond, initialNode, 'DOM node identity must remain identical after distinct announce');
  assert.equal(afterSecond.textContent, 'Saved');

  // Repeated identical message: clears first, then restores on next frame
  api.announce('Saved');
  const afterRepeatImmediate = runtime.findByRole('status');
  assert.strictEqual(afterRepeatImmediate, initialNode, 'DOM node identity must remain identical during clear phase');
  assert.equal(afterRepeatImmediate.textContent, '', 'repeated identical message clears text before re-inserting');
  assert.equal(rafQueue.size, 1, 'schedules next frame to re-insert identical message');

  const [[, rafCallback]] = [...rafQueue.entries()];
  rafQueue.clear();
  rafCallback();
  const afterRepeatFrame = runtime.findByRole('status');
  assert.strictEqual(afterRepeatFrame, initialNode, 'DOM node identity must remain identical after next frame');
  assert.equal(afterRepeatFrame.textContent, 'Saved');

  // Pending frame cancellation on unmount
  api.announce('Saved');
  assert.equal(rafQueue.size, 1);
  runtime.unmount();
  assert.equal(rafQueue.size, 0, 'unmount cancels pending frame');
});

test('gateway FormError and StatusNotice stay pre-mounted and keep DOM node identity across text updates', () => {
  const runtime = createMiniReactRuntime();
  const { FormError, StatusNotice } = loadLiveRegionModule(runtime);

  function Harness({ error, status }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(FormError, { children: error }),
        runtime.jsxRuntime.jsx(StatusNotice, { children: status }),
      ],
    });
  }

  runtime.mount(Harness, { error: null, status: null });
  const alertNode = runtime.findByRole('alert');
  const statusNode = runtime.findByRole('status');
  assert.ok(alertNode && statusNode);
  assert.equal(alertNode.props['aria-atomic'], 'true');
  assert.equal(alertNode.props.className, 'sr-only');
  assert.equal(alertNode.textContent, '');
  assert.equal(statusNode.props['aria-live'], 'polite');
  assert.equal(statusNode.props['aria-atomic'], 'true');
  assert.equal(statusNode.props.className, 'sr-only');
  assert.equal(statusNode.textContent, '');

  runtime.update({ error: 'Invalid credentials', status: 'Verification code sent' });
  assert.strictEqual(runtime.findByRole('alert'), alertNode, 'FormError preserves DOM node identity');
  assert.equal(alertNode.props.className, 'form-error');
  assert.equal(alertNode.textContent, 'Invalid credentials');
  assert.strictEqual(runtime.findByRole('status'), statusNode, 'StatusNotice preserves DOM node identity');
  assert.equal(statusNode.props.className, 'login-hint');
  assert.equal(statusNode.textContent, 'Verification code sent');

  runtime.update({ error: null, status: null });
  assert.strictEqual(runtime.findByRole('alert'), alertNode);
  assert.equal(alertNode.props.className, 'sr-only');
  assert.equal(alertNode.textContent, '');
  assert.strictEqual(runtime.findByRole('status'), statusNode);
  assert.equal(statusNode.props.className, 'sr-only');
  assert.equal(statusNode.textContent, '');
  runtime.unmount();
});

test('gateway global.css .sr-only rule includes top: 0 and left: 0, and App.tsx boot-splash has role="status"', () => {
  const css = fs.readFileSync(path.join(WEB_DIR, 'styles/global.css'), 'utf8');
  const srOnlyMatch = css.match(/\.sr-only\s*\{([^}]+)\}/);
  assert.ok(srOnlyMatch, '.sr-only rule exists in global.css');
  assert.match(srOnlyMatch[1], /position:\s*absolute;/);
  assert.match(srOnlyMatch[1], /top:\s*0;/);
  assert.match(srOnlyMatch[1], /left:\s*0;/);
  assert.match(srOnlyMatch[1], /clip:\s*rect\(0,\s*0,\s*0,\s*0\);/);

  const appTsx = fs.readFileSync(path.join(WEB_DIR, 'App.tsx'), 'utf8');
  assert.match(appTsx, /className="boot-splash"\s+role="status"\s+aria-live="polite"/);
  assert.match(appTsx, /className="sr-only"\{?[^<]*t\('app\.loading'\)/);
});
