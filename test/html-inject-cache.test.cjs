/* dsh-zen-remote · HTML injection L1/L2 cache, single-pass scan & 304 short-circuit tests */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { EventEmitter } = require('node:events')
const { startGateway, request, stopAll, pairDevice, REMOTE_HEADERS } = require('./util.cjs')

const ROOT = path.join(__dirname, '..')
const SERVER_SOURCE = fs.readFileSync(path.join(ROOT, 'lan-gate-server.cjs'), 'utf8')
const pluginPartsMod = require(path.join(ROOT, 'lan-gate', 'plugin-parts.cjs'))
const INJECT_JS = fs.readFileSync(path.join(ROOT, 'pwa', 'inject.js'), 'utf8')

function buildRealisticDshHtml(opts) {
  const o = opts || {}
  const rev = o.rev || 'a1b2c3d4e5f6'
  const bootGraph = o.rawBootGraph !== undefined ? o.rawBootGraph : JSON.stringify({
    rev,
    release: { version: '0.3.0', commit: o.bootCommit || 'deadbeef' },
    entries: [
      { id: '@deepseek-ai/dsh-client-modules', rev: '1111aaaa2222bbbb', url: '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1111aaaa2222bbbb' },
      { id: '@deepseek-ai/dsh-client-ui-layout', rev: '3333cccc4444dddd', url: '/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=3333cccc4444dddd' },
    ],
    batches: [
      {
        phase: 'boot',
        url: '/plugins/??@deepseek-ai/dsh-client-modules/client.js,@deepseek-ai/dsh-client-ui-layout/client.js&rev=5555eeee6666ffff',
        rev: '5555eeee6666ffff',
        entries: ['@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-layout'],
      },
    ],
  })
  const headTags = [
    '<meta charset="utf-8">',
    o.noViewport ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    o.withAppleMeta ? '<meta name="apple-mobile-web-app-capable" content="no">\n<meta name="mobile-web-app-capable" content="no">\n<link rel="apple-touch-icon" href="/old-apple.png">' : '',
    o.withIcons ? '<link rel="icon" href="/old-icon.ico"><link rel="shortcut icon" href="/old-shortcut.ico">' : '',
    '<link rel="manifest" href="./manifest.webmanifest" />',
    '<link rel="stylesheet" href="/assets/index-Abc12345.css">',
    '<link rel="preload" as="script" href="/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=3333cccc4444dddd">',
    '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1111aaaa2222bbbb"></script>',
    o.noEntryScript ? '' : '<script type="module" src="/assets/index-Abc12345.js"></script>',
    o.withPickerScript ? '<script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}</script>' : '',
    o.scriptBodyBeforeRealBody ? '<script>let template="<body>";</script>' : '',
    bootGraph === null ? '' : `<script>globalThis["__DSH_BOOT__"] = ${bootGraph}</script>`,
  ].filter(Boolean).join('\n')
  const headBlock = o.noHead
    ? headTags
    : (o.unclosedHead ? `<head>\n${headTags}` : `<head>\n${headTags}\n</head>`)
  const beforeBody = o.commentBodyBeforeRealBody ? '<!-- <body> -->' : ''
  const bodyOpenTag = o.bodyTag || '<body>'
  const bodyInner = [
    o.existingBootShell ? '<div id="dsh-zen-boot" data-state="starting"></div>' : '',
    o.noSpaRoot ? '<main>preview</main>' : '<div id="root"></div>',
    o.sensitiveField ? `<input type="hidden" name="csrf" value="${o.sensitiveField}">` : '',
    '<script>window.__DSH_BOOT_READY__ = true</script>',
    o.bodyInScript ? '<script>var x = "<body>";</script>' : '',
  ].filter(Boolean).join('\n')
  const bodyClose = o.duplicateBodyClose ? '</body>\n</body>' : '</body>'
  const htmlClose = o.duplicateHtmlClose ? '</html></html>' : (o.trailingAfterHtml ? '</html><div>trailing</div>' : '</html>')
  return `<!doctype html><html lang="en">${headBlock}${beforeBody}${bodyOpenTag}\n${bodyInner}\n${bodyClose}${htmlClose}`
}

// ---- Independent frozen baseline reference implementation (from dev c43399fe) ----
// Intentionally shares ZERO functions or constants with the sandbox under test
// so any regression in pwaBoot, pwaBootDigest, bootShell*, injectBootShell,
// scanUpstreamHtml, or weak ETag signing is caught immediately.
const REF_UUID_POLYFILL = 'if(!window.crypto||!window.crypto.randomUUID){window.crypto.randomUUID=function(){' +
  'var b=new Uint8Array(16);window.crypto.getRandomValues(b);b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;' +
  'var h="";for(var i=0;i<16;i++){if(i===4||i===6||i===8||i===10)h+="-";var v=b[i].toString(16);h+=(v.length===1?"0":"")+v}' +
  'return h}}'
