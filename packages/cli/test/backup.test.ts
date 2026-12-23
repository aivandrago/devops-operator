import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONFIG_SCHEMA, ConfigStore, STATE_SCHEMA, SqliteStateStore } from '@devops-operator/state';
import { run } from '../src/main.js';

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function seed(data: string) {
  const s = new SqliteStateStore(join(data, 'acme/state.db'));
  s.audit({ actor: 'dana', kind: 'backup-test' });
  s.close();
  const c = new ConfigStore(join(data, 'acme/config.db'));
  c.setMeta('imported', 'yes');
  c.close();
  writeFileSync(join(data, 'acme/api-users.json'), '{"users":[{"name":"dana"}]}\n', { mode: 0o600 });
  writeFileSync(join(data, 'profiles.json'), '{"profiles":[]}\n', { mode: 0o600 });
}

describe('backup and restore', () => {
  it('round-trips the data folder without the store key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bk-'));
    const data = join(dir, 'data');
    seed(data);
    const file = join(dir, 'b.tar.gz');
    const b = await cli('backup', '--data', data, '--out', file);
    expect(b).toMatchObject({ code: 0 });
    expect(b.out).toContain('2 database(s), 2 other file(s), without the store key');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // core still running: a -wal file in use
    writeFileSync(join(data, 'acme/state.db-wal'), 'x');
    expect((await cli('restore', file, '--data', data)).err).toContain('stop it first');
    rmSync(join(data, 'acme/state.db-wal'));
    // lost data, then the restore
    rmSync(join(data, 'acme'), { recursive: true });
    writeFileSync(join(data, 'junk.txt'), 'x');
    const r = await cli('restore', file, '--data', data);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('restored 2 database(s) and 2 other file(s)');
    const s = new SqliteStateStore(join(data, 'acme/state.db'));
    expect(s.verifyAudit().ok).toBe(true);
    s.close();
    expect(new ConfigStore(join(data, 'acme/config.db')).meta('imported')).toBe('yes');
    expect(readFileSync(join(data, 'acme/api-users.json'), 'utf8')).toContain('dana');
    // what was there before is kept aside, not deleted
    const aside = readdirSync(data).find((n) => n.startsWith('.before-restore-'))!;
    expect(existsSync(join(data, aside, 'junk.txt'))).toBe(true);
    expect(existsSync(join(data, 'junk.txt'))).toBe(false);
    // a second backup leaves the set-aside folder out
    expect((await cli('backup', '--data', data, '--out', join(dir, 'c.tar.gz'))).out).toContain('2 database(s), 2 other file(s)');
  });

  it('carries the store key only when asked, and writes it only where none exists', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bk-'));
    const data = join(dir, 'data');
    seed(data);
    mkdirSync(join(dir, 'key'));
    const key = join(dir, 'key/connections.key');
    writeFileSync(key, `${Buffer.alloc(32, 7).toString('base64')}\n`, { mode: 0o600 });
    const b = await cli('backup', '--data', data, '--out', join(dir, 'k.tar.gz'), '--include-key', '--store-key', key);
    expect(b.code).toBe(0);
    expect(b.err).toContain('WARNING');
    rmSync(key);
    rmSync(data, { recursive: true });
    const r = await cli('restore', join(dir, 'k.tar.gz'), '--data', data, '--store-key', key);
    expect(r.code).toBe(0);
    expect(r.out).toContain('store key written');
    expect(readFileSync(key, 'utf8').trim()).toBe(Buffer.alloc(32, 7).toString('base64'));
  });

  it('refuses a backup of a newer version, and refuses to write the backup into the data folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bk-'));
    const data = join(dir, 'data');
    seed(data);
    const raw = new DatabaseSync(join(data, 'acme/state.db'));
    raw.exec(`PRAGMA user_version = ${STATE_SCHEMA + 1}`);
    raw.close();
    expect((await cli('backup', '--data', data, '--out', join(data, 'x.tar.gz'))).code).toBe(2);
    expect((await cli('backup', '--data', data, '--out', join(dir, 'n.tar.gz'))).code).toBe(0);
    const other = join(dir, 'other');
    const r = await cli('restore', join(dir, 'n.tar.gz'), '--data', other);
    expect(r.code).toBe(2);
    expect(r.err).toContain('newer version');
    expect(readdirSync(other).filter((n) => !n.startsWith('.'))).toEqual([]);
  });
});

describe('a newer database', () => {
  it('is refused by an older build, state and config alike, with both versions named', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-down-'));
    const s = new SqliteStateStore(join(dir, 'state.db'));
    s.close();
    const raw = new DatabaseSync(join(dir, 'state.db'));
    raw.exec(`PRAGMA user_version = ${STATE_SCHEMA + 3}`);
    raw.close();
    expect(() => new SqliteStateStore(join(dir, 'state.db'))).toThrow(new RegExp(`state schema ${STATE_SCHEMA + 3}; this build knows up to ${STATE_SCHEMA}`));
    const c = new ConfigStore(join(dir, 'config.db'));
    expect(c.meta('schema')).toBe(String(CONFIG_SCHEMA));
    c.setMeta('schema', String(CONFIG_SCHEMA + 1));
    c.close();
    expect(() => new ConfigStore(join(dir, 'config.db'))).toThrow(/newer version of devops-operator \(config schema 2/);
  });

  it('is not written to when refused: a copy in rollback-journal mode keeps every byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-down-'));
    const s = new SqliteStateStore(join(dir, 'live.db'));
    s.db.exec(`VACUUM INTO '${join(dir, 'state.db')}'`);
    s.close();
    const raw = new DatabaseSync(join(dir, 'state.db'));
    raw.exec(`PRAGMA user_version = ${STATE_SCHEMA + 1}`);
    raw.close();
    const before = readFileSync(join(dir, 'state.db'));
    expect(() => new SqliteStateStore(join(dir, 'state.db'))).toThrow(/newer version/);
    expect(readFileSync(join(dir, 'state.db')).equals(before)).toBe(true);
  });
});

describe('version', () => {
  it('prints the version, and JSON with commit and date', async () => {
    expect((await cli('version')).out).toMatch(/^dop \d+\.\d+\.\d+/);
    expect((await cli('--version')).code).toBe(0);
    expect(JSON.parse((await cli('version', '--json')).out)).toMatchObject({ version: expect.any(String), commit: expect.any(String), date: expect.any(String) });
  });
});
