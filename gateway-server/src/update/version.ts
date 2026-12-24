/**
 * Zero-hardcoding semver parsing/comparison and dynamic package.json version reader
 * for gateway-server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compareSemver, maxSemver, parseSemver } from '#shared-protocol/semver';
import type { ParsedSemver } from '#shared-protocol/semver';

export { compareSemver, maxSemver, parseSemver };
export type { ParsedSemver };

export const GATEWAY_WIRE_COMPAT_LEVEL = 1;

export function readPackageVersion(pkgPath: string): string | null {
  try {
    const raw = fs.readFileSync(pkgPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return parseSemver(parsed.version)?.normalized ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolves the `<appRoot>/package.json` for the currently running gateway-server
 * bundle (works identically from `src/update/version.ts` and `dist/update/version.js`).
 */
export function resolveAppRootPackagePath(fromMetaUrl: string = import.meta.url): string {
  const dir = path.dirname(fileURLToPath(fromMetaUrl));
  return path.resolve(dir, '../../package.json');
}
