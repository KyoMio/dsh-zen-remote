// 注释治理守卫的正反用例。
// 注意：本文件按 EXCLUDED_FILES 豁免自身扫描——夹具内容必须含 hack/TODO 字样，属设计性豁免。
// 用例覆盖：借口关键词两个方向、JSX 文本区误伤防护、花括号代码区命中、嵌套 JSX 与嵌套花括号、
// 生产站点词红线、纯 JS/TS（非 JSX）文件形态、CLI 子进程端到端拦截。
const { test } = require('node:test')
const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const guardPath = join(__dirname, '..', 'scripts', 'check-excuse-comments.mjs')

async function loadScanner() {
  return import(pathToFileURL(guardPath).href)
}

test('借口注释：普通代码注释命中', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource('foo.ts', 'const a = 1 // HACK: quick fix\n')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'excuse-comment')
  assert.equal(hits[0].line, 1)
})

test('借口注释：TODO/FIXME/XXX/workaround/权宜/临时补丁 全家族命中', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    '// TODO: later',
    '// FIXME broken',
    '// XXX smell',
    '// workaround for upstream',
    '// 权宜之计',
    '// 临时补丁先顶着',
  ].join('\n')
  assert.equal(scanSource('foo.ts', src).length, 6)
})

test('合法注释不误伤：小写 todo 是普通名词（todo panel 组件）不算借口', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource('foo.ts', '// sits next to the official todo panel\n')
  assert.equal(hits.length, 0)
  // 大写 TODO 才拦
  assert.equal(scanSource('foo.ts', '// TODO: later\n').length, 1)
})

test('占位写法不误伤："设备 xxx 网关" 的 xxx 不是 FIXME 家族', async () => {
  const { scanSource } = await loadScanner()
  assert.equal(scanSource('foo.ts', '// 提示文案形如"设备 xxx 网关已撤销授权"\n').length, 0)
})

test('字符串里的关键词不算注释', async () => {
  const { scanSource } = await loadScanner()
  const src = 'const url = "https://x.test/hack-path" // fine\nconst s = "TODO inside string"\n'
  assert.equal(scanSource('foo.ts', src).length, 0)
})

test('JSX 文本区：含 TODO 的裸 URL 文案不误伤', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    'export function View() {',
    '  return (',
    '    <div>',
    "      <p>Don't close https://example.test/help/TODO</p>",
    '    </div>',
    '  )',
    '}',
  ].join('\n')
  assert.equal(scanSource('view.tsx', src).length, 0)
})

test('JSX 花括号代码区：真 TODO 注释命中且定位精确', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    'export function View() {',
    '  return (',
    '    <div>',
    '      {/* TODO: localize this panel */}',
    '    </div>',
    '  )',
    '}',
  ].join('\n')
  const hits = scanSource('view.tsx', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].line, 4)
})

test('嵌套 JSX：闭合标签弹出自己文本层后，外层代码区注释仍命中', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    'export function Panel() {',
    '  return (',
    '    <section>',
    '      <div>',
    '        <span>text</span>',
    '      </div>',
    '    </section>',
    '  )',
    '}',
    '// TODO: real comment after nested jsx',
  ].join('\n')
  const hits = scanSource('panel.tsx', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].line, 10)
})

test('嵌套 JSX：内层花括号表达式里的注释命中到精确行', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    'export function Panel({ cond }) {',
    '  return (',
    '    <div>',
    '      {cond && (',
    '        <span>inner</span>',
    '      )}',
    '      {/* FIXME: nested inside braces */}',
    '    </div>',
    '  )',
    '}',
  ].join('\n')
  const hits = scanSource('panel.tsx', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].line, 7)
})

test('站点词检查：示例域名命中（生产专有词表不进公开仓，由内部发布验收注入校验）', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource('foo.ts', '// deployed at production-site.example edge\n')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'production-site-term')
  // 合法的文档示例域名不误伤（本仓 config.ts 用 dsh.example.com 讲解配置格式）
  assert.equal(scanSource('foo.ts', '// bare host like dsh.example.com\n').length, 0)
})

