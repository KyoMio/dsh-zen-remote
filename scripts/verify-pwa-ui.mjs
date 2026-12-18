#!/usr/bin/env node
// Contract guardrail L2: boot an isolated real DSH with a zero-token fixture,
// then verify phone, standalone PWA, and desktop UI geometry and interaction
// through Playwright. Any failed gate exits non-zero.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_DSH_CANDIDATES = [
  join(homedir(), '.local', 'bin', 'dsh'),
  '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
];
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const PARENT_SESSION_TITLE = 'PWA UI 契约父会话';
const CHILD_SESSION_TITLE = 'PWA UI 子代理会话';
const FIXTURE_JOB_LABEL = 'pwa-ui fixture background task';
const PARENT_SESSION_ID = 'pwa-ui-parent';
const CHILD_SESSION_ID = 'pwa-ui-child';
const HOME_BUTTONS = '[data-mobile-nav="home-install"], [data-mobile-nav="home-settings"]';

const results = [];
const cleanupTasks = [];
let cleanupPromise = null;

function redactSecrets(text) {
  return String(text).replace(/([?&]?token=)[^&\s'"`]+/g, '$1<redacted>');
}

function parseCliArgs(argv) {
  let shotsDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--shots-dir') {
      const next = argv[i + 1];
      if (next === undefined || next === '') throw new Error('--shots-dir requires a directory');
      shotsDir = resolve(process.cwd(), next);
      i += 1;
    } else if (arg.startsWith('--shots-dir=')) {
      const value = arg.slice('--shots-dir='.length);
      if (value === '') throw new Error('--shots-dir requires a directory');
      shotsDir = resolve(process.cwd(), value);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-pwa-ui.mjs [--shots-dir <dir>]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { shotsDir };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  const suffix = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}${suffix}`);
}

function loadPlaywright() {
  const tried = [];
  const attempt = (baseDir, spec) => {
    try {
      const req = createRequire(join(baseDir, 'loader.cjs'));
      const mod = req(spec);
      const pw = mod?.chromium ? mod : mod?.default?.chromium ? mod.default : null;
      if (pw !== null) return pw;
      tried.push(`${spec} from ${baseDir}: module has no chromium export`);
    } catch (error) {
      tried.push(`${spec} from ${baseDir}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    }
    return null;
  };

  const envSpec = process.env.PLAYWRIGHT_MODULE;
  if (typeof envSpec === 'string' && envSpec.trim() !== '') {
    const spec = envSpec.trim();
    const absolute = spec.startsWith('/') || spec.startsWith('.') ? resolve(process.cwd(), spec) : spec;
    if (spec.startsWith('/') || spec.startsWith('.')) {
      const baseDir = existsSync(absolute) && !existsSync(join(absolute, 'package.json'))
        ? dirname(absolute)
        : absolute;
      const loaded = attempt(baseDir, absolute);
      if (loaded !== null) return loaded;
    } else {
      const loaded = attempt(process.cwd(), spec);
      if (loaded !== null) return loaded;
    }
  }

  const localPackage = join(REPO_ROOT, 'package.json');
  if (existsSync(localPackage)) {
    for (const pkg of ['playwright', 'playwright-core']) {
      const loaded = attempt(REPO_ROOT, pkg);
      if (loaded !== null) return loaded;
    }
  }
  const detail = tried.length > 0 ? `\nTried:\n- ${tried.join('\n- ')}` : '';
  throw new Error(
    'verify-pwa-ui requires Playwright. Install it (for example: pnpm add -D playwright && pnpm exec playwright install chromium) or set PLAYWRIGHT_MODULE to a Playwright module directory.'
    + detail,
  );
}

function resolveDshBinary() {
  const candidates = [];
  if (typeof process.env.DSH_BIN === 'string' && process.env.DSH_BIN.trim() !== '') candidates.push(process.env.DSH_BIN.trim());
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir !== '') candidates.push(join(dir, 'dsh'));
  }
  candidates.push(...DEFAULT_DSH_CANDIDATES);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('verify-pwa-ui: local DSH CLI was not found. Install DeepSeek Harness or set DSH_BIN.');
}

async function allocateLocalPorts(count) {
  const servers = [];
  const ports = [];
  try {
    while (ports.length < count) {
      const server = net.createServer();
      await new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolvePromise);
      });
      const port = server.address().port;
      servers.push(server);
      if (port !== 3080 && port !== 3088 && !ports.includes(port)) ports.push(port);
    }
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolvePromise) => server.close(resolvePromise))));
  }
  return ports;
}

