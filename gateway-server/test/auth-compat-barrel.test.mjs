// Regression guard for the frozen gateway-server/src/http/auth.ts compatibility barrel
// and its exact 91-symbol dead-code gate exemption.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_DIR = path.resolve(TEST_DIR, '..');
const REPO_ROOT = path.resolve(GATEWAY_DIR, '..');
const BARREL_SRC_PATH = path.join(GATEWAY_DIR, 'src', 'http', 'auth.ts');
const DEAD_CODE_CONFIG_PATH = path.join(REPO_ROOT, 'scripts', 'dead-code-gate.config.json');
const DEAD_CODE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'check-dead-code.mjs');

const FROZEN_VALUE_EXPORTS = [
  'ApiError',
  'CLOUDFLARE_IPS',
  'LOGIN_ACCOUNT_MAX_ATTEMPTS',
  'LOGIN_IP_MAX_ATTEMPTS',
  'LOGIN_RATE_WINDOW_MS',
  'NOOP_RUNTIME_STATS',
  'OTP_COOLDOWN_MS',
  'OTP_EMAIL_DAILY_MAX',
  'OTP_EMAIL_DAILY_WINDOW_MS',
  'OTP_GLOBAL_HOURLY_MAX',
  'OTP_GLOBAL_HOURLY_WINDOW_MS',
  'OTP_IP_MAX_REQUESTS',
  'OTP_IP_WINDOW_MS',
  'OTP_MAX_ATTEMPTS',
  'OTP_TTL_MS',
  'SESSION_COOKIE_NAME',
  'SYSTEM_API_ADMIN_ID',
  'SlidingWindowRateLimiter',
  'TRUSTED_PROXY_KEYWORD_CLOUDFLARE',
  'authUserPayload',
  'bindRequestTrustedProxies',
  'buildAuthContextPayload',
  'buildAuthRoutes',
  'buildSessionPayload',
  'buildUserQuotaPayload',
  'clearSessionCookie',
  'configureTrustedProxies',
  'currentSessionTokenHash',
  'decodeSmtpConfig',
  'encodeSmtpConfig',
  'expandTrustedProxyEntries',
  'generateOtpCode',
  'getSmtpDeliveryStats',
  'hasBearerAuthorization',
  'hashOtpCode',
  'hashToken',
  'ipInCidr',
  'isCrossSiteWrite',
  'isSmtpConfigured',
  'isTrustedProxyIp',
  'isValidEmail',
  'issueAndSendOtp',
  'issueSessionCookie',
  'loadAuthEnvironment',
  'loginAccountRateLimiter',
  'loginIpRateLimiter',
  'matchRoute',
  'otpEmailDailyRateLimiter',
  'otpGlobalHourlyRateLimiter',
  'otpSendRateLimiter',
  'parseCidr',
  'parseIpBytes',
  'parseTrustedProxyCidrs',
  'publicUser',
  'readBearerToken',
  'readJsonObjectBody',
  'readSessionToken',
  'recordSmtpDelivery',
  'requestClientIp',
  'requestIsHttps',
  'requireAdmin',
  'requireUser',
  'resetTrustedProxies',
  'resolveTrustedProxyCidrs',
  'runHook',
  'sendError',
  'sendOk',
  'signupRateLimiter',
  'storeErrorToApiError',
];

const FROZEN_TYPE_EXPORTS = [
  'ApiServerConfig',
  'AuthContextPayload',
  'AuthEnvironment',
  'AuthPublicPolicy',
  'GatewayHooks',
  'GatewayRuntimeMeta',
  'GatewayRuntimeStats',
  'IpFamily',
  'MemberChangedEvent',
  'NetworkTopologySnapshot',
  'ParsedCidr',
  'RouteContext',
  'RouteDef',
  'RouteHandler',
  'RuntimeStatsSnapshot',
  'SmtpDeliveryStats',
  'StoredSmtpConfig',
  'TopologyLink',
  'TopologyMemberRow',
  'TopologyProvider',
  'TopologyPwaTunnelSummary',
  'TrustedProxyEntries',
];

const FROZEN_ALL_EXPORTS = [...FROZEN_VALUE_EXPORTS, ...FROZEN_TYPE_EXPORTS].sort();