const REF_VIEWPORT_META = '<meta name="viewport" content="width=device-width, initial-scale=1">'
const REF_MANIFEST_LINK = '<link rel="manifest" href="/pwa/manifest.json">'
const REF_FAVICON_LINK = '<link rel="icon" href="/pwa/icons/icon.svg" type="image/svg+xml">'
const REF_THEME_META = ''
const REF_APPLE_META = '<meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Zen Remote">'
const REF_APPLE_TOUCH = '<link rel="apple-touch-icon" href="/pwa/icons/icon-maskable-192.png">'
const REF_APPLE_META_RE = /<meta\b[^>]*\bname\s*=\s*["']?(?:apple-mobile-web-app-(?:capable|status-bar-style|title)|mobile-web-app-capable)["']?[^>]*>\s*/gi
const REF_SPA_ROOT_RE = /<div\b[^>]*\bid\s*=\s*["']root["'][^>]*>/i
const REF_DIR_PICKER_RE = /(globalThis\s*\[\s*(["'])__DSH_DIRECTORY_PICKER_BACKEND__\2\s*\]\s*=\s*\{\s*(?:(["'])kind\3|kind)\s*:\s*)(["'])native\4/
const REF_HOSTED_RELAY_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i
const REF_BOOT_SHELL_CSS = [
  '#dsh-zen-boot{position:fixed;inset:0;z-index:2147483010;display:flex;flex-direction:column;align-items:center;gap:12px;padding:max(16px,env(safe-area-inset-top)) 24px max(16px,env(safe-area-inset-bottom));background:var(--dsh-boot-bg,var(--zb-bg));--zb-bg:#fff;color:#111318;font-family:-apple-system,system-ui,"Segoe UI","PingFang SC",sans-serif;text-align:center;overflow:auto;--zb-sub:#667085;--zb-track:rgba(15,17,21,.08);--zb-accent:#3D5CFF}',
  '@media (prefers-color-scheme:dark){#dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}}',
  'body[data-ds-dark-theme] #dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}',
  'html[data-ds-theme-source="light"] #dsh-zen-boot{--zb-bg:#fff;color:#111318;--zb-sub:#667085;--zb-track:rgba(15,17,21,.08);--zb-accent:#3D5CFF}',
  'html[data-ds-theme-source="dark"] #dsh-zen-boot{--zb-bg:#151517;color:#f4f5f7;--zb-sub:#9aa3b2;--zb-track:rgba(255,255,255,.12);--zb-accent:#8299ff}',
  '#dsh-zen-boot>*{flex:none}',
  '#dsh-zen-boot .zb-mark{width:52px;height:52px;display:block;margin-top:auto;color:var(--zb-accent)}',
  '#dsh-zen-boot .zb-title{font-size:18px;font-weight:600;letter-spacing:-.01em;line-height:1.25}',
  '#dsh-zen-boot .zb-track{width:176px;height:3px;border-radius:99px;background:var(--zb-track);overflow:hidden;margin:8px 0 4px}',
  '#dsh-zen-boot .zb-bar{width:38%;height:100%;border-radius:99px;background:var(--zb-accent);animation:dsh-zen-boot-slide 1.5s ease-in-out infinite}',
  '#dsh-zen-boot[data-state="slow"] .zb-bar{animation:none;width:100%;opacity:.45}',
  '#dsh-zen-boot .zb-msg{font-size:14px;line-height:1.5;max-width:320px;transition:opacity .25s ease}',
  '#dsh-zen-boot .zb-tip{font-size:13px;line-height:1.5;color:var(--zb-sub);max-width:300px}',
  '#dsh-zen-boot[data-state="issue"] .zb-tip,#dsh-zen-boot[data-state="retrying"] .zb-tip{visibility:hidden}',
  '#dsh-zen-boot .zb-actions{min-height:48px;margin:8px 0 auto;transition:opacity .25s ease}',
  '#dsh-zen-boot button{appearance:none;border:0;border-radius:999px;padding:0 24px;min-height:48px;background:var(--zb-accent);color:var(--zb-bg);font-family:inherit;font-size:14px;font-weight:600;line-height:1.4;cursor:pointer;touch-action:manipulation}',
  '#dsh-zen-boot button[hidden]{display:none}',
  '#dsh-zen-boot button[disabled]{opacity:.55;cursor:default}',
  '@keyframes dsh-zen-boot-slide{from{transform:translateX(-100%)}to{transform:translateX(265%)}}',
  '@media (prefers-reduced-motion:reduce){#dsh-zen-boot .zb-bar{animation:none;width:100%;opacity:.45}}',
  '@media (min-width:1024px){#dsh-zen-boot{display:none!important}}'
].join('')
const REF_BOOT_SHELL_STYLE = '<style data-dsh-zen-boot>' + REF_BOOT_SHELL_CSS + '</style>'

function refEsc(v) {
  return String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
function refHashText(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function refWeakEtag(signature) {
  const digest = crypto.createHash('sha256').update(String(signature), 'utf8').digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '').slice(0, 32)
  return 'W/"' + digest + '"'
}
function refFindHtmlTagEnd(text, from) {
  let quote = ''
  for (let i = from; i < text.length; i++) {
    const ch = text.charAt(i)
    if (quote) {
      if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}
function refSkipHtmlComment(text, from) {
  const p = from + 4
  if (text.charAt(p) === '>') return p + 1
  if (text.charAt(p) === '-' && text.charAt(p + 1) === '>') return p + 2
  const close = text.indexOf('-->', p)
  const bang = text.indexOf('--!>', p)
  if (close < 0 && bang < 0) return text.length
  if (bang >= 0 && (close < 0 || bang < close)) return bang + 4
  return close + 3
}
const REF_RAW_TEXT_TAG = { script: true, style: true, title: true, textarea: true }
const REF_FOREIGN_ROOT_TAG = { svg: true, math: true }
function refIsSelfClosingTag(attrs) {
  const s = String(attrs || '')
  let i = 0
  while (i < s.length) {
    const start = i
    const ch = s.charAt(i)
    if (/[\s]/.test(ch)) {
      i++
    } else if (ch === '/') {
      if (i === s.length - 1) return true
      i++
    } else if (ch === '=') {
      i++
    } else {
      while (i < s.length && !/[\s/=]/.test(s.charAt(i))) i++
      while (i < s.length && /\s/.test(s.charAt(i))) i++
      if (s.charAt(i) === '=') {
        i++
        while (i < s.length && /\s/.test(s.charAt(i))) i++
        const quote = s.charAt(i)
        if (quote === '"' || quote === "'") {
          const closeQuote = s.indexOf(quote, i + 1)
          i = closeQuote < 0 ? s.length : closeQuote + 1
        } else {
          while (i < s.length && !/\s/.test(s.charAt(i))) i++
        }
      }
    }
    if (i <= start) i = start + 1
  }
  return false
}
function refEachHtmlTag(html, fn, includeClosing) {
  const text = String(html || '')
  const len = text.length
  let i = 0
  let foreignDepth = 0
  while (i < len) {
    const lt = text.indexOf('<', i)
    if (lt < 0) break
    if (text.slice(lt, lt + 4) === '<!--') { i = refSkipHtmlComment(text, lt); continue }
    if (text.charAt(lt + 1) === '/') {
      let closeNameEnd = lt + 2
      while (closeNameEnd < len && !/[\t\n\f\r />]/.test(text.charAt(closeNameEnd))) closeNameEnd++
      const closeName = text.slice(lt + 2, closeNameEnd).toLowerCase()
      const closeEnd = refFindHtmlTagEnd(text, closeNameEnd)
      if (closeEnd < 0) { i = lt + 2; continue }
      if (REF_FOREIGN_ROOT_TAG[closeName] === true && foreignDepth > 0) foreignDepth--
      if (includeClosing) {
        const closeAttrs = text.slice(closeNameEnd, closeEnd)
        fn(closeName, closeAttrs, { name: closeName, attrs: closeAttrs, start: lt, end: closeEnd + 1, closeStart: -1, closeEnd: -1, closing: true })
      }
      i = closeEnd + 1
      continue
    }
    if (!/[A-Za-z]/.test(text.charAt(lt + 1))) { i = lt + 1; continue }
    let nameEnd = lt + 1
    while (nameEnd < len && !/[\t\n\f\r /><]/.test(text.charAt(nameEnd))) nameEnd++
    const tagName = text.slice(lt + 1, nameEnd).toLowerCase()
    const openEnd = refFindHtmlTagEnd(text, nameEnd)
    if (openEnd < 0) break
    const attrs = text.slice(nameEnd, openEnd)
    const tag = { name: tagName, attrs, start: lt, end: openEnd + 1, closeStart: -1, closeEnd: -1 }
    const htmlRawText = REF_RAW_TEXT_TAG[tagName] === true &&
      (nameEnd === len || /[\t\n\f\r />]/.test(text.charAt(nameEnd)))
    let selfClosing = refIsSelfClosingTag(attrs)
    if (foreignDepth === 0 && htmlRawText) selfClosing = false
    const isRawText = !selfClosing && htmlRawText && !(foreignDepth > 0 && tagName === 'title')
    if (isRawText) {
      const closeRe = new RegExp('</' + tagName + '[\\t\\n\\f\\r ]*>', 'gi')
      closeRe.lastIndex = openEnd + 1
      const close = closeRe.exec(text)
      if (close) {
        tag.closeStart = close.index
        tag.closeEnd = close.index + close[0].length
      }
    }
    fn(tagName, attrs, tag)
    if (!selfClosing && !isRawText && REF_FOREIGN_ROOT_TAG[tagName] === true) foreignDepth++
    i = tag.closeEnd > 0 ? tag.closeEnd : (isRawText ? len : openEnd + 1)
  }
}
function refReadHtmlAttr(attrs, name) {
  const text = String(attrs || '')
  const re = /([^\s=<>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`<>]+))/g
  let m
  while ((m = re.exec(text))) {
    if (m[1].toLowerCase() === String(name || '').toLowerCase()) {
      if (m[2] !== undefined) return m[2]
      if (m[3] !== undefined) return m[3]
      return m[4]
    }
  }
  return ''
}
function refDecodeHtmlAttr(v) { return String(v || '').replace(/&amp;/g, '&') }
function refNormalizeRouteKey(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''), 'http://gateway.invalid/')
    return parsed.pathname + parsed.search
  } catch (e) { return '' }
}
function refRewriteHtmlTags(html, fn) {
  const text = String(html || '')
  const edits = []
  refEachHtmlTag(text, (tagName, attrs, tag) => {
    const replacement = fn(tagName, attrs, tag)
    if (replacement !== null && replacement !== undefined) {
      edits.push({ start: tag.start, end: tag.end, text: String(replacement) })
    }
  })
  if (!edits.length) return text
  let out = ''
  let cursor = 0
  for (const e of edits) {
    if (e.start < cursor) continue
    out += text.slice(cursor, e.start) + e.text
    cursor = e.end
  }
  return out + text.slice(cursor)
}
function refBootShellMarkup(lang, pathContext) {
  const initialMsg = lang === 'en' ? 'Starting…' : '正在启动…'
  const loadTip = lang === 'en' ? 'Loading...' : '正在加载…'
  const ctx = {
    path: pathContext && pathContext.path === 'hosted' ? 'hosted' : 'lan',
    edge: pathContext && typeof pathContext.edge === 'string' && REF_HOSTED_RELAY_ID_RE.test(pathContext.edge) ? pathContext.edge : '',
    home: pathContext && typeof pathContext.home === 'string' && REF_HOSTED_RELAY_ID_RE.test(pathContext.home) ? pathContext.home : '',
  }
  let pathAttrs = ' data-zr-path="' + ctx.path + '" data-zr-cache="live"'
  if (ctx.edge) pathAttrs += ' data-zr-edge="' + ctx.edge + '"'
  if (ctx.home) pathAttrs += ' data-zr-home="' + ctx.home + '"'
  return '<div id="dsh-zen-boot" data-state="starting" lang="' + (lang === 'en' ? 'en' : 'zh-CN') + '"' + pathAttrs + '>' +
    '<svg class="zb-mark" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' +
    '<path d="M74 35 H182 L236 128 L224 149 H136 L181 71 H53 Z"/>' +
    '<path d="M182 221 H74 L20 128 L32 107 H120 L75 185 H203 Z"/>' +
    '</svg>' +
    '<div class="zb-title">Zen Remote</div>' +
    '<div class="zb-track" aria-hidden="true"><div class="zb-bar" id="dsh-zen-boot-bar"></div></div>' +
    '<div class="zb-msg" id="dsh-zen-boot-msg" role="status">' + initialMsg + '</div>' +
    '<div class="zb-tip">' + loadTip + '</div>' +
    '<div class="zb-actions"><button type="button" data-act="retry" hidden>' + (lang === 'en' ? 'Retry' : '重试') + '</button></div>' +
    '</div>'
}
function refBootShellScript(lang) {
  const copy = lang === 'en' ? {
    starting: 'Starting…',
    slow: 'This is taking longer than usual. You can wait or retry.',
    retrying: 'Retrying…',
    stillUnreachable: 'Still unable to connect. Check your network and try again.',
    retry: 'Retry',
  } : {
    starting: '正在启动…',
    slow: '加载时间较长，可以继续等待或重试',
    retrying: '正在重试…',
    stillUnreachable: '仍无法连接，请检查网络后重试',
    retry: '重试',
  }
  const copyJson = JSON.stringify(copy).replace(/</g, '\\u003c')
  return '<script>(function(){' +
    'var el=document.getElementById("dsh-zen-boot");if(!el)return;' +
    'try{if(typeof location!=="undefined"&&location.pathname==="/lan-gate/pwa-handoff"&&typeof history!=="undefined"&&typeof history.replaceState==="function"){history.replaceState(null,"","/")}}catch(e){}' +
    'var pwa=typeof window!=="undefined"&&window.__DSH_PWA__;if(pwa&&pwa.startBootShell&&pwa.startBootShell(el))return;' +
    'var startedAt=typeof Date!=="undefined"&&typeof Date.now==="function"?Date.now():0;' +
    'try{el.__dshBootStartedAt=startedAt;var pws=typeof window!=="undefined"&&window.__DSH_PWA__;if(pws)pws.__bootShellStartedAt=startedAt}catch(e){}' +
    'var CO=' + copyJson + ';' +
    'var msg=document.getElementById("dsh-zen-boot-msg");' +
    'var btn=null;try{if(typeof el.querySelector==="function")btn=el.querySelector("[data-act=retry]")}catch(e){}' +
    'try{el.__dshBootMsg=msg;el.__dshBootAction=btn}catch(e){}' +
    'var state="starting",retrying=false,resetTimer=null,slowTimer=null,bootObserver=null,cleaned=false;' +
    'var STATES={starting:{text:null,action:false,disabled:false},slow:{text:CO.slow,action:true,disabled:false},retrying:{text:CO.retrying,action:true,disabled:true},issue:{text:null,action:true,disabled:false}};' +
    'function setAttr(n,v){try{if(typeof el.setAttribute==="function")el.setAttribute(n,v)}catch(e){}}' +
    'function apply(next){state=next;var def=STATES[next]||STATES.starting;var text=def.text;if(text&&msg&&typeof msg.textContent==="string"&&msg.textContent!==text)msg.textContent=text;if(typeof el.setAttribute==="function")el.setAttribute("data-state",next);if(btn){btn.hidden=!def.action;btn.disabled=Boolean(def.disabled);if(def.action&&typeof btn.textContent==="string"){var label=next==="retrying"?CO.retrying:CO.retry;if(btn.textContent!==label)btn.textContent=label}}}' +
    'function scheduleReset(){if(typeof setTimeout!=="function")return;resetTimer=setTimeout(function(){resetTimer=null;retrying=false;if(btn)btn.disabled=false;apply("slow");if(msg)msg.textContent=CO.stillUnreachable},6000)}' +
    'function retryTarget(){var t="/?__dsh_pwa_retry=1";try{if(typeof location!=="undefined"&&location.pathname==="/"&&location.search){var s="";if(typeof URLSearchParams==="function"){s=new URLSearchParams(location.search).get("session")||""}else if(typeof URL==="function"&&location.origin){s=new URL("/"+location.search,location.origin).searchParams.get("session")||""}if(s.trim())t="/?session="+encodeURIComponent(s)+"&__dsh_pwa_retry=1"}}catch(e){}return t}' +
    'function retry(){if(retrying)return;retrying=true;apply("retrying");try{if(typeof location!=="undefined"&&typeof location.replace==="function")location.replace(retryTarget())}catch(e){}scheduleReset()}' +
    'function onSwMessage(ev){var d=ev&&ev.data;if(d&&d.type==="dsh-pwa-launch-meta")applyLaunchMeta(d)}' +
    'function cleanup(){if(cleaned)return;cleaned=true;' +
    'if(slowTimer!==null&&typeof clearTimeout==="function"){clearTimeout(slowTimer);slowTimer=null}' +
    'if(resetTimer!==null&&typeof clearTimeout==="function"){clearTimeout(resetTimer);resetTimer=null}' +
    'if(bootObserver){try{bootObserver.disconnect()}catch(e){}bootObserver=null}' +
    'if(typeof document.removeEventListener==="function"){try{document.removeEventListener("DOMContentLoaded",start)}catch(e){}}' +
    'if(btn&&typeof btn.removeEventListener==="function"){try{btn.removeEventListener("click",retry)}catch(e){}}' +
    'if(typeof navigator!=="undefined"&&navigator.serviceWorker&&typeof navigator.serviceWorker.removeEventListener==="function"){try{navigator.serviceWorker.removeEventListener("message",onSwMessage)}catch(e){}}' +
    'try{delete el.__dshBootCleanup}catch(e){el.__dshBootCleanup=null}' +
    'try{var pw=typeof window!=="undefined"&&window.__DSH_PWA__;if(pw&&pw.__bootShellFallbackCleanup===cleanup)pw.__bootShellFallbackCleanup=null}catch(e){}' +
    '}' +
    'el.__dshBootCleanup=cleanup;' +
    'try{var pw2=typeof window!=="undefined"&&window.__DSH_PWA__;if(pw2)pw2.__bootShellFallbackCleanup=cleanup}catch(e){}' +
    'if(btn&&typeof btn.addEventListener==="function")btn.addEventListener("click",retry);' +
    'if(typeof setTimeout==="function"){slowTimer=setTimeout(function(){if(state==="starting")apply("slow")},12000)}' +
    'function applyLaunchMeta(m){if(!m)return;if(m.cache)setAttr("data-zr-cache",String(m.cache));var t=m.serverTiming||m.server_timing||"";if(t)setAttr("data-zr-timing",String(t));if(m.edge!==undefined)setAttr("data-zr-edge",String(m.edge||""));if(m.home!==undefined)setAttr("data-zr-home",String(m.home||""));if(m.path)setAttr("data-zr-path",String(m.path))}' +
    'if(typeof navigator!=="undefined"&&navigator.serviceWorker&&typeof navigator.serviceWorker.addEventListener==="function"){navigator.serviceWorker.addEventListener("message",onSwMessage)}' +
    'function start(){var root=document.getElementById("root");' +
    'function check(){if(root&&(!root.childElementCount||(root.childElementCount===1&&root.firstElementChild&&root.firstElementChild.hasAttribute&&root.firstElementChild.hasAttribute("data-dsh-boot"))))return;' +
    'cleanup();if(el.parentNode)el.parentNode.removeChild(el)}' +
    'if(root&&typeof MutationObserver==="function"){bootObserver=new MutationObserver(check);bootObserver.observe(root,{childList:true,subtree:true,attributes:true})}check()}' +
    'if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);else start()' +
    '})()</script>'
}
function refInjectBootShell(html, lang, pathContext) {
  if (html.indexOf('id="dsh-zen-boot"') !== -1) return html
  if (!REF_SPA_ROOT_RE.test(html)) return html
  const bodyOpen = html.search(/<body[^>]*>/i)
  if (bodyOpen < 0) return html
  const at = html.indexOf('>', bodyOpen) + 1
  return html.slice(0, at) + REF_BOOT_SHELL_STYLE + refBootShellMarkup(lang, pathContext) + refBootShellScript(lang) + html.slice(at)
}
function refPwaBoot(cfg, lang, viaGateway) {
  let hostedPart = ''
  if (cfg.hostedEnabled || cfg.hostedRouteId || cfg.hostedStatusUrl || cfg.hostedStunServers.length || cfg.hostedIceServers.length) {
    const hostedObj = {}
    if (cfg.hostedRouteId) hostedObj.routeId = cfg.hostedRouteId
    if (cfg.hostedStatusUrl) hostedObj.statusUrl = cfg.hostedStatusUrl
    if (cfg.hostedStunServers.length) hostedObj.stunServers = cfg.hostedStunServers
    if (cfg.hostedIceServers.length) hostedObj.hasIceServers = true
    hostedPart = ',hosted:' + JSON.stringify(hostedObj).replace(/</g, '\\u003c')
  }
  const body = 'window.__DSH_PWA__={vapid:"' + refEsc(cfg.vapidPublicKey) + '",lang:"' + lang + '"' + hostedPart +
    '};window.__DSH_PWA__.vapidSubjectStatus="' + cfg.vapidStatus + '"' +
    ';window.__DSH_PWA__.viaGateway=' + (viaGateway === true ? 'true' : 'false') + ';' + INJECT_JS
  return '<script>' + body + '</script>'
}
function refPwaBootDigest(cfg, lang, viaGateway) {
  return refHashText(refPwaBoot(cfg, lang, viaGateway) + (viaGateway === true ? '|picker:browse-v1' : '|picker:native'))
}
function refExtractBootGraph(html) {
  try {
    const text = String(html || '')
    const marker = /globalThis\[\s*["']__DSH_BOOT__["']\s*\]\s*=\s*/.exec(text)
    if (!marker) return null
    const start = marker.index + marker[0].length
    const end = text.indexOf('</script>', start)
    if (end < 0) return null
    const raw = text.slice(start, end).trim()
    if (!raw || raw.charAt(0) !== '{') return null
    const graph = JSON.parse(raw)
    if (!graph || typeof graph !== 'object' || !Array.isArray(graph.entries) || !Array.isArray(graph.batches)) return null
    return graph
  } catch (e) { return null }
}
function refBootGraphSig(html) {
  const graph = refExtractBootGraph(html)
  if (!graph) return null
  const entries = []
  for (const row of graph.entries) {
    if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') return null
    entries.push([row.id, row.rev, typeof row.url === 'string' ? row.url : ''])
  }
  const batches = []
  for (const batch of graph.batches) {
    if (!batch || typeof batch.url !== 'string' || typeof batch.rev !== 'string' || !Array.isArray(batch.entries)) return null
    batches.push([typeof batch.phase === 'string' ? batch.phase : '', batch.url, batch.rev, batch.entries.map((x) => typeof x === 'string' ? x : String(x))])
  }
  const release = graph.release && typeof graph.release === 'object'
    ? [String(graph.release.version || ''), String(graph.release.commit || '')]
    : null
  return JSON.stringify({ rev: typeof graph.rev === 'string' ? graph.rev : '', release, entries, batches })
}
function refParseBootManifest(html) {
  const graph = refExtractBootGraph(html)
  if (!graph) return null
  const entries = new Map()
  for (const row of graph.entries) {
    if (!row || typeof row.id !== 'string' || typeof row.rev !== 'string') continue
    if (!/^[A-Za-z0-9@][A-Za-z0-9@._/-]*$/.test(row.id) || row.id.includes('..') || row.id.includes('//') || row.id.endsWith('/')) continue
    if (!/^[0-9a-f]{8,}$/i.test(row.rev)) continue
    entries.set(row.id, { id: row.id, rev: row.rev, url: typeof row.url === 'string' ? row.url : '' })
  }
  return entries.size ? { entries } : null
}
function refIsLaunchStructureValid(html) {
  if (typeof html !== 'string' || html === '') return false
  if (html.indexOf('id="dsh-zen-boot"') === -1) return false
  const bodyMatches = [...html.matchAll(/<\/body\b/gi)]
  if (bodyMatches.length !== 1) return false
  const bodyEnd = bodyMatches[0].index
  const htmlMatches = [...html.matchAll(/<\/html\b/gi)]
  if (htmlMatches.length > 1) return false
  if (htmlMatches.length === 1 && htmlMatches[0].index < bodyEnd) return false
  const suffix = html.slice(bodyEnd)
  const closeBody = /^<\/body\s*>/i.exec(suffix)
  if (!closeBody || !/^\s*(?:<\/html\s*>\s*)?$/i.test(suffix.slice(closeBody[0].length))) return false
  if (!REF_SPA_ROOT_RE.test(html)) return false
  let hasEntry = false
  let invalid = false
  refEachHtmlTag(html, (tagName, attrs, tag) => {
    if (invalid || tagName !== 'script') return
    if (tag.closeStart < 0) { invalid = true; return }
    const src = refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'src'))
    if (!src) return
    const type = refReadHtmlAttr(attrs, 'type').toLowerCase()
    const isEntry = type === 'module' && /^(?:\.\/|\/)?assets\/index-[\w-]+\.js$/.test(src)
    const isBootstrap = /^(?:\.\/|\/)?plugins\/\?\?@deepseek-ai\/dsh-client-modules\/client\.js&rev=[A-Za-z0-9._-]{1,128}$/i.test(src)
    if (!isEntry && !isBootstrap) { invalid = true; return }
    if (isEntry) hasEntry = true
  })
  return !invalid && hasEntry
}
function refLaunchSignature(html, bootSig, bootDigest) {
  const text = String(html || '')
  const identities = []
  const shellHead = []
  const inline = []
  refEachHtmlTag(text, (tag, attrs, meta) => {
    if (tag === 'meta') {
      const metaName = refReadHtmlAttr(attrs, 'name').toLowerCase()
      if (metaName === 'mobile-web-app-capable' || metaName === 'apple-mobile-web-app-title') {
        shellHead.push('meta:' + metaName + ':' + refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'content')))
      }
      return
    }
    if (tag === 'script') {
      if (meta.closeStart >= 0) inline.push(refHashText(text.slice(meta.end, meta.closeStart)))
      const src = refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'src'))
      if (src) identities.push('script:' + refNormalizeRouteKey(src))
      return
    }
    if (tag !== 'link') return
    const rel = refReadHtmlAttr(attrs, 'rel').toLowerCase()
    const as = refReadHtmlAttr(attrs, 'as').toLowerCase()
    const href = refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'href'))
    if (!href) return
    const isPreload = rel.indexOf('preload') !== -1 || rel.indexOf('modulepreload') !== -1
    const isStyle = rel.indexOf('stylesheet') !== -1 || as === 'style'
    if (isPreload || isStyle || as === 'script') {
      identities.push('link:' + rel + ':' + as + ':' + refNormalizeRouteKey(href))
      return
    }
    const relTokens = rel.split(/\s+/)
    if (relTokens.indexOf('icon') !== -1 || relTokens.indexOf('apple-touch-icon') !== -1 || relTokens.indexOf('manifest') !== -1) {
      const type = refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'type'))
      const sizes = refDecodeHtmlAttr(refReadHtmlAttr(attrs, 'sizes'))
      let shellHref = refNormalizeRouteKey(href)
      if (relTokens.indexOf('manifest') !== -1) shellHref = shellHref.split('?')[0]
      shellHead.push('link:' + rel + ':' + type + ':' + sizes + ':' + shellHref)
    }
  })
  return JSON.stringify({ identities, shellHead, inline, boot: bootSig, pwaBoot: bootDigest })
}

function frozenReferencePipeline(cfg, rawHtml, kind, lang, manifestHref, pathContext, viaGateway) {
  let html = String(rawHtml || '')
  if (viaGateway === true) {
    const edits = []
    refEachHtmlTag(html, (tagName, attrs, tag) => {
      if (tagName !== 'script' || tag.closeStart < 0 || refReadHtmlAttr(attrs, 'src')) return
      const body = html.slice(tag.end, tag.closeStart)
      if (!REF_DIR_PICKER_RE.test(body)) return
      const next = body.replace(REF_DIR_PICKER_RE, (_, prefix, _kq, _kindQ, valQ) => prefix + valQ + 'browse' + valQ)
      if (next !== body) edits.push({ start: tag.end, end: tag.closeStart, text: next })
    })
    if (edits.length) {
      let out = ''
      let cursor = 0
      for (const e of edits) {
        if (e.start < cursor) continue
        out += html.slice(cursor, e.start) + e.text
        cursor = e.end
      }
      html = out + html.slice(cursor)
    }
  }
  if (kind) {
    const m = html.match(/<html[^>]*/i)
    if (m) html = html.slice(0, m.index) + m[0] + ' data-lan-device="' + kind + '"' + html.slice(m.index + m[0].length)
  }
  if (kind !== 'desktop') {
    const vpRe = /<meta\b[^>]*\bname\s*=\s*["']?viewport["']?[^>]*>/i
    if (vpRe.test(html)) html = html.replace(vpRe, REF_VIEWPORT_META)
    else {
      const ho = html.search(/<head[^>]*>/i)
      if (ho >= 0) {
        const at = html.indexOf('>', ho) + 1
        html = html.slice(0, at) + REF_VIEWPORT_META + html.slice(at)
      }
    }
  }
  html = refRewriteHtmlTags(html, (tagName, attrs) => tagName === 'link' && refReadHtmlAttr(attrs, 'rel').toLowerCase().split(/\s+/).indexOf('manifest') !== -1 ? '' : null)
  html = refRewriteHtmlTags(html, (tagName, attrs) => tagName === 'link' && refReadHtmlAttr(attrs, 'rel').toLowerCase().split(/\s+/).indexOf('icon') !== -1 ? '' : null)
  html = html.replace(REF_APPLE_META_RE, '')
  html = refRewriteHtmlTags(html, (tagName, attrs) => tagName === 'link' && refReadHtmlAttr(attrs, 'rel').toLowerCase().split(/\s+/).indexOf('apple-touch-icon') !== -1 ? '' : null)

  let headInsert = -1
  let headClose = -1
  refEachHtmlTag(html, (tagName, attrs, tag) => {
    if (tagName !== 'head') return
    if (tag.closing) {
      if (headInsert >= 0 && headClose < 0) headClose = tag.start
      return
    }
    if (headInsert < 0) headInsert = tag.end
  }, true)
  if (headInsert >= 0) {
    const headTail = headClose > headInsert ? headClose : html.length
    const manifestTag = manifestHref ? ('<link rel="manifest" href="' + refEsc(manifestHref) + '">') : REF_MANIFEST_LINK
    const head = html.slice(headInsert, headTail)
    let firstAsset = -1
    if (kind !== 'desktop' && REF_SPA_ROOT_RE.test(html)) {
      refEachHtmlTag(head, (tagName, attrs, tag) => {
        if (firstAsset !== -1) return
        if (tagName === 'script' && refReadHtmlAttr(attrs, 'src')) { firstAsset = tag.start; return }
        if (tagName === 'link' && /\b(?:preload|modulepreload|stylesheet)\b/.test(refReadHtmlAttr(attrs, 'rel').toLowerCase())) {
          firstAsset = tag.start
        }
      })
    }
    const boot = '<script>' + REF_UUID_POLYFILL + '</script>' + refPwaBoot(cfg, lang, viaGateway)
    const links = REF_FAVICON_LINK + manifestTag + REF_THEME_META + REF_APPLE_META + REF_APPLE_TOUCH + '<link rel="stylesheet" href="/pwa/app.css">'
    const content = firstAsset < 0 ? head + links + boot : head.slice(0, firstAsset) + boot + head.slice(firstAsset) + links
    html = html.slice(0, headInsert) + content + html.slice(headTail)
    if (kind !== 'desktop') html = refInjectBootShell(html, lang, pathContext)
  }
  const bootSig = refBootGraphSig(html)
  const structureValid = refIsLaunchStructureValid(html) && Boolean(bootSig) && Boolean(refParseBootManifest(html))
  const etag = structureValid
    ? refWeakEtag(refLaunchSignature(html, bootSig, refPwaBootDigest(cfg, lang, viaGateway)))
    : null
  return { html, structureValid, etag }
}

const DEFAULT_REF_CFG = {
  vapidPublicKey: 'BTestVapidPublicKey_1234567890',
  vapidStatus: 'configured',
  hostedEnabled: false,
  hostedRouteId: '',
  hostedStatusUrl: '',
  hostedStunServers: [],
  hostedIceServers: [],
}

function loadHtmlPipelineSandbox(opts) {
  const o = opts || {}
  const start = SERVER_SOURCE.indexOf('const UUID_POLYFILL =')
  const end = SERVER_SOURCE.indexOf('// ---- push ')
  const sigStart = SERVER_SOURCE.indexOf('function hashText(value)')
  const sigEnd = SERVER_SOURCE.indexOf('function resolveComboEntriesForRequest(')
  const sendStart = SERVER_SOURCE.indexOf('function sendUpstreamResponse(')
  const sendEnd = SERVER_SOURCE.indexOf('\nfunction bootstrapRevisionFromHtml(')
  assert.ok(start > 0 && end > start, 'found HTML injection block')
  assert.ok(sigStart > 0 && sigEnd > sigStart, 'found signature & cache block')
  assert.ok(sendStart > 0 && sendEnd > sendStart, 'found sendUpstreamResponse block')

  const sandbox = {
    URL,
    String,
    RegExp,
    JSON,
    Buffer,
    Map,
    Array,
    Boolean,
    Object,
    Number,
    crypto,
    // The gateway takes its plugin manifest helpers from lan-gate/plugin-parts.cjs.
    normalizeRouteKey: pluginPartsMod.normalizeRouteKey,
    parseBootManifestFromGraph: pluginPartsMod.parseBootManifestFromGraph,
    pluginParts: {
      parseBootManifestFromHtml: (html) => pluginPartsMod.parseBootManifestFromGraph(sandbox.extractBootGraphFromHtml(html)),
      setBootManifest: () => {},
    },
    fs: { readFileSync: () => INJECT_JS },
    path: { join: (...a) => a.join('/') },
    PWA_DIR: '/pwa',
    pwaAssetCache: new Map(),
    HOSTED_RELAY_ID_RE: /^[a-z0-9][a-z0-9._-]{0,63}$/i,
    HOSTED_ENABLED: false,
    HOSTED_ROUTE_ID: '',
    HOSTED_STATUS_URL: '',
    HOSTED_STUN_SERVERS: [],
    HOSTED_ICE_SERVERS: [],
    HTML_BUFFER_MAX: 2 * 1024 * 1024,
    state: { vapid: { publicKey: DEFAULT_REF_CFG.vapidPublicKey } },
    _vapidStatus: DEFAULT_REF_CFG.vapidStatus,
    _pathContext: { path: 'lan', edge: '', home: '' },
    _handoffSeq: 0,
    vapidSubjectStatus() { return sandbox._vapidStatus },
    esc(v) {
      return String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    },
    copyOf(lang) {
      return { pairLoadHint: lang === 'en' ? 'Loading...' : '正在加载…' }
    },
    net: { isIPv4: () => false, isIPv6: () => false },
    sanitizeOutHeaders(_req, h) { return h },
    appendSetCookies(h, list) { if (list && list.length) h['set-cookie'] = list.slice() },
    appendVaryAcceptEncoding(h) {
      const key = h.Vary !== undefined ? 'Vary' : (h.vary !== undefined ? 'vary' : 'Vary')
      h[key] = h[key] ? `${h[key]}, Accept-Encoding` : 'Accept-Encoding'
    },
    mediaTypeOf(ct) { return String(ct || '').split(';')[0].trim().toLowerCase() },
    isFileTransferPathname() { return false },
    isContentAddressedAsset() { return false },
    isImmutableAssetMimeOk() { return false },
    isJsContentType() { return false },
    langOf(req) { return String((req && req.headers && req.headers['accept-language']) || '').startsWith('en') ? 'en' : 'zh' },
    bootPathContextFromReq() { return sandbox._pathContext },
    issueInstallHandoff() { return 'tok_' + (++sandbox._handoffSeq) },
    maybeGzip(_req, buf, _headers, cb) { cb(buf) },
  }
  const blocks = [
    SERVER_SOURCE.slice(start, end),
    SERVER_SOURCE.slice(sigStart, sigEnd),
  ]
  if (o.includeSendUpstreamResponse) {
    blocks.push(SERVER_SOURCE.slice(sendStart, sendEnd))
  }
  blocks.push(';({ SPA_ROOT_RE, UUID_POLYFILL, MANIFEST_LINK, FAVICON_LINK, THEME_META, APPLE_META, APPLE_TOUCH, PWA_BOOT_CACHE_MAX, HTML_INJECT_CACHE_MAX })')
  const exportsObj = vm.runInNewContext(blocks.join('\n'), sandbox)
  Object.assign(sandbox, exportsObj)
  return sandbox
}

function invokeSendUpstreamResponse(sb, { method = 'GET', url = '/', headers = {}, statusCode = 200, upHeaders = { 'content-type': 'text/html; charset=utf-8' }, body = '', device = { id: 'd1', kind: 'phone', role: 'client' } }) {
  return new Promise((resolve) => {
    const req = { method, url, headers }
    const upRes = new EventEmitter()
    upRes.statusCode = statusCode
    upRes.headers = { ...upHeaders }
    let resStatus = 0
    let resHeaders = {}
    const resChunks = []
    const res = {
      writableEnded: false,
      destroyed: false,
      headersSent: false,
      writeHead(code, h) {
        resStatus = code
        resHeaders = {}
        for (const k of Object.keys(h || {})) resHeaders[k.toLowerCase()] = h[k]
        this.headersSent = true
      },
      write(chunk) { resChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))) },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) this.write(chunk)
        this.writableEnded = true
        resolve({ statusCode: resStatus, headers: resHeaders, body: Buffer.concat(resChunks).toString('utf8') })
      },
    }
    sb.sendUpstreamResponse(req, res, device, upRes, [])
    if (body) upRes.emit('data', Buffer.from(body, 'utf8'))
    upRes.emit('end')
  })
}

test('single-pass + L1/L2 cache matches independent frozen baseline HTML and weak ETag byte-for-byte across matrix and pathological shells', () => {
  const sb = loadHtmlPipelineSandbox()
  const docs = [
    { name: 'standard', html: buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true }) },
    { name: 'apple-meta-adjacent-links', html: buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true }).replace('<meta name="apple-mobile-web-app-capable" content="no">\n', '<meta name="apple-mobile-web-app-capable" content="no"><link rel="icon" href="/x.ico">\n\n') },
    { name: 'no-viewport', html: buildRealisticDshHtml({ noViewport: true, withPickerScript: true }) },
    { name: 'no-head', html: buildRealisticDshHtml({ noHead: true }) },
    { name: 'unclosed-head', html: buildRealisticDshHtml({ unclosedHead: true }) },
    { name: 'dup-body-close', html: buildRealisticDshHtml({ duplicateBodyClose: true }) },
    { name: 'dup-html-close', html: buildRealisticDshHtml({ duplicateHtmlClose: true }) },
    { name: 'trailing-after-html', html: buildRealisticDshHtml({ trailingAfterHtml: true }) },
    { name: 'no-entry-script', html: buildRealisticDshHtml({ noEntryScript: true }) },
    { name: 'bad-boot-json', html: buildRealisticDshHtml({ rawBootGraph: '{not valid json' }) },
    { name: 'missing-boot-graph', html: buildRealisticDshHtml({ rawBootGraph: null }) },
    { name: 'existing-boot-shell', html: buildRealisticDshHtml({ existingBootShell: true }) },
    { name: 'no-spa-root', html: buildRealisticDshHtml({ noSpaRoot: true }) },
    { name: 'body-in-script-after-body', html: buildRealisticDshHtml({ bodyInScript: true }) },
    { name: 'comment-body-before-real-body', html: buildRealisticDshHtml({ commentBodyBeforeRealBody: true }) },
    { name: 'quoted-gt-in-body-attr', html: buildRealisticDshHtml({ bodyTag: '<body data-msg="a > b">' }) },
    { name: 'script-body-before-real-body', html: buildRealisticDshHtml({ scriptBodyBeforeRealBody: true }) },
    { name: 'boot-graph-contains-body', html: buildRealisticDshHtml({ bootCommit: '<body>' }) },
  ]
  const kinds = [undefined, 'phone', 'desktop']
  const langs = ['zh', 'en']
  const viaGateways = [true, false]
  const manifestHrefs = ['', '/pwa/manifest.json?handoff=tok_1234567890abcdef']
  const pathContexts = [
    { path: 'lan', edge: '', home: '' },
    { path: 'hosted', edge: 'edge-us-1', home: 'home-ap-2' },
  ]

  for (const doc of docs) {
    const buf = Buffer.from(doc.html, 'utf8')
    for (const kind of kinds) {
      for (const lang of langs) {
        for (const viaGateway of viaGateways) {
          const prepared = sb.prepareHtmlInjection(buf, kind, lang, viaGateway)
          for (const manifestHref of manifestHrefs) {
            for (const pathContext of pathContexts) {
              const ref = frozenReferencePipeline(DEFAULT_REF_CFG, doc.html, kind, lang, manifestHref, pathContext, viaGateway)
              const actualHtml = prepared.render(manifestHref, pathContext)
              const evalRes = prepared.needsPostValidation
                ? sb.evaluateInjectedHtml(actualHtml, prepared.pwaDigest)
                : { structureValid: prepared.structureValid, etag: prepared.etag }
              const label = `${doc.name} kind=${kind} lang=${lang} via=${viaGateway} handoff=${Boolean(manifestHref)} path=${pathContext.path}`
              assert.strictEqual(actualHtml, ref.html, `HTML mismatch: ${label}`)
              assert.strictEqual(evalRes.structureValid, ref.structureValid, `structureValid mismatch: ${label}`)
              assert.strictEqual(evalRes.etag, ref.etag, `ETag mismatch: ${label}`)
            }
          }
          const directActual = sb.injectHtml(doc.html, kind, lang, manifestHrefs[1], pathContexts[1], viaGateway)
          const directRef = frozenReferencePipeline(DEFAULT_REF_CFG, doc.html, kind, lang, manifestHrefs[1], pathContexts[1], viaGateway)
          assert.strictEqual(directActual, directRef.html, `injectHtml mismatch: ${doc.name} kind=${kind} lang=${lang} via=${viaGateway}`)
        }
      }
    }
  }

  // Explicit assertions for Issues 2 & 3 semantics
  const stdEtag = sb.prepareHtmlInjection(Buffer.from(buildRealisticDshHtml(), 'utf8'), 'phone', 'en', true).etag
  assert.ok(stdEtag)

  for (const weirdDoc of [
    buildRealisticDshHtml({ commentBodyBeforeRealBody: true }),
    buildRealisticDshHtml({ bodyTag: '<body data-msg="a > b">' }),
  ]) {
    const p = sb.prepareHtmlInjection(Buffer.from(weirdDoc, 'utf8'), 'phone', 'en', true)
    assert.strictEqual(p.needsPostValidation, true, 'ambiguous <body> boundary must fall back to post-validation')
    const ev = sb.evaluateInjectedHtml(p.render('', pathContexts[0]), p.pwaDigest)
    assert.notStrictEqual(ev.etag, stdEtag, 'ambiguous <body> boundary must not collide with standard page ETag')
  }

  // Script containing <body> before real <body>: LAN vs hosted must yield distinct ETags
  const scriptBeforeBody = buildRealisticDshHtml({ scriptBodyBeforeRealBody: true })
  const pScript = sb.prepareHtmlInjection(Buffer.from(scriptBeforeBody, 'utf8'), 'phone', 'en', true)
  assert.strictEqual(pScript.needsPostValidation, true)
  const evLan = sb.evaluateInjectedHtml(pScript.render('', pathContexts[0]), pScript.pwaDigest)
  const evHosted = sb.evaluateInjectedHtml(pScript.render('', pathContexts[1]), pScript.pwaDigest)
  assert.ok(evLan.etag && evHosted.etag, 'both LAN and hosted produce valid ETags when structure stays valid')
  assert.notStrictEqual(evLan.etag, evHosted.etag, 'script-injected boot shell must not share ETag across LAN and hosted')

  // Boot graph containing <body>: post-injection JSON is unparseable -> no ETag
  const graphWithBody = buildRealisticDshHtml({ bootCommit: '<body>' })
  const pGraph = sb.prepareHtmlInjection(Buffer.from(graphWithBody, 'utf8'), 'phone', 'en', true)
  assert.strictEqual(pGraph.needsPostValidation, true)
  const evGraph = sb.evaluateInjectedHtml(pGraph.render('', pathContexts[0]), pGraph.pwaDigest)
  assert.strictEqual(evGraph.structureValid, false)
  assert.strictEqual(evGraph.etag, null, 'corrupted post-injection boot graph must not emit ETag')
})

test('L1 pwaBootCache and L2 htmlInjectCache verify hit reuse, true LRU eviction (not FIFO), and explicit invalidation', () => {
  const sb = loadHtmlPipelineSandbox()

  // ---- L1: pwaBootCache ----
  sb.HOSTED_ROUTE_ID = 'l1-hit-route'
  const l1First = sb.getPwaBootEntry('en', true)
  const l1Second = sb.getPwaBootEntry('en', true)
  assert.strictEqual(l1Second, l1First, 'L1 repeated lookup must return the exact cached entry')

  sb.invalidateHtmlInjectCaches()
  assert.strictEqual(sb.pwaBootCache.size, 0, 'invalidateHtmlInjectCaches must clear L1')
  const l1AfterClear = sb.getPwaBootEntry('en', true)
  assert.notStrictEqual(l1AfterClear, l1First, 'L1 must rebuild entry after explicit invalidation')

  // Fill L1 to exact max (24), revisit oldest (0), insert 25th (24) -> evicts second-oldest (1), keeps oldest (0)
  sb.invalidateHtmlInjectCaches()
  const l1Entries = []
  const l1Keys = []
  for (let i = 0; i < sb.PWA_BOOT_CACHE_MAX; i++) {
    sb.HOSTED_ROUTE_ID = `route-${i}`
    const e = sb.getPwaBootEntry('en', true)
    l1Entries.push(e)
    l1Keys.push(e.key)
  }
  assert.strictEqual(sb.pwaBootCache.size, sb.PWA_BOOT_CACHE_MAX)

  // Touch oldest entry (index 0) to promote it to MRU
  sb.HOSTED_ROUTE_ID = 'route-0'
  assert.strictEqual(sb.getPwaBootEntry('en', true), l1Entries[0], 'revisiting oldest L1 entry must hit cache')

  // Insert 25th entry
  sb.HOSTED_ROUTE_ID = `route-${sb.PWA_BOOT_CACHE_MAX}`
  sb.getPwaBootEntry('en', true)
  assert.strictEqual(sb.pwaBootCache.size, sb.PWA_BOOT_CACHE_MAX)
  assert.strictEqual(sb.pwaBootCache.has(l1Keys[0]), true, 'L1 LRU must retain recently revisited oldest entry')
  assert.strictEqual(sb.pwaBootCache.has(l1Keys[1]), false, 'L1 LRU must evict second-oldest entry, not FIFO oldest')

  sb.HOSTED_ROUTE_ID = 'route-0'
  assert.strictEqual(sb.getPwaBootEntry('en', true), l1Entries[0], 'L1 revisited entry 0 must still be the same instance')
  sb.HOSTED_ROUTE_ID = 'route-1'
  assert.notStrictEqual(sb.getPwaBootEntry('en', true), l1Entries[1], 'L1 evicted entry 1 must be rebuilt')

  // ---- L2: htmlInjectCache ----
  sb.invalidateHtmlInjectCaches()
  sb.HOSTED_ROUTE_ID = 'route-stable'
  const hitDoc = Buffer.from(buildRealisticDshHtml({ rev: 'aaaaaaaa0001' }), 'utf8')
  const l2First = sb.prepareHtmlInjection(hitDoc, 'phone', 'en', true)
  const l2Second = sb.prepareHtmlInjection(hitDoc, 'phone', 'en', true)
  assert.strictEqual(l2Second, l2First, 'L2 repeated lookup must return the exact cached entry')
  assert.strictEqual(sb.htmlInjectCache.size, 1)

  sb.invalidateHtmlInjectCaches()
  assert.strictEqual(sb.htmlInjectCache.size, 0, 'invalidateHtmlInjectCaches must clear L2')
  const l2AfterClear = sb.prepareHtmlInjection(hitDoc, 'phone', 'en', true)
  assert.notStrictEqual(l2AfterClear, l2First, 'L2 must rebuild entry after explicit invalidation')

  // Fill L2 to exact max (24), revisit oldest (0), insert 25th (24) -> evicts second-oldest (1), keeps oldest (0)
  sb.invalidateHtmlInjectCaches()
  const l2Bufs = []
  const l2Entries = []
  for (let i = 0; i < sb.HTML_INJECT_CACHE_MAX; i++) {
    const buf = Buffer.from(buildRealisticDshHtml({ rev: `rev-${i.toString(16).padStart(8, '0')}` }), 'utf8')
    l2Bufs.push(buf)
    l2Entries.push(sb.prepareHtmlInjection(buf, 'phone', 'en', true))
  }
  assert.strictEqual(sb.htmlInjectCache.size, sb.HTML_INJECT_CACHE_MAX)
  const l2Keys = Array.from(sb.htmlInjectCache.keys())

  // Touch oldest entry (index 0) to promote it to MRU
  assert.strictEqual(sb.prepareHtmlInjection(l2Bufs[0], 'phone', 'en', true), l2Entries[0], 'revisiting oldest L2 entry must hit cache')

  // Insert 25th entry
  const buf25 = Buffer.from(buildRealisticDshHtml({ rev: 'rev-000000ff' }), 'utf8')
  sb.prepareHtmlInjection(buf25, 'phone', 'en', true)
  assert.strictEqual(sb.htmlInjectCache.size, sb.HTML_INJECT_CACHE_MAX)
  assert.strictEqual(sb.htmlInjectCache.has(l2Keys[0]), true, 'L2 LRU must retain recently revisited oldest entry')
  assert.strictEqual(sb.htmlInjectCache.has(l2Keys[1]), false, 'L2 LRU must evict second-oldest entry, not FIFO oldest')

  assert.strictEqual(sb.prepareHtmlInjection(l2Bufs[0], 'phone', 'en', true), l2Entries[0], 'L2 revisited entry 0 must still be the same instance')
  assert.notStrictEqual(sb.prepareHtmlInjection(l2Bufs[1], 'phone', 'en', true), l2Entries[1], 'L2 evicted entry 1 must be rebuilt')
})

test('L2 cache admission rejects sensitive/private/error/POST/non-launch/pathological HTML and preserves cross-path ETag isolation', async () => {
  const sb = loadHtmlPipelineSandbox({ includeSendUpstreamResponse: true })

  // 1. isUpstreamHtmlCacheable boundary checks
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 200, headers: {} }), true)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 200, headers: { 'cache-control': 'no-cache' } }), true)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 200, headers: { 'cache-control': 'private, no-store' } }), false)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 200, headers: { 'cache-control': 'PRIVATE="Set-Cookie"' } }), false)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 200, headers: { 'cache-control': 'no-store' } }), false)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 403, headers: { 'cache-control': 'no-store' } }), false)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'GET' }, { statusCode: 403, headers: {} }), false)
  assert.strictEqual(sb.isUpstreamHtmlCacheable({ method: 'POST' }, { statusCode: 200, headers: {} }), false)

  // 2. Sensitive responses through sendUpstreamResponse must NEVER enter L2
  const privateHtml = buildRealisticDshHtml({ sensitiveField: 'secret-private-200' })
  const rPriv = await invokeSendUpstreamResponse(sb, {
    method: 'GET',
    statusCode: 200,
    upHeaders: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store' },
    body: privateHtml,
  })
  assert.strictEqual(rPriv.statusCode, 200)
  assert.ok(rPriv.body.includes('secret-private-200'), 'private 200 response still renders normally')
  assert.strictEqual(sb.htmlInjectCache.size, 0, 'GET 200 private,no-store must not enter L2')

  const forbiddenHtml = buildRealisticDshHtml({ sensitiveField: 'secret-403-page' })
  const r403 = await invokeSendUpstreamResponse(sb, {
    method: 'GET',
    statusCode: 403,
    upHeaders: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    body: forbiddenHtml,
  })
  assert.strictEqual(r403.statusCode, 403)
  assert.ok(r403.body.includes('secret-403-page'))
  assert.strictEqual(sb.htmlInjectCache.size, 0, 'GET 403 no-store must not enter L2')

  const postHtml = buildRealisticDshHtml({ sensitiveField: 'secret-post-200' })
  const rPost = await invokeSendUpstreamResponse(sb, {
    method: 'POST',
    statusCode: 200,
    upHeaders: { 'content-type': 'text/html; charset=utf-8' },
    body: postHtml,
  })
  assert.strictEqual(rPost.statusCode, 200)
  assert.ok(rPost.body.includes('secret-post-200'))
  assert.strictEqual(sb.htmlInjectCache.size, 0, 'POST 200 must not enter L2')

  // 3. Non-launch and pathological GET 200 pages must NOT enter L2
  for (const nonCacheableHtml of [
    buildRealisticDshHtml({ noSpaRoot: true, sensitiveField: 'preview-secret' }),
    buildRealisticDshHtml({ noHead: true }),
    buildRealisticDshHtml({ rawBootGraph: '{bad json' }),
    buildRealisticDshHtml({ noEntryScript: true }),
    buildRealisticDshHtml({ commentBodyBeforeRealBody: true }),
    buildRealisticDshHtml({ bodyTag: '<body data-msg="a > b">' }),
    buildRealisticDshHtml({ scriptBodyBeforeRealBody: true }),
    buildRealisticDshHtml({ bootCommit: '<body>' }),
  ]) {
    await invokeSendUpstreamResponse(sb, { method: 'GET', statusCode: 200, body: nonCacheableHtml })
    assert.strictEqual(sb.htmlInjectCache.size, 0, 'non-launch or pathological HTML must not enter L2')
  }

  // 4. Cross-path ETag isolation on sendUpstreamResponse when script before <body> contains "<body>"
  const scriptBeforeBodyHtml = buildRealisticDshHtml({ scriptBodyBeforeRealBody: true })
  sb._pathContext = { path: 'lan', edge: '', home: '' }
  const rLan = await invokeSendUpstreamResponse(sb, {
    method: 'GET',
    headers: { 'accept-language': 'en-US', 'x-dsh-sw-revalidate': '1' },
    body: scriptBeforeBodyHtml,
  })
  assert.strictEqual(rLan.statusCode, 200)
  assert.ok(rLan.headers.etag, 'LAN response emits weak ETag')

  sb._pathContext = { path: 'hosted', edge: 'edge-us-1', home: 'home-ap-2' }
  const rHosted = await invokeSendUpstreamResponse(sb, {
    method: 'GET',
    headers: { 'accept-language': 'en-US', 'x-dsh-sw-revalidate': '1', 'if-none-match': rLan.headers.etag },
    body: scriptBeforeBodyHtml,
  })
  assert.strictEqual(rHosted.statusCode, 200, 'hosted request with LAN ETag must return 200, not bogus 304')
  assert.ok(rHosted.headers.etag && rHosted.headers.etag !== rLan.headers.etag, 'hosted response must emit a distinct ETag')
  assert.strictEqual(sb.htmlInjectCache.size, 0, 'pathological script-body page must not be cached in L2')

  // 5. Normal launch shell GET 200 DOES enter L2
  sb._pathContext = { path: 'lan', edge: '', home: '' }
  const normalHtml = buildRealisticDshHtml({ withAppleMeta: true, withIcons: true })
  const rNormal = await invokeSendUpstreamResponse(sb, {
    method: 'GET',
    headers: { 'accept-language': 'en-US' },
    body: normalHtml,
  })
  assert.strictEqual(rNormal.statusCode, 200)
  assert.ok(rNormal.headers.etag)
  assert.strictEqual(sb.htmlInjectCache.size, 1, 'normal GET 200 launch shell must enter L2')
})

test('E2E 304 short-circuit preserves headers, isolates per-device handoffs, bypasses HEAD, invalidates on config changes, and guards abnormal shells', async () => {
  let currentHtml = buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true })
  const upstream = http.createServer((req, res) => {
    const url = req.url || '/'
    if (url.includes('token=')) {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-x=v; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    if (!String(req.headers.cookie || '').includes('dsh-auth-x=')) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('401 Unauthorized')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Vary': 'Accept-Language',
      'X-Upstream-Marker': 'present',
    })
    if (req.method === 'HEAD') { res.end(); return }
    res.end(currentHtml)
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, upstream.address().port, {
    LAN_GATE_HOSTED_ENABLED: '1',
    LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${upstream.address().port}/?token=test-exchange-token`,
  })
  try {
    const port = await gw.ready
    const dev1 = await pairDevice(port)
    const dev2 = await pairDevice(port)
    const h1 = { ...REMOTE_HEADERS, accept: 'text/html', cookie: dev1.cookie, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1' }
    const h2 = { ...REMOTE_HEADERS, accept: 'text/html', cookie: dev2.cookie, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1' }

    // 1. Cold 200 for device 1 & warm 200 for device 2: same ETag, distinct handoff URLs
    const r1 = await request(port, { path: '/', headers: h1 })
    assert.strictEqual(r1.status, 200)
    assert.match(r1.headers.etag || '', /^W\/"[A-Za-z0-9_-]{32}"$/)
    const m1 = /<link rel="manifest" href="(\/pwa\/manifest\.json\?handoff=[^"]+)">/.exec(r1.body)
    assert.ok(m1, 'device 1 receives handoff manifestHref')

    const r2 = await request(port, { path: '/', headers: h2 })
    assert.strictEqual(r2.status, 200)
    assert.strictEqual(r2.headers.etag, r1.headers.etag, 'ETag is device-independent (strips manifest query)')
    const m2 = /<link rel="manifest" href="(\/pwa\/manifest\.json\?handoff=[^"]+)">/.exec(r2.body)
    assert.ok(m2, 'device 2 receives handoff manifestHref')
    assert.notStrictEqual(m1[1], m2[1], 'each device gets its own handoff token')

    // 2. Warm 304 short-circuit on GET: headers match cache-miss path
    const r304 = await request(port, { path: '/', headers: { ...h1, 'if-none-match': r1.headers.etag } })
    assert.strictEqual(r304.status, 304)
    assert.strictEqual(r304.body, '')
    assert.strictEqual(r304.headers.etag, r1.headers.etag)
    assert.strictEqual(r304.headers['cache-control'], 'no-store')
    assert.ok(String(r304.headers.vary || '').toLowerCase().includes('accept-language'), 'preserves upstream Vary')
    assert.ok(String(r304.headers.vary || '').toLowerCase().includes('accept-encoding'), 'appends Vary: Accept-Encoding')
    const setCookies = Array.isArray(r304.headers['set-cookie']) ? r304.headers['set-cookie'] : [r304.headers['set-cookie']].filter(Boolean)
    assert.ok(setCookies.some((c) => c.includes('dsh-auth-x=v')), 'preserves auth-exchange Set-Cookie on 304')

    const r304Dev2 = await request(port, {
      path: '/',
      headers: { ...h2, cookie: `${dev2.cookie}; dsh-auth-x=v`, 'if-none-match': r2.headers.etag },
    })
    assert.strictEqual(r304Dev2.status, 304)
    assert.strictEqual(r304Dev2.headers.etag, r1.headers.etag)

    // 2b. HEAD preserves original bypass behavior (no HTML injection, no gateway weak ETag, no 304 short-circuit)
    const rHead = await request(port, {
      method: 'HEAD',
      path: '/',
      headers: { ...h1, cookie: `${dev1.cookie}; dsh-auth-x=v`, 'if-none-match': r1.headers.etag },
    })
    assert.strictEqual(rHead.status, 200, 'HEAD must bypass HTML injection and 304 short-circuit')
    assert.strictEqual(rHead.body, '')
    assert.strictEqual(rHead.headers.etag, undefined, 'HEAD bypass must not emit gateway HTML weak ETag')
    assert.strictEqual(rHead.headers['x-upstream-marker'], 'present', 'HEAD preserves upstream response headers')

    // Verify 304 short-circuit skips issueInstallHandoff completely for a newly paired device
    const dev3 = await pairDevice(port)
    const stateBefore304 = JSON.parse(fs.readFileSync(path.join(gw.home, 'lan-gate-state.json'), 'utf8'))
    const handoffsBefore = Object.keys(stateBefore304.installHandoffs || {}).length
    const r304Dev3 = await request(port, {
      path: '/',
      headers: { ...REMOTE_HEADERS, accept: 'text/html', cookie: `${dev3.cookie}; dsh-auth-x=v`, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1', 'if-none-match': r1.headers.etag },
    })
    assert.strictEqual(r304Dev3.status, 304)
    const stateAfter304 = JSON.parse(fs.readFileSync(path.join(gw.home, 'lan-gate-state.json'), 'utf8'))
    const handoffsAfter = Object.keys(stateAfter304.installHandoffs || {}).length
    assert.strictEqual(handoffsAfter, handoffsBefore, '304 short-circuit must not mint a new install handoff')

    // 3. VAPID subject update invalidates caches immediately -> new ETag, old ETag gets 200 (never stale 304)
    const vapidUpdate = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:ops@example.com', source: 'oauth-auto' },
    })
    assert.strictEqual(vapidUpdate.status, 200)
    const afterVapid = await request(port, { path: '/', headers: { ...h1, 'if-none-match': r1.headers.etag } })
    assert.strictEqual(afterVapid.status, 200, 'old ETag must not get 304 after VAPID subject status change')
    assert.notStrictEqual(afterVapid.headers.etag, r1.headers.etag, 'VAPID change produces a new ETag')

    // New ETag now hits 304
    const afterVapid304 = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterVapid.headers.etag } })
    assert.strictEqual(afterVapid304.status, 304)

    // 4. Hosted config update invalidates caches immediately -> new ETag, old ETag gets 200
    const hostedUpdate = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'route-cache-test',
        fqdn: 'cache-test.example.com',
        statusUrl: 'https://status.example.com',
        stunServers: ['stun:stun.example.com:3478'],
      },
    })
    assert.strictEqual(hostedUpdate.status, 200)
    const afterHosted = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterVapid.headers.etag } })
    assert.strictEqual(afterHosted.status, 200, 'old ETag must not get 304 after hosted config change')
    assert.notStrictEqual(afterHosted.headers.etag, afterVapid.headers.etag, 'hosted config change produces a new ETag')

    // Clearing hosted config invalidates caches again
    const hostedClear = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { clear: true },
    })
    assert.strictEqual(hostedClear.status, 200)
    const afterClear = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterHosted.headers.etag } })
    assert.strictEqual(afterClear.status, 200, 'old ETag must not get 304 after hosted config clear')
    assert.strictEqual(afterClear.headers.etag, afterVapid.headers.etag, 'clearing hosted config restores previous ETag')

    // 5. Issue 2 E2E: <!-- <body> --> or <body data-msg="a > b"> must NOT return bogus 304 for standard page ETag
    currentHtml = buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true, commentBodyBeforeRealBody: true })
    const rCommentBody = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterClear.headers.etag } })
    assert.strictEqual(rCommentBody.status, 200, '<!-- <body> --> before real <body> must not return bogus 304')
    assert.notStrictEqual(rCommentBody.headers.etag, afterClear.headers.etag)

    currentHtml = buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true, bodyTag: '<body data-msg="a > b">' })
    const rQuotedAttrBody = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterClear.headers.etag } })
    assert.strictEqual(rQuotedAttrBody.status, 200, '<body data-msg="a > b"> must not return bogus 304')
    assert.notStrictEqual(rQuotedAttrBody.headers.etag, afterClear.headers.etag)

    // 6. Issue 3 E2E: boot graph containing <body> -> corrupted post-injection JSON -> no ETag, never 304
    currentHtml = buildRealisticDshHtml({ bootCommit: '<body>' })
    const rCorruptGraph = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterClear.headers.etag } })
    assert.strictEqual(rCorruptGraph.status, 200)
    assert.strictEqual(rCorruptGraph.headers.etag, undefined, 'boot graph corrupted by <body> injection must not emit ETag')

    // 7. Malformed upstream HTML degrades gracefully: no ETag, never 304
    currentHtml = buildRealisticDshHtml({ noHead: true })
    const malformed = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterClear.headers.etag } })
    assert.strictEqual(malformed.status, 200)
    assert.strictEqual(malformed.headers.etag, undefined, 'malformed HTML must not emit ETag')
  } finally {
    await stopAll(upstream, gw.child)
  }
})
