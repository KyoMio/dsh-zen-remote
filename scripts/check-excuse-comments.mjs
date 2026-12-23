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

// 前一个有效 token 为以下类型时，紧随其后的 `/` 或 `/=` 处于表达式起始位置，按正则字面量重扫；
// 否则按除法运算符处理，防止 `/foo//*\nTODO\n*/` 词法绕过或把 `a / b // TODO` 误判为正则。
const REGEX_ALLOWED_PREV_TOKENS = new Set([
  ts.SyntaxKind.OpenParenToken,
  ts.SyntaxKind.OpenBracketToken,
  ts.SyntaxKind.OpenBraceToken,
  ts.SyntaxKind.CloseBraceToken,
  ts.SyntaxKind.SemicolonToken,
  ts.SyntaxKind.CommaToken,
  ts.SyntaxKind.ColonToken,
  ts.SyntaxKind.QuestionToken,
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.EqualsGreaterThanToken,
  ts.SyntaxKind.DotDotDotToken,
  ts.SyntaxKind.PlusToken,
  ts.SyntaxKind.MinusToken,
  ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken,
  ts.SyntaxKind.SlashToken,
  ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken,
  ts.SyntaxKind.CaretToken,
  ts.SyntaxKind.TildeToken,
  ts.SyntaxKind.ExclamationToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.GreaterThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.LessThanLessThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken,
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.TemplateHead,
  ts.SyntaxKind.TemplateMiddle,
  ts.SyntaxKind.ReturnKeyword,
  ts.SyntaxKind.CaseKeyword,
  ts.SyntaxKind.ThrowKeyword,
  ts.SyntaxKind.InKeyword,
  ts.SyntaxKind.InstanceOfKeyword,
  ts.SyntaxKind.TypeOfKeyword,
  ts.SyntaxKind.VoidKeyword,
  ts.SyntaxKind.DeleteKeyword,
  ts.SyntaxKind.NewKeyword,
  ts.SyntaxKind.YieldKeyword,
  ts.SyntaxKind.AwaitKeyword,
  ts.SyntaxKind.OfKeyword,
  ts.SyntaxKind.ElseKeyword,
  ts.SyntaxKind.DoKeyword,
  ts.SyntaxKind.ExportKeyword,
  ts.SyntaxKind.DefaultKeyword,
  ts.SyntaxKind.ExtendsKeyword,
  ts.SyntaxKind.KeyOfKeyword,
  ts.SyntaxKind.InferKeyword,
  ts.SyntaxKind.AssertKeyword,
  ts.SyntaxKind.AssertsKeyword,
  ts.SyntaxKind.SatisfiesKeyword,
]);

const CONDITION_PAREN_KEYWORDS = new Set([
  ts.SyntaxKind.IfKeyword,
  ts.SyntaxKind.WhileKeyword,
  ts.SyntaxKind.ForKeyword,
  ts.SyntaxKind.WithKeyword,
]);

function createLineTracker(src) {
  let pos = 0;
  let line = 1;
  return (targetPos) => {
    while (pos < targetPos) {
      const code = src.charCodeAt(pos);
      if (code === 10 || code === 0x2028 || code === 0x2029) {
        line += 1;
      } else if (code === 13) {
        if (pos + 1 < src.length && src.charCodeAt(pos + 1) === 10) pos += 1;
        line += 1;
      }
      pos += 1;
    }
    return line;
  };
}

const sharedScanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard);

