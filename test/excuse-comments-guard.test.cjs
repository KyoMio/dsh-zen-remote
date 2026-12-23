// 注释治理守卫的正反用例。
// 注意：本文件按 EXCLUDED_FILES 豁免自身扫描——夹具内容必须含 hack/TODO 字样，属设计性豁免。
// 用例覆盖：借口关键词两个方向、JSX 文本区误伤防护、花括号代码区命中、嵌套 JSX 与嵌套花括号、
// 生产站点词红线、纯 JS/TS（非 JSX）文件形态、CLI 子进程端到端拦截、死 eslint-disable、
// TS 抑制注释、生产评审过程噪音与只降不升棘轮基线、TSX 泛型箭头后的注释、
// 根入口生产文件与 .css.ts 模板字面量内 CSS 注释扫描。
const { test } = require('node:test')
const assert = require('node:assert')
const { spawnSync } = require('node:child_process')
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

const guardPath = join(__dirname, '..', 'scripts', 'check-excuse-comments.mjs')
// 测试夹具路径在运行时拼出，避免静态仓库路径引用检查把样例当成真实文件引用。
const FIXTURE_SRC_FOO = ['src', 'foo.ts'].join('/')
const FIXTURE_PWA_APP_JS = ['pwa', 'app.js'].join('/')
const FIXTURE_GATEWAY_TS = ['gateway-server/src', 'x.ts'].join('/')
const FIXTURE_BIN_MJS = ['bin', 'x.mjs'].join('/')
const FIXTURE_TEST_FOO = ['test', 'foo.test.cjs'].join('/')
const FIXTURE_SRC_LEGACY = ['src', 'legacy.ts'].join('/')
const FIXTURE_SRC_CLEAN = ['src', 'clean.ts'].join('/')
const FIXTURE_SRC_MISSING = ['src', 'missing.ts'].join('/')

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

test('正则字面量紧跟块注释或行注释不被词法吞没（/foo//*\\nTODO\\n*/ 回归）', async () => {
  const { scanSource } = await loadScanner()
  const blockAfterRegex = scanSource('foo.ts', 'const re = /foo//*\nTODO\n*/\n')
  assert.equal(blockAfterRegex.length, 1)
  assert.equal(blockAfterRegex[0].rule, 'excuse-comment')
  assert.equal(blockAfterRegex[0].line, 1)

  const singleLineBlockAfterRegex = scanSource('foo.ts', 'const re = /foo//* TODO */\n')
  assert.equal(singleLineBlockAfterRegex.length, 1)
  assert.equal(singleLineBlockAfterRegex[0].rule, 'excuse-comment')
  assert.equal(singleLineBlockAfterRegex[0].line, 1)

  const lineAfterRegex = scanSource('foo.ts', 'const re = /foo///TODO\n')
  assert.equal(lineAfterRegex.length, 1)
  assert.equal(lineAfterRegex[0].rule, 'excuse-comment')
  assert.equal(lineAfterRegex[0].line, 1)

  const blockAfterRegexFlags = scanSource('foo.ts', 'const re = /foo/gi/* hack */\n')
  assert.equal(blockAfterRegexFlags.length, 1)
  assert.equal(blockAfterRegexFlags[0].rule, 'excuse-comment')
  assert.equal(blockAfterRegexFlags[0].line, 1)
})

