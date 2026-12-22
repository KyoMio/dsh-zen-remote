import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const LIVE_REGION_PATH = path.join(ROOT, 'src/client/LiveRegion.tsx')

const Fragment = Symbol('Fragment')

function createMiniReactRuntime() {
  let rootFiber = null
  let rootComponent = null
  let rootProps = null
  let currentFiber = null
  let hookIndex = 0
  let scheduledEffects = []
  let batching = false
  let dirty = false
  let nextHookId = 1
  let rendering = false
  let pendingRender = false
  const committedLiveRegionTexts = []
  let lastCommittedLiveRegionText = null

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function unmountFiber(fiber) {
    if (!fiber) return
    if (fiber.children) {
      for (const child of fiber.children) unmountFiber(child)
    }
    if (fiber.hooks) {
      for (const hook of fiber.hooks) {
        if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') {
          hook.cleanup()
        }
      }
    }
  }

  function normalizeChildren(children) {
    if (children === undefined) return []
    if (!Array.isArray(children)) {
      return children === null || typeof children === 'boolean' ? [null] : [children]
    }
    const flat = []
    for (const item of children) {
      if (Array.isArray(item)) flat.push(...normalizeChildren(item))
      else if (item === null || item === undefined || typeof item === 'boolean') flat.push(null)
      else flat.push(item)
    }
    return flat
  }

  function extractText(children) {
    let out = ''
    for (const child of normalizeChildren(children)) {
      if (typeof child === 'string' || typeof child === 'number') out += String(child)
    }
    return out
  }

  function fiberText(fiber) {
    if (!fiber) return ''
    if (fiber.kind === 'text') return fiber.text
    if (fiber.kind === 'host') return fiber.domNode.textContent
    let out = ''
    for (const child of fiber.children ?? []) out += fiberText(child)
    return out
  }

  function reconcile(prevFiber, element) {
    if (element === null || element === undefined || typeof element === 'boolean') {
      unmountFiber(prevFiber)
      return null
    }
    if (typeof element === 'string' || typeof element === 'number') {
      if (prevFiber && prevFiber.kind === 'text') {
        prevFiber.text = String(element)
        return prevFiber
      }
      unmountFiber(prevFiber)
      return { kind: 'text', text: String(element) }
    }

    if (element.type === Fragment) {
      const nextChildren = normalizeChildren(element.props?.children)
      const prevChildren = prevFiber && prevFiber.type === Fragment ? prevFiber.children : []
      if (prevFiber && prevFiber.type !== Fragment) unmountFiber(prevFiber)
      const children = []
      const maxLen = Math.max(prevChildren.length, nextChildren.length)
      for (let i = 0; i < maxLen; i += 1) {
        if (i >= nextChildren.length) {
          unmountFiber(prevChildren[i])
        } else {
          children.push(reconcile(prevChildren[i] ?? null, nextChildren[i]))
        }
      }
      return { kind: 'fragment', type: Fragment, children }
    }

    if (typeof element.type === 'function') {
      const sameType = prevFiber && prevFiber.type === element.type && (prevFiber.key ?? null) === (element.key ?? null)
      if (!sameType) unmountFiber(prevFiber)
      const fiber = sameType
        ? prevFiber
        : { kind: 'component', type: element.type, key: element.key ?? null, hooks: [], children: [] }
      const prevCurrent = currentFiber
      const prevHookIdx = hookIndex
      currentFiber = fiber
      hookIndex = 0
      const rendered = element.type(element.props ?? {})
      currentFiber = prevCurrent
      hookIndex = prevHookIdx
      const childFiber = reconcile(fiber.children[0] ?? null, rendered)
      fiber.children = childFiber ? [childFiber] : []
      return fiber
    }

    const sameTag = prevFiber
      && prevFiber.kind === 'host'
      && prevFiber.type === element.type
      && (prevFiber.key ?? null) === (element.key ?? null)
    if (!sameTag) unmountFiber(prevFiber)
    const domNode = sameTag
      ? prevFiber.domNode
      : {
          tagName: String(element.type).toUpperCase(),
          props: {},
          textContent: '',
          children: [],
        }
    const nextProps = { ...(element.props ?? {}) }
    delete nextProps.children
    domNode.props = nextProps

    const nextChildren = normalizeChildren(element.props?.children)
    const prevChildren = sameTag ? prevFiber.children : []
    const children = []
    const maxLen = Math.max(prevChildren.length, nextChildren.length)
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= nextChildren.length) {
        unmountFiber(prevChildren[i])
      } else {
        children.push(reconcile(prevChildren[i] ?? null, nextChildren[i]))
      }
    }
    domNode.children = children
      .map((c) => (c?.kind === 'host' ? c.domNode : null))
      .filter(Boolean)
    domNode.textContent = children.map(fiberText).join('')
    return { kind: 'host', type: element.type, key: element.key ?? null, domNode, children }
  }

  function flushEffects() {
    const queue = scheduledEffects
    scheduledEffects = []
    for (const item of queue) {
      if (typeof item.hook.cleanup === 'function') item.hook.cleanup()
      const cleanup = item.fn()
      item.hook.cleanup = typeof cleanup === 'function' ? cleanup : undefined
    }
  }

  function rerender() {
    if (!rootComponent) return
    if (rendering) {
      pendingRender = true
      return
    }
    rendering = true
    do {
      pendingRender = false
      rootFiber = reconcile(rootFiber, { type: rootComponent, props: rootProps })
      recordLiveRegionCommit()
      flushEffects()
    } while (pendingRender && rootComponent)
    rendering = false
  }

  function recordLiveRegionCommit() {
    const text = collectHostNodes(rootFiber)
      .filter((node) => node.props.role === 'status' || node.props['aria-live'] !== undefined)
      .map((node) => node.textContent)
      .join('\u0000')
    if (text !== lastCommittedLiveRegionText) {
      lastCommittedLiveRegionText = text
      committedLiveRegionTexts.push(text)
    }
  }

  function requestRender() {
    if (batching) {
      dirty = true
      return
    }
    rerender()
  }

  const react = {
    useState(initial) {
      const fiber = currentFiber
      const idx = hookIndex++
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = {
          kind: 'state',
          value: typeof initial === 'function' ? initial() : initial,
        }
      }
      const hook = fiber.hooks[idx]
      const setState = (next) => {
        const val = typeof next === 'function' ? next(hook.value) : next
        if (!Object.is(val, hook.value)) {
          hook.value = val
          requestRender()
        }
      }
      return [hook.value, setState]
    },
    useRef(initial) {
      const fiber = currentFiber
      const idx = hookIndex++
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: 'ref', ref: { current: initial } }
      }
      return fiber.hooks[idx].ref
    },
    useCallback(fn, deps) {
      const fiber = currentFiber
      const idx = hookIndex++
      const prev = fiber.hooks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        fiber.hooks[idx] = { kind: 'callback', fn, deps }
      }
      return fiber.hooks[idx].fn
    },
    useEffect(fn, deps) {
      const fiber = currentFiber
      const idx = hookIndex++
      const prev = fiber.hooks[idx]
      if (!prev) {
        const hook = { kind: 'effect', deps, cleanup: undefined }
        fiber.hooks[idx] = hook
        scheduledEffects.push({ hook, fn })
      } else if (depsChanged(prev.deps, deps)) {
        prev.deps = deps
        scheduledEffects.push({ hook: prev, fn })
      }
    },
    useLayoutEffect(fn, deps) {
      react.useEffect(fn, deps)
    },
    useMemo(fn, deps) {
      const fiber = currentFiber
      const idx = hookIndex++
      const prev = fiber.hooks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        fiber.hooks[idx] = { kind: 'memo', value: fn(), deps }
      }
      return fiber.hooks[idx].value
    },
    useId() {
      const fiber = currentFiber
      const idx = hookIndex++
      if (!(idx in fiber.hooks)) {
        fiber.hooks[idx] = { kind: 'id', value: `:r${nextHookId++}:` }
      }
      return fiber.hooks[idx].value
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      hookIndex += 1
      return getSnapshot()
    },
  }

  const jsxRuntime = {
    jsx: (type, props, key) => ({ type, props: props ?? {}, key: key ?? null }),
    jsxs: (type, props, key) => ({ type, props: props ?? {}, key: key ?? null }),
    Fragment,
  }

  function collectHostNodes(fiber, out = []) {
    if (!fiber) return out
    if (fiber.kind === 'host') out.push(fiber.domNode)
    if (fiber.children) {
      for (const child of fiber.children) collectHostNodes(child, out)
    }
    return out
  }

  return {
    react,
    jsxRuntime,
    mount(Component, props = {}) {
      rootComponent = Component
      rootProps = props
      rerender()
    },
    update(props = {}) {
      rootProps = props
      rerender()
    },
    setBatching(on) {
      batching = on === true
    },
    flush() {
      if (!dirty) return
      dirty = false
      rerender()
    },
    unmount() {
      unmountFiber(rootFiber)
      rootFiber = null
      rootComponent = null
      rootProps = null
    },
    findByRole(role) {
      return collectHostNodes(rootFiber).find((n) => n.props.role === role) ?? null
    },
    hostNodes() {
      return collectHostNodes(rootFiber)
    },
    liveRegionCommits() {
      return [...committedLiveRegionTexts]
    },
  }
}

