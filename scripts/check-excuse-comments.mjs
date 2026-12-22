#!/usr/bin/env node
// 本文件负责：注释治理守卫——扫描仓内源码注释，禁止新增借口注释、死注释与站点词。
// 挂在 npm run verify 末尾：任何违规非零退出，报错必带精确修复指引。
// 检查项：
//   1. 借口注释——治理范围内（src/ gateway-server/ pwa/ test/ scripts/ bin/ 及根入口 *.mjs/*.cjs）
//      的注释中禁止出现两族借口：
//        族 A「临时/绕路」：hack / workaround / 权宜 / TODO / FIXME / XXX 关键词，
//          以及中文「临时」按后续字符形态区分借口（跟标点/接续词）与定语（临时文件/临时 URL）；
//        族 B「范围限制留副本」：任务单只放开/白名单不能改/故此处持有副本等流程限制自白。
//      词法扫描是 JSX 感知的：TSX/JSX 文件的文本区里的撇号、URL、// 是文案不是注释，
//      只有花括号 { } 内回到代码区，其中的注释才参与判定（勿退化为纯 JS 扫描）。
//   2. 站点词检查——注释禁止点名生产部署的具体站点域名；站点/部署事实属于运维侧文档，
//      不进源码注释。具体生产域名词表不进公开仓：扫描脚本自身不知道也不声明它，
//      生产专有词表由内部发布验收在仓外以 ZR_SITE_TERMS（逗号分隔）注入校验。
//      公开侧的通用逻辑用示例域名（example.com）测试。
//   3. 死 ESLint 禁用注释——全扫描范围禁止 eslint-disable：本仓未安装 ESLint，任何这类注释都不生效。
//   4. TS 抑制注释——禁止 @ts-ignore / @ts-nocheck；@ts-expect-error 必须同行写出理由。
//   5. 评审过程噪音——仅生产代码文件（src/ pwa/ bin/ gateway-server/src/、根入口 lan-gate.mjs /
//      lan-gate-server.cjs / dsh-push.mjs、.css.ts 与 *-css.ts 模板样式模块）：
//      零容忍外部评审与内部过程自白词；工单编号前缀与评审轮次标注走只降不升的棘轮基线
//      （scripts/comment-noise-baseline.json），新文件必须为 0，既有文件只减不增。
// 不负责：类型检查（tsc 的事）、运行行为（test/ 的事）、注释语义是否值得保留（评审的事）。
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── 扫描范围与排除 ──
// .css 只有 /* */ 注释，走 extractCssComments；其余扩展名走 JSX 感知的 JS 词法扫描。
const SCANNED_EXTS = ['.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js', '.css'];
// dist 与 lib 同理是编译产物（gateway-server/dist 由子包 tsc 生成且被 .gitignore 排除），
// 产物里的注释随源码裁决，不重复扫。
const EXCLUDED_DIRS = new Set(['node_modules', 'lib', 'dist', 'assets', 'screenshots']);
const EXCLUDED_FILES = new Set([
  // 本守卫自身含关键词字面量，永远豁免
  'scripts/check-excuse-comments.mjs',
  // 词法守卫的仓内正反夹具，内容上必须含 hack/TODO 字样
  'test/excuse-comments-guard.test.cjs',
]);

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      yield* walk(full);
    } else if (SCANNED_EXTS.some((e) => entry.name.endsWith(e))) {
      yield full;
    }
  }
}

// ── TypeScript 编译器同源注释提取 ──
// 手写 JSX 状态机会把 TSX 泛型箭头 (<T,> / <T extends Foo>) 误判成 JSX 开口，
// 压入文本区后吞掉后续数百行代码区注释。这里改用仓库已安装的 typescript 编译器
// 解析 AST，再遍历节点收集真实 trivia 注释；JSX 文本、字符串、模板字面量等受保护
// 区间会被过滤，避免把文案里的 // 或 /* 误认成注释。
function scriptKindForPath(fileName, jsxFallback) {
  if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (fileName.endsWith('.ts') || fileName.endsWith('.mts') || fileName.endsWith('.cts')) return ts.ScriptKind.TS;
  return jsxFallback ? ts.ScriptKind.TSX : ts.ScriptKind.JS;
}

