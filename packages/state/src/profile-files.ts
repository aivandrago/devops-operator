/**
 * A profile's small JSON files (tokens, device sign-ins, links, imports…), on disk or in the record (ADR 0001 §2.3
 * Files). With SQLite as the record nothing changes: the file is written whole beside state.db (a temporary file,
 * 0600, renamed over it). In the record mode (DOP_STORE=kurwa, kurwa-embedded) the files of a profile directory are
 * whole-file records of the profile's store (collection `file.v`, one record per file name), so the profile is all
 * in the store, with its backups and its one writer.
 *
 * - The profile's record is the one this process has open; a command that has none open opens it for the call (read
 *   only while another process, dop serve, writes the profile: a write is then refused with the reason).
 * - A file still on disk in a record-mode profile is taken into the record at its first read and renamed to
 *   `<name>.imported` (kept, never deleted). When the record already has the file, the record's copy stands.
 * - Only the names in PROFILE_FILES go to the record; any other path stays a file.
 */
import { chmodSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FILE_COLL } from './record-db.js';
import { RecordProfile, recordMode } from './record-profile.js';

/** The files of a profile directory that the record mode keeps in the store. */
export const PROFILE_FILES = new Set([
  'api-tokens.json', 'api-users.json', 'machine-tokens.json', 'source-tokens.json', 'poller-tokens.json', 'mcp-tokens.json',
  'device-sessions.json', 'hyperhands.json', 'imports.json', 'discover.json', 'prod.json', 'cli-creds.json',
]);

export interface ProfileFile {
  exists(): boolean;
  /** The text, or undefined when there is no such file. */
  read(): string | undefined;
  /** Write the whole file (0600 on disk). */
  write(text: string): void;
  remove(): void;
  /** When it was last written (ms; -1 when there is none). */
  mtime(): number;
  /** Where it is: 'disk' or 'record'. */
  readonly where: 'disk' | 'record';
}

/** The file at `path`: on disk, or in the profile's record (see above). */
export function profileFile(path: string, env: NodeJS.ProcessEnv = process.env): ProfileFile {
  const name = basename(path);
  if (!recordMode(env) || !PROFILE_FILES.has(name)) return diskFile(path);
  return recordFile(dirname(path), name, env);
}

function diskFile(path: string): ProfileFile {
  return {
    where: 'disk',
    exists: () => existsSync(path),
    read: () => { try { return readFileSync(path, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; } },
    write: (text) => {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, text, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, path);
    },
    remove: () => { try { unlinkSync(path); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; } },
    mtime: () => { try { return statSync(path).mtimeMs; } catch { return -1; } },
  };
}

function recordFile(dir: string, name: string, env: NodeJS.ProcessEnv): ProfileFile {
  /** The profile's record for one call: the one open in this process, else opened (and released) for it. */
  const use = <T>(f: (p: RecordProfile) => T): T => {
    const got = RecordProfile.openAt(dir);
    if (got) return f(got);
    const p = RecordProfile.open(dir, env, { waitLeaseMs: 0, log: () => undefined });
    try { return f(p); } finally { p.release(); }
  };
  const disk = join(dir, name);
  /** A file left on disk: into the record (when it has none and can be written), then kept as <name>.imported. */
  const taken = (p: RecordProfile): void => {
    if (!existsSync(disk) || p.readOnly) return;
    if (!p.getFile(name)) p.putFile(name, readFileSync(disk, 'utf8'), statSync(disk).mtimeMs);
    let to = `${disk}.imported`;
    if (existsSync(to)) to = `${disk}.imported-${Date.now()}`;
    renameSync(disk, to);
  };
  /** Read: the record's copy; a read-only opener that finds only the disk file reads that. */
  const get = (p: RecordProfile): { text: string; at: number } | undefined => {
    taken(p);
    const f = p.getFile(name);
    if (f || !p.readOnly || !existsSync(disk)) return f;
    return { text: readFileSync(disk, 'utf8'), at: statSync(disk).mtimeMs };
  };
  return {
    where: 'record',
    exists: () => use((p) => !!get(p)),
    read: () => use((p) => get(p)?.text),
    write: (text) => use((p) => { taken(p); p.putFile(name, text); }),
    remove: () => use((p) => { taken(p); p.putFile(name, undefined); }),
    mtime: () => use((p) => get(p)?.at ?? -1),
  };
}

/**
 * The files of a profile's record written back as files into `dir` (the way back to SQLite: export-sqlite --files),
 * each whole, 0600; returns their names. A file of the same name in `dir` is replaced.
 */
export function exportFiles(kv: { ids(coll: string): number[]; getBodies(coll: string, ids: number[]): (string | undefined)[] }, dir: string): string[] {
  const ids = kv.ids(FILE_COLL);
  const out: string[] = [];
  if (!ids.length) return out;
  kv.getBodies(FILE_COLL, ids).forEach((b) => {
    if (!b) return;
    const f = JSON.parse(b) as { name: string; text: string };
    if (!PROFILE_FILES.has(f.name)) return;
    diskFile(join(dir, f.name)).write(f.text);
    out.push(f.name);
  });
  return out.sort();
}
