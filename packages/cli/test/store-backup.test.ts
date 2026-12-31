/** `dop admin backup` and `restore` of a profile whose record is the embedded store, with the real store module. */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadKurwa, openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';

const ADDON = process.env.DOP_KURWA_ADDON;
const able = (() => { try { return !!ADDON && !!loadKurwa().Store.backup; } catch { return false; } })();
const VARS = ['DOP_STORE', 'DOP_STORE_RECORD_NO_BACKUP', 'DOP_BACKUP_DIR', 'DOP_STORE_KEY_FILE'] as const;

async function cli(...argv: string[]) {
  const out: string[] = [], err: string[] = [];
  const code = await run(argv, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe.skipIf(!able)('backup and restore of the embedded store', () => {
  const before = Object.fromEntries(VARS.map((v) => [v, process.env[v]]));
  beforeEach(() => { for (const v of VARS) delete process.env[v]; process.env.DOP_STORE = 'kurwa-embedded'; process.env.DOP_STORE_RECORD_NO_BACKUP = 'accept'; });
  afterEach(() => { for (const v of VARS) if (before[v] === undefined) delete process.env[v]; else process.env[v] = before[v]; });
  const world = () => { const dir = mkdtempSync(join(tmpdir(), 'dop-sbk-')); const data = join(dir, 'data'); mkdirSync(data); return { dir, data }; };

  it('while core has it open: a checked copy; restore gives the same audit chain; refused while core runs', async () => {
    const { dir, data } = world();
    const key = join(dir, 'connections.key');
    writeFileSync(key, `${Buffer.alloc(32, 7).toString('base64')}\n`, { mode: 0o600 });
    const s = openProfileState(data, 'acme');
    for (let i = 0; i < 30; i++) s.audit({ actor: 'dana', kind: `k${i}` });
    writeFileSync(join(data, 'profiles.json'), '{"profiles":[]}\n');
    const file = join(dir, 'b.tar.gz');
    const b = await cli('admin', 'backup', '--data', data, '--out', file, '--store-key', key);
    expect(b).toMatchObject({ code: 0, err: '' });
    expect(b.out).toMatch(/1 store\(s\) \(\d+ records, every chain verified\), 1 other file\(s\), without the store key/);
    expect(b.out).toContain(`keep a copy of the key ${key} in a different place`);
    const names = execFileSync('tar', ['-tzf', file], { encoding: 'utf8' });
    expect(names).not.toContain('LOCK');
    s.audit({ actor: 'dana', kind: 'after' });
    expect((await cli('admin', 'restore', file, '--data', data)).err).toContain('core is running');
    s.close();
    const other = join(dir, 'other');
    const r = await cli('admin', 'restore', file, '--data', other);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out).toContain('restored 1 store(s) and 1 other file(s)');
    const t = openProfileState(other, 'acme');
    expect(t.verifyAudit()).toMatchObject({ ok: true, rows: 30 });
    t.close();
    // a dop that knows only format 1 refuses it instead of starting empty
    const x = join(dir, 'x'); mkdirSync(x);
    execFileSync('tar', ['-xzf', file, '-C', x, 'manifest.json']);
    expect(JSON.parse(readFileSync(join(x, 'manifest.json'), 'utf8'))).toMatchObject({ format: 2, stores: [{ dir: 'acme/kurwa', chains: expect.any(Number) }] });
  });

  it('a damaged archive replaces nothing; a damaged store gives no backup', async () => {
    const { dir, data } = world();
    const s = openProfileState(data, 'acme');
    for (let i = 0; i < 30; i++) s.audit({ actor: 'dana', kind: `k${i}` });
    s.close();
    const file = join(dir, 'b.tar.gz');
    expect((await cli('admin', 'backup', '--data', data, '--out', file)).code).toBe(0);
    const x = join(dir, 'x'); mkdirSync(x);
    execFileSync('tar', ['-xzf', file, '-C', x]);
    const chain = join(x, 'data/acme/kurwa', readdirSync(join(x, 'data/acme/kurwa')).find((n) => n === 'chain-audit.log')!);
    const bytes = readFileSync(chain); bytes[200] = bytes[200]! ^ 0xff; writeFileSync(chain, bytes);
    const bad = join(dir, 'bad.tar.gz');
    execFileSync('tar', ['-czf', bad, '-C', x, 'manifest.json', 'data']);
    const there = readdirSync(data);
    const r = await cli('admin', 'restore', bad, '--data', data);
    expect(r.code).not.toBe(0);
    expect(readdirSync(data)).toEqual(there);
    cpSync(chain, join(data, 'acme/kurwa/chain-audit.log'));
    const b = await cli('admin', 'backup', '--data', data, '--out', join(dir, 'c.tar.gz'));
    expect(b.code).toBe(1);
    expect(b.err).toContain('backup failed');
    expect(existsSync(join(dir, 'c.tar.gz'))).toBe(false);
  });

  it('beside an old state.db the store starts empty, says so once and leaves the file', () => {
    const { data } = world();
    mkdirSync(join(data, 'plain')); writeFileSync(join(data, 'plain', 'state.db'), 'as it was');
    const log: string[] = [];
    for (let i = 0; i < 2; i++) openProfileState(data, 'plain', { log: (x) => log.push(x) }).close();
    expect(log.filter((x) => x.includes('starts empty in the embedded store'))).toHaveLength(1);
    expect(readFileSync(join(data, 'plain', 'state.db'), 'utf8')).toBe('as it was');
  });

  it('doctor beside a running core: core looks itself; alone it cannot open the store', async () => {
    const { dir, data } = world();
    process.env.DOP_BACKUP_DIR = join(dir, 'backups');
    const agents = fileURLToPath(new URL('../../../images/core/agents', import.meta.url));
    const { openDoor } = await import('../src/core-door.js');
    const { doctor } = await import('../src/doctor.js');
    const core = openProfileState(data, 'main');
    const door = await openDoor({ data, agents, log: () => {}, run: (_c, args, io) => doctor(args, io, process.env, { inCore: true }) });
    const r = await cli('admin', 'doctor', '--data', data, '--agents', agents);
    expect(r.out).toContain('the embedded store is writable');
    expect(r.out).toMatch(/ok +state .*audit chain ok/);
    expect(r.out).toMatch(/autonomy/);
    // it closed its own use of the store, not core's
    core.audit({ actor: 'dana', kind: 'after' });
    expect(core.verifyAudit().ok).toBe(true);
    await door!.close();
    core.close();
  });

  it('by default (no DOP_STORE) core starts without a backup folder, and Health says there is no backup', () => {
    const { data } = world();
    for (const v of VARS) delete process.env[v];
    const s = openProfileState(data, 'acme', { log: () => undefined });
    expect(s.storeHealth()).toMatchObject({ mode: 'record', backup: { ok: false } });
    s.close();
  });

  it('with DOP_BACKUP_DIR core starts without the accept, also before the first backup', () => {
    const { dir, data } = world();
    delete process.env.DOP_STORE_RECORD_NO_BACKUP;
    expect(() => openProfileState(data, 'acme')).toThrow(/DOP_BACKUP_DIR/);
    process.env.DOP_BACKUP_DIR = join(dir, 'backups');
    const s = openProfileState(data, 'acme');
    expect(s.storeHealth()).toMatchObject({ mode: 'record', backup: { ok: false, why: 'the embedded store has no backup yet' } });
    s.close();
  });
});