test('族 A 中文前缀：「临时：先凑合，下版再修」命中', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource('foo.ts', '// 临时：先凑合，下版再修\nexport {};\n')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'excuse-comment')
})

test('族 A 中文前缀：「临时，等上游」「临时方案」命中；定语「临时 URL」「临时文件」放行', async () => {
  const { scanSource } = await loadScanner()
  // 借口形态：跟标点/接续词
  assert.equal(scanSource('foo.ts', '// 临时，等上游修复\n').length, 1)
  assert.equal(scanSource('foo.ts', '// 临时方案\n').length, 1)
  // 定语形态（跟名词/空白+名词）不是借口
  assert.equal(scanSource('foo.ts', '// 临时 URL 在十分钟后过期\n').length, 0)
  assert.equal(scanSource('foo.ts', '// 临时文件在关闭后清理\n').length, 0)
})

test('族 B 范围限制留副本：「任务单只放开 5 个文件，故此处持有一份副本」命中', async () => {
  const { scanSource } = await loadScanner()
  const src = '/** 该文件未导出、而任务单只放开 5 个文件，故此处持有一份副本；改动判定规则必须两处同步。 */\nexport {};\n'
  const hits = scanSource('foo.ts', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'excuse-comment')
})

test('族 B 语序变体与中性说明：因果+复制类动词须与流程限制词同现，正常说明放行', async () => {
  const { scanSource } = await loadScanner()
  // 流程限制词 + 因果+内联 → 红
  assert.equal(scanSource('foo.ts', '// 白名单不能改，所以只能内联一份实现\n').length, 1)
  // 中性说明（无流程限制自白）不误伤
  assert.equal(scanSource('foo.ts', '// 本函数持有一份配置副本以避免共享可变状态\n').length, 0)
  assert.equal(scanSource('foo.ts', '// 复制自上游 vendor 文件，保持逐字一致\n').length, 0)
  // 因果+复制类动词单独出现是正当设计理由，不是借口
  assert.equal(scanSource('foo.ts', '// 消息可能重复投递，所以保留最近一次确认的序号\n').length, 0)
  assert.equal(scanSource('foo.ts', '// 缓冲区归调用方所有，所以复制一份以免异步读取时数据已变\n').length, 0)
})

test('正则字面量里的双斜线不被当注释', async () => {
  const { scanSource } = await loadScanner()
  const src = 'const re = /https?:\\/\\/example\\.com\\/TODO/\n'
  assert.equal(scanSource('foo.ts', src).length, 0)
})

test('嵌套花括号回归：JSX 属性内箭头函数块不提前弹出 code 模式', async () => {
  const { scanSource } = await loadScanner()
  const src = [
    'export function Btn() {',
    '  return <button onClick={() => { if (a) { b() } /* TODO */ }} />',
    '}',
  ].join('\n')
  const hits = scanSource('btn.tsx', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'excuse-comment')
  assert.equal(hits[0].line, 2)
})

test('嵌套花括号回归：模板插值内对象字面量不提前弹出 code 模式', async () => {
  const { scanSource } = await loadScanner()
  const src = 'const s = `${fn({ a: 1 }) /* hack */}`\n'
  const hits = scanSource('tmpl.ts', src)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'excuse-comment')
  assert.equal(hits[0].line, 1)
})

test('CLI 集成：当前仓库治理范围内零违规（含手写 lib 服务端）', () => {
  const result = spawnSync(process.execPath, [guardPath], {
    cwd: join(__dirname, '..'),
    encoding: 'utf8',
  })
  assert.equal(
    result.status,
    0,
    `guard CLI 应全绿。stderr:\n${result.stderr}\nstdout:\n${result.stdout}`,
  )
})