test('词法边界回归：正则内部 /* TODO */ 不误报、除法后行注释命中、嵌套模板插值内外注释精确命中', async () => {
  const { scanSource, extractComments } = await loadScanner()

  // 正则内部包含 // 或 /* TODO */ 不得误报
  for (const rel of ['foo.ts', 'foo.mts', 'foo.js', 'foo.cjs', 'foo.mjs']) {
    assert.equal(scanSource(rel, 'const re1 = /a\\/\\/TODO/\nconst re2 = /\\/* TODO *\\//\nconst re3 = /[/]//* TODO */\n').length, 1)
    assert.equal(scanSource(rel, 'const re1 = /foo\\/\\/TODO/\nconst re2 = /[/* TODO */]/\nconst re3 = /=bar\\/\\/TODO/\n').length, 0)

    // 除法表达式后接行注释必须命中
    const divHits = scanSource(rel, 'const ratio = a / b // TODO\nconst chained = (a + b) / c / d // FIXME\n')
    assert.equal(divHits.length, 2, `${rel} 应命中除法后的两处注释：${JSON.stringify(divHits)}`)
    assert.equal(divHits[0].line, 1)
    assert.equal(divHits[1].line, 2)

    // 嵌套模板字面量插值内外注释精确命中，模板文本内的 // TODO 不误报
    const nestedTmpl = [
      'const msg = `outer // TODO not comment ${',
      '  /* TODO: inside outer interpolation */',
      '  `inner /* hack not comment */ ${',
      '    // FIXME: inside nested interpolation',
      '    value',
      '  } inner tail // XXX not comment`',
      '} outer tail` // TODO: after template',
    ].join('\n')
    const tmplHits = scanSource(rel, nestedTmpl)
    assert.deepEqual(
      tmplHits.map((h) => ({ line: h.line, rule: h.rule })),
      [
        { line: 2, rule: 'excuse-comment' },
        { line: 4, rule: 'excuse-comment' },
        { line: 7, rule: 'excuse-comment' },
      ],
      `${rel} 嵌套模板插值内外注释行号应精确对齐`,
    )
  }

  // 非 JSX 快速扫描路径与 JSX AST 路径在复杂词法样本上逐条等价
  const complexSrc = [
    'const re1 = /foo//*\nTODO\n*/',
    'const re2 = /foo//* TODO */',
    'const re3 = /=foo/g // after slash-equals regex',
    'if (cond) /bar/.test(x) /* after condition paren */',
    'const d = obj.default / 2 // division after keyword property',
    'const t = `a ${ /* c1 */ `b ${ /* c2 */ 1 } c` } d` // c3',
  ].join('\n')
  assert.deepEqual(
    extractComments(complexSrc, { jsx: false }),
    extractComments(complexSrc, { jsx: true }),
    'scanner 快速路径与 AST 路径提取结果应逐条一致',
  )
})

test('比较运算符紧跟行注释（`1 <// TODO`）在 JS/TS 各扩展名下都命中', async () => {
  const { scanSource } = await loadScanner()
  for (const rel of ['foo.ts', 'foo.mts', 'foo.js', 'foo.cjs', 'foo.mjs']) {
    const todo = scanSource(rel, 'const x = 1 <// TODO\n2\n')
    assert.equal(
      todo.length,
      1,
      `${rel} 应命中 <// TODO，实际：${JSON.stringify(todo)}`,
    )
    assert.equal(todo[0].rule, 'excuse-comment')
    assert.equal(todo[0].line, 1)

    const ignored = scanSource(rel, 'const x = 1 <// @ts-ignore\n2\n')
    assert.equal(ignored.length, 1, `${rel} 应命中 <// @ts-ignore`)
    assert.equal(ignored[0].rule, 'ts-suppression')
    assert.equal(ignored[0].line, 1)

    const eslint = scanSource(rel, 'const x = 1 <// eslint-disable\n2\n')
    assert.equal(eslint.length, 1, `${rel} 应命中 <// eslint-disable`)
    assert.equal(eslint[0].rule, 'dead-eslint-disable')
    assert.equal(eslint[0].line, 1)

    const site = scanSource(rel, 'const x = 1 <// production-site.example\n2\n')
    assert.equal(site.length, 1, `${rel} 应命中 <// 站点词`)
    assert.equal(site[0].rule, 'production-site-term')
    assert.equal(site[0].line, 1)
  }
})

