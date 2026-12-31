/** The daily backup of the embedded store (auto-backup.ts): when it is made, what is kept, what Health reads after it. */
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { embeddedBackup, readBackupStatus } from '@devops-operator/state';
import { autoBackup, startAutoBackup } from '../src/auto-backup.js';

const H = 3_600_000;
function world(o: { keep?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ab-'));
  const log: string[] = [];
  const t = { now: Date.UTC(2026, 11, 30, 10) };
  const fail: { why?: string } = {};
  let made = 0;
  const env = { DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: dir, ...(o.keep ? { DOP_BACKUP_KEEP: o.keep } : {}) };
  const look = () => autoBackup(dir, { data: '/data', env, now: () => t.now, log: (s) => log.push(s),
    make: async (_d, file) => { made++; if (fail.why) { writeFileSync(file, 'half'); return fail.why; } writeFileSync(file, 'archive'); return undefined; } }, new AbortController().signal);
  return { dir, log, t, fail, env, look, made: () => made, names: () => readdirSync(dir).sort() };
}

describe('the daily backup of the embedded store', () => {
  it('is made at the first look, then once a day; Health is fresh, late, then too old', async () => {
    const w = world();
    expect(embeddedBackup(w.env, w.t.now)).toMatchObject({ ok: false, why: 'the embedded store has no backup yet' });
    expect(await w.look()).toMatchObject({ ok: true, bytes: 7 });
    expect(w.names()).toEqual(['dop-auto-20261230T100000Z.tar.gz', 'last.json']);
    expect(statSync(join(w.dir, w.names()[0]!)).mode & 0o777).toBe(0o600);
    expect(embeddedBackup(w.env, w.t.now)).toMatchObject({ ok: true, lastOkAt: w.t.now, target: join(w.dir, w.names()[0]!), nextAt: w.t.now + 24 * H });
    w.t.now += 23 * H;
    expect(await w.look()).toBeUndefined();
    // a laptop that was off: the state is said, and the next look makes one
    w.t.now += 4 * H;
    expect(embeddedBackup(w.env, w.t.now)).toMatchObject({ ok: true, stale: true });
    w.t.now += 7 * 24 * H;
    expect(embeddedBackup(w.env, w.t.now)).toMatchObject({ ok: false, why: expect.stringContaining('the last successful backup of the embedded store is 8 days old') });
    expect(await w.look()).toMatchObject({ ok: true });
    expect(embeddedBackup(w.env, w.t.now)).toMatchObject({ ok: true });
    expect(w.made()).toBe(2);
  });

  it('keeps the newest ones and never touches another file', async () => {
    const w = world({ keep: '2' });
    writeFileSync(join(w.dir, 'dop-1.8.0-before-1.8.1-20261201T000000Z.tar.gz'), 'mine');
    writeFileSync(join(w.dir, 'notes.txt'), 'mine');
    for (let i = 0; i < 4; i++) { await w.look(); w.t.now += 25 * H; }
    expect(w.names()).toEqual(['dop-1.8.0-before-1.8.1-20261201T000000Z.tar.gz', 'dop-auto-20270101T120000Z.tar.gz', 'dop-auto-20270102T130000Z.tar.gz', 'last.json', 'notes.txt']);
  });

  it('a failed one leaves no half file, keeps the last good one in the status, and is tried again after an hour', async () => {
    const w = world();
    await w.look();
    const good = w.t.now;
    w.t.now += 25 * H;
    w.fail.why = 'no space left on device';
    expect(await w.look()).toMatchObject({ ok: false, lastOkAt: good, error: 'no space left on device' });
    expect(w.names()).toEqual(['dop-auto-20261230T100000Z.tar.gz', 'last.json']);
    expect(w.log.at(-1)).toContain('FAILED: no space left on device');
    w.t.now += H / 2;
    expect(await w.look()).toBeUndefined();
    delete w.fail.why;
    w.t.now += H;
    expect(await w.look()).toMatchObject({ ok: true });
    expect(readBackupStatus(w.dir)?.error).toBeUndefined();
  });

  it('a clock that was set back does not stop the backups', async () => {
    const w = world();
    await w.look();
    w.t.now -= 48 * H;
    expect(await w.look()).toMatchObject({ ok: true });
  });

  it('does nothing with the store cluster, or with no folder', async () => {
    const make = async () => { throw new Error('made'); };
    for (const env of [{ DOP_STORE: 'kurwa', DOP_BACKUP_DIR: '/x' }, { DOP_STORE: 'kurwa-embedded' }, {}]) await startAutoBackup({ data: '/data', env, log: () => {}, make }, new AbortController().signal);
  });
});