test('CLI 集成：子进程扫描临时违规目录必须非零退出并报告违规位置（mutation 自检）', (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'zr-guard-mutation-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  mkdirSync(join(tmpDir, 'src'), { recursive: true })
  writeFileSync(join(tmpDir, 'src', 'clean.ts'), '// 正常说明\nexport const ok = true\n')

  const cleanRun = spawnSync(process.execPath, [guardPath, '--root', tmpDir], {
    encoding: 'utf8',
  })
  assert.equal(cleanRun.status, 0, `干净目录应退出 0。stderr:\n${cleanRun.stderr}`)

  writeFileSync(join(tmpDir, 'src', 'bad.ts'), 'export const x = 1\n// hack: bypass\n')
  const dirtyRun = spawnSync(process.execPath, [guardPath, '--root', tmpDir], {
    encoding: 'utf8',
  })
  assert.equal(dirtyRun.status, 1, `含违规注释目录应退出 1。stdout:\n${dirtyRun.stdout}`)
  assert.match(dirtyRun.stderr, /src\/bad\.ts:2 \[excuse-comment\]/)
})


test('CSS：.css 文件的 /* */ 注释同样受借口注释门禁约束，字符串与 url() 里的内容不算注释', async () => {
  const { scanSource } = await loadScanner()
  const bad = scanSource('pwa/app.css', '.a { color: red; }\n/* TODO: tidy this later */\n')
  assert.equal(bad.length, 1)
  assert.equal(bad[0].line, 2)
  const workaround = scanSource('pwa/app.css', '/* dsh-mobile-nav does not add this workaround, so it stays here. */\n')
  assert.equal(workaround.length, 1)
  const notComment = scanSource('pwa/app.css', '.a { background: url(http://example.com/TODO.png); content: "// hack"; }\n')
  assert.equal(notComment.length, 0)
})

test('CLI 集成：.css 文件进入扫描范围', (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'zr-guard-css-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  mkdirSync(join(tmpDir, 'pwa'), { recursive: true })
  writeFileSync(join(tmpDir, 'pwa', 'app.css'), '/* shell rules */\n.a { color: red; }\n')
  const cleanRun = spawnSync(process.execPath, [guardPath, '--root', tmpDir], { encoding: 'utf8' })
  assert.equal(cleanRun.status, 0, 'clean css should pass: ' + cleanRun.stderr)
  assert.match(cleanRun.stdout, /1 files scanned/)
  writeFileSync(join(tmpDir, 'pwa', 'app.css'), '/* TODO workaround hack */\n.a { color: red; }\n')
  const dirtyRun = spawnSync(process.execPath, [guardPath, '--root', tmpDir], { encoding: 'utf8' })
  assert.equal(dirtyRun.status, 1, 'css with an excuse comment should fail')
  assert.match(dirtyRun.stderr, /pwa\/app\.css:1 \[excuse-comment\]/)
})

test('仓库没有 ESLint：源码里不应再出现不起作用的 eslint-disable 注释', () => {
  const fs = require('node:fs')
  const root = join(__dirname, '..')
  const pkg = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8'))
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
  assert.ok(!Object.keys(deps).some((d) => /eslint/.test(d)), '若引入 ESLint，请删除本检查')
  const offenders = []
  const walkDir = (dir) => {
    for (const entry of fs.readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = dir + '/' + entry.name
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === 'dist') continue
        walkDir(rel)
      } else if (/\.(tsx?|mjs|cjs|js)$/.test(entry.name) && rel !== 'test/excuse-comments-guard.test.cjs') {
        fs.readFileSync(join(root, rel), 'utf8').split('\n').forEach((line, i) => {
          if (/eslint-disable/.test(line)) offenders.push(rel + ':' + (i + 1))
        })
      }
    }
  }
  for (const dir of ['src', 'gateway-server/src', 'pwa', 'test', 'scripts']) walkDir(dir)
  assert.deepEqual(offenders, [], '仓库没有配置 ESLint，eslint-disable 注释不起作用，请直接删掉：' + offenders.join(', '))
})