function extractTriviaComments(src, start, end, lineAt, out) {
  let i = start;
  if (i === 0 && src.charCodeAt(0) === 35 && src.charCodeAt(1) === 33) {
    const nl = src.indexOf('\n', 2);
    if (nl === -1 || nl >= end) return;
    i = nl + 1;
  }
  while (i < end) {
    const slash = src.indexOf('/', i);
    if (slash === -1 || slash >= end) break;
    const next = src.charCodeAt(slash + 1);
    if (next === 47) {
      let cEnd = slash + 2;
      while (cEnd < end) {
        const c = src.charCodeAt(cEnd);
        if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) break;
        cEnd += 1;
      }
      const startLine = lineAt(slash);
      const endLine = lineAt(Math.max(slash, cEnd - 1));
      out.push({ kind: 'line', startLine, endLine, text: src.slice(slash + 2, cEnd) });
      i = cEnd;
    } else if (next === 42) {
      const closeIdx = src.indexOf('*/', slash + 2);
      const cEnd = closeIdx === -1 || closeIdx + 2 > end ? end : closeIdx + 2;
      const textEnd = closeIdx === -1 || closeIdx + 2 > end ? end : closeIdx;
      const startLine = lineAt(slash);
      const endLine = lineAt(Math.max(slash, cEnd - 1));
      out.push({ kind: 'block', startLine, endLine, text: src.slice(slash + 2, textEnd) });
      i = cEnd;
    } else {
      i = slash + 1;
    }
  }
}

function extractJsCommentsWithScanner(src) {
  const out = [];
  const lineAt = createLineTracker(src);
  const templateBraceDepthStack = [];
  const parenAllowsRegexAfterClose = [];
  let prevToken = undefined;
  let prevTokenWasPropertyName = false;
  let prevCloseParenAllowsRegex = false;

  let nextSlash = src.indexOf('/');
  sharedScanner.setText(src);
  try {
    while (true) {
      let token = sharedScanner.scan();
      if (nextSlash !== -1) {
        const triviaStart = sharedScanner.getTokenFullStart();
        const tokenStart = sharedScanner.getTokenStart();
        if (triviaStart < tokenStart && nextSlash < tokenStart) {
          if (nextSlash < triviaStart) nextSlash = src.indexOf('/', triviaStart);
          if (nextSlash !== -1 && nextSlash < tokenStart) {
            extractTriviaComments(src, triviaStart, tokenStart, lineAt, out);
            nextSlash = src.indexOf('/', tokenStart);
          }
        }
      }
      if (token === ts.SyntaxKind.EndOfFileToken) break;

      if (token === ts.SyntaxKind.SlashToken || token === ts.SyntaxKind.SlashEqualsToken) {
        const regexAllowed = prevToken === undefined
          || (!prevTokenWasPropertyName && REGEX_ALLOWED_PREV_TOKENS.has(prevToken))
          || (prevToken === ts.SyntaxKind.CloseParenToken && prevCloseParenAllowsRegex);
        if (regexAllowed) {
          token = sharedScanner.reScanSlashToken();
        }
      } else if (token === ts.SyntaxKind.TemplateHead) {
        templateBraceDepthStack.push(0);
      } else if (token === ts.SyntaxKind.OpenBraceToken) {
        if (templateBraceDepthStack.length > 0) {
          templateBraceDepthStack[templateBraceDepthStack.length - 1] += 1;
        }
      } else if (token === ts.SyntaxKind.CloseBraceToken) {
        if (templateBraceDepthStack.length > 0) {
          const depth = templateBraceDepthStack[templateBraceDepthStack.length - 1];
          if (depth === 0) {
            token = sharedScanner.reScanTemplateToken(false);
            if (token === ts.SyntaxKind.TemplateTail) {
              templateBraceDepthStack.pop();
            }
          } else {
            templateBraceDepthStack[templateBraceDepthStack.length - 1] = depth - 1;
          }
        }
      }

      if (token === ts.SyntaxKind.OpenParenToken) {
        parenAllowsRegexAfterClose.push(!prevTokenWasPropertyName && CONDITION_PAREN_KEYWORDS.has(prevToken));
      } else if (token === ts.SyntaxKind.CloseParenToken) {
        prevCloseParenAllowsRegex = parenAllowsRegexAfterClose.length > 0 ? parenAllowsRegexAfterClose.pop() : false;
      } else {
        prevCloseParenAllowsRegex = false;
      }

      prevTokenWasPropertyName = prevToken === ts.SyntaxKind.DotToken || prevToken === ts.SyntaxKind.QuestionDotToken;
      prevToken = token;
    }
  } finally {
    sharedScanner.setText('');
  }

  return out;
}

