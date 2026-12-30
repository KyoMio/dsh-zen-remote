'use strict'

const COPY = {
  zh: {
    pairH1: '设备配对',
    pairSub: '请在电脑端 DeepSeek Harness「插件」页的 Zen Remote 中生成配对码，或通过网关控制台的一次性二维码直接登录',
    pairCodeLabel: '配对码',
    pairCode: '输入 8 位配对码',
    pairNameLabel: '设备名（可选）',
    pairName: '如：我的手机',
    pairGo: '确认连接',
    pairLoadHint: '首次加载需耐心等待，后续加载将会更快',
    errRate: '尝试次数过多，请 15 分钟后再试',
    errCode: '配对码不正确或已过期',
    errCodeLen: '请输入完整的 8 位配对码',
    errRoleDesktop: '该配对码仅适用于桌面应用端，请在服务端重新生成 Web 应用端配对码。',
    errRoleWeb: '该配对码仅适用于 Web 应用端，请在服务端重新生成桌面应用端配对码。',
    errNet: '网络错误，请重试',
    rateH1: '请求过于频繁',
    rateBody: '已超过每分钟 {n} 次的限制，请稍候。',
    deviceFallback: '设备 ',
    adminTitle: 'Zen Remote · 管理',
    adminH1: '网关管理',
    adminMoved: '管理功能已移到 DeepSeek Harness「插件」页里 dsh-zen-remote 的设置页。',
    turnEnd: 'Zen Remote 任务完成',
    tapH1: '需要再点一次',
    tapBody: '从外部应用打开的链接还没登录这个浏览器。点下面的站内链接一次即可进入。',
    tapOpen: '打开 Zen Remote',
    hostedWaitH1: '等待桌面端确认',
    hostedWaitBody: '请在电脑端 DeepSeek Harness 设置里批准本次登录，本页面会自动跳转。',
    hostedRejectedH1: '登录已拒绝',
    hostedRejectedBody: '桌面端拒绝了本次访问请求。',
    hostedBadH1: '链接无效或已过期',
    hostedBadBody: '请重新生成二维码或访问链接后再试。',
    webviewEscH1: '请改用系统浏览器打开',
    webviewEscBody: '当前页面在应用内浏览器中打开，登录或安装可能无法完成。请点右上角「···」→「在默认浏览器中打开」（Safari / Chrome），或复制下方链接到系统浏览器打开。',
    webviewEscCopy: '复制链接',
    webviewEscCopied: '已复制',
    webviewEscCopyHint: '如果无法自动复制，请长按上方链接手动复制：'
  },
  en: {
    pairH1: 'Device Pairing',
    pairSub: 'Generate a pairing code in Zen Remote on the DeepSeek Harness Plugins page, or use a one-time QR login link from the gateway console',
    pairCodeLabel: 'Pairing code',
    pairCode: 'Enter 8-character code',
    pairNameLabel: 'Device name (optional)',
    pairName: 'e.g. My phone',
    pairGo: 'Connect',
    pairLoadHint: 'First load may take a moment. Subsequent visits will be much faster.',
    errRate: 'Too many attempts, please try again in 15 minutes',
    errCode: 'Incorrect or expired pairing code',
    errCodeLen: 'Please enter the full 8-character pairing code',
    errRoleDesktop: 'This pairing code is reserved for desktop clients. Please generate a new web pairing code on the server.',
    errRoleWeb: 'This pairing code is reserved for the web app. Please generate a new desktop-client pairing code on the server.',
    errNet: 'Network error, please retry',
    rateH1: 'Too Many Requests',
    rateBody: 'Exceeded the limit of {n} requests per minute. Please slow down.',
    deviceFallback: 'Device ',
    adminTitle: 'Zen Remote · Admin',
    adminH1: 'Gateway Admin',
    adminMoved: 'Gateway administration has moved to the dsh-zen-remote settings page in the DeepSeek Harness Plugins page.',
    turnEnd: 'Zen Remote task finished',
    tapH1: 'Tap once to continue',
    tapBody: 'A link opened from another app has not logged this browser in yet. Tap the in-page link below once to enter.',
    tapOpen: 'Open Zen Remote',
    hostedWaitH1: 'Waiting for desktop approval',
    hostedWaitBody: 'Approve this sign-in in DeepSeek Harness on your computer. This page will continue automatically.',
    hostedRejectedH1: 'Sign-in rejected',
    hostedRejectedBody: 'The desktop host rejected this access request.',
    hostedBadH1: 'Invalid or expired link',
    hostedBadBody: 'Please generate a new QR code or link and try again.',
    webviewEscH1: 'Open in your system browser',
    webviewEscBody: 'This link opened inside an in-app browser, where sign-in or installation may not complete. Tap ··· at the top right and choose “Open in Browser” (Safari / Chrome), or copy the link below into your system browser.',
    webviewEscCopy: 'Copy link',
    webviewEscCopied: 'Copied',
    webviewEscCopyHint: 'If copying fails, long-press the link above to copy it manually:'
  }
}