test('注释紧邻合法正则与伪字符串边界：不能吞掉行注释也不能把正则内容当注释', async () => {
  const { scanSource } = await loadScanner()
  const allExtensions = ['foo.ts', 'foo.mts', 'foo.cts', 'foo.js', 'foo.cjs', 'foo.mjs', 'foo.tsx', 'foo.jsx']
  for (const rel of allExtensions) {
    // 块注释的尾斜杠不属于后面的正则；行注释必须被识别。
    const commentAfterRegex = scanSource(rel, "const re = /* note *//'/; // TODO\n")
    assert.equal(
      commentAfterRegex.length,
      1,
      `${rel} 应命中紧跟合法正则的行注释，实际：${JSON.stringify(commentAfterRegex)}`,
    )
    assert.equal(commentAfterRegex[0].rule, 'excuse-comment')
    assert.equal(commentAfterRegex[0].line, 1)

    // 正则内部 `[//]` 的双斜线不是注释。
    const regexContent = scanSource(rel, 'const re = /* note *//[//]TODO/;\n')
    assert.equal(regexContent.length, 0, `${rel} 不应把正则内部当注释：${JSON.stringify(regexContent)}`)
  }
  for (const rel of ['foo.ts', 'foo.mts', 'foo.js', 'foo.cjs', 'foo.mjs']) {
    // 非 JSX 扩展名不得按 JSX 解析，字符串里的斜线/引号不能把后续 TODO 吞掉。
    const pseudoString = scanSource(rel, 'const x = 1 <// see "a/b" TODO\n2;\n')
    assert.equal(pseudoString.length, 1, `${rel} 应命中伪字符串场景下的 TODO：${JSON.stringify(pseudoString)}`)
    assert.equal(pseudoString[0].rule, 'excuse-comment')
    assert.equal(pseudoString[0].line, 1)
  }
})

