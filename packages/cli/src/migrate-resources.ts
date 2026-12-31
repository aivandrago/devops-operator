/**
 * `dop admin migrate-resources`: the stored resources of each profile get the current apiVersion,
 * `dop.hypersurgery.dev/v1alpha1`, instead of the old `devops-operator/v1alpha1` (docs/cli.md).
 *
 * dop reads both, so nothing depends on it: it keeps exports, history and hashes in one form. Idempotent (a second run
 * finds nothing), `--dry-run` only counts, each profile is one transaction. `--back` writes the old apiVersion again: for
 * a rollback to a build before the rename, which reads only the old one. Core has to be stopped, except for a dry run.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Io } from './commands.js';

export const MIGRATE_RESOURCES_HELP = `dop admin migrate-resources [--data <dir>] [--ws <profile>] [--dry-run] [--back] [--json]
    the stored resources of each profile to apiVersion dop.hypersurgery.dev/v1alpha1; dop reads the old
    devops-operator/v1alpha1 too. Stop core first (a backup before: dop admin backup).
    --dry-run only counts; --back writes the old apiVersion again (before a rollback to an older build).`;

export async function migrateResources(args: string[], io: Io): Promise<number> {
  let data = 'data';
  let ws: string | undefined;
  let dry = false, back = false, json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--data') data = args[++i] ?? data;
    else if (a === '--ws') ws = args[++i];
    else if (a === '--dry-run') dry = true;
    else if (a === '--back') back = true;
    else if (a === '--json') json = true;
    else if (a === '-h' || a === '--help') { io.out(MIGRATE_RESOURCES_HELP); return 0; }
    else { io.err(`unknown argument ${a}\n\n${MIGRATE_RESOURCES_HELP}`); return 2; }
  }
  const root = resolve(data);
  if (!existsSync(root) || !statSync(root).isDirectory()) { io.err(`no data folder ${root} (give --data <dir>)`); return 2; }
  const { API_VERSION, LEGACY_API_VERSIONS } = await import('@devops-operator/resources');
  const { openProfileConfig, profileDataExists } = await import('@devops-operator/state');
  const [from, to] = back ? [[API_VERSION], LEGACY_API_VERSIONS[0]!] : [LEGACY_API_VERSIONS, API_VERSION];
  const names = ws ? [ws] : readdirSync(root).filter((d) => !d.startsWith('.') && profileDataExists(join(root, d))).sort();
  if (ws && !profileDataExists(join(root, ws))) { io.err(`no profile data in ${join(root, ws)}`); return 2; }
  const out: { profile: string; versions: number; rewritten: number }[] = [];
  for (const name of names) {
    const store = openProfileConfig(root, name);
    try {
      out.push({ profile: name, ...store.rewriteApiVersion(from, to, dry ? { dryRun: true } : {}) });
    } finally {
      store.close();
    }
  }
  if (json) { io.out(JSON.stringify({ to, dryRun: dry, profiles: out }, null, 2)); return 0; }
  if (!out.length) io.out(`no profile with data in ${root}`);
  for (const r of out) {
    io.out(`${r.profile}: ${r.rewritten} of ${r.versions} versions ${dry ? 'would get' : r.rewritten ? 'got' : 'already have'} apiVersion ${to}`);
  }
  return 0;
}