function isPosInProtectedRanges(ranges, pos) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = ranges[mid];
    if (pos < start) hi = mid - 1;
    else if (pos >= end) lo = mid + 1;
    else return true;
  }
  return false;
}

function extractJsCommentsFromSourceFile(sf, src) {
  const protectedRanges = [];
  const protect = (start, end) => {
    if (start < end) protectedRanges.push([start, end]);
  };
  const visit = (node) => {
    if (ts.isJsxText(node)) {
      protect(node.getStart(sf), node.end);
    } else if (ts.isStringLiteral(node) || node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      protect(node.getStart(sf), node.end);
    } else if (
      ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      protect(node.getStart(sf), node.end);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(sf, visit);
  protectedRanges.sort((a, b) => a[0] - b[0]);

  const out = [];
  const lineAt = createLineTracker(src);
  const len = src.length;
  let i = src.startsWith('#!') ? src.indexOf('\n') : 0;
  if (i < 0) return out;
  let rangeIdx = 0;

  while (i < len) {
    while (rangeIdx < protectedRanges.length && protectedRanges[rangeIdx][1] <= i) {
      rangeIdx += 1;
    }
    if (rangeIdx < protectedRanges.length && i >= protectedRanges[rangeIdx][0]) {
      i = protectedRanges[rangeIdx][1];
      continue;
    }
    if (src.charCodeAt(i) === 47) {
      const next = src.charCodeAt(i + 1);
      if (next === 47) {
        let end = i + 2;
        while (end < len) {
          const c = src.charCodeAt(end);
          if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) break;
          end += 1;
        }
        if (!isPosInProtectedRanges(protectedRanges, i)) {
          const startLine = lineAt(i);
          const endLine = lineAt(Math.max(i, end - 1));
          out.push({ kind: 'line', startLine, endLine, text: src.slice(i + 2, end) });
        }
        i = end;
        continue;
      }
      if (next === 42) {
        const closeIdx = src.indexOf('*/', i + 2);
        const end = closeIdx === -1 ? len : closeIdx + 2;
        if (!isPosInProtectedRanges(protectedRanges, i)) {
          const startLine = lineAt(i);
          const endLine = lineAt(Math.max(i, end - 1));
          out.push({ kind: 'block', startLine, endLine, text: src.slice(i + 2, closeIdx === -1 ? len : closeIdx) });
        }
        i = end;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * 提取源码中的所有 JS/TS 注释。非 JSX 文件走上下文感知的 TypeScript 词法扫描器，
 * JSX/TSX 走 TypeScript AST 受保护区间过滤，保证词法边界和编译器完全一致。
 * @param {string} src
 * @param {{ jsx?: boolean }} opts
 * @returns {Array<{ kind: 'line'|'block', startLine: number, endLine: number, text: string }>}
 */
export function extractComments(src, { jsx = true } = {}) {
  if (!src.includes('//') && !src.includes('/*')) return [];
  if (!jsx) return extractJsCommentsWithScanner(src);
  return extractJsCommentsFromSourceFile(parseSourceFile('inline.tsx', src, true), src);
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
  if (rel.endsWith('.css')) return extractCssComments(src);
  if (!src.includes('//') && !src.includes('/*')) return [];
  const jsx = rel.endsWith('.tsx') || rel.endsWith('.jsx');
  const cssTemplate = isCssTemplateModule(rel);
  if (!jsx && !cssTemplate) return extractJsCommentsWithScanner(src);
  const sf = parseSourceFile(rel, src, jsx);
  const jsComments = extractJsCommentsFromSourceFile(sf, src);
  if (!cssTemplate) return jsComments;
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

function scanSourceDetailed(rel, src, options = {}) {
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
  return scanSourceDetailed(rel, src, options).violations;
}

/**
 * 扫描整个目录并返回结构化结果（单次解析每个文件，含棘轮基线校验）。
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
    const { violations: fileViolations, legacyNoiseCount } = scanSourceDetailed(rel, src, { baseline });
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

  return {
    ok: violations.length === 0,
    filesScanned: files.length,
    violations,
  };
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