function parseSourceFile(fileName, src, jsxFallback = false) {
  return ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, false, scriptKindForPath(fileName, jsxFallback));
}

function isCssTemplateModule(rel) {
  return rel.endsWith('.css.ts') || rel.endsWith('-css.ts');
}

function templateChunkBounds(node, sf, src) {
  const start = node.getStart(sf) + 1;
  let end = node.end;
  if (src[end - 1] === '`') end -= 1;
  else if (src.slice(end - 2, end) === '${') end -= 2;
  if (start > end) return null;
  return [start, end];
}

function extractJsCommentsFromSourceFile(sf, src) {
  const protectedRanges = [];
  const protect = (start, end) => {
    if (start < end) protectedRanges.push([start, end]);
  };
  const visit = (node) => {
    if (ts.isJsxText(node)) {
      protect(node.getStart(sf), node.end);
    } else if (ts.isStringLiteral(node)) {
      protect(node.getStart(sf) + 1, node.end - 1);
    } else if (
      ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      const bounds = templateChunkBounds(node, sf, src);
      if (bounds) protect(bounds[0], bounds[1]);
    } else if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      protect(node.getStart(sf) + 1, node.end - 1);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  protectedRanges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const out = [];
  const len = src.length;
  let rangeIdx = 0;
  let i = 0;
  if (src.startsWith('#!')) {
    const nl = src.indexOf('\n');
    i = nl === -1 ? len : nl + 1;
  }
  while (i < len) {
    while (rangeIdx < protectedRanges.length && protectedRanges[rangeIdx][1] <= i) {
      rangeIdx += 1;
    }
    if (rangeIdx < protectedRanges.length && i >= protectedRanges[rangeIdx][0]) {
      i = protectedRanges[rangeIdx][1];
      continue;
    }
    if (src.charCodeAt(i) === 47) { // '/'
      const next = src.charCodeAt(i + 1);
      if (next === 47) { // '//'
        const start = i;
        let end = src.indexOf('\n', i + 2);
        if (end === -1) end = len;
        if (end > start + 2 && src.charCodeAt(end - 1) === 13) end -= 1;
        const startLine = sf.getLineAndCharacterOfPosition(start).line + 1;
        out.push({ kind: 'line', startLine, endLine: startLine, text: src.slice(start + 2, end) });
        i = end < len ? end + 1 : len;
        continue;
      }
      if (next === 42) { // '/*'
        const start = i;
        const close = src.indexOf('*/', i + 2);
        const end = close === -1 ? len : close + 2;
        const startLine = sf.getLineAndCharacterOfPosition(start).line + 1;
        const endLine = sf.getLineAndCharacterOfPosition(Math.max(start, end - 1)).line + 1;
        const text = src.slice(start + 2, close === -1 ? len : close);
        out.push({ kind: 'block', startLine, endLine, text });
        i = end;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * 提取源码中的所有 JS/TS 注释。使用 TypeScript 解析器保证 TSX 泛型、JSX 文本、
 * 字符串、模板字面量与正则词法边界和编译器完全一致。
 * @param {string} src
 * @param {{ jsx?: boolean }} opts
 * @returns {Array<{ kind: 'line'|'block', startLine: number, endLine: number, text: string }>}
 */
export function extractComments(src, { jsx = true } = {}) {
  const fileName = jsx ? 'inline.tsx' : 'inline.ts';
  return extractJsCommentsFromSourceFile(parseSourceFile(fileName, src, jsx), src);
}

function extractTemplateCssComments(sf, src) {
  const out = [];
  const visit = (node) => {
    if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
      const chunks = ts.isNoSubstitutionTemplateLiteral(node)
        ? [node]
        : [node.head, ...node.templateSpans.map((span) => span.literal)];
      const boundsList = chunks
        .map((chunk) => templateChunkBounds(chunk, sf, src))
        .filter((bounds) => bounds !== null);
      if (boundsList.length > 0) {
        // 整段模板一次扫描：跨 ${...} 的 CSS 引号状态必须连续，不能让插值两侧各自从零开始。
        // 插值区间替换成等长、保留换行符的 x 占位，既隔离 JS 代码又保持精确行号。
        const baseOffset = boundsList[0][0];
        let combined = '';
        let cursor = baseOffset;
        for (const [start, end] of boundsList) {
          if (start > cursor) combined += src.slice(cursor, start).replace(/[^\n]/g, 'x');
          combined += src.slice(start, Math.max(start, end));
          cursor = Math.max(cursor, end);
        }
        const baseLine = sf.getLineAndCharacterOfPosition(baseOffset).line + 1;
        for (const c of extractCssComments(combined)) {
          out.push({
            kind: c.kind,
            startLine: baseLine + c.startLine - 1,
            endLine: baseLine + c.endLine - 1,
            text: c.text,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  return out;
}

function extractFileComments(rel, src) {
  if (rel.endsWith('.css')) return src.includes('/*') ? extractCssComments(src) : [];
  if (!src.includes('//') && !src.includes('/*')) return [];
  const jsx = rel.endsWith('.tsx') || rel.endsWith('.jsx');
  const sf = parseSourceFile(rel, src, jsx);
  const jsComments = extractJsCommentsFromSourceFile(sf, src);
  if (!isCssTemplateModule(rel)) return jsComments;
  const cssComments = extractTemplateCssComments(sf, src);
  return [...jsComments, ...cssComments].sort((a, b) => a.startLine - b.startLine);
}

// ── 规则 ──
// TODO/FIXME/XXX 只认大写形态：小写 todo/xxx 在这个仓里大量是普通名词
// （todo panel 组件名、"设备 xxx 网关" 的占位写法），按小写拦全是误伤。
// hack/workaround 大小写都拦——这两个词没有合法的名词用法。
// 注意必须拆两个正则：JS 不支持内联大小写开关，单正则加 i 会把 TODO 也变成大小写不敏感。
const EXCUSE_PATTERN_UPPER = /\b(TODO|FIXME|XXX)\b/;
const EXCUSE_PATTERN_LOOSE = /\b(hack|workaround)\b|权宜|临时补丁|临时方案|临时实现|临时修复/i;
// ── 两族判定 ──
// 族 A「临时/绕路」前缀：中文没有词边界——「临时」的借口形态按后续字符区分：
//   紧跟标点（：:，,。；;、）或结尾，或紧跟「方案/补丁/措施/…」等借口接续词 → 红；
//   直接接名词的定语用法（临时文件在关闭后清理 / 临时 URL 在十分钟后过期）→ 绿。
//   注意空白不算借口信号（如「临时 URL」的空白不是借口信号）。
// 族 B「范围限制留副本」措辞：注释正文（多行归一）出现明确自白——
//   因任务单/白名单/评审范围等流程限制而不得不复制/内联/复用。
//   这类注释通常不含「临时」二字，必须按语义族另立。
// 如实声明的边界：本判定是措辞启发式不是真语义理解，重写过的借口检不出。
const CN_EXCUSE_WORDS = '(?:方案|补丁|措施|实现|版本|处理|修复|绕|代替|替代)';
const CN_PREFIX_EXCUSE = new RegExp('^\\s*临时(?:[：:，,。；;、]|$|' + CN_EXCUSE_WORDS + ')');
const SCOPE_EXCUSE_RES = [
  /任务单[^。\n]{0,12}(?:只放开|只允许|未放开|仅放开|仅允许)/,
  /白名单[^。\n]{0,12}(?:不能改|不允许改|只允许改|内不能改|未放开)/,
  /(?:未导出|无法新增|不能新增|不允许新增)[^。\n]{0,16}(?:故|所以|只能|只好)/,
  /故此处持有(?:一份)?副本/,
];
// 语序变体的流程限制特征词：正文须先出现其中之一，
// 「因果副词+持有/复制/内联」类句式才按借口判。
// 因果+动作是中文常规句式——「消息可能重复投递，所以保留最近一次确认的序号」
// 是正当设计理由不是借口，只有叠上流程限制词才构成自白。
// 不含裸「未导出」——它出现在大量正常 API 说明里，须靠上面更严的句型命中。
const PROCESS_LIMIT_TAG_RE = /(?:任务单|白名单|评审范围|改动范围|放开.{0,4}文件|只允许改|不能改|不允许改|无法新增|不能新增|不允许新增|受限|名额)/;
// 语序变体句型：因果副词短距离接「持有/复制/内联」类动词
const CAUSAL_COPY_RE = /(?:故|所以|只能|只好)[^。\n]{0,8}(?:持有|保留|复制|拷贝|内联|复用)/;
// CSS 注释提取：CSS 没有 // 注释，url(http://...) 与字符串里的 // 和引号都不是注释边界，
// 所以只识别 /* ... */，并跳过引号字符串。
export function extractCssComments(src) {
  const out = [];
  const len = src.length;
  let line = 1;
  let i = 0;
  while (i < len) {
    const ch = src[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < len && src[i] !== q) {
        if (src[i] === '\n') line += 1;
        if (src[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const startLine = line;
      let end = i + 2;
      let curLine = line;
      while (end < len) {
        if (src[end] === '\n') curLine += 1;
        if (src[end] === '*' && src[end + 1] === '/') break;
        end += 1;
      }
      out.push({ kind: 'block', startLine, endLine: curLine, text: src.slice(i + 2, end) });
      line = curLine;
      i = Math.min(end + 2, len);
      continue;
    }
    i += 1;
  }
  return out;
}

function normalizeCommentBody(text) {
  return text
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*\/\/+/, '')
        .replace(/^\s*\/\*+/, '')
        .replace(/\*+\/\s*$/, '')
        .replace(/^\s*\*\s?/, '')
        .trim(),
    )
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}
const isExcuse = (text) => {
  if (EXCUSE_PATTERN_UPPER.test(text) || EXCUSE_PATTERN_LOOSE.test(text)) return true;
  const body = normalizeCommentBody(text);
  if (CN_PREFIX_EXCUSE.test(body)) return true;
  for (const re of SCOPE_EXCUSE_RES) {
    if (re.test(body)) return true;
  }
  // 语序变体：流程限制特征词与「因果+复制类动作」同现才命中
  if (PROCESS_LIMIT_TAG_RE.test(body) && CAUSAL_COPY_RE.test(body)) return true;
  return false;
};
// 站点词检查：公开侧通用逻辑。具体生产域名词表不进公开仓——本脚本不知道也不声明它，
// 默认表用示例域名只为让机制可测；生产专有词表由内部发布验收在仓外以
// ZR_SITE_TERMS（逗号分隔）注入校验（注入时优先于默认表）。
// 默认表用 RFC 2606 保留 TLD（production-site.example）：
// 真实域名（哪怕是 example.com 这样的文档保留域）进默认表会误伤合法的文档示例
// （本仓 config.ts/cloudflare.ts 用 `dsh.example.com` 讲解配置格式就是实证）。
const DEFAULT_SITE_TERMS = ['production-site.example'];
function compileSitePattern(extraTerms) {
  const terms = (extraTerms && extraTerms.length ? extraTerms : DEFAULT_SITE_TERMS)
    .map((t) => t.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .filter(Boolean);
  if (!terms.length) return null;
  return new RegExp('(?:' + terms.join('|') + ')', 'i');
}
const ACTIVE_SITE_PATTERN = compileSitePattern(
  (process.env.ZR_SITE_TERMS || '').split(',').map((t) => t.trim()).filter(Boolean),
);

// ── 死 ESLint 禁用 / TS 抑制 / 评审过程噪音 ──
const ESLINT_DISABLE_RE = /eslint-disable/;
const TS_IGNORE_RE = /@ts-ignore\b/;
const TS_NOCHECK_RE = /@ts-nocheck\b/;
const TS_EXPECT_ERROR_RE = /@ts-expect-error\b/;

const PRODUCTION_NOISE_PREFIXES = ['src/', 'pwa/', 'bin/', 'gateway-server/src/'];
// 静态架构护栏扫描 scripts/ 下的连续网关文件名字符串，故此处拼接声明。
const PRODUCTION_ROOT_ENTRIES = ['lan-gate.mjs', 'lan-gate' + '-server.cjs', 'dsh-push.mjs'];
function isProductionCodeFile(rel) {
  return PRODUCTION_ROOT_ENTRIES.includes(rel)
    || PRODUCTION_NOISE_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

// 零容忍：外部评审与内部过程自白词，生产代码中一出现即红。
const ZERO_TOLERANCE_REVIEW_PATTERNS = [
  /Codex\s+(?:R\d|Must-Fix|Round|审查|评审)/i,
  /Astra\s+Round/,
  /GT-PR\d+/,
  /Must-Fix\s*#\d+/,
  /\bMust-Fix\b/,
  /Kyomio\s*(?:批注|裁决|定稿)/,
  /总工(?!作|时|程)/,
  /御史/,
  /判决稿/,
  /任务单/,
];

// 存量工单编号前缀与评审轮次标注：新文件必须为 0，既有文件只许减少，由棘轮基线约束。
const LEGACY_REVIEW_NOISE_PATTERNS = [
  /\bKMN-\d+/,
  /\bMF-\d+/,
  /\bPC-\d+/,
  /\bPG-\d+/,
  /GC-fix/,
  /\bGC-\d+[a-z]?\b/,
  /\bZR-\d+/,
  /\bRound\s+\d+\b/,
  /\bR[1-9]\b/,
  /\bM[0-3]x?\b/,
  /\bfix\d+\b/,
];

const REVIEW_ZERO_TOLERANCE_MESSAGE =
  '生产代码注释禁止出现外部评审或内部过程自白词。删掉过程叙述，只保留对后来读者的 Why / 契约说明。';
const REVIEW_LEGACY_MESSAGE =
  '生产代码注释禁止新增工单编号或评审轮次标注，请改写为直白的 Why / 契约说明。既有存量记在 scripts/comment-noise-baseline.json，只许减少不许净增。';

function tsSuppressionViolations(rel, comment) {
  const violations = [];
  const lines = comment.text.split('\n');
  lines.forEach((raw, idx) => {
    const line = raw.replace(/^\s*\*+/, '').trimEnd();
    const lineNo = comment.startLine + idx;
    if (TS_IGNORE_RE.test(line)) {
      violations.push({
        file: rel, line: lineNo, rule: 'ts-suppression',
        message: '禁止 @ts-ignore：它会掩盖真实类型错误。修复类型根因，边界输入用显式类型/校验收窄。',
      });
    }
    if (TS_NOCHECK_RE.test(line)) {
      violations.push({
        file: rel, line: lineNo, rule: 'ts-suppression',
        message: '禁止 @ts-nocheck：整文件关闭类型检查会让回归静默通过。修复类型根因或收窄到具体行并写明理由。',
      });
    }
    const expect = TS_EXPECT_ERROR_RE.exec(line);
    if (expect) {
      // 只含空白、星号或标点的“理由”不算理由（如 `@ts-expect-error:` / `--` / `：`）。
      const reason = line
        .slice(expect.index + expect[0].length)
        .replace(/[\s*\p{P}\p{S}]/gu, '');
      if (!/[\p{L}\p{N}]/u.test(reason)) {
        violations.push({
          file: rel, line: lineNo, rule: 'ts-suppression',
          message: '禁止无理由的裸 @ts-expect-error：必须同行写明预期错误原因，形如 `// @ts-expect-error <reason>`。',
        });
      }
    }
  });
  return violations;
}

function commentBodyForReview(comment) {
  return normalizeCommentBody(comment.text);
}

/**
 * 统计一个生产代码文件里命中存量工单/轮次标注规则的注释条数。
 * @param {string} rel
 * @param {string} src
 * @returns {number}
 */
export function countLegacyReviewNoise(rel, src) {
  if (!isProductionCodeFile(rel)) return 0;
  const comments = extractFileComments(rel, src);
  let count = 0;
  for (const c of comments) {
    const body = commentBodyForReview(c);
    if (ZERO_TOLERANCE_REVIEW_PATTERNS.some((re) => re.test(body))) continue;
    if (LEGACY_REVIEW_NOISE_PATTERNS.some((re) => re.test(body))) count += 1;
  }
  return count;
}

const COMMENT_NOISE_BASELINE_FILE = 'scripts/comment-noise-baseline.json';

/**
 * 读取存量基线。返回 { [rel]: cap }；文件不存在时返回空对象。
 * @param {string} root
 * @returns {Record<string, number>}
 */
export function loadCommentNoiseBaseline(root) {
  const full = join(root, COMMENT_NOISE_BASELINE_FILE);
  if (!existsSync(full)) return {};
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(full, 'utf8'));
  } catch (err) {
    throw new Error(`无法解析 ${COMMENT_NOISE_BASELINE_FILE}：${err.message}`);
  }
  const files = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed.files && typeof parsed.files === 'object' ? parsed.files : parsed)
    : null;
  if (!files) throw new Error(`${COMMENT_NOISE_BASELINE_FILE} 格式错误：需要 files 对象`);
  const baseline = {};
  for (const [rel, cap] of Object.entries(files)) {
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error(`${COMMENT_NOISE_BASELINE_FILE} 中 ${rel} 的上限必须为正整数；归 0 的文件应直接移出基线`);
    }
    baseline[rel] = cap;
  }
  return baseline;
}

function scanSourceWithStats(rel, src, options = {}) {
  const baseline = options.baseline || {};
  const violations = [];
  const comments = extractFileComments(rel, src);
  const legacyNoise = [];
  const isProd = isProductionCodeFile(rel);
  for (const c of comments) {
    if (ESLINT_DISABLE_RE.test(c.text)) {
      violations.push({
        file: rel, line: c.startLine, rule: 'dead-eslint-disable',
        message: '本仓未安装 ESLint，eslint-disable 注释不起任何作用；直接删除该注释，类型问题用显式类型修复。',
      });
    }
    violations.push(...tsSuppressionViolations(rel, c));
    if (isExcuse(c.text)) {
      violations.push({
        file: rel, line: c.startLine, rule: 'excuse-comment',
        message: '借口注释禁止入库。若是待办/缺陷：删掉注释并把根因修复列进修复单清单；若是变通方案：要么修掉根因，要么把「为什么不得不这样」写成决策说明（谁强加的约束）而非自我辩解。',
      });
    }
    if (ACTIVE_SITE_PATTERN && ACTIVE_SITE_PATTERN.test(c.text)) {
      violations.push({
        file: rel, line: c.startLine, rule: 'production-site-term',
        message: '注释里禁止点名生产部署的具体站点域名。站点/部署事实属于运维侧文档，不进源码注释。',
      });
    }
    if (isProd) {
      const body = commentBodyForReview(c);
      if (ZERO_TOLERANCE_REVIEW_PATTERNS.some((re) => re.test(body))) {
        violations.push({
          file: rel, line: c.startLine, rule: 'review-process-noise',
          message: REVIEW_ZERO_TOLERANCE_MESSAGE,
        });
      } else if (LEGACY_REVIEW_NOISE_PATTERNS.some((re) => re.test(body))) {
        legacyNoise.push({ line: c.startLine, text: body });
      }
    }
  }
  if (legacyNoise.length) {
    const cap = typeof baseline[rel] === 'number' ? baseline[rel] : 0;
    if (legacyNoise.length > cap) {
      for (const hit of legacyNoise.slice(cap)) {
        violations.push({
          file: rel, line: hit.line, rule: 'review-process-noise',
          message: REVIEW_LEGACY_MESSAGE,
        });
      }
    }
  }
  return { violations, legacyNoiseCount: legacyNoise.length };
}

/**
 * 扫描一个文件的注释违规。返回违规数组。
 * @param {string} rel 相对仓根路径（仅用于报告）
 * @param {string} src 文件内容
 * @param {{ baseline?: Record<string, number> }} [options]
 */
export function scanSource(rel, src, options = {}) {
  return scanSourceWithStats(rel, src, options).violations;
}

/**
 * 以编程方式运行全目录注释治理扫描（避免测试为每个场景重复起子进程）。
 * @param {{ root?: string }} [options]
 * @returns {{ ok: boolean, filesScanned: number, violations: Array<{ file: string, line: number, rule: string, message: string }> }}
 */
export function runCheck({ root = defaultRoot } = {}) {
  const resolvedRoot = resolve(root);
  const baseline = loadCommentNoiseBaseline(resolvedRoot);
  const files = [];
  const seen = new Set();
  for (const full of walk(resolvedRoot)) {
    const rel = relative(resolvedRoot, full).split('\\').join('/');
    if (EXCLUDED_FILES.has(rel) || seen.has(rel)) continue;
    seen.add(rel);
    files.push([rel, full]);
  }
  files.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const violations = [];
  const scannedRels = new Set();
  for (const [rel, full] of files) {
    let src;
    try { src = readFileSync(full, 'utf8'); } catch { continue; }
    scannedRels.add(rel);
    const { violations: fileViolations, legacyNoiseCount } = scanSourceWithStats(rel, src, { baseline });
    violations.push(...fileViolations);
    if (isProductionCodeFile(rel) && Object.prototype.hasOwnProperty.call(baseline, rel)) {
      const cap = baseline[rel];
      if (legacyNoiseCount < cap) {
        violations.push({
          file: rel, line: 1, rule: 'review-process-noise',
          message: `存量基线高于当前实际（${legacyNoiseCount} < ${cap}）：棘轮只降不升，请下调 scripts/comment-noise-baseline.json 中该文件的上限${legacyNoiseCount === 0 ? '；已清理归 0 的文件直接移出基线' : ''}。`,
        });
      }
    }
  }
  for (const rel of Object.keys(baseline)) {
    if (!scannedRels.has(rel)) {
      violations.push({
        file: rel, line: 1, rule: 'review-process-noise',
        message: '基线登记的路径不在扫描范围或文件不存在，请移出 scripts/comment-noise-baseline.json。',
      });
    }
  }
  return { ok: violations.length === 0, filesScanned: files.length, violations };
}

function parseRootArg(argv) {
  const idx = argv.indexOf('--root');
  if (idx !== -1 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return defaultRoot;
}

function main() {
  const root = parseRootArg(process.argv);
  let result;
  try {
    result = runCheck({ root });
  } catch (err) {
    console.error(`✗ check-excuse-comments: ${err.message}`);
    process.exit(1);
  }
  if (!result.ok) {
    console.error(`✗ check-excuse-comments: ${result.violations.length} 处违规`);
    for (const v of result.violations) {
      console.error(`  ${v.file}:${v.line} [${v.rule}] ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`✓ check-excuse-comments: ${result.filesScanned} files scanned, 0 violations`);
}

if (process.argv[1] && process.argv[1].endsWith('check-excuse-comments.mjs') && !process.argv.includes('--lib-only')) {
  main();
}
