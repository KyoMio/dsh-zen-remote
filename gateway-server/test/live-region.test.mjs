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
  let batching = false;
  let dirty = false;
  let nextHookId = 1;
  let rendering = false;
  let pendingRender = false;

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
    if (children === undefined) return [];
    if (!Array.isArray(children)) {
      return children === null || typeof children === 'boolean' ? [null] : [children];
    }
    const flat = [];
    for (const item of children) {
      if (Array.isArray(item)) flat.push(...normalizeChildren(item));
      else if (item === null || item === undefined || typeof item === 'boolean') flat.push(null);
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

  function fiberText(fiber) {
    if (!fiber) return '';
    if (fiber.kind === 'text') return fiber.text;
    if (fiber.kind === 'host') return fiber.domNode.textContent;
    let out = '';
    for (const child of fiber.children ?? []) out += fiberText(child);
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
      const sameType = prevFiber && prevFiber.type === element.type && (prevFiber.key ?? null) === (element.key ?? null);
      if (!sameType) unmountFiber(prevFiber);
      const fiber = sameType
        ? prevFiber
        : { kind: 'component', type: element.type, key: element.key ?? null, hooks: [], children: [] };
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
    const sameTag = prevFiber
      && prevFiber.kind === 'host'
      && prevFiber.type === element.type
      && (prevFiber.key ?? null) === (element.key ?? null);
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
    domNode.textContent = children.map(fiberText).join('');
    return { kind: 'host', type: element.type, key: element.key ?? null, domNode, children };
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
    if (rendering) {
      pendingRender = true;
      return;
    }
    rendering = true;
    do {
      pendingRender = false;
      rootFiber = reconcile(rootFiber, { type: rootComponent, props: rootProps });
      flushEffects();
    } while (pendingRender && rootComponent);
    rendering = false;
  }

  function requestRender() {
    if (batching) {
      dirty = true;
      return;
    }
    rerender();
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
          requestRender();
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
    useLayoutEffect(fn, deps) {
      react.useEffect(fn, deps);
    },
    useMemo(fn, deps) {
      const fiber = currentFiber;
      const idx = hookIndex++;
      const prev = fiber.hooks[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        fiber.hooks[idx] = { kind: 'memo', value: fn(), deps };
      }
      return fiber.hooks[idx].value;
    },
    useId() {
      const fiber = currentFiber;
      const idx = hookIndex++;
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: 'id', value: `:r${nextHookId++}:` };
      }
      return fiber.hooks[idx].value;
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      hookIndex += 1;
      return getSnapshot();
    },
  };

  const jsxRuntime = {
    jsx: (type, props, key) => ({ type, props: props ?? {}, key: key ?? null }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key: key ?? null }),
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
    setBatching(on) {
      batching = on === true;
    },
    flush() {
      if (!dirty) return;
      dirty = false;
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
    hostNodes() {
      return collectHostNodes(rootFiber);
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
    'setTimeout',
    'clearTimeout',
    transpiled,
  );
  fn(
    requireFn,
    moduleObj,
    moduleObj.exports,
    globals.requestAnimationFrame,
    globals.cancelAnimationFrame,
    globals.setTimeout ?? setTimeout,
    globals.clearTimeout ?? clearTimeout,
  );
  return moduleObj.exports;
}

/**
 * A deterministic frame/timer queue that asserts, at the exact moment a
 * restore callback is registered, that the committed DOM text is already
 * empty. Scheduling from render or before the clear commit would see the old
 * text here and fail immediately.
 */
function createReplayHarness(mode) {
  const queue = new Map();
  let nextId = 1;
  let watched = [];
  const assertCommittedEmpty = () => {
    for (const node of watched) {
      assert.equal(node.textContent, '', 'a restore callback is only registered after the empty text committed');
    }
  };
  const schedule = (callback) => {
    assertCommittedEmpty();
    const id = nextId++;
    queue.set(id, callback);
    return id;
  };
  const cancel = (id) => { queue.delete(id); };
  const globals = mode === 'timeout'
    ? {
        requestAnimationFrame: undefined,
        cancelAnimationFrame: undefined,
        setTimeout: schedule,
        clearTimeout: cancel,
      }
    : {
        requestAnimationFrame: schedule,
        cancelAnimationFrame: cancel,
        setTimeout() { throw new Error('the rAF path must not fall back to setTimeout'); },
        clearTimeout() {},
      };
  return {
    globals,
    queue,
    watch(...nodes) {
      watched = nodes.filter((node) => node !== null && node !== undefined);
    },
    runNext() {
      const entry = [...queue.entries()][0];
      assert.ok(entry, 'expected a scheduled restore callback');
      queue.delete(entry[0]);
      entry[1]();
    },
  };
}

/**
 * Loads the real gateway TS/TSX component graph with the mini reconciler as
 * `react`, so the assertions below exercise the shipped component code (not
 * a copy of its JSX) while still keeping a stable host-node identity across
 * state transitions.
 */
function createGatewayModuleLoader(runtime) {
  const cache = new Map();

  function resolveFile(fromFile, specifier) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [];
    if (path.extname(base) === '.js') {
      candidates.push(base.slice(0, -3) + '.ts', base.slice(0, -3) + '.tsx');
    }
    candidates.push(base, `${base}.tsx`, `${base}.ts`, `${base}.js`);
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    throw new Error(`cannot resolve ${specifier} from ${fromFile}`);
  }

  function load(filePath) {
    const absolute = path.resolve(filePath);
    if (cache.has(absolute)) return cache.get(absolute).exports;
    const moduleObj = { exports: {} };
    cache.set(absolute, moduleObj);
    const source = fs.readFileSync(absolute, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: absolute,
    }).outputText;
    const requireFn = (id) => {
      if (id === 'react') return runtime.react;
      if (id === 'react/jsx-runtime') return runtime.jsxRuntime;
      if (id.startsWith('.')) return load(resolveFile(absolute, id));
      throw new Error(`unexpected module ${id} imported by ${absolute}`);
    };
    const evaluate = new Function('require', 'module', 'exports', transpiled);
    evaluate(requireFn, moduleObj, moduleObj.exports);
    return moduleObj.exports;
  }

  return { load };
}