test('JS 扩展名中的尖括号与正则边界：不误判为泛型参数也不把正则内容当注释', async () => {
  const { scanSource } = await loadScanner()
  for (const rel of ['foo.js', 'foo.cjs', 'foo.mjs']) {
    const commentAfterRegex = scanSource(rel, "const x = [0 < 1, 2 > /'/.source.length]; // TODO\n")
    assert.equal(
      commentAfterRegex.length,
      1,
      `${rel} 应命中数组比较后的行注释：${JSON.stringify(commentAfterRegex)}`,
    )
    assert.equal(commentAfterRegex[0].rule, 'excuse-comment')
    assert.equal(commentAfterRegex[0].line, 1)

    const regexContent = scanSource(rel, 'const x = [0 < 1, 2 > /[//]TODO/.source.length];\n')
    assert.equal(regexContent.length, 0, `${rel} 不应把正则内部当注释：${JSON.stringify(regexContent)}`)
  }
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

test('仓内集成：当前仓库治理范围内零违规（含手写 lib 服务端）', async () => {
  const { runCheck } = await loadScanner()
  const result = runCheck({ root: join(__dirname, '..') })
  assert.equal(
    result.ok,
    true,
    `guard 应全绿，发现违规：\n${result.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.message}`).join('\n')}`,
  )
  assert.ok(result.filesScanned > 0, 'should scan repository files')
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
  assert.match(cleanRun.stdout, /1 files scanned, 0 violations/)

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

test('目录扫描：.css 文件进入扫描范围', async (t) => {
  const { runCheck } = await loadScanner()
  const tmpDir = mkdtempSync(join(tmpdir(), 'zr-guard-css-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  mkdirSync(join(tmpDir, 'pwa'), { recursive: true })
  writeFileSync(join(tmpDir, 'pwa', 'app.css'), '/* shell rules */\n.a { color: red; }\n')
  const cleanRun = runCheck({ root: tmpDir })
  assert.equal(cleanRun.ok, true, 'clean css should pass: ' + JSON.stringify(cleanRun.violations))
  assert.equal(cleanRun.filesScanned, 1)
  writeFileSync(join(tmpDir, 'pwa', 'app.css'), '/* TODO workaround hack */\n.a { color: red; }\n')
  const dirtyRun = runCheck({ root: tmpDir })
  assert.equal(dirtyRun.ok, false, 'css with an excuse comment should fail')
  assert.ok(
    dirtyRun.violations.some((v) => v.file === 'pwa/app.css' && v.line === 1 && v.rule === 'excuse-comment'),
    'expected excuse-comment violation at pwa/app.css:1, got: ' + JSON.stringify(dirtyRun.violations),
  )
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
      } else if (
        /\.(tsx?|mjs|cjs|js)$/.test(entry.name)
        && rel !== 'test/excuse-comments-guard.test.cjs'
        && rel !== 'scripts/check-excuse-comments.mjs'
      ) {
        fs.readFileSync(join(root, rel), 'utf8').split('\n').forEach((line, i) => {
          if (/eslint-disable/.test(line)) offenders.push(rel + ':' + (i + 1))
        })
      }
    }
  }
  for (const dir of ['src', 'gateway-server/src', 'pwa', 'test', 'scripts']) walkDir(dir)
  assert.deepEqual(offenders, [], '仓库没有配置 ESLint，eslint-disable 注释不起作用，请直接删掉：' + offenders.join(', '))
})

test('死 ESLint 禁用：eslint-disable 注释一律红，正常说明绿', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource(FIXTURE_SRC_FOO, '// eslint-disable-next-line no-console\nexport const a = 1\n')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].rule, 'dead-eslint-disable')
  assert.equal(hits[0].line, 1)
  assert.match(hits[0].message, /直接删除/)
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// Keep the parser bounded.\nexport const a = 1\n').length, 0)
})

test('TS 抑制注释：@ts-ignore / @ts-nocheck / 裸 @ts-expect-error 红，带同行理由绿', async () => {
  const { scanSource } = await loadScanner()
  for (const bad of [
    '// @ts-ignore: ignore it\n',
    '// @ts-ignore\n',
    '// @ts-nocheck\n',
    '// @ts-expect-error\n',
    '// @ts-expect-error:\n',
    '// @ts-expect-error --\n',
    '// @ts-expect-error：\n',
    '/* @ts-expect-error */\n',
    '// @ts-expect-error\n// reason on the next line does not count\n',
  ]) {
    const hits = scanSource(FIXTURE_SRC_FOO, bad).filter((h) => h.rule === 'ts-suppression')
    assert.equal(hits.length, 1, `should flag TS suppression: ${JSON.stringify(bad)}`)
  }
  for (const ok of [
    '// @ts-expect-error runtime payload lacks the new field\n',
    '// @ts-expect-error: legacy host shape\n',
  ]) {
    assert.equal(scanSource(FIXTURE_SRC_FOO, ok).length, 0, `reasoned suppression should pass: ${JSON.stringify(ok)}`)
  }
  assert.equal(scanSource(FIXTURE_SRC_FOO, 'const text = "@ts-ignore"\n').length, 0)
})

test('shebang 不遮蔽注释扫描：#!/usr/bin/env node 后的 // @ts-nocheck 仍红', async () => {
  const { scanSource } = await loadScanner()
  const hits = scanSource(FIXTURE_BIN_MJS, '#!/usr/bin/env node\n// @ts-nocheck\n')
    .filter((h) => h.rule === 'ts-suppression')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].line, 2)
  assert.equal(
    scanSource(FIXTURE_BIN_MJS, '#!/usr/bin/env node\n// @ts-expect-error runtime payload lacks the field\n').length,
    0,
  )
})

test('评审过程噪音：生产文件的 Codex / Must-Fix / KMN 轮次标注红，test 引用回归编号绿', async () => {
  const { scanSource } = await loadScanner()
  for (const [rel, src] of [
    [FIXTURE_SRC_FOO, '// Codex R6: fix the race\n'],
    [FIXTURE_SRC_FOO, '// Codex 审查: tighten the boundary\n'],
    [FIXTURE_SRC_FOO, '// Must-Fix #12\n'],
    [FIXTURE_SRC_FOO, '/* KMN-40 R8 */\n'],
    [FIXTURE_SRC_FOO, '// Round 2 follow-up\n'],
    [FIXTURE_SRC_FOO, '// fix3: retry budget\n'],
    [FIXTURE_SRC_FOO, '// 任务单要求这样\n'],
    [FIXTURE_PWA_APP_JS, '// GT-PR42: note\n'],
    [FIXTURE_GATEWAY_TS, '// PC-01: legacy ticket\n'],
    [FIXTURE_GATEWAY_TS, '// PG-12: later\n'],
    [FIXTURE_BIN_MJS, '// MF-07: probe\n'],
    ['lan-gate-server.cjs', '// 总工 裁决\n'],
  ]) {
    const hits = scanSource(rel, src)
    assert.ok(
      hits.some((h) => h.rule === 'review-process-noise' && h.line === 1),
      `${rel} should flag review-process-noise: ${src.trim()}`,
    )
  }
  assert.equal(scanSource(FIXTURE_TEST_FOO, '// regression KMN-40 / PC-10 / Codex R6\n').length, 0)
  assert.equal(
    scanSource(FIXTURE_SRC_FOO, '// Max body is 1 MiB so the parser never buffers an unbounded payload.\n').length,
    0,
  )
  // 正常技术说明里的「总工作区」「总工时」「总工程」与普通 Codex 代理名不误伤。
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// 总工作区数量来自目录接口\n').length, 0)
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// 总工时按天累计\n').length, 0)
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// 总工程目录只读挂载\n').length, 0)
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// 会话标题里的 Codex 是用户数据，不参与路由判断\n').length, 0)
  assert.equal(scanSource(FIXTURE_SRC_FOO, '// upstream Codex CLI 兼容说明\n').length, 0)
})

test('棘轮基线：未登记新文件/超基线净增红灯，只降不升且清理归 0 移出基线', async (t) => {
  const { runCheck } = await loadScanner()
  const tmpDir = mkdtempSync(join(tmpdir(), 'zr-guard-baseline-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))
  mkdirSync(join(tmpDir, 'src'), { recursive: true })
  mkdirSync(join(tmpDir, 'scripts'), { recursive: true })
  const baselinePath = join(tmpDir, 'scripts', 'comment-noise-baseline.json')
  const writeBaseline = (files) => writeFileSync(baselinePath, JSON.stringify({ version: 1, files }, null, 2))
  const run = () => runCheck({ root: tmpDir })

  writeBaseline({ [FIXTURE_SRC_LEGACY]: 1 })
  writeFileSync(join(tmpDir, 'src', 'legacy.ts'), '// PC-01: legacy note\nexport const a = 1\n')
  writeFileSync(join(tmpDir, 'src', 'clean.ts'), '// Why: keeps the parser bounded.\nexport const b = 2\n')
  let result = run()
  assert.equal(result.ok, true, `baseline-matched legacy should pass: ${JSON.stringify(result.violations)}`)

  // 未登记的新文件出现工单噪音 → 红灯
  writeFileSync(join(tmpDir, 'src', 'clean.ts'), '// KMN-40: new ticket\nexport const b = 2\n')
  result = run()
  assert.equal(result.ok, false, 'unregistered production file must flag noise')
  assert.ok(
    result.violations.some((v) => v.file === FIXTURE_SRC_CLEAN && v.line === 1 && v.rule === 'review-process-noise'),
    `expected review-process-noise at ${FIXTURE_SRC_CLEAN}:1`,
  )

  // 既有文件超过基线存量 → 红灯
  writeFileSync(join(tmpDir, 'src', 'clean.ts'), '// Why: keeps the parser bounded.\nexport const b = 2\n')
  writeFileSync(join(tmpDir, 'src', 'legacy.ts'), '// PC-01: legacy note\n// PC-02: added one\nexport const a = 1\n')
  result = run()
  assert.equal(result.ok, false, 'exceeding baseline cap must fail')
  assert.ok(
    result.violations.some((v) => v.file === FIXTURE_SRC_LEGACY && v.line === 2 && v.rule === 'review-process-noise'),
    `expected review-process-noise at ${FIXTURE_SRC_LEGACY}:2`,
  )

  // 存量下降但基线未同步下调 → 红灯（棘轮只降不升）
  writeFileSync(join(tmpDir, 'src', 'legacy.ts'), '// Clean explanation of an invariant.\nexport const a = 1\n')
  result = run()
  assert.equal(result.ok, false, 'stale baseline must be retired')
  assert.ok(
    result.violations.some((v) => /存量基线高于当前实际/.test(v.message)),
    'expected stale baseline violation message',
  )

  // 清理归 0 后移出基线 → 绿灯
  writeBaseline({})
  result = run()
  assert.equal(result.ok, true, `cleaned file should pass after removing baseline entry: ${JSON.stringify(result.violations)}`)

  // 基线登记不存在路径 → 红灯
  writeBaseline({ [FIXTURE_SRC_MISSING]: 1 })
  result = run()
  assert.equal(result.ok, false, 'missing baseline path must fail')
  assert.ok(
    result.violations.some((v) => /基线登记的路径不在扫描范围或文件不存在/.test(v.message)),
    'expected missing baseline path violation message',
  )
})

test('TSX 泛型箭头不遮蔽后续注释：真实 MobileHome / GatewayWizard 形态精确命中', async () => {
  const { scanSource } = await loadScanner()
  const mobileHomeLike = [
    'const EMPTY_PENDING_HOOK: UsePendingInteractions =',
    '  <S,>(sel: (m: ReadonlyMap<SessionId, unknown>) => S) => sel(EMPTY_PENDING_MAP)',
    'const EMPTY_CONNECTION_HOOK: UseConnectionState =',
    '  <S,>(sel: (state: ConnectionStateLike | undefined) => S) => sel(undefined)',
    'const NOOP_REMOTE_STATUS = (): (() => void) => () => {}',
    '// Must-Fix #12',
    '// @ts-ignore',
    'export const after = 1',
  ].join('\n')
  const mhHits = scanSource('src/client/MobileHome.tsx', mobileHomeLike)
  assert.ok(
    mhHits.some((h) => h.rule === 'review-process-noise' && h.line === 6),
    'MobileHome 泛型箭头后的 Must-Fix 注释必须命中',
  )
  assert.ok(
    mhHits.some((h) => h.rule === 'ts-suppression' && h.line === 7),
    'MobileHome 泛型箭头后的 @ts-ignore 必须命中',
  )

  const gatewayLike = [
    'const readModalField = useCallback(<T,>(',
    '  field: SettingsFieldName,',
    '  isValid: (v: unknown) => v is T,',
    '  fallback: T,',
    '): { value: T; locked: boolean } => {',
    '  // Must-Fix #12',
    '  // @ts-ignore',
    '  return { value: fallback, locked: false }',
    '}, [])',
    'const bounded = <T extends { id: string }>(x: T): T => x',
    '// Must-Fix #12',
    'const after = 1',
  ].join('\n')
  const gwHits = scanSource('src/client/wizard/GatewayWizard.tsx', gatewayLike)
  assert.ok(gwHits.some((h) => h.rule === 'review-process-noise' && h.line === 6))
  assert.ok(gwHits.some((h) => h.rule === 'ts-suppression' && h.line === 7))
  assert.ok(gwHits.some((h) => h.rule === 'review-process-noise' && h.line === 11))
})

test('生产入口 lan-gate.mjs、lan-gate-server.cjs 与 dsh-push.mjs 纳入评审过程噪音门禁', async () => {
  const { scanSource } = await loadScanner()
  for (const rel of ['lan-gate.mjs', 'lan-gate-server.cjs', 'dsh-push.mjs']) {
    const hits = scanSource(rel, '#!/usr/bin/env node\n// Must-Fix #12\n// KMN-40: legacy\n')
    assert.ok(
      hits.some((h) => h.rule === 'review-process-noise' && h.line === 2),
      `${rel} should flag Must-Fix`,
    )
    assert.ok(
      hits.some((h) => h.rule === 'review-process-noise' && h.line === 3),
      `${rel} should flag KMN ticket`,
    )
    assert.equal(scanSource(rel, '// normal technical explanation\n').length, 0)
  }
})

test('.css.ts / *-css.ts 模板字面量内 CSS 注释纳入全部规则且行号准确', async () => {
  const { scanSource } = await loadScanner()
  const homeSource = [
    'export const HOME_CSS = `/* phone shell */',
    '.a { color: red; }',
    '/* Must-Fix #12 */',
    '.b { background: url(http://example.com/TODO.png); }',
    '/* TODO: tidy the template */',
    '/* PC-01: legacy ticket */',
    '`',
  ].join('\n')
  const homeHits = scanSource('src/client/styles/home.css.ts', homeSource)
  assert.ok(homeHits.some((h) => h.rule === 'review-process-noise' && h.line === 3))
  assert.ok(homeHits.some((h) => h.rule === 'excuse-comment' && h.line === 5))
  assert.ok(homeHits.some((h) => h.rule === 'review-process-noise' && h.line === 6))
  assert.equal(homeHits.some((h) => h.line === 4), false, 'url() 里的文字不是 CSS 注释')

  const wizardSource = [
    'export const WIZARD_CSS = `',
    '.x { margin: 0; }',
    '/* Codex R6: tighten spacing */',
    '`',
  ].join('\n')
  const wizardHits = scanSource('src/client/wizard/wizard-css.ts', wizardSource)
  assert.ok(wizardHits.some((h) => h.rule === 'review-process-noise' && h.line === 3))

  const interpolated = [
    'export const CSS = `',
    '.a { color: red; }',
    '${CONVERSATION_HEADER}',
    '/* Must-Fix #12 */',
    '`',
  ].join('\n')
  const interpNoise = scanSource('src/client/styles/home.css.ts', interpolated)
    .filter((h) => h.rule === 'review-process-noise')
  assert.equal(interpNoise.length, 1)
  assert.equal(interpNoise[0].line, 4)
})

test('MF-06：跨 ${...} 插值保持 CSS 引号状态，真实 compat.css.ts 第 1024 行注入必命中', async () => {
  const { scanSource } = await loadScanner()
  const quotedInterp = [
    'export const CSS = `',
    '[title^="${UPLOAD_DIR}/"] {}',
    '/* Must-Fix #12 */',
    '`',
  ].join('\n')
  for (const rel of ['src/client/styles/home.css.ts', 'src/client/wizard/wizard-css.ts']) {
    const hits = scanSource(rel, quotedInterp)
    assert.ok(
      hits.some((h) => h.rule === 'review-process-noise' && h.line === 3),
      `${rel} 应在跨引号插值后精确命中第 3 行`,
    )
  }

  const multiLineInterp = [
    'export const CSS = `',
    '.x { content: "${UPLOAD_DIR +',
    '  "/tail"}"; }',
    '/* Must-Fix #12 */',
    '`',
  ].join('\n')
  const multiHits = scanSource('src/client/styles/home.css.ts', multiLineInterp)
    .filter((h) => h.rule === 'review-process-noise')
  assert.equal(multiHits.length, 1)
  assert.equal(multiHits[0].line, 4)

  const compatPath = join(__dirname, '..', 'src', 'client', 'styles', 'compat.css.ts')
  const compatLines = readFileSync(compatPath, 'utf8').split('\n')
  assert.ok(compatLines[1023].includes('/*'), 'compat.css.ts 第 1024 行应是可注入的 CSS 注释')
  const injected = [...compatLines]
  injected[1023] = injected[1023].replace('/*', '/* Must-Fix #12 ')
  const compatHits = scanSource(
    'src/client/styles/compat.css.ts',
    injected.join('\n'),
    { baseline: { 'src/client/styles/compat.css.ts': 1 } },
  )
  assert.equal(compatHits.length, 1)
  assert.equal(compatHits[0].rule, 'review-process-noise')
  assert.equal(compatHits[0].line, 1024)

  const urlInterp = [
    'export const CSS = `',
    '.a { background: url("https://example.com/${path}"); }',
    '/* plain explanation: keeps the host readable */',
    '`',
  ].join('\n')
  assert.equal(
    scanSource('src/client/styles/home.css.ts', urlInterp).length,
    0,
    'url() 跨插值后的正常 CSS 注释不应误报',
  )
})
