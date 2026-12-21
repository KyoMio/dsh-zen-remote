#!/usr/bin/env node
// Contract guardrail L2: boot an isolated real DSH with a zero-token fixture,
// then verify phone, standalone PWA, and desktop UI geometry and interaction
// through Playwright. Any failed gate exits non-zero.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import http from 'node:http';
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
const ANDROID_CHROMIUM_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const PARENT_SESSION_TITLE = 'PWA UI 契约父会话';
const CHILD_SESSION_TITLE = 'PWA UI 子代理会话';
const FIXTURE_JOB_LABEL = 'pwa-ui fixture background task';
const PARENT_SESSION_ID = 'pwa-ui-parent';
const CHILD_SESSION_ID = 'pwa-ui-child';
const DELIVERABLE_SINGLE_NAME = '2026年度产品发布会主视觉与传播物料交付清单_终稿审定版_含修订记录.docx';
const DELIVERABLE_MULTI_NAMES = [
  'annual-operating-review-and-forecast-appendix-final-revision-2026Q4.pdf',
  'final-deliverable-screenshot-20261030.png',
  '客户交付确认单_华东区域_2026年第四季度_盖章扫描件.pdf',
  'release-notes-and-migration-checklist-v2.2.7.md',
  '交付语音确认_2026Q4.mp3',
];
const DELIVERABLE_NAMES = [DELIVERABLE_SINGLE_NAME, ...DELIVERABLE_MULTI_NAMES];
const REVIEW_TURN_DIR_NAME = 'review-turn-v1';
const REVIEW_FILE_NAMES = ['review-alpha.docx', 'review-beta.docx'];
const DELIVERABLE_LONG_NAMES = new Set([
  DELIVERABLE_SINGLE_NAME,
  DELIVERABLE_MULTI_NAMES[0],
  DELIVERABLE_MULTI_NAMES[2],
]);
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

function createDeliverableFiles(workspace) {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  );
  const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
  const contents = new Map([
    [DELIVERABLE_SINGLE_NAME, Buffer.from('Fixture Word deliverable for the mobile card contract.\n')],
    [DELIVERABLE_MULTI_NAMES[0], pdf],
    [DELIVERABLE_MULTI_NAMES[1], png],
    [DELIVERABLE_MULTI_NAMES[2], pdf],
    [DELIVERABLE_MULTI_NAMES[3], Buffer.from('# Release notes and migration checklist\n\nFixture markdown deliverable.\n')],
    [DELIVERABLE_MULTI_NAMES[4], Buffer.from('ID3fixture-mp3-audio\n')],
  ]);
  for (const [name, bytes] of contents) writeFileSync(join(workspace, name), bytes);
  const reviewDir = join(workspace, REVIEW_TURN_DIR_NAME);
  mkdirSync(reviewDir, { recursive: true });
  writeFileSync(join(reviewDir, REVIEW_FILE_NAMES[0]), Buffer.from('review alpha bytes\n'));
  writeFileSync(join(reviewDir, REVIEW_FILE_NAMES[1]), Buffer.from('review beta bytes\n'));
}