async function flushPromises(rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function liveStatusNodes(runtime) {
  return runtime.hostNodes().filter((node) => node.props.role === 'status' && node.props['aria-live'] === 'polite');
}

test('gateway extractTextSignature concatenates textual children and ignores empty nodes', () => {
  const runtime = createMiniReactRuntime();
  const { extractTextSignature } = loadLiveRegionModule(runtime);
  assert.equal(extractTextSignature(null), null);
  assert.equal(extractTextSignature(undefined), null);
  assert.equal(extractTextSignature('   '), null);
  assert.equal(extractTextSignature(false), null);
  assert.equal(extractTextSignature(' bad-domain '), 'bad-domain');
  assert.equal(extractTextSignature(0), '0');
  assert.equal(extractTextSignature(['bad-', ' ', ['port', 2], null, false]), 'bad-port2');
});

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

test('gateway useAnnouncer replays identical text through a batched commit instead of swallowing it', () => {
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
  const node = runtime.findByRole('status');
  api.announce('Saved');
  assert.equal(node.textContent, 'Saved');

  runtime.setBatching(true);
  api.announce('Saved');
  api.announce('Saved');
  assert.equal(node.textContent, 'Saved', 'the clear has not committed while the batch is open');
  assert.equal(rafQueue.size, 0, 'no restore frame may exist before the clear commits');
  runtime.flush();
  assert.equal(node.textContent, '', 'the clear lands as its own commit');
  assert.equal(rafQueue.size, 1, 'the restore is scheduled from the commit, not the event');
  runtime.setBatching(false);
  const [[, frame]] = [...rafQueue.entries()];
  rafQueue.clear();
  frame();
  assert.equal(node.textContent, 'Saved');
  runtime.unmount();
});

test('gateway useAnnouncer falls back to setTimeout without requestAnimationFrame and unmount cancels it', () => {
  const timers = new Map();
  let nextTimerId = 1;
  const runtime = createMiniReactRuntime();
  const { useAnnouncer } = loadLiveRegionModule(runtime, {
    requestAnimationFrame: undefined,
    cancelAnimationFrame: undefined,
    setTimeout(cb) {
      const id = nextTimerId++;
      timers.set(id, cb);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });

  let api = null;
  function Harness() {
    api = useAnnouncer();
    return runtime.jsxRuntime.jsx('div', { children: api.announcer });
  }

  runtime.mount(Harness);
  const node = runtime.findByRole('status');
  api.announce('Copied');
  api.announce('Copied');
  assert.equal(node.textContent, '');
  assert.equal(timers.size, 1, 'the restore runs on a fallback timer');
  const [[timerId, callback]] = [...timers.entries()];
  timers.delete(timerId);
  callback();
  assert.equal(node.textContent, 'Copied');

  api.announce('Copied');
  assert.equal(timers.size, 1);
  runtime.unmount();
  assert.equal(timers.size, 0, 'unmount clears the fallback timer');
});

test('gateway useAnnouncer replays a repeat that arrives while the restore frame is pending', () => {
  const harness = createReplayHarness('raf');
  const runtime = createMiniReactRuntime();
  const { useAnnouncer } = loadLiveRegionModule(runtime, harness.globals);

  let api = null;
  function Harness() {
    api = useAnnouncer();
    return runtime.jsxRuntime.jsx('div', { children: api.announcer });
  }

  runtime.mount(Harness);
  const node = runtime.findByRole('status');
  harness.watch(node);

  api.announce('A');
  assert.equal(node.textContent, 'A');

  runtime.setBatching(true);
  api.announce('A');
  runtime.flush();
  assert.equal(node.textContent, '');
  assert.equal(harness.queue.size, 1);

  // A second identical call while the restore is still pending must cancel the
  // stale callback and schedule a fresh one; without the clearEpoch bump this
  // state update is a no-op and the text is stranded empty.
  api.announce('A');
  runtime.flush();
  assert.equal(node.textContent, '');
  assert.equal(harness.queue.size, 1, 'the stale callback was replaced');

  runtime.setBatching(false);
  harness.runNext();
  assert.equal(node.textContent, 'A');
  runtime.unmount();
});

test('gateway useAnnouncer replays same-batch clear-then-announce and announce-then-announce', () => {
  for (const mode of ['raf', 'timeout']) {
    const harness = createReplayHarness(mode);
    const runtime = createMiniReactRuntime();
    const { useAnnouncer } = loadLiveRegionModule(runtime, harness.globals);

    let api = null;
    function Harness() {
      api = useAnnouncer();
      return runtime.jsxRuntime.jsx('div', { children: api.announcer });
    }

    runtime.mount(Harness);
    const node = runtime.findByRole('status');
    harness.watch(node);
    api.announce('A');
    assert.equal(node.textContent, 'A');

    runtime.setBatching(true);
    api.clear();
    api.announce('A');
    runtime.flush();
    assert.equal(node.textContent, '', `${mode}: clear(); announce("A") must commit empty first`);
    assert.equal(harness.queue.size, 1, `${mode}: the empty commit schedules the restore`);
    runtime.setBatching(false);
    harness.runNext();
    assert.equal(node.textContent, 'A', `${mode}: clear(); announce("A") restores the text`);

    runtime.setBatching(true);
    api.announce('B');
    api.announce('A');
    runtime.flush();
    assert.equal(node.textContent, '', `${mode}: announce("B"); announce("A") must commit empty first`);
    assert.equal(harness.queue.size, 1, `${mode}: the empty commit schedules the restore`);
    runtime.setBatching(false);
    harness.runNext();
    assert.equal(node.textContent, 'A', `${mode}: announce("B"); announce("A") restores the text`);
    runtime.unmount();
  }
});

test('gateway StatusNotice and FormError do not clear for changed text or a decreasing sequence', () => {
  const harness = createReplayHarness('raf');
  const runtime = createMiniReactRuntime();
  const { FormError, StatusNotice } = loadLiveRegionModule(runtime, harness.globals);

  function Harness({ seq, text }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(StatusNotice, { announceSeq: seq, children: text }),
        runtime.jsxRuntime.jsx(FormError, { announceSeq: seq, children: text }),
      ],
    });
  }

  runtime.mount(Harness, { seq: 1, text: 'bad-domain' });
  const statusNode = runtime.findByRole('status');
  const alertNode = runtime.findByRole('alert');
  harness.watch(statusNode, alertNode);

  runtime.update({ seq: 2, text: 'bad-port' });
  assert.equal(statusNode.textContent, 'bad-port', 'different text is shown immediately, never cleared');
  assert.equal(alertNode.textContent, 'bad-port');
  assert.equal(harness.queue.size, 0);

  runtime.update({ seq: 1, text: 'bad-port' });
  assert.equal(statusNode.textContent, 'bad-port', 'a decreasing sequence never clears unchanged text');
  assert.equal(alertNode.textContent, 'bad-port');
  assert.equal(harness.queue.size, 0);
  runtime.unmount();
});