function parseBarrelExports(sourceText) {
  const sf = ts.createSourceFile(BARREL_SRC_PATH, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const valueNames = [];
  const typeNames = [];

  for (const stmt of sf.statements) {
    assert.ok(
      ts.isExportDeclaration(stmt),
      `http/auth.ts must only contain re-export declarations, found ${ts.SyntaxKind[stmt.kind]}`,
    );
    assert.ok(
      stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier),
      'http/auth.ts export declarations must re-export from an explicit submodule specifier',
    );
    assert.ok(
      stmt.exportClause && ts.isNamedExports(stmt.exportClause),
      'http/auth.ts must use explicit named re-exports (no export *)',
    );
    for (const el of stmt.exportClause.elements) {
      if (stmt.isTypeOnly || el.isTypeOnly) {
        typeNames.push(el.name.text);
      } else {
        valueNames.push(el.name.text);
      }
    }
  }

  return {
    valueNames: valueNames.sort(),
    typeNames: typeNames.sort(),
    allNames: [...valueNames, ...typeNames].sort(),
  };
}

function runDeadCodeGate(rootDir) {
  const res = spawnSync(process.execPath, [DEAD_CODE_SCRIPT_PATH, '--root', rootDir, '--json'], {
    encoding: 'utf8',
  });
  assert.ok(res.status === 0 || res.status === 1, `unexpected exit status ${res.status}: ${res.stderr}`);
  return {
    status: res.status,
    result: JSON.parse(res.stdout),
  };
}

function createMinimalGateFixture(barrelContent, submoduleExtraExport = '') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-auth-barrel-gate-'));
  const realConfig = JSON.parse(fs.readFileSync(DEAD_CODE_CONFIG_PATH, 'utf8'));
  const authExempt = realConfig.exemptExports.find(
    (entry) => entry.file === 'gateway-server/src/http/auth.ts' || entry.filePattern?.includes('auth'),
  );
  assert.ok(authExempt, 'missing exemptExports rule for gateway-server/src/http/auth.ts');

  const files = {
    'scripts/dead-code-gate.config.json': JSON.stringify(
      {
        roots: ['gateway-server/src'],
        entryFiles: ['gateway-server/src/main.ts'],
        publicApi: [],
        exemptExports: [authExempt],
        baseline: { unusedExports: [], orphanFiles: [] },
      },
      null,
      2,
    ),
    'gateway-server/src/main.ts': "import { ApiError } from './http/auth.js';\nvoid ApiError;\n",
    'gateway-server/src/shared/runtime-contracts.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'shared', 'runtime-contracts.ts'),
      'utf8',
    ),
    'gateway-server/src/shared/trusted-proxy.ts':
      fs.readFileSync(path.join(GATEWAY_DIR, 'src', 'shared', 'trusted-proxy.ts'), 'utf8') + submoduleExtraExport,
    'gateway-server/src/shared/rate-limiter.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'shared', 'rate-limiter.ts'),
      'utf8',
    ),
    'gateway-server/src/http/primitives.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'http', 'primitives.ts'),
      'utf8',
    ),
    'gateway-server/src/http/session-guard.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'http', 'session-guard.ts'),
      'utf8',
    ),
    'gateway-server/src/http/smtp-otp.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'http', 'smtp-otp.ts'),
      'utf8',
    ),
    'gateway-server/src/http/routes-auth.ts': fs.readFileSync(
      path.join(GATEWAY_DIR, 'src', 'http', 'routes-auth.ts'),
      'utf8',
    ),
    'gateway-server/src/http/auth.ts': barrelContent,
  };

  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }

  return tmpRoot;
}