function loadClientLiveRegionModule(runtime, globals = {}) {
  const source = fs.readFileSync(LIVE_REGION_PATH, 'utf8')
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: LIVE_REGION_PATH,
  }).outputText

  const moduleObj = { exports: {} }
  const requireFn = (id) => {
    if (id === 'react') return runtime.react
    if (id === 'react/jsx-runtime') return runtime.jsxRuntime
    throw new Error(`Unexpected import in src/client/LiveRegion.tsx: ${id}`)
  }
  const fn = new Function(
    'require',
    'module',
    'exports',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'setTimeout',
    'clearTimeout',
    transpiled,
  )
  fn(
    requireFn,
    moduleObj,
    moduleObj.exports,
    globals.requestAnimationFrame,
    globals.cancelAnimationFrame,
    globals.setTimeout ?? setTimeout,
    globals.clearTimeout ?? clearTimeout,
  )
  return moduleObj.exports
}

/**
 * A deterministic frame/timer queue that asserts, at the exact moment a
 * restore callback is registered, that the committed DOM text is already
 * empty. Scheduling from render or before the clear commit would see the old
 * text here and fail immediately.
 */
function createReplayHarness(mode) {
  const queue = new Map()
  let nextId = 1
  let watched = []
  const assertCommittedEmpty = () => {
    for (const node of watched) {
      assert.equal(node.textContent, '', 'a restore callback is only registered after the empty text committed')
    }
  }
  const schedule = (callback) => {
    assertCommittedEmpty()
    const id = nextId++
    queue.set(id, callback)
    return id
  }
  const cancel = (id) => { queue.delete(id) }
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
        setTimeout() { throw new Error('the rAF path must not fall back to setTimeout') },
        clearTimeout() {},
      }
  return {
    globals,
    queue,
    watch(...nodes) {
      watched = nodes.filter((node) => node !== null && node !== undefined)
    },
    runNext() {
      const entry = [...queue.entries()][0]
      assert.ok(entry, 'expected a scheduled restore callback')
      queue.delete(entry[0])
      entry[1]()
    },
  }
}