test('gateway StatusNotice and FormError replay unchanged text only when announceSeq advances', () => {
  const rafQueue = new Map();
  let nextRafId = 1;
  let watchedNodes = [];
  const runtime = createMiniReactRuntime();
  const { FormError, StatusNotice } = loadLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      for (const watched of watchedNodes) {
        assert.equal(watched.textContent, '', 'the clear must be committed before the restore is scheduled');
      }
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id);
    },
  });

  function Harness({ seq }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(StatusNotice, { announceSeq: seq, children: 'Verification code sent' }),
        runtime.jsxRuntime.jsx(FormError, { announceSeq: seq, children: 'Invalid credentials' }),
      ],
    });
  }

  runtime.mount(Harness, { seq: 0 });
  const statusNode = runtime.findByRole('status');
  const alertNode = runtime.findByRole('alert');
  watchedNodes = [statusNode, alertNode];
  assert.equal(statusNode.textContent, 'Verification code sent');
  assert.equal(alertNode.textContent, 'Invalid credentials');

  runtime.update({ seq: 1 });
  assert.equal(statusNode.textContent, '', 'the same text is cleared for one commit');
  assert.equal(alertNode.textContent, '');
  assert.equal(rafQueue.size, 2);
  const frames = [...rafQueue.values()];
  rafQueue.clear();
  for (const frame of frames) frame();
  assert.equal(statusNode.textContent, 'Verification code sent');
  assert.equal(alertNode.textContent, 'Invalid credentials');

  runtime.update({ seq: 1 });
  assert.equal(statusNode.textContent, 'Verification code sent', 'an unchanged sequence never replays');
  assert.equal(rafQueue.size, 0);
  runtime.unmount();
});

test('gateway mini reconciler honors JSX keys so a keyed remount is never mistaken for DOM identity', () => {
  const runtime = createMiniReactRuntime();
  const { StatusNotice } = loadLiveRegionModule(runtime);

  function Harness({ id }) {
    return runtime.jsxRuntime.jsx('div', {
      children: runtime.jsxRuntime.jsx(StatusNotice, { children: 'Saved' }, id),
    });
  }

  runtime.mount(Harness, { id: 'notice-a' });
  const first = runtime.findByRole('status');
  runtime.update({ id: 'notice-a' });
  assert.strictEqual(runtime.findByRole('status'), first, 'a stable key keeps the node');
  runtime.update({ id: 'notice-b' });
  assert.notStrictEqual(runtime.findByRole('status'), first, 'a new key rebuilds the node');
  runtime.unmount();
});

