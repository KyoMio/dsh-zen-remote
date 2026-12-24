/**
 * Client and gateway each ship a LiveRegion.tsx. The gateway package cannot
 * import the plugin's src/, so the copies stay separate. This test locks the
 * pure text-signature helper that both use for announceSeq replay — the part
 * that must stay aligned. Intentional differences left alone:
 * - client exports SR_ONLY_STYLE and applies it when empty; gateway uses the
 *   .sr-only class without an inline style
 * - gateway FormError / StatusNotice default className to 'form-error' /
 *   'login-hint'; client leaves className undefined
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_PATH = path.join(root, 'src/client/LiveRegion.tsx')
const GATEWAY_PATH = path.join(root, 'gateway-server/src/web/components/LiveRegion.tsx')

function loadExtractTextSignature(filePath) {
  const source = fs.readFileSync(filePath, 'utf8')
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName: filePath,
  }).outputText
  const moduleObj = { exports: {} }
  // extractTextSignature is pure over strings/numbers/arrays; the module still
  // imports react for the components, so stub it just enough to load.
  const reactStub = {
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
  }
  const requireFn = (id) => {
    if (id === 'react') return reactStub
    if (id === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
    throw new Error(`Unexpected import in ${path.relative(root, filePath)}: ${id}`)
  }
  const fn = new Function('require', 'module', 'exports', transpiled)
  fn(requireFn, moduleObj, moduleObj.exports)
  assert.equal(typeof moduleObj.exports.extractTextSignature, 'function', filePath + ' must export extractTextSignature')
  return moduleObj.exports.extractTextSignature
}

test('client and gateway LiveRegion extractTextSignature stay aligned', () => {
  const client = loadExtractTextSignature(CLIENT_PATH)
  const gateway = loadExtractTextSignature(GATEWAY_PATH)

  const fixtures = [
    '',
    '   ',
    'hello',
    '  hello  ',
    0,
    42,
    null,
    undefined,
    false,
    true,
    ['a', 'b'],
    ['  a  ', 'b'],
    ['', 'x'],
    ['   ', ''],
    [1, 2, 3],
    ['a', null, 'b'],
    [['nested'], 'x'],
  ]

  for (const fixture of fixtures) {
    assert.deepEqual(
      client(fixture),
      gateway(fixture),
      'extractTextSignature mismatch for ' + JSON.stringify(fixture),
    )
  }

  // Opaque element-shaped values have no textual signature on either side.
  const opaque = { $$typeof: Symbol.for('react.element'), type: 'span', props: { children: 'x' } }
  assert.equal(client(opaque), null)
  assert.equal(gateway(opaque), null)
  assert.deepEqual(client([opaque, 'visible']), gateway([opaque, 'visible']))
  assert.equal(client([opaque, 'visible']), 'visible')
})
