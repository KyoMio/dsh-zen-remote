import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLIENT_BUNDLE_PATH = join(ROOT, 'lib', 'client.js')
const ENTRY_MARKER = '__modules["client/index.js"](__localRequire, module, module.exports);'
const EXPORT_RETURN_MARKER = 'return module.exports; } });'

let cachedBundleSource = null

export function getClientBundleSource() {
  if (cachedBundleSource === null) {
    const source = readFileSync(CLIENT_BUNDLE_PATH, 'utf8')
    assert.ok(
      source.includes(ENTRY_MARKER),
      'lib/client.js is missing its module entry; run `pnpm build` before this test',
    )
    cachedBundleSource = source
  }
  return cachedBundleSource
}

function toStubResolver(stubs) {
  if (typeof stubs === 'function') return stubs
  const map = stubs ?? {}
  return (id) => map[id] ?? {}
}

function normalizeEntryId(id) {
  return id.startsWith('./') ? id : `./${id}`
}

export function loadClientModule(entry, stubs = {}, winExtras = {}) {
  const bundle = getClientBundleSource()
  const patched = bundle.replace(
    ENTRY_MARKER,
    `return __localRequire(${JSON.stringify(normalizeEntryId(entry))});`,
  )
  const resolveStub = toStubResolver(stubs)
  let mod
  new Function('window', patched)({
    ...winExtras,
    __ModuleLoader__: {
      load(reg) {
        mod = reg.factory(resolveStub)
      },
    },
  })
  return mod
}

export function loadClientModules(entries, stubs = {}, winExtras = {}) {
  const bundle = getClientBundleSource()
  const expression = `({${Object.entries(entries)
    .map(([name, spec]) => {
      const [id, exportName] = Array.isArray(spec) ? spec : [spec, null]
      const local = `__localRequire(${JSON.stringify(normalizeEntryId(id))})`
      return `${JSON.stringify(name)}: ${exportName === null ? local : `${local}[${JSON.stringify(exportName)}]`}`
    })
    .join(', ')}})`
  const patched = bundle.replace(ENTRY_MARKER, `return ${expression};`)
  const resolveStub = toStubResolver(stubs)
  let mods
  new Function('window', patched)({
    ...winExtras,
    __ModuleLoader__: {
      load(reg) {
        mods = reg.factory(resolveStub)
      },
    },
  })
  return mods
}

export function loadClientBundleInContext({ sandbox = {}, stubs = {} } = {}) {
  const bundle = getClientBundleSource()
  assert.ok(
    bundle.includes(EXPORT_RETURN_MARKER),
    'lib/client.js is missing its module export return marker; run `pnpm build` before this test',
  )
  const captured = { loader: null }
  const { window: windowExtras = {}, ...restSandbox } = sandbox
  const context = {
    console,
    URLSearchParams,
    ...restSandbox,
    window: {
      ...windowExtras,
      __ModuleLoader__: {
        load(entry) {
          captured.loader = entry
        },
      },
    },
  }
  const instrumented = bundle.replace(
    EXPORT_RETURN_MARKER,
    'return { exports: module.exports, localRequire: __localRequire }; } });',
  )
  vm.runInNewContext(instrumented, context)
  assert.ok(captured.loader, 'client bundle must register with __ModuleLoader__')
  return captured.loader.factory(toStubResolver(stubs))
}

export function makeJsxRuntime({ defaultProps, onCreate } = {}) {
  const create = (type, props) => {
    const node = { type, props: props ?? defaultProps }
    if (onCreate !== undefined) onCreate(node)
    return node
  }
  return {
    jsx: create,
    jsxs: create,
    Fragment: Symbol('Fragment'),
  }
}

function depsChanged(prev, next) {
  return (
    !Array.isArray(prev) ||
    !Array.isArray(next) ||
    prev.length !== next.length ||
    next.some((value, i) => !Object.is(value, prev[i]))
  )
}