function projectKey(cwd) {
  let readable = '';
  let separatorRun = false;
  for (const ch of cwd) {
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /[A-Za-z0-9._-]/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

function encodeSegment(raw) {
  return raw.replace(/[^A-Za-z0-9._-]/g, (ch) => `~${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
}

function writeFixtureSession(home, id, header, events) {
  const dir = join(home, 'sessions', projectKey(header.cwd), encodeSegment(id));
  mkdirSync(dir, { recursive: true });
  const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`));
  const eventFrame = zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`));
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([headerFrame, eventFrame]));
}

function createFixtureSessions(home, workspace) {
  const now = Date.now();
  const childCreatedAt = now - 4850;
  const parentEvents = [
    { type: 'turn/start', seq: 0, time: now - 5000, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: now - 4990, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: now - 4980,
      data: {
        id: 'msg-u-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请验证手机端会话面板与活动胶囊' }],
      },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message',
      seq: 3,
      time: now - 4900,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'msg-a-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '已收到，这里是零 Token 夹具回复。' }],
        },
        stream: [],
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 4, time: now - 4890, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 5, time: now - 4880, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'session/title',
      seq: 6,
      time: now - 4870,
      data: { title: PARENT_SESSION_TITLE, messageSeqs: [2], source: { kind: 'fallback' } },
    },
    {
      type: 'subagent/catalog',
      seq: 7,
      time: now - 4860,
      data: {
        version: 3,
        childId: CHILD_SESSION_ID,
        childCreatedAt,
        mode: 'continuable',
        label: 'pwa-ui-subagent',
        name: 'pwa-ui-subagent',
      },
    },
  ];
  const childEvents = [
    {
      type: 'subagent/descriptor',
      seq: 0,
      time: childCreatedAt,
      data: { version: 3, mode: 'continuable', provider: 'pwa-ui-fixture', label: 'pwa-ui-subagent' },
    },
    { type: 'turn/start', seq: 1, time: now - 4800, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: now - 4790, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 3,
      time: now - 4780,
      data: {
        id: 'msg-child-u',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '子代理会话任务' }],
      },
      surfaceOp: 'append',
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: now - 4700,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'msg-child-a',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '子代理会话已回复。' }],
        },
        stream: [],
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 5, time: now - 4690, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 6, time: now - 4680, data: { turn: 1, reason: { kind: 'completed' } } },
    {
      type: 'session/title',
      seq: 7,
      time: now - 4670,
      data: { title: CHILD_SESSION_TITLE, messageSeqs: [3], source: { kind: 'fallback' } },
    },
  ];
  writeFixtureSession(
    home,
    PARENT_SESSION_ID,
    {
      type: 'session',
      version: 4,
      id: PARENT_SESSION_ID,
      createdAt: now - 60000,
      cwd: workspace,
      isSeeded: false,
      delegationDepth: 0,
    },
    parentEvents,
  );
  writeFixtureSession(
    home,
    CHILD_SESSION_ID,
    {
      type: 'session',
      version: 4,
      id: CHILD_SESSION_ID,
      createdAt: childCreatedAt,
      cwd: workspace,
      parentSession: PARENT_SESSION_ID,
      origin: 'subagent',
      isSeeded: false,
      delegationDepth: 1,
    },
    childEvents,
  );
}

function createFixturePlugin(tmpDir, markerFile) {
  const pluginFile = join(tmpDir, 'fixture-jobs.mjs');
  const source = `import { writeFileSync } from 'node:fs';

export const name = 'pwa-ui-fixture-jobs';
export const inject = ['jobs'];

export function apply(ctx) {
  ctx.effect(() => {
    const detach = ctx.jobs.attachController('pwa-ui-fixture-jobs');
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const id = ctx.jobs.start({
      kind: 'bash',
      label: ${JSON.stringify(FIXTURE_JOB_LABEL)},
      run(job) {
        job.append('fixture background job running\\n');
        job.updateProgress('step 1/2');
        return {
          cancel() { finish({ status: 'killed', detail: 'fixture cleanup' }); },
          done,
        };
      },
    });
    writeFileSync(${JSON.stringify(markerFile)}, String(id));
    return () => { detach(); };
  }, 'pwa-ui fixture background job');
}
`;
  writeFileSync(pluginFile, source, 'utf8');
  return pluginFile;
}

function createIsolatedProfile(tmpDir, webPort, gatewayPort) {
  const home = join(tmpDir, 'home');
  const agents = join(tmpDir, 'agents');
  const workspace = join(tmpDir, 'workspace');
  mkdirSync(join(home, 'profiles', 'web', 'node_modules'), { recursive: true });
  mkdirSync(agents, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  symlinkSync(REPO_ROOT, join(home, 'profiles', 'web', 'node_modules', 'dsh-zen-remote'));
  writeFileSync(
    join(home, 'profiles', 'web', 'package.json'),
    `${JSON.stringify({
      name: 'dsh-profile-web',
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'dsh-zen-remote'] } },
    }, null, 2)}\n`,
    'utf8',
  );
  const markerFile = join(tmpDir, 'fixture-job.txt');
  const pluginFile = createFixturePlugin(tmpDir, markerFile);
  const overlayPath = join(tmpDir, 'overlay.yml');
  writeFileSync(
    overlayPath,
    `- id: dsh-zen-remote
  config:
    role: host
    port: ${gatewayPort}
    targetPort: ${webPort}
    host: 127.0.0.1
    pushEnabled: false
    telemetryEnabled: false
    autoShareNewSessions: false
    ingressMode: off
- insert:
    - id: pwa-ui-fixture-jobs
      name: ${pluginFile}
`,
    'utf8',
  );
  return { home, agents, workspace, markerFile, overlayPath };
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitChildExit(child, timeoutMs) {
  if (child === null) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolvePromise(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function stopIsolatedDsh(state) {
  const child = state.child;
  let gatewayPid = null;
  try {
    const meta = JSON.parse(readFileSync(join(state.home, 'lan-gate-runtime.json'), 'utf8'));
    if (Number.isInteger(meta?.pid) && meta.pid > 0) gatewayPid = meta.pid;
  } catch {
    // Runtime file is absent when the gateway never started.
  }
  if (child !== null) {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
    }
    await waitChildExit(child, 4000);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Already exited.
        }
      }
      await waitChildExit(child, 1500);
    }
  }
  if (processAlive(gatewayPid)) {
    try {
      process.kill(gatewayPid, 'SIGTERM');
    } catch {
      // Already exited.
    }
    for (let i = 0; i < 20 && processAlive(gatewayPid); i += 1) await sleep(100);
    if (processAlive(gatewayPid)) {
      try {
        process.kill(gatewayPid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  state.stopped = true;
}

async function launchIsolatedDsh(tmpDir, ports) {
  const [webPort, gatewayPort] = ports;
  const profile = createIsolatedProfile(tmpDir, webPort, gatewayPort);
  createFixtureSessions(profile.home, profile.workspace);
  const dshBin = resolveDshBinary();
  const child = spawn(
    dshBin,
    [
      '--profile', 'web',
      '--patch', profile.overlayPath,
      '--host', '127.0.0.1',
      '--port', String(webPort),
      '--no-open',
    ],
    {
      cwd: tmpDir,
      detached: true,
      env: {
        ...process.env,
        DSH_HOME: profile.home,
        DSH_AGENTS_HOME: profile.agents,
        HOME: profile.home,
        DSH_PUSH_ENABLED: '0',
        ZR_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
        LAN_GATE_PORT: String(gatewayPort),
        LAN_GATE_TARGET_PORT: String(webPort),
        XDG_CONFIG_HOME: join(profile.home, 'xdg-config'),
        XDG_CACHE_HOME: join(profile.home, 'xdg-cache'),
        XDG_STATE_HOME: join(profile.home, 'xdg-state'),
        XDG_DATA_HOME: join(profile.home, 'xdg-data'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const state = { ...profile, webPort, gatewayPort, child, stdout: '', stderr: '', stopped: false };
  registerCleanup(() => stopIsolatedDsh(state));
  child.stdout.on('data', (chunk) => {
    if (state.stdout.length < 512 * 1024) state.stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    if (state.stderr.length < 512 * 1024) state.stderr += chunk.toString('utf8');
  });
  try {
    const authUrl = await waitUntil(() => {
      if (child.exitCode !== null) {
        throw new Error(`DSH exited during boot (code ${child.exitCode}):\n${redactSecrets(state.stderr || state.stdout)}`);
      }
      const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+)/.exec(state.stdout);
      return match === null ? null : match[1];
    }, 45000, 'isolated DSH web URL');
    await waitUntil(() => existsSync(state.markerFile), 8000, 'fixture jobs plugin marker');
    return { state, authUrl };
  } catch (error) {
    await stopIsolatedDsh(state);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${redactSecrets(message)}\nDSH stderr:\n${redactSecrets(state.stderr)}\nDSH stdout:\n${redactSecrets(state.stdout)}`);
  }
}

function registerCleanup(task) {
  cleanupTasks.push(task);
}

async function runCleanup() {
  if (cleanupPromise !== null) return cleanupPromise;
  cleanupPromise = (async () => {
    while (cleanupTasks.length > 0) {
      const task = cleanupTasks.pop();
      try {
        await task();
      } catch (error) {
        console.error(`cleanup warning: ${redactSecrets(error instanceof Error ? error.message : String(error))}`);
      }
    }
  })();
  return cleanupPromise;
}

async function recordCheck(name, fn) {
  try {
    const rawDetail = await fn();
    const detail = typeof rawDetail === 'string' ? redactSecrets(rawDetail) : '';
    results.push({ status: 'PASS', name, detail });
    console.log(`PASS ${name}${detail ? ` — ${detail}` : ''}`);
    return true;
  } catch (error) {
    const detail = redactSecrets(error instanceof Error ? error.message : String(error));
    results.push({ status: 'FAIL', name, detail });
    console.log(`FAIL ${name} — ${detail}`);
    return false;
  }
}