test('gateway AccountSettingsModal keeps its status container mounted when the OTP step opens', async () => {
  const runtime = createMiniReactRuntime();
  const loader = createGatewayModuleLoader(runtime);
  const { AccountSettingsModal } = loader.load(path.join(WEB_DIR, 'components/AccountSettingsModal.tsx'));

  runtime.mount(AccountSettingsModal, {
    t: (key) => key,
    user: { id: 'user-1', email: 'old@example.com', role: 'admin' },
    smtpConfigured: true,
    onClose: () => {},
    onChangePassword: async () => {},
    onRequestEmailChange: async () => ({ otpRequired: true, cooldownSec: 60 }),
    onConfirmEmailChange: async () => {},
  });

  const before = liveStatusNodes(runtime);
  assert.equal(before.length, 1, 'the code notice exists before the OTP step');
  const notice = before[0];
  assert.equal(notice.props.className, 'sr-only');
  assert.equal(notice.textContent, '');

  const input = (id) => runtime.hostNodes().find((node) => node.tagName === 'INPUT' && node.props.id === id);
  input('account-email-password').props.onChange({ target: { value: 'current-secret' } });
  input('account-email-new').props.onChange({ target: { value: 'new@example.com' } });
  const forms = runtime.hostNodes().filter((node) => node.tagName === 'FORM');
  assert.equal(forms.length, 2, 'password and email forms');
  forms[1].props.onSubmit({ preventDefault() {} });
  await flushPromises();

  const after = liveStatusNodes(runtime);
  assert.equal(after.length, 1);
  assert.strictEqual(after[0], notice, 'otpStep false -> true must reuse the same status container');
  assert.equal(notice.textContent, 'auth.codeSent');
  assert.equal(notice.props.className, 'login-hint');
  assert.ok(
    runtime.hostNodes().some((node) => node.tagName === 'INPUT' && node.props.id === 'account-email-otp'),
    'the OTP step actually opened',
  );
  runtime.unmount();
});

test('gateway LoginView keeps its status container mounted across forgot and resetDone', async (t) => {
  const savedWindow = globalThis.window;
  globalThis.window = { location: { search: '' } };
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window;
    else globalThis.window = savedWindow;
  });

  const runtime = createMiniReactRuntime();
  const loader = createGatewayModuleLoader(runtime);
  const { LoginView } = loader.load(path.join(WEB_DIR, 'components/LoginView.tsx'));

  runtime.mount(LoginView, {
    t: (key) => key,
    meta: { allowSignup: false, maxNetworksPerUser: 1 },
    policy: { requireEmailVerification: true, smtpConfigured: true },
    ui: { loginEmail: 'user@example.com', loginPassword: 'password123', loginMode: 'login' },
    onUi: () => {},
    busy: false,
    errorKey: null,
    onDismissError: () => {},
    onSubmit: async () => true,
    onSendOtp: async () => ({ sent: true, cooldownSec: 60 }),
    theme: 'light',
    locale: 'en',
    onToggleTheme: () => {},
    onToggleLocale: () => {},
  });

  const initial = liveStatusNodes(runtime);
  assert.equal(initial.length, 1);
  const resetNotice = initial[0];
  assert.equal(resetNotice.textContent, '');

  const forgot = runtime.hostNodes().find(
    (node) => node.tagName === 'BUTTON' && node.props.className === 'back-link' && node.textContent === 'auth.forgotPassword',
  );
  assert.ok(forgot, 'the forgot-password entry is rendered');
  forgot.props.onClick();
  await flushPromises(1);
  assert.ok(liveStatusNodes(runtime).includes(resetNotice), 'forgot=true must not unmount the status container');

  const newPassword = runtime.hostNodes().find((node) => node.tagName === 'INPUT' && node.props.id === 'forgot-new-password');
  assert.ok(newPassword, 'the reset form is rendered');
  newPassword.props.onChange({ target: { value: 'longpassword' } });
  const form = runtime.hostNodes().find((node) => node.tagName === 'FORM');
  form.props.onSubmit({ preventDefault() {} });
  await flushPromises();

  assert.ok(liveStatusNodes(runtime).includes(resetNotice), 'resetDone=true must reuse the same status container');
  assert.equal(resetNotice.textContent, 'auth.resetDone');
  assert.equal(resetNotice.props.className, 'login-hint');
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
  assert.match(srOnlyMatch[1], /clip-path:\s*inset\(50%\);/);

  const appTsx = fs.readFileSync(path.join(WEB_DIR, 'App.tsx'), 'utf8');
  assert.match(appTsx, /<main\s+className="boot-splash"\s+aria-busy="true">/);
  assert.match(appTsx, /<span\s+className="sr-only"\s+role="status"\s+aria-live="polite">\s*\{t\('app\.loading'\)\}\s*<\/span>/);
});
