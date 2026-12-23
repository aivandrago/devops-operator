/**
 * `dop admin migrate-resources`: the stored resources of each profile (its config.db) get the current apiVersion,
 * `dop.hypersurgery.dev/v1alpha1`, instead of the old `devops-operator/v1alpha1` (docs/cli.md).
 *
 * dop reads both, so nothing depends on it: it keeps exports, history and hashes in one form. Idempotent (a second run
 * finds nothing), `--dry-run` only counts, and before it writes a file it copies it with VACUUM INTO beside it
 * (`config.before-api-<time>.db`). `--back` writes the old apiVersion again: for a rollback to a build before the rename,
 * which reads only the old one. Core may keep running.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Io } from './commands.js';

export const MIGRATE_RESOURCES_HELP = `dop admin migrate-resources [--data <dir>] [--ws <profile>] [--dry-run] [--back] [--json]
    the stored resources of each profile (config.db) to apiVersion dop.hypersurgery.dev/v1alpha1; dop reads the old
    devops-operator/v1alpha1 too. A copy of each file it changes is kept beside it (config.before-api-<time>.db).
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
  const { ConfigStore } = await import('@devops-operator/state');
  const [from, to] = back ? [[API_VERSION], LEGACY_API_VERSIONS[0]!] : [LEGACY_API_VERSIONS, API_VERSION];
  const names = ws ? [ws] : readdirSync(root).filter((d) => !d.startsWith('.') && existsSync(join(root, d, 'config.db'))).sort();
  if (ws && !existsSync(join(root, ws, 'config.db'))) { io.err(`no ${join(root, ws, 'config.db')}`); return 2; }
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '');
  const out: { profile: string; versions: number; rewritten: number; backup?: string }[] = [];
  for (const name of names) {
    const file = join(root, name, 'config.db');
    const store = new ConfigStore(file);
    try {
      let backup = join(root, name, `config.before-api-${stamp}.db`);
      for (let n = 2; existsSync(backup); n++) backup = join(root, name, `config.before-api-${stamp}-${n}.db`);
      const r = store.rewriteApiVersion(from, to, { ...(dry ? { dryRun: true } : {}), backup });
      out.push({ profile: name, ...r });
    } finally {
      store.close();
    }
  }
  if (json) { io.out(JSON.stringify({ to, dryRun: dry, profiles: out }, null, 2)); return 0; }
  if (!out.length) io.out(`no profile with a config.db in ${root}`);
  for (const r of out) {
    io.out(`${r.profile}: ${r.rewritten} of ${r.versions} versions ${dry ? 'would get' : r.rewritten ? 'got' : 'already have'} apiVersion ${to}${r.backup ? ` (copy before: ${r.backup})` : ''}`);
  }
  return 0;
}
