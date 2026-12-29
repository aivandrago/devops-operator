/**
 * A renamed work profile (SPEC §9.1.7). The Workspace takes its new name and lists the old one in `spec.aliases`;
 * then, at the next start, core moves the data folder of the old name to the new one:
 *
 * 1. copies of state.db and config.db as they were (`*.before-rename-<old>-<new>.db`, in the folder);
 * 2. config.db, then state.db, moved to the new name (state/rename.ts), each in one transaction; when state.db fails,
 *    config.db is moved back, so the folder stays as it was;
 * 3. the folder renamed, and a link of the old name to it, so scripts and paths written with the old name still work;
 * 4. the proposals of Settings → Profiles that name the old profile.
 *
 * Undo: the Workspace back to the old name with the new one in `spec.aliases` (the same steps the other way).
 *
 * The aliases stay valid afterwards: `/w/<old>/` pages redirect, `/w/<old>/api/…` answers as the profile, `--ws <old>`
 * opens it, a resource that says `metadata.workspace: <old>` belongs to it, and audit rows written under the old
 * name (the audit chain is never rewritten) still count as the profile's.
 */
import { existsSync, lstatSync, readlinkSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { recordMode, renameInConfigDb, renameInStateDb, type RenameCounts } from '@devops-operator/state';
import { profileRegistry } from './profiles.js';

// ------------------------------------------------------------------ aliases of the profiles of this process
const ALIASES = new Map<string, string[]>();

/** The former names of a profile (its Workspace spec.aliases), for readers of old audit rows and addresses. */
export function setWorkspaceAliases(workspace: string, aliases: readonly string[] | undefined): void {
  ALIASES.set(workspace, [...new Set((aliases ?? []).filter((a) => a && a !== workspace))]);
}

/** The aliases of a profile. */
export function workspaceAliases(workspace: string): string[] { return ALIASES.get(workspace) ?? []; }

/** Is `value` this profile: its name, or one of its former names? */
export function sameWorkspace(workspace: string, value: unknown): boolean {
  return value === workspace || (typeof value === 'string' && workspaceAliases(workspace).includes(value));
}

/** Which profile a name means: the profile itself, or the one that lists it as a former name. */
export function canonicalWorkspace(name: string, profiles: { name: string; aliases?: readonly string[] }[]): string | undefined {
  if (profiles.some((p) => p.name === name)) return name;
  return profiles.find((p) => p.aliases?.includes(name))?.name;
}

// ------------------------------------------------------------------ the move
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const exists = (p: string) => { try { lstatSync(p); return true; } catch { return false; } };

export interface ProfileRenameResult { from: string; to: string; state: RenameCounts; config: RenameCounts; backups: string[] }

export interface ProfileRenameOptions {
  dataRoot: string;
  from: string;
  to: string;
  masterKey?: () => Buffer | undefined;
  /** The Workspace as the folder declares it now (name `to`): its title and aliases count at once. */
  workspaceDoc?: Record<string, unknown>;
  now?: () => number;
  log?: (s: string) => void;
}

/** Is there a data folder of `from` waiting to be moved to `to`? */
export function renamePending(dataRoot: string, from: string, to: string): boolean {
  const a = join(dataRoot, from);
  if (!exists(a) || isLink(a)) return false;
  if (existsSync(join(a, 'state.db')) || existsSync(join(a, 'config.db'))) return true;
  // the record mode: the embedded store's directory (a cluster namespace follows the folder's name: also pending)
  return recordMode(process.env) !== undefined && (existsSync(join(a, 'kurwa')) || recordMode(process.env) === 'kurwa');
}

function backup(db: string, to: string): string | undefined {
  if (!existsSync(db)) return undefined;
  let out = to;
  for (let i = 2; existsSync(out); i++) out = to.replace(/\.db$/, `.${i}.db`);
  const d = new (createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')).DatabaseSync(db);
  try { d.exec('PRAGMA busy_timeout = 5000;'); d.prepare('VACUUM INTO ?').run(out); } finally { d.close(); }
  return out;
}

/**
 * Move the data of profile `from` to `to` (see above). Undefined when there is nothing to move. Throws, changing
 * nothing, when both folders hold data or a database does not move.
 */
export function renameProfileData(o: ProfileRenameOptions): ProfileRenameResult | undefined {
  const { dataRoot, from, to } = o;
  if (!renamePending(dataRoot, from, to)) return undefined;
  // the record mode keeps a profile's data under its name in the store: moving it is not built yet; refused, so the
  // profile never starts empty under the new name while its data stays under the old one
  if (recordMode(process.env)) throw new Error(`profile ${from} is renamed to ${to}, but its data is in the store (DOP_STORE=${process.env.DOP_STORE}), where a rename is not supported yet: keep the name ${from}, or move with SQLite (export-sqlite, rename, switch back)`);
  const a = join(dataRoot, from);
  const b = join(dataRoot, to);
  if (exists(b) && !isLink(b)) throw new Error(`profile ${from} is renamed to ${to}, but both data folders exist (${a}, ${b}): move one away by hand`);
  const backups = [
    backup(join(a, 'state.db'), join(a, `state.before-rename-${from}-${to}.db`)),
    backup(join(a, 'config.db'), join(a, `config.before-rename-${from}-${to}.db`)),
  ].filter((x): x is string => !!x);
  const cfg = join(a, 'config.db');
  const st = join(a, 'state.db');
  const config = existsSync(cfg) ? renameInConfigDb(cfg, from, to, { ...(o.masterKey ? { masterKey: o.masterKey } : {}), ...(o.workspaceDoc ? { workspaceDoc: o.workspaceDoc } : {}), ...(o.now ? { now: o.now } : {}) }) : {};
  let state: RenameCounts = {};
  try {
    if (existsSync(st)) state = renameInStateDb(st, from, to);
  } catch (e) {
    try { if (existsSync(cfg)) renameInConfigDb(cfg, to, from, o.masterKey ? { masterKey: o.masterKey } : {}); } catch (e2) { o.log?.(`rename ${from} → ${to}: config.db could not be moved back (${(e2 as Error).message}); copies: ${backups.join(', ')}`); }
    throw new Error(`profile ${from} → ${to}: state.db did not move (${(e as Error).message}); nothing was changed`);
  }
  // a link of the new name left by an earlier rename the other way
  if (isLink(b)) unlinkSync(b);
  renameSync(a, b);
  symlinkSync(to, a);
  try {
    profileRegistry(dataRoot).update((f) => {
      for (const r of f.requests) {
        if (r.profile === from) r.profile = to;
        if (r.input && r.input.to === from) r.input.to = to;
        if (r.input && r.input.from === from) r.input.from = to;
      }
      for (const p of f.profiles) if (p.from === from) p.from = to;
    });
  } catch (e) { o.log?.(`rename ${from} → ${to}: Settings → Workspace → Profiles proposals keep the old name (${(e as Error).message})`); }
  o.log?.(`profile ${from} renamed to ${to}: data moved to ${b} (a link ${a} → ${to} stays); copies before: ${backups.join(', ') || 'none'}`);
  return { from, to, state, config, backups };
}

/** Where a link of a former name points, if it is one (doctor). */
export function aliasLink(dataRoot: string, name: string): string | undefined {
  const p = join(dataRoot, name);
  return isLink(p) ? readlinkSync(p) : undefined;
}
