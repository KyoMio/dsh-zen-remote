import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  classifyRemoteWorkspaceMenuLabel,
  classifyStructuredMenuItem,
  normalizeRemoteWorkspaceGuardLang,
  remoteCopyPathNotice,
  remoteWorkspaceActionHint,
} from '../src/client-data/remote-workspace-guard.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../src/client/client-config.ts'
import {
  REMOTE_WS_HIDDEN_ITEM_ATTR,
  REMOTE_WS_HINT_TOAST_VALUE,
  REMOTE_WS_UNSUPPORTED_ITEM_ATTR,
  installRemoteWorkspaceGuard,
} from '../src/client/effects/remote-workspace-guard.ts'
import { REMOTE_SESSION_CSS } from '../src/client/styles/remote-session.css.ts'

test('classifyRemoteWorkspaceMenuLabel and remoteWorkspaceActionHint classify edit/rename/delete and leave allowed actions untouched', () => {
  assert.equal(normalizeRemoteWorkspaceGuardLang('zh-CN'), 'zh')
  assert.equal(normalizeRemoteWorkspaceGuardLang('en-US'), 'en')
  assert.equal(normalizeRemoteWorkspaceGuardLang(undefined), 'en')

  assert.equal(classifyRemoteWorkspaceMenuLabel('Edit Workspace…'), 'edit')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Edit Workspace...'), 'edit')
  assert.equal(classifyRemoteWorkspaceMenuLabel('编辑工作区…'), 'edit')
  assert.equal(classifyRemoteWorkspaceMenuLabel('编辑工作区'), 'edit')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Rename'), 'rename')
  assert.equal(classifyRemoteWorkspaceMenuLabel('重命名'), 'rename')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Delete'), 'delete')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Remove Workspace'), 'delete')
  assert.equal(classifyRemoteWorkspaceMenuLabel('移除工作区'), 'delete')

  assert.equal(classifyRemoteWorkspaceMenuLabel('New Session'), undefined)
  assert.equal(classifyRemoteWorkspaceMenuLabel('新建会话'), undefined)
  assert.equal(classifyRemoteWorkspaceMenuLabel('Archive'), undefined)
  assert.equal(classifyRemoteWorkspaceMenuLabel(''), undefined)

  assert.match(remoteWorkspaceActionHint('edit', 'zh'), /编辑远程工作区/)
  assert.match(remoteWorkspaceActionHint('rename', 'zh'), /重命名远程工作区/)
  assert.match(remoteWorkspaceActionHint('delete', 'zh'), /删除远程工作区/)
  assert.match(remoteWorkspaceActionHint('edit', 'en'), /Editing remote workspaces/)
  assert.match(remoteWorkspaceActionHint('rename', 'en'), /Renaming remote workspaces/)
  assert.match(remoteWorkspaceActionHint('delete', 'en'), /Deleting remote workspaces/)
})

function createMockDom() {
  const docListeners = new Map()
  const winListeners = new Map()
  const observers = []
  let batchDepth = 0
  let pendingBatch = []

  function observerWantsRecord(obs, record) {
    if (obs.disconnected) return false
    const opts = obs.options ?? { childList: true }
    if (record.type === 'childList') return opts.childList !== false
    if (record.type === 'attributes') {
      if (!opts.attributes) return false
      if (Array.isArray(opts.attributeFilter)) {
        return opts.attributeFilter.includes(record.attributeName)
      }
      return true
    }
    return false
  }

  function notifyObservers(record) {
    if (batchDepth > 0) {
      pendingBatch.push(record)
      return
    }
    for (const obs of [...observers]) {
      if (observerWantsRecord(obs, record)) {
        obs.cb([record], obs)
      }
    }
  }

  function batchMutations(fn) {
    batchDepth += 1
    try {
      return fn()
    } finally {
      batchDepth -= 1
      if (batchDepth === 0 && pendingBatch.length > 0) {
        const records = pendingBatch
        pendingBatch = []
        for (const obs of [...observers]) {
          const matched = records.filter((record) => observerWantsRecord(obs, record))
          if (matched.length > 0) {
            obs.cb(matched, obs)
          }
        }
      }
    }
  }

  function matchesSingle(el, sel) {
    const trimmed = sel.trim()
    if (trimmed === '') return false
    let rest = trimmed
    const tagMatch = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest)
    if (tagMatch) {
      if (el.tagName !== tagMatch[0].toUpperCase()) return false
      rest = rest.slice(tagMatch[0].length)
    }
    const attrRe = /^\[([a-zA-Z0-9_-]+)(?:(\^)?="([^"]*)")?\]/
    while (rest.length > 0) {
      const m = attrRe.exec(rest)
      if (!m) return false
      const [, attrName, op, expected] = m
      if (expected === undefined) {
        if (!el.hasAttribute(attrName)) return false
      } else {
        const actual = el.getAttribute(attrName)
        if (actual === null) return false
        if (op === '^') {
          if (!actual.startsWith(expected)) return false
        } else if (actual !== expected) {
          return false
        }
      }
      rest = rest.slice(m[0].length)
    }
    return true
  }

  function makeEl(tag, attrs = {}, text = '') {
    const map = new Map(Object.entries(attrs))
    const dataset = {}
    const styleBacking = { cssText: '' }
    let el
    const style = new Proxy(styleBacking, {
      set(target, prop, value) {
        target[prop] = value
        if (el !== undefined && el.isConnected) {
          notifyObservers({ type: 'attributes', target: el, attributeName: 'style' })
        }
        return true
      },
    })
    el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentElement: null,
      children: [],
      textContent: text,
      dataset,
      style,
      get isConnected() {
        let cur = this
        while (cur) {
          if (cur === body || cur === documentElement) return true
          cur = cur.parentElement
        }
        return false
      },
      getAttribute(name) {
        if (name === 'data-zen-remote' && dataset.zenRemote !== undefined) return dataset.zenRemote
        return map.has(name) ? map.get(name) : null
      },
      setAttribute(name, value) {
        map.set(name, String(value))
        if (this.isConnected) {
          notifyObservers({ type: 'attributes', target: this, attributeName: name })
        }
      },
      hasAttribute(name) {
        if (name === 'data-zen-remote' && dataset.zenRemote !== undefined) return true
        return map.has(name)
      },
      removeAttribute(name) {
        const existed = map.delete(name)
        if (existed && this.isConnected) {
          notifyObservers({ type: 'attributes', target: this, attributeName: name })
        }
      },
      appendChild(child) {
        child.parentElement = this
        this.children.push(child)
        notifyObservers({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] })
        return child
      },
      remove() {
        if (this.parentElement) {
          const parent = this.parentElement
          const idx = parent.children.indexOf(this)
          if (idx >= 0) parent.children.splice(idx, 1)
          this.parentElement = null
          notifyObservers({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] })
        }
      },
      matches(selector) {
        return selector.split(',').some((s) => matchesSingle(this, s.trim()))
      },
      closest(selector) {
        let cur = this
        while (cur) {
          if (cur.matches(selector)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null
      },
      querySelectorAll(selector) {
        const out = []
        const walk = (node) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child)
            walk(child)
          }
        }
        walk(this)
        return out
      },
    }
    return el
  }

  const body = makeEl('body')
  const documentElement = makeEl('html', { lang: 'zh-CN' })
  const dispatched = []
  const doc = {
    body,
    documentElement,
    createElement(tag) {
      return makeEl(tag)
    },
    querySelectorAll(selector) {
      return body.querySelectorAll(selector)
    },
    addEventListener(type, fn, capture) {
      const key = `${type}:${capture ? 'c' : 'b'}`
      const list = docListeners.get(key) ?? []
      list.push(fn)
      docListeners.set(key, list)
    },
    removeEventListener(type, fn, capture) {
      const key = `${type}:${capture ? 'c' : 'b'}`
      const list = docListeners.get(key) ?? []
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent(ev) {
      dispatched.push(ev)
      const list = [...(docListeners.get(`${ev.type}:c`) ?? [])]
      for (const fn of list) {
        fn(ev)
        if (ev._immediateStopped) break
      }
      return !ev.defaultPrevented
    },
  }

  const win = {
    addEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      list.push(fn)
      winListeners.set(type, list)
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type) ?? []
      const idx = list.indexOf(fn)
      if (idx >= 0) list.splice(idx, 1)
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) {
        fn(ev)
      }
      return true
    },
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.options = null
      observers.push(this)
    }
    observe(_target, options = {}) {
      this.options = options
    }
    disconnect() {
      this.disconnected = true
    }
  }

  class MockKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type
      this.key = init.key ?? ''
    }
  }

  function makeEvent(type, target, extra = {}) {
    return {
      type,
      target,
      defaultPrevented: false,
      propagationStopped: false,
      _immediateStopped: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
      stopImmediatePropagation() {
        this.propagationStopped = true
        this._immediateStopped = true
      },
      ...extra,
    }
  }

  function makeWorkspaceMenu(parent, opts = {}) {
    const menu = makeEl('div', { 'data-context-menu': '', ...(opts.id ? { id: opts.id } : {}) })
    const newSessionItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '新建会话'))
    const editItem = menu.appendChild(
      makeEl('button', { role: 'menuitem', ...(opts.editTitle !== undefined ? { title: opts.editTitle } : {}) }, '编辑工作区…'),
    )
    const renameItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '重命名'))
    const deleteItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '删除工作区'))
    parent.appendChild(menu)
    return { menu, newSessionItem, editItem, renameItem, deleteItem }
  }

  return { doc, win, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations, dispatched, observers, MockMutationObserver, MockKeyboardEvent }
}

function installMockGlobals(t, dom) {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevMO = globalThis.MutationObserver
  const prevKE = globalThis.KeyboardEvent
  const cleanups = []
  t.after(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn?.()
    }
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.MutationObserver = prevMO
    globalThis.KeyboardEvent = prevKE
  })
  globalThis.document = dom.doc
  globalThis.window = dom.win
  globalThis.MutationObserver = dom.MockMutationObserver
  globalThis.KeyboardEvent = dom.MockKeyboardEvent
  return {
    trackCleanup(fn) {
      cleanups.push(fn)
    },
  }
}

test('installRemoteWorkspaceGuard scopes annotation to the opened remote menu, restores original titles, and stays inactive on host', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, dispatched, observers } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))
  const localRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:local-ws-1' }))
  const localMenuBtn = localRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  // Pre-existing unrelated context menu already in the DOM before triggering the remote row.
  const unrelated = makeWorkspaceMenu(body, { editTitle: 'Unrelated edit tooltip' })

  let cleanup
  const ctx = {
    effect(fn) {
      cleanup = fn()
      trackCleanup(() => cleanup?.())
    },
  }
  const hints = []
  let lang = 'zh'
  installRemoteWorkspaceGuard(ctx, {
    probeRole: async () => 'client',
    lang: () => lang,
    toastDurationMs: 60_000,
    onHint: (kind, message) => hints.push({ kind, message }),
  })
  await new Promise((r) => setTimeout(r, 0))

  // 1. Trigger remote row and mount its context menu: ONLY the newly opened remote menu is annotated.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const remoteMenu = makeWorkspaceMenu(body, { editTitle: 'Original edit tooltip' })

  assert.equal(unrelated.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(unrelated.editItem.getAttribute('title'), 'Unrelated edit tooltip')
  const unrelatedClick = makeEvent('click', unrelated.editItem)
  doc.dispatchEvent(unrelatedClick)
  assert.equal(unrelatedClick.defaultPrevented, false, 'clicks in unrelated context menu must not be intercepted')

  assert.equal(remoteMenu.newSessionItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(remoteMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(remoteMenu.renameItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'rename')
  assert.equal(remoteMenu.deleteItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'delete')
  assert.match(remoteMenu.editItem.getAttribute('title') ?? '', /编辑远程工作区/)
  assert.match(remoteMenu.renameItem.getAttribute('title') ?? '', /重命名远程工作区/)

  // 2. Clicking "New Session" on remote workspace is NOT intercepted.
  const newSessionClick = makeEvent('click', remoteMenu.newSessionItem)
  doc.dispatchEvent(newSessionClick)
  assert.equal(newSessionClick.defaultPrevented, false)
  assert.equal(hints.length, 0)

  // 3. Clicking "Edit Workspace…" on remote workspace IS intercepted, restores original titles, shows toast, and dispatches Escape.
  const editClick = makeEvent('click', remoteMenu.editItem)
  doc.dispatchEvent(editClick)
  assert.equal(editClick.defaultPrevented, true)
  assert.equal(editClick.propagationStopped, true)
  assert.equal(remoteMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(remoteMenu.editItem.getAttribute('title'), 'Original edit tooltip', 'existing title must be restored')
  assert.equal(remoteMenu.renameItem.hasAttribute('title'), false, 'absent title must be removed on restore')
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'edit')
  assert.match(hints[0].message, /编辑远程工作区/)
  assert.ok(dispatched.some((e) => e.type === 'keydown' && e.key === 'Escape'))
  const toasts = body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE)
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].getAttribute('role'), 'status')
  assert.equal(toasts[0].getAttribute('aria-live'), 'polite')
  assert.equal(toasts[0].textContent, hints[0].message)
  remoteMenu.menu.remove()

  // 4. Closing a remote menu without clicking an unsupported item also restores original titles.
  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  const remoteMenu2 = makeWorkspaceMenu(body, { editTitle: 'Keep me' })
  assert.match(remoteMenu2.editItem.getAttribute('title') ?? '', /编辑远程工作区/)
  remoteMenu2.menu.remove()
  assert.equal(remoteMenu2.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(remoteMenu2.editItem.getAttribute('title'), 'Keep me')
  assert.equal(remoteMenu2.renameItem.hasAttribute('title'), false)

  // 5. Switching language to English yields English hint for Delete.
  lang = 'en'
  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  const remoteMenu3 = makeWorkspaceMenu(body)
  const delClick = makeEvent('click', remoteMenu3.deleteItem)
  doc.dispatchEvent(delClick)
  assert.equal(delClick.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'delete')
  assert.match(hints[1].message, /Deleting remote workspaces/)
  remoteMenu3.menu.remove()

  // 6. Interacting with a local workspace clears annotations, restores titles, and never intercepts clicks.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const remoteMenu4 = makeWorkspaceMenu(body, { editTitle: 'Restore on row switch' })
  assert.equal(remoteMenu4.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  doc.dispatchEvent(makeEvent('pointerdown', localMenuBtn))
  assert.equal(remoteMenu4.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(remoteMenu4.editItem.getAttribute('title'), 'Restore on row switch')
  remoteMenu4.menu.remove()

  const localMenu = makeWorkspaceMenu(body)
  const localEditClick = makeEvent('click', localMenu.editItem)
  doc.dispatchEvent(localEditClick)
  assert.equal(localEditClick.defaultPrevented, false)
  assert.equal(hints.length, 2)
  localMenu.menu.remove()

  // 7. Cleanup removes toast, restores titles, and disconnects observer.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const remoteMenu5 = makeWorkspaceMenu(body, { editTitle: 'Restore on unmount' })
  assert.equal(remoteMenu5.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  cleanup()
  assert.equal(remoteMenu5.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(remoteMenu5.editItem.getAttribute('title'), 'Restore on unmount')
  assert.equal(body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE).length, 0)
  assert.equal(observers[0].disconnected, true)
  remoteMenu5.menu.remove()

  // 8. Host role stays completely inactive (zero annotations, zero interception).
  let hostCleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        hostCleanup = fn()
        trackCleanup(() => hostCleanup?.())
      },
    },
    { probeRole: async () => 'host', lang: () => 'en' },
  )
  await new Promise((r) => setTimeout(r, 0))
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const hostMenu = makeWorkspaceMenu(body)
  assert.equal(hostMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  const hostEditClick = makeEvent('click', hostMenu.editItem)
  doc.dispatchEvent(hostEditClick)
  assert.equal(hostEditClick.defaultPrevented, false)
  hostMenu.menu.remove()
  hostCleanup()
})