function createClientEnvironment(t, fetchImpl) {
  const saved = {}
  for (const key of ['fetch', 'document', 'localStorage', 'sessionStorage', 'window', 'requestAnimationFrame', 'cancelAnimationFrame']) {
    saved[key] = globalThis[key]
  }

  const intervals = []
  const timeouts = new Map()
  const documentListeners = new Map()
  let nextIntervalId = 1
  let nextTimeoutId = 1
  let nextRafId = 1
  const rafQueue = new Map()

  const makeElement = (tagName) => ({
    tagName: tagName.toUpperCase(),
    style: {},
    dataset: {},
    textContent: '',
    children: [],
    attributes: {},
    setAttribute(name, value) { this.attributes[name] = String(value) },
    getAttribute(name) { return this.attributes[name] ?? null },
    hasAttribute() { return false },
    removeAttribute() {},
    appendChild(child) { this.children.push(child) },
    removeChild() {},
    remove() {},
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    blur() {},
  })

  const documentStub = {
    visibilityState: 'visible',
    activeElement: null,
    body: makeElement('body'),
    addEventListener(type, fn) {
      const set = documentListeners.get(type) ?? new Set()
      set.add(fn)
      documentListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      documentListeners.get(type)?.delete(fn)
    },
    getElementById() { return null },
    querySelector() { return null },
    createElement(tagName) { return makeElement(tagName) },
    execCommand() { return false },
  }

  const windowStub = {
    location: { search: '', origin: 'https://gateway.example', href: 'https://gateway.example/' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    confirm() { return true },
    open() { return null },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} } },
    setInterval(fn, ms) {
      const id = nextIntervalId++
      intervals.push({ id, fn, ms, cleared: false })
      return id
    },
    clearInterval(id) {
      const entry = intervals.find((item) => item.id === id)
      if (entry) entry.cleared = true
    },
    setTimeout(fn, ms) {
      const id = nextTimeoutId++
      timeouts.set(id, { fn, ms })
      return id
    },
    clearTimeout(id) { timeouts.delete(id) },
  }

  globalThis.document = documentStub
  globalThis.window = windowStub
  globalThis.localStorage = { getItem() { return null }, setItem() {}, removeItem() {} }
  globalThis.sessionStorage = { getItem() { return null }, setItem() {}, removeItem() {} }
  globalThis.fetch = fetchImpl
  globalThis.requestAnimationFrame = (callback) => {
    const id = nextRafId++
    rafQueue.set(id, callback)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id) }

  t.after(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete globalThis[key]
      else globalThis[key] = saved[key]
    }
  })

  return {
    window: windowStub,
    document: documentStub,
    intervals,
    timeouts,
    rafQueue,
    runIntervals(ms) {
      for (const entry of intervals) {
        if (!entry.cleared && entry.ms === ms) entry.fn()
      }
    },
  }
}

function loadClientBundleModules(runtime, entries, environment) {
  const bundle = fs.readFileSync(path.join(ROOT, 'lib/client.js'), 'utf8')
  const marker = '__modules["client/index.js"](__localRequire, module, module.exports);'
  assert.ok(
    bundle.includes(marker),
    'lib/client.js is missing its module entry; run `pnpm build` before this test',
  )
  const expression = `({${Object.entries(entries)
    .map(([name, spec]) => {
      const [id, exportName] = Array.isArray(spec) ? spec : [spec, null]
      const localId = id.startsWith('./') ? id : `./${id}`
      const local = `__localRequire(${JSON.stringify(localId)})`
      return `${JSON.stringify(name)}: ${exportName === null ? local : `${local}[${JSON.stringify(exportName)}]`}`
    })
    .join(', ')}})`
  const patched = bundle.replace(marker, `return ${expression};`)
  const primitive = (name) => (props) => runtime.jsxRuntime.jsx('div', { ...props, 'data-primitive': name })
  const primitiveCache = new Map()
  const stubs = {
    react: runtime.react,
    'react/jsx-runtime': runtime.jsxRuntime,
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, {
      get: (_target, name) => {
        const key = String(name)
        if (!primitiveCache.has(key)) primitiveCache.set(key, primitive(key))
        return primitiveCache.get(key)
      },
    }),
  }
  let mod
  environment.window.__ModuleLoader__ = {
    load(registration) {
      mod = registration.factory((id) => stubs[id] ?? {})
    },
  }
  const evaluate = new Function('window', patched)
  evaluate(environment.window)
  return mod
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function settleClient(rounds = 8) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