function makePageHelpers(page, shotsDir) {
  const shot = async (name) => {
    if (shotsDir === null) return;
    mkdirSync(shotsDir, { recursive: true });
    try {
      await page.screenshot({ path: join(shotsDir, `${name}.png`) });
    } catch {
      // Keep the gate result independent of screenshot capture errors.
    }
  };
  return { shot };
}

async function dismissBlockingUi(page) {
  for (let i = 0; i < 10; i += 1) {
    const action = await page.evaluate(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const modals = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(visible);
      for (const modal of modals) {
        const buttons = [...modal.querySelectorAll('button')].filter(visible);
        const pick = buttons.find((button) => {
          const text = (button.textContent ?? '').trim();
          const label = (button.getAttribute('aria-label') ?? '').trim();
          return ['Continue', '继续', 'Configure later', '稍后配置', 'Close', '关闭'].includes(text)
            || ['Close', '关闭'].includes(label);
        });
        if (pick !== undefined) {
          pick.click();
          return pick.getAttribute('aria-label') || (pick.textContent ?? '').trim();
        }
      }
      const installLayer = document.querySelector('[data-mobile-nav="pwa-install-layer"]');
      if (installLayer !== null && visible(installLayer)) {
        const secondary = installLayer.querySelector('[data-mobile-nav="pwa-install-secondary"]');
        if (secondary !== null && visible(secondary)) {
          secondary.click();
          return 'continue-in-browser';
        }
      }
      return null;
    });
    if (action === null) {
      const stillInert = await page.evaluate(() => Boolean(document.getElementById('root')?.hasAttribute('inert')));
      if (!stillInert) break;
    }
    await page.waitForTimeout(450);
  }
  await page.waitForTimeout(200);
}

async function closeOverlays(page) {
  const readState = () => page.evaluate(() => {
    const visible = (el) => {
      if (el === null) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const info = [...document.querySelectorAll('[data-mobile-nav="info-layer"]')].some(visible);
    const panel = [...document.querySelectorAll('[data-session-panel]')].some(visible);
    const settings = [...document.querySelectorAll('[data-shortcut-modal="settings"]')].some(visible);
    const menus = [...document.querySelectorAll('[data-model-menu], [data-zen-sheet="perm"], [role="menu"]')].some(visible);
    return { info, panel, settings, menus };
  });
  const gone = async (key) => {
    try {
      await waitUntil(async () => !(await readState())[key], 2000, `${key} overlay close`);
      return true;
    } catch {
      return false;
    }
  };
  let changed = false;
  for (let i = 0; i < 6; i += 1) {
    const state = await readState();
    if (!state.info && !state.panel && !state.settings && !state.menus) break;
    changed = true;
    if (state.info) {
      await page.evaluate(() => {
        const closeButton = document.querySelector('[data-mobile-nav="info-close"]');
        if (closeButton instanceof HTMLElement) {
          closeButton.click();
          return;
        }
        const mask = document.querySelector('[data-mobile-nav="info-mask"]');
        if (mask instanceof HTMLElement) mask.click();
      }).catch(() => {});
      if (!(await gone('info'))) {
        await page.evaluate(() => {
          const mask = document.querySelector('[data-mobile-nav="info-mask"]');
          if (mask instanceof HTMLElement) mask.click();
        }).catch(() => {});
        await gone('info');
      }
    }
    if (state.settings) {
      await page.keyboard.press('Escape').catch(() => {});
      await gone('settings');
    }
    if (state.panel) {
      await page.keyboard.press('Escape').catch(() => {});
      await gone('panel');
    }
    if (state.menus) {
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(150);
      await page.mouse.click(5, 5).catch(() => {});
      await gone('menus');
    }
    await page.waitForTimeout(350);
  }
  if (changed) await page.waitForTimeout(350);
}

async function openPhonePage(context, authUrl) {
  const page = await context.newPage();
  await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('[data-mobile-nav="home"]', { state: 'visible', timeout: 20000 });
  await dismissBlockingUi(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-mobile-nav="home-row"]').length > 0
      || document.querySelector('[data-mobile-nav="home-empty"]') !== null,
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(300);
  return page;
}

async function enterFixtureSession(page) {
  const row = page.locator('[data-mobile-nav="home-row"]').first();
  await row.click({ timeout: 5000 });
  await page.waitForFunction(
    (expectedId) => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === expectedId,
    PARENT_SESSION_ID,
    { timeout: 12000 },
  );
  await page.waitForSelector('[data-composer-input]', { state: 'visible', timeout: 8000 });
  await page.waitForTimeout(300);
}

async function hitTest(page, selector, options = {}) {
  return page.evaluate(({ selector: sel, allowOverlay }) => {
    const el = document.querySelector(sel);
    if (el === null) return { ok: false, reason: 'missing' };
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'zero-size' };
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return { ok: false, reason: 'hidden' };
    }
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (hit === null) return { ok: false, reason: 'elementFromPoint returned null' };
    const directlyHit = hit === el || el.contains(hit);
    const overlayHit = allowOverlay && (hit.closest('[data-zen-overlay]') !== null || hit.closest('[data-session-panel-toggle]') !== null);
    return {
      ok: directlyHit || overlayHit,
      reason: directlyHit || overlayHit ? 'hit' : `hit ${hit.tagName.toLowerCase()}.${String(hit.className).slice(0, 80)}`,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      hit: `${hit.tagName.toLowerCase()}.${String(hit.className).slice(0, 80)}`,
      directlyHit,
      overlayHit,
    };
  }, { selector, allowOverlay: options.allowOverlay === true });
}

async function clickElementCenter(page, locator) {
  const box = await locator.boundingBox();
  assert.ok(box !== null, `no bounding box for ${locator}`);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function sessionPanelSnapshot(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      if (el === null) return false;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const rectOf = (el) => {
      if (el === null) return null;
      const rect = el.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
    };
    const panel = document.querySelector('[data-session-panel]');
    const header = document.querySelector('[data-slot="conversation.header"] header');
    const composer = document.querySelector('[data-composer-seat]');
    const sections = [...document.querySelectorAll('[data-session-panel-section]')].map((section) => ({
      id: section.getAttribute('data-session-panel-section'),
      rect: rectOf(section),
      ariaLabelledby: section.getAttribute('aria-labelledby'),
      visible: visible(section),
      text: section.innerText ?? '',
      focused: section.getAttribute('data-zen-section-focus') === '1',
      collapsed: section.hasAttribute('data-section-collapsed'),
    }));
    const infoVisible = [...document.querySelectorAll('[data-mobile-nav="info-layer"]')].some(visible);
    return {
      present: panel !== null && visible(panel),
      tagName: panel?.tagName ?? null,
      presentation: panel?.getAttribute('data-session-panel') ?? null,
      ariaLabel: panel?.getAttribute('aria-label') ?? null,
      rect: rectOf(panel),
      header: rectOf(header),
      composer: rectOf(composer),
      sections,
      infoVisible,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      panelScrollWidth: panel?.scrollWidth ?? null,
    };
  });
}

