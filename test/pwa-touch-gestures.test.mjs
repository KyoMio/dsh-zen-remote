import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const touchGesturesSource = readFileSync(join(rootDir, 'pwa', 'touch-gestures.js'), 'utf8')

function createTouchGesturesEnv({
  initialScale = null,
  hasBody = true,
  language = 'zh-CN',
  coarsePointer = true,
} = {}) {
  const storage = new Map()
  if (initialScale !== null) {
    storage.set('dsh-pwa-fontscale', String(initialScale))
  }

  const cssVars = new Map()
  const docListeners = new Map()
  const listenerAddCounts = new Map()

  class MockElement {
    constructor(tagName) {
      this.tagName = tagName.toUpperCase()
      this.children = []
      this.parentNode = null
      this.textContent = ''
      this.attrs = new Map()
      this.style = { cssText: '' }
      this._listeners = new Map()
    }

    get isConnected() {
      return this.parentNode !== null
    }

    appendChild(child) {
      if (child.parentNode !== null) {
        child.remove()
      }
      child.parentNode = this
      this.children.push(child)
      return child
    }

    remove() {
      if (this.parentNode === null) return
      const idx = this.parentNode.children.indexOf(this)
      if (idx !== -1) this.parentNode.children.splice(idx, 1)
      this.parentNode = null
    }

    setAttribute(name, value) {
      this.attrs.set(name, String(value))
    }

    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null
    }

    addEventListener(type, fn) {
      let list = this._listeners.get(type)
      if (list === undefined) {
        list = []
        this._listeners.set(type, list)
      }
      list.push(fn)
    }

    click() {
      for (const fn of [...(this._listeners.get('click') ?? [])]) {
        fn({ type: 'click', target: this })
      }
    }
  }

  const createBody = () => new MockElement('body')

  const documentObj = {
    documentElement: {
      style: {
        setProperty(name, value) {
          cssVars.set(name, String(value))
        },
        getPropertyValue(name) {
          return cssVars.get(name) ?? ''
        },
      },
    },
    body: hasBody ? createBody() : null,
    createElement(tagName) {
      return new MockElement(tagName)
    },
    addEventListener(type, fn, options) {
      listenerAddCounts.set(type, (listenerAddCounts.get(type) ?? 0) + 1)
      let list = docListeners.get(type)
      if (list === undefined) {
        list = []
        docListeners.set(type, list)
      }
      const once = Boolean(options && typeof options === 'object' && options.once)
      list.push({ fn, once })
    },
  }

  const localStorageObj = {
    getItem(key) {
      return storage.has(key) ? storage.get(key) : null
    },
    setItem(key, value) {
      storage.set(key, String(value))
    },
  }

  const windowObj = {
    matchMedia() {
      return { matches: coarsePointer }
    },
  }

  const context = {
    window: windowObj,
    document: documentObj,
    localStorage: localStorageObj,
    navigator: { language },
    Math,
    parseFloat,
    String,
  }

  vm.runInNewContext(touchGesturesSource, context, { filename: 'pwa/touch-gestures.js' })

  function emitDoc(type, event = {}) {
    const list = docListeners.get(type) ?? []
    const snapshot = [...list]
    for (const entry of snapshot) {
      if (entry.once) {
        const idx = list.indexOf(entry)
        if (idx !== -1) list.splice(idx, 1)
      }
      entry.fn(event)
    }
  }

  function pinch(startDist, endDist) {
    let prevented = 0
    emitDoc('touchstart', {
      touches: [
        { clientX: 0, clientY: 0 },
        { clientX: startDist, clientY: 0 },
      ],
    })
    emitDoc('touchmove', {
      touches: [
        { clientX: 0, clientY: 0 },
        { clientX: endDist, clientY: 0 },
      ],
      preventDefault() {
        prevented += 1
      },
    })
    emitDoc('touchend', { touches: [] })
    return { prevented }
  }

  return {
    document: documentObj,
    createBody,
    emitDoc,
    pinch,
    getFontScale: () => cssVars.get('--dsh-pwa-font-scale'),
    getStoredScale: () => localStorageObj.getItem('dsh-pwa-fontscale'),
    getResetButtons: () => (documentObj.body ? documentObj.body.children.filter((el) => el.tagName === 'BUTTON') : []),
    getListenerAddCount: (type) => listenerAddCounts.get(type) ?? 0,
  }
}

test('pinching from 1.0 to 1.5 mounts the reset button dynamically', () => {
  const env = createTouchGesturesEnv({ initialScale: null, language: 'zh-CN' })

  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getResetButtons().length, 0, 'no reset button at default scale 1.0')

  const { prevented } = env.pinch(100, 150)
  assert.equal(prevented, 1, 'two-finger touchmove prevents native pinch-zoom')
  assert.equal(env.getFontScale(), '1.5')
  assert.equal(env.getStoredScale(), '1.5')

  const buttons = env.getResetButtons()
  assert.equal(buttons.length, 1, 'reset button is mounted after pinching to 1.5')
  assert.equal(buttons[0].textContent, '字AA')
  assert.equal(buttons[0].getAttribute('aria-label'), '恢复默认字号')
})