test('client extractTextSignature concatenates textual children and ignores empty nodes', () => {
  const runtime = createMiniReactRuntime()
  const { extractTextSignature } = loadClientLiveRegionModule(runtime)
  assert.equal(extractTextSignature(null), null)
  assert.equal(extractTextSignature(undefined), null)
  assert.equal(extractTextSignature('   '), null)
  assert.equal(extractTextSignature(false), null)
  assert.equal(extractTextSignature(' bad-domain '), 'bad-domain')
  assert.equal(extractTextSignature(0), '0')
  assert.equal(extractTextSignature(['bad-', ' ', ['port', 2], null, false]), 'bad-port2')
})

test('client useAnnouncer keeps exact DOM element identity across multiple and repeated identical announcements', () => {
  const rafQueue = new Map()
  let nextRafId = 1
  const runtime = createMiniReactRuntime()
  const { useAnnouncer, SR_ONLY_STYLE } = loadClientLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id)
    },
  })

  assert.equal(SR_ONLY_STYLE.position, 'absolute')
  assert.equal(SR_ONLY_STYLE.top, 0)
  assert.equal(SR_ONLY_STYLE.left, 0)

  let api = null
  function Harness() {
    api = useAnnouncer()
    return runtime.jsxRuntime.jsx('div', { children: api.announcer })
  }

  runtime.mount(Harness)
  const initialNode = runtime.findByRole('status')
  assert.ok(initialNode, 'live region mounts before any announcement')
  assert.equal(initialNode.tagName, 'SPAN')
  assert.equal(initialNode.props['aria-live'], 'polite')
  assert.equal(initialNode.props['aria-atomic'], 'true')
  assert.equal(initialNode.props.style, SR_ONLY_STYLE)
  assert.equal(initialNode.textContent, '')

  api.announce('Copied')
  assert.strictEqual(runtime.findByRole('status'), initialNode)
  assert.equal(initialNode.textContent, 'Copied')

  // Repeated identical message clears then re-inserts on next frame without remounting
  api.announce('Copied')
  assert.strictEqual(runtime.findByRole('status'), initialNode)
  assert.equal(initialNode.textContent, '')
  assert.equal(rafQueue.size, 1)

  const [[, rafCallback]] = [...rafQueue.entries()]
  rafQueue.clear()
  rafCallback()
  assert.strictEqual(runtime.findByRole('status'), initialNode)
  assert.equal(initialNode.textContent, 'Copied')

  // Superseding a pending repeated announcement cancels the stale frame
  api.announce('Copied')
  assert.equal(rafQueue.size, 1)
  api.announce('Link copied')
  assert.equal(rafQueue.size, 0)
  assert.strictEqual(runtime.findByRole('status'), initialNode)
  assert.equal(initialNode.textContent, 'Link copied')

  // Unmount cancels a replay frame that has not run yet
  api.announce('Link copied')
  assert.equal(rafQueue.size, 1)
  runtime.unmount()
  assert.equal(rafQueue.size, 0, 'unmount cancels a pending replay frame')
})

test('client FormError and StatusNotice keep pre-mounted DOM identity and apply inline sr-only style when empty', () => {
  const runtime = createMiniReactRuntime()
  const { FormError, StatusNotice, SR_ONLY_STYLE } = loadClientLiveRegionModule(runtime)

  function Harness({ error, status }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(FormError, {
          as: 'div',
          'data-mobile-nav': 'info-error',
          children: error,
        }),
        runtime.jsxRuntime.jsx(StatusNotice, {
          className: 'zr-wizard-notice',
          'data-tone': 'ok',
          children: status,
        }),
      ],
    })
  }

  runtime.mount(Harness, { error: null, status: null })
  const alertNode = runtime.findByRole('alert')
  const statusNode = runtime.findByRole('status')
  assert.ok(alertNode && statusNode)
  assert.equal(alertNode.tagName, 'DIV')
  assert.equal(alertNode.props.style, SR_ONLY_STYLE)
  assert.equal(alertNode.props['data-mobile-nav'], undefined, 'visual data attributes omitted while empty')
  assert.equal(statusNode.props.style, SR_ONLY_STYLE)
  assert.equal(statusNode.props['aria-live'], 'polite')

  runtime.update({ error: 'Export failed', status: 'Verified' })
  assert.strictEqual(runtime.findByRole('alert'), alertNode)
  assert.equal(alertNode.props['data-mobile-nav'], 'info-error')
  assert.equal(alertNode.textContent, 'Export failed')
  assert.strictEqual(runtime.findByRole('status'), statusNode)
  assert.equal(statusNode.props.className, 'zr-wizard-notice')
  assert.equal(statusNode.props['data-tone'], 'ok')
  assert.equal(statusNode.textContent, 'Verified')

  runtime.unmount()
})

test('pwa/offline.html keeps .zb-poll mounted with role="status", aria-live="polite", aria-atomic="true" and no hidden toggling', () => {
  const html = fs.readFileSync(path.join(ROOT, 'pwa/offline.html'), 'utf8')
  assert.match(
    html,
    /<div\s+class="zb-poll"\s+data-shadow-poll\s+role="status"\s+aria-live="polite"\s+aria-atomic="true"><\/div>/,
  )
  const pollEmpty = html.match(/\.zb-poll:empty\s*\{([^}]+)\}/)
  assert.ok(pollEmpty, '.zb-poll:empty rule exists in pwa/offline.html')
  assert.match(pollEmpty[1], /position:\s*absolute;/)
  assert.match(pollEmpty[1], /top:\s*0;/)
  assert.match(pollEmpty[1], /left:\s*0;/)
  assert.match(pollEmpty[1], /clip:\s*rect\(0,\s*0,\s*0,\s*0\);/)
  assert.match(pollEmpty[1], /clip-path:\s*inset\(50%\);/)
  assert.doesNotMatch(pollEmpty[1], /display:\s*none/)
  assert.match(html, /body\s*\{[^}]*overflow-x:\s*clip;/)
  assert.doesNotMatch(html, /pollNote\.hidden\s*=/)
})

test('client useAnnouncer replays identical text through a batched commit instead of swallowing it', () => {
  const rafQueue = new Map()
  let nextRafId = 1
  const runtime = createMiniReactRuntime()
  const { useAnnouncer } = loadClientLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id)
    },
  })

  let api = null
  function Harness() {
    api = useAnnouncer()
    return runtime.jsxRuntime.jsx('div', { children: api.announcer })
  }

  runtime.mount(Harness)
  const node = runtime.findByRole('status')
  api.announce('Saved')
  assert.equal(node.textContent, 'Saved')

  // Two identical calls inside one event handler are the case React merges:
  // a clear-and-reinsert scheduled from that handler collapses into no DOM
  // text change at all, so nothing is announced.
  runtime.setBatching(true)
  api.announce('Saved')
  api.announce('Saved')
  assert.equal(node.textContent, 'Saved', 'the clear has not committed while the batch is open')
  assert.equal(rafQueue.size, 0, 'no restore frame may exist before the clear commits')
  runtime.flush()
  assert.equal(node.textContent, '', 'the clear lands as its own commit')
  assert.equal(rafQueue.size, 1, 'the restore is scheduled from the commit, not the event')
  runtime.setBatching(false)
  const [[, frame]] = [...rafQueue.entries()]
  rafQueue.clear()
  frame()
  assert.equal(node.textContent, 'Saved', 'the replay restores the text after the clear commit')
  runtime.unmount()
})