function assertPanelGeometry(state, label) {
  assert.equal(state.infoVisible, false, `${label}: [data-mobile-nav="info-layer"] must not be open; subagent/job capsules must open the official Session panel`);
  assert.ok(state.present, `${label}: official [data-session-panel] is not visible`);
  assert.equal(state.presentation, 'overlay', `${label}: expected overlay presentation, got ${String(state.presentation)}`);
  assert.equal(state.tagName, 'ASIDE', `${label}: expected aside panel`);
  assert.ok(typeof state.ariaLabel === 'string' && state.ariaLabel.length > 0, `${label}: panel lacks aria-label`);
  assert.ok(state.rect !== null && state.header !== null && state.composer !== null, `${label}: missing panel/header/composer geometry`);
  assert.ok(state.rect.top >= state.header.bottom - 1, `${label}: panel top ${state.rect.top} sits above header bottom ${state.header.bottom}`);
  assert.ok(state.rect.bottom <= state.composer.top + 1, `${label}: panel bottom ${state.rect.bottom} passes composer top ${state.composer.top}`);
  assert.ok(state.rect.left >= -1 && state.rect.right <= state.innerWidth + 1, `${label}: panel horizontally outside viewport (${state.rect.left}..${state.rect.right} vs ${state.innerWidth})`);
  assert.ok(state.scrollWidth <= state.innerWidth, `${label}: document scrollWidth ${state.scrollWidth} exceeds innerWidth ${state.innerWidth}`);
  assert.ok(state.panelScrollWidth === null || state.panelScrollWidth <= state.innerWidth, `${label}: panel scrollWidth ${String(state.panelScrollWidth)} exceeds innerWidth ${state.innerWidth}`);
  const subagents = state.sections.find((section) => section.id === 'subagents');
  const jobs = state.sections.find((section) => section.id === 'background-jobs');
  assert.ok(subagents !== undefined && subagents.visible, `${label}: subagents section missing or hidden`);
  assert.ok(jobs !== undefined && jobs.visible, `${label}: background-jobs section missing or hidden`);
  assert.ok((subagents.ariaLabelledby ?? '').length > 0, `${label}: subagents section lacks aria-labelledby`);
  assert.ok((jobs.ariaLabelledby ?? '').length > 0, `${label}: background-jobs section lacks aria-labelledby`);
}

function assertFocusedPanelSection(state, focusedId, unfocusedId, label) {
  const focused = state.sections.find((section) => section.id === focusedId);
  const unfocused = state.sections.find((section) => section.id === unfocusedId);
  assert.ok(focused !== undefined, `${label}: ${focusedId} section missing`);
  assert.equal(focused.focused, true, `${label}: ${focusedId} section must carry data-zen-section-focus="1"`);
  assert.equal(focused.collapsed, false, `${label}: ${focusedId} section must be expanded`);
  assert.ok(unfocused !== undefined, `${label}: ${unfocusedId} section missing`);
  assert.equal(unfocused.focused, false, `${label}: ${unfocusedId} section must not be focused`);
}