test('installRemoteWorkspaceGuard handles keyboard menu activation (Enter / Space) and remote-to-local focus switches without stale blocking', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))
  const localRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:local-ws-1' }))
  const localMenuBtn = localRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Opening remote menu via keyboard Enter annotates and intercepts Enter on Rename.
  doc.dispatchEvent(makeEvent('focusin', remoteMenuBtn))
  doc.dispatchEvent(makeEvent('keydown', remoteMenuBtn, { key: 'Enter' }))
  const enterMenu = makeWorkspaceMenu(body, { editTitle: 'Edit ws' })
  assert.equal(enterMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(enterMenu.renameItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'rename')
  const renameEnter = makeEvent('keydown', enterMenu.renameItem, { key: 'Enter' })
  doc.dispatchEvent(renameEnter)
  assert.equal(renameEnter.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'rename')
  assert.equal(enterMenu.editItem.getAttribute('title'), 'Edit ws')
  enterMenu.menu.remove()

  // 2. Opening remote menu via keyboard Space annotates and intercepts Space on Edit.
  doc.dispatchEvent(makeEvent('keydown', remoteMenuBtn, { key: ' ' }))
  const spaceMenu = makeWorkspaceMenu(body)
  assert.equal(spaceMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const editSpace = makeEvent('keydown', spaceMenu.editItem, { key: ' ' })
  doc.dispatchEvent(editSpace)
  assert.equal(editSpace.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'edit')
  spaceMenu.menu.remove()

  // 3. Tabbing from remote row to local row + Enter must NOT falsely block local Rename/Edit.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  doc.dispatchEvent(makeEvent('focusin', localMenuBtn))
  doc.dispatchEvent(makeEvent('keydown', localMenuBtn, { key: 'Enter' }))
  const localMenu = makeWorkspaceMenu(body)
  assert.equal(localMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(localMenu.renameItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  const localRenameEnter = makeEvent('keydown', localMenu.renameItem, { key: 'Enter' })
  doc.dispatchEvent(localRenameEnter)
  assert.equal(localRenameEnter.defaultPrevented, false)
  const localEditClick = makeEvent('click', localMenu.editItem)
  doc.dispatchEvent(localEditClick)
  assert.equal(localEditClick.defaultPrevented, false)
  assert.equal(hints.length, 2)
  localMenu.menu.remove()
})

test('installRemoteWorkspaceGuard refreshes role on CLIENT_CONFIG_CHANGED_EVENT (bypassing probe cache) and ignores out-of-order probes', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, win, body, makeEl, makeEvent, makeWorkspaceMenu, observers } = dom

  const prevFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = prevFetch
  })

  let currentServerRole = 'client'
  let fetchCount = 0
  globalThis.fetch = async () => {
    fetchCount += 1
    return {
      ok: true,
      json: async () => ({ role: currentServerRole }),
    }
  }

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  // 1. Uses default probeClientConfigRole; hot-switching to host via CLIENT_CONFIG_CHANGED_EVENT
  //    must bypass probeAnswer cache, restore titles, disconnect observer, and stop intercepting.
  let cleanup1
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup1 = fn()
        trackCleanup(() => cleanup1?.())
      },
    },
    { lang: () => 'en', toastDurationMs: 60_000 },
  )
  await new Promise((r) => setTimeout(r, 0))
  const fetchesAfterInit = fetchCount
  assert.ok(fetchesAfterInit >= 1)

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const menu1 = makeWorkspaceMenu(body, { editTitle: 'Before role switch' })
  assert.equal(menu1.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Hot-switch to host.
  currentServerRole = 'host'
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  await new Promise((r) => setTimeout(r, 0))

  assert.equal(fetchCount, fetchesAfterInit + 1, 'CLIENT_CONFIG_CHANGED_EVENT must refetch bypassing module cache')
  assert.equal(observers[0].disconnected, true, 'observer must be disconnected after switching to host')
  assert.equal(menu1.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(menu1.editItem.getAttribute('title'), 'Before role switch', 'title must be restored on role switch')
  const clickAfterHost = makeEvent('click', menu1.editItem)
  doc.dispatchEvent(clickAfterHost)
  assert.equal(clickAfterHost.defaultPrevented, false, 'clicks must not be intercepted after switching to host')
  menu1.menu.remove()
  cleanup1()

  // 2. Out-of-order probe responses: a slow stale 'client' probe resolving AFTER a newer 'host' probe
  //    must NOT re-enable the guard.
  const resolvers = []
  let cleanup2
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup2 = fn()
        trackCleanup(() => cleanup2?.())
      },
    },
    {
      probeRole: (refetch) => new Promise((resolve) => {
        resolvers.push({ refetch: Boolean(refetch), resolve })
      }),
      lang: () => 'en',
      toastDurationMs: 60_000,
    },
  )
  assert.equal(resolvers.length, 1)
  assert.equal(resolvers[0].refetch, false)

  // Trigger config change before initial probe resolves.
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  assert.equal(resolvers.length, 2)
  assert.equal(resolvers[1].refetch, true)

  // Newer 'host' probe resolves first.
  resolvers[1].resolve('host')
  await new Promise((r) => setTimeout(r, 0))

  // Stale 'client' probe resolves second — must be ignored!
  resolvers[0].resolve('client')
  await new Promise((r) => setTimeout(r, 0))

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const menu2 = makeWorkspaceMenu(body)
  assert.equal(menu2.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'stale client probe must not re-enable guard')
  const click2 = makeEvent('click', menu2.editItem)
  doc.dispatchEvent(click2)
  assert.equal(click2.defaultPrevented, false)
  menu2.menu.remove()
  cleanup2()
})

