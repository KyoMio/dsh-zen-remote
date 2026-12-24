import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  classifyRemoteWorkspaceMenuLabel,
  normalizeRemoteWorkspaceGuardLang,
  remoteWorkspaceActionHint,
} from '../src/client-data/remote-workspace-guard.ts'
import {
  REMOTE_WS_HINT_TOAST_VALUE,
  REMOTE_WS_UNSUPPORTED_ITEM_ATTR,
  installRemoteWorkspaceGuard,
} from '../src/client/effects/remote-workspace-guard.ts'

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

  function matchesSingle(el, sel) {
    if (sel === '[role="treeitem"]') return el.getAttribute('role') === 'treeitem'
    if (sel === '[data-context-menu]') return el.hasAttribute('data-context-menu')
    if (sel === 'button[role="menuitem"]') {
      return el.tagName === 'BUTTON' && el.getAttribute('role') === 'menuitem'
    }
    if (sel === `[${REMOTE_WS_UNSUPPORTED_ITEM_ATTR}]`) {
      return el.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR)
    }
    return false
  }

  function makeEl(tag, attrs = {}, text = '') {
    const map = new Map(Object.entries(attrs))
    const dataset = {}
    const style = { cssText: '' }
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentElement: null,
      children: [],
      textContent: text,
      dataset,
      style,
      getAttribute(name) {
        if (name === 'data-zen-remote' && dataset.zenRemote !== undefined) return dataset.zenRemote
        return map.has(name) ? map.get(name) : null
      },
      setAttribute(name, value) {
        map.set(name, String(value))
      },
      hasAttribute(name) {
        if (name === 'data-zen-remote' && dataset.zenRemote !== undefined) return true
        return map.has(name)
      },
      removeAttribute(name) {
        map.delete(name)
      },
      appendChild(child) {
        child.parentElement = this
        this.children.push(child)
        return child
      },
      remove() {
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this)
          if (idx >= 0) this.parentElement.children.splice(idx, 1)
          this.parentElement = null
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

  return { doc, body, makeEl, makeEvent, dispatched }
}

test('installRemoteWorkspaceGuard intercepts unsupported remote workspace menu actions, preserves New Session and local workspaces, and stays inactive on host', async (t) => {
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevMO = globalThis.MutationObserver
  const prevKE = globalThis.KeyboardEvent
  t.after(() => {
    globalThis.document = prevDoc
    globalThis.window = prevWin
    globalThis.MutationObserver = prevMO
    globalThis.KeyboardEvent = prevKE
  })

  const { doc, body, makeEl, makeEvent, dispatched } = createMockDom()
  globalThis.document = doc
  globalThis.window = { addEventListener() {}, removeEventListener() {} }
  const observers = []
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      observers.push(this)
    }
    observe() {}
    disconnect() {
      this.disconnected = true
    }
  }
  globalThis.KeyboardEvent = class {
    constructor(type, init = {}) {
      this.type = type
      this.key = init.key ?? ''
    }
  }

  const remoteRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:zr~srv1~ws-1' }))
  const remoteMenuBtn = remoteRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))
  const localRow = body.appendChild(makeEl('div', { role: 'treeitem', 'data-row-key': 'workspace:local-ws-1' }))
  const localMenuBtn = localRow.appendChild(makeEl('button', { 'data-context-menu-trigger': 'true' }, '...'))

  const menu = body.appendChild(makeEl('div', { 'data-context-menu': '' }))
  const newSessionItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '新建会话'))
  const editItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '编辑工作区…'))
  const renameItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '重命名'))
  const deleteItem = menu.appendChild(makeEl('button', { role: 'menuitem' }, '删除工作区'))

  let cleanup
  const ctx = {
    effect(fn) {
      cleanup = fn()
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

  // 1. Opening context menu on a remote workspace row annotates edit/rename/delete but not New Session.
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  assert.equal(newSessionItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  assert.equal(editItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'edit')
  assert.equal(renameItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'rename')
  assert.equal(deleteItem.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), 'delete')
  assert.match(editItem.getAttribute('title') ?? '', /编辑远程工作区/)

  // 2. Clicking "New Session" on remote workspace is NOT intercepted.
  const newSessionClick = makeEvent('click', newSessionItem)
  doc.dispatchEvent(newSessionClick)
  assert.equal(newSessionClick.defaultPrevented, false)
  assert.equal(hints.length, 0)

  // 3. Clicking "Edit Workspace…" on remote workspace IS intercepted, shows toast, and dispatches Escape.
  const editClick = makeEvent('click', editItem)
  doc.dispatchEvent(editClick)
  assert.equal(editClick.defaultPrevented, true)
  assert.equal(editClick.propagationStopped, true)
  assert.equal(hints.length, 1)
  assert.equal(hints[0].kind, 'edit')
  assert.match(hints[0].message, /编辑远程工作区/)
  assert.ok(dispatched.some((e) => e.type === 'keydown' && e.key === 'Escape'))
  const toasts = body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE)
  assert.equal(toasts.length, 1)
  assert.equal(toasts[0].getAttribute('role'), 'status')
  assert.equal(toasts[0].getAttribute('aria-live'), 'polite')
  assert.equal(toasts[0].textContent, hints[0].message)

  // 4. Switching language to English yields English hint for Delete.
  lang = 'en'
  doc.dispatchEvent(makeEvent('contextmenu', remoteRow))
  const delClick = makeEvent('click', deleteItem)
  doc.dispatchEvent(delClick)
  assert.equal(delClick.defaultPrevented, true)
  assert.equal(hints.length, 2)
  assert.equal(hints[1].kind, 'delete')
  assert.match(hints[1].message, /Deleting remote workspaces/)

  // 5. Interacting with a local workspace clears annotations and never intercepts clicks.
  doc.dispatchEvent(makeEvent('pointerdown', localMenuBtn))
  assert.equal(editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  const localEditClick = makeEvent('click', editItem)
  doc.dispatchEvent(localEditClick)
  assert.equal(localEditClick.defaultPrevented, false)
  assert.equal(hints.length, 2)

  // 6. Cleanup removes toast and disconnects observer.
  cleanup()
  assert.equal(body.children.filter((el) => el.dataset.zenRemote === REMOTE_WS_HINT_TOAST_VALUE).length, 0)
  assert.equal(observers[0].disconnected, true)

  // 7. Host role stays completely inactive (zero annotations, zero interception).
  let hostCleanup
  installRemoteWorkspaceGuard(
    { effect(fn) { hostCleanup = fn() } },
    { probeRole: async () => 'host', lang: () => 'en' },
  )
  await new Promise((r) => setTimeout(r, 0))
  doc.dispatchEvent(makeEvent('pointerdown', remoteMenuBtn))
  assert.equal(editItem.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR), false)
  const hostEditClick = makeEvent('click', editItem)
  doc.dispatchEvent(hostEditClick)
  assert.equal(hostEditClick.defaultPrevented, false)
  hostCleanup()
})