async function runPhoneFlow(browser, authUrl, theme, shotsDir) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    screen: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: theme,
    userAgent: IPHONE_UA,
  });
  registerCleanup(() => context.close());
  const page = await context.newPage();
  const { shot } = makePageHelpers(page, shotsDir);
  const prefix = `phone.${theme}`;
  await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('[data-mobile-nav="home"]', { state: 'visible', timeout: 20000 });
  await dismissBlockingUi(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-mobile-nav="home-row"]').length > 0
      || document.querySelector('[data-mobile-nav="home-empty"]') !== null,
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(400);
  await dismissBlockingUi(page);
  await shot(`home-${theme}`);

  await recordCheck(`${prefix}.home-top-geometry`, async () => {
    const state = await page.evaluate((selector) => {
      const buttons = [...document.querySelectorAll(selector)].map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          nav: el.getAttribute('data-mobile-nav'),
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
        };
      });
      const top = document.querySelector('[data-mobile-nav="home-top"]');
      const topRect = top?.getBoundingClientRect();
      return {
        buttons,
        top: topRect === undefined ? null : { left: topRect.left, right: topRect.right, top: topRect.top, bottom: topRect.bottom, width: topRect.width, height: topRect.height },
        scrollWidth: top?.scrollWidth ?? null,
        clientWidth: top?.clientWidth ?? null,
        innerWidth: window.innerWidth,
      };
    }, HOME_BUTTONS);
    assert.equal(state.buttons.length, 2, `home top bar must render both home-install and home-settings: ${JSON.stringify(state.buttons.map((b) => b.nav))}`);
    const [install, settings] = state.buttons;
    for (const button of state.buttons) {
      assert.ok(button.rect.width > 0 && button.rect.height > 0, `${button.nav} has zero size`);
      assert.ok(button.rect.left >= 0 && button.rect.right <= state.innerWidth, `${button.nav} overflows viewport: ${JSON.stringify(button.rect)}`);
      assert.ok(state.top === null || (button.rect.top >= state.top.top - 1 && button.rect.bottom <= state.top.bottom + 1), `${button.nav} overflows home-top: ${JSON.stringify(button.rect)} vs ${JSON.stringify(state.top)}`);
    }
    const overlap = install.rect.left < settings.rect.right && settings.rect.left < install.rect.right
      && install.rect.top < settings.rect.bottom && settings.rect.top < install.rect.bottom;
    assert.equal(overlap, false, `home-install and home-settings overlap: ${JSON.stringify(install.rect)} vs ${JSON.stringify(settings.rect)}`);
    assert.ok(state.scrollWidth === null || state.scrollWidth <= state.clientWidth + 1, `home-top overflows horizontally: ${state.scrollWidth} > ${state.clientWidth}`);
    for (const button of state.buttons) {
      const hit = await hitTest(page, `[data-mobile-nav="${button.nav}"]`);
      assert.ok(hit.ok, `${button.nav} elementFromPoint failed: ${hit.reason} (hit ${hit.hit ?? 'none'})`);
    }
    return `install=${JSON.stringify(install.rect)} settings=${JSON.stringify(settings.rect)}`;
  });

  await recordCheck(`${prefix}.home-settings-opens-modal`, async () => {
    try {
      await page.locator('[data-mobile-nav="home-settings"]').click({ timeout: 4000 });
      await page.waitForSelector('[data-shortcut-modal="settings"]', { state: 'visible', timeout: 5000 });
      const state = await page.evaluate(() => {
        const modal = document.querySelector('[data-shortcut-modal="settings"]');
        return {
          role: modal?.getAttribute('role') ?? null,
          ariaModal: modal?.getAttribute('aria-modal') ?? null,
          homeSheet: document.querySelectorAll('[data-mobile-nav="home-sheet"]').length,
        };
      });
      assert.equal(state.role, 'dialog', 'settings modal must have role=dialog');
      assert.equal(state.ariaModal, 'true', 'settings modal must have aria-modal=true');
      assert.equal(state.homeSheet, 0, 'home-settings must not open [data-mobile-nav="home-sheet"]');
      await shot(`settings-${theme}`);
      return 'official settings dialog opened directly';
    } finally {
      await closeOverlays(page);
      await waitUntil(async () => (await page.locator('[data-shortcut-modal="settings"]').count()) === 0, 3000, 'settings modal close').catch(() => {});
    }
  });

  await recordCheck(`${prefix}.enter-session`, async () => {
    await closeOverlays(page);
    await enterFixtureSession(page);
    await shot(`session-${theme}`);
    return `session ${PARENT_SESSION_ID} loaded`;
  });

  await recordCheck(`${prefix}.activity-pills-visible-hit`, async () => {
    const sub = page.locator('[data-activity-kind="subagent"]').first();
    const job = page.locator('[data-activity-kind="job"]').first();
    assert.ok((await sub.count()) > 0, 'subagent activity capsule is missing');
    assert.ok((await job.count()) > 0, 'background job activity capsule is missing');
    for (const [kind, selector] of [['subagent', '[data-activity-kind="subagent"]'], ['job', '[data-activity-kind="job"]']]) {
      const hit = await hitTest(page, selector, { allowOverlay: true });
      assert.ok(hit.ok, `${kind} activity capsule hit test failed: ${hit.reason} (hit ${hit.hit ?? 'none'})`);
    }
    return 'subagent + job capsules visible and hit-testable';
  });

  await recordCheck(`${prefix}.subagent-panel`, async () => {
    try {
      const pill = page.locator('[data-activity-kind="subagent"]').first();
      await clickElementCenter(page, pill);
      await waitUntil(async () => {
        const state = await sessionPanelSnapshot(page);
        if (state.infoVisible) return true;
        if (!state.present) return false;
        return page.evaluate(() => {
          const panel = document.querySelector('[data-session-panel]');
          if (panel === null) return false;
          return !panel.hasAttribute('data-session-panel-motion') && Number(getComputedStyle(panel).opacity) >= 0.99;
        });
      }, 2500, 'subagent panel settled');
      const state = await sessionPanelSnapshot(page);
      if (state.infoVisible) {
        throw new Error('subagent capsule opened [data-mobile-nav="info-layer"] instead of the official Session panel');
      }
      assertPanelGeometry(state, 'subagent capsule');
      assertFocusedPanelSection(state, 'subagents', 'background-jobs', 'subagent capsule');
      await shot(`subagent-panel-${theme}`);
      const jobPill = page.locator('[data-activity-kind="job"]').first();
      await clickElementCenter(page, jobPill);
      await page.waitForTimeout(200);
      const switched = await sessionPanelSnapshot(page);
      assert.equal(switched.present, true, 'tapping job capsule while panel is open must keep the panel open instead of dismissing it');
      assertFocusedPanelSection(switched, 'background-jobs', 'subagents', 'job capsule while panel is open');
      await clickElementCenter(page, jobPill);
      await waitUntil(async () => !(await sessionPanelSnapshot(page)).present, 2500, 'second tap on same capsule closes panel');
      return `panel ${JSON.stringify(state.rect)} within header.bottom=${state.header.bottom}..composer.top=${state.composer.top}`;
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.job-panel-focuses-background-jobs`, async () => {
    try {
      await waitUntil(async () => (await page.locator('[data-session-panel]').count()) === 0
        || !(await page.locator('[data-session-panel]').first().isVisible().catch(() => false)), 2500, 'panel closed before job tap');
      const pill = page.locator('[data-activity-kind="job"]').first();
      await clickElementCenter(page, pill);
      await waitUntil(async () => {
        const state = await sessionPanelSnapshot(page);
        if (state.infoVisible) return true;
        if (!state.present) return false;
        return page.evaluate(() => {
          const panel = document.querySelector('[data-session-panel]');
          if (panel === null) return false;
          return !panel.hasAttribute('data-session-panel-motion') && Number(getComputedStyle(panel).opacity) >= 0.99;
        });
      }, 2500, 'job panel settled');
      const state = await sessionPanelSnapshot(page);
      if (state.infoVisible) {
        throw new Error('job capsule opened [data-mobile-nav="info-layer"] instead of the official Session panel');
      }
      assertPanelGeometry(state, 'job capsule');
      assertFocusedPanelSection(state, 'background-jobs', 'subagents', 'job capsule');
      const jobSection = state.sections.find((section) => section.id === 'background-jobs');
      assert.ok(jobSection !== undefined, 'background-jobs section missing');
      assert.ok(jobSection.rect !== null && jobSection.rect.height > 0, 'background-jobs section has zero height');
      assert.ok(jobSection.rect.bottom > state.rect.top && jobSection.rect.top < state.rect.bottom, 'background-jobs section is outside panel viewport');
      const rowTexts = await page.locator('[data-session-panel-section="background-jobs"] [data-activity-row]').allInnerTexts();
      assert.ok(rowTexts.some((text) => text.includes(FIXTURE_JOB_LABEL)), `background-jobs section lacks fixture running job row: ${JSON.stringify(rowTexts)}`);
      await shot(`job-panel-${theme}`);
      return `background-jobs visible with fixture job row`;
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.panel-dismiss-escape-and-outside`, async () => {
    try {
      const pill = page.locator('[data-activity-kind="subagent"]').first();
      await clickElementCenter(page, pill);
      await waitUntil(async () => (await sessionPanelSnapshot(page)).present, 2500, 'panel open before Escape');
      await page.keyboard.press('Escape');
      await waitUntil(async () => !(await sessionPanelSnapshot(page)).present, 3000, 'panel close after Escape');
      await clickElementCenter(page, pill);
      await waitUntil(async () => (await sessionPanelSnapshot(page)).present, 2500, 'panel open before outside pointer');
      await page.mouse.click(20, 380);
      await waitUntil(async () => !(await sessionPanelSnapshot(page)).present, 3000, 'panel close after outside pointer');
      return 'Escape and outside pointer dismiss the overlay';
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.view-switch`, async () => {
    const viewRow = page.locator('[data-mobile-nav="header-viewrow"]').first();
    assert.ok((await viewRow.count()) > 0 && await viewRow.isVisible(), 'header-viewrow switcher is missing');
    const readTabs = () => page.evaluate(() => [...document.querySelectorAll('[role="tab"]')].map((tab) => ({
      text: (tab.textContent ?? '').trim(),
      selected: tab.getAttribute('aria-selected'),
    })));
    const tabsBefore = await readTabs();
    assert.ok(tabsBefore.length >= 2, `expected conversation and trajectory tabs, got ${JSON.stringify(tabsBefore)}`);
    const beforeActive = tabsBefore.find((tab) => tab.selected === 'true')?.text ?? '';
    await viewRow.click({ timeout: 3000 });
    await waitUntil(async () => {
      const tabs = await readTabs();
      return (tabs.find((tab) => tab.selected === 'true')?.text ?? '') !== beforeActive;
    }, 4000, 'view switch to other tab');
    const otherActive = (await readTabs()).find((tab) => tab.selected === 'true')?.text ?? '';
    await viewRow.click({ timeout: 3000 });
    await waitUntil(async () => {
      const tabs = await readTabs();
      return (tabs.find((tab) => tab.selected === 'true')?.text ?? '') === beforeActive;
    }, 4000, 'view switch back to conversation');
    return `toggled ${beforeActive} <-> ${otherActive}`;
  });

  await recordCheck(`${prefix}.composer-input`, async () => {
    const hit = await hitTest(page, '[data-composer-input]');
    assert.ok(hit.ok, `composer input hit test failed: ${hit.reason} (hit ${hit.hit ?? 'none'})`);
    const state = await page.evaluate(() => {
      const input = document.querySelector('[data-composer-input]');
      return { editable: input?.getAttribute('contenteditable') ?? input?.getAttribute('role'), rect: input?.getBoundingClientRect().toJSON() ?? null, innerHeight: window.innerHeight };
    });
    assert.ok(state.rect !== null && state.rect.top >= 0 && state.rect.bottom <= state.innerHeight + 1, 'composer input outside viewport');
    return `composer input visible (${state.editable})`;
  });

  await recordCheck(`${prefix}.attach-filechooser`, async () => {
    const attachButton = page.locator('[data-mobile-nav="attach"]').first();
    assert.ok((await attachButton.count()) > 0 && await attachButton.isVisible(), 'MobileAttachButton is missing');
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 4000 }).catch((error) => ({ error }));
    await attachButton.click({ timeout: 3000 });
    const chooser = await chooserPromise;
    assert.ok(chooser !== null && chooser.error === undefined, `MobileAttachButton did not open a file chooser${chooser?.error ? `: ${chooser.error.message}` : ''}`);
    await chooser.setFiles([]);
    return 'filechooser opened';
  });

  await recordCheck(`${prefix}.permission-sheet`, async () => {
    try {
      const trigger = page.locator('[data-slot="conversation.input.permission"] button[class$="_trigger"]').first();
      assert.ok((await trigger.count()) > 0, 'permission trigger missing');
      await trigger.click({ timeout: 3000 });
      await page.waitForSelector('[data-zen-sheet="perm"]', { state: 'visible', timeout: 4000 });
      const state = await page.evaluate(() => {
        const sheet = document.querySelector('[data-zen-sheet="perm"]');
        const rect = sheet?.getBoundingClientRect();
        const style = sheet === null ? null : getComputedStyle(sheet);
        return {
          rect: rect === undefined || rect === null ? null : { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          position: style?.position ?? null,
          bottom: style?.bottom ?? null,
          innerHeight: window.innerHeight,
          innerWidth: window.innerWidth,
        };
      });
      assert.ok(state.rect !== null, 'permission sheet geometry missing');
      assert.equal(state.position, 'fixed', 'permission sheet must be fixed');
      assert.ok(Math.abs(state.rect.bottom - state.innerHeight) <= 2, `permission sheet bottom ${state.rect.bottom} is not flush with ${state.innerHeight}`);
      assert.ok(state.rect.width >= 360, `permission sheet width ${state.rect.width} is narrower than 360px`);
      assert.ok(state.rect.height >= 80, `permission sheet height ${state.rect.height} is too small`);
      await shot(`permission-sheet-${theme}`);
      return `bottom drawer ${JSON.stringify(state.rect)}`;
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.model-sheet`, async () => {
    try {
      const trigger = page.locator('[data-slot="conversation.input.model"] button[class$="_trigger"]').first();
      assert.ok((await trigger.count()) > 0, 'model trigger missing');
      await trigger.click({ timeout: 3000 });
      await page.waitForSelector('[data-model-menu]', { state: 'visible', timeout: 4000 });
      const state = await page.evaluate(() => {
        const menu = document.querySelector('[data-model-menu]');
        const rect = menu?.getBoundingClientRect();
        const style = menu === null ? null : getComputedStyle(menu);
        return {
          rect: rect === undefined || rect === null ? null : { x: rect.x, y: rect.y, width: rect.width, height: rect.height, top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          position: style?.position ?? null,
          innerHeight: window.innerHeight,
          innerWidth: window.innerWidth,
          portal: menu?.parentElement?.hasAttribute('data-document-portal') === true,
        };
      });
      assert.ok(state.rect !== null, 'model menu geometry missing');
      assert.equal(state.portal, true, 'model menu should sit inside [data-document-portal]');
      assert.equal(state.position, 'fixed', `model menu must be fixed, got ${String(state.position)}`);
      assert.ok(Math.abs(state.rect.bottom - state.innerHeight) <= 2, `model menu bottom ${state.rect.bottom} is not flush with ${state.innerHeight}; rect=${JSON.stringify(state.rect)}`);
      assert.ok(state.rect.width >= 360, `model menu width ${state.rect.width} is narrower than 360px (small floating menu); rect=${JSON.stringify(state.rect)}`);
      assert.ok(state.rect.height >= 44, `model menu height ${state.rect.height} is too small; rect=${JSON.stringify(state.rect)}`);
      await shot(`model-sheet-${theme}`);
      return `bottom drawer ${JSON.stringify(state.rect)}`;
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.scroll-zero-horizontal-overflow`, async () => {
    const state = await page.evaluate(() => {
      const scrollers = [...document.querySelectorAll('[data-chat-flow], [data-conversation-scroll]')].map((el) => ({
        selector: el.hasAttribute('data-chat-flow') ? '[data-chat-flow]' : '[data-conversation-scroll]',
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      return {
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        innerWidth: window.innerWidth,
        scrollers,
      };
    });
    assert.ok(state.docScrollWidth <= state.innerWidth, `document scrollWidth ${state.docScrollWidth} > innerWidth ${state.innerWidth}`);
    assert.ok(state.bodyScrollWidth <= state.innerWidth, `body scrollWidth ${state.bodyScrollWidth} > innerWidth ${state.innerWidth}`);
    for (const scroller of state.scrollers) {
      assert.ok(scroller.scrollWidth <= scroller.clientWidth + 1, `${scroller.selector} horizontal overflow ${scroller.scrollWidth} > ${scroller.clientWidth}`);
    }
    return `document ${state.docScrollWidth}/${state.innerWidth}`;
  });

  await recordCheck(`${prefix}.subagent-row-navigation`, async () => {
    try {
      await closeOverlays(page);
      const pill = page.locator('[data-activity-kind="subagent"]').first();
      await clickElementCenter(page, pill);
      await waitUntil(async () => (await sessionPanelSnapshot(page)).present, 2500, 'subagent panel open before row navigation');
      const rowButton = page.locator('[data-session-panel-section="subagents"] [data-activity-row] button').first();
      assert.ok((await rowButton.count()) > 0, 'subagent activity row is not interactive');
      await rowButton.click({ timeout: 3000 });
      await page.waitForFunction(
        (expectedId) => document.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session') === expectedId,
        CHILD_SESSION_ID,
        { timeout: 8000 },
      );
      await page.waitForFunction(
        (needle) => (document.querySelector('[data-chat-flow]')?.innerText ?? '').includes(needle),
        '子代理会话任务',
        { timeout: 6000 },
      );
      await shot(`child-session-${theme}`);
      return `navigated to ${CHILD_SESSION_ID}`;
    } finally {
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.global-degraded-failfast`, async () => {
    const state = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute('data-zen-contract-degraded'),
      flag: window.__DSH_ZEN_CONTRACT_DEGRADED__,
    }));
    assert.equal(state.attr, null, `data-zen-contract-degraded must be null, got ${JSON.stringify(state.attr)}`);
    const flag = state.flag;
    const empty = flag === undefined || flag === null || flag === ''
      || (Array.isArray(flag) && flag.length === 0)
      || (typeof flag === 'object' && !Array.isArray(flag) && Object.keys(flag).length === 0);
    assert.ok(empty, `window.__DSH_ZEN_CONTRACT_DEGRADED__ must be empty, got ${JSON.stringify(flag)}`);
    return 'no degraded contract markers';
  });

  await context.close().catch(() => {});
}

async function materializeStandaloneMedia(page) {
  return page.evaluate(() => {
    let rewritten = 0;
    const rewrite = (rules) => {
      for (const rule of [...rules]) {
        if (rule.media !== undefined) {
          const mediaText = rule.media.mediaText;
          if (/display-mode\s*:\s*standalone/iu.test(mediaText)) {
            let next = mediaText
              .replace(/\(display-mode\s*:\s*standalone\)/giu, 'all')
              .replace(/\band\s+all\b/giu, '')
              .replace(/\ball\s+and\s+/giu, '')
              .trim();
            if (next === '') next = 'all';
            try {
              rule.media.mediaText = next;
              rewritten += 1;
            } catch {
              // Leave unsupported media rules untouched.
            }
          }
        }
        if (rule.cssRules !== undefined) rewrite(rule.cssRules);
      }
    };
    for (const sheet of document.styleSheets) {
      try {
        rewrite(sheet.cssRules);
      } catch {
        // Cross-origin stylesheets are not readable and not used here.
      }
    }
    return rewritten;
  });
}

async function runStandaloneFlow(browser, authUrl, shotsDir) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    screen: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: 'light',
    userAgent: IPHONE_UA,
  });
  await context.addInitScript(() => {
    const original = window.matchMedia.bind(window);
    window.matchMedia = (query) => {
      if (query.includes('display-mode') && query.includes('standalone')) {
        return {
          matches: true,
          media: query,
          onchange: null,
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
          dispatchEvent() { return false; },
        };
      }
      return original(query);
    };
  });
  registerCleanup(() => context.close());
  const page = await context.newPage();
  const { shot } = makePageHelpers(page, shotsDir);
  await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForSelector('[data-mobile-nav="home"]', { state: 'visible', timeout: 20000 });
  await dismissBlockingUi(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-mobile-nav="home-row"]').length > 0
      || document.querySelector('[data-mobile-nav="home-empty"]') !== null,
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(400);
  await dismissBlockingUi(page);
  const rewritten = await materializeStandaloneMedia(page);
  await page.waitForTimeout(350);
  await shot('standalone-home');

  await recordCheck('standalone.home-install-hidden-and-settings-right', async () => {
    const state = await page.evaluate(() => {
      const settings = document.querySelector('[data-mobile-nav="home-settings"]');
      const rect = settings?.getBoundingClientRect();
      const top = document.querySelector('[data-mobile-nav="home-top"]')?.getBoundingClientRect();
      return {
        standalone: window.matchMedia('(display-mode: standalone)').matches,
        installCount: document.querySelectorAll('[data-mobile-nav="home-install"]').length,
        settings: rect === undefined ? null : { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
        top: top === undefined ? null : { left: top.left, right: top.right },
        innerWidth: window.innerWidth,
      };
    });
    assert.equal(state.standalone, true, 'display-mode: standalone simulation did not match');
    assert.equal(state.installCount, 0, 'home-install must not render in standalone PWA mode');
    assert.ok(state.settings !== null && state.settings.width > 0 && state.settings.height > 0, 'home-settings missing in standalone mode');
    assert.ok(state.settings.right >= state.innerWidth - 32 && state.settings.right <= state.innerWidth - 4, `home-settings is not right-aligned: ${JSON.stringify(state.settings)} viewport=${state.innerWidth}`);
    assert.ok(state.settings.left > state.innerWidth / 2, `home-settings sits on the left half: ${JSON.stringify(state.settings)}`);
    return `standalone, settings right=${state.settings.right}`;
  });

  await recordCheck('standalone.status-bar-cap-geometry', async () => {
    const state = await page.evaluate(() => {
      const cap = document.querySelector('[data-mobile-nav="status-bar-cap"]');
      const home = document.querySelector('[data-mobile-nav="home"]');
      const overlay = document.querySelector('[data-shell-overlay]');
      const number = (value) => {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const capRect = cap?.getBoundingClientRect();
      const capStyle = cap === null ? null : getComputedStyle(cap);
      return {
        exists: cap !== null,
        rect: capRect === undefined ? null : { top: capRect.top, bottom: capRect.bottom, width: capRect.width, height: capRect.height },
        display: capStyle?.display ?? null,
        position: capStyle?.position ?? null,
        height: capStyle === null ? null : number(capStyle.height),
        minHeight: capStyle === null ? null : number(capStyle.minHeight),
        capZ: capStyle === null ? null : number(capStyle.zIndex),
        homeZ: home === null ? null : number(getComputedStyle(home).zIndex),
        overlayZ: overlay === null ? null : number(getComputedStyle(overlay).zIndex),
        rewritten: null,
      };
    });
    assert.equal(state.exists, true, 'status-bar-cap is missing in standalone mode');
    assert.equal(state.display, 'block', `status-bar-cap display must be block, got ${String(state.display)}`);
    assert.equal(state.position, 'fixed', `status-bar-cap position must be fixed, got ${String(state.position)}`);
    assert.ok(state.height !== null && state.height >= 6, `status-bar-cap height must be >= 6px with zero safe area, got ${String(state.height)}`);
    assert.ok(state.capZ !== null && state.homeZ !== null && state.overlayZ !== null, 'z-index values missing for cap/home/overlay');
    assert.ok(state.capZ > state.homeZ && state.homeZ > state.overlayZ, `expected status-bar-cap (${state.capZ}) > home (${state.homeZ}) > overlayLayer (${state.overlayZ})`);
    return `cap height=${state.height}px z=${state.capZ} > home=${state.homeZ} > overlay=${state.overlayZ}; rewritten=${rewritten}`;
  });

  await recordCheck('standalone.global-degraded-failfast', async () => {
    const state = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute('data-zen-contract-degraded'),
      flag: window.__DSH_ZEN_CONTRACT_DEGRADED__,
    }));
    assert.equal(state.attr, null, 'data-zen-contract-degraded must be null');
    const empty = state.flag === undefined || state.flag === null || state.flag === ''
      || (Array.isArray(state.flag) && state.flag.length === 0)
      || (typeof state.flag === 'object' && Object.keys(state.flag).length === 0);
    assert.ok(empty, `degraded contract flag must be empty, got ${JSON.stringify(state.flag)}`);
    return 'no degraded contract markers';
  });

  await context.close().catch(() => {});
}

