/**
 * `dop admin backup` and `restore`: the data folder in one file, and back.
 *
 * - A profile's store (`<profile>/kurwa`) is copied by the store module: one moment of the store, also while core writes
 *   it, opened and with every chain verified before it goes into the archive. `restore` opens it again before anything
 *   is replaced. Every other file (the profile registry, the local files of a profile) is copied as it is.
 * - The SQLite files an older version left in a profile's folder are not read by anything any more and are left out;
 *   a backup that has a profile's data only in them is refused by `restore`.
 * - The key of the credential store is NOT in the backup: it lives outside the data folder on purpose, so a copy of
 *   the data opens no credential. `--include-key` puts it in anyway (one file to carry, and to protect).
 * - `manifest.json` names the version that wrote the backup and the schema of each store, so `restore` refuses a
 *   backup of a newer version, as core refuses newer files.
 * - `restore` puts what was in the data folder aside first (`.before-restore-<time>/` inside it) and refuses while
 *   core has a store in it open.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { KurwaModule } from '@devops-operator/state';
import type { Io } from './commands.js';
import { parse } from './task.js';
import { storeKeyPath } from './store-key.js';

export const BACKUP_HELP = `dop admin backup: a consistent copy of the data folder in one .tar.gz

usage:
  backup [--out <file.tar.gz>|-] [--data <dir>] [--include-key] [--store-key <file>]
  restore <file.tar.gz>|- [--data <dir>] [--force] [--store-key <file>]

backup makes one checked copy of each profile's store, and copies the other files of the data folder. Core may keep running.
The files an older version kept in SQLite (state.db, config.db) are not read any more and are left out.
The key of the credential store is left out unless --include-key: keep it in a different place from the backup.
--out - writes the archive to standard output (kubectl exec … -- dop admin backup --out - > dop.tar.gz).
restore needs core stopped. It refuses a backup made by a newer version, puts the current content of the data
folder aside in <data>/.before-restore-<time>/, then unpacks the backup. With a key in the backup, the key file is
written only where none exists.`;

const ASIDE = /^\.(before-restore|restore-tmp)-/;
const KEY_IN_ARCHIVE = 'store-key/connections.key';

/** SQLite files of a backup an older version made. */
interface DbEntry { file: string; kind: 'state' | 'config' | 'other'; schema: number }
/** A profile's embedded store: what the copy held when it was checked. */
interface StoreEntry { dir: string; records: number; chains: number; chainRows: number; state: number; config: number }
export interface Manifest {
  /** 2: a profile's data is in a store; a dop that knows only 1 would restore files it does not read, and start empty. */
  format: 1 | 2;
  createdAt: string;
  build: { version: string; commit: string; date: string };
  databases: DbEntry[];
  files: string[];
  stores?: StoreEntry[];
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

/** The folders below `root` that hold an embedded store (`<profile>/kurwa`), relative. */
function storeDirs(root: string, holds: (dir: string) => boolean): string[] {
  const out: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isDirectory() && !ASIDE.test(e.name) && holds(join(root, e.name, 'kurwa'))) out.push(join(e.name, 'kurwa'));
  }
  return out.sort();
}

/** What a store holds: its records and chain rows, and the schemas of the state and the config in it. */
function lookInto(kurwa: KurwaModule, dir: string, prefix: { rows: string; config: string }): Pick<StoreEntry, 'state' | 'config'> & { records: number; chainRows: number } {
  const s = kurwa.Store.openReadOnly!(dir) as ReturnType<NonNullable<KurwaModule['Store']['openReadOnly']>> & { stats(): { docs: number; chainRows: number } };
  try {
    const schema = (p: string) => { const m = s.get(`${p}.m`, 1); return m ? Number((JSON.parse(m.body) as { userVersion?: number }).userVersion ?? 0) : 0; };
    const st = s.stats();
    return { records: st.docs, chainRows: st.chainRows, state: schema(prefix.rows), config: schema(prefix.config) };
  } finally { s.close(); }
}