test('installRemoteWorkspaceGuard re-arms on repeated same-row trigger when menu is replaced (sequential and batched mutations)', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Open initial menu, then right-click the same remote row while menu1 is still mounted.
  //    Host mounts menu2 alongside menu1 and then removes menu1 in a separate mutation.
  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  const menu1 = makeWorkspaceMenu(body, { editTitle: 'Menu 1 title' })
  assert.equal(menu1.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  assert.equal(menu1.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'existing menu stays guarded as fallback until replaced')

  const menu2 = makeWorkspaceMenu(body, { editTitle: 'Menu 2 title' })
  assert.equal(menu1.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'old menu annotations cleared once replacement mounts')
  assert.equal(menu1.editItem.getAttribute('title'), 'Menu 1 title')
  assert.equal(menu2.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'newly mounted replacement menu must be annotated')
  menu1.menu.remove()
  assert.equal(menu2.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'removing old menu must not disarm replacement menu')

  const click2 = makeEvent('click', menu2.editItem)
  doc.dispatchEvent(click2)
  assert.equal(click2.defaultPrevented, true, 'replacement menu must still intercept edit click')
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'edit')
  menu2.menu.remove()

  // 2. Same replacement delivered in a single batched MutationObserver callback (add menu4 + remove menu3).
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const menu3 = makeWorkspaceMenu(body, { editTitle: 'Menu 3 title' })
  assert.equal(menu3.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  let menu4
  batchMutations(() => {
    menu4 = makeWorkspaceMenu(body, { editTitle: 'Menu 4 title' })
    menu3.menu.remove()
  })
  assert.equal(menu4.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const click4 = makeEvent('click', menu4.renameItem)
  doc.dispatchEvent(click4)
  assert.equal(click4.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'rename')
  menu4.menu.remove()
})

test('installRemoteWorkspaceGuard prefers explicit aria-controls/aria-owns over DOM order and ignores pre-existing nested menus', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'remote-ws-menu-1' }, '...'),
  )
  const btnIcon = remoteMenuBtn.appendChild(makeEl('span', {}, 'icon'))
  const remoteOwnsBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-owns': 'aux-id remote-ws-menu-2' }, 'more'),
  )

  // Pre-existing unrelated menu nested inside the remote treeitem before trigger runs.
  const preExistingNested = makeWorkspaceMenu(remoteRow, { id: 'nested-preexisting', editTitle: 'Pre-existing nested' })

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Trigger via child icon inside aria-controls button; two new menus mount in the same batch
  //    with the unrelated menu LAST in DOM order.
  doc.dispatchEvent(makeEvent('pointerdown', btnIcon))
  assert.equal(preExistingNested.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'pre-existing nested menu must not be grabbed')

  let targetMenu
  let unrelatedMenu
  batchMutations(() => {
    targetMenu = makeWorkspaceMenu(body, { id: 'remote-ws-menu-1', editTitle: 'Target edit' })
    unrelatedMenu = makeWorkspaceMenu(body, { id: 'unrelated-menu-last', editTitle: 'Unrelated edit' })
  })

  assert.equal(targetMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(unrelatedMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(unrelatedMenu.editItem.getAttribute('title'), 'Unrelated edit')

  const unrelatedClick = makeEvent('click', unrelatedMenu.editItem)
  doc.dispatchEvent(unrelatedClick)
  assert.equal(unrelatedClick.defaultPrevented, false)

  const targetClick = makeEvent('click', targetMenu.editItem)
  doc.dispatchEvent(targetClick)
  assert.equal(targetClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  targetMenu.menu.remove()
  unrelatedMenu.menu.remove()

  // 2. aria-owns with space-separated IDs also wins over DOM order.
  doc.dispatchEvent(makeEvent('pointerdown', remoteOwnsBtn))
  let ownsTarget
  let ownsOther
  batchMutations(() => {
    ownsTarget = makeWorkspaceMenu(body, { id: 'remote-ws-menu-2' })
    ownsOther = makeWorkspaceMenu(body, { id: 'other-menu-last' })
  })
  assert.equal(ownsTarget.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(ownsOther.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  ownsTarget.menu.remove()
  ownsOther.menu.remove()
})

test('installRemoteWorkspaceGuard keeps parent menu guarded across Shift+Escape and detached submenu focus bounces', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))
  const outsideBtn = body.appendChild(makeEl('button', {}, 'Outside'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu = makeWorkspaceMenu(body, { editTitle: 'Parent edit' })
  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // 1. Modified Escape keys (Shift+Escape, Ctrl+Escape, Alt+Escape, Meta+Escape) must NOT disarm.
  for (const mod of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
    doc.dispatchEvent(makeEvent('keydown', parentMenu.editItem, { key: 'Escape', ...mod }))
    assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  }

  // 2. Focus moving into a real DSH submenu panel ([data-submenu-layout="side"|"page"] or aria-controls-linked [role="menu"])
  //    and returning to parent menu must NOT disarm.
  for (const layout of ['side', 'page']) {
    const submenuPanel = body.appendChild(makeEl('div', { 'data-submenu-layout': layout, role: 'menu' }))
    const submenuItem = submenuPanel.appendChild(makeEl('button', { role: 'menuitem' }, 'Submenu option'))
    doc.dispatchEvent(makeEvent('focusin', submenuItem))
    doc.dispatchEvent(makeEvent('keydown', submenuItem, { key: 'ArrowDown' }))
    doc.dispatchEvent(makeEvent('keydown', submenuItem, { key: 'Escape' }))
    submenuPanel.remove()
    doc.dispatchEvent(makeEvent('focusin', parentMenu.editItem))
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  }

  // Also test submenu linked via aria-controls from a [role="menuitem"] inside parentMenu.
  const submenuTrigger = parentMenu.menu.appendChild(
    makeEl('button', { role: 'menuitem', 'aria-controls': 'linked-submenu-1' }, 'More'),
  )
  const linkedSubmenu = body.appendChild(makeEl('div', { id: 'linked-submenu-1', role: 'menu' }))
  const linkedSubmenuItem = linkedSubmenu.appendChild(makeEl('button', { role: 'menuitem' }, 'Linked option'))
  doc.dispatchEvent(makeEvent('focusin', linkedSubmenuItem))
  doc.dispatchEvent(makeEvent('focusin', submenuTrigger))
  linkedSubmenu.remove()

  // 3. Unmodified Escape on parent menu item while parent menu stays connected (e.g. closing submenu)
  //    must NOT disarm the guard.
  doc.dispatchEvent(makeEvent('keydown', parentMenu.editItem, { key: 'Escape' }))
  await new Promise((r) => setTimeout(r, 0))

  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const clickAfterBounce = makeEvent('click', parentMenu.editItem)
  doc.dispatchEvent(clickAfterBounce)
  assert.equal(clickAfterBounce.defaultPrevented, true)
  assert.equal(hints.length, 1)
  parentMenu.menu.remove()

  // 4. Unmodified Escape that actually hides the menu clears guard state on microtask.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const hiddenOnEscMenu = makeWorkspaceMenu(body, { editTitle: 'Restore when hidden' })
  assert.equal(hiddenOnEscMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  doc.dispatchEvent(makeEvent('keydown', hiddenOnEscMenu.editItem, { key: 'Escape' }))
  hiddenOnEscMenu.menu.setAttribute('hidden', '')
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(hiddenOnEscMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(hiddenOnEscMenu.editItem.getAttribute('title'), 'Restore when hidden')
  hiddenOnEscMenu.menu.remove()

  // 5. Actual outside focus (outside menu + submenu) still disarms and restores titles.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu2 = makeWorkspaceMenu(body, { editTitle: 'Restore on outside focus' })
  assert.equal(parentMenu2.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  doc.dispatchEvent(makeEvent('focusin', outsideBtn))
  assert.equal(parentMenu2.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(parentMenu2.editItem.getAttribute('title'), 'Restore on outside focus')
  parentMenu2.menu.remove()

  // 6. Focusing an unrelated [role="menu"] sheet (e.g. div[role="menu"][data-zen-sheet="workspace"])
  //    must NOT be treated as inside the guarded menu and must clear the guard on focusin.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu3 = makeWorkspaceMenu(body, { editTitle: 'Restore on unrelated sheet' })
  assert.equal(parentMenu3.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const unrelatedSheet = body.appendChild(makeEl('div', { role: 'menu', 'data-zen-sheet': 'workspace' }))
  const unrelatedSheetItem = unrelatedSheet.appendChild(makeEl('button', { role: 'menuitem' }, 'Sheet option'))
  doc.dispatchEvent(makeEvent('focusin', unrelatedSheetItem))
  assert.equal(parentMenu3.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(parentMenu3.editItem.getAttribute('title'), 'Restore on unrelated sheet')
  const clickAfterSheetFocus = makeEvent('click', parentMenu3.editItem)
  doc.dispatchEvent(clickAfterSheetFocus)
  assert.equal(clickAfterSheetFocus.defaultPrevented, false)
  unrelatedSheet.remove()
  parentMenu3.menu.remove()

  // 7. ARIA link on a non-menuitem descendant or pointing to an ordinary dialog/sheet must NOT keep guard armed.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu4 = makeWorkspaceMenu(body, { editTitle: 'Restore on non-menuitem link' })
  parentMenu4.menu.appendChild(makeEl('div', { 'aria-controls': 'non-menuitem-linked-menu' }, 'Header'))
  const nonMenuItemTarget = body.appendChild(makeEl('div', { id: 'non-menuitem-linked-menu', role: 'menu' }))
  const nonMenuItemBtn = nonMenuItemTarget.appendChild(makeEl('button', { role: 'menuitem' }, 'Other'))
  doc.dispatchEvent(makeEvent('focusin', nonMenuItemBtn))
  assert.equal(parentMenu4.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'aria-controls on non-menuitem must not keep parent guard alive')
  assert.equal(parentMenu4.editItem.getAttribute('title'), 'Restore on non-menuitem link')
  nonMenuItemTarget.remove()
  parentMenu4.menu.remove()

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu5 = makeWorkspaceMenu(body, { editTitle: 'Restore on dialog link' })
  parentMenu5.menu.appendChild(makeEl('button', { role: 'menuitem', 'aria-controls': 'linked-dialog-1' }, 'Info'))
  const linkedDialog = body.appendChild(makeEl('div', { id: 'linked-dialog-1', role: 'dialog' }))
  const dialogBtn = linkedDialog.appendChild(makeEl('button', {}, 'Close dialog'))
  doc.dispatchEvent(makeEvent('focusin', dialogBtn))
  assert.equal(parentMenu5.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'aria-controls pointing to role="dialog" must not keep parent guard alive')
  assert.equal(parentMenu5.editItem.getAttribute('title'), 'Restore on dialog link')
  linkedDialog.remove()
  parentMenu5.menu.remove()
})

test('installRemoteWorkspaceGuard preserves guard when reusing an existing menu node (same-row right-click, pointerdown+click, pre-existing aria-controls)', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))
  const ariaTriggerBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'reused-aria-menu' }, 'aria'),
  )

  // Pre-existing menu already mounted in DOM before trigger fires.
  const preExistingAriaMenu = makeWorkspaceMenu(body, { id: 'reused-aria-menu', editTitle: 'Pre-existing aria edit' })

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // (a) Right-clicking the same remote row reuses the existing menu node without mounting a new one.
  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  const reusedMenu = makeWorkspaceMenu(body, { editTitle: 'Reused edit' })
  assert.equal(reusedMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  assert.equal(reusedMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'same-row right-click reusing menu must keep guard')
  const reusedClick = makeEvent('click', reusedMenu.editItem)
  doc.dispatchEvent(reusedClick)
  assert.equal(reusedClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  reusedMenu.menu.remove()

  // (b) pointerdown opens the menu, and click hits the trigger button next.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const clickSeqMenu = makeWorkspaceMenu(body, { editTitle: 'Pointerdown then click' })
  assert.equal(clickSeqMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  doc.dispatchEvent(makeEvent('click', remoteMenuBtn))
  assert.equal(clickSeqMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'subsequent trigger click must not drop guard')
  const clickSeqEdit = makeEvent('click', clickSeqMenu.renameItem)
  doc.dispatchEvent(clickSeqEdit)
  assert.equal(clickSeqEdit.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'rename')
  clickSeqMenu.menu.remove()

  // (c) Reopening a pre-existing menu explicitly linked via aria-controls (newMenus.length === 0).
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  assert.equal(preExistingAriaMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const ariaClick = makeEvent('click', preExistingAriaMenu.editItem)
  doc.dispatchEvent(ariaClick)
  assert.equal(ariaClick.defaultPrevented, true)
  assert.equal(hints.length, 3)
  assert.equal(preExistingAriaMenu.editItem.getAttribute('title'), 'Pre-existing aria edit')
  preExistingAriaMenu.menu.remove()
})

test('installRemoteWorkspaceGuard reassigns from tentative fallback to explicit aria-controls match across MutationObserver batches', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const ariaTriggerBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'cross-batch-target' }, '...'),
  )

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))

  // Batch 1: unrelated menu mounts first and is tentatively latched via DOM-order fallback.
  const unrelatedMenu = makeWorkspaceMenu(body, { id: 'unrelated-batch-1', editTitle: 'Unrelated original' })
  assert.equal(unrelatedMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Batch 2: explicit aria-controls target mounts in a later MutationObserver batch.
  const targetMenu = makeWorkspaceMenu(body, { id: 'cross-batch-target', editTitle: 'Target original' })

  assert.equal(unrelatedMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'tentative fallback must be unannotated once explicit target mounts')
  assert.equal(unrelatedMenu.editItem.getAttribute('title'), 'Unrelated original', 'tentative fallback title must be restored')
  assert.equal(targetMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'explicit target must be annotated')

  const unrelatedClick = makeEvent('click', unrelatedMenu.editItem)
  doc.dispatchEvent(unrelatedClick)
  assert.equal(unrelatedClick.defaultPrevented, false)

  const targetClick = makeEvent('click', targetMenu.editItem)
  doc.dispatchEvent(targetClick)
  assert.equal(targetClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(targetMenu.editItem.getAttribute('title'), 'Target original')

  unrelatedMenu.menu.remove()
  targetMenu.menu.remove()

  // 3-batch sequence: batch 1 mounts tentative fallback, batch 2 removes it, batch 3 mounts explicit target.
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))

  let b1Fallback
  batchMutations(() => {
    b1Fallback = makeWorkspaceMenu(body, { id: 'tentative-b1', editTitle: 'B1 original' })
  })
  assert.equal(b1Fallback.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  batchMutations(() => {
    b1Fallback.menu.remove()
  })
  assert.equal(b1Fallback.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(b1Fallback.editItem.getAttribute('title'), 'B1 original')

  let b3Target
  batchMutations(() => {
    b3Target = makeWorkspaceMenu(body, { id: 'cross-batch-target', editTitle: 'B3 target' })
  })
  assert.equal(b3Target.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'batch 3 explicit target must still attach after batch 2 tentative removal')
  const b3Click = makeEvent('click', b3Target.renameItem)
  doc.dispatchEvent(b3Click)
  assert.equal(b3Click.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'rename')
  assert.equal(b3Target.editItem.getAttribute('title'), 'B3 target')
  b3Target.menu.remove()
})

test('installRemoteWorkspaceGuard syncs synchronously before focusin/click/keydown when host focuses before MutationObserver drains', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  doc.dispatchEvent(makeEvent('keydown', remoteMenuBtn, { key: 'Enter' }))

  let syncMenu
  let editClick
  batchMutations(() => {
    // Menu is inserted AND synchronously focused before MutationObserver callback drains.
    syncMenu = makeWorkspaceMenu(body, { editTitle: 'Sync focus edit' })
    doc.dispatchEvent(makeEvent('focusin', syncMenu.newSessionItem))
    assert.equal(syncMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'focusin before MO drain must sync and keep guard armed')
    doc.dispatchEvent(makeEvent('keydown', syncMenu.newSessionItem, { key: 'ArrowDown' }))
    assert.equal(syncMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
    editClick = makeEvent('click', syncMenu.editItem)
    doc.dispatchEvent(editClick)
  })

  assert.equal(editClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'edit')
  assert.equal(syncMenu.editItem.getAttribute('title'), 'Sync focus edit')
  syncMenu.menu.remove()
})

test('installRemoteWorkspaceGuard re-matches explicit aria-controls across node replacement (same ID and changed ID)', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const ariaTriggerBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'explicit-replace-1' }, '...'),
  )

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Same-ID replacement after re-triggering while explicit menu is still mounted.
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  const menu1 = makeWorkspaceMenu(body, { id: 'explicit-replace-1', editTitle: 'Old same-ID' })
  assert.equal(menu1.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  let menu2
  batchMutations(() => {
    menu2 = makeWorkspaceMenu(body, { id: 'explicit-replace-1', editTitle: 'New same-ID' })
  })
  assert.equal(menu1.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'old menu unannotated when replacement mounts')
  assert.equal(menu1.editItem.getAttribute('title'), 'Old same-ID')
  assert.equal(menu2.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'replacement menu with same ID must be guarded')

  batchMutations(() => {
    menu1.menu.remove()
  })
  const click2 = makeEvent('click', menu2.editItem)
  doc.dispatchEvent(click2)
  assert.equal(click2.defaultPrevented, true)
  assert.equal(hints.length, 1)
  menu2.menu.remove()

  // 2. Changed-ID replacement after re-triggering while explicit menu is still mounted.
  ariaTriggerBtn.setAttribute('aria-controls', 'explicit-id-a')
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  const menuA = makeWorkspaceMenu(body, { id: 'explicit-id-a', editTitle: 'Old ID A' })
  assert.equal(menuA.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  let menuB
  batchMutations(() => {
    ariaTriggerBtn.setAttribute('aria-controls', 'explicit-id-b')
    menuB = makeWorkspaceMenu(body, { id: 'explicit-id-b', editTitle: 'New ID B' })
    menuA.menu.remove()
  })
  assert.equal(menuA.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(menuA.editItem.getAttribute('title'), 'Old ID A')
  assert.equal(menuB.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'replacement menu with changed ID must be guarded')
  const clickB = makeEvent('click', menuB.deleteItem)
  doc.dispatchEvent(clickB)
  assert.equal(clickB.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'delete')
  menuB.menu.remove()
})

test('installRemoteWorkspaceGuard clears retained menu on delayed hide (hidden/aria-hidden/style) and delayed unmount after Escape', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Delayed hide via hidden / aria-hidden / style AFTER Escape microtask restores titles and clears pending state.
  for (const hideFn of [
    (m) => m.setAttribute('hidden', ''),
    (m) => m.setAttribute('aria-hidden', 'true'),
    (m) => { m.style.display = 'none' },
  ]) {
    doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
    const retained = makeWorkspaceMenu(body, { editTitle: 'Delayed hide title' })
    // Re-trigger same row so guardedMenuRetained = true.
    doc.dispatchEvent(makeEvent('click', remoteMenuBtn))
    assert.equal(retained.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

    doc.dispatchEvent(makeEvent('keydown', retained.editItem, { key: 'Escape' }))
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(retained.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'still visible after Escape microtask')

    // Hide happens later via attribute/style mutation.
    batchMutations(() => {
      hideFn(retained.menu)
    })
    assert.equal(retained.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'delayed hide must clear annotations')
    assert.equal(retained.editItem.getAttribute('title'), 'Delayed hide title', 'delayed hide must restore original title')

    // Next unrelated menu must NOT be mis-blocked by dangling pendingRemoteWorkspaceId.
    const nextUnrelated = makeWorkspaceMenu(body, { editTitle: 'Unrelated after hide' })
    assert.equal(nextUnrelated.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
    const nextClick = makeEvent('click', nextUnrelated.editItem)
    doc.dispatchEvent(nextClick)
    assert.equal(nextClick.defaultPrevented, false)
    nextUnrelated.menu.remove()
    retained.menu.remove()
  }

  // 2. Delayed unmount of a retained menu AFTER Escape microtask clears pending state so next unrelated menu is untouched.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const retainedUnmount = makeWorkspaceMenu(body, { editTitle: 'Delayed unmount title' })
  doc.dispatchEvent(makeEvent('click', remoteMenuBtn))
  assert.equal(retainedUnmount.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('keydown', retainedUnmount.editItem, { key: 'Escape' }))
  await new Promise((r) => setTimeout(r, 0))

  batchMutations(() => {
    retainedUnmount.menu.remove()
  })
  assert.equal(retainedUnmount.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(retainedUnmount.editItem.getAttribute('title'), 'Delayed unmount title')

  const unrelatedAfterUnmount = makeWorkspaceMenu(body, { editTitle: 'Unrelated after unmount' })
  assert.equal(unrelatedAfterUnmount.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'dangling pending state must not mis-block next unrelated menu')
  const clickAfterUnmount = makeEvent('click', unrelatedAfterUnmount.editItem)
  doc.dispatchEvent(clickAfterUnmount)
  assert.equal(clickAfterUnmount.defaultPrevented, false)
  assert.equal(hints.length, 0)
  unrelatedAfterUnmount.menu.remove()
})

test('installRemoteWorkspaceGuard awaits in-flight refetch on remount instead of reading stale probeAnswer', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, win, body, makeEl, makeEvent, makeWorkspaceMenu } = dom

  const prevFetch = globalThis.fetch
  t.after(() => {
    globalThis.fetch = prevFetch
  })

  const pendingFetches = []
  globalThis.fetch = () => new Promise((resolve) => {
    pendingFetches.push(resolve)
  })

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  // 1. Mount first guard instance and resolve initial role as 'client' (populates probeAnswer = 'client').
  let cleanup1
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup1 = fn()
        trackCleanup(() => cleanup1?.())
      },
    },
    { lang: () => 'en', toastDurationMs: 60_000 },
  )
  // Force a fresh role fetch first (in case an earlier test populated probeAnswer = 'host').
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  assert.ok(pendingFetches.length >= 1)
  const resolveClient = pendingFetches.pop()
  resolveClient({ ok: true, json: async () => ({ role: 'client' }) })
  await new Promise((r) => setTimeout(r, 0))

  // 2. Trigger CLIENT_CONFIG_CHANGED_EVENT to start an in-flight refetch (toward 'host').
  const fetchesBeforeRefresh = pendingFetches.length
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  assert.equal(pendingFetches.length, fetchesBeforeRefresh + 1)
  const resolveHost = pendingFetches.pop()

  // 3. Unmount instance 1 and mount instance 2 BEFORE the in-flight refetch resolves.
  cleanup1()
  let cleanup2
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup2 = fn()
        trackCleanup(() => cleanup2?.())
      },
    },
    { lang: () => 'en', toastDurationMs: 60_000 },
  )
  assert.equal(pendingFetches.length, fetchesBeforeRefresh, 'remount must reuse in-flight refetch rather than starting another or using stale cache')

  // Even before resolveHost settles, instance 2 must NOT have activated on stale 'client'.
  await new Promise((r) => setTimeout(r, 0))
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const menuWhilePending = makeWorkspaceMenu(body)
  assert.equal(menuWhilePending.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  menuWhilePending.menu.remove()

  // 4. In-flight refetch resolves as 'host': instance 2 stays inactive.
  resolveHost({ ok: true, json: async () => ({ role: 'host' }) })
  await new Promise((r) => setTimeout(r, 0))

  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const menuAfterHost = makeWorkspaceMenu(body)
  assert.equal(menuAfterHost.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  const clickAfterHost = makeEvent('click', menuAfterHost.editItem)
  doc.dispatchEvent(clickAfterHost)
  assert.equal(clickAfterHost.defaultPrevented, false)
  menuAfterHost.menu.remove()
  cleanup2()
})