export function createHookRuntime({ useLayoutEffect = () => {}, expand: defaultExpand } = {}) {
  const hooks = []
  const syncSlots = []
  let hookIdx = 0
  let idSeq = 0
  let dirty = false
  let pendingEffects = []

  function resetHooks() {
    hookIdx = 0
    idSeq = 0
    dirty = false
  }

  function runEffects() {
    const batch = pendingEffects
    pendingEffects = []
    for (const { i, fn, deps } of batch) {
      const prev = hooks[i]
      if (prev !== undefined && !depsChanged(prev.deps, deps)) continue
      if (typeof prev?.cleanup === 'function') prev.cleanup()
      const cleanup = fn()
      hooks[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
    }
  }

  function cleanup() {
    for (const slot of syncSlots) {
      if (typeof slot.unsubscribe === 'function') slot.unsubscribe()
    }
    syncSlots.length = 0
    for (const hook of hooks) {
      if (typeof hook?.cleanup === 'function') {
        hook.cleanup()
        hook.cleanup = undefined
      }
    }
    pendingEffects = []
  }

  const react = {
    useId: () => `:r${idSeq++}:`,
    useState(init) {
      const i = hookIdx++
      if (hooks[i] === undefined) {
        hooks[i] = { value: typeof init === 'function' ? init() : init }
      }
      const slot = hooks[i]
      const setState = (next) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) {
          slot.value = value
          dirty = true
        }
      }
      return [slot.value, setState]
    },
    useRef(init) {
      const i = hookIdx++
      if (hooks[i] === undefined) hooks[i] = { current: init }
      return hooks[i]
    },
    useCallback(fn, deps) {
      const i = hookIdx++
      const prev = hooks[i]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        hooks[i] = { fn, deps }
      }
      return hooks[i].fn
    },
    useMemo(fn, deps) {
      const i = hookIdx++
      const prev = hooks[i]
      if (prev === undefined || depsChanged(prev.deps, deps)) {
        hooks[i] = { value: fn(), deps }
      }
      return hooks[i].value
    },
    useEffect(fn, deps) {
      const i = hookIdx++
      pendingEffects.push({ i, fn, deps })
    },
    useLayoutEffect,
    useSyncExternalStore(subscribe, getSnapshot) {
      const i = hookIdx++
      const value = getSnapshot()
      if (typeof subscribe === 'function') {
        let slot = hooks[i]
        if (slot === undefined) {
          slot = { subscribe, unsubscribe: subscribe(() => {}) }
          hooks[i] = slot
          syncSlots.push(slot)
        } else if (slot.subscribe !== subscribe) {
          if (typeof slot.unsubscribe === 'function') slot.unsubscribe()
          slot.subscribe = subscribe
          slot.unsubscribe = subscribe(() => {})
        }
      }
      return value
    },
  }

  const runtime = {
    react,
    resetHooks,
    runEffects,
    render(component, props, { expand = defaultExpand } = {}) {
      resetHooks()
      const raw = props === undefined ? component() : component(props)
      const tree = expand !== undefined ? normalizeTree(raw, { expand }) : raw
      runEffects()
      return tree
    },
    async settle(renderFn, checks = 8) {
      for (let i = 0; i < checks; i += 1) {
        renderFn()
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (!dirty) break
      }
      return renderFn()
    },
    isDirty: () => dirty,
    resetDirty: () => { dirty = false },
    cleanup,
    dispose: cleanup,
  }
  return runtime
}

export function isElement(node) {
  return node !== null && typeof node === 'object' && 'type' in node && 'props' in node
}

function shouldExpand(type, expand) {
  if (typeof type !== 'function' || expand === undefined || expand === null || expand === false) {
    return false
  }
  if (expand === true) return true
  if (typeof expand === 'function') return Boolean(expand(type))
  if (expand instanceof Set) return expand.has(type.name)
  if (Array.isArray(expand)) return expand.includes(type.name)
  return false
}

export function normalizeTree(node, { expand } = {}) {
  if (Array.isArray(node)) return node.flatMap((child) => normalizeTree(child, { expand }))
  if (!isElement(node)) return node
  if (shouldExpand(node.type, expand)) {
    return normalizeTree(node.type(node.props), { expand })
  }
  const props = node.props ?? {}
  if (Object.prototype.hasOwnProperty.call(props, 'children')) {
    return { ...node, props: { ...props, children: normalizeTree(props.children, { expand }) } }
  }
  return node
}

export function renderTree(node) {
  if (node == null || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(renderTree).filter((x) => x != null)
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    return renderTree(node.type(node.props))
  }
  const { children, ...rest } = node.props ?? {}
  return {
    type: node.type,
    props: rest,
    children: children === undefined
      ? []
      : (Array.isArray(children) ? children : [children]).flatMap((c) => {
          const r = renderTree(c)
          return r == null ? [] : (Array.isArray(r) ? r : [r])
        }),
  }
}

export function findAll(node, predicate, options = {}, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, options, out)
    return out
  }
  if (shouldExpand(node.type, options.expand)) {
    return findAll(node.type(node.props), predicate, options, out)
  }
  if (predicate(node)) out.push(node)
  if (node.props?.children !== undefined) {
    findAll(node.props.children, predicate, options, out)
  } else if (Array.isArray(node.children)) {
    for (const child of node.children) findAll(child, predicate, options, out)
  }
  return out
}

export function findOne(root, predicate, options = {}) {
  const all = findAll(root, predicate, options)
  assert.ok(all.length >= 1, 'expected rendered element not found')
  return all[0]
}

export function textOf(node, options = {}) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => textOf(child, options)).join('')
  if (typeof node === 'object') {
    if (shouldExpand(node.type, options.expand)) {
      return textOf(node.type(node.props), options)
    }
    if (node.props?.children !== undefined) {
      return textOf(node.props.children, options)
    }
    if (Array.isArray(node.children)) {
      return textOf(node.children, options)
    }
  }
  return ''
}