test('client useAnnouncer falls back to setTimeout without requestAnimationFrame and unmount clears it', () => {
  const timers = new Map()
  let nextTimerId = 1
  const runtime = createMiniReactRuntime()
  const { useAnnouncer } = loadClientLiveRegionModule(runtime, {
    requestAnimationFrame: undefined,
    cancelAnimationFrame: undefined,
    setTimeout(cb) {
      const id = nextTimerId++
      timers.set(id, cb)
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
  })

  let api = null
  function Harness() {
    api = useAnnouncer()
    return runtime.jsxRuntime.jsx('div', { children: api.announcer })
  }

  runtime.mount(Harness)
  const node = runtime.findByRole('status')
  api.announce('Copied')
  api.announce('Copied')
  assert.equal(node.textContent, '')
  assert.equal(timers.size, 1, 'the restore runs on a fallback timer')

  const [[timerId, callback]] = [...timers.entries()]
  timers.delete(timerId)
  callback()
  assert.equal(node.textContent, 'Copied')

  api.announce('Copied')
  assert.equal(timers.size, 1)
  runtime.unmount()
  assert.equal(timers.size, 0, 'unmount clears the fallback timer')
})

test('client useAnnouncer replays a repeat that arrives while the restore frame is pending', () => {
  const harness = createReplayHarness('raf')
  const runtime = createMiniReactRuntime()
  const { useAnnouncer } = loadClientLiveRegionModule(runtime, harness.globals)

  let api = null
  function Harness() {
    api = useAnnouncer()
    return runtime.jsxRuntime.jsx('div', { children: api.announcer })
  }

  runtime.mount(Harness)
  const node = runtime.findByRole('status')
  harness.watch(node)

  api.announce('A')
  assert.equal(node.textContent, 'A')

  runtime.setBatching(true)
  api.announce('A')
  runtime.flush()
  assert.equal(node.textContent, '')
  assert.equal(harness.queue.size, 1)

  // A second identical call while the restore is still pending must cancel the
  // stale callback and schedule a fresh one; without the clearEpoch bump this
  // state update is a no-op and the text is stranded empty.
  api.announce('A')
  runtime.flush()
  assert.equal(node.textContent, '')
  assert.equal(harness.queue.size, 1, 'the stale callback was replaced')

  runtime.setBatching(false)
  harness.runNext()
  assert.equal(node.textContent, 'A')
  runtime.unmount()
})

test('client useAnnouncer replays same-batch clear-then-announce and announce-then-announce', () => {
  for (const mode of ['raf', 'timeout']) {
    const harness = createReplayHarness(mode)
    const runtime = createMiniReactRuntime()
    const { useAnnouncer } = loadClientLiveRegionModule(runtime, harness.globals)

    let api = null
    function Harness() {
      api = useAnnouncer()
      return runtime.jsxRuntime.jsx('div', { children: api.announcer })
    }

    runtime.mount(Harness)
    const node = runtime.findByRole('status')
    harness.watch(node)
    api.announce('A')
    assert.equal(node.textContent, 'A')

    runtime.setBatching(true)
    api.clear()
    api.announce('A')
    runtime.flush()
    assert.equal(node.textContent, '', `${mode}: clear(); announce("A") must commit empty first`)
    assert.equal(harness.queue.size, 1, `${mode}: the empty commit schedules the restore`)
    runtime.setBatching(false)
    harness.runNext()
    assert.equal(node.textContent, 'A', `${mode}: clear(); announce("A") restores the text`)

    runtime.setBatching(true)
    api.announce('B')
    api.announce('A')
    runtime.flush()
    assert.equal(node.textContent, '', `${mode}: announce("B"); announce("A") must commit empty first`)
    assert.equal(harness.queue.size, 1, `${mode}: the empty commit schedules the restore`)
    runtime.setBatching(false)
    harness.runNext()
    assert.equal(node.textContent, 'A', `${mode}: announce("B"); announce("A") restores the text`)
    runtime.unmount()
  }
})

test('client StatusNotice and FormError do not clear for changed text or a decreasing sequence', () => {
  const harness = createReplayHarness('raf')
  const runtime = createMiniReactRuntime()
  const { FormError, StatusNotice } = loadClientLiveRegionModule(runtime, harness.globals)

  function Harness({ seq, text }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(StatusNotice, { announceSeq: seq, children: text }),
        runtime.jsxRuntime.jsx(FormError, { announceSeq: seq, children: text }),
      ],
    })
  }

  runtime.mount(Harness, { seq: 1, text: 'bad-domain' })
  const statusNode = runtime.findByRole('status')
  const alertNode = runtime.findByRole('alert')
  harness.watch(statusNode, alertNode)

  runtime.update({ seq: 2, text: 'bad-port' })
  assert.equal(statusNode.textContent, 'bad-port', 'different text is shown immediately, never cleared')
  assert.equal(alertNode.textContent, 'bad-port')
  assert.equal(harness.queue.size, 0)

  runtime.update({ seq: 1, text: 'bad-port' })
  assert.equal(statusNode.textContent, 'bad-port', 'a decreasing sequence never clears unchanged text')
  assert.equal(alertNode.textContent, 'bad-port')
  assert.equal(harness.queue.size, 0)
  runtime.unmount()
})

test('client StatusNotice and FormError replay unchanged text only when announceSeq advances', () => {
  const rafQueue = new Map()
  let nextRafId = 1
  let watchedNodes = []
  const runtime = createMiniReactRuntime()
  const { FormError, StatusNotice } = loadClientLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      for (const watched of watchedNodes) {
        assert.equal(watched.textContent, '', 'the clear must be committed before the restore is scheduled')
      }
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id)
    },
  })

  function Harness({ seq }) {
    return runtime.jsxRuntime.jsxs('div', {
      children: [
        runtime.jsxRuntime.jsx(StatusNotice, { announceSeq: seq, children: 'Verified' }),
        runtime.jsxRuntime.jsx(FormError, { announceSeq: seq, children: 'Export failed' }),
      ],
    })
  }

  runtime.mount(Harness, { seq: 0 })
  const statusNode = runtime.findByRole('status')
  const alertNode = runtime.findByRole('alert')
  watchedNodes = [statusNode, alertNode]
  assert.equal(statusNode.textContent, 'Verified')
  assert.equal(alertNode.textContent, 'Export failed')

  runtime.update({ seq: 1 })
  assert.equal(statusNode.textContent, '', 'the same text is cleared for one commit')
  assert.equal(alertNode.textContent, '')
  assert.equal(rafQueue.size, 2)
  const frames = [...rafQueue.values()]
  rafQueue.clear()
  for (const frame of frames) frame()
  assert.equal(statusNode.textContent, 'Verified')
  assert.equal(alertNode.textContent, 'Export failed')

  runtime.update({ seq: 1 })
  assert.equal(statusNode.textContent, 'Verified', 'an unchanged sequence never replays')
  assert.equal(rafQueue.size, 0)
  runtime.unmount()
})

