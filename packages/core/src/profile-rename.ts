/**
 * A renamed work profile (SPEC §9.1.7). The Workspace takes its new name and lists the old one in `spec.aliases`;
 * then, at the next start, core moves the data folder of the old name to the new one:
 *
 * 1. a copy of its store as it was is kept (with the backups, or in the folder);
 * 2. another copy is renamed (state/record-rename.ts), checked and put in the store's place; until then nothing changed;
 * 3. the folder renamed, and a link of the old name to it, so scripts and paths written with the old name still work;
 * 4. the proposals of Settings → Profiles that name the old profile.
 *
 * Undo: the Workspace back to the old name with the new one in `spec.aliases` (the same steps the other way).
 *
 * The aliases stay valid afterwards: `/w/<old>/` pages redirect, `/w/<old>/api/…` answers as the profile, `--ws <old>`
 * opens it, a resource that says `metadata.workspace: <old>` belongs to it, and audit rows written under the old
 * name (the audit chain is never rewritten) still count as the profile's.
 */
import { existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadKurwa, recordMode, renameInRecord, type RenameCounts } from '@devops-operator/state';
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
  // the embedded store's directory; on the cluster the namespace follows the folder's name: also pending
  return recordMode() === 'kurwa' || existsSync(join(a, 'kurwa')) || existsSync(join(a, OLD));
}

/** The store as it was, while the renamed copy takes its place (a stop between the two renames puts it back). */
const OLD = '.kurwa-before-rename';

/**
 * The embedded store: a copy to keep (with the backups, or in the folder), a second one to work on beside the profiles,
 * and the finished one in the store's place. Until then the profile is as it was.
 */
function renameStore(o: ProfileRenameOptions, a: string): Pick<ProfileRenameResult, 'state' | 'config' | 'backups'> {
  const { dataRoot, from, to } = o;
  const Store = loadKurwa().Store;
  if (!Store.backup) throw new Error(`profile ${from} → ${to}: this store module cannot copy a store (0.2.0 or newer can); nothing was changed`);
  const dir = join(a, 'kurwa'), old = join(a, OLD), work = join(dataRoot, `.rename-${from}`);
  if (!existsSync(dir) && existsSync(old)) renameSync(old, dir);
  rmSync(old, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  const stamp = new Date((o.now ?? Date.now)()).toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z');
  const first = join(process.env.DOP_BACKUP_DIR?.trim() || a, `${from}-before-rename-${to}-${stamp}`);
  // never the folder of an earlier copy: it is also removed when this rename fails
  let keep = first;
  for (let i = 2; existsSync(keep); i++) keep = `${first}-${i}`;
  let moved: { state: RenameCounts; config: RenameCounts };
  try {
    // held for the time of the copy: no other dop writes meanwhile (refused when core runs on it)
    const held = Store.open(dir, { durability: 'always' });
    try {
      for (const d of [keep, join(work, 'kurwa')]) { mkdirSync(d, { recursive: true, mode: 0o700 }); Store.backup(dir, d); }
      moved = renameInRecord(work, from, to, { ...(o.masterKey ? { masterKey: o.masterKey } : {}), ...(o.workspaceDoc ? { workspaceDoc: o.workspaceDoc } : {}), ...(o.now ? { now: o.now } : {}), ...(o.log ? { log: o.log } : {}) });
    } finally { held.close(); }
  } catch (e) {
    for (const d of [work, keep]) rmSync(d, { recursive: true, force: true });
    const m = (e as Error).message;
    throw new Error(`profile ${from} → ${to}: ${/KURWA_LOCKED/.test(m) ? 'another dop has its store open: stop it first' : m}; nothing was changed`);
  }
  renameSync(dir, old);
  renameSync(join(work, 'kurwa'), dir);
  rmSync(work, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  return { ...moved, backups: [keep] };
}

/**
 * Move the data of profile `from` to `to` (see above). Undefined when there is nothing to move. Throws, changing
 * nothing, when both folders hold data or a database does not move.
 */
export function renameProfileData(o: ProfileRenameOptions): ProfileRenameResult | undefined {
  const { dataRoot, from, to } = o;
  if (!renamePending(dataRoot, from, to)) return undefined;
  // on the store cluster a profile's data is kept under its name: moving it is not built; refused, so the profile never
  // starts empty under the new name while its data stays under the old one
  if (recordMode() === 'kurwa') throw new Error(`profile ${from} is renamed to ${to}, but its data is in the store cluster (DOP_STORE=kurwa), where a rename is not supported yet: keep the name ${from}`);
  const a = join(dataRoot, from);
  const b = join(dataRoot, to);
  if (exists(b) && !isLink(b)) throw new Error(`profile ${from} is renamed to ${to}, but both data folders exist (${a}, ${b}): move one away by hand`);
  const { state, config, backups } = renameStore(o, a);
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
  o.log?.(`profile ${from} renamed to ${to}: data moved to ${b} (a link ${a} → ${to} stays); copies before: ${backups.map((x) => (x.startsWith(`${a}/`) ? join(b, x.slice(a.length + 1)) : x)).join(', ') || 'none'}`);
  return { from, to, state, config, backups };
}

/** Where a link of a former name points, if it is one (doctor). */
export function aliasLink(dataRoot: string, name: string): string | undefined {
  const p = join(dataRoot, name);
  return isLink(p) ? readlinkSync(p) : undefined;
}
