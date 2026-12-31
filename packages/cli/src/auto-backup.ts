/**
 * The daily backup of a dop whose record is the embedded store (with DOP_BACKUP_DIR): what
 * `dop admin backup` makes, in a process of its own beside core, into DOP_BACKUP_DIR as dop-auto-<time>.tar.gz. The
 * newest DOP_BACKUP_KEEP of them are kept (7); other files in the folder are never touched. last.json beside them says how
 * the last one went: Health, the store's page and the bell read it (record-profile.ts).
 *
 * A laptop sleeps and is switched off, so nothing is scheduled at an hour: every ten minutes core looks whether the last
 * good backup is older than a day and makes one then, the first a few seconds after its start. A failed one is tried
 * again after an hour.
 *
 * The backups are on the same machine: they save from a mistake, a bad update and a damaged store, not from a lost disk.
 */
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupDir, backupThresholds, BACKUP_STATUS, readBackupStatus, recordMode, type BackupStatus } from '@devops-operator/state';

const NAME = /^dop-auto-\d{8}T\d{6}Z\.tar\.gz$/;
const LOOK_MS = 10 * 60_000, RETRY_MS = 3_600_000;

export interface AutoBackupOptions {
  data: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  log: (s: string) => void;
  /** Make the backup of `data` in `file`; the reason when it failed (tests give their own). */
  make?: (data: string, file: string, signal: AbortSignal) => Promise<string | undefined>;
}

/** `dop admin backup` as a child of core: its memory and its time are not core's. */
async function makeBackup(data: string, file: string, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const main = fileURLToPath(new URL('./main.js', import.meta.url));
  return new Promise((done) => {
    let err = '';
    // unpacked beside the archive, not in /tmp: in the container that is memory
    const p = spawn(process.execPath, [main, 'admin', 'backup', '--data', data, '--out', file], { env: { ...env, TMPDIR: resolve(file, '..') }, stdio: ['ignore', 'ignore', 'pipe'], signal });
    p.stderr.on('data', (b: Buffer) => { err = (err + b.toString()).slice(-2000); });
    p.on('error', (e) => done(e.message));
    p.on('close', (code) => done(code === 0 ? undefined : err.trim().split('\n').pop() || `exit ${code}`));
  });
}

/** One look: a backup when the last good one is a period old (and the last try, when it failed, an hour). */
export async function autoBackup(dir: string, o: AutoBackupOptions, signal: AbortSignal): Promise<BackupStatus | undefined> {
  const env = o.env ?? process.env, now = o.now ?? Date.now;
  const last = readBackupStatus(dir), at = now();
  // a clock that was set back must not stop the backups: a time ahead of now counts as none
  const age = (t: number | undefined) => (t === undefined || t > at + 60_000 ? Infinity : at - t);
  if (age(last?.lastOkAt) < backupThresholds(env).periodMs || (last && !last.ok && age(last.at) < RETRY_MS)) return undefined;
  const name = `dop-auto-${new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}.tar.gz`;
  const file = join(dir, name), part = join(dir, `.${name}.part`);
  let error: string | undefined;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // what a stopped one left behind
    for (const n of readdirSync(dir)) if (/^\.dop-auto-.*\.part$/.test(n) || /^dop-backup-[A-Za-z0-9]{6}$/.test(n)) rmSync(join(dir, n), { recursive: true, force: true });
    error = await (o.make ?? ((d, f, s) => makeBackup(d, f, s, env)))(o.data, part, signal);
    if (signal.aborted) { rmSync(part, { force: true }); return undefined; }
    if (!error) { chmodSync(part, 0o600); renameSync(part, file); }
  } catch (e) { error = (e as Error).message; }
  rmSync(part, { force: true });
  const st: BackupStatus = error
    ? { ok: false, at, ...(last?.lastOkAt ? { lastOkAt: last.lastOkAt, ...(last.target ? { target: last.target } : {}) } : {}), error: error.slice(0, 300) }
    : { ok: true, at, lastOkAt: at, target: file, bytes: statSync(file).size };
  try {
    const tmp = join(dir, `.${BACKUP_STATUS}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(st)}\n`, { mode: 0o600 });
    renameSync(tmp, join(dir, BACKUP_STATUS));
  } catch (e) { o.log(`daily backup: ${join(dir, BACKUP_STATUS)} cannot be written: ${(e as Error).message}`); }
  if (error) { o.log(`daily backup FAILED: ${error}; tried again in an hour`); return st; }
  const n = Number(env.DOP_BACKUP_KEEP);
  const keep = Number.isInteger(n) && n > 0 ? n : 7;
  for (const old of readdirSync(dir).filter((x) => NAME.test(x)).sort().slice(0, -keep)) rmSync(join(dir, old), { force: true });
  o.log(`daily backup: ${file} (${Math.max(1, Math.round(st.bytes! / 1024))} KB)`);
  return st;
}

/** Look now and every ten minutes until `signal`; resolves when the last one ended. Does nothing in another mode. */
export function startAutoBackup(o: AutoBackupOptions, signal: AbortSignal): Promise<void> {
  const env = o.env ?? process.env, dir = backupDir(env);
  if (recordMode(env) !== 'kurwa-embedded' || !dir) return Promise.resolve();
  return (async () => {
    while (!signal.aborted) {
      await autoBackup(resolve(dir), o, signal).catch((e: Error) => o.log(`daily backup: ${e.message}`));
      await new Promise<void>((r) => {
        const end = () => { clearTimeout(t); signal.removeEventListener('abort', end); r(); };
        const t = setTimeout(end, LOOK_MS);
        signal.addEventListener('abort', end, { once: true });
        if (signal.aborted) end();
      });
    }
  })();
}