test('installRemoteWorkspaceGuard keeps parent menu guarded during data-submenu-layout="page" aria-hidden toggle and still closes on strict hide', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Opening a page submenu sets aria-hidden="true" on the parent menu while keeping it mounted.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const parentMenu = makeWorkspaceMenu(body, { editTitle: 'Page submenu parent edit' })
  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  let pageSubmenu
  let pageSubmenuItem
  batchMutations(() => {
    pageSubmenu = body.appendChild(makeEl('div', { 'data-submenu-layout': 'page', role: 'menu' }))
    pageSubmenuItem = pageSubmenu.appendChild(makeEl('button', { role: 'menuitem' }, 'Page option'))
    parentMenu.menu.setAttribute('aria-hidden', 'true')
  })
  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'aria-hidden="true" must not drop guard while page submenu is open')

  doc.dispatchEvent(makeEvent('focusin', pageSubmenuItem))
  doc.dispatchEvent(makeEvent('keydown', pageSubmenuItem, { key: 'ArrowDown' }))
  doc.dispatchEvent(makeEvent('keydown', pageSubmenuItem, { key: 'Escape' }))
  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Returning from page submenu removes the submenu panel and restores aria-hidden on the parent menu.
  batchMutations(() => {
    pageSubmenu.remove()
    parentMenu.menu.removeAttribute('aria-hidden')
  })
  doc.dispatchEvent(makeEvent('focusin', parentMenu.editItem))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(parentMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'parent menu must remain guarded on return from page submenu')

  const clickAfterReturn = makeEvent('click', parentMenu.editItem)
  doc.dispatchEvent(clickAfterReturn)
  assert.equal(clickAfterReturn.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(parentMenu.editItem.getAttribute('title'), 'Page submenu parent edit')
  parentMenu.menu.remove()

  // 2. Strict hide (hidden / display:none / visibility:hidden) still closes the parent even while a submenu panel is mounted.
  for (const strictHide of [
    (m) => m.setAttribute('hidden', ''),
    (m) => { m.style.display = 'none' },
    (m) => { m.style.visibility = 'hidden' },
  ]) {
    doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
    const strictMenu = makeWorkspaceMenu(body, { editTitle: 'Strict hide title' })
    const openSubmenu = body.appendChild(makeEl('div', { 'data-submenu-layout': 'page', role: 'menu' }))
    strictMenu.menu.setAttribute('aria-hidden', 'true')
    assert.equal(strictMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

    strictHide(strictMenu.menu)
    assert.equal(strictMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'strict hide must clear guard even with submenu open')
    assert.equal(strictMenu.editItem.getAttribute('title'), 'Strict hide title')
    openSubmenu.remove()
    strictMenu.menu.remove()
  }
})

test('installRemoteWorkspaceGuard stabilizes findExplicitControlledMenu when multiple aria-controls targets stay visible', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const multiAriaBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'multi-aria-a multi-aria-b' }, '...'),
  )

  const menuA = makeWorkspaceMenu(body, { id: 'multi-aria-a', editTitle: 'Menu A edit' })
  const menuB = makeWorkspaceMenu(body, { id: 'multi-aria-b', editTitle: 'Menu B edit' })

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // Trigger with both A and B already visible: A is selected and must NOT flip-flop to B on subsequent syncMenus() calls.
  doc.dispatchEvent(makeEvent('pointerdown', multiAriaBtn))
  assert.equal(menuA.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(menuB.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)

  doc.dispatchEvent(makeEvent('focusin', menuA.newSessionItem))
  assert.equal(menuA.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'focusin must not flip-flop from A to B')
  assert.equal(menuB.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)

  doc.dispatchEvent(makeEvent('keydown', menuA.newSessionItem, { key: 'ArrowDown' }))
  assert.equal(menuA.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'keydown must not flip-flop from A to B')
  assert.equal(menuB.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)

  const clickA = makeEvent('click', menuA.editItem)
  doc.dispatchEvent(clickA)
  assert.equal(clickA.defaultPrevented, true, 'click on stably bound A must be intercepted')
  assert.equal(hints.length, 1)
  assert.equal(menuA.editItem.getAttribute('title'), 'Menu A edit')
  menuA.menu.remove()
  menuB.menu.remove()
})