test('client StatusNotice without announceSeq stays inert when only its children re-render', () => {
  const rafQueue = new Map()
  const runtime = createMiniReactRuntime()
  const { StatusNotice } = loadClientLiveRegionModule(runtime, {
    requestAnimationFrame(cb) {
      rafQueue.set(1, cb)
      return 1
    },
    cancelAnimationFrame(id) {
      rafQueue.delete(id)
    },
  })

  function Harness({ status }) {
    return runtime.jsxRuntime.jsx(StatusNotice, { children: status })
  }

  runtime.mount(Harness, { status: 'Verified' })
  const node = runtime.findByRole('status')
  runtime.update({ status: 'Verified' })
  assert.strictEqual(runtime.findByRole('status'), node)
  assert.equal(node.textContent, 'Verified')
  assert.equal(rafQueue.size, 0)
  runtime.unmount()
})

test('client mini reconciler honors JSX keys so a keyed remount is never mistaken for DOM identity', () => {
  const runtime = createMiniReactRuntime()
  const { StatusNotice } = loadClientLiveRegionModule(runtime)

  function Harness({ id }) {
    return runtime.jsxRuntime.jsx('div', {
      children: runtime.jsxRuntime.jsx(StatusNotice, { children: 'Saved' }, id),
    })
  }

  runtime.mount(Harness, { id: 'notice-a' })
  const first = runtime.findByRole('status')
  runtime.update({ id: 'notice-a' })
  assert.strictEqual(runtime.findByRole('status'), first, 'a stable key keeps the node')
  runtime.update({ id: 'notice-b' })
  assert.notStrictEqual(runtime.findByRole('status'), first, 'a new key rebuilds the node')
  runtime.unmount()
})

test('client GatewayWizard keeps the per-device alert container mounted across mismatch transitions', async (t) => {
  let peerPath = 'lan'
  const environment = createClientEnvironment(t, async (input) => {
    const target = String(input)
    if (target.endsWith('/client/peer/status')) {
      return jsonResponse({
        configured: true,
        networkId: 'net-1',
        nodeId: 'node-1',
        gatewayState: 'authorized',
        maxServers: 4,
        mountedCount: 1,
        maxPeers: 8,
        peers: [{ nodeId: 'peer-1', name: 'Peer One', mounted: true, path: peerPath, rttMs: 20 }],
      })
    }
    if (target.endsWith('/wizard/status')) {
      return jsonResponse({ ok: true, mode: 'off', publicUrl: '', gatewayActualPort: 3088 })
    }
    if (target.endsWith('/admin/status')) {
      return jsonResponse({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        dshVersion: '0.3.0-rc.1',
        gateway: { devices: [] },
        config: { values: { role: 'peer' }, sources: {} },
      })
    }
    if (target.endsWith('/admin/plugin-bridge')) return jsonResponse({ value: { plugins: [] } })
    return jsonResponse({ ok: true })
  })
  const runtime = createMiniReactRuntime()
  try {
    const mod = loadClientBundleModules(runtime, {
      GatewayWizard: ['client/wizard/GatewayWizard.js', 'GatewayWizard'],
    }, environment)
    const config = {
      subscribe: () => () => {},
      getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
      savedRoleIsClient: () => false,
      savedRoleIsPeer: () => true,
      rowRoleKnown: () => true,
      rowValue: (key) => (key === 'role' ? 'peer' : undefined),
    }
    runtime.mount(mod.GatewayWizard, {
      t: (key, vars) => (vars === undefined ? key : `${key}:${JSON.stringify(vars)}`),
      config,
      saveRowFields: async () => {},
    })
    await settleClient()

    const devicesButton = runtime.hostNodes().find(
      (node) => node.tagName === 'BUTTON' && node.textContent === 'wizard.peer.devicesModalTitle',
    )
    assert.ok(devicesButton, 'the peer overview exposes the devices modal')
    devicesButton.props.onClick()

    const beforeAlerts = runtime.hostNodes().filter((node) => node.props.role === 'alert')
    const textBefore = new Map(beforeAlerts.map((node) => [node, node.textContent]))
    assert.ok(beforeAlerts.length > 0, 'the device list already owns its alert container')

    peerPath = 'mismatch'
    const retest = runtime.hostNodes().find(
      (node) => node.tagName === 'BUTTON' && node.textContent === 'wizard.devicesModal.retest',
    )
    assert.ok(retest, 'the retest button is rendered in the devices modal')
    retest.props.onClick()
    await settleClient()

    const mismatchAlert = runtime.hostNodes().find(
      (node) => node.props.role === 'alert' && node.textContent === 'wizard.peer.mismatchNote',
    )
    assert.ok(mismatchAlert, 'the mismatch note is rendered after the status flips')
    assert.ok(beforeAlerts.includes(mismatchAlert), 'the mismatch container existed before the flip')
    assert.equal(textBefore.get(mismatchAlert), '', 'the container was empty before the flip')
    assert.equal(mismatchAlert.props.className, 'zr-wizard-notice')

    peerPath = 'lan'
    const retestAgain = runtime.hostNodes().find(
      (node) => node.tagName === 'BUTTON' && node.textContent === 'wizard.devicesModal.retest',
    )
    retestAgain.props.onClick()
    await settleClient()
    assert.ok(runtime.hostNodes().includes(mismatchAlert), 'the container survives mismatch -> lan too')
    assert.equal(mismatchAlert.textContent, '')
    assert.equal(mismatchAlert.props.className, 'sr-only')
  } finally {
    // Unmount before the t.after environment restore so no 5000ms poll timer
    // can keep the process alive after an assertion failure.
    runtime.unmount()
  }
})