function copyOf(lang) {
  return COPY[lang] || COPY.zh
}

function copyScript(lang) {
  return 'var C=' + JSON.stringify(copyOf(lang)).replace(/</g, '\\u003c') + ';'
}

var IN_APP_WEBVIEW_UA_RE = /MicroMessenger|QQ\/|Qzone|Lark|Feishu|DingTalk|Xiaohongshu|XiaoHongShu|xhslink|discover\/|\bxhs\b|FBAN|FBAV|Instagram|Line\/|BytedanceWebview|aweme|Douyin|Weibo|\bwv\b/i
function isInAppWebViewUA(ua) {
  return IN_APP_WEBVIEW_UA_RE.test(String(ua || ''))
}

function prefersJsonResponse(req) {
  var mode = String((req && req.headers && req.headers['sec-fetch-mode']) || '').trim().toLowerCase()
  if (mode === 'navigate') return false
  var accept = String((req && req.headers && req.headers.accept) || '').trim().toLowerCase()
  if (accept === '') return false
  var first = accept.split(',')[0].split(';')[0].trim()
  if (first === 'application/json' || /\+json$/.test(first)) return true
  if (accept.indexOf('text/html') >= 0) return false
  return accept.indexOf('application/json') >= 0
}

function validAuthority(raw) {
  var host = String(raw || '').split(',')[0].trim()
  if (host === '' || host !== host.trim()) return ''
  if (host.charAt(0) === '[') {
    var end = host.indexOf(']')
    if (end < 0) return ''
    var after = host.slice(end + 1)
    if (after !== '' && !/^:\d{1,5}$/.test(after)) return ''
    var v6 = host.slice(1, end)
    if (!/^[0-9a-fA-F:.]+$/.test(v6)) return ''
    return host
  }
  var m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(host)
  if (!m) return ''
  if (m[1].length > 253 || m[1].indexOf('..') >= 0) return ''
  if (m[2] !== undefined) {
    var port = Number(m[2])
    if (port < 1 || port > 65535) return ''
  }
  return host
}

var LOGO_ROUTE_LIGHT = '/lan-gate/logo.svg'
var LOGO_ROUTE_DARK = '/lan-gate/logo-dark.svg'
var ZEN_LOGO_SVG_LIGHT = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-labelledby="title"><title id="title">Zen Remote</title><path fill="#1B2028" d="M74 35 H182 L236 128 L218 159 H127 L181 66 H56 Z"/><path fill="#3D5CFF" d="M182 221 H74 L20 128 L38 97 H129 L75 190 H200 Z"/></svg>'
var ZEN_LOGO_SVG_DARK = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256" role="img" aria-labelledby="title"><title id="title">Zen Remote</title><path fill="#F0F4FA" d="M74 35 H182 L236 128 L218 159 H127 L181 66 H56 Z"/><path fill="#5C7BFF" d="M182 221 H74 L20 128 L38 97 H129 L75 190 H200 Z"/></svg>'
var LOGO_ROUTES = {}
LOGO_ROUTES[LOGO_ROUTE_LIGHT] = ZEN_LOGO_SVG_LIGHT
LOGO_ROUTES[LOGO_ROUTE_DARK] = ZEN_LOGO_SVG_DARK

