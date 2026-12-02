/** Raised when the user cancels an interactive TTY prompt via Ctrl-C. */
export class PromptAbortedError extends Error {
    constructor() {
        super('Prompt aborted by user');
        this.name = 'PromptAbortedError';
    }
}
export function shouldUseColor(out, env = process.env) {
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== '')
        return false;
    if (env.FORCE_COLOR === '0')
        return false;
    if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '')
        return true;
    if (env.TERM === 'dumb')
        return false;
    return out?.isTTY === true;
}
function wrapAnsi(enabled, open, close) {
    if (!enabled)
        return (text) => text;
    return (text) => `${open}${text}${close}`;
}
export function createCliTheme(out, env = process.env) {
    const enabled = shouldUseColor(out, env);
    return {
        enabled,
        bold: wrapAnsi(enabled, '\x1b[1m', '\x1b[22m'),
        dim: wrapAnsi(enabled, '\x1b[2m', '\x1b[22m'),
        cyan: wrapAnsi(enabled, '\x1b[36m', '\x1b[39m'),
        green: wrapAnsi(enabled, '\x1b[32m', '\x1b[39m'),
        yellow: wrapAnsi(enabled, '\x1b[33m', '\x1b[39m'),
        red: wrapAnsi(enabled, '\x1b[31m', '\x1b[39m'),
        underline: wrapAnsi(enabled, '\x1b[4m', '\x1b[24m'),
        inverse: wrapAnsi(enabled, '\x1b[7m', '\x1b[27m'),
    };
}
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/gu;
export function stripAnsi(text) {
    return text.replace(ANSI_ESCAPE_RE, '');
}
function isWideCodePoint(cp) {
    if (cp < 0x1100)
        return false;
    return ((cp >= 0x1100 && cp <= 0x115f)
        || cp === 0x2329
        || cp === 0x232a
        || (cp >= 0x2e80 && cp <= 0x303e)
        || (cp >= 0x3040 && cp <= 0x3247)
        || (cp >= 0x3250 && cp <= 0x4dbf)
        || (cp >= 0x4e00 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3)
        || (cp >= 0xf900 && cp <= 0xfaff)
        || (cp >= 0xfe10 && cp <= 0xfe19)
        || (cp >= 0xfe30 && cp <= 0xfe6b)
        || (cp >= 0xff01 && cp <= 0xff60)
        || (cp >= 0xffe0 && cp <= 0xffe6)
        || (cp >= 0x1f300 && cp <= 0x1f9ff)
        || (cp >= 0x20000 && cp <= 0x3fffd));
}
export function displayWidth(text) {
    const plain = stripAnsi(text);
    let width = 0;
    for (const ch of plain) {
        const cp = ch.codePointAt(0);
        if (cp === undefined)
            continue;
        if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0))
            continue;
        width += isWideCodePoint(cp) ? 2 : 1;
    }
    return width;
}
function padRightDisplay(text, targetWidth) {
    const pad = Math.max(0, targetWidth - displayWidth(text));
    return `${text}${' '.repeat(pad)}`;
}
function borderColorOf(theme, tone) {
    switch (tone) {
        case 'ok': return theme.green;
        case 'warn': return theme.yellow;
        case 'err': return theme.red;
        default: return theme.cyan;
    }
}
export function renderBox(theme, title, lines, tone = 'brand') {
    const border = borderColorOf(theme, tone);
    const titleText = title === undefined || title === '' ? '' : ` ${title} `;
    const titleWidth = titleText === '' ? 0 : displayWidth(titleText) + 2;
    const contentWidth = Math.max(24, titleWidth, ...lines.map((line) => displayWidth(line)));
    const top = titleText === ''
        ? `╭${'─'.repeat(contentWidth + 2)}╮`
        : `╭─${titleText}${'─'.repeat(Math.max(1, contentWidth + 1 - displayWidth(titleText)))}╮`;
    const bottom = `╰${'─'.repeat(contentWidth + 2)}╯`;
    const out = [border(top)];
    for (const line of lines) {
        out.push(`${border('│')} ${padRightDisplay(line, contentWidth)} ${border('│')}`);
    }
    out.push(border(bottom));
    return out.join('\n');
}
export function renderBanner(theme, name, version, subtitle) {
    const ver = version !== '' && version !== 'unknown' ? `v${version}` : '';
    const head = `${theme.cyan('◆')}  ${theme.bold(name)}${ver === '' ? '' : `  ${theme.dim(ver)}`}`;
    const body = subtitle === '' ? [head] : [head, theme.dim(subtitle)];
    return renderBox(theme, undefined, body, 'brand');
}
export function renderStepHeader(theme, title) {
    const width = displayWidth(title);
    const trail = '─'.repeat(Math.max(4, 56 - width));
    return `\n${theme.cyan('┌─')} ${theme.bold(title)} ${theme.dim(trail)}`;
}
export function formatLatency(theme, rttMs, unavailableLabel) {
    if (rttMs === null)
        return theme.dim(unavailableLabel);
    const text = `${rttMs} ms`;
    if (rttMs < 80)
        return theme.green(text);
    if (rttMs <= 200)
        return theme.yellow(text);
    return theme.red(text);
}
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export function createSpinner(out, theme, initialText) {
    const animated = theme.enabled && out.isTTY === true;
    let text = initialText;
    let frame = 0;
    let stopped = false;
    let timer;
    const renderFrame = () => {
        const glyph = theme.cyan(SPINNER_FRAMES[frame % SPINNER_FRAMES.length] ?? '⠋');
        out.write(`\r\x1b[2K${glyph} ${text}`);
    };
    if (animated) {
        out.write('\x1b[?25l');
        renderFrame();
        timer = setInterval(() => {
            if (stopped)
                return;
            frame += 1;
            renderFrame();
        }, 90);
        timer.unref();
    }
    else {
        out.write(`${initialText}\n`);
    }
    const finish = (symbol, finalText) => {
        if (stopped)
            return;
        stopped = true;
        if (timer !== undefined)
            clearInterval(timer);
        if (animated) {
            out.write('\r\x1b[2K\x1b[?25h');
            if (finalText !== undefined)
                out.write(`${symbol} ${finalText}\n`);
        }
        else if (finalText !== undefined) {
            out.write(`${symbol} ${finalText}\n`);
        }
    };
    return {
        update(nextText) {
            if (stopped)
                return;
            text = nextText;
            if (animated)
                renderFrame();
        },
        succeed(finalText) {
            finish(theme.green('✓'), finalText);
        },
        fail(finalText) {
            finish(theme.red('✗'), finalText);
        },
        stop(clear = true) {
            if (stopped)
                return;
            stopped = true;
            if (timer !== undefined)
                clearInterval(timer);
            if (animated) {
                out.write(clear ? '\r\x1b[2K\x1b[?25h' : '\n\x1b[?25h');
            }
        },
    };
}
export function isExplicitLangOption(langFlag, env = process.env) {
    const flag = langFlag?.trim().toLowerCase();
    if (flag === 'zh' || flag === 'en')
        return true;
    const envLang = env.ZEN_REMOTE_LANG?.trim().toLowerCase();
    return envLang === 'zh' || envLang === 'en';
}
export function langLabel(lang) {
    return lang === 'zh' ? '简体中文 (Chinese)' : 'English';
}
//# sourceMappingURL=ui.js.map