/**
 * `dop admin backup` and `restore`: the data folder in one file, and back.
 *
 * - Every SQLite file (each profile's state.db and config.db) is copied with `VACUUM INTO`: a consistent copy while
 *   core keeps running. Every other file (sign-in users and tokens, the profile registry, poller files) is copied as
 *   it is; SQLite's -wal and -shm files are not needed and left out.
 * - The key of the credential store is NOT in the backup: it lives outside the data folder on purpose, so a copy of
 *   the data opens no credential. `--include-key` puts it in anyway (one file to carry, and to protect).
 * - `manifest.json` names the version that wrote the backup and the schema of each database, so `restore` refuses a
 *   backup of a newer version, as core refuses newer files.
 * - `restore` puts what was in the data folder aside first (`.before-restore-<time>/` inside it) and refuses while
 *   core seems to be running (a -wal file is there).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { Io } from './commands.js';
import { parse } from './task.js';
import { storeKeyPath } from './store-key.js';

export const BACKUP_HELP = `dop admin backup: a consistent copy of the data folder in one .tar.gz

usage:
  backup [--out <file.tar.gz>|-] [--data <dir>] [--include-key] [--store-key <file>]
  restore <file.tar.gz>|- [--data <dir>] [--force] [--store-key <file>]

backup copies every database with VACUUM INTO (core may keep running) and the other files of the data folder.
The key of the credential store is left out unless --include-key: keep it in a different place from the backup.
--out - writes the archive to standard output (kubectl exec … -- dop admin backup --out - > dop.tar.gz).
restore needs core stopped. It refuses a backup made by a newer version, puts the current content of the data
folder aside in <data>/.before-restore-<time>/, then unpacks the backup. With a key in the backup, the key file is
written only where none exists.`;

const ASIDE = /^\.(before-restore|restore-tmp)-/;
const KEY_IN_ARCHIVE = 'store-key/connections.key';

interface DbEntry { file: string; kind: 'state' | 'config' | 'other'; schema: number }
export interface Manifest {
  format: 1;
  createdAt: string;
  build: { version: string; commit: string; date: string };
  databases: DbEntry[];
  files: string[];
  includesKey: boolean;
}

function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    if (dir === root && ASIDE.test(name)) continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) walk(root, p, out);
    else if (st.isFile()) out.push(relative(root, p));
  }
  return out;
}

const isDb = (f: string) => f.endsWith('.db');
const isSidecar = (f: string) => /\.db-(wal|shm|journal)$/.test(f);
const dbKind = (f: string): DbEntry['kind'] => (f.endsWith('state.db') ? 'state' : f.endsWith('config.db') ? 'config' : 'other');

async function schemaOf(sqlite: typeof import('node:sqlite'), path: string, kind: DbEntry['kind']): Promise<number> {
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    if (kind === 'config') {
      try { return Number((db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value?: string } | undefined)?.value ?? 0); } catch { return 0; }
    }
    return Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  } finally { db.close(); }
}

function tar(args: string[], stdio: 'pipe' | 'stdout' | 'stdin'): void {
  const r = spawnSync('tar', args, { stdio: stdio === 'stdout' ? ['ignore', 'inherit', 'pipe'] : stdio === 'stdin' ? ['inherit', 'pipe', 'pipe'] : 'pipe' });
  if (r.error) throw new Error(`tar: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`tar failed: ${String(r.stderr ?? '').trim() || `exit ${r.status}`}`);
}

export async function backup(args: string[], io: Io): Promise<number> {
  const fl = parse(args);
  if (fl.f.help !== undefined || fl.pos[0] === 'help') { io.out(BACKUP_HELP); return 0; }
  const data = resolve(fl.f.data ?? 'data');
  if (!existsSync(data) || !statSync(data).isDirectory()) { io.err(`no data folder at ${data} (--data <dir>)`); return 2; }
  const toStdout = fl.f.out === '-';
  const say = toStdout ? io.err : io.out;
  const out = toStdout ? '-' : resolve(fl.f.out ?? `devops-operator-backup-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}.tar.gz`);
  if (!toStdout && (out === data || out.startsWith(data + '/'))) { io.err('write the backup outside the data folder (--out <file>)'); return 2; }
  const includeKey = fl.f['include-key'] !== undefined;
  const sqlite = await import('node:sqlite');
  const { buildInfo } = await import('@devops-operator/core');
  const tmp = mkdtempSync(join(tmpdir(), 'dop-backup-'));
  try {
    const stage = join(tmp, 'data');
    mkdirSync(stage, { mode: 0o700 });
    const databases: DbEntry[] = [];
    const files: string[] = [];
    for (const f of walk(data)) {
      if (isSidecar(f)) continue;
      const to = join(stage, f);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      if (isDb(f)) {
        const db = new sqlite.DatabaseSync(join(data, f), { readOnly: true });
        try {
          db.exec('PRAGMA busy_timeout = 10000');
          db.prepare('VACUUM INTO ?').run(to);
        } finally { db.close(); }
        const kind = dbKind(f);
        databases.push({ file: f, kind, schema: await schemaOf(sqlite, to, kind) });
      } else {
        copyFileSync(join(data, f), to);
        files.push(f);
      }
      chmodSync(to, 0o600);
    }
    if (includeKey) {
      const key = storeKeyPath(fl.f['store-key']);
      if (!key || !existsSync(key)) { io.err(`--include-key: no key file${key ? ` at ${key}` : ''} (--store-key <file> or DOP_STORE_KEY_FILE)`); return 2; }
      mkdirSync(join(tmp, 'store-key'), { mode: 0o700 });
      copyFileSync(key, join(tmp, KEY_IN_ARCHIVE));
      chmodSync(join(tmp, KEY_IN_ARCHIVE), 0o600);
      io.err('WARNING: this backup holds the key of the credential store: whoever has the file can open every stored credential. Keep it encrypted and apart.');
    }
    const manifest: Manifest = { format: 1, createdAt: new Date().toISOString(), build: buildInfo(), databases, files, includesKey: includeKey };
    writeFileSync(join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const parts = ['manifest.json', 'data', ...(includeKey ? ['store-key'] : [])];
    if (toStdout) tar(['-czf', '-', '-C', tmp, ...parts], 'stdout');
    else {
      tar(['-czf', out, '-C', tmp, ...parts], 'pipe');
      chmodSync(out, 0o600);
    }
    say(`backup ${toStdout ? 'written to standard output' : out}: ${databases.length} database(s), ${files.length} other file(s)${includeKey ? ', WITH the store key' : ', without the store key'}`);
    return 0;
  } catch (e) {
    io.err(`backup failed: ${(e as Error).message}`);
    return 1;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export async function restore(args: string[], io: Io): Promise<number> {
  const fl = parse(args);
  const src = fl.pos[0];
  if (!src || fl.f.help !== undefined || src === 'help') { io.err(BACKUP_HELP); return src === 'help' || fl.f.help !== undefined ? 0 : 2; }
  const data = resolve(fl.f.data ?? 'data');
  const force = fl.f.force !== undefined;
  mkdirSync(data, { recursive: true });
  const running = walk(data).filter((f) => /\.db-wal$/.test(f) && statSync(join(data, f)).size > 0);
  if (running.length && !force) {
    io.err(`core seems to be running on ${data} (${running[0]} is in use): stop it first, or --force if it is not running`);
    return 2;
  }
  const { STATE_SCHEMA, CONFIG_SCHEMA } = await import('@devops-operator/state');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const tmp = join(data, `.restore-tmp-${stamp}`);
  mkdirSync(tmp, { mode: 0o700 });
  try {
    if (src === '-') tar(['-xzf', '-', '-C', tmp], 'stdin');
    else {
      if (!existsSync(src)) { io.err(`no file ${src}`); return 2; }
      tar(['-xzf', resolve(src), '-C', tmp], 'pipe');
    }
    let m: Manifest;
    try { m = JSON.parse(readFileSync(join(tmp, 'manifest.json'), 'utf8')) as Manifest; } catch { io.err(`${src} is not a dop backup (no manifest.json)`); return 2; }
    if (m.format !== 1) { io.err(`backup format ${String(m.format)} is not known to this version`); return 2; }
    for (const d of m.databases) {
      const known = d.kind === 'state' ? STATE_SCHEMA : d.kind === 'config' ? CONFIG_SCHEMA : Infinity;
      if (d.schema > known) {
        io.err(`this backup was made by a newer version (${m.build.version}, ${d.file}: ${d.kind} schema ${d.schema}; this build knows up to ${known}). Restore it with that version or a newer one.`);
        return 2;
      }
    }
    for (const f of [...m.databases.map((d) => d.file), ...m.files]) {
      if (f.startsWith('/') || f.split('/').includes('..') || !existsSync(join(tmp, 'data', f))) { io.err(`the backup is damaged: ${f}`); return 2; }
    }
    // what is there now goes aside, never deleted
    const now = readdirSync(data).filter((n) => !ASIDE.test(n));
    let aside = '';
    if (now.length) {
      aside = join(data, `.before-restore-${stamp}`);
      mkdirSync(aside, { mode: 0o700 });
      for (const n of now) renameSync(join(data, n), join(aside, n));
    }
    for (const n of readdirSync(join(tmp, 'data'))) renameSync(join(tmp, 'data', n), join(data, n));
    io.out(`restored ${m.databases.length} database(s) and ${m.files.length} other file(s) from a backup of ${m.createdAt} (version ${m.build.version})`);
    if (aside) io.out(`the previous content of the data folder is in ${aside}: delete it once the restore is checked`);
    if (m.includesKey) {
      const key = storeKeyPath(fl.f['store-key']);
      const mine = readFileSync(join(tmp, KEY_IN_ARCHIVE));
      if (!key) io.out('the backup holds the store key, but no key file is set (DOP_STORE_KEY_FILE): put it in place yourself');
      else if (!existsSync(key)) {
        mkdirSync(dirname(key), { recursive: true, mode: 0o700 });
        writeFileSync(key, mine, { mode: 0o600, flag: 'wx' });
        io.out(`store key written to ${key}`);
      } else if (!readFileSync(key).equals(mine)) io.err(`WARNING: ${key} differs from the key in the backup: the restored credentials open only with the key of the backup`);
    } else io.out('the store key is not in the backup: stored credentials open with the key file you kept apart (DOP_STORE_KEY_FILE)');
    return 0;
  } catch (e) {
    io.err(`restore failed: ${(e as Error).message}`);
    return 1;
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