/** What an older version kept in SQLite, and its copies before a rename or a rewrite. */
const isOld = (f: string) => /^[^/]+\/(state|config)(\.before-[^/]*)?\.db(-(wal|shm|journal))?$/.test(f);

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
  const { buildInfo } = await import('@devops-operator/core');
  const tmp = mkdtempSync(join(tmpdir(), 'dop-backup-'));
  try {
    const stage = join(tmp, 'data');
    mkdirSync(stage, { mode: 0o700 });
    const files: string[] = [];
    const stores: StoreEntry[] = [];
    const { holdsStore, loadKurwa, ROW_PREFIX } = await import('@devops-operator/state');
    const copied: string[] = [];
    for (const dir of storeDirs(data, holdsStore)) {
      const kurwa = loadKurwa();
      if (!kurwa.Store.backup) throw new Error(`the data of ${dirname(dir)} is in an embedded store, and this store module cannot copy one: use a newer one (0.2.0)`);
      const into = join(stage, dir);
      const r = kurwa.Store.backup(join(data, dir), into);
      for (const f of r.files) { chmodSync(join(into, f), 0o600); files.push(join(dir, f)); }
      copied.push(`${dir}/`);
      const l = lookInto(kurwa, into, ROW_PREFIX);
      stores.push({ dir, records: r.records, chains: r.chains, chainRows: r.chainRows, state: l.state, config: l.config });
    }
    const old: string[] = [];
    for (const f of walk(data)) {
      if (isOld(f)) { old.push(f); continue; }
      if (copied.some((d) => f.startsWith(d))) continue;
      const to = join(stage, f);
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      copyFileSync(join(data, f), to);
      files.push(f);
      chmodSync(to, 0o600);
    }
    const storeFiles = files.filter((f) => copied.some((d) => f.startsWith(d))).length;
    if (includeKey) {
      const key = storeKeyPath(fl.f['store-key']);
      if (!key || !existsSync(key)) { io.err(`--include-key: no key file${key ? ` at ${key}` : ''} (--store-key <file> or DOP_STORE_KEY_FILE)`); return 2; }
      mkdirSync(join(tmp, 'store-key'), { mode: 0o700 });
      copyFileSync(key, join(tmp, KEY_IN_ARCHIVE));
      chmodSync(join(tmp, KEY_IN_ARCHIVE), 0o600);
      io.err('WARNING: this backup holds the key of the credential store: whoever has the file can open every stored credential. Keep it encrypted and apart.');
    }
    const manifest: Manifest = { format: stores.length ? 2 : 1, createdAt: new Date().toISOString(), build: buildInfo(), databases: [], files, ...(stores.length ? { stores } : {}), includesKey: includeKey };
    writeFileSync(join(tmp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    const parts = ['manifest.json', 'data', ...(includeKey ? ['store-key'] : [])];
    if (toStdout) tar(['-czf', '-', '-C', tmp, ...parts], 'stdout');
    else {
      tar(['-czf', out, '-C', tmp, ...parts], 'pipe');
      chmodSync(out, 0o600);
    }
    say(`backup ${toStdout ? 'written to standard output' : out}: ${stores.length} store(s) (${stores.reduce((n, x) => n + x.records, 0)} records, every chain verified), ${files.length - storeFiles} other file(s)${includeKey ? ', WITH the store key' : ', without the store key'}`);
    if (old.length) say(`left out: ${old.filter((f) => f.endsWith('.db')).join(', ')} (SQLite files of an older version; this dop does not read them)`);
    const key = includeKey ? undefined : storeKeyPath(fl.f['store-key']);
    if (key && existsSync(key)) say(`keep a copy of the key ${key} in a different place (once: it does not change): without it the connections stored in this backup cannot be opened`);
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
  const { STATE_SCHEMA, CONFIG_SCHEMA, holdsStore, loadKurwa, ROW_PREFIX } = await import('@devops-operator/state');
  for (const dir of force ? [] : storeDirs(data, holdsStore)) {
    let kurwa: KurwaModule;
    try { kurwa = loadKurwa(); } catch { break; }
    if (kurwa.Store.isLocked?.(join(data, dir))) { io.err(`core is running on ${data} (it has the store ${dir} open): stop it first`); return 2; }
  }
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
    if (m.format !== 1 && m.format !== 2) { io.err(`backup format ${String(m.format)} is not known to this version`); return 2; }
    if (!m.stores?.length && m.databases.some((d) => d.kind !== 'other')) {
      io.err(`this backup is from a version that kept its data in SQLite (${m.build.version}); this build does not read it. Restore it with that version.`);
      return 2;
    }
    for (const f of [...m.databases.map((d) => d.file), ...m.files]) {
      if (f.startsWith('/') || f.split('/').includes('..') || !existsSync(join(tmp, 'data', f))) { io.err(`the backup is damaged: ${f}`); return 2; }
    }
    // a store is opened before anything is replaced: the same records and rows as when it was copied
    for (const s of m.stores ?? []) {
      if (!m.files.some((f) => f.startsWith(`${s.dir}/`))) { io.err(`the backup is damaged: ${s.dir}`); return 2; }
      const l = lookInto(loadKurwa(), join(tmp, 'data', s.dir), ROW_PREFIX);
      if (l.state > STATE_SCHEMA || l.config > CONFIG_SCHEMA) { io.err(`this backup was made by a newer version (${m.build.version}, ${s.dir}: schemas ${l.state} and ${l.config}; this build knows up to ${STATE_SCHEMA} and ${CONFIG_SCHEMA}). Restore it with that version or a newer one.`); return 2; }
      if (l.records !== s.records || l.chainRows !== s.chainRows) { io.err(`the backup is damaged: ${s.dir} holds ${l.records} records and ${l.chainRows} chain rows, its manifest says ${s.records} and ${s.chainRows}`); return 2; }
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
    const inStores = m.files.filter((f) => (m.stores ?? []).some((s) => f.startsWith(`${s.dir}/`))).length;
    io.out(`restored ${m.stores?.length ?? 0} store(s) and ${m.files.length - inStores} other file(s) from a backup of ${m.createdAt} (version ${m.build.version})`);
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
