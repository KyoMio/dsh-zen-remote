#!/usr/bin/env node
// sync-shared-core.mjs — Deterministic generator and drift gate for shared/ core modules.
// Syncs every TypeScript module in shared/ into read-only mirrors at src/shared/ and
// gateway-server/src/shared/ so both packages compile independently (preserving rootDir=src
// and gateway-server's standalone Docker build context) while keeping a single source of truth.
//
// Usage:
//   node scripts/sync-shared-core.mjs             # write mirrors
//   node scripts/sync-shared-core.mjs --check     # fail non-zero on any drift
//   node scripts/sync-shared-core.mjs --root DIR  # override repo root (for tests)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const SHARED_SOURCE_DIR = 'shared';
export const SHARED_TARGETS = [
  { id: 'root', dir: 'src/shared' },
  { id: 'gateway', dir: 'gateway-server/src/shared' },
];

function normalizeLf(text) {
  const lf = text.replace(/\r\n/g, '\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}

export function renderMirroredModule(fileName, sourceContent, _target) {
  const banner = [
    '// AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.',
    `// Source of truth: ${SHARED_SOURCE_DIR}/${fileName}`,
    '// Run `node scripts/sync-shared-core.mjs` to regenerate.',
    '',
  ].join('\n');
  return `${banner}${normalizeLf(sourceContent)}`;
}

function listTsFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function syncSharedCore({ root = DEFAULT_ROOT, check = false } = {}) {
  const resolvedRoot = resolve(root);
  const sourceDir = join(resolvedRoot, SHARED_SOURCE_DIR);
  const sourceFiles = listTsFiles(sourceDir);
  if (sourceFiles.length === 0) {
    throw new Error(`No .ts modules found in ${SHARED_SOURCE_DIR}/`);
  }

  const drifted = [];
  const written = [];
  const removed = [];

  for (const target of SHARED_TARGETS) {
    const targetDir = join(resolvedRoot, target.dir);
    const expectedSet = new Set(sourceFiles);
    const existingFiles = listTsFiles(targetDir);

    for (const stale of existingFiles) {
      if (expectedSet.has(stale)) continue;
      const absStale = join(targetDir, stale);
      const relStale = relative(resolvedRoot, absStale).split('\\').join('/');
      if (check) {
        drifted.push({ path: relStale, reason: 'unexpected extra file' });
      } else {
        rmSync(absStale, { force: true });
        removed.push(relStale);
      }
    }

    if (!check) {
      mkdirSync(targetDir, { recursive: true });
    }

    for (const fileName of sourceFiles) {
      const sourceText = readFileSync(join(sourceDir, fileName), 'utf8');
      const expectedContent = renderMirroredModule(fileName, sourceText, target);
      const absTarget = join(targetDir, fileName);
      const relTarget = relative(resolvedRoot, absTarget).split('\\').join('/');

      if (!existsSync(absTarget)) {
        if (check) {
          drifted.push({ path: relTarget, reason: 'missing mirror file' });
        } else {
          writeFileSync(absTarget, expectedContent, 'utf8');
          written.push(relTarget);
        }
        continue;
      }

      const actualContent = readFileSync(absTarget, 'utf8');
      if (actualContent !== expectedContent) {
        if (check) {
          drifted.push({ path: relTarget, reason: 'content differs from shared/ source of truth' });
        } else {
          writeFileSync(absTarget, expectedContent, 'utf8');
          written.push(relTarget);
        }
      }
    }
  }

  return {
    ok: drifted.length === 0,
    sourceFiles,
    drifted,
    written,
    removed,
  };
}

function parseArgs(argv) {
  let check = false;
  let root = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      check = true;
    } else if (arg === '--root' && argv[i + 1]) {
      root = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { check, root };
}

function main() {
  const { check, root } = parseArgs(process.argv.slice(2));
  let result;
  try {
    result = syncSharedCore({ root, check });
  } catch (err) {
    console.error(`✗ sync-shared-core: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (check) {
    if (!result.ok) {
      console.error(`✗ sync-shared-core: ${result.drifted.length} drifted mirror file(s) detected:`);
      for (const item of result.drifted) {
        console.error(`  ${item.path} (${item.reason})`);
      }
      console.error('  Run `node scripts/sync-shared-core.mjs` to regenerate mirrors from shared/.');
      process.exit(1);
    }
    console.log(
      `✓ sync-shared-core: ${result.sourceFiles.length} shared modules in sync across ${SHARED_TARGETS.map((t) => t.dir).join(' & ')}`,
    );
    return;
  }

  console.log(
    `✓ sync-shared-core: synced ${result.sourceFiles.length} shared modules (${result.written.length} written, ${result.removed.length} removed)`,
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
