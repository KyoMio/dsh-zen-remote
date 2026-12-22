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
    if (children === null || children === undefined || typeof children === 'boolean') return []
    const arr = Array.isArray(children) ? children : [children]
    const flat = []
    for (const item of arr) {
      if (item === null || item === undefined || typeof item === 'boolean') continue
      if (Array.isArray(item)) flat.push(...normalizeChildren(item))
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
      const sameType = prevFiber && prevFiber.type === element.type
      if (!sameType) unmountFiber(prevFiber)
      const fiber = sameType
        ? prevFiber
        : { kind: 'component', type: element.type, hooks: [], children: [] }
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

    const sameTag = prevFiber && prevFiber.kind === 'host' && prevFiber.type === element.type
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
    domNode.textContent = extractText(element.props?.children)
    return { kind: 'host', type: element.type, domNode, children }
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
    rootFiber = reconcile(rootFiber, { type: rootComponent, props: rootProps })
    flushEffects()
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
          rerender()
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
  }

  const jsxRuntime = {
    jsx: (type, props) => ({ type, props: props ?? {} }),
    jsxs: (type, props) => ({ type, props: props ?? {} }),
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
    unmount() {
      unmountFiber(rootFiber)
      rootFiber = null
      rootComponent = null
      rootProps = null
    },
    findByRole(role) {
      return collectHostNodes(rootFiber).find((n) => n.props.role === role) ?? null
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
    transpiled,
  )
  fn(
    requireFn,
    moduleObj,
    moduleObj.exports,
    globals.requestAnimationFrame,
    globals.cancelAnimationFrame,
  )
  return moduleObj.exports
}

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

  runtime.unmount()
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
  assert.doesNotMatch(html, /pollNote\.hidden\s*=/)
})