var WEBVIEW_ESCAPE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

function logoHtml() {
  return '<picture class="logo"><source media="(prefers-color-scheme: dark)" srcset="' + LOGO_ROUTE_DARK + '"><img src="' + LOGO_ROUTE_LIGHT + '" alt="Zen Remote" width="52" height="52" onerror="this.parentNode.classList.add(\'logo-text\');this.remove()"></picture>'
}

function gatePage(lang, title, body) {
  var themeColors = '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f7f8fa"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151517">'
  var css = '*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}'
    + 'html,body{margin:0;padding:0}'
    + ':root{--bg:#f7f8fa;--card:#ffffff;--cb:#0000000a;--t1:#0f1115;--t2:#61666b;--t3:#81858c;--btn:#0f1115;--btn-t:#ffffff;--btn-h:#43454a;--btn-d:#ebeef2;--ib:#0000001a;--fc:#4176e6;--fg:rgba(65,118,230,.16);--err:#ec1313;--sh:0 12px 40px rgba(15,17,21,.08)}'
    + '@media (prefers-color-scheme:dark){:root{--bg:#151517;--card:#2c2c2e;--cb:#ffffff0f;--t1:#f9fafb;--t2:#cfd3d6;--t3:#adb2b8;--btn:#f9fafb;--btn-t:#0f1115;--btn-h:#ebeef2;--btn-d:#43454a;--ib:#ffffff1f;--fc:#7aaaff;--fg:rgba(122,170,255,.14);--err:#f25a5a;--sh:none}}'
    + 'body{min-height:100dvh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,"system-ui","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;background:var(--bg);color:var(--t1);padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(20px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));-webkit-text-size-adjust:100%;text-size-adjust:100%}'
    + '.card{width:100%;max-width:400px;margin:0 auto;padding:40px 28px 32px;border:1px solid var(--cb);border-radius:24px;background:var(--card);text-align:center;box-shadow:var(--sh)}'
    + '.logo{width:52px;height:52px;margin:0 auto 18px;display:flex;align-items:center;justify-content:center}'
    + '.logo img{width:52px;height:52px;display:block}'
    + '.logo-text::after{content:"Zen Remote";font-size:18px;font-weight:700;color:var(--t1);letter-spacing:.4px}'
    + 'h1{font-size:21px;font-weight:700;margin:0 0 8px}'
    + '.sub{font-size:14px;line-height:1.6;color:var(--t2);margin:0 0 20px}'
    + 'p{font-size:14px;line-height:1.8;color:var(--t2);margin:10px 0}'
    + '.field{margin:12px 0 0;text-align:left}'
    + '.field label{display:block;font-size:13px;font-weight:600;color:var(--t2);margin:0 0 6px;text-align:left}'
    + 'input{width:100%;padding:13px 14px;margin:0;font-size:16px;border:1px solid var(--ib);border-radius:12px;background:var(--card);color:var(--t1);text-align:left}'
    + 'input:focus{outline:none;border-color:var(--fc);box-shadow:0 0 0 3px var(--fg)}'
    + 'input#code{font-family:ui-monospace,Consolas,monospace;font-size:22px;letter-spacing:6px;text-transform:uppercase;text-align:center}'
    + 'input#code::placeholder{font-family:-apple-system,"system-ui","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:15px;letter-spacing:0;text-transform:none;color:var(--t3)}'
    + 'input#code:placeholder-shown{font-family:-apple-system,"system-ui","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:15px;letter-spacing:0;text-transform:none}'
    + 'input.url{font-family:ui-monospace,Consolas,monospace;font-size:12px;text-align:left;letter-spacing:0;text-transform:none;margin:6px 0;padding:10px 12px;word-break:break-all}'
    + '.btn{display:block;width:100%;margin-top:16px;padding:13px 30px;font-size:15px;font-weight:600;border:none;border-radius:12px;background:var(--btn);color:var(--btn-t);cursor:pointer;text-align:center;text-decoration:none;touch-action:manipulation;user-select:none}'
    + '.btn:hover{background:var(--btn-h)}'
    + '.btn:disabled{background:var(--btn-d);color:var(--t3);cursor:default}'
    + '.hint{font-size:12px;line-height:1.55;color:var(--t3);margin:8px 0 0}'
    + '.bad{color:var(--err);min-height:1.5em}'
  return '<!doctype html><html lang="' + (lang === 'zh' ? 'zh-CN' : 'en') + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/pwa/icons/icon.svg" type="image/svg+xml">' + themeColors + '<title>' + title + '</title><style>' + css + '</style></head><body><div class="card">' + body + '</div></body></html>'
}