async function runDesktopFlow(browser, authUrl, shotsDir) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
  });
  registerCleanup(() => context.close());
  const page = await context.newPage();
  const { shot } = makePageHelpers(page, shotsDir);
  await page.goto(authUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 20000 });
  await page.waitForTimeout(1200);
  await dismissBlockingUi(page);
  await page.waitForTimeout(600);

  await recordCheck('desktop.open-session', async () => {
    const row = page.locator('[class*="sessionRow"]').filter({ hasText: PARENT_SESSION_TITLE }).first();
    if ((await row.count()) > 0) {
      await row.click({ timeout: 4000 });
    }
    await page.waitForSelector('[data-session-panel-toggle]', { state: 'visible', timeout: 8000 });
    await page.waitForTimeout(500);
    return 'parent session opened at desktop width';
  });

  await recordCheck('desktop.noop-home-absent-and-mobile-controls-hidden', async () => {
    const state = await page.evaluate(() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
      };
      const mobileNodes = [...document.querySelectorAll('[data-mobile-nav]')];
      const visibleMobile = mobileNodes.filter(visible).map((el) => ({
        nav: el.getAttribute('data-mobile-nav'),
        rect: el.getBoundingClientRect().toJSON(),
      }));
      const toggle = document.querySelector('[data-session-panel-toggle]');
      const toggleRect = toggle?.getBoundingClientRect();
      return {
        homeCount: document.querySelectorAll('[data-mobile-nav="home"]').length,
        visibleMobile,
        toggle: toggle === null ? null : {
          visible: visible(toggle),
          rect: toggleRect === undefined ? null : { x: toggleRect.x, y: toggleRect.y, width: toggleRect.width, height: toggleRect.height },
          style: { display: getComputedStyle(toggle).display, visibility: getComputedStyle(toggle).visibility },
        },
        docScrollWidth: document.documentElement.scrollWidth,
        bodyScrollWidth: document.body.scrollWidth,
        innerWidth: window.innerWidth,
      };
    });
    assert.equal(state.homeCount, 0, `desktop must not render [data-mobile-nav="home"], got ${state.homeCount}`);
    assert.equal(state.visibleMobile.length, 0, `desktop must hide every [data-mobile-nav], visible: ${JSON.stringify(state.visibleMobile)}`);
    assert.ok(state.toggle !== null && state.toggle.visible, `native [data-session-panel-toggle] is not visible: ${JSON.stringify(state.toggle)}`);
    assert.ok(state.toggle.rect !== null && state.toggle.rect.width > 0 && state.toggle.rect.height > 0, 'native session panel toggle has zero geometry');
    assert.ok(state.docScrollWidth <= state.innerWidth, `desktop document scrollWidth ${state.docScrollWidth} > innerWidth ${state.innerWidth}`);
    assert.ok(state.bodyScrollWidth <= state.innerWidth, `desktop body scrollWidth ${state.bodyScrollWidth} > innerWidth ${state.innerWidth}`);
    await shot('desktop-1280');
    return `home=0, visible mobile controls=0, native toggle ${JSON.stringify(state.toggle.rect)}`;
  });

  await recordCheck('desktop.global-degraded-failfast', async () => {
    const state = await page.evaluate(() => ({
      attr: document.documentElement.getAttribute('data-zen-contract-degraded'),
      flag: window.__DSH_ZEN_CONTRACT_DEGRADED__,
    }));
    assert.equal(state.attr, null, 'data-zen-contract-degraded must be null');
    const empty = state.flag === undefined || state.flag === null || state.flag === ''
      || (Array.isArray(state.flag) && state.flag.length === 0)
      || (typeof state.flag === 'object' && Object.keys(state.flag).length === 0);
    assert.ok(empty, `degraded contract flag must be empty, got ${JSON.stringify(state.flag)}`);
    return 'no degraded contract markers';
  });

  await context.close().catch(() => {});
}

