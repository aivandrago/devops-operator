/**
 * Which build this is: the version of the packages, and the commit and date the image was built from.
 *
 * The version comes from `build.json` at the root of the install when the image wrote one there
 * (`{"version": "<x.y.z>", "commit": "<sha>", "date": "<ISO date>"}`), else from packages/core/package.json, so an
 * image built as a layer over an older one reports its own version, not its base's. The commit and date come from
 * `build.json` too, else from DOP_BUILD_COMMIT / DOP_BUILD_DATE, else they are "unknown" (a build from source).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BuildInfo { version: string; commit: string; date: string }

let cached: BuildInfo | undefined;

function readJson(path: string): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; } catch { return undefined; }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function buildInfo(env: NodeJS.ProcessEnv = process.env): BuildInfo {
  if (cached) return cached;
  const here = dirname(fileURLToPath(import.meta.url)); // packages/core/dist
  const pkg = readJson(join(here, '../package.json'));
  const built = readJson(join(here, '../../../build.json')) ?? {};
  cached = {
    version: str(built.version) ?? str(pkg?.version) ?? '0.0.0',
    commit: str(built.commit) ?? str(env.DOP_BUILD_COMMIT) ?? 'unknown',
    date: str(built.date) ?? str(env.DOP_BUILD_DATE) ?? 'unknown',
  };
  return cached;
}

/** "0.1.0 (commit 1a2b3c4, built 2026-12-18)" */
export function buildLine(b: BuildInfo = buildInfo()): string {
  const parts = [b.commit !== 'unknown' ? `commit ${b.commit.slice(0, 12)}` : null, b.date !== 'unknown' ? `built ${b.date}` : null].filter(Boolean);
  return parts.length ? `${b.version} (${parts.join(', ')})` : b.version;
}