describe('http/auth.ts compatibility barrel contract', () => {
  test('source barrel is pure named re-exports matching the frozen 91-symbol set', () => {
    const sourceText = fs.readFileSync(BARREL_SRC_PATH, 'utf8');
    const parsed = parseBarrelExports(sourceText);

    assert.equal(FROZEN_ALL_EXPORTS.length, 91);
    assert.equal(FROZEN_VALUE_EXPORTS.length, 69);
    assert.equal(FROZEN_TYPE_EXPORTS.length, 22);
    assert.deepEqual(parsed.valueNames, FROZEN_VALUE_EXPORTS);
    assert.deepEqual(parsed.typeNames, FROZEN_TYPE_EXPORTS);
    assert.deepEqual(parsed.allNames, FROZEN_ALL_EXPORTS);
  });

  test('compiled dist/http/auth.js exports all 69 runtime symbols with identical singleton references', async () => {
    // Use dynamic URL variable rather than a static string literal so scripts/check-dead-code.mjs
    // does not mark gateway-server/src/http/auth.ts or its submodules as namespaceUsed.
    const loadDist = (relPath) => import(pathToFileURL(path.join(GATEWAY_DIR, 'dist', relPath)).href);

    const [authBarrel, runtimeContracts, trustedProxy, rateLimiter, smtpOtp] = await Promise.all([
      loadDist('http/auth.js'),
      loadDist('shared/runtime-contracts.js'),
      loadDist('shared/trusted-proxy.js'),
      loadDist('shared/rate-limiter.js'),
      loadDist('http/smtp-otp.js'),
    ]);

    assert.deepEqual(Object.keys(authBarrel).sort(), FROZEN_VALUE_EXPORTS);
    assert.strictEqual(authBarrel.NOOP_RUNTIME_STATS, runtimeContracts.NOOP_RUNTIME_STATS);
    assert.strictEqual(authBarrel.CLOUDFLARE_IPS, trustedProxy.CLOUDFLARE_IPS);
    assert.strictEqual(authBarrel.configureTrustedProxies, trustedProxy.configureTrustedProxies);
    assert.strictEqual(authBarrel.otpSendRateLimiter, rateLimiter.otpSendRateLimiter);
    assert.strictEqual(authBarrel.signupRateLimiter, rateLimiter.signupRateLimiter);
    assert.strictEqual(authBarrel.loginIpRateLimiter, rateLimiter.loginIpRateLimiter);
    assert.strictEqual(authBarrel.loginAccountRateLimiter, rateLimiter.loginAccountRateLimiter);
    assert.strictEqual(authBarrel.otpEmailDailyRateLimiter, rateLimiter.otpEmailDailyRateLimiter);
    assert.strictEqual(authBarrel.otpGlobalHourlyRateLimiter, rateLimiter.otpGlobalHourlyRateLimiter);
    assert.strictEqual(authBarrel.recordSmtpDelivery, smtpOtp.recordSmtpDelivery);
    assert.strictEqual(authBarrel.getSmtpDeliveryStats, smtpOtp.getSmtpDeliveryStats);
  });

  test('dead-code-gate.config.json scopes http/auth.ts exemption strictly to the 91 frozen symbols', () => {
    const config = JSON.parse(fs.readFileSync(DEAD_CODE_CONFIG_PATH, 'utf8'));
    const matchingEntries = config.exemptExports.filter(
      (entry) => entry.file === 'gateway-server/src/http/auth.ts' || entry.filePattern?.includes('auth'),
    );

    assert.equal(matchingEntries.length, 1, 'expected exactly one exemptExports rule for http/auth.ts');
    const rule = matchingEntries[0];
    assert.equal(rule.file, 'gateway-server/src/http/auth.ts');
    assert.equal(rule.filePattern, undefined, 'http/auth.ts exemption must use exact file match');
    assert.equal(rule.namePattern, undefined, 'http/auth.ts exemption must not use wildcard namePattern');
    assert.ok(Array.isArray(rule.names), 'http/auth.ts exemption must use an exact names array');
    assert.deepEqual([...rule.names].sort(), FROZEN_ALL_EXPORTS);
    assert.equal(new Set(rule.names).size, FROZEN_ALL_EXPORTS.length, 'exempt names must not contain duplicates');
  });

  test('dead-code gate blocks new unused barrel aliases and newly re-exported unused submodule symbols', () => {
    const originalBarrel = fs.readFileSync(BARREL_SRC_PATH, 'utf8');

    const baseDir = createMinimalGateFixture(originalBarrel);
    try {
      const baseRun = runDeadCodeGate(baseDir);
      assert.equal(baseRun.status, 0, `expected baseline fixture to pass: ${JSON.stringify(baseRun.result)}`);
      assert.deepEqual(baseRun.result.unusedExports.new, []);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }

    const aliasBarrel = `${originalBarrel}\nexport { ApiError as extraUnused } from './primitives.js';\n`;
    const aliasDir = createMinimalGateFixture(aliasBarrel);
    try {
      const aliasRun = runDeadCodeGate(aliasDir);
      assert.equal(aliasRun.status, 1, 'expected new unused barrel alias to be rejected');
      assert.ok(
        aliasRun.result.unusedExports.new.includes('gateway-server/src/http/auth.ts#extraUnused'),
        `expected extraUnused in findings, got: ${JSON.stringify(aliasRun.result.unusedExports.new)}`,
      );
    } finally {
      fs.rmSync(aliasDir, { recursive: true, force: true });
    }

    const submoduleBarrel = `${originalBarrel}\nexport { newUnusedHelper } from '../shared/trusted-proxy.js';\n`;
    const submoduleDir = createMinimalGateFixture(
      submoduleBarrel,
      '\nexport function newUnusedHelper(): boolean { return true; }\n',
    );
    try {
      const submoduleRun = runDeadCodeGate(submoduleDir);
      assert.equal(submoduleRun.status, 1, 'expected newly re-exported unused submodule symbol to be rejected');
      assert.ok(
        submoduleRun.result.unusedExports.new.includes('gateway-server/src/http/auth.ts#newUnusedHelper'),
        `expected newUnusedHelper in findings, got: ${JSON.stringify(submoduleRun.result.unusedExports.new)}`,
      );
    } finally {
      fs.rmSync(submoduleDir, { recursive: true, force: true });
    }
  });
});