function printSummary() {
  const nameWidth = Math.max(8, ...results.map((result) => result.name.length)) + 2;
  console.log('\nL2 PWA UI guardrails summary');
  console.log(`${'STATUS'.padEnd(6)}  ${'CHECK'.padEnd(nameWidth)}  DETAIL`);
  for (const result of results) {
    const detail = redactSecrets(result.detail).replace(/\s+/g, ' ').slice(0, 220);
    console.log(`${result.status.padEnd(6)}  ${result.name.padEnd(nameWidth)}  ${detail}`);
  }
  const passed = results.filter((result) => result.status === 'PASS').length;
  const failed = results.length - passed;
  console.log(`\nTOTAL ${results.length}  PASS ${passed}  FAIL ${failed}`);
  return failed;
}

async function main() {
  const { shotsDir } = parseCliArgs(process.argv.slice(2));
  if (shotsDir !== null) mkdirSync(shotsDir, { recursive: true });
  const playwright = loadPlaywright();
  const ports = await allocateLocalPorts(3);
  const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-zen-pwa-ui-'));
  registerCleanup(() => rmSync(tmpDir, { recursive: true, force: true }));

  let dshState = null;
  let browser = null;
  try {
    const boot = await launchIsolatedDsh(tmpDir, ports);
    dshState = boot.state;
    console.log(`isolated DSH: url=${redactSecrets(boot.authUrl)} ports=${ports.join(',')} tmp=${tmpDir}`);

    browser = await playwright.chromium.launch({ headless: true });
    registerCleanup(() => browser.close());
    await recordCheck('dsh.boot-isolated', async () => `ports=${ports.join(',')} fixture marker present`);

    await runPhoneFlow(browser, boot.authUrl, 'light', shotsDir);
    await runPhoneFlow(browser, boot.authUrl, 'dark', shotsDir);
    await runStandaloneFlow(browser, boot.authUrl, shotsDir);
    await runDesktopFlow(browser, boot.authUrl, shotsDir);
  } catch (error) {
    const fatal = redactSecrets(error instanceof Error ? error.stack ?? error.message : String(error));
    results.push({ status: 'FAIL', name: 'harness.fatal', detail: fatal });
    console.error(`FATAL: ${fatal}`);
    if (dshState !== null) {
      console.error(`DSH stdout tail:\n${redactSecrets(dshState.stdout).slice(-2000)}`);
      console.error(`DSH stderr tail:\n${redactSecrets(dshState.stderr).slice(-2000)}`);
    }
  } finally {
    if (browser !== null) await browser.close().catch(() => {});
    await runCleanup();
    if (dshState !== null) {
      const alive = (dshState.child !== null && processAlive(dshState.child.pid)) ? 'alive' : 'stopped';
      console.log(`isolated DSH cleanup: child=${alive} tmpRemoved=${!existsSync(tmpDir)}`);
    }
  }
  const failed = printSummary();
  process.exitCode = failed > 0 ? 1 : 0;
}

let shuttingDown = false;
async function onSignal(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  await runCleanup();
  process.exit(signal === 'SIGINT' ? 130 : 143);
}
process.on('SIGINT', () => { void onSignal('SIGINT'); });
process.on('SIGTERM', () => { void onSignal('SIGTERM'); });

main().catch(async (error) => {
  console.error(redactSecrets(error instanceof Error ? error.stack ?? error.message : String(error)));
  await runCleanup();
  process.exit(1);
});