test('clicking reset removes button and pinching again to 1.5 re-mounts it', () => {
  const env = createTouchGesturesEnv({ initialScale: '1.5', language: 'en-US' })

  assert.equal(env.getResetButtons().length, 1, 'initial scaled state mounts reset button')
  const firstBtn = env.getResetButtons()[0]
  assert.equal(firstBtn.textContent, 'AA')
  assert.equal(firstBtn.getAttribute('aria-label'), 'Reset font size')

  firstBtn.click()
  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getStoredScale(), '1')
  assert.equal(env.getResetButtons().length, 0, 'reset click removes button')

  env.pinch(100, 150)
  assert.equal(env.getFontScale(), '1.5')
  assert.equal(env.getStoredScale(), '1.5')
  assert.equal(env.getResetButtons().length, 1, 'subsequent pinch re-mounts reset button')
  assert.strictEqual(env.getResetButtons()[0], firstBtn, 'reuses the lazily created button instance')

  env.getResetButtons()[0].click()
  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getResetButtons().length, 0, 're-mounted button still resets on click')
})

test('pinching back from 1.5 to 1.0 automatically removes the reset button', () => {
  const env = createTouchGesturesEnv({ initialScale: '1.5' })

  assert.equal(env.getResetButtons().length, 1)

  env.pinch(150, 100)
  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getStoredScale(), '1')
  assert.equal(env.getResetButtons().length, 0, 'pinching back to 1.0 removes reset button')
})

test('touchcancel clears pinchStartDist so subsequent touchmove does not scale font', () => {
  const env = createTouchGesturesEnv({ initialScale: null })

  env.emitDoc('touchstart', {
    touches: [
      { clientX: 0, clientY: 0 },
      { clientX: 100, clientY: 0 },
    ],
  })
  env.emitDoc('touchcancel', {})

  let prevented = 0
  env.emitDoc('touchmove', {
    touches: [
      { clientX: 0, clientY: 0 },
      { clientX: 160, clientY: 0 },
    ],
    preventDefault() {
      prevented += 1
    },
  })

  assert.equal(prevented, 0, 'cancelled pinch ignores subsequent touchmove')
  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getStoredScale(), null)
  assert.equal(env.getResetButtons().length, 0)
})

test('when document.body is initially null, DOMContentLoaded listener is deduplicated and checks latest scale', () => {
  const env = createTouchGesturesEnv({ initialScale: '1.5', hasBody: false })

  assert.equal(env.getListenerAddCount('DOMContentLoaded'), 1, 'initial scale != 1 registers one DOMContentLoaded listener')

  // Pinch again while document.body is still null; should not register duplicate listeners.
  env.pinch(100, 110)
  assert.equal(env.getFontScale(), '1.6')
  assert.equal(env.getListenerAddCount('DOMContentLoaded'), 1, 'repeated syncResetButton does not add duplicate DOMContentLoaded listeners')

  // Body becomes ready and DOMContentLoaded fires -> button mounts once.
  env.document.body = env.createBody()
  env.emitDoc('DOMContentLoaded', {})
  assert.equal(env.getResetButtons().length, 1, 'button mounts on DOMContentLoaded when scale != 1')

  // Second scenario: scale returns to 1.0 before DOMContentLoaded fires -> button must not mount.
  const envReturnedToDefault = createTouchGesturesEnv({ initialScale: '1.5', hasBody: false })
  assert.equal(envReturnedToDefault.getListenerAddCount('DOMContentLoaded'), 1)

  envReturnedToDefault.pinch(150, 100)
  assert.equal(envReturnedToDefault.getFontScale(), '1')

  envReturnedToDefault.document.body = envReturnedToDefault.createBody()
  envReturnedToDefault.emitDoc('DOMContentLoaded', {})
  assert.equal(envReturnedToDefault.getResetButtons().length, 0, 'button is not mounted when scale returned to 1.0 before DOMContentLoaded')
})

test('zero-distance two-finger touchstart still prevents native zoom without producing NaN or Infinity', () => {
  const env = createTouchGesturesEnv({ initialScale: null })

  env.emitDoc('touchstart', {
    touches: [
      { clientX: 50, clientY: 50 },
      { clientX: 50, clientY: 50 },
    ],
  })

  let prevented = 0
  env.emitDoc('touchmove', {
    touches: [
      { clientX: 50, clientY: 50 },
      { clientX: 200, clientY: 50 },
    ],
    preventDefault() {
      prevented += 1
    },
  })

  assert.equal(prevented, 1, 'zero-distance pinch still prevents native pinch-zoom')
  assert.equal(env.getFontScale(), '1')
  assert.equal(env.getStoredScale(), null)
  assert.equal(env.getResetButtons().length, 0)

  env.emitDoc('touchcancel', {})
  env.emitDoc('touchmove', {
    touches: [
      { clientX: 50, clientY: 50 },
      { clientX: 220, clientY: 50 },
    ],
    preventDefault() {
      prevented += 1
    },
  })

  assert.equal(prevented, 1, 'cancelled zero-distance pinch ignores subsequent touchmove')
})