function createPages(ctx) {
  function absoluteRequestUrl(req, client) {
    var trusted = Boolean(client && client.trusted)
    var host = ''
    var proto = ''
    if (trusted) {
      host = validAuthority(req.headers['x-forwarded-host'])
      var xfp = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
      if (xfp === 'https' || xfp === 'http') proto = xfp
    }
    if (!host) host = validAuthority(req.headers[':authority'] || req.headers.host)
    var reqUrl = String(req.url || '/')
    if (!host) {
      if (client && client.hosted) {
        var base = ctx.hostedUrlBase()
        if (base) {
          try {
            var u = new URL(base)
            if (reqUrl.charAt(0) !== '/') reqUrl = '/' + reqUrl
            return u.origin + reqUrl
          } catch (e) {}
        }
      }
      return reqUrl
    }
    if (!proto) {
      if ((client && (client.https === true || client.hosted)) || (req.socket && req.socket.encrypted)) proto = 'https'
      else proto = 'http'
    }
    return proto + '://' + host + reqUrl
  }

  function webViewEscapePage(lang, url) {
    var C = copyOf(lang)
    var script = copyScript(lang) +
      'var u=document.getElementById("esc-url"),b=document.getElementById("esc-copy");' +
      'try{var loc=window.location&&window.location.href;if(loc)u.value=loc}catch(e){}' +
      'function done(ok){b.textContent=ok?C.webviewEscCopied:C.webviewEscCopy;try{u.focus();u.select();u.setSelectionRange(0,u.value.length)}catch(e){}setTimeout(function(){b.textContent=C.webviewEscCopy},2000)}' +
      'function fallback(){try{u.focus();u.select();u.setSelectionRange(0,u.value.length);var ok=document.execCommand&&document.execCommand("copy");done(Boolean(ok))}catch(e){done(false)}}' +
      'b.addEventListener("click",function(){var v=u.value;if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(v).then(function(){done(true)}).catch(fallback)}else{fallback()}});'
    return gatePage(lang, C.webviewEscH1 + ' · Zen Remote',
      logoHtml() + '<h1>' + C.webviewEscH1 + '</h1><p class="sub">' + C.webviewEscBody + '</p>' +
      '<input id="esc-url" class="url" readonly value="' + ctx.esc(url) + '">' +
      '<button class="btn" id="esc-copy">' + C.webviewEscCopy + '</button>' +
      '<p class="hint">' + C.webviewEscCopyHint + '</p>' +
      '<script>' + script + '</script>')
  }

  function sendWebViewEscapePage(req, res, client) {
    ctx.sendHtml(req, res, 200, webViewEscapePage(ctx.langOf(req), absoluteRequestUrl(req, client)), {
      'Cache-Control': 'no-store',
      'Content-Security-Policy': WEBVIEW_ESCAPE_CSP,
      'Referrer-Policy': 'no-referrer'
    })
  }

  function pairingPage(lang) {
    var C = copyOf(lang)
    return gatePage(lang, C.pairH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.pairH1 + '</h1><p class="sub">' + C.pairSub + '</p>' +
      '<div class="field"><label for="code">' + C.pairCodeLabel + '</label><input id="code" maxlength="8" autocomplete="one-time-code" inputmode="text" autocapitalize="characters" spellcheck="false" placeholder="' + C.pairCode + '"></div>' +
      '<div class="field"><label for="name">' + C.pairNameLabel + '</label><input id="name" maxlength="40" placeholder="' + C.pairName + '"></div>' +
      '<button class="btn" id="go">' + C.pairGo + '</button><p class="bad" id="err"></p>' +
      '<script>' + copyScript(lang) + 'var ci=document.getElementById("code"),err=document.getElementById("err");function norm(s){return String(s||"").toUpperCase().replace(/[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/g,"").slice(0,8)}ci.addEventListener("input",function(){var v=norm(this.value);if(this.value!==v)this.value=v;if(err.textContent)err.textContent=""});document.getElementById("go").addEventListener("click",function(){var v=norm(ci.value);if(ci.value!==v)ci.value=v;if(v.length!==8){err.textContent=C.errCodeLen;try{ci.focus()}catch(e){}return}err.textContent="";var b=this;b.disabled=true;fetch("/lan-gate/pair/claim",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({code:v,name:document.getElementById("name").value})}).then(function(r){return r.json().then(function(j){return{s:r.status,j:j}})}).then(function(r){if(r.j&&r.j.ok){location.replace("/");return}b.disabled=false;err.textContent=r.s===429?C.errRate:((r.j&&r.j.reason==="role-mismatch"&&r.j.message)?r.j.message:C.errCode)}).catch(function(){b.disabled=false;err.textContent=C.errNet})});</script>')
  }

  function rateLimitPage(lang) {
    var C = copyOf(lang)
    return gatePage(lang, C.rateH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.rateH1 + '</h1><p class="bad">' + C.rateBody.replace('{n}', ctx.rateLimitPerMin) + '</p>')
  }

  function tapThroughPage(lang, target) {
    var C = copyOf(lang)
    return gatePage(lang, C.tapH1 + ' · Zen Remote', logoHtml() + '<h1>' + C.tapH1 + '</h1><p class="sub">' + C.tapBody + '</p><a class="btn" data-dsh-tap-through="1" href="' + ctx.esc(ctx.safeRedirectTarget(target)) + '">' + C.tapOpen + '</a>')
  }

  function adminPage(lang) {
    var C = copyOf(lang)
    return gatePage(lang, C.adminTitle, logoHtml() + '<h1>' + C.adminH1 + '</h1><p class="sub">' + C.adminMoved + '</p>')
  }

  function serveLogo(req, res, pathname) {
    var svg = Object.prototype.hasOwnProperty.call(LOGO_ROUTES, pathname) ? LOGO_ROUTES[pathname] : undefined
    if (svg === undefined) return false
    if (req.method !== 'GET' && req.method !== 'HEAD') { ctx.json(req, res, 405, { ok: false }); return true }
    var body = Buffer.from(svg, 'utf8')
    var headers = {
      'Content-Type': 'image/svg+xml',
      'Content-Length': String(body.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=300',
      'Content-Security-Policy': "default-src 'none'"
    }
    res.writeHead(200, ctx.sanitizeOutHeaders(req, headers))
    if (req.method === 'HEAD') res.end()
    else res.end(body)
    return true
  }

  return {
    absoluteRequestUrl,
    webViewEscapePage,
    sendWebViewEscapePage,
    pairingPage,
    rateLimitPage,
    tapThroughPage,
    adminPage,
    serveLogo,
  }
}

module.exports = {
  COPY,
  copyOf,
  copyScript,
  isInAppWebViewUA,
  prefersJsonResponse,
  validAuthority,
  logoHtml,
  gatePage,
  createPages,
}
