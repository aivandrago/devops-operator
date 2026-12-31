import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadKurwa, openProfileConfig, ROW_PREFIX, STATE_SCHEMA } from '@devops-operator/state';
import { run } from '../src/main.js';
import { stateIn } from '../../state/test/stores.js';

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function seed(data: string) {
  const s = stateIn(data);
  s.audit({ actor: 'dana', kind: 'backup-test' });
  s.close();
  const c = openProfileConfig(data, 'acme');
  c.setMeta('imported', 'yes');
  c.close();
  writeFileSync(join(data, 'acme/notes.json'), '{"by":"dana"}\n', { mode: 0o600 });
  writeFileSync(join(data, 'profiles.json'), '{"profiles":[]}\n', { mode: 0o600 });
}

describe('backup and restore', () => {
  it('round-trips the data folder without the store key; old SQLite files are left out and named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bk-'));
    const data = join(dir, 'data');
    seed(data);
    writeFileSync(join(data, 'acme/state.db'), 'old'); writeFileSync(join(data, 'acme/config.before-rename-a-b.db'), 'old');
    const file = join(dir, 'b.tar.gz');
    const b = await cli('backup', '--data', data, '--out', file);
    expect(b).toMatchObject({ code: 0 });
    expect(b.out).toMatch(/1 store\(s\) \(\d+ records, every chain verified\), 2 other file\(s\), without the store key/);
    expect(b.out).toMatch(/left out: acme\/config\.before-rename-a-b\.db, acme\/state\.db/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // lost data, then the restore
    rmSync(join(data, 'acme'), { recursive: true });
    writeFileSync(join(data, 'junk.txt'), 'x');
    const r = await cli('restore', file, '--data', data);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('restored 1 store(s) and 2 other file(s)');
    expect(existsSync(join(data, 'acme/state.db'))).toBe(false);
    const s = stateIn(data);
    expect(s.verifyAudit()).toMatchObject({ ok: true, rows: 1 });
    s.close();
    const c = openProfileConfig(data, 'acme');
    expect(c.meta('imported')).toBe('yes');
    c.close();
    expect(readFileSync(join(data, 'acme/notes.json'), 'utf8')).toContain('dana');
    // what was there before is kept aside, not deleted
    const aside = readdirSync(data).find((n) => n.startsWith('.before-restore-'))!;
    expect(existsSync(join(data, aside, 'junk.txt'))).toBe(true);
    expect(existsSync(join(data, 'junk.txt'))).toBe(false);
    // a second backup leaves the set-aside folder out
    expect((await cli('backup', '--data', data, '--out', join(dir, 'c.tar.gz'))).out).toMatch(/1 store\(s\) .* 2 other file\(s\)/);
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

  it('refuses, replacing nothing, a backup of a newer version and one whose data is only in SQLite; never writes into the data folder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-bk-'));
    const data = join(dir, 'data');
    seed(data);
    const kurwa = loadKurwa().Store.open(join(data, 'acme/kurwa'), { durability: 'always' });
    const meta = JSON.parse(kurwa.get(`${ROW_PREFIX.rows}.m`, 1)!.body) as Record<string, unknown>;
    kurwa.put(`${ROW_PREFIX.rows}.m`, [{ id: 1, body: JSON.stringify({ ...meta, userVersion: STATE_SCHEMA + 1 }) }]);
    kurwa.close();
    expect((await cli('backup', '--data', data, '--out', join(data, 'x.tar.gz'))).code).toBe(2);
    expect((await cli('backup', '--data', data, '--out', join(dir, 'n.tar.gz'))).code).toBe(0);
    const other = join(dir, 'other');
    const r = await cli('restore', join(dir, 'n.tar.gz'), '--data', other);
    expect(r.code).toBe(2);
    expect(r.err).toContain('newer version');
    expect(readdirSync(other).filter((n) => !n.startsWith('.'))).toEqual([]);
    // made by a version that kept its data in SQLite
    const old = join(dir, 'old'); mkdirSync(join(old, 'data/acme'), { recursive: true });
    writeFileSync(join(old, 'data/acme/state.db'), 'x');
    writeFileSync(join(old, 'manifest.json'), JSON.stringify({ format: 1, createdAt: 'then', build: { version: '1.8.0', commit: '', date: '' }, databases: [{ file: 'acme/state.db', kind: 'state', schema: 28 }], files: [], includesKey: false }));
    execFileSync('tar', ['-czf', join(dir, 'old.tar.gz'), '-C', old, 'manifest.json', 'data']);
    const o = await cli('restore', join(dir, 'old.tar.gz'), '--data', other);
    expect(o).toMatchObject({ code: 2, err: expect.stringMatching(/kept its data in SQLite \(1\.8\.0\)/) });
    expect(readdirSync(other).filter((n) => !n.startsWith('.'))).toEqual([]);
  });
});

describe('version', () => {
  it('prints the version, and JSON with commit and date', async () => {
    expect((await cli('version')).out).toMatch(/^dop \d+\.\d+\.\d+/);
    expect((await cli('--version')).code).toBe(0);
    expect(JSON.parse((await cli('version', '--json')).out)).toMatchObject({ version: expect.any(String), commit: expect.any(String), date: expect.any(String) });
  });
});