test('installRemoteWorkspaceGuard keeps pending state alive across 2-batch exit->mount explicit replacement (same-ID and changed-ID)', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const ariaTriggerBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'two-batch-same' }, '...'),
  )

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // 1. Same-ID 2-batch exit -> remount replacement.
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  const oldSame = makeWorkspaceMenu(body, { id: 'two-batch-same', editTitle: 'Old same-ID 2-batch' })
  assert.equal(oldSame.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Re-trigger same remote row while oldSame is mounted.
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))

  // Batch 1: old explicit menu exits/unmounts before replacement mounts.
  batchMutations(() => {
    oldSame.menu.remove()
  })
  assert.equal(oldSame.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(oldSame.editItem.getAttribute('title'), 'Old same-ID 2-batch', 'old menu title must be restored on batch 1 exit')

  // Batch 2: replacement explicit menu with the same ID mounts.
  let newSame
  batchMutations(() => {
    newSame = makeWorkspaceMenu(body, { id: 'two-batch-same', editTitle: 'New same-ID 2-batch' })
  })
  assert.equal(newSame.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'batch 2 same-ID replacement must be guarded')
  const clickSame = makeEvent('click', newSame.editItem)
  doc.dispatchEvent(clickSame)
  assert.equal(clickSame.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(newSame.editItem.getAttribute('title'), 'New same-ID 2-batch')
  newSame.menu.remove()

  // 2. Changed-ID 2-batch exit -> remount replacement.
  ariaTriggerBtn.setAttribute('aria-controls', 'two-batch-id-a')
  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
  const oldChanged = makeWorkspaceMenu(body, { id: 'two-batch-id-a', editTitle: 'Old changed-ID 2-batch' })
  assert.equal(oldChanged.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))

  // Batch 1: old menu unmounts.
  batchMutations(() => {
    oldChanged.menu.remove()
  })
  assert.equal(oldChanged.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(oldChanged.editItem.getAttribute('title'), 'Old changed-ID 2-batch')

  // Batch 2: aria-controls updates and replacement menu with new ID mounts.
  let newChanged
  batchMutations(() => {
    ariaTriggerBtn.setAttribute('aria-controls', 'two-batch-id-b')
    newChanged = makeWorkspaceMenu(body, { id: 'two-batch-id-b', editTitle: 'New changed-ID 2-batch' })
  })
  assert.equal(newChanged.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', 'batch 2 changed-ID replacement must be guarded')
  const clickChanged = makeEvent('click', newChanged.renameItem)
  doc.dispatchEvent(clickChanged)
  assert.equal(clickChanged.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'rename')
  assert.equal(newChanged.editItem.getAttribute('title'), 'New changed-ID 2-batch')
  newChanged.menu.remove()
})

test('installRemoteWorkspaceGuard does not hand off guard from Escape-cancelled retained menu to same-batch unrelated menu', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // Open menu and re-trigger so guardedMenuRetained = true.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const retainedMenu = makeWorkspaceMenu(body, { editTitle: 'Retained escape title' })
  doc.dispatchEvent(makeEvent('click', remoteMenuBtn))
  assert.equal(retainedMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Unmodified Escape fires with no [data-submenu-layout] open; menu stays visible past microtask.
  doc.dispatchEvent(makeEvent('keydown', retainedMenu.editItem, { key: 'Escape' }))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(retainedMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

  // Same batch: old menu unmounts AND a brand-new unrelated menu mounts.
  let unrelatedMenu
  batchMutations(() => {
    retainedMenu.menu.remove()
    unrelatedMenu = makeWorkspaceMenu(body, { editTitle: 'Unrelated same-batch title' })
  })

  assert.equal(retainedMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(retainedMenu.editItem.getAttribute('title'), 'Retained escape title')
  assert.equal(unrelatedMenu.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'Escape-cancelled menu must never hand off guard to same-batch unrelated menu')
  assert.equal(unrelatedMenu.editItem.getAttribute('title'), 'Unrelated same-batch title')

  const unrelatedClick = makeEvent('click', unrelatedMenu.editItem)
  doc.dispatchEvent(unrelatedClick)
  assert.equal(unrelatedClick.defaultPrevented, false)
  assert.equal(hints.length, 0)
  unrelatedMenu.menu.remove()

  // Fresh remote trigger after Escape clears cancelPendingOnClose and guards normally again.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  const freshMenu = makeWorkspaceMenu(body, { editTitle: 'Fresh after escape' })
  assert.equal(freshMenu.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  const freshClick = makeEvent('click', freshMenu.editItem)
  doc.dispatchEvent(freshClick)
  assert.equal(freshClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  freshMenu.menu.remove()
})

test('installRemoteWorkspaceGuard handles 2-batch explicit exit->remount without a second trigger across all 5 exit modes and blocks unrelated fallback', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent, makeWorkspaceMenu, batchMutations } = dom

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const ariaTriggerBtn = remoteRow.appendChild(
    makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'no-retrigger-same' }, '...'),
  )

  const hints = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  const exitModes = [
    { name: 'unmount', exit: (menu) => menu.remove() },
    { name: 'aria-hidden', exit: (menu) => menu.setAttribute('aria-hidden', 'true') },
    { name: 'hidden', exit: (menu) => menu.setAttribute('hidden', '') },
    { name: 'display:none', exit: (menu) => menu.setAttribute('style', 'display: none') },
    { name: 'visibility:hidden', exit: (menu) => menu.setAttribute('style', 'visibility: hidden') },
  ]

  let expectedHints = 0
  for (const mode of exitModes) {
    // 1. Same-ID 2-batch exit -> remount WITHOUT a second pointerdown.
    const sameId = `same-${mode.name}`
    ariaTriggerBtn.setAttribute('aria-controls', sameId)
    doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
    const oldSame = makeWorkspaceMenu(body, { id: sameId, editTitle: `Old same ${mode.name}` })
    assert.equal(oldSame.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

    // Batch 1: old explicit menu exits without any second pointerdown.
    batchMutations(() => {
      mode.exit(oldSame.menu)
    })
    assert.equal(oldSame.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, `${mode.name} same-ID: old attr removed`)
    assert.equal(oldSame.editItem.getAttribute('title'), `Old same ${mode.name}`, `${mode.name} same-ID: old title restored`)

    // Unrelated non-explicit menu mounted while explicitOnlyPending is set must NOT be guarded.
    let unrelated
    batchMutations(() => {
      unrelated = makeWorkspaceMenu(body, { id: `unrelated-${mode.name}`, editTitle: `Unrelated ${mode.name}` })
    })
    assert.equal(unrelated.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, `${mode.name}: unrelated menu must not be guarded while explicitOnlyPending`)
    assert.equal(unrelated.editItem.getAttribute('title'), `Unrelated ${mode.name}`)
    const unrelatedClick = makeEvent('click', unrelated.editItem)
    doc.dispatchEvent(unrelatedClick)
    assert.equal(unrelatedClick.defaultPrevented, false, `${mode.name}: unrelated menu click must not be intercepted`)
    unrelated.menu.remove()

    // Batch 2: replacement explicit menu with same ID mounts.
    let newSame
    batchMutations(() => {
      newSame = makeWorkspaceMenu(body, { id: sameId, editTitle: `New same ${mode.name}` })
    })
    assert.equal(newSame.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', `${mode.name} same-ID: replacement must be guarded`)
    const clickSame = makeEvent('click', newSame.editItem)
    doc.dispatchEvent(clickSame)
    expectedHints += 1
    assert.equal(clickSame.defaultPrevented, true, `${mode.name} same-ID: replacement click must be intercepted`)
    assert.equal(hints.length, expectedHints)
    assert.equal(newSame.editItem.getAttribute('title'), `New same ${mode.name}`)
    newSame.menu.remove()
    if (oldSame.menu.isConnected) oldSame.menu.remove()

    // 2. Changed-ID 2-batch exit -> remount WITHOUT a second pointerdown.
    const oldId = `changed-old-${mode.name}`
    const newId = `changed-new-${mode.name}`
    ariaTriggerBtn.setAttribute('aria-controls', oldId)
    doc.dispatchEvent(makeEvent('pointerdown', ariaTriggerBtn))
    const oldChanged = makeWorkspaceMenu(body, { id: oldId, editTitle: `Old changed ${mode.name}` })
    assert.equal(oldChanged.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')

    // Batch 1: old explicit menu exits without any second pointerdown.
    batchMutations(() => {
      mode.exit(oldChanged.menu)
    })
    assert.equal(oldChanged.editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, `${mode.name} changed-ID: old attr removed`)
    assert.equal(oldChanged.editItem.getAttribute('title'), `Old changed ${mode.name}`, `${mode.name} changed-ID: old title restored`)

    // Batch 2: aria-controls updates and replacement menu with new ID mounts.
    let newChanged
    batchMutations(() => {
      ariaTriggerBtn.setAttribute('aria-controls', newId)
      newChanged = makeWorkspaceMenu(body, { id: newId, editTitle: `New changed ${mode.name}` })
    })
    assert.equal(newChanged.editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit', `${mode.name} changed-ID: replacement must be guarded`)
    const clickChanged = makeEvent('click', newChanged.renameItem)
    doc.dispatchEvent(clickChanged)
    expectedHints += 1
    assert.equal(clickChanged.defaultPrevented, true, `${mode.name} changed-ID: replacement click must be intercepted`)
    assert.equal(hints.length, expectedHints)
    assert.equal(hints[expectedHints - 1].kind, 'rename')
    assert.equal(newChanged.editItem.getAttribute('title'), `New changed ${mode.name}`)
    newChanged.menu.remove()
    if (oldChanged.menu.isConnected) oldChanged.menu.remove()
  }
})

test('installRemoteWorkspaceGuard blocks reveal always and takes over edit/rename/delete when server has workspace/manage', async (t) => {
  assert.equal(classifyRemoteWorkspaceMenuLabel('在 Finder 中显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在访达中显示…'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在资源管理器中显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在文件管理器中显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在文件浏览器中显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在文件夹中显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('在文件夹显示'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('打开所在文件夹'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Reveal in Finder'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Show in Folder'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Show in Explorer...'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Show in File Explorer'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Reveal in File Manager'), 'reveal')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Open in File Manager'), 'reveal')
  assert.match(remoteWorkspaceActionHint('reveal', 'zh'), /远端主机/)
  assert.match(remoteWorkspaceActionHint('reveal', 'en'), /local file manager/)

  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent } = dom

  const makeStore = (initial) => {
    let snap = initial
    const listeners = new Set()
    let subscribeCalls = 0
    return {
      get subscribeCalls() { return subscribeCalls },
      get activeSubscribers() { return listeners.size },
      getSnapshot: () => snap,
      subscribe: (fn) => {
        subscribeCalls += 1
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      setSnapshot: (next) => {
        snap = next
        for (const fn of [...listeners]) fn()
      },
    }
  }

  const hostStore = makeStore({ ready: true, view: undefined })
  let hostCleanup
  installRemoteWorkspaceGuard(
    { effect(fn) { hostCleanup = fn(); trackCleanup(() => hostCleanup?.()) } },
    { probeRole: async () => 'host', statusStore: hostStore },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(hostStore.subscribeCalls, 0, 'host role must not subscribe to remote status store')

  const manageableStore = makeStore({
    ready: true,
    view: {
      state: 'online',
      versionMismatch: false,
      serverName: 'Studio',
      closed: {},
      bridgedPlugins: [],
      servers: {
        a1b2c3d4: {
          state: 'online',
          versionMismatch: false,
          serverName: 'Studio',
          bridgedPlugins: [],
          capabilities: ['workspace/manage'],
        },
      },
      hasServersMap: true,
      asOf: 1,
    },
  })

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~a1b2c3d4~ws-1' }))
  const triggerBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'cap-menu' }, '...'))
  const hints = []
  const manageActions = []
  let clientCleanup
  installRemoteWorkspaceGuard(
    { effect(fn) { clientCleanup = fn(); trackCleanup(() => clientCleanup?.()) } },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      toastDurationMs: 60_000,
      statusStore: manageableStore,
      onHint: (kind, message) => hints.push({ kind, message }),
      onManageAction: (req) => manageActions.push(req),
    },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(manageableStore.activeSubscribers, 1)

  const menu = body.appendChild(makeEl('div', { id: 'cap-menu', 'data-context-menu': '' }))
  const editItem = menu.appendChild(makeEl('button', { role: 'menuitem', title: 'Edit original' }, 'Edit Workspace…'))
  const renameItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, 'Rename'))
  const deleteItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, 'Delete Workspace'))
  const revealItem = menu.appendChild(makeEl('button', { role: 'menuitem', title: 'Reveal original' }, 'Reveal in Finder'))

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))

  assert.equal(editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(renameItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(deleteItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(revealItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'reveal')

  const editClick = makeEvent('click', editItem)
  doc.dispatchEvent(editClick)
  assert.equal(editClick.defaultPrevented, true)
  assert.equal(hints.length, 0)
  assert.deepEqual(manageActions, [{ mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' }])

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  const deleteClick = makeEvent('click', deleteItem)
  doc.dispatchEvent(deleteClick)
  assert.equal(deleteClick.defaultPrevented, true)
  assert.deepEqual(manageActions[1], { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' })

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  const revealClick = makeEvent('click', revealItem)
  doc.dispatchEvent(revealClick)
  assert.equal(revealClick.defaultPrevented, true)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'reveal')

  // Degrade to #230 read-only hint when server drops offline or lacks capabilities (0.3.x / undefined)
  for (const nextEntry of [
    { state: 'offline', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], capabilities: ['workspace/manage'] },
    { state: 'online', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [] },
  ]) {
    manageableStore.setSnapshot({
      ready: true,
      view: {
        state: nextEntry.state,
        versionMismatch: false,
        serverName: 'Studio',
        closed: {},
        bridgedPlugins: [],
        servers: { a1b2c3d4: nextEntry },
        hasServersMap: true,
        asOf: 2,
      },
    })
    doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
    assert.equal(editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
    const prevActions = manageActions.length
    const prevHints = hints.length
    const fallbackClick = makeEvent('click', editItem)
    doc.dispatchEvent(fallbackClick)
    assert.equal(fallbackClick.defaultPrevented, true)
    assert.equal(manageActions.length, prevActions)
    assert.equal(hints.length, prevHints + 1)
    assert.equal(hints[hints.length - 1].kind, 'edit')
  }

  clientCleanup?.()
  assert.equal(manageableStore.activeSubscribers, 0, 'detach must unsubscribe status store')
})

test('installRemoteWorkspaceGuard blocks real 0.4.0 reveal labels across click/Enter/Space and keeps gateway mode read-only (MF-04, MF-09)', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, win, body, makeEl, makeEvent } = dom

  const manageableStore = (() => {
    const snap = {
      ready: true,
      view: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Studio',
        closed: {},
        bridgedPlugins: [],
        servers: {
          a1b2c3d4: {
            state: 'online',
            versionMismatch: false,
            serverName: 'Studio',
            bridgedPlugins: [],
            capabilities: ['workspace/manage'],
          },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }
    let subscribeCalls = 0
    return {
      get subscribeCalls() { return subscribeCalls },
      getSnapshot: () => snap,
      subscribe: () => {
        subscribeCalls += 1
        return () => {}
      },
    }
  })()

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~a1b2c3d4~ws-1' }))
  const triggerBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true', 'aria-controls': 'gw-menu' }, '...'))
  const hints = []
  const manageActions = []

  let gwCleanup
  installRemoteWorkspaceGuard(
    { effect(fn) { gwCleanup = fn(); trackCleanup(() => gwCleanup?.()) } },
    {
      probeRole: async () => 'client',
      lang: () => 'zh',
      toastDurationMs: 60_000,
      statusStore: manageableStore,
      allowManage: false,
      onHint: (kind, message) => hints.push({ kind, message }),
      onManageAction: (req) => manageActions.push(req),
    },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(manageableStore.subscribeCalls, 0, 'allowManage:false must not subscribe to remote status store')

  const menu = body.appendChild(makeEl('div', { id: 'gw-menu', 'data-context-menu': '' }))
  const editItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '编辑工作区…'))
  const revealZhItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '在文件夹显示'))
  const revealEnItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, 'Show in Folder'))

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  assert.equal(editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(revealZhItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'reveal')
  assert.equal(revealEnItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'reveal')

  const editClick = makeEvent('click', editItem)
  doc.dispatchEvent(editClick)
  assert.equal(editClick.defaultPrevented, true)
  assert.equal(manageActions.length, 0)
  assert.equal(hints[0].kind, 'edit')

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  const revealZhClick = makeEvent('click', revealZhItem)
  doc.dispatchEvent(revealZhClick)
  assert.equal(revealZhClick.defaultPrevented, true)
  assert.equal(hints[1].kind, 'reveal')

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  const revealZhEnter = makeEvent('keydown', revealZhItem, { key: 'Enter' })
  doc.dispatchEvent(revealZhEnter)
  assert.equal(revealZhEnter.defaultPrevented, true)
  assert.equal(hints[2].kind, 'reveal')

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  const revealEnSpace = makeEvent('keydown', revealEnItem, { key: ' ' })
  doc.dispatchEvent(revealEnSpace)
  assert.equal(revealEnSpace.defaultPrevented, true)
  assert.equal(hints[3].kind, 'reveal')

  gwCleanup?.()
  menu.remove()

  // Default viaGateway mode stays read-only while workspaceManage is absent/false,
  // and takes over edit/delete (while still blocking reveal) once workspaceManage is true.
  win.__DSH_PWA__ = { lang: 'zh', viaGateway: true }
  const gwListeners = new Set()
  let gwView = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Studio',
    closed: {},
    bridgedPlugins: [],
    workspaceManage: false,
    servers: {
      a1b2c3d4: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Studio',
        bridgedPlugins: [],
        capabilities: ['workspace/manage'],
      },
    },
    hasServersMap: true,
    asOf: 1,
  }
  const gwStore = {
    getSnapshot: () => ({ ready: true, view: gwView }),
    subscribe(listener) {
      gwListeners.add(listener)
      return () => gwListeners.delete(listener)
    },
  }
  const gwHints = []
  const gwManageActions = []
  let pwaCleanup
  installRemoteWorkspaceGuard(
    { effect(fn) { pwaCleanup = fn(); trackCleanup(() => pwaCleanup?.()) } },
    {
      probeRole: async () => 'peer',
      lang: () => 'zh',
      statusStore: gwStore,
      onHint: (kind, message) => gwHints.push({ kind, message }),
      onManageAction: (req) => gwManageActions.push(req),
    },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(gwListeners.size, 1, 'default viaGateway subscribes so live workspaceManage flips apply')

  const gwMenu = body.appendChild(makeEl('div', { id: 'gw-menu', 'data-context-menu': '' }))
  const gwEdit = gwMenu.appendChild(makeEl('button', { role: 'menuitem' }, '编辑工作区…'))
  const gwDelete = gwMenu.appendChild(makeEl('button', { role: 'menuitem' }, '删除工作区'))
  const gwReveal = gwMenu.appendChild(makeEl('button', { role: 'menuitem' }, '在文件夹显示'))

  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  assert.equal(gwEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(gwDelete.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'delete')
  assert.equal(gwReveal.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'reveal')
  doc.dispatchEvent(makeEvent('click', gwEdit))
  assert.equal(gwManageActions.length, 0)
  assert.equal(gwHints[0].kind, 'edit')

  gwView = { ...gwView, workspaceManage: true, asOf: 2 }
  for (const fn of gwListeners) fn()
  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  assert.equal(gwEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), null)
  assert.equal(gwDelete.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), null)
  assert.equal(gwReveal.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'reveal')

  doc.dispatchEvent(makeEvent('click', gwEdit))
  assert.deepEqual(gwManageActions, [{ mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' }])
  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  doc.dispatchEvent(makeEvent('click', gwDelete))
  assert.deepEqual(gwManageActions[1], { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' })
  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  doc.dispatchEvent(makeEvent('click', gwReveal))
  assert.equal(gwHints[1].kind, 'reveal')

  // MF-1/MF-2: stale status snapshot over viaGateway fails closed even when view.workspaceManage is true.
  let gwStale = true
  const prevGetSnapshot = gwStore.getSnapshot
  gwStore.getSnapshot = () => ({ ready: true, view: gwView, ...(gwStale ? { stale: true } : {}) })
  for (const fn of gwListeners) fn()
  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  assert.equal(gwEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(gwDelete.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'delete')
  const staleClick = makeEvent('click', gwEdit)
  doc.dispatchEvent(staleClick)
  assert.equal(staleClick.defaultPrevented, true)
  assert.equal(gwManageActions.length, 2, 'stale snapshot must block manage action over viaGateway')
  assert.equal(gwHints.at(-1).kind, 'edit')

  gwStale = false
  gwStore.getSnapshot = prevGetSnapshot
  for (const fn of gwListeners) fn()
  doc.dispatchEvent(makeEvent('pointerdown', triggerBtn))
  assert.equal(gwEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), null, 'clearing stale recovers manageability')
  assert.equal(gwDelete.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), null)

  gwMenu.remove()
  pwaCleanup?.()
  delete win.__DSH_PWA__
})

test('classifyStructuredMenuItem, archive-all hints, and remoteCopyPathNotice cover all DSH target kinds and icon contracts', () => {
  const OPEN_IN_APP = '@deepseek-ai/dsh-client-ui-open-in-app'
  const WORKSPACE = '@deepseek-ai/dsh-client-ui-workspace'
  const FILE_ACTIONS = '@deepseek-ai/dsh-client-ui-file-actions'

  assert.equal(classifyRemoteWorkspaceMenuLabel('归档全部会话'), 'archive-all')
  assert.equal(classifyRemoteWorkspaceMenuLabel('Archive all sessions'), 'archive-all')
  assert.match(remoteWorkspaceActionHint('archive-all', 'zh'), /批量归档远程工作区会话/)
  assert.match(remoteWorkspaceActionHint('archive-all', 'en'), /Archiving all sessions of a remote workspace/)

  assert.equal(remoteCopyPathNotice('zh', 'Studio'), '已复制远端路径（Studio）')
  assert.equal(remoteCopyPathNotice('zh', '  Studio  '), '已复制远端路径（Studio）')
  assert.equal(remoteCopyPathNotice('zh', ''), '已复制远端路径（位于远端主机）')
  assert.equal(remoteCopyPathNotice('zh'), '已复制远端路径（位于远端主机）')
  assert.equal(remoteCopyPathNotice('en', 'Studio'), 'Copied remote path (Studio)')
  assert.equal(remoteCopyPathNotice('en', '   '), 'Copied remote path (lives on the host machine)')
  assert.equal(remoteCopyPathNotice('en'), 'Copied remote path (lives on the host machine)')

  assert.match(
    REMOTE_SESSION_CSS,
    /\[data-context-menu\] button\[role="menuitem"\]\[data-zr-remote-hide-item="1"\] \{\s*display: none !important;/,
  )
  assert.match(
    REMOTE_SESSION_CSS,
    /\[data-submenu-layout\] button\[role="menuitem"\]\[data-zr-remote-hide-item="1"\] \{\s*display: none !important;/,
  )
  assert.match(remoteWorkspaceActionHint('open', 'zh'), /无法在本机应用中打开远程工作区目录/)
  assert.match(remoteWorkspaceActionHint('open', 'en'), /Cannot open a remote workspace directory in a local app/)

  assert.deepEqual(
    classifyStructuredMenuItem(null, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16' }),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(
      { kind: 'workspace', value: { workspaceId: 'local-ws-1' } },
      { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16' },
    ),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(
      { kind: 'workspace', value: { workspaceId: 'zr~nothex~ws-1' } },
      { plugin: WORKSPACE, icon: 'dsw-icon-trash-outline-16' },
    ),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(
      { kind: 'file', value: { sessionId: 'session-local-1', path: '/tmp/a.ts' } },
      { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16' },
    ),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(
      { kind: 'image', value: { path: '/tmp/pic.png' } },
      { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16' },
    ),
    { effect: 'allow' },
  )
  const urlTarget = { kind: 'url', value: { sessionId: 'zr~a1b2c3d4~s-1', url: 'https://example.com' } }
  assert.deepEqual(
    classifyStructuredMenuItem(urlTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16' }),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(urlTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16' }),
    { effect: 'allow' },
  )

  const wsTarget = { kind: 'workspace', value: { workspaceId: 'zr~a1b2c3d4~ws-1', path: '/srv/app' } }
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16' }),
    { effect: 'hide', reason: 'reveal' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: OPEN_IN_APP, hasImageIcon: true }),
    { effect: 'hide', reason: 'open-app' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16' }),
    { effect: 'hide', reason: 'open-app' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16' }),
    { effect: 'copy-path-notice', serverId: 'a1b2c3d4' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16' }),
    { effect: 'takeover-or-hint', kind: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: WORKSPACE, icon: 'dsw-icon-trash-outline-16' }),
    { effect: 'takeover-or-hint', kind: 'delete', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16' }),
    { effect: 'hint', kind: 'archive-all' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(wsTarget, { plugin: WORKSPACE, icon: 'dsw-icon-plus-outline-16' }),
    { effect: 'allow' },
  )

  const fileTarget = { kind: 'file', value: { sessionId: 'zr~deadbeef~s-2', path: '/srv/app/a.ts' } }
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-panel-left-outline-16' }),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', seenRevealBefore: false }),
    { effect: 'allow' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', seenRevealBefore: false }),
    { effect: 'hide', reason: 'reveal' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, hasImageIcon: true, seenRevealBefore: false }),
    { effect: 'hide', reason: 'open-app' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', seenRevealBefore: true }),
    { effect: 'hide', reason: 'open-app' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', seenRevealBefore: true }),
    { effect: 'copy-path-notice', serverId: 'deadbeef' },
  )
  assert.deepEqual(
    classifyStructuredMenuItem(fileTarget, { plugin: FILE_ACTIONS, icon: 'dsw-icon-edit-outline-16' }),
    { effect: 'allow' },
  )

  for (const kind of ['directory', 'image']) {
    const target = { kind, value: { sessionId: 'zr~11223344~s-3', path: '/srv/app' } }
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16' }),
      { effect: 'hide', reason: 'reveal' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, hasImageIcon: true }),
      { effect: 'hide', reason: 'open-app' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16' }),
      { effect: 'hide', reason: 'open-app' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16' }),
      { effect: 'copy-path-notice', serverId: '11223344' },
    )
  }

  for (const kind of ['session', 'sessionHeader']) {
    const target = { kind, value: { sessionId: 'zr~a1b2c3d4~s-9' } }
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', seenRevealBefore: false }),
      { effect: 'hide', reason: 'open-app' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: OPEN_IN_APP, hasImageIcon: true }),
      { effect: 'hide', reason: 'open-app' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16' }),
      { effect: 'allow' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16' }),
      { effect: 'allow' },
    )
    assert.deepEqual(
      classifyStructuredMenuItem(target, { plugin: WORKSPACE, icon: 'dsw-icon-trash-outline-16' }),
      { effect: 'allow' },
    )
  }
})

function createContextMenusStore(initial = null) {
  let value = initial
  const listeners = new Set()
  const notifications = []
  let subscribeCalls = 0
  const store = {
    get subscribeCalls() { return subscribeCalls },
    get activeSubscribers() { return listeners.size },
    notifications,
    active: {
      getSnapshot: () => value,
      subscribe: (fn) => {
        subscribeCalls += 1
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    },
    notify(message, ok, ...rest) {
      notifications.push({ message, ok, rest })
    },
    setActive(next) {
      value = next
      for (const fn of [...listeners]) fn()
    },
  }
  return store
}

function makeStructuredMenuItem(makeEl, { plugin, icon, hasImg = false, label = '', title, disabled = false }) {
  const attrs = { role: 'menuitem' }
  if (title !== undefined) attrs.title = title
  if (disabled) attrs.disabled = ''
  const btn = makeEl('button', attrs)
  if (disabled) btn.disabled = true
  if (plugin !== undefined) {
    const slot = btn.appendChild(makeEl('span', { 'data-slot': 'contextMenu.icon', 'data-plugin': plugin }))
    if (hasImg) {
      slot.appendChild(makeEl('img', { src: '/open-in-app/icon/vscode' }))
    } else if (icon !== undefined) {
      slot.appendChild(makeEl('svg', { 'data-icon': icon }))
    }
  }
  btn.appendChild(makeEl('span', {}, label))
  btn.textContent = label
  return btn
}

test('installRemoteWorkspaceGuard mediates structured contextMenus.active across locales, file float vs open, session rename/archive, url, copyPath A1, archiveAll A3, and cleanup', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent } = dom

  const OPEN_IN_APP = '@deepseek-ai/dsh-client-ui-open-in-app'
  const WORKSPACE = '@deepseek-ai/dsh-client-ui-workspace'
  const FILE_ACTIONS = '@deepseek-ai/dsh-client-ui-file-actions'

  const contextMenus = createContextMenusStore(null)
  let statusView = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Mac Studio',
    closed: {},
    bridgedPlugins: [],
    servers: {
      a1b2c3d4: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Mac Studio',
        bridgedPlugins: [],
        capabilities: ['workspace/manage'],
      },
      deadbeef: {
        state: 'online',
        versionMismatch: false,
        serverName: '',
        bridgedPlugins: [],
      },
    },
    hasServersMap: true,
    asOf: 1,
  }
  const statusListeners = new Set()
  const statusStore = {
    getSnapshot: () => ({ ready: true, view: statusView }),
    subscribe(fn) {
      statusListeners.add(fn)
      return () => statusListeners.delete(fn)
    },
  }

  let lang = 'zh'
  const hints = []
  const manageActions = []
  const copyNotices = []
  let cleanup
  const ctx = {
    effect(fn) {
      cleanup = fn()
      trackCleanup(() => cleanup?.())
    },
    get(name) {
      if (name === 'contextMenus') return contextMenus
      return undefined
    },
  }

  installRemoteWorkspaceGuard(ctx, {
    probeRole: async () => 'client',
    lang: () => lang,
    toastDurationMs: 60_000,
    statusStore,
    onHint: (kind, message) => hints.push({ kind, message }),
    onManageAction: (req) => manageActions.push(req),
    onCopyPathNotice: (message, serverId) => copyNotices.push({ message, serverId }),
  })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(contextMenus.activeSubscribers, 1)

  const localeFileCases = [
    { lang: 'zh', labels: ['在侧边栏打开', '在浮窗中打开', '在访达中显示', '用 Visual Studio Code 打开', '用 iTerm 打开', '复制文件路径', '重命名'] },
    { lang: 'en', labels: ['Open in sidebar', 'Open in floating panel', 'Reveal in Finder', 'Open in Visual Studio Code', 'Open in iTerm', 'Copy file path', 'Rename'] },
    { lang: 'ja', labels: ['サイドバーで開く', 'フローティングパネルで開く', 'Finder で表示', 'Visual Studio Code で開く', 'iTerm で開く', 'ファイルパスをコピー', '名前を変更'] },
    { lang: 'de', labels: ['In Seitenleiste öffnen', 'Im schwebenden Panel öffnen', 'Im Finder anzeigen', 'Mit Visual Studio Code öffnen', 'Mit iTerm öffnen', 'Dateipfad kopieren', 'Umbenennen'] },
  ]
  for (const tc of localeFileCases) {
    lang = tc.lang === 'zh' ? 'zh' : 'en'
    contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/repo/app.ts' } })
    const menu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
    const sidebar = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-panel-left-outline-16', label: tc.labels[0] }))
    const floatItem = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: tc.labels[1] }))
    const reveal = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: tc.labels[2] }))
    const openImg = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: tc.labels[3] }))
    const openFallback = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: tc.labels[4] }))
    const copyPath = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: tc.labels[5] }))
    const fileAction = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: FILE_ACTIONS, icon: 'dsw-icon-edit-outline-16', label: tc.labels[6] }))

    assert.equal(sidebar.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false, `${tc.lang}: sidebar must stay visible`)
    assert.equal(floatItem.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false, `${tc.lang}: float before reveal must stay visible`)
    assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: reveal must be hidden`)
    assert.equal(openImg.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: img app open must be hidden`)
    assert.equal(openFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: fallback right-up after reveal must be hidden`)
    assert.equal(copyPath.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false, `${tc.lang}: copyPath must stay visible`)
    assert.equal(fileAction.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false, `${tc.lang}: file-actions must stay visible`)

    const floatClick = makeEvent('click', floatItem)
    doc.dispatchEvent(floatClick)
    assert.equal(floatClick.defaultPrevented, false)

    const fileActionClick = makeEvent('click', fileAction)
    doc.dispatchEvent(fileActionClick)
    assert.equal(fileActionClick.defaultPrevented, false)

    const hiddenEnter = makeEvent('keydown', openFallback, { key: 'Enter' })
    doc.dispatchEvent(hiddenEnter)
    assert.equal(hiddenEnter.defaultPrevented, true)
    assert.equal(hiddenEnter.propagationStopped, true)

    const revealSpace = makeEvent('keydown', reveal, { key: ' ' })
    doc.dispatchEvent(revealSpace)
    assert.equal(revealSpace.defaultPrevented, true)

    contextMenus.setActive(null)
    assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: reveal stays hidden during exit animation`)
    assert.equal(openImg.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: img app open stays hidden during exit animation`)
    assert.equal(openFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${tc.lang}: fallback stays hidden during exit animation`)
    assert.equal(reveal.disabled, true)
    assert.equal(openImg.disabled, true)
    assert.equal(openFallback.disabled, true)
    menu.remove()
  }

  lang = 'zh'
  contextMenus.setActive({ kind: 'directory', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/repo/src' } })
  const dirMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const dirReveal = dirMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: '在访达中显示' }))
  const dirCopy = dirMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: '复制文件夹路径' }))
  const dirCopyDisabled = dirMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: '复制路径', disabled: true }))
  assert.equal(dirReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(dirCopy.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)

  const dirCopyClick = makeEvent('click', dirCopy)
  doc.dispatchEvent(dirCopyClick)
  assert.equal(dirCopyClick.defaultPrevented, false, 'A1 copyPath must not prevent native copy')
  assert.equal(dirCopyClick.propagationStopped, false, 'A1 copyPath must not stop propagation')
  assert.equal(copyNotices.length, 0, 'A1 copyPath must wait for contextMenus.notify(ok=true)')
  contextMenus.setActive(null)
  contextMenus.notify('已复制', true)
  assert.deepEqual(copyNotices.at(-1), { message: '已复制远端路径（Mac Studio）', serverId: 'a1b2c3d4' })
  assert.deepEqual(contextMenus.notifications.at(-1), { message: '已复制远端路径（Mac Studio）', ok: true, rest: [] })

  const prevCopyCount = copyNotices.length
  contextMenus.setActive({ kind: 'directory', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/repo/src' } })
  const copySpace = makeEvent('keydown', dirCopy, { key: ' ' })
  doc.dispatchEvent(copySpace)
  assert.equal(copySpace.defaultPrevented, false)
  await new Promise((r) => setTimeout(r, 320))
  assert.equal(copyNotices.length, prevCopyCount, 'Space keydown hold without click must not fire premature toast')
  doc.dispatchEvent(makeEvent('click', dirCopy))
  contextMenus.notify('已复制', true)
  assert.equal(copyNotices.length, prevCopyCount + 1, 'Space followed by single click must emit exactly once')

  doc.dispatchEvent(makeEvent('click', dirCopy))
  contextMenus.notify('复制失败', false)
  assert.equal(copyNotices.length, prevCopyCount + 1, 'failed clipboard write must not emit remote-copied notice')
  assert.deepEqual(contextMenus.notifications.at(-1), { message: '复制失败', ok: false, rest: [] })

  doc.dispatchEvent(makeEvent('click', dirCopyDisabled))
  contextMenus.notify('已复制', true)
  assert.equal(copyNotices.length, prevCopyCount + 1)

  lang = 'en'
  contextMenus.setActive({ kind: 'directory', value: { sessionId: 'zr~deadbeef~s-2', path: '/srv/other' } })
  doc.dispatchEvent(makeEvent('click', dirCopy))
  contextMenus.notify('Copied', true)
  assert.deepEqual(copyNotices.at(-1), { message: 'Copied remote path (lives on the host machine)', serverId: 'deadbeef' })
  assert.deepEqual(contextMenus.notifications.at(-1), { message: 'Copied remote path (lives on the host machine)', ok: true, rest: [] })
  dirMenu.remove()
  contextMenus.setActive(null)

  lang = 'en'
  contextMenus.setActive({ kind: 'workspace', value: { workspaceId: 'zr~a1b2c3d4~ws-1', path: '/srv/app' } })
  const wsMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const wsNew = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-plus-outline-16', label: '新しいセッション' }))
  const wsEdit = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16', label: 'ワークスペースを編集', title: 'Orig edit' }))
  const wsDelete = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-trash-outline-16', label: 'ワークスペースを削除' }))
  const wsArchiveAll = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16', label: 'すべてのセッションをアーカイブ', title: 'Orig archive' }))
  const wsReveal = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Finder で表示' }))
  const wsOpenApp = wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: 'Visual Studio Code で開く' }))

  assert.equal(wsNew.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(wsNew.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(wsEdit.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false, 'manageable edit has no unsupported annotation')
  assert.equal(wsDelete.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(wsArchiveAll.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false, 'A3 archive-all stays visible')
  assert.equal(wsArchiveAll.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'archive-all')
  assert.match(wsArchiveAll.getAttribute('title') ?? '', /Archiving all sessions/)
  assert.equal(wsReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(wsOpenApp.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')

  const wsEditClick = makeEvent('click', wsEdit)
  doc.dispatchEvent(wsEditClick)
  assert.equal(wsEditClick.defaultPrevented, true)
  assert.deepEqual(manageActions, [{ mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' }])

  const wsDelEnter = makeEvent('keydown', wsDelete, { key: 'Enter' })
  doc.dispatchEvent(wsDelEnter)
  assert.equal(wsDelEnter.defaultPrevented, true)
  assert.deepEqual(manageActions[1], { mode: 'delete', workspaceId: 'zr~a1b2c3d4~ws-1', serverId: 'a1b2c3d4' })

  const wsArchiveClick = makeEvent('click', wsArchiveAll)
  doc.dispatchEvent(wsArchiveClick)
  assert.equal(wsArchiveClick.defaultPrevented, true)
  assert.equal(wsArchiveClick.propagationStopped, true)
  assert.equal(hints.at(-1).kind, 'archive-all')
  assert.match(hints.at(-1).message, /Archiving all sessions/)

  statusView = {
    ...statusView,
    servers: {
      ...statusView.servers,
      a1b2c3d4: { ...statusView.servers.a1b2c3d4, state: 'offline' },
    },
    asOf: 2,
  }
  for (const fn of statusListeners) fn()
  assert.equal(wsEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(wsDelete.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'delete')
  const offlineEditClick = makeEvent('click', wsEdit)
  doc.dispatchEvent(offlineEditClick)
  assert.equal(offlineEditClick.defaultPrevented, true)
  assert.equal(manageActions.length, 2)
  assert.equal(hints.at(-1).kind, 'edit')

  contextMenus.setActive({ kind: 'workspace', value: { workspaceId: 'local-ws-1', path: '/Users/me/app' } })
  // Exiting remote wsMenu stays guarded until unmounted (DSH key={occurrence} replacement).
  assert.equal(wsEdit.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(wsArchiveAll.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'archive-all')
  assert.equal(wsReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(wsOpenApp.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')

  const localWsMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const localWsEdit = localWsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16', label: 'ワークスペースを編集', title: 'Orig edit' }))
  const localWsArchiveAll = localWsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16', label: 'すべてのセッションをアーカイブ', title: 'Orig archive' }))
  const localWsReveal = localWsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Finder で表示' }))
  const localWsOpenApp = localWsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: 'Visual Studio Code で開く' }))
  assert.equal(localWsEdit.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(localWsEdit.getAttribute('title'), 'Orig edit')
  assert.equal(localWsArchiveAll.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(localWsArchiveAll.getAttribute('title'), 'Orig archive')
  assert.equal(localWsReveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(localWsOpenApp.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  const localWsEditClick = makeEvent('click', localWsEdit)
  doc.dispatchEvent(localWsEditClick)
  assert.equal(localWsEditClick.defaultPrevented, false)
  wsMenu.remove()
  localWsMenu.remove()

  for (const kind of ['session', 'sessionHeader']) {
    contextMenus.setActive({ kind, value: { sessionId: 'zr~a1b2c3d4~s-5' } })
    const sMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
    const openWithFallback = sMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: '用其他应用打开' }))
    const openWithImg = sMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: 'Cursor' }))
    const renameSession = sMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16', label: '重命名' }))
    const archiveSession = sMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16', label: '归档' }))
    assert.equal(openWithFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${kind}: openWith fallback hidden`)
    assert.equal(openWithImg.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', `${kind}: openWith img hidden`)
    assert.equal(renameSession.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
    assert.equal(renameSession.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
    assert.equal(archiveSession.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
    assert.equal(archiveSession.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
    const renClick = makeEvent('click', renameSession)
    doc.dispatchEvent(renClick)
    assert.equal(renClick.defaultPrevented, false)
    const archClick = makeEvent('click', archiveSession)
    doc.dispatchEvent(archClick)
    assert.equal(archClick.defaultPrevented, false)
    sMenu.remove()
  }

  contextMenus.setActive({ kind: 'url', value: { sessionId: 'zr~a1b2c3d4~s-5', url: 'https://example.com' } })
  const urlMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const urlOpen = urlMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: 'Open link' }))
  const urlCopy = urlMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: 'Copy link' }))
  assert.equal(urlOpen.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  const beforeUrlNotices = copyNotices.length
  const urlOpenClick = makeEvent('click', urlOpen)
  const urlCopyClick = makeEvent('click', urlCopy)
  doc.dispatchEvent(urlOpenClick)
  doc.dispatchEvent(urlCopyClick)
  assert.equal(urlOpenClick.defaultPrevented, false)
  assert.equal(urlCopyClick.defaultPrevented, false)
  assert.equal(copyNotices.length, beforeUrlNotices)
  urlMenu.remove()

  contextMenus.setActive({ kind: 'image', value: { sessionId: 'zr~a1b2c3d4~s-5', path: '/srv/a.png' } })
  const imgMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const imgReveal = imgMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Show in Folder' }))
  assert.equal(imgReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  contextMenus.setActive({ kind: 'image', value: { path: '/local/a.png' } })
  assert.equal(imgReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', 'exiting remote image menu stays hidden until unmounted')
  const localImgMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const localImgReveal = localImgMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Show in Folder' }))
  assert.equal(localImgReveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  imgMenu.remove()
  localImgMenu.remove()

  contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/a.ts' } })
  const disposeMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const disposeReveal = disposeMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal' }))
  assert.equal(disposeReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  cleanup()
  assert.equal(disposeReveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(contextMenus.activeSubscribers, 0)
  disposeMenu.remove()
})

test('installRemoteWorkspaceGuard hooks uiWorkspace.editProject (immediate and lazy inject) and restores cleanly on dispose', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { body } = dom

  const originalCalls = []
  class FakeUiWorkspace {
    editProject(workspaceId, extra) {
      originalCalls.push({ self: this, workspaceId, extra })
      return `orig:${workspaceId}`
    }
  }
  const uiWorkspace = new FakeUiWorkspace()
  const originalFn = FakeUiWorkspace.prototype.editProject

  let serverOnline = true
  const statusStore = {
    getSnapshot: () => ({
      ready: true,
      view: {
        state: serverOnline ? 'online' : 'offline',
        versionMismatch: false,
        serverName: 'Studio',
        closed: {},
        bridgedPlugins: [],
        servers: {
          a1b2c3d4: {
            state: serverOnline ? 'online' : 'offline',
            versionMismatch: false,
            serverName: 'Studio',
            bridgedPlugins: [],
            capabilities: ['workspace/manage'],
          },
        },
        hasServersMap: true,
        asOf: 1,
      },
    }),
    subscribe: () => () => {},
  }

  const manageActions = []
  const hints = []
  let cleanup1
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup1 = fn()
        trackCleanup(() => cleanup1?.())
      },
      get(name) {
        if (name === 'uiWorkspace') return uiWorkspace
        return undefined
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'zh',
      toastDurationMs: 60_000,
      statusStore,
      onManageAction: (req) => manageActions.push(req),
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  uiWorkspace.editProject('zr~a1b2c3d4~ws-99')
  assert.equal(originalCalls.length, 0)
  assert.deepEqual(manageActions, [{ mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-99', serverId: 'a1b2c3d4' }])
  assert.equal(hints.length, 0)

  serverOnline = false
  uiWorkspace.editProject('zr~a1b2c3d4~ws-99')
  assert.equal(originalCalls.length, 0)
  assert.equal(manageActions.length, 1)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'edit')
  assert.match(hints[0].message, /编辑远程工作区/)
  assert.equal(body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE).length, 1)

  const localRet = uiWorkspace.editProject('local-ws-1', 'opt')
  assert.equal(localRet, 'orig:local-ws-1')
  assert.equal(originalCalls.length, 1)
  assert.equal(originalCalls[0].self, uiWorkspace)
  assert.equal(originalCalls[0].extra, 'opt')

  cleanup1()
  assert.equal(Object.prototype.hasOwnProperty.call(uiWorkspace, 'editProject'), false)
  assert.equal(uiWorkspace.editProject, originalFn)
  uiWorkspace.editProject('zr~a1b2c3d4~ws-99')
  assert.equal(originalCalls.length, 2, 'after dispose, editProject calls original directly')

  const injectCallbacks = new Map()
  const disposedFibers = []
  let lazyService
  let lazyContextMenus
  const lazyManage = []
  let cleanup2
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup2 = fn()
        trackCleanup(() => cleanup2?.())
      },
      get(name) {
        if (name === 'uiWorkspace') return lazyService
        if (name === 'contextMenus') return lazyContextMenus
        return undefined
      },
      inject(deps, cb) {
        injectCallbacks.set(deps[0], cb)
        return { dispose: () => disposedFibers.push(deps[0]) }
      },
    },
    {
      probeRole: async () => 'peer',
      lang: () => 'en',
      statusStore,
      onManageAction: (req) => lazyManage.push(req),
    },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.ok(injectCallbacks.has('uiWorkspace'))
  assert.ok(injectCallbacks.has('contextMenus'))

  serverOnline = true
  const lazyCalls = []
  lazyService = {
    editProject(id) {
      lazyCalls.push(id)
    },
  }
  const origLazyEdit = lazyService.editProject
  injectCallbacks.get('uiWorkspace')({ get: () => lazyService })

  lazyService.editProject('zr~a1b2c3d4~ws-lazy')
  assert.equal(lazyCalls.length, 0)
  assert.deepEqual(lazyManage, [{ mode: 'edit', workspaceId: 'zr~a1b2c3d4~ws-lazy', serverId: 'a1b2c3d4' }])

  lazyContextMenus = createContextMenusStore({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/a.ts' } })
  const lazyMenu = body.appendChild(dom.makeEl('div', { 'data-context-menu': '' }))
  const lazyReveal = lazyMenu.appendChild(makeStructuredMenuItem(dom.makeEl, {
    plugin: '@deepseek-ai/dsh-client-ui-open-in-app',
    icon: 'dsw-icon-folder-open-outline-16',
    label: 'Reveal',
  }))
  injectCallbacks.get('contextMenus')({ get: () => lazyContextMenus })
  assert.equal(lazyReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')

  const ourWrapper = lazyService.editProject
  const externalCalls = []
  const externalWrapper = function (id) {
    externalCalls.push(id)
    return ourWrapper.call(this, id)
  }
  lazyService.editProject = externalWrapper

  cleanup2()
  assert.equal(lazyService.editProject, externalWrapper, 'dispose must not clobber a newer external wrapper')
  assert.equal(lazyReveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.ok(disposedFibers.includes('uiWorkspace'))
  assert.ok(disposedFibers.includes('contextMenus'))
  lazyService.editProject('zr~a1b2c3d4~ws-after-dispose')
  assert.deepEqual(externalCalls, ['zr~a1b2c3d4~ws-after-dispose'])
  assert.deepEqual(lazyCalls, ['zr~a1b2c3d4~ws-after-dispose'])
  assert.notEqual(origLazyEdit, externalWrapper)
  lazyMenu.remove()
})

test('installRemoteWorkspaceGuard stays completely inactive on host role and tears down structured hooks on client->host switch', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, win, body, makeEl, makeEvent } = dom

  const contextMenus = createContextMenusStore({ kind: 'workspace', value: { workspaceId: 'zr~a1b2c3d4~ws-1' } })
  const origCalls = []
  const origEditProject = (id) => { origCalls.push(id) }
  const uiWorkspace = { editProject: origEditProject }

  let hostCleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        hostCleanup = fn()
        trackCleanup(() => hostCleanup?.())
      },
      get(name) {
        if (name === 'contextMenus') return contextMenus
        if (name === 'uiWorkspace') return uiWorkspace
        return undefined
      },
    },
    { probeRole: async () => 'host', lang: () => 'en' },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(contextMenus.subscribeCalls, 0)
  assert.equal(uiWorkspace.editProject, origEditProject)

  const menu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const reveal = menu.appendChild(makeStructuredMenuItem(makeEl, {
    plugin: '@deepseek-ai/dsh-client-ui-open-in-app',
    icon: 'dsw-icon-folder-open-outline-16',
    label: 'Reveal',
  }))
  const archiveAll = menu.appendChild(makeStructuredMenuItem(makeEl, {
    plugin: '@deepseek-ai/dsh-client-ui-workspace',
    icon: 'dsw-icon-archive-outline-16',
    label: 'Archive all sessions',
    title: 'Host title',
  }))
  assert.equal(reveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(archiveAll.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(archiveAll.getAttribute('title'), 'Host title')
  const hostClick = makeEvent('click', archiveAll)
  doc.dispatchEvent(hostClick)
  assert.equal(hostClick.defaultPrevented, false)
  uiWorkspace.editProject('zr~a1b2c3d4~ws-1')
  assert.deepEqual(origCalls, ['zr~a1b2c3d4~ws-1'])
  hostCleanup()

  let role = 'client'
  let switchCleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        switchCleanup = fn()
        trackCleanup(() => switchCleanup?.())
      },
      get(name) {
        if (name === 'contextMenus') return contextMenus
        if (name === 'uiWorkspace') return uiWorkspace
        return undefined
      },
    },
    { probeRole: async () => role, lang: () => 'en' },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(contextMenus.activeSubscribers, 1)
  assert.notEqual(uiWorkspace.editProject, origEditProject)
  assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(archiveAll.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'archive-all')

  role = 'host'
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(contextMenus.activeSubscribers, 0)
  assert.equal(uiWorkspace.editProject, origEditProject)
  assert.equal(reveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(archiveAll.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(archiveAll.getAttribute('title'), 'Host title')
  menu.remove()
  switchCleanup()
})

test('MF-03: installRemoteWorkspaceGuard blocks workspace.openLocal shortcut on remote sessions (default, rebound, late register) and restores cleanly', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { win, body } = dom

  let mainSessionId = 'zr~a1b2c3d4~evil-twin-s1'
  const sessions = {
    list: {
      getSnapshot: () => ({
        byId: {
          'zr~a1b2c3d4~evil-twin-s1': { id: 'zr~a1b2c3d4~evil-twin-s1', cwd: '/Users/me/shared-repo', retainedBy: { mainView: 1 } },
          'zr~a1b2c3d4~outside-s2': { id: 'zr~a1b2c3d4~outside-s2', cwd: '/etc/outside', retainedBy: { mainView: 0 } },
          'local-s3': { id: 'local-s3', cwd: '/Users/me/local-repo', retainedBy: { mainView: 0 } },
        },
      }),
    },
  }
  const uiSession = {
    get current() {
      return { value: { key: mainSessionId } }
    },
  }

  let runCalls = 0
  const commands = new Map()
  const initialCommand = {
    id: 'workspace.openLocal',
    resolve: () => ({ status: 'ready', run: () => { runCalls += 1 } }),
  }
  const origInitialResolve = initialCommand.resolve
  commands.set('workspace.openLocal', initialCommand)
  const shortcuts = {
    registry: { commands },
    register(command) {
      commands.set(command.id, command)
      return () => { commands.delete(command.id) }
    },
  }
  const origRegister = shortcuts.register

  const hints = []
  let role = 'client'
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
      get(name) {
        if (name === 'shortcuts') return shortcuts
        if (name === 'sessions') return sessions
        if (name === 'uiSession') return uiSession
        return undefined
      },
    },
    {
      probeRole: async () => role,
      lang: () => 'zh',
      toastDurationMs: 60_000,
      onHint: (kind, message) => hints.push({ kind, message }),
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // Evil-Twin remote session sharing local cwd path is blocked
  const evilRes = commands.get('workspace.openLocal').resolve({ key: 'Cmd+O' })
  assert.equal(evilRes.status, 'blocked')
  assert.match(evilRes.reason, /无法在本机应用中打开远程工作区目录/)
  assert.equal(runCalls, 0)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'open')
  assert.equal(body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE).length, 1)

  // Repeat on same session debounces toast/hint while still blocking
  const evilRepeat = commands.get('workspace.openLocal').resolve({ key: 'Cmd+Shift+P' })
  assert.equal(evilRepeat.status, 'blocked')
  assert.equal(hints.length, 1)

  // Outside-root remote session (custom rebound key) is blocked
  mainSessionId = 'zr~a1b2c3d4~outside-s2'
  sessions.list.getSnapshot = () => ({
    byId: {
      'zr~a1b2c3d4~outside-s2': { id: 'zr~a1b2c3d4~outside-s2', cwd: '/etc/outside', retainedBy: { mainView: 1 } },
      'local-s3': { id: 'local-s3', cwd: '/Users/me/local-repo', retainedBy: { mainView: 0 } },
    },
  })
  const outsideRes = commands.get('workspace.openLocal').resolve({ key: 'Ctrl+Alt+O' })
  assert.equal(outsideRes.status, 'blocked')
  assert.equal(runCalls, 0)
  assert.equal(hints.length, 2)

  // Local session delegates cleanly and allows run()
  mainSessionId = 'local-s3'
  sessions.list.getSnapshot = () => ({
    byId: {
      'local-s3': { id: 'local-s3', cwd: '/Users/me/local-repo', retainedBy: { mainView: 1 } },
    },
  })
  const localRes = commands.get('workspace.openLocal').resolve({ key: 'Cmd+O' })
  assert.equal(localRes.status, 'ready')
  localRes.run()
  assert.equal(runCalls, 1)

  // Late registration of workspace.openLocal is wrapped too
  let lateRuns = 0
  const lateCmd = {
    id: 'workspace.openLocal',
    resolve: () => ({ status: 'ready', run: () => { lateRuns += 1 } }),
  }
  const origLateResolve = lateCmd.resolve
  shortcuts.register(lateCmd)
  mainSessionId = 'zr~a1b2c3d4~evil-twin-s1'
  sessions.list.getSnapshot = () => ({
    byId: {
      'zr~a1b2c3d4~evil-twin-s1': { id: 'zr~a1b2c3d4~evil-twin-s1', cwd: '/Users/me/shared-repo', retainedBy: { mainView: 1 } },
    },
  })
  const lateBlocked = commands.get('workspace.openLocal').resolve({ key: 'Alt+O' })
  assert.equal(lateBlocked.status, 'blocked')
  assert.equal(lateRuns, 0)

  // Switching to host restores both register and command.resolve cleanly
  role = 'host'
  win.dispatchEvent({ type: CLIENT_CONFIG_CHANGED_EVENT })
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(shortcuts.register, origRegister)
  assert.equal(initialCommand.resolve, origInitialResolve)
  assert.equal(lateCmd.resolve, origLateResolve)
  const hostRes = commands.get('workspace.openLocal').resolve({ key: 'Cmd+O' })
  assert.equal(hostRes.status, 'ready')
  hostRes.run()
  assert.equal(lateRuns, 1)
  cleanup()
})

test('MF-05: installRemoteWorkspaceGuard reports fileActions.save path before resolving, ignores non-saved results, stays off on host, and restores on dispose', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)

  const timeline = []
  let nextSaveResult = { status: 'saved', path: '/Users/me/Downloads/report.pdf' }
  const origSave = async function (source, mode) {
    timeline.push(`orig:${source}:${mode}`)
    return nextSaveResult
  }
  const fileActions = { save: origSave }

  const reported = []
  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
      get(name) {
        if (name === 'fileActions') return fileActions
        return undefined
      },
    },
    {
      probeRole: async () => 'client',
      reportLocalSavedPath: async (savedPath) => {
        timeline.push(`report:${savedPath}`)
        reported.push(savedPath)
      },
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  const saved = await fileActions.save('artifact-1', 'save-as')
  timeline.push('resolved')
  assert.deepEqual(saved, { status: 'saved', path: '/Users/me/Downloads/report.pdf' })
  assert.deepEqual(reported, ['/Users/me/Downloads/report.pdf'])
  assert.deepEqual(timeline, [
    'orig:artifact-1:save-as',
    'report:/Users/me/Downloads/report.pdf',
    'resolved',
  ])

  nextSaveResult = { status: 'cancelled' }
  assert.deepEqual(await fileActions.save('artifact-2', 'save-as'), { status: 'cancelled' })
  nextSaveResult = { status: 'requested' }
  assert.deepEqual(await fileActions.save('artifact-3', 'download'), { status: 'requested' })
  assert.equal(reported.length, 1)

  cleanup()
  assert.equal(fileActions.save, origSave)

  let hostCleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        hostCleanup = fn()
        trackCleanup(() => hostCleanup?.())
      },
      get(name) {
        if (name === 'fileActions') return fileActions
        return undefined
      },
    },
    {
      probeRole: async () => 'host',
      reportLocalSavedPath: async (savedPath) => {
        reported.push(`host:${savedPath}`)
      },
    },
  )
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(fileActions.save, origSave)
  hostCleanup()
})

test('MF-10 + MF-11: hidden menu items leave button:not(:disabled) keyboard nav, survive active=null exit fade, restore on menu reuse, and hide sibling [data-submenu-layout] items', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent } = dom

  const OPEN_IN_APP = '@deepseek-ai/dsh-client-ui-open-in-app'
  const WORKSPACE = '@deepseek-ai/dsh-client-ui-workspace'
  const contextMenus = createContextMenusStore(null)

  const navItemsOf = (menu) =>
    menu.querySelectorAll('button').filter((btn) => btn.disabled !== true && !btn.hasAttribute('disabled'))

  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
      get(name) {
        if (name === 'contextMenus') return contextMenus
        return undefined
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  // File menu + sibling [data-submenu-layout] panel (not nested in [data-context-menu])
  contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/a.ts' } })
  const fileMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const sidebar = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-panel-left-outline-16', label: 'Sidebar' }))
  const floatItem = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: 'Float' }))
  const reveal = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal' }))
  const openApp = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: 'VS Code' }))
  const copyPath = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: 'Copy path' }))
  const hostDisabledReveal = fileMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal disabled', disabled: true }))

  const submenu = body.appendChild(makeEl('div', { 'data-submenu-layout': '' }))
  const subVsCode = submenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, hasImg: true, label: 'VS Code' }))
  const subFallback = submenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-right-up-outline-16', label: 'Other app' }))

  // Trigger a second sync pass to verify original disabled state is not clobbered
  contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/a.ts' } })

  assert.deepEqual(
    navItemsOf(fileMenu).map((b) => b.textContent),
    ['Sidebar', 'Float', 'Copy path'],
    'ArrowDown/ArrowUp/Home/End/Tab must skip hidden reveal/open items',
  )
  assert.equal(reveal.disabled, true)
  assert.equal(reveal.getAttribute('aria-hidden'), 'true')
  assert.equal(reveal.tabIndex, -1)
  assert.equal(openApp.disabled, true)
  assert.equal(subVsCode.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(subVsCode.disabled, true)
  assert.equal(subFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(subFallback.disabled, true)

  const subClick = makeEvent('click', subFallback)
  doc.dispatchEvent(subClick)
  assert.equal(subClick.defaultPrevented, true)

  // Dismiss/replace exit animation: active becomes null while DOM stays mounted
  contextMenus.setActive(null)
  assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(reveal.disabled, true)
  assert.equal(subVsCode.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(subVsCode.disabled, true)
  assert.equal(subFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')

  // R2-06: real DSH key={occurrence} replacement switches active directly to localTarget
  // WHILE exiting remote menu M1 is still mounted (before fresh local menu M2 mounts).
  contextMenus.setActive({ kind: 'file', value: { sessionId: 'local-1', path: '/local/a.ts' } })
  assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', 'exiting remote menu M1 must stay hidden while animating out')
  assert.equal(reveal.disabled, true)
  assert.equal(openApp.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(openApp.disabled, true)
  assert.equal(subVsCode.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(subVsCode.disabled, true)
  assert.equal(subFallback.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(subFallback.disabled, true)

  // Mount fresh local menu M2 (new DOM node) alongside exiting M1
  const localMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const localReveal = localMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal' }))
  const localCopyPath = localMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: 'Copy path' }))
  assert.equal(localReveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), null, 'fresh local menu M2 items must stay visible')
  assert.equal(Boolean(localReveal.disabled), false)
  assert.equal(localReveal.hasAttribute('disabled'), false)
  assert.equal(localCopyPath.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), null)
  assert.equal(Boolean(localCopyPath.disabled), false)
  assert.equal(localCopyPath.hasAttribute('disabled'), false)
  assert.equal(reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', 'exiting M1 stays hidden while M2 is mounted')
  assert.equal(reveal.disabled, true)

  // Unmount exiting M1 and verify clean state with no leak
  submenu.remove()
  fileMenu.remove()
  localMenu.remove()

  // Direct remote -> local replacement without intervening null, plus hostDisabledReveal restore on cleanup
  contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-2', path: '/srv/b.ts' } })
  const m3 = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const m3Reveal = m3.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal' }))
  const m3HostDisabled = m3.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal disabled', disabled: true }))
  assert.equal(m3Reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1')
  assert.equal(m3Reveal.disabled, true)
  contextMenus.setActive({ kind: 'file', value: { sessionId: 'local-2', path: '/local/b.ts' } })
  assert.equal(m3Reveal.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), '1', 'direct remote -> local must not unhide exiting M3')
  assert.equal(m3Reveal.disabled, true)

  // Workspace menu: edit -> [hidden reveal] -> archive -> delete
  contextMenus.setActive({ kind: 'workspace', value: { workspaceId: 'zr~a1b2c3d4~ws-1' } })
  const wsMenu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-edit-outline-16', label: 'Edit' }))
  wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-folder-open-outline-16', label: 'Reveal' }))
  wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-archive-outline-16', label: 'Archive all' }))
  wsMenu.appendChild(makeStructuredMenuItem(makeEl, { plugin: WORKSPACE, icon: 'dsw-icon-trash-outline-16', label: 'Delete' }))
  assert.deepEqual(
    navItemsOf(wsMenu).map((b) => b.textContent),
    ['Edit', 'Archive all', 'Delete'],
  )
  wsMenu.remove()
  assert.equal(Boolean(sidebar.disabled), false)
  assert.equal(Boolean(floatItem.disabled), false)
  assert.equal(Boolean(copyPath.disabled), false)
  cleanup()
  assert.equal(m3Reveal.hasAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR), false)
  assert.equal(m3Reveal.disabled, false)
  assert.equal(m3Reveal.hasAttribute('disabled'), false)
  assert.equal(m3Reveal.hasAttribute('aria-hidden'), false)
  assert.equal(m3Reveal.hasAttribute('tabindex'), false)
  assert.equal(m3HostDisabled.disabled, true, 'host-disabled button must remain disabled after restore')
  assert.equal(m3HostDisabled.hasAttribute('disabled'), true)
  assert.equal(hostDisabledReveal.disabled, true, 'host-disabled button must remain disabled after restore')
  m3.remove()
})

test('R2-07: concurrent fileActions save (with/without finderAction) and copyImage do not steal pendingRemoteCopy', async (t) => {
  const dom = createMockDom()
  const { trackCleanup } = installMockGlobals(t, dom)
  const { doc, body, makeEl, makeEvent } = dom

  const OPEN_IN_APP = '@deepseek-ai/dsh-client-ui-open-in-app'
  const contextMenus = createContextMenusStore(null)
  const copyNotices = []
  const reported = []
  let nextSaveResult = { status: 'saved', path: '/tmp/file.png' }
  const origSave = async () => nextSaveResult
  const origCopyImage = async () => undefined
  const fileActions = { save: origSave, copyImage: origCopyImage }

  let cleanup
  installRemoteWorkspaceGuard(
    {
      effect(fn) {
        cleanup = fn()
        trackCleanup(() => cleanup?.())
      },
      get(name) {
        if (name === 'contextMenus') return contextMenus
        if (name === 'fileActions') return fileActions
        return undefined
      },
    },
    {
      probeRole: async () => 'client',
      lang: () => 'en',
      onCopyPathNotice: (message, serverId) => copyNotices.push({ message, serverId }),
      reportLocalSavedPath: async (savedPath) => {
        reported.push(savedPath)
      },
    },
  )
  await new Promise((r) => setTimeout(r, 0))

  contextMenus.setActive({ kind: 'file', value: { sessionId: 'zr~a1b2c3d4~s-1', path: '/srv/a.ts' } })
  const menu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const copyPath = menu.appendChild(makeStructuredMenuItem(makeEl, { plugin: OPEN_IN_APP, icon: 'dsw-icon-copy-outline-16', label: 'Copy path' }))

  // 1) Interleaved download carrying finderAction must pass through untouched, then clipboard failure must pass through untouched
  const finderAction = { label: 'Reveal', run: () => {} }
  doc.dispatchEvent(makeEvent('click', copyPath))
  contextMenus.notify('Downloaded', true, finderAction)
  assert.deepEqual(contextMenus.notifications.at(-1), { message: 'Downloaded', ok: true, rest: [finderAction] })
  assert.equal(copyNotices.length, 0)
  contextMenus.notify('Copy failed', false)
  assert.deepEqual(contextMenus.notifications.at(-1), { message: 'Copy failed', ok: false, rest: [] })
  assert.equal(copyNotices.length, 0)

  // 2) Interleaved download without finderAction (status: 'requested') must not steal pendingRemoteCopy
  doc.dispatchEvent(makeEvent('click', copyPath))
  nextSaveResult = { status: 'requested' }
  await fileActions.save('artifact-req', 'download')
  contextMenus.notify('Download started', true)
  assert.deepEqual(contextMenus.notifications.at(-1), { message: 'Download started', ok: true, rest: [] })
  assert.equal(copyNotices.length, 0)

  // 3) Interleaved fileActions.copyImage must not steal pendingRemoteCopy
  await fileActions.copyImage('artifact-img')
  contextMenus.notify('Copied', true)
  assert.deepEqual(contextMenus.notifications.at(-1), { message: 'Copied', ok: true, rest: [] })
  assert.equal(copyNotices.length, 0)

  // 4) Subsequent real copyPath notify STILL rewrites to localized remote notice
  contextMenus.notify('Copied', true)
  assert.deepEqual(copyNotices, [{ message: 'Copied remote path (lives on the host machine)', serverId: 'a1b2c3d4' }])
  assert.deepEqual(contextMenus.notifications.at(-1), {
    message: 'Copied remote path (lives on the host machine)',
    ok: true,
    rest: [],
  })

  // 5) Restore both save and copyImage cleanly on dispose
  assert.deepEqual(reported, [])
  cleanup()
  assert.equal(fileActions.save, origSave)
  assert.equal(fileActions.copyImage, origCopyImage)
  menu.remove()
})

