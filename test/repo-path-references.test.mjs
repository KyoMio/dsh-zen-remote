// repo-path-references.test.mjs — 文档与注释里写出的仓库路径必须真实存在。
//
// 背景：2026-11-16 测试套件整改删掉了一批 scripts/check-*.mjs 与测试文件，
// 但 AGENTS.md、docs/ 和源码注释里仍有二十来处指向它们的引用，读者按图索骥会找不到文件。
//
// 规则：
// - 扫描 git 跟踪的文本文件（lib/ 是构建产物，随源码裁决，不重复扫）。
// - 只认带已知扩展名、以仓库顶层目录开头的路径；前面紧挨路径字符（相对路径、URL）的不算。
// - gateway-server/ 下的文件里，src/... test/... 这类写法按子包根目录解析。
// - .css 结尾的样式模块引用允许对应到同名 .css.ts（如 src/client/styles/misc.css）。
// - .gitignore 本身列出的就是刻意不入库的本地文件，不参与检查；本测试文件自身含反例路径，同样跳过。
// - 只留在本地、不入库的文档列入白名单 LOCAL_ONLY_PATHS；每条都写明原因。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

// 只留在本地、故意不入库的文档。新增本地文档时在这里登记，并写明原因。
const LOCAL_ONLY_PATHS = new Map([
  ['docs/testing.md', 'AGENTS.md 引用的本地文档，docs 未全部纳入 git 跟踪（Kyomio 确认）'],
  ['docs/release.md', 'AGENTS.md 引用的本地文档，docs 未全部纳入 git 跟踪（Kyomio 确认）'],
  ['docs/spike-relay.md', '.gitignore 明确排除的本地设计记录，源码注释仍引用它'],
  ['docs/SPEC.md', '.gitignore 明确排除的本地设计文档'],
  ['docs/push-policy.md', '.gitignore 明确排除的本地文档'],
  ['docs/research-ime-keyboard-occlusion.md', '调研中间产物，已撤出仓库、本地留档，源码注释仍引用它'],
])

// 不是仓库路径的写法：测试夹具里的样例路径、URL 路径、护栏里故意点名的不应存在的位置。
const NOT_REPO_PATHS = new Map([
  ['src/a.ts', 'test/relay-e2e.test.cjs 里差异对比夹具的样例路径'],
  ['test/client.js', 'test/gateway.test.cjs 里插件资源 URL 的路径部分'],
  ['scripts/lan-gate.mjs', 'architecture-guardrails ② 点名的不应存在的位置'],
])

const TOP_DIRS = ['scripts', 'test', 'docs', 'src', 'pwa', 'gateway-server', 'bin', 'assets', '\\.github']
const EXTENSIONS = ['mjs', 'cjs', 'js', 'mts', 'cts', 'ts', 'tsx', 'md', 'json', 'css', 'yml', 'yaml', 'html', 'txt', 'svg']
const PATH_RE = new RegExp(
  '(?<![A-Za-z0-9_./@-])((?:' + TOP_DIRS.join('|') + ')/[A-Za-z0-9_./-]*?[A-Za-z0-9_-]\\.(?:' + EXTENSIONS.join('|') + '))(?![A-Za-z0-9_/-])',
  'g',
)
const BINARY_RE = /\.(png|jpe?g|gif|webp|ico|woff2?|ttf|gz|tgz|zip|pdf)$/i

function existsAsRepoPath(p, fromFile) {
  if (existsSync(join(root, p))) return true
  if (p.endsWith('.css') && existsSync(join(root, p + '.ts'))) return true
  if (fromFile.startsWith('gateway-server/') && !p.startsWith('gateway-server/')) {
    if (existsSync(join(root, 'gateway-server', p))) return true
  }
  return false
}

function trackedTextFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter((f) => f && !f.startsWith('lib/') && !BINARY_RE.test(f) && f !== '.gitignore' && f !== 'test/repo-path-references.test.mjs' && !f.endsWith('pnpm-lock.yaml'))
}

export function findMissingRepoPathReferences(files) {
  const missing = []
  for (const { file, text } of files) {
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      for (const m of lines[i].matchAll(PATH_RE)) {
        const p = m[1]
        if (LOCAL_ONLY_PATHS.has(p) || NOT_REPO_PATHS.has(p)) continue
        if (existsAsRepoPath(p, file)) continue
        missing.push(file + ':' + (i + 1) + ' 引用了不存在的 ' + p)
      }
    }
  }
  return missing
}

test('references to repository paths point at files that exist (local-only docs allowlisted)', () => {
  // Negative proof: a reference to a deleted check script is reported, local-only docs are not.
  const probe = findMissingRepoPathReferences([
    { file: 'src/example.ts', text: '// pinned by scripts/check-tablet-safe-area.mjs\n' },
    { file: 'AGENTS.md', text: '| 写测试 | ' + String.fromCharCode(96) + 'docs/testing.md' + String.fromCharCode(96) + ' |\n' },
    { file: 'src/example.ts', text: "import x from './src/nope.ts'\n" },
  ])
  assert.deepEqual(probe, ['src/example.ts:1 引用了不存在的 scripts/check-tablet-safe-area.mjs'])

  const files = trackedTextFiles().map((file) => ({ file, text: readFileSync(join(root, file), 'utf8') }))
  const missing = findMissingRepoPathReferences(files)
  assert.deepEqual(
    missing,
    [],
    '以下引用指向不存在的仓库路径。请改为现在实际执行该检查的文件；没有替代的就删掉引用。' +
      '如果目标是只留在本地的文档，请在 test/repo-path-references.test.mjs 的 LOCAL_ONLY_PATHS 登记并写明原因：\n  ' +
      missing.join('\n  '),
  )
})