test('client SettingsSection keeps the countdown out of the live region and announces only discrete state changes', async (t) => {
  const baseNow = 1_700_000_000_000
  const savedNow = Date.now
  let currentNow = baseNow
  Date.now = () => currentNow
  t.after(() => { Date.now = savedNow })

  let clientState = 'unreachable'
  const environment = createClientEnvironment(t, async (input) => {
    const target = String(input)
    if (target.endsWith('/client/status')) {
      return jsonResponse({
        state: clientState,
        nextRetryAt: clientState === 'unreachable' ? baseNow + 4000 : undefined,
        serverName: clientState === 'connected' ? 'Mac mini' : '',
        serverUrl: clientState === 'connected' ? 'https://mac.example' : '',
        servers: [],
      })
    }
    if (target.endsWith('/client/peer/status')) return jsonResponse({ configured: false, peers: [] })
    if (target.endsWith('/admin/status')) {
      return jsonResponse({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        config: { values: { role: 'client' }, sources: {} },
        gateway: { devices: [] },
      })
    }
    if (target.endsWith('/admin/plugin-bridge')) return jsonResponse({ value: { plugins: [] } })
    if (target.endsWith('/client/telemetry-preview')) {
      return jsonResponse({
        ok: true,
        enabled: false,
        effectiveEnabled: false,
        prompted: true,
        envDisabled: false,
        endpoint: null,
        recentPayloads: [],
        pendingCount: 0,
        nextSampleBatch: null,
      })
    }
    return jsonResponse({ ok: true })
  })

  const runtime = createMiniReactRuntime()
  const mod = loadClientBundleModules(runtime, {
    SettingsSection: ['client/settings/SettingsSection.js', 'SettingsSection'],
    ZenRemoteSettingsForm: ['client-data/settings-form.js', 'ZenRemoteSettingsForm'],
  }, environment)
  const rowValue = { role: 'client' }
  const form = new mod.ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'client', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  runtime.mount(mod.SettingsSection, {
    t: (key, vars) => (vars === undefined ? key : `${key}:${JSON.stringify(vars)}`),
    config: form,
    shares,
    runtime: { status: 'ready', writable: true },
    view: 'full',
  })
  await settleClient()

  const liveNodes = () => runtime.hostNodes().filter(
    (node) => node.props.role === 'status' || node.props['aria-live'] !== undefined,
  )
  const announcerNode = liveNodes().find(
    (node) => node.props.className === 'sr-only' && node.props['aria-atomic'] === 'true',
  )
  assert.ok(announcerNode, 'the page mounts exactly one announcer')
  assert.equal(announcerNode.textContent, 'settings.client.statusUnreachable')
  const statusLine = () => runtime.hostNodes().find((node) => node.props.className === 'zr-settings-status-line')
  assert.ok(statusLine().textContent.includes('settings.client.statusOfflineRetry'))
  assert.ok(statusLine().textContent.includes('"seconds":4'))
  assert.equal(statusLine().props.role, undefined, 'the ticking line is not a live region')
  assert.equal(statusLine().props['aria-live'], undefined)

  const refresh = () => {
    const button = runtime.hostNodes().find(
      (node) => node.props['data-primitive'] === 'Button' && node.textContent === 'settings.client.statusRefresh',
    )
    assert.ok(button, 'the client status refresh button is rendered')
    button.props.onClick()
  }

  const baselineCommits = runtime.liveRegionCommits()
  assert.equal(baselineCommits.at(-1), 'settings.client.statusUnreachable')
  const baselineCount = baselineCommits.length
  const assertCountdownNotLive = () => {
    for (const node of liveNodes()) {
      assert.ok(!node.textContent.includes('settings.client.statusOfflineRetry'))
      assert.ok(!node.textContent.includes('"seconds"'))
    }
  }

  for (const seconds of [3, 2, 1]) {
    currentNow += 1000
    environment.runIntervals(1000)
    // A refresh creates a fresh clientView object with the SAME wire state; the
    // state gate must stop it from re-announcing.
    refresh()
    await settleClient()
    assert.equal(
      runtime.liveRegionCommits().length,
      baselineCount,
      'every countdown tick and same-state refresh must leave the commit sequence untouched',
    )
    assert.ok(statusLine().textContent.includes(`"seconds":${seconds}`), `visible countdown shows ${seconds}s`)
    assertCountdownNotLive()
  }

  clientState = 'connected'
  refresh()
  await settleClient()
  const afterStateChange = runtime.liveRegionCommits()
  assert.equal(afterStateChange.length, baselineCount + 1, 'one discrete state change commits exactly one new announcement')
  assert.equal(afterStateChange.at(-1), 'settings.client.statusConnectedName:{"serverName":"Mac mini"}')
  assert.equal(announcerNode.textContent, 'settings.client.statusConnectedName:{"serverName":"Mac mini"}')
  assertCountdownNotLive()
  runtime.unmount()
})
