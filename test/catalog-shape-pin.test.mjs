/* Compile-time shape isomorphism check for `CatalogShapePin` against
 * DSH 0.2.3-alpha.4+ `@deepseek-ai/dsh-api-settings-controller/types` (`ModelCatalog`).
 * Skipped on older DSH closures (e.g. 0.2.2-rc.5) where `settings-controller`
 * does not export `ModelCatalog`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const settingsTypes = join(ROOT, 'node_modules/@deepseek-ai/dsh-api-settings-controller/lib/types/types.d.ts')

test('alpha 官方 ModelCatalog 与合并四件套形状同构（编译期 pin）', (t) => {
  // rc5 通道：文件在但 ModelCatalog 导出不在（目录仍在 session-controller 旧家）——
  // 按导出存在性跳过，不按文件存在性。
  const typesText = existsSync(settingsTypes) ? readFileSync(settingsTypes, 'utf8') : ''
  if (!typesText.includes('ModelCatalog')) {
    t.skip('settings-controller does not export ModelCatalog in this DSH closure')
    return
  }
  const probeDir = join(ROOT, 'node_modules/.cache/catalog-shape-pin')
  mkdirSync(probeDir, { recursive: true })
  const probe = join(probeDir, 'probe.ts')
  writeFileSync(probe, `
import type { CatalogShapePin } from '../../../src/catalog-compat.js'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
// 单向 assignability：官方 → pin。合并链只消费 pin 面（见 catalog-compat.ts 注释），
// 上游破坏这个方向的兼容性（键消失/变必填/类型收窄失败）才影响合并语义。
declare const official: ModelCatalog
const pin: CatalogShapePin = official
void pin
`)
  let output = ''
  let failed = false
  try {
    execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', '--ignoreConfig', '--moduleResolution', 'bundler', '--module', 'esnext', '--target', 'es2022', probe], { cwd: ROOT, stdio: 'pipe' })
  } catch (error) {
    failed = true
    output = String(error.stdout ?? '') + String(error.stderr ?? '')
  }
  assert.equal(failed, false, `shape isomorphism broken upstream:\n${output.slice(0, 800)}`)
})