function createFixtureSessions(home, workspace) {
  createDeliverableFiles(workspace);
  const now = Date.now();
  const childCreatedAt = now - 4850;
  const singleDeliverablePath = join(workspace, DELIVERABLE_SINGLE_NAME);
  const multiDeliverablePaths = DELIVERABLE_MULTI_NAMES.map((name) => join(workspace, name));
  const parentEvents = [
    { type: 'turn/start', seq: 0, time: now - 5500, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: now - 5490, data: { turn: 1, step: 1 } },
    {
      type: 'user/message',
      seq: 2,
      time: now - 5480,
      data: {
        id: 'msg-u-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请验证手机端会话面板与活动胶囊，并核对交付文件卡片' }],
      },
      surfaceOp: 'append',
    },
    {
      type: 'deliverables/presented',
      seq: 3,
      time: now - 5470,
      data: {
        turn: 1,
        callId: 'pwa-ui-present-single',
        files: [{ path: singleDeliverablePath, description: '年度发布会交付清单' }],
      },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: now - 5400,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'msg-a-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '已收到，这里是夹具回复。' }],
        },
        stream: [],
        usage: {
          inputTokens: 1200,
          outputTokens: 430,
          cacheReadTokens: 800,
          cacheWriteTokens: 0,
          totalTokens: 2430,
        },
      },
      surfaceOp: 'append',
    },
    { type: 'step/end', seq: 5, time: now - 5390, data: { turn: 1, step: 1 } },
    { type: 'turn/end', seq: 6, time: now - 5380, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 7, time: now - 5370, data: { turn: 2 } },
    { type: 'step/start', seq: 8, time: now - 5360, data: { turn: 2, step: 1 } },
    {
      type: 'user/message',
      seq: 9,
      time: now - 5350,
      data: {
        id: 'msg-u-2',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '请输出本轮多份交付产物' }],
      },
      surfaceOp: 'append',
    },
    {
      type: 'deliverables/presented',
      seq: 10,
      time: now - 5340,
      data: {
        turn: 2,
        callId: 'pwa-ui-present-multi',
        files: multiDeliverablePaths.map((path, index) => ({
          path,
          description: `交付文件 ${index + 1}`,
        })),
      },
    },
    {
      type: 'assistant/message',
      seq: 11,
      time: now - 5280,
      data: {
        turn: 2,
        step: 1,
        message: {
          id: 'msg-a-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '本轮交付文件已生成并声明。' }],
        },
        stream: [],
        usage: {
          inputTokens: 900,
          outputTokens: 210,
          cacheReadTokens: 600,
          cacheWriteTokens: 100,
          totalTokens: 1810,
        },
      },
      surfaceOp: 'append',
    },
    { type: 'workspace/changes', seq: 12, time: now - 5275, data: { turn: 2 } },
    { type: 'step/end', seq: 13, time: now - 5270, data: { turn: 2, step: 1 } },
    { type: 'turn/end', seq: 14, time: now - 5260, data: { turn: 2, reason: { kind: 'completed' } } },
    {
      type: 'session/title',
      seq: 15,
      time: now - 5250,
      data: { title: PARENT_SESSION_TITLE, messageSeqs: [2, 9], source: { kind: 'fallback' } },
    },
    {
      type: 'subagent/catalog',
      seq: 16,
      time: now - 5240,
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

async function assertGatewayMobileLayout(page, label, viewportWidth) {
  const state = await page.evaluate(() => {
    const roots = [...document.querySelectorAll('[class$="_root"][data-phase="active"]')];
    const root = roots.find((el) => el.getBoundingClientRect().width > 0) ?? roots[0] ?? null;
    const header = document.querySelector('[data-slot="conversation.header"] header');
    const headerRect = header === null ? null : header.getBoundingClientRect();
    return {
      rootCount: roots.length,
      scrollLeft: root === null ? null : root.scrollLeft,
      scrollWidth: root === null ? null : root.scrollWidth,
      clientWidth: root === null ? null : root.clientWidth,
      overflowX: root === null ? null : getComputedStyle(root).overflowX,
      overflowY: root === null ? null : getComputedStyle(root).overflowY,
      header: headerRect === null ? null : { left: headerRect.left, right: headerRect.right, width: headerRect.width },
      innerWidth: window.innerWidth,
    };
  });
  assert.ok(state.rootCount >= 1 && state.scrollLeft !== null, `${label}: active conversation root missing`);
  assert.equal(state.scrollLeft, 0, `${label}: conversation root scrollLeft must stay 0, got ${state.scrollLeft}`);
  assert.ok(
    state.scrollWidth !== null && state.scrollWidth <= viewportWidth,
    `${label}: conversation root scrollWidth ${state.scrollWidth} must be <= ${viewportWidth}`,
  );
  assert.equal(state.overflowX, 'clip', `${label}: conversation root computed overflow-x must be clip, got ${state.overflowX}`);
  assert.equal(state.overflowY, 'clip', `${label}: conversation root computed overflow-y must be clip, got ${state.overflowY}`);
  assert.ok(state.header !== null && state.header.width > 0, `${label}: conversation header missing`);
  assert.ok(
    state.header.left >= 0 && state.header.right <= viewportWidth,
    `${label}: conversation header [${state.header.left}, ${state.header.right}] must stay inside 0..${viewportWidth}`,
  );
  return state;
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

async function collectDeliverableState(page) {
  return page.evaluate(() => {
    const rectOf = (el) => {
      if (el === null) return null;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const cards = [...document.querySelectorAll('[data-presented-file]')].map((card) => {
      const fileName = card.querySelector('[class$="_fileName"]');
      const details = card.querySelector('[class$="_details"]');
      const actions = card.querySelector('[class$="_actions"]');
      const fileBody = card.querySelector('[class$="_fileBody"]');
      const nameStyle = fileName === null ? null : getComputedStyle(fileName);
      const actionsStyle = actions === null ? null : getComputedStyle(actions);
      const previewTitle = card.querySelector('[class$="_cardPreview"]')?.getAttribute('title') ?? null;
      return {
        name: fileName?.textContent ?? null,
        previewTitle,
        card: {
          ...rectOf(card),
          scrollWidth: card.scrollWidth,
          clientWidth: card.clientWidth,
        },
        fileName: fileName === null ? null : {
          ...rectOf(fileName),
          scrollWidth: fileName.scrollWidth,
          clientWidth: fileName.clientWidth,
          visibility: nameStyle.visibility,
          display: nameStyle.display,
          overflow: nameStyle.overflow,
          textOverflow: nameStyle.textOverflow,
          whiteSpace: nameStyle.whiteSpace,
        },
        details: details === null ? null : {
          ...rectOf(details),
          scrollWidth: details.scrollWidth,
          clientWidth: details.clientWidth,
        },
        actions: actions === null ? null : {
          ...rectOf(actions),
          scrollWidth: actions.scrollWidth,
          clientWidth: actions.clientWidth,
          flexWrap: actionsStyle.flexWrap,
          overflowX: actionsStyle.overflowX,
          overflowY: actionsStyle.overflowY,
        },
        fileBodyWidth: fileBody?.getBoundingClientRect().width ?? null,
      };
    });
    const rows = [...document.querySelectorAll('[data-presented-files-row]')].map((row) => ({
      single: row.getAttribute('data-single'),
      cardCount: row.querySelectorAll('[data-presented-file]').length,
      scrollWidth: row.scrollWidth,
      clientWidth: row.clientWidth,
      toggle: (() => {
        const toggle = row.parentElement?.querySelector('[class$="_toggle"]');
        return toggle === null || toggle === undefined ? null : {
          text: toggle.textContent?.trim() ?? '',
          expanded: toggle.getAttribute('aria-expanded'),
        };
      })(),
    }));
    const chatFlow = document.querySelector('[data-chat-flow]');
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      cards,
      rows,
      chatFlow: chatFlow === null ? null : { scrollWidth: chatFlow.scrollWidth, clientWidth: chatFlow.clientWidth },
    };
  });
}

async function collectTurnTailState(page) {
  return page.evaluate(() => {
    const rectOf = (el) => {
      if (el === null) return null;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height };
    };
    const rows = [...document.querySelectorAll('[data-chat-flow-kind="turn-tail"]')].map((flow) => {
      const tailRoot = flow.querySelector('[data-turn-tail]');
      const actions = tailRoot === null
        ? null
        : [...tailRoot.querySelectorAll('[class$="_actions"]')].find((el) => el.querySelector('[class$="_endInfo"]') !== null) ?? null;
      const endInfo = actions === null ? null : actions.querySelector('[class$="_endInfo"]');
      const usage = endInfo === null ? null : endInfo.querySelector('button[aria-haspopup="dialog"]');
      const clock = actions === null ? null : actions.querySelector('[class$="_timeEnd"]');
      const actionsStyle = actions === null ? null : getComputedStyle(actions);
      const endInfoStyle = endInfo === null ? null : getComputedStyle(endInfo);
      const clockStyle = clock === null ? null : getComputedStyle(clock);
      const clockLineHeight = clockStyle === null ? 0 : Number.parseFloat(clockStyle.lineHeight);
      const clockRects = clock === null ? 0 : clock.getClientRects().length;
      return {
        turn: flow.getAttribute('data-chat-flow-kind') === 'turn-tail' ? flow.querySelector('[data-turn-tail]')?.getAttribute('data-turn-tail') ?? null : null,
        opacity: actionsStyle?.opacity ?? null,
        flexWrap: actionsStyle?.flexWrap ?? null,
        overflowX: actionsStyle?.overflowX ?? null,
        overflowY: actionsStyle?.overflowY ?? null,
        actions: actions === null ? null : {
          ...rectOf(actions),
          scrollWidth: actions.scrollWidth,
          clientWidth: actions.clientWidth,
          height: actions.getBoundingClientRect().height,
        },
        endInfo: endInfo === null ? null : {
          ...rectOf(endInfo),
          display: endInfoStyle?.display ?? null,
          flexGrow: endInfoStyle?.flexGrow ?? null,
          flexShrink: endInfoStyle?.flexShrink ?? null,
        },
        usage: usage === null ? null : rectOf(usage),
        clock: clock === null ? null : {
          ...rectOf(clock),
          text: (clock.textContent ?? '').trim(),
          whiteSpace: clockStyle?.whiteSpace ?? null,
          overflowWrap: clockStyle?.overflowWrap ?? null,
          wordBreak: clockStyle?.wordBreak ?? null,
          flexGrow: clockStyle?.flexGrow ?? null,
          flexShrink: clockStyle?.flexShrink ?? null,
          lineHeight: Number.isFinite(clockLineHeight) ? clockLineHeight : null,
          lineRects: clockRects,
          scrollWidth: clock.scrollWidth,
          clientWidth: clock.clientWidth,
        },
      };
    });
    const cards = [...document.querySelectorAll('[data-presented-file]')].map((card) => {
      const fileName = card.querySelector('[class$="_fileName"]');
      const details = card.querySelector('[class$="_details"]');
      const actions = card.querySelector('[class$="_actions"]');
      return {
        card: { ...rectOf(card), scrollWidth: card.scrollWidth, clientWidth: card.clientWidth },
        fileName: rectOf(fileName),
        details: rectOf(details),
        actions: rectOf(actions),
      };
    });
    return {
      innerWidth: window.innerWidth,
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      rows,
      cards,
    };
  });
}

async function checkTurnTailUsageAtViewport(page, { viewportWidth, theme, shot, prefix }) {
  await page.waitForSelector('[data-chat-flow-kind="turn-tail"]', { state: 'visible', timeout: 12000 });
  await waitUntil(async () => {
    const state = await collectTurnTailState(page);
    return state.rows.length >= 2 && state.rows.every((row) => row.usage !== null && row.clock !== null);
  }, 8000, `turn-tail usage at ${viewportWidth}px`);
  await page.evaluate(() => {
    const flow = document.querySelectorAll('[data-chat-flow-kind="turn-tail"]')[0];
    flow?.scrollIntoView({ block: 'start', inline: 'nearest' });
  });
  await page.waitForTimeout(250);
  const state = await collectTurnTailState(page);
  const label = `turn-tail@${viewportWidth}px.${theme}`;
  assert.ok(state.rows.length >= 2, `${label}: expected both parent turn tails, got ${state.rows.length}`);
  assert.ok(state.docScrollWidth <= state.innerWidth, `${label}: document scrollWidth ${state.docScrollWidth} > innerWidth ${state.innerWidth}`);
  assert.ok(state.bodyScrollWidth <= state.innerWidth, `${label}: body scrollWidth ${state.bodyScrollWidth} > innerWidth ${state.innerWidth}`);
  for (const [index, row] of state.rows.entries()) {
    const where = `${label} turn#${row.turn ?? index + 1}`;
    assert.ok(row.actions !== null, `${where}: message action row missing`);
    assert.ok(row.usage !== null, `${where}: usage panel trigger missing (fixture token usage did not render TurnUsagePanel)`);
    assert.ok(row.clock !== null, `${where}: 24h clock missing`);
    assert.equal(row.opacity, '1', `${where}: action row opacity ${String(row.opacity)} must be 1`);
    assert.equal(row.flexWrap, 'wrap', `${where}: action row flex-wrap must be wrap, got ${String(row.flexWrap)}`);
    assert.equal(row.overflowX, 'visible', `${where}: action row overflow-x ${String(row.overflowX)} must be visible`);
    assert.equal(row.overflowY, 'visible', `${where}: action row overflow-y ${String(row.overflowY)} must be visible`);
    assert.ok(row.actions.height >= 28, `${where}: action row height ${row.actions.height} collapsed below one row`);
    assert.ok(row.actions.scrollWidth <= row.actions.clientWidth + 1, `${where}: action row overflows horizontally (${row.actions.scrollWidth} > ${row.actions.clientWidth})`);
    assert.ok(row.actions.left >= -1 && row.actions.right <= viewportWidth + 1, `${where}: action row outside viewport (${row.actions.left}..${row.actions.right} vs ${viewportWidth})`);
    assert.ok(row.endInfo !== null, `${where}: _endInfo group missing`);
    assert.match(row.endInfo.display ?? '', /^(?:inline-)?flex$/u, `${where}: _endInfo display ${String(row.endInfo.display)}`);
    assert.equal(row.endInfo.flexShrink, '0', `${where}: _endInfo flex-shrink ${String(row.endInfo.flexShrink)} must be 0`);
    assert.ok(row.endInfo.width > 0 && row.endInfo.right <= viewportWidth + 1, `${where}: _endInfo outside viewport (${JSON.stringify(row.endInfo)})`);
    assert.ok(row.usage.width >= 12 && row.usage.height > 0, `${where}: usage trigger collapsed (${JSON.stringify(row.usage)})`);
    assert.match(row.clock.text, /\b(?:[01]\d|2[0-3]):[0-5]\d$/u, `${where}: clock text ${JSON.stringify(row.clock.text)} is not a 24h HH:mm stamp`);
    assert.equal(row.clock.whiteSpace, 'nowrap', `${where}: clock white-space ${String(row.clock.whiteSpace)}`);
    assert.equal(row.clock.overflowWrap, 'normal', `${where}: clock overflow-wrap ${String(row.clock.overflowWrap)}`);
    assert.equal(row.clock.wordBreak, 'normal', `${where}: clock word-break ${String(row.clock.wordBreak)}`);
    assert.equal(row.clock.flexShrink, '0', `${where}: clock flex-shrink ${String(row.clock.flexShrink)} must be 0`);
    assert.equal(row.clock.lineRects, 1, `${where}: clock wrapped onto ${row.clock.lineRects} line boxes`);
    if (row.clock.lineHeight !== null) {
      assert.ok(row.clock.height <= row.clock.lineHeight * 1.5, `${where}: clock height ${row.clock.height} exceeds one line (${row.clock.lineHeight})`);
    } else {
      assert.ok(row.clock.height > 0 && row.clock.height <= 28, `${where}: clock height ${row.clock.height} is not single-line`);
    }
    assert.ok(row.clock.scrollWidth <= row.clock.clientWidth + 1, `${where}: clock clipped or ellipsized (${row.clock.scrollWidth} > ${row.clock.clientWidth})`);
    assert.ok(row.clock.left >= -1 && row.clock.right <= viewportWidth + 1, `${where}: clock outside viewport (${row.clock.left}..${row.clock.right})`);
  }
  assert.ok(state.cards.length >= 5, `${label}: expected deliverable cards to remain rendered, got ${state.cards.length}`);
  for (const [index, card] of state.cards.entries()) {
    const where = `${label} card#${index + 1}`;
    assert.ok(card.fileName !== null && card.fileName.width >= 80, `${where}: turn tail squeezed _fileName to ${card.fileName?.width}`);
    assert.ok(card.details !== null && card.details.width >= 80, `${where}: turn tail squeezed _details to ${card.details?.width}`);
    assert.ok(card.card.scrollWidth <= card.card.clientWidth + 1, `${where}: card overflows horizontally (${card.card.scrollWidth} > ${card.card.clientWidth})`);
    assert.ok(card.actions !== null && card.actions.width < card.card.width / 2, `${where}: card actions width ${card.actions?.width} not isolated inside ${card.card.width}`);
  }
  await shot(`${prefix}-turn-tail`);
  return `turn-tails=${state.rows.length} usage=${state.rows.map((row) => row.clock?.text).join(',')} actionOpacity=${state.rows.map((row) => row.opacity).join(',')} cards=${state.cards.length}`;
}

function assertDeliverableCardState(state, { label, viewportWidth, complete, narrow }) {
  const expectedVisible = complete
    ? DELIVERABLE_NAMES
    : [DELIVERABLE_SINGLE_NAME, ...DELIVERABLE_MULTI_NAMES.slice(0, 4)];
  const expectedSet = new Set(expectedVisible);
  assert.equal(state.cards.length, expectedVisible.length, `${label}: expected ${expectedVisible.length} deliverable cards, got ${state.cards.length}`);
  assert.ok(state.docScrollWidth <= state.innerWidth, `${label}: document scrollWidth ${state.docScrollWidth} > innerWidth ${state.innerWidth}`);
  assert.ok(state.bodyScrollWidth <= state.innerWidth, `${label}: body scrollWidth ${state.bodyScrollWidth} > innerWidth ${state.innerWidth}`);
  assert.ok(state.chatFlow === null || state.chatFlow.scrollWidth <= state.chatFlow.clientWidth + 1, `${label}: chat flow horizontal overflow ${state.chatFlow?.scrollWidth} > ${state.chatFlow?.clientWidth}`);
  assert.equal(state.rows.length, 2, `${label}: expected one single-result and one multi-result delivery row, got ${state.rows.length}`);
  const singleRow = state.rows.find((row) => row.single === 'true');
  const multiRow = state.rows.find((row) => row.single !== 'true');
  assert.ok(singleRow !== undefined && singleRow.cardCount === 1, `${label}: single delivery row must render one card`);
  assert.ok(multiRow !== undefined && multiRow.cardCount === (complete ? 5 : 4), `${label}: multi delivery row must render ${complete ? 5 : 4} cards, got ${multiRow?.cardCount}`);
  assert.ok(multiRow.toggle !== null && multiRow.toggle.text.length > 0, `${label}: multi delivery row must expose the fold toggle`);
  if (!complete) assert.ok(multiRow.toggle.text.includes('5'), `${label}: collapsed fold toggle must name the 5 delivered files, got ${JSON.stringify(multiRow.toggle.text)}`);
  assert.equal(multiRow.toggle.expanded, complete ? 'true' : 'false', `${label}: fold toggle aria-expanded must be ${complete}`);
  for (const row of state.rows) {
    assert.ok(row.scrollWidth <= row.clientWidth + 1, `${label}: delivery row horizontal overflow ${row.scrollWidth} > ${row.clientWidth}`);
  }
  const seen = new Set();
  for (const card of state.cards) {
    const where = `${label} card ${JSON.stringify(card.name)}`;
    assert.ok(card.name !== null && expectedSet.has(card.name), `${where}: unexpected file title`);
    assert.equal(
      card.name,
      typeof card.previewTitle === 'string' ? card.previewTitle.split(/[\\/]/).pop() : null,
      `${where}: fileName text must equal the card's file basename`,
    );
    assert.ok(!seen.has(card.name), `${where}: duplicate file title`);
    seen.add(card.name);
    assert.ok(card.fileName !== null, `${where}: missing [class$="_fileName"]`);
    assert.ok(card.fileName.width >= 80, `${where}: fileName width ${card.fileName.width} < 80`);
    assert.ok(card.fileName.height > 0, `${where}: fileName height ${card.fileName.height} <= 0`);
    assert.equal(card.fileName.visibility, 'visible', `${where}: fileName visibility ${card.fileName.visibility}`);
    assert.notEqual(card.fileName.display, 'none', `${where}: fileName display none`);
    assert.ok(card.card.scrollWidth <= card.card.clientWidth + 1, `${where}: card horizontal overflow ${card.card.scrollWidth} > ${card.card.clientWidth}`);
    assert.ok(card.card.left >= -1 && card.card.right <= viewportWidth + 1, `${where}: card outside viewport (${card.card.left}..${card.card.right} vs ${viewportWidth})`);
    assert.ok(card.details !== null && card.details.width >= 80, `${where}: details width ${card.details?.width} < 80`);
    assert.ok(card.actions !== null, `${where}: missing [class$="_actions"]`);
    assert.ok(card.actions.width < card.card.width / 2, `${where}: card actions width ${card.actions.width} is not isolated inside card width ${card.card.width}`);
    assert.equal(card.actions.flexWrap, 'nowrap', `${where}: card actions flex-wrap ${card.actions.flexWrap}`);
    assert.equal(card.actions.overflowX, 'visible', `${where}: card actions overflow-x ${card.actions.overflowX}`);
    assert.equal(card.actions.overflowY, 'visible', `${where}: card actions overflow-y ${card.actions.overflowY}`);
    if (narrow && DELIVERABLE_LONG_NAMES.has(card.name)) {
      assert.equal(card.fileName.textOverflow, 'ellipsis', `${where}: long fileName must ellipsize`);
      assert.equal(card.fileName.whiteSpace, 'nowrap', `${where}: long fileName must stay single-line`);
      assert.equal(card.fileName.overflow, 'hidden', `${where}: long fileName must clip overflow`);
      assert.ok(card.fileName.scrollWidth > card.fileName.clientWidth, `${where}: long fileName did not truncate (${card.fileName.scrollWidth} <= ${card.fileName.clientWidth})`);
    }
  }
  assert.deepEqual([...seen].sort(), [...expectedSet].sort(), `${label}: rendered file titles do not match the fixture deliveries`);
}

async function checkDeliverablesAtViewport(page, { viewportWidth, theme, narrow, shot }) {
  const label = `deliverables@${viewportWidth}px.${theme}`;
  await page.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
  await waitUntil(async () => (await page.locator('[data-presented-file]').count()) === 5, 6000, `${label} collapsed cards`);
  await page.waitForTimeout(300);
  const collapsed = await collectDeliverableState(page);
  assertDeliverableCardState(collapsed, { label: `${label}.collapsed`, viewportWidth, complete: false, narrow });
  await page.evaluate(() => {
    const row = document.querySelector('[data-presented-files-row][data-single="true"]');
    row?.scrollIntoView({ block: 'center', inline: 'nearest' });
  });
  await page.waitForTimeout(250);
  await shot(`deliverables-${viewportWidth}-${theme}-single`);

  await page.evaluate(() => {
    const row = document.querySelector('[data-presented-files-row]:not([data-single="true"])');
    row?.scrollIntoView({ block: 'center', inline: 'nearest' });
  });
  await page.waitForTimeout(250);
  const toggle = page.locator('[data-presented-files-row]:not([data-single="true"]) ~ [class$="_toggle"]').first();
  assert.ok((await toggle.count()) > 0, `${label}: multi-deliverable fold toggle is missing`);
  await toggle.click({ timeout: 3000 });
  await waitUntil(async () => (await page.locator('[data-presented-file]').count()) === 6, 5000, `${label} expanded cards`);
  await page.waitForTimeout(300);
  const expanded = await collectDeliverableState(page);
  assertDeliverableCardState(expanded, { label: `${label}.expanded`, viewportWidth, complete: true, narrow });
  await page.evaluate(() => {
    const row = document.querySelector('[data-presented-files-row]:not([data-single="true"])');
    row?.scrollIntoView({ block: 'center', inline: 'nearest' });
  });
  await page.waitForTimeout(250);
  await shot(`deliverables-${viewportWidth}-${theme}-multi`);

  const cards = expanded.cards.map((card) => ({
    name: card.name,
    cardWidth: Number(card.card.width.toFixed(1)),
    fileNameWidth: Number(card.fileName.width.toFixed(1)),
    fileNameHeight: Number(card.fileName.height.toFixed(1)),
    cardOverflow: card.card.scrollWidth - card.card.clientWidth,
    actionsWidth: Number(card.actions.width.toFixed(1)),
  }));
  const widths = cards.map((card) => card.fileNameWidth);
  const maxCardOverflow = Math.max(...cards.map((card) => card.cardOverflow));
  return `viewport=${viewportWidth} collapsed=${collapsed.cards.length} expanded=${expanded.cards.length} cards=${JSON.stringify(cards)} minFileName=${Math.min(...widths)} maxCardOverflow=${maxCardOverflow}`;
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

  await recordCheck(`${prefix}.local-direct-no-via-gateway`, async () => {
    const state = await page.evaluate(() => ({
      marker: document.documentElement.getAttribute('data-zr-via-gateway'),
      pwaContext: typeof window.__DSH_PWA__ !== 'undefined',
    }));
    assert.equal(state.marker, null, 'local direct page must not carry data-zr-via-gateway');
    assert.equal(state.pwaContext, false, 'local direct page must not run gateway PWA bootstrap');
    return 'local direct page unmarked';
  });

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

  await recordCheck(`${prefix}.turn-tail-usage`, async () => {
    return checkTurnTailUsageAtViewport(page, { viewportWidth: 390, theme, shot, prefix });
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

  await recordCheck(`${prefix}.deliverables-cards`, async () => {
    return checkDeliverablesAtViewport(page, { viewportWidth: 390, theme, narrow: true, shot });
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

async function runNarrowDeliverablesFlow(browser, authUrl, width, theme, shotsDir) {
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    screen: { width, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: theme,
    userAgent: IPHONE_UA,
  });
  registerCleanup(() => context.close());
  const page = await context.newPage();
  const { shot } = makePageHelpers(page, shotsDir);
  const prefix = `phone${width}.${theme}`;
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
  await dismissBlockingUi(page);
  await enterFixtureSession(page);
  await recordCheck(`${prefix}.turn-tail-usage`, async () => {
    return checkTurnTailUsageAtViewport(page, { viewportWidth: width, theme, shot, prefix });
  });
  await recordCheck(`${prefix}.deliverables-cards`, async () => {
    return checkDeliverablesAtViewport(page, { viewportWidth: width, theme, narrow: true, shot });
  });
  await context.close().catch(() => {});
}


function gatewayRequest(port, { method = 'GET', path, headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }),
        ...headers,
      },
      agent: false,
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        let json
        try { json = JSON.parse(raw.toString('utf8')) } catch { json = undefined }
        resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, raw, text: raw.toString('utf8'), json })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

async function pairGatewayWebDevice(gatewayPort, name) {
  const gen = await gatewayRequest(gatewayPort, { method: 'POST', path: '/lan-gate/pair', body: {} })
  assert.equal(gen.status, 200, `gateway /lan-gate/pair failed: ${gen.status} ${gen.text}`)
  assert.equal(typeof gen.json?.code, 'string', 'gateway pairing code missing')
  const claim = await gatewayRequest(gatewayPort, {
    method: 'POST',
    path: '/lan-gate/pair/claim',
    headers: { 'user-agent': ANDROID_CHROMIUM_UA },
    body: { code: gen.json.code, name },
  })
  assert.equal(claim.status, 200, `gateway /lan-gate/pair/claim failed: ${claim.status} ${claim.text}`)
  const setCookie = claim.headers['set-cookie'] ?? []
  const pair = String(setCookie[0] ?? '').split(';')[0]
  assert.match(pair, /^lg_device=[^;]+$/u, `gateway did not issue a device cookie: ${JSON.stringify(setCookie)}`)
  const eq = pair.indexOf('=')
  return { name: pair.slice(0, eq), value: pair.slice(eq + 1) }
}

const isShareLabel = (text) => /^(?:分享|Share)$/u.test(text.trim())
const isShareOrSaveLabel = (text) => /^(?:分享 \/ 保存|Share \/ Save)$/u.test(text.trim())
const isDownloadLabel = (text) => /^(?:下载|Download)$/u.test(text.trim())
const isReadyLabel = (text) => /^(?:点此分享|Tap to share)$/u.test(text.trim())

async function runGatewayFlow(browser, gatewayPort, workspace, shotsDir) {
  let lastProbe = 'no probe'
  let gatewayStatus
  try {
    gatewayStatus = await waitUntil(async () => {
      try {
        const res = await gatewayRequest(gatewayPort, { path: '/lan-gate/status' })
        lastProbe = `status=${res.status} body=${res.text.slice(0, 120)}`
        return res.status === 200 && res.json?.state === 'running'
      } catch (error) {
        lastProbe = `error=${error instanceof Error ? error.message : String(error)}`
        return false
      }
    }, 15000, 'gateway child ready')
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}; last probe: ${lastProbe}`)
  }
  assert.ok(gatewayStatus, 'gateway status must answer running')
  const device = await pairGatewayWebDevice(gatewayPort, 'pwa-ui-gateway-phone')
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    screen: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: 'light',
    userAgent: ANDROID_CHROMIUM_UA,
    acceptDownloads: true,
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' },
  })
  registerCleanup(() => context.close());
  await context.addCookies([{ name: device.name, value: device.value, url: `http://127.0.0.1:${gatewayPort}/`, httpOnly: true, sameSite: 'Lax' }]);
  await context.addInitScript(() => {
    window.__zrShareCalls = [];
    window.__zrClickLog = [];
    window.__zrShareMode = 'resolve';
    window.__zrInClick = false;
    window.addEventListener('click', (event) => {
      window.__zrClickLog.push({ target: event.target?.tagName ?? '', at: Date.now() });
      window.__zrInClick = true;
      setTimeout(() => { window.__zrInClick = false; }, 0);
    }, true);
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data) => {
        window.__zrShareCalls.push({
          sync: window.__zrInClick,
          files: (data?.files ?? []).map((file) => ({ name: file.name, type: file.type, size: file.size })),
        });
        if (window.__zrShareMode === 'not-allowed') throw new DOMException('blocked', 'NotAllowedError');
        if (window.__zrShareMode === 'abort') throw new DOMException('aborted', 'AbortError');
      },
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: (data) => Array.isArray(data?.files) && data.files.length === 1,
    });
  });
  const page = await context.newPage();
  const { shot } = makePageHelpers(page, shotsDir);
  const prefix = 'gateway';
  let gatewayTicketDownloadUrl = null;
  const reviewTurnDir = join(workspace, REVIEW_TURN_DIR_NAME);
  const reviewSummary = {
    turn: 2,
    cwd: reviewTurnDir,
    files: REVIEW_FILE_NAMES.map((name, index) => ({
      path: name,
      display: name,
      added: index + 1,
      deleted: 0,
    })),
    total: REVIEW_FILE_NAMES.length,
    added: 3,
    deleted: 0,
  };
  await context.route('**/api/changes.summary**', async (route, request) => {
    const url = new URL(request.url());
    if (url.searchParams.get('sessionId') === PARENT_SESSION_ID && url.searchParams.get('seq') === '12') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(reviewSummary),
      });
      return;
    }
    await route.continue();
  });
  await context.route('**/api/changes.diff**', async (route, request) => {
    const url = new URL(request.url());
    if (url.searchParams.get('sessionId') === PARENT_SESSION_ID && url.searchParams.get('seq') === '12') {
      const index = Number(url.searchParams.get('index') ?? '0');
      const fileName = REVIEW_FILE_NAMES[index] ?? REVIEW_FILE_NAMES[0];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'text',
          path: fileName,
          display: fileName,
          before: true,
          after: true,
          coarse: false,
          hunks: [{
            oldStart: 1,
            oldLines: 0,
            newStart: 1,
            newLines: index === 0 ? 1 : 2,
            lines: index === 0 ? ['+review alpha line'] : ['+review beta line 1', '+review beta line 2'],
          }],
        }),
      });
      return;
    }
    await route.continue();
  });
  await page.goto(`http://127.0.0.1:${gatewayPort}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await waitUntil(async () => page.evaluate(() => {
    const html = document.documentElement;
    return html.getAttribute('data-zr-via-gateway') === '1'
      || document.querySelector('[data-mobile-nav="home"]') !== null
      || document.querySelector('[data-chat-flow]') !== null;
  }), 25000, 'gateway app served');
  await page.waitForSelector('[data-mobile-nav="home"], [data-chat-flow]', { state: 'visible', timeout: 25000 });
  await dismissBlockingUi(page);
  await page.waitForFunction(
    () => document.querySelectorAll('[data-mobile-nav="home-row"]').length > 0
      || document.querySelector('[data-mobile-nav="home-empty"]') !== null
      || document.querySelector('[data-chat-flow]') !== null,
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(350);
  await dismissBlockingUi(page);

  await recordCheck(`${prefix}.marker-settings-and-host-wall`, async () => {
    const marker = await page.evaluate(() => document.documentElement.getAttribute('data-zr-via-gateway'));
    assert.equal(marker, '1', 'gateway page must stamp html[data-zr-via-gateway="1"]');
    assert.ok(await page.locator('[data-mobile-nav="home-settings"]').count() > 0, 'gateway home-settings missing before wall check');
    await page.locator('[data-mobile-nav="home-settings"]').click({ timeout: 4000 });
    await page.waitForSelector('[data-shortcut-modal="settings"]', { state: 'visible', timeout: 5000 });
    const settings = await page.evaluate(() => {
      const targets = [...document.querySelectorAll('[data-slot="settings.action"] [data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-settings-general"]')];
      return targets.map((el) => ({ display: getComputedStyle(el).display, visible: el.getBoundingClientRect().width > 0 }));
    });
    assert.ok(settings.length >= 1, 'settings document action slot item was not rendered through gateway');
    for (const item of settings) {
      assert.equal(item.display, 'none', `settings document action must be hidden through gateway, got ${item.display}`);
    }
    const guard = await page.evaluate(async () => {
      const raw = async (url, init) => {
        const res = await fetch(url, init);
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { json = undefined; }
        return { status: res.status, text, json };
      };
      const post = (url, body) => raw(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const rpc = (url, rpcId) => post(url, {
        type: 'client-request',
        rpcId,
        method: url.slice('/api/'.length),
        payload: {},
      });
      return {
        presentHost: await raw('/api/present.host'),
        presentGet: await raw('/api/present.open?sessionId=pwa-ui-parent&seq=3&index=0'),
        changesGet: await raw('/api/changes.open?sessionId=pwa-ui-parent&seq=3&index=0'),
        presentPost: await post('/api/present.open?sessionId=pwa-ui-parent&seq=3&index=0&action=reveal', {}),
        changesPost: await post('/api/changes.open?sessionId=pwa-ui-parent&seq=3&index=0', {}),
        apps: await raw('/open-in-app/apps', { headers: { accept: 'application/json' } }),
        open: await post('/open-in-app/open', { app: 'finder', path: '/tmp' }),
        icon: await raw('/open-in-app/icon/finder'),
        openExternal: await post('/sidebar/api/open.external', { sessionId: 'pwa-ui-parent', url: 'https://example.test/' }),
        canOpen: await rpc('/api/desktopFiles/canOpen', 'gw-can-open'),
        applications: await rpc('/api/desktopFiles/applications', 'gw-apps'),
        desktopOpen: await rpc('/api/desktopFiles/open', 'gw-open'),
        pick: await rpc('/api/directoryPicker/pick', 'gw-pick'),
        openSettings: await rpc('/api/settings/openSettingsDocument', 'gw-settings'),
        list: await rpc('/api/directoryPicker/list', 'gw-list'),
        createDirectory: await rpc('/api/directoryPicker/createDirectory', 'gw-create'),
      };
    });
    assert.equal(guard.presentHost.status, 200, '/api/present.host must stay available');
    assert.equal(typeof guard.presentHost.json?.available, 'boolean', '/api/present.host must not be replaced by []');
    assert.deepEqual(guard.presentGet.json, [], 'GET /api/present.open returns [] via gateway');
    assert.deepEqual(guard.changesGet.json, [], 'GET /api/changes.open returns [] via gateway');
    for (const [label, res] of [['presentPost', guard.presentPost], ['changesPost', guard.changesPost], ['open', guard.open], ['openExternal', guard.openExternal]]) {
      assert.equal(res.status, 403, `${label} via-gateway wall status`);
      assert.equal(res.json?.error?.code, 'via-gateway', `${label} via-gateway wall code`);
    }
    assert.deepEqual(guard.apps.json, { apps: [] }, 'GET /open-in-app/apps returns an empty catalog');
    assert.equal(guard.icon.status, 404, 'GET /open-in-app/icon/... is 404 via gateway');
    assert.equal(guard.icon.json?.error?.code, 'via-gateway', 'icon refusal code');
    const expectedRpc = [
      ['canOpen', { ok: true, value: false }, 'gw-can-open'],
      ['applications', { ok: true, value: [] }, 'gw-apps'],
      ['desktopOpen', { ok: false, error: { code: 'via-gateway', message: 'Host desktop file actions are unavailable over remote access', details: {} } }, 'gw-open'],
      ['pick', { ok: false, error: { code: 'via-gateway', message: 'Native host directory picker is unavailable over remote access', details: {} } }, 'gw-pick'],
      ['openSettings', { ok: false, error: { code: 'via-gateway', message: 'Opening host configuration files is unavailable over remote access', details: {} } }, 'gw-settings'],
    ];
    for (const [key, result, rpcId] of expectedRpc) {
      assert.equal(guard[key].status, 200, `${key} HTTP 200 Typert response`);
      assert.deepEqual(guard[key].json, { type: 'server-response', rpcId, result }, `${key} Typert envelope`);
    }
    for (const key of ['list', 'createDirectory']) {
      assert.ok(!(guard[key].status === 403 && String(guard[key].text).includes('via-gateway')), `directoryPicker ${key} must pass the via wall`);
    }
    await closeOverlays(page);
    return 'marker=1 settings-doc hidden, host actions walled';
  });

  await recordCheck(`${prefix}.enter-session`, async () => {
    if (await page.locator('[data-chat-flow]').count() === 0) await enterFixtureSession(page);
    await page.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
    await waitUntil(async () => (await page.locator('[data-presented-file]').count()) === 5, 6000, 'gateway collapsed deliverable cards');
    await page.waitForTimeout(300);
    return `session fixture loaded through gateway with ${await page.locator('[data-presented-file]').count()} cards`;
  });

  await recordCheck(`${prefix}.deliverable-actions`, async () => {
    const cards = await page.evaluate(() => [...document.querySelectorAll('[data-presented-file]')].map((card) => ({
      name: card.querySelector('[class$="_fileName"]')?.textContent ?? '',
      buttons: [...card.querySelectorAll('[data-zr-file-action]')].map((button) => ({
        mode: button.getAttribute('data-zr-file-action'),
        phase: button.getAttribute('data-phase'),
        text: (button.textContent ?? '').trim(),
        display: getComputedStyle(button).display,
      })),
      openTargets: [...card.querySelectorAll('[data-open-target]')].map((el) => getComputedStyle(el).display),
    })));
    assert.equal(cards.length, 5, 'gateway session shows the five folded fixture cards');
    const byName = new Map(cards.map((card) => [card.name, card]));
    for (const card of cards) {
      assert.equal(card.buttons.length, 1, `${card.name} must have exactly one compact smart file button: ${JSON.stringify(card.buttons)}`);
      const button = card.buttons[0];
      assert.equal(button.mode, 'smart', `${card.name} smart button mode`);
      assert.notEqual(button.display, 'none', `${card.name} smart button display ${button.display}`);
      for (const display of card.openTargets) assert.equal(display, 'none', `${card.name} open-in-app host control must be hidden via gateway`);
    }
    const docx = byName.get(DELIVERABLE_SINGLE_NAME);
    const pdf = byName.get(DELIVERABLE_MULTI_NAMES[0]);
    const png = byName.get(DELIVERABLE_MULTI_NAMES[1]);
    const md = byName.get(DELIVERABLE_MULTI_NAMES[3]);
    assert.ok(docx !== undefined && pdf !== undefined && png !== undefined && md !== undefined, 'fixture cards missing');
    for (const [label, card] of [['docx', docx], ['md', md]]) {
      assert.ok(isDownloadLabel(card.buttons[0].text), `${label} on Android Chromium must show download, got ${JSON.stringify(card.buttons[0].text)}`);
    }
    for (const [label, card] of [['pdf', pdf], ['png', png]]) {
      assert.ok(isShareLabel(card.buttons[0].text), `${label} on Android Chromium must show share, got ${JSON.stringify(card.buttons[0].text)}`);
    }
    const allOpenTargets = await page.evaluate(() => [...document.querySelectorAll('[data-open-target]')].map((el) => getComputedStyle(el).display));
    for (const display of allOpenTargets) assert.equal(display, 'none', 'every [data-open-target] must be hidden through gateway');
    await shot('gateway-deliverables-390');
    return `cards=${cards.length} docx=${docx.buttons[0].text} pdf=${pdf.buttons[0].text} png=${png.buttons[0].text}`;
  });

  await recordCheck(`${prefix}.ticket-stream-download`, async () => {
    const card = page.locator('[data-presented-file]').filter({ hasText: DELIVERABLE_SINGLE_NAME }).first();
    const button = card.locator('[data-zr-file-action]').first();
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 12000 }),
      button.click({ timeout: 4000 }),
    ]);
    assert.match(download.url(), /\/_dsh\/zen-remote\/file-download\?ticket=/u, `download must use the ticket streaming endpoint, got ${download.url()}`);
    assert.equal(download.suggestedFilename(), DELIVERABLE_SINGLE_NAME, 'download filename must be the sanitized original file name');
    const failure = await download.failure();
    assert.equal(failure, null, `real browser download must complete successfully, failure=${JSON.stringify(failure)}`);
    const savedPath = await download.path();
    assert.ok(savedPath !== null, 'download path unavailable');
    const saved = readFileSync(savedPath, 'utf8');
    assert.equal(saved, 'Fixture Word deliverable for the mobile card contract.\n', 'downloaded bytes must match the host fixture');
    gatewayTicketDownloadUrl = download.url();
    await waitUntil(async () => (await button.getAttribute('data-phase')) === 'idle', 3000, 'download button idle after ticket start').catch(() => {});
    const layout = await assertGatewayMobileLayout(page, 'gateway ticket download', 390);
    return `download ${download.suggestedFilename()} via ticket; scrollLeft=${layout.scrollLeft} scrollWidth=${layout.scrollWidth}`;
  });

  await recordCheck(`${prefix}.ticket-stream-fetch-headers`, async () => {
    assert.ok(gatewayTicketDownloadUrl !== null, 'ticket download URL was not captured');
    const state = await page.evaluate(async (url) => {
      const collect = async (response) => {
        const headers = {};
        response.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
        return { status: response.status, headers, bytes: Array.from(new Uint8Array(await response.arrayBuffer())) };
      };
      return {
        full: await collect(await fetch(url)),
        range: await collect(await fetch(url, { headers: { Range: 'bytes=0-3' } })),
      };
    }, gatewayTicketDownloadUrl);
    const fullText = Buffer.from(state.full.bytes).toString('utf8');
    assert.equal(state.full.status, 200);
    assert.equal(state.full.headers['content-type'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    assert.match(state.full.headers['content-disposition'] ?? '', /^attachment; filename="[^\n]+"; filename\*=UTF-8''/u);
    assert.equal(state.full.headers['x-content-type-options'], 'nosniff');
    assert.equal(state.full.headers['cache-control'], 'no-store, private');
    assert.equal(state.full.headers['referrer-policy'], 'no-referrer');
    assert.equal(state.full.headers['content-security-policy'], "sandbox; default-src 'none'");
    assert.equal(state.full.headers['accept-ranges'], 'bytes');
    assert.equal(fullText, 'Fixture Word deliverable for the mobile card contract.\n');
    assert.equal(state.range.status, 206);
    assert.equal(state.range.headers['content-range'], `bytes 0-3/${state.full.bytes.length}`);
    assert.equal(state.range.headers['content-length'], '4');
    assert.equal(Buffer.from(state.range.bytes).toString('utf8'), fullText.slice(0, 4));
    assert.equal(state.range.headers['cache-control'], 'no-store, private');
    return `headers + range ${state.range.headers['content-range']}`;
  });

  await recordCheck(`${prefix}.share-ready-and-sync-retry`, async () => {
    const card = page.locator('[data-presented-file]').filter({ hasText: DELIVERABLE_MULTI_NAMES[0] }).first();
    const button = card.locator('[data-zr-file-action]').first();
    const workspaceRequests = [];
    const onRequest = (request) => {
      if (request.url().includes('/api/workspaceFiles')) workspaceRequests.push(request.url());
    };
    page.on('request', onRequest);
    await page.evaluate(() => { window.__zrShareMode = 'not-allowed'; });
    const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');
    await button.click({ timeout: 4000 });
    await waitUntil(async () => {
      const state = await button.evaluate((el) => ({ phase: el.getAttribute('data-phase'), text: (el.textContent ?? '').trim() }));
      return state.phase === 'ready' && isReadyLabel(state.text);
    }, 6000, 'share NotAllowedError ready state');
    const first = await page.evaluate(() => ({
      calls: window.__zrShareCalls.slice(),
      label: [...document.querySelectorAll('[data-zr-file-action="smart"]')].map((el) => (el.textContent ?? '').trim()),
    }));
    assert.ok(first.calls.length >= 1, 'first share click must call navigator.share');
    assert.equal(first.calls[0].files[0].name, DELIVERABLE_MULTI_NAMES[0], 'shared File name');
    assert.equal(first.calls[0].files[0].type, 'application/pdf', 'shared File type');
    assert.equal(first.calls[0].files[0].size, pdfBytes.byteLength, 'shared File size');
    await shot('gateway-share-ready-390');
    await page.evaluate(() => { window.__zrShareMode = 'resolve'; });
    const callsBefore = first.calls.length;
    const workspaceCallsBefore = workspaceRequests.length;
    await button.click({ timeout: 4000 });
    await waitUntil(async () => {
      const calls = await page.evaluate(() => window.__zrShareCalls.length);
      const phase = await button.getAttribute('data-phase');
      return calls > callsBefore && phase === 'idle';
    }, 6000, 'cached share retry result');
    const second = await page.evaluate(() => window.__zrShareCalls.slice());
    page.off('request', onRequest);
    assert.ok(second.length > callsBefore, 'second click must call navigator.share again');
    assert.equal(workspaceRequests.length, workspaceCallsBefore, 'cached share retry must not stat/read the file again');
    const clickDebug = await page.evaluate(() => ({
      clicks: window.__zrClickLog,
      calls: window.__zrShareCalls,
      userActivation: typeof navigator.userActivation === 'object' && navigator.userActivation !== null ? navigator.userActivation.isActive : null,
    }));
    assert.equal(second[callsBefore].sync, true, `cached second share click must call navigator.share synchronously inside the gesture; debug=${JSON.stringify(clickDebug)}`);
    const readyTextAfter = await button.textContent();
    assert.ok(isShareLabel(readyTextAfter ?? ''), `button must return to share label after success, got ${JSON.stringify(readyTextAfter)}`);
    const layout = await assertGatewayMobileLayout(page, 'gateway share retry', 390);
    return `ready->sync retry; share calls=${second.length} files=${JSON.stringify(second[callsBefore].files)}; scrollLeft=${layout.scrollLeft} scrollWidth=${layout.scrollWidth}`;
  });

  await recordCheck(`${prefix}.context-menu-host-rows`, async () => {
    try {
      const pill = page.locator('[data-activity-kind="subagent"]').first();
      await clickElementCenter(page, pill);
      await waitUntil(async () => (await page.locator('[data-session-panel]').count()) > 0 && await page.locator('[data-session-panel]').first().isVisible().catch(() => false), 3000, 'gateway session panel open');
      const trigger = page.locator('[data-session-panel-project] [data-context-menu-trigger]').first();
      assert.ok(await trigger.count() > 0, 'session panel project menu trigger missing');
      await trigger.click({ timeout: 4000 });
      await page.waitForSelector('[data-context-menu]', { state: 'visible', timeout: 5000 });
      await waitUntil(async () => (await page.locator('[data-context-menu] button[role="menuitem"]').count()) > 0, 5000, 'gateway project context menu rows');
      await page.waitForTimeout(250);
      const menu = await page.evaluate(() => {
        const menus = [...document.querySelectorAll('[data-context-menu]')];
        const rows = [];
        for (const menu of menus) {
          for (const button of menu.querySelectorAll('button[role="menuitem"]')) {
            const style = getComputedStyle(button);
            rows.push({
              text: (button.textContent ?? '').trim(),
              marked: button.hasAttribute('data-zr-via-gateway-host-item'),
              ariaDisabled: button.getAttribute('aria-disabled'),
              domDisabled: button.disabled,
              display: style.display,
              hasOpenInAppIcon: button.querySelector('[data-slot="contextMenu.icon"][data-plugin="@deepseek-ai/dsh-client-ui-open-in-app"]') !== null,
            });
          }
        }
        return rows;
      });
      assert.ok(menu.length >= 2, `expected project context menu rows, got ${JSON.stringify(menu)}`);
      const hostMarked = menu.filter((row) => row.marked);
      const visible = menu.filter((row) => row.display !== 'none');
      assert.ok(hostMarked.length >= 1, `disabled open-in-app host row must be marked/hidden: ${JSON.stringify(menu)}`);
      for (const row of hostMarked) {
        assert.equal(row.display, 'none', `marked host row must be hidden: ${JSON.stringify(row)}`);
        assert.ok(row.domDisabled || row.ariaDisabled === 'true', `marked row must be disabled: ${JSON.stringify(row)}`);
        assert.equal(row.hasOpenInAppIcon, true, `marked row must carry the open-in-app icon: ${JSON.stringify(row)}`);
      }
      assert.ok(visible.some((row) => /复制目录路径|Copy (?:folder|directory) path/iu.test(row.text)), `copy-directory-path row must stay visible: ${JSON.stringify(menu)}`);
      for (const row of visible) {
        assert.ok(!row.hasOpenInAppIcon || !(row.domDisabled || row.ariaDisabled === 'true'), `disabled host row leaked visible: ${JSON.stringify(row)}`);
      }
      const layout = await assertGatewayMobileLayout(page, 'gateway context menu', 390);
      await shot('gateway-context-menu-390');
      return `rows=${menu.length} hiddenHost=${hostMarked.length} visible=${JSON.stringify(visible.map((row) => row.text))}; scrollLeft=${layout.scrollLeft} scrollWidth=${layout.scrollWidth}`;
    } finally {
      await page.keyboard.press('Escape').catch(() => {});
      await waitForTimeoutSafe(page, 200);
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.document-slot-buttons`, async () => {
    const openPreview = async (name) => {
      const card = page.locator('[data-presented-file]').filter({ hasText: name }).first();
      const preview = card.locator(':scope > button').first();
      await preview.click({ timeout: 4000 });
      let lastSignature = null;
      let stableSamples = 0;
      await waitUntil(async () => {
        const state = await page.evaluate(() => {
          const selector = '[data-slot="sidebar.right.tab.document.actions"] [data-zr-file-action], [data-slot="sidebar.right.tab.document.unpreviewable"] [data-zr-file-action]';
          const buttons = [...document.querySelectorAll(selector)];
          if (buttons.length === 0) return null;
          const panel = buttons[0].closest('[data-sidebar-right-session]');
          if (panel !== null && (panel.hasAttribute('data-sidebar-right-opening') || !panel.hasAttribute('data-sidebar-right-open'))) return null;
          return {
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            buttons: buttons.map((button) => {
              const rect = button.getBoundingClientRect();
              const style = getComputedStyle(button);
              return {
                left: rect.left,
                right: rect.right,
                top: rect.top,
                bottom: rect.bottom,
                width: rect.width,
                height: rect.height,
                display: style.display,
                visibility: style.visibility,
              };
            }),
          };
        });
        if (state === null) {
          lastSignature = null;
          stableSamples = 0;
          return false;
        }
        const visible = state.buttons.every((button) => button.display !== 'none'
          && button.visibility !== 'hidden'
          && button.width > 0
          && button.height > 0
          && button.left >= -0.5
          && button.right <= state.innerWidth + 0.5
          && button.top >= -0.5
          && button.bottom <= state.innerHeight + 0.5);
        if (!visible) {
          lastSignature = null;
          stableSamples = 0;
          return false;
        }
        const signature = state.buttons
          .map((button) => [button.left, button.top, button.width, button.height].map((value) => value.toFixed(1)).join(','))
          .join('|');
        if (signature === lastSignature) stableSamples += 1;
        else {
          lastSignature = signature;
          stableSamples = 0;
        }
        return stableSamples >= 2;
      }, 8000, `document preview action slot framed for ${name}`);
      return page.evaluate(() => [...document.querySelectorAll('[data-slot="sidebar.right.tab.document.actions"] [data-zr-file-action], [data-slot="sidebar.right.tab.document.unpreviewable"] [data-zr-file-action]')].map((button) => ({
        slot: button.closest('[data-slot]')?.getAttribute('data-slot') ?? '',
        mode: button.getAttribute('data-zr-file-action'),
        text: (button.textContent ?? '').trim(),
        display: getComputedStyle(button).display,
      })));
    };
    const closePreview = async () => {
      const toggle = page.locator('[data-sidebar-right-toggle]').first();
      if (await toggle.count() > 0) await toggle.click({ timeout: 2000 }).catch(() => {});
      await waitUntil(async () => page.evaluate(() => document.querySelector('[data-sidebar-right-session]')?.hasAttribute('data-sidebar-right-open') !== true), 2500, 'right sidebar collapsed').catch(() => {});
      await waitForTimeoutSafe(page, 250);
    };
    try {
      await closeOverlays(page);
      const pdfButtons = await openPreview(DELIVERABLE_MULTI_NAMES[0]);
      assert.equal(pdfButtons.length, 2, `Android PDF document slot must show Share + Download, got ${JSON.stringify(pdfButtons)}`);
      assert.ok(pdfButtons.some((button) => button.mode === 'share' && isShareLabel(button.text)), `PDF share button label: ${JSON.stringify(pdfButtons)}`);
      assert.ok(pdfButtons.some((button) => button.mode === 'download' && isDownloadLabel(button.text)), `PDF download button label: ${JSON.stringify(pdfButtons)}`);
      await shot('gateway-document-actions-390');
      await closePreview();
      const docxButtons = await openPreview(DELIVERABLE_SINGLE_NAME);
      assert.equal(docxButtons.length, 1, `Android DOCX document slot must show Download alone, got ${JSON.stringify(docxButtons)}`);
      assert.ok(isDownloadLabel(docxButtons[0].text), `DOCX download button label: ${JSON.stringify(docxButtons[0].text)}`);
      await shot('gateway-document-download-390');
      await closePreview();
      const toggle = page.locator('[data-presented-files-row]:not([data-single="true"]) ~ [class$="_toggle"]').first();
      if (await toggle.count() > 0) {
        await toggle.click({ timeout: 3000 });
        await waitUntil(async () => (await page.locator('[data-presented-file]').count()) === 6, 5000, 'gateway expanded deliverable cards');
      }
      const audioButtons = await openPreview(DELIVERABLE_MULTI_NAMES[4]);
      const unpreviewableButtons = audioButtons.filter((button) => button.slot === 'sidebar.right.tab.document.unpreviewable');
      assert.equal(unpreviewableButtons.length, 2, `Android MP3 unpreviewable slot must show Share + Download, got ${JSON.stringify(audioButtons)}`);
      assert.ok(unpreviewableButtons.some((button) => button.mode === 'share' && isShareLabel(button.text)), `MP3 share button label: ${JSON.stringify(unpreviewableButtons)}`);
      assert.ok(unpreviewableButtons.some((button) => button.mode === 'download' && isDownloadLabel(button.text)), `MP3 download button label: ${JSON.stringify(unpreviewableButtons)}`);
      await shot('gateway-document-unpreviewable-390');
      return `pdf=${JSON.stringify(pdfButtons.map((b) => `${b.slot}:${b.mode}:${b.text}`))} docx=${JSON.stringify(docxButtons.map((b) => `${b.slot}:${b.mode}:${b.text}`))} mp3=${JSON.stringify(audioButtons.map((b) => `${b.slot}:${b.mode}:${b.text}`))}`;
    } finally {
      await closePreview();
      await closeOverlays(page);
    }
  });

  await recordCheck(`${prefix}.review-slot-buttons`, async () => {
    const ticketPaths = [];
    const onRequest = (request) => {
      if (request.method() !== 'POST' || !request.url().endsWith('/_dsh/zen-remote/file-ticket')) return;
      try {
        const body = request.postDataJSON();
        if (body !== null && typeof body === 'object' && typeof body.path === 'string') ticketPaths.push(body.path);
      } catch {
        // Ignore non-JSON requests.
      }
    };
    page.on('request', onRequest);
    const closeReview = async () => {
      const toggle = page.locator('[data-sidebar-right-toggle]').first();
      if (await toggle.count() > 0) await toggle.click({ timeout: 2000 }).catch(() => {});
      await waitUntil(async () => page.evaluate(() => document.querySelector('[data-sidebar-right-session][data-sidebar-right-open]') === null), 2500, 'right sidebar collapsed after review').catch(() => {});
      await waitForTimeoutSafe(page, 250);
    };
    const waitReviewFramed = async () => {
      await page.waitForSelector('[data-changes-review]', { state: 'visible', timeout: 8000 });
      await waitUntil(async () => page.evaluate(() => {
        const panel = document.querySelector('[data-changes-review]');
        const button = document.querySelector('[data-slot="deliverables.review.file.actions"] [data-zr-file-action="smart"]');
        if (panel === null || button === null) return false;
        const rect = button.getBoundingClientRect();
        const panelRect = panel.getBoundingClientRect();
        const sidebar = document.querySelector('[data-sidebar-right-session][data-sidebar-right-open]');
        return sidebar !== null
          && panelRect.width > 0 && panelRect.height > 0
          && rect.width > 0 && rect.height > 0
          && rect.top >= 0 && rect.bottom <= window.innerHeight
          && rect.left >= 0 && rect.right <= window.innerWidth;
      }), 8000, 'review action slot framed');
      await waitForTimeoutSafe(page, 300);
    };
    const clickReviewDownload = async () => {
      const button = page.locator('[data-slot="deliverables.review.file.actions"] [data-zr-file-action="smart"]').first();
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 12000 }),
        button.click({ timeout: 4000 }),
      ]);
      const failure = await download.failure();
      assert.equal(failure, null, `review download must complete, failure=${JSON.stringify(failure)}`);
      const savedPath = await download.path();
      assert.ok(savedPath !== null, 'review download path unavailable');
      return { download, text: readFileSync(savedPath, 'utf8') };
    };
    try {
      await closeOverlays(page);
      const changedCard = page.locator('[data-changed-files]').first();
      await changedCard.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
      await waitUntil(async () => (await page.locator('[data-changed-files]').count()) > 0, 6000, 'changed files card rendered from fixture event');
      await page.locator('[data-changed-files] button').first().click({ timeout: 4000 });
      await waitReviewFramed();
      const selector = page.locator('[data-changes-review] button[data-review-file]').first();
      assert.equal(await selector.getAttribute('data-review-file'), REVIEW_FILE_NAMES[0], 'review opens on the first changed file');
      const buttons = await page.evaluate(() => [...document.querySelectorAll('[data-slot="deliverables.review.file.actions"] [data-zr-file-action]')].map((button) => ({
        mode: button.getAttribute('data-zr-file-action'),
        text: (button.textContent ?? '').trim(),
        display: getComputedStyle(button).display,
      })));
      assert.equal(buttons.length, 1, `review action slot must render one compact button, got ${JSON.stringify(buttons)}`);
      assert.equal(buttons[0].mode, 'smart');
      assert.ok(isDownloadLabel(buttons[0].text), `review DOCX smart button must read Download, got ${JSON.stringify(buttons[0])}`);
      await shot('gateway-review-actions-390');

      const first = await clickReviewDownload();
      assert.equal(first.download.suggestedFilename(), REVIEW_FILE_NAMES[0]);
      assert.equal(first.text, 'review alpha bytes\n', 'first review file bytes must come from the turn cwd');
      assert.equal(ticketPaths.at(-1), join(reviewTurnDir, REVIEW_FILE_NAMES[0]), 'review ticket path must resolve against the historical turn cwd');
      await waitUntil(async () => (await page.locator('[data-slot="deliverables.review.file.actions"] [data-zr-file-action="smart"]').first().getAttribute('data-phase')) === 'idle', 3000, 'review download button idle').catch(() => {});

      await selector.click({ timeout: 4000 });
      const menuItem = page.getByRole('menuitem').filter({ hasText: REVIEW_FILE_NAMES[1] }).first();
      await menuItem.waitFor({ state: 'visible', timeout: 5000 });
      await menuItem.click({ timeout: 4000 });
      await waitUntil(async () => (await selector.getAttribute('data-review-file')) === REVIEW_FILE_NAMES[1], 5000, 'review file selector switched');
      await waitForTimeoutSafe(page, 200);
      const selectorShot = await page.evaluate(() => ({
        selected: document.querySelector('[data-changes-review] button[data-review-file]')?.getAttribute('data-review-file') ?? null,
        actions: [...document.querySelectorAll('[data-slot="deliverables.review.file.actions"] [data-zr-file-action]')].map((button) => (button.textContent ?? '').trim()),
      }));
      assert.equal(selectorShot.selected, REVIEW_FILE_NAMES[1]);
      assert.ok(selectorShot.actions.every((text) => isDownloadLabel(text)), `review switched file keeps Download label: ${JSON.stringify(selectorShot.actions)}`);
      await shot('gateway-review-switched-390');

      const second = await clickReviewDownload();
      assert.equal(second.download.suggestedFilename(), REVIEW_FILE_NAMES[1]);
      assert.equal(second.text, 'review beta bytes\n', 'switched review file bytes must match the second file');
      assert.equal(ticketPaths.length, 2, `expected two review ticket requests, got ${JSON.stringify(ticketPaths)}`);
      assert.equal(ticketPaths.at(-1), join(reviewTurnDir, REVIEW_FILE_NAMES[1]), 'switched review ticket path must use the same turn cwd');
      return `review buttons=${JSON.stringify(buttons)} paths=${JSON.stringify(ticketPaths)}`;
    } finally {
      page.off('request', onRequest);
      await closeReview();
      await closeOverlays(page);
    }
  });

  await context.close().catch(() => {});

  const darkContext = await browser.newContext({
    viewport: { width: 360, height: 844 },
    screen: { width: 360, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: 'dark',
    userAgent: ANDROID_CHROMIUM_UA,
    acceptDownloads: true,
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' },
  });
  registerCleanup(() => darkContext.close());
  await darkContext.addCookies([{ name: device.name, value: device.value, url: `http://127.0.0.1:${gatewayPort}/`, httpOnly: true, sameSite: 'Lax' }]);
  await darkContext.addInitScript(() => {
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async () => {},
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: (data) => Array.isArray(data?.files) && data.files.length === 1,
    });
  });
  const darkPage = await darkContext.newPage();
  const { shot: darkShot } = makePageHelpers(darkPage, shotsDir);
  try {
    await darkPage.goto(`http://127.0.0.1:${gatewayPort}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await darkPage.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 25000 });
    await waitForTimeoutSafe(darkPage, 900);
    await dismissBlockingUi(darkPage);
    await recordCheck('gateway.deliverables-360-dark', async () => {
      const marker = await darkPage.evaluate(() => document.documentElement.getAttribute('data-zr-via-gateway'));
      assert.equal(marker, '1', '360px dark gateway page must stamp html[data-zr-via-gateway="1"]');
      if (await darkPage.locator('[data-chat-flow]').count() === 0) await enterFixtureSession(darkPage);
      await darkPage.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
      await waitUntil(async () => (await darkPage.locator('[data-presented-file]').count()) === 5, 6000, '360 dark collapsed deliverable cards');
      await waitForTimeoutSafe(darkPage, 300);
      await closeOverlays(darkPage);
      await dismissBlockingUi(darkPage);
      const scene = await darkPage.evaluate(() => {
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const buttons = [...document.querySelectorAll('[data-presented-file] [data-zr-file-action]')].map((button) => {
          const rect = button.getBoundingClientRect();
          const style = getComputedStyle(button);
          return {
            mode: button.getAttribute('data-zr-file-action'),
            text: (button.textContent ?? '').trim(),
            display: style.display,
            visibility: style.visibility,
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            visible: visible(button) && rect.left >= 0 && rect.right <= 360,
          };
        });
        const names = [...document.querySelectorAll('[data-presented-file] [class$="_fileName"]')].map((name) => {
          const rect = name.getBoundingClientRect();
          return {
            text: (name.textContent ?? '').trim(),
            visible: visible(name),
            rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height },
          };
        });
        return {
          innerWidth: window.innerWidth,
          darkTheme: document.body.hasAttribute('data-ds-dark-theme'),
          colorScheme: getComputedStyle(document.documentElement).colorScheme,
          openTargets: [...document.querySelectorAll('[data-open-target]')].map((el) => getComputedStyle(el).display),
          buttons,
          names,
        };
      });
      assert.equal(scene.innerWidth, 360, '360px dark gateway viewport width must be 360');
      assert.equal(scene.darkTheme, true, '360px dark gateway must carry the host body[data-ds-dark-theme] marker');
      assert.equal(scene.colorScheme, 'dark', `360px dark gateway root color-scheme must be dark, got ${JSON.stringify(scene.colorScheme)}`);
      assert.ok(scene.openTargets.length >= 5, '360px gateway cards must contain hidden host open controls');
      for (const display of scene.openTargets) assert.equal(display, 'none', 'every [data-open-target] must be hidden through gateway');
      assert.equal(scene.buttons.length, 5, `360px gateway must show five card file buttons: ${JSON.stringify(scene.buttons)}`);
      assert.equal(scene.names.length, 5, '360px gateway must show five _fileName labels');
      for (const name of scene.names) {
        assert.equal(name.visible, true, `fileName must be visible: ${JSON.stringify(name)}`);
        assert.ok(name.rect.left >= 0 && name.rect.right <= 360, `fileName outside 360px viewport: ${JSON.stringify(name)}`);
      }
      for (const button of scene.buttons) {
        assert.equal(button.visible, true, `file button must be visible inside 360px viewport: ${JSON.stringify(button)}`);
        assert.ok(button.width > 0 && button.height > 0, `file button has zero size: ${JSON.stringify(button)}`);
        assert.ok(isShareLabel(button.text) || isDownloadLabel(button.text), `unexpected file button label: ${JSON.stringify(button)}`);
      }
      assert.ok(scene.buttons.some((button) => isShareLabel(button.text)), '360px dark gateway must expose at least one visible Share button');
      assert.ok(scene.buttons.some((button) => isDownloadLabel(button.text)), '360px dark gateway must expose at least one visible Download button');
      const deliverables = await collectDeliverableState(darkPage);
      assertDeliverableCardState(deliverables, { label: 'gateway.deliverables-360-dark', viewportWidth: 360, complete: false, narrow: true });
      await darkPage.evaluate(() => {
        const row = document.querySelector('[data-presented-files-row]:not([data-single="true"])');
        row?.scrollIntoView({ block: 'center', inline: 'nearest' });
      });
      await waitForTimeoutSafe(darkPage, 300);
      const layout = await assertGatewayMobileLayout(darkPage, 'gateway 360 dark deliverables', 360);
      await darkShot('gateway-deliverables-360-dark');
      return `marker=1 dark=${scene.darkTheme} cards=${deliverables.cards.length} buttons=${scene.buttons.length} scrollLeft=${layout.scrollLeft} scrollWidth=${layout.scrollWidth} overflow=${layout.overflowX}/${layout.overflowY}`;
    });
  } finally {
    await darkContext.close().catch(() => {});
  }

  const iosStandaloneContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    screen: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    colorScheme: 'light',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    acceptDownloads: true,
    serviceWorkers: 'block',
    extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' },
  });
  registerCleanup(() => iosStandaloneContext.close());
  await iosStandaloneContext.addCookies([{ name: device.name, value: device.value, url: `http://127.0.0.1:${gatewayPort}/`, httpOnly: true, sameSite: 'Lax' }]);
  await iosStandaloneContext.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    Object.defineProperty(navigator, 'share', { configurable: true, value: async () => {} });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: (data) => Array.isArray(data?.files) && data.files.length === 1,
    });
  });
  const iosPage = await iosStandaloneContext.newPage();
  const { shot: iosShot } = makePageHelpers(iosPage, shotsDir);
  try {
    await iosPage.goto(`http://127.0.0.1:${gatewayPort}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await iosPage.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 25000 });
    await waitForTimeoutSafe(iosPage, 900);
    await dismissBlockingUi(iosPage);
    await recordCheck('gateway.ios-standalone-document-actions', async () => {
      if (await iosPage.locator('[data-chat-flow]').count() === 0) await enterFixtureSession(iosPage);
      await iosPage.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
      await closeOverlays(iosPage);
      const readDocButtons = async (expectUnpreviewable) => waitUntil(async () => iosPage.evaluate((needEmpty) => {
        const panel = document.querySelector('[data-sidebar-right-session][data-sidebar-right-open]');
        if (panel === null || panel.hasAttribute('data-sidebar-right-opening')) return null;
        const buttons = [...document.querySelectorAll('[data-slot="sidebar.right.tab.document.actions"] [data-zr-file-action], [data-slot="sidebar.right.tab.document.unpreviewable"] [data-zr-file-action]')];
        if (buttons.length === 0) return null;
        if (needEmpty && document.querySelectorAll('[data-slot="sidebar.right.tab.document.unpreviewable"] [data-zr-file-action]').length === 0) return null;
        const visible = buttons.every((button) => {
          const rect = button.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= window.innerWidth;
        });
        if (!visible) return null;
        return buttons.map((button) => ({
          slot: button.closest('[data-slot]')?.getAttribute('data-slot') ?? '',
          mode: button.getAttribute('data-zr-file-action') ?? '',
          text: (button.textContent ?? '').trim(),
        }));
      }, expectUnpreviewable), 8000, 'iOS standalone document action buttons');
      const collapseSidebar = async () => {
        const toggle = iosPage.locator('[data-sidebar-right-toggle]').first();
        if (await toggle.count() > 0) await toggle.click({ timeout: 2000 }).catch(() => {});
        await waitUntil(async () => iosPage.evaluate(() => document.querySelector('[data-sidebar-right-session][data-sidebar-right-open]') === null), 2500, 'iOS sidebar collapsed').catch(() => {});
        await waitForTimeoutSafe(iosPage, 250);
      };
      const openCard = async (fileName) => {
        const card = iosPage.locator('[data-presented-file]').filter({ hasText: fileName }).first();
        if (await card.count() === 0) {
          const toggle = iosPage.locator('button').filter({ hasText: /All \d+ files|全部 \d+ 个文件/u }).first();
          if (await toggle.count() > 0) await toggle.click({ timeout: 3000 });
          await card.waitFor({ state: 'visible', timeout: 5000 });
        }
        await card.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
        await card.locator(':scope > button').first().click({ timeout: 4000 });
      };

      await openCard(DELIVERABLE_SINGLE_NAME);
      const docxButtons = await readDocButtons(false);
      assert.equal(docxButtons.length, 1, `iOS standalone <=32 MiB docx must render only one header button: ${JSON.stringify(docxButtons)}`);
      assert.equal(docxButtons[0].mode, 'share');
      assert.ok(isShareOrSaveLabel(docxButtons[0].text), `expected Share / Save label, got ${JSON.stringify(docxButtons[0])}`);
      await iosShot('gateway-ios-standalone-doc-header-390');
      await collapseSidebar();

      await openCard(DELIVERABLE_MULTI_NAMES[4]);
      const mp3Buttons = await readDocButtons(true);
      assert.equal(mp3Buttons.length, 2, `iOS standalone <=32 MiB unpreviewable must render one Share/Save per slot: ${JSON.stringify(mp3Buttons)}`);
      assert.ok(mp3Buttons.every((button) => button.mode === 'share' && isShareOrSaveLabel(button.text)), `unexpected iOS standalone unpreviewable buttons: ${JSON.stringify(mp3Buttons)}`);
      await iosShot('gateway-ios-standalone-unpreviewable-390');
      await collapseSidebar();

      const pdfPath = join(workspace, DELIVERABLE_MULTI_NAMES[0]);
      const originalPdf = readFileSync(pdfPath);
      try {
        writeFileSync(pdfPath, Buffer.alloc(33 * 1024 * 1024));
        await openCard(DELIVERABLE_MULTI_NAMES[0]);
        let lastOversized = null;
        const oversizedButtons = await waitUntil(async () => {
          const buttons = await readDocButtons(false).catch(() => null);
          lastOversized = buttons;
          return buttons !== null && buttons.length >= 1 && buttons.every((b) => b.mode === 'download') ? buttons : null;
        }, 6000, `iOS standalone oversized file degrades to Download (last=${JSON.stringify(lastOversized)})`).catch((err) => {
          throw new Error(`${err.message}; actual=${JSON.stringify(lastOversized)}`);
        });
        assert.ok(oversizedButtons.every((button) => isDownloadLabel(button.text)), `oversized iOS standalone file must show Download, got ${JSON.stringify(oversizedButtons)}`);
        await iosShot('gateway-ios-standalone-oversized-390');
        await collapseSidebar();
        return `docx=${docxButtons[0].text} mp3=${mp3Buttons.map((b) => b.text).join(',')} oversized=${oversizedButtons.map((b) => b.text).join(',')}`;
      } finally {
        writeFileSync(pdfPath, originalPdf);
      }
    });
  } finally {
    await iosStandaloneContext.close().catch(() => {});
  }

  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    colorScheme: 'light',
    acceptDownloads: true,
    extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' },
  });
  registerCleanup(() => desktopContext.close());
  await desktopContext.addCookies([{ name: device.name, value: device.value, url: `http://127.0.0.1:${gatewayPort}/`, httpOnly: true, sameSite: 'Lax' }]);
  const desktopPage = await desktopContext.newPage();
  const { shot: desktopShot } = makePageHelpers(desktopPage, shotsDir);
  try {
    await desktopPage.goto(`http://127.0.0.1:${gatewayPort}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await desktopPage.waitForFunction(() => (document.getElementById('root')?.children.length ?? 0) > 0, null, { timeout: 25000 });
    await waitForTimeoutSafe(desktopPage, 900);
    await dismissBlockingUi(desktopPage);
    await recordCheck('gateway.desktop-browser', async () => {
      const clickRow = async () => {
        const row = desktopPage.locator('[class*="sessionRow"]').filter({ hasText: PARENT_SESSION_TITLE }).first();
        if (await row.count() === 0) return;
        try {
          await row.click({ timeout: 4000 });
        } catch (error) {
          await dismissBlockingUi(desktopPage);
          if (await row.count() > 0) await row.click({ timeout: 4000 });
          else throw error;
        }
      };
      await closeOverlays(desktopPage);
      await dismissBlockingUi(desktopPage);
      await clickRow();
      await dismissBlockingUi(desktopPage);
      if (await desktopPage.locator('[data-presented-file]').count() === 0) {
        await clickRow();
        await dismissBlockingUi(desktopPage);
      }
      await desktopPage.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
      await waitForTimeoutSafe(desktopPage, 400);
      const state = await desktopPage.evaluate(() => ({
        marker: document.documentElement.getAttribute('data-zr-via-gateway'),
        cards: document.querySelectorAll('[data-presented-file]').length,
        smartButtons: document.querySelectorAll('[data-presented-file] [data-zr-file-action="smart"]').length,
        openTargets: [...document.querySelectorAll('[data-open-target]')].map((el) => getComputedStyle(el).display),
      }));
      assert.equal(state.marker, '1', 'desktop browser through gateway must carry html[data-zr-via-gateway="1"]');
      assert.ok(state.cards >= 5, `desktop gateway cards missing: ${state.cards}`);
      assert.equal(state.smartButtons, state.cards, 'every desktop gateway card carries one smart file button');
      for (const display of state.openTargets) assert.equal(display, 'none', 'desktop gateway [data-open-target] must be hidden');
      await desktopPage.evaluate(() => {
        const row = document.querySelector('[data-presented-files-row]:not([data-single="true"])');
        row?.scrollIntoView({ block: 'center', inline: 'nearest' });
      });
      await waitForTimeoutSafe(desktopPage, 350);
      await dismissBlockingUi(desktopPage);
      const blockingDialogs = await desktopPage.evaluate(() => [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      }).length);
      assert.equal(blockingDialogs, 0, 'desktop gateway screenshot must not be blocked by a modal');
      await desktopShot('gateway-desktop-1280');
      return `desktop gateway cards=${state.cards} smartButtons=${state.smartButtons} openTargets=${JSON.stringify(state.openTargets)} dialogs=0`;
    });
  } finally {
    await desktopContext.close().catch(() => {});
  }
}

async function waitForTimeoutSafe(page, ms) {
  await page.waitForTimeout(ms).catch(() => {});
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

  await recordCheck('desktop.deliverables-noop', async () => {
    await page.waitForSelector('[data-presented-file]', { state: 'visible', timeout: 12000 });
    await waitUntil(async () => (await page.locator('[data-presented-file]').count()) === 5, 6000, 'desktop collapsed deliverable cards');
    await page.waitForTimeout(300);
    const media = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      tablet: window.matchMedia('(max-width: 1023px)').matches,
      phone: window.matchMedia('(max-width: 767px)').matches,
    }));
    assert.equal(media.tablet, false, 'desktop >=1024px must not match the mobile <=1023px media');
    assert.equal(media.phone, false, 'desktop >=1024px must not match the phone <=767px media');
    const collapsed = await collectDeliverableState(page);
    assertDeliverableCardState(collapsed, { label: 'desktop.collapsed', viewportWidth: media.innerWidth, complete: false, narrow: false });
    const state = await page.evaluate(() => ({
      marker: document.documentElement.getAttribute('data-zr-via-gateway'),
      fileActions: document.querySelectorAll('[data-presented-file] [data-zr-file-action]').length,
    }));
    assert.equal(state.marker, null, 'desktop local page must not carry data-zr-via-gateway');
    assert.equal(state.fileActions, 0, 'desktop local direct page must not mount remote file actions');
    await page.evaluate(() => {
      const row = document.querySelector('[data-presented-files-row]:not([data-single="true"])');
      row?.scrollIntoView({ block: 'center', inline: 'nearest' });
    });
    await page.waitForTimeout(250);
    await shot('desktop-1280-deliverables');
    const cards = collapsed.cards.map((card) => ({
      name: card.name,
      cardWidth: Number(card.card.width.toFixed(1)),
      fileNameWidth: Number(card.fileName.width.toFixed(1)),
      fileNameHeight: Number(card.fileName.height.toFixed(1)),
      cardOverflow: card.card.scrollWidth - card.card.clientWidth,
      actionsWidth: Number(card.actions.width.toFixed(1)),
    }));
    const widths = cards.map((card) => card.fileNameWidth);
    return `desktop media=none collapsed=${collapsed.cards.length} cards=${JSON.stringify(cards)} minFileName=${Math.min(...widths)}`;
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

    await runGatewayFlow(browser, ports[1], boot.state.workspace, shotsDir);
    await runPhoneFlow(browser, boot.authUrl, 'light', shotsDir);
    await runPhoneFlow(browser, boot.authUrl, 'dark', shotsDir);
    await runNarrowDeliverablesFlow(browser, boot.authUrl, 360, 'light', shotsDir);
    await runNarrowDeliverablesFlow(browser, boot.authUrl, 360, 'dark', shotsDir);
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
