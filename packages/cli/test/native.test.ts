/**
 * `dop local up --native` (docs/laptop.md, Native): core as a process of this user, with a FAKE process (spawn,
 * alive, kill) and a FAKE engine (podman/docker answers): the warning once, the env core gets (its engine, its
 * folders, never a host runner), the unit of --install, down/status/logs; the client build says where the full dop
 * is; the folders are checked before anything starts. `--creds-file` in the container way: the file read-only into
 * core. The one hint of a plain `dop local up`. And `dop connect --export`: the file it writes, --update keeps ids.
 */
import { chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decryptCredsFile, readCredsHeader } from '@devops-operator/core';
import { credsFileOverride, local, upHint, type LocalCtx } from '../src/local-kit.js';
import { NATIVE_WARNING, nativePaths, parseEnvFile, STARTER_AGENTS, type FullDop } from '../src/native-kit.js';
import { connect } from '../src/connect-cmd.js';
import type { Capture } from '../src/container-engine.js';
import { CLI_SECRET_VALUES, fakeCliHome } from '../../core/test/cli-creds-fixture.js';

const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const uid = process.getuid?.() === 0 ? 4242 : process.getuid?.() ?? 1000;

/** A rootless Podman that answers, or nothing (127), or Docker only. */
const engines = (what: 'podman' | 'docker' | 'none', home: string): Capture => (argv) => {
  const [bin, sub] = argv;
  if (what === 'none') return { code: 127, out: '', err: 'not found' };
  if (bin !== what) return { code: 127, out: '', err: 'not found' };
  if (bin === 'podman' && sub === 'version') return { code: 0, out: '5.2.0', err: '' };
  if (bin === 'podman' && sub === 'info' && argv.join(' ').includes('RemoteSocket')) return { code: 0, out: `true|${home}/run/podman/podman.sock|true`, err: '' };
  if (bin === 'podman' && sub === 'info') return { code: 0, out: '5.2.0', err: '' };
  if (bin === 'docker' && sub === 'version') return { code: 0, out: '27.0.1', err: '' };
  if (bin === 'docker' && sub === 'context') return { code: 0, out: 'unix:///var/run/docker.sock', err: '' };
  return { code: 0, out: '', err: '' };
};

function world(o: { engine?: 'podman' | 'docker' | 'none'; full?: boolean } = {}) {
  const home = tmp('dop-native-home-');
  mkdirSync(join(home, 'src', 'app'), { recursive: true });
  const out: string[] = [], err: string[] = [];
  const spawned: { argv: string[]; env: Record<string, string> }[] = [];
  const killed: [number, string][] = [];
  const live = new Set<number>();
  const units: string[][] = [];
  let next = 4000;
  const env = { DOP_LOCAL_DIR: join(home, 'kit'), CLAUDE_CODE_OAUTH_TOKEN: 'x', XDG_RUNTIME_DIR: join(home, 'run') };
  mkdirSync(join(home, 'run', 'podman'), { recursive: true });
  writeFileSync(join(home, 'run', 'podman', 'podman.sock'), '');
  const full: FullDop = { self: ['/usr/bin/node', '/opt/dop/packages/cli/dist/main.js'], version: '1.2.3', dirProblem: (p, x) => (p.startsWith(x.home) ? undefined : `${p} is outside the home folder`) };
  const c: LocalCtx = {
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    run: () => 0,
    capture: engines(o.engine ?? 'podman', home),
    env, cwd: tmp('dop-native-cwd-'), home, uid, gid: uid, platform: 'linux',
    now: () => new Date('2026-12-28T10:00:00Z'),
    ready: async () => true, sleep: async () => {}, waitMs: 0,
    ...(o.full === false ? {} : { full }),
    nativeCtx: {
      spawnCore: (argv, e) => { spawned.push({ argv, env: e }); const p = next++; live.add(p); return p; },
      alive: (p) => live.has(p),
      kill: (p, sig) => { killed.push([p, sig]); live.delete(p); },
      sleep: async () => {},
      run: (argv) => { units.push(argv); return { code: 0, out: '', err: '' }; },
    },
  };
  return { c, home, out, err, spawned, killed, live, units, dir: join(home, 'kit'), paths: nativePaths(join(home, 'kit')) };
}

describe('dop local up --native', () => {
  const has = (w: ReturnType<typeof world>, file: string) => { mkdirSync(join(w.paths.data, 'main', 'kurwa'), { recursive: true }); writeFileSync(join(w.paths.data, 'main', file), ''); };

  it('a new dop: its whole state in the embedded store and daily backups; kept once there is data', async () => {
    const w = world();
    w.c.env = { ...w.c.env, DOP_KURWA_ADDON: '/opt/kurwa' };
    expect(await local(['up', '--native'], w.c)).toBe(0);
    expect(w.spawned[0]!.env).toMatchObject({ DOP_STORE: 'kurwa-embedded', DOP_BACKUP_DIR: join(w.dir, 'backups'), DOP_KURWA_ADDON: '/opt/kurwa' });
    expect(w.out.join('\n')).toContain(`Keep a copy of the key ${w.paths.key}`);
    has(w, 'kurwa/wal-00000000.log');
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.spawned[1]!.env).toMatchObject({ DOP_STORE: 'kurwa-embedded' });
    expect(await local(['up', '--store', 'sqlite'], w.c)).toBe(2);
    expect(w.err.at(-1)).toContain('--store is gone');
    expect(w.spawned).toHaveLength(2);
    expect(w.killed).toHaveLength(1);
  });

  it('data in SQLite: a fresh start, told once, the old files left', async () => {
    const w = world();
    w.c.env = { ...w.c.env, DOP_KURWA_ADDON: '/opt/kurwa' };
    has(w, 'state.db');
    expect(await local(['up', '--native'], w.c)).toBe(0);
    expect(w.spawned[0]!.env.DOP_STORE).toBe('kurwa-embedded');
    expect(w.err.join('\n')).toMatch(/STARTS EMPTY[^]*state\.db/);
    has(w, 'kurwa/wal-00000000.log');
    w.err.length = 0;
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.err.join('\n')).not.toContain('STARTS EMPTY');
    expect(existsSync(join(w.paths.data, 'main', 'state.db'))).toBe(true);
    expect(w.spawned.map((x) => x.env.DOP_STORE)).toEqual(['kurwa-embedded', 'kurwa-embedded']);
  });

  it('without the store module nothing starts: how to get it', async () => {
    const w = world();
    w.c.full = { ...w.c.full!, root: tmp('dop-native-root-') };
    expect(await local(['up', '--native'], w.c)).toBe(2);
    expect(w.err.join('\n')).toMatch(/without the store module[^]*fetch-store-module/);
    expect(w.spawned).toEqual([]);
  });

  it('core as a process of yours: the warning once, workers in rootless Podman, never a host runner; status, logs, down', async () => {
    const w = world();
    expect(await local(['up', '--native', '--workspace-dir', join(w.home, 'src', 'app')], w.c)).toBe(0);
    expect(w.err.join('\n')).toContain(NATIVE_WARNING);
    expect(w.err.join('\n')).toMatch(/still run only in toolbox containers/);
    expect(w.spawned).toHaveLength(1);
    const { argv, env } = w.spawned[0]!;
    expect(argv.slice(0, 4)).toEqual(['/usr/bin/node', '/opt/dop/packages/cli/dist/main.js', 'server', 'serve']);
    expect(argv).toContain('127.0.0.1:8770');
    expect(env).toMatchObject({ DOP_NATIVE: '1', DOP_HOST_HELPER: 'local', DOP_HOST_HOME: w.home, DOP_WORKER_ENGINE: 'podman', DOP_WORKER_ROOTLESS: '1', DOP_WORKSPACE_DIRS: join(w.home, 'src', 'app') });
    expect(env.DOP_DOCKER).toMatch(/^unix:\/\/.*podman\.sock$/);
    expect(env.DOP_HOST_RUNNER).toBeUndefined();
    expect(readFileSync(join(w.paths.agents, 'main.yaml'), 'utf8')).toBe(STARTER_AGENTS);
    expect(statSync(w.paths.env).mode & 0o777).toBe(0o600);
    expect(parseEnvFile(readFileSync(w.paths.env, 'utf8'))).toEqual(env);
    const s = JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8'));
    expect(s.native).toMatchObject({ version: '1.2.3', warned: true, dirs: [join(w.home, 'src', 'app')] });
    expect(w.out.join('\n')).toMatch(/dop is up \(native, pid 4000\)/);
    // a second up: no warning again; the running one is stopped first
    w.err.length = 0;
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.err.join('\n')).not.toContain(NATIVE_WARNING);
    expect(w.killed).toEqual([[4000, 'SIGTERM']]);
    // status, logs, down
    w.out.length = 0;
    expect(await local(['status'], w.c)).toBe(0);
    expect(w.out.join('\n')).toMatch(/native core: running, pid 4001, dop 1\.2\.3/);
    writeFileSync(w.paths.log, 'one\ntwo\n');
    w.out.length = 0;
    expect(await local(['logs'], w.c)).toBe(0);
    expect(w.out.join('\n')).toBe('one\ntwo');
    expect(await local(['down'], w.c)).toBe(0);
    expect(w.killed.at(-1)).toEqual([4001, 'SIGTERM']);
    expect(existsSync(w.paths.pid)).toBe(false);
    w.c.ready = async () => false;
    expect(await local(['status'], w.c)).toBe(3);
  });

  it('no engine: core starts, sandbox agents are off, said plainly; the folders are checked first', async () => {
    const w = world({ engine: 'none' });
    expect(await local(['up', '--native', '--workspace-dir', '/etc'], w.c)).toBe(2);
    expect(w.err.join('\n')).toMatch(/\/etc is outside the home folder/);
    expect(w.spawned).toHaveLength(0);
    expect(await local(['up', '--native'], w.c)).toBe(0);
    expect(w.err.join('\n')).toMatch(/sandbox agents are off/);
    const env = w.spawned[0]!.env;
    expect(env.DOP_DOCKER).toBeUndefined();
    expect(env.DOP_WORKER_ENGINE_PROBLEM).toBeTruthy();
  });

  it('Docker when there is no Podman: the docker group is root-equivalent, said', async () => {
    const w = world({ engine: 'docker' });
    expect(await local(['up', '--native'], w.c)).toBe(0);
    expect(w.spawned[0]!.env).toMatchObject({ DOP_WORKER_ENGINE: 'docker', DOP_DOCKER: 'unix:///var/run/docker.sock' });
    expect(w.err.join('\n')).toMatch(/docker group\) is as good as root/);
  });

  it('--whole-home: warned, and in core\'s env; --install writes a systemd --user unit; --uninstall removes it', async () => {
    const w = world();
    expect(await local(['up', '--native', '--whole-home', '--whole-home-rw', 'src', '--install'], w.c)).toBe(0);
    expect(w.err.join('\n')).toMatch(/--whole-home: the whole home .* read-only into each worker; the Inbox and Health show what agents get/);
    const unit = join(w.home, '.config', 'systemd', 'user', 'dop-core.service');
    expect(readFileSync(unit, 'utf8')).toMatch(/EnvironmentFile=.*core\.env[\s\S]*ExecStart=.*server.*serve/);
    expect(w.units).toContainEqual(['systemctl', '--user', 'enable', 'dop-core.service']);
    expect(w.units).toContainEqual(['systemctl', '--user', 'restart', 'dop-core.service']);
    expect(w.spawned).toHaveLength(0);
    const env = parseEnvFile(readFileSync(w.paths.env, 'utf8'));
    expect(env).toMatchObject({ DOP_WHOLE_HOME: '1', DOP_WHOLE_HOME_RW: 'src' });
    expect(await local(['down'], w.c)).toBe(0);
    expect(w.units).toContainEqual(['systemctl', '--user', 'stop', 'dop-core.service']);
    expect(await local(['up', '--native', '--uninstall'], w.c)).toBe(0);
    expect(existsSync(unit)).toBe(false);
  });

  it('the client build: where the full dop is; flags that go with --native only', async () => {
    const w = world({ full: false });
    expect(await local(['up', '--native'], w.c)).toBe(2);
    expect(w.err.join('\n')).toMatch(/this is the client build, which has no core\. Install the full dop/);
    expect(await local(['up', '--whole-home'], world().c)).toBe(2);
    expect(await local(['up', '--native', '--container'], world().c)).toBe(2);
  });

  it('the starter agents are the image\'s', () => {
    expect(STARTER_AGENTS).toBe(readFileSync(join(import.meta.dirname, '../../../images/core/agents/main.yaml'), 'utf8'));
  });
});

describe('dop local up --creds-file, the container way', () => {
  it('read-only into core, :z and the user\'s groups with Podman, the file\'s group with Docker', () => {
    const d = credsFileOverride({ file: '/home/anna/dop-credentials', gid: 1000, at: '2026-12-28' });
    expect(d).toContain('DOP_CREDS_FILE: "/run/dop-creds/dop-credentials"');
    expect(d).toContain('group_add: ["1000"]');
    expect(d).toContain('"/home/anna/dop-credentials:/run/dop-creds/dop-credentials:ro"');
    const p = credsFileOverride({ file: '/home/anna/dop-credentials', gid: 1000, at: '2026-12-28', engine: { name: 'podman' } as never });
    expect(p).toContain(':ro,z"');
    expect(p).toContain('run.oci.keep_original_groups: "1"');
  });
  it('up writes compose.creds.yaml and uses it; \'\' removes it', async () => {
    const w = world({ full: false });
    w.c.capture = (argv) => ({ code: argv[0] === 'docker' ? 0 : 127, out: '', err: '' });
    const f = join(w.home, 'dop-credentials');
    writeFileSync(f, 'x', { mode: 0o640 });
    const calls: string[][] = [];
    w.c.run = (argv) => { calls.push(argv); return 0; };
    expect(await local(['up', '--creds-file', f], w.c)).toBe(0);
    expect(calls.find((x) => x.includes('up'))).toContain(join(w.dir, 'compose.creds.yaml'));
    expect(w.out.join('\n')).toMatch(/dop starts locked: enter the file's password in the Inbox/);
    expect(await local(['up', '--creds-file', ''], w.c)).toBe(0);
    expect(existsSync(join(w.dir, 'compose.creds.yaml'))).toBe(false);
  });
});

describe('the hint of a plain dop local up', () => {
  it('same user, Docker: --native; Podman or another user: the file or the helper', () => {
    expect(upHint({ engine: 'docker', service: false, user: 'anna', full: true })).toMatch(/dop local up --native/);
    expect(upHint({ engine: 'docker', service: false, user: 'anna', full: false })).toMatch(/--native.*needs the full dop/);
    expect(upHint({ engine: 'podman', service: false, user: 'anna', full: true })).toMatch(/dop connect --export ~\/dop-credentials, then dop local up --creds-file ~\/dop-credentials/);
    expect(upHint({ engine: 'docker', service: true, user: 'dop', full: true })).toMatch(/dop runs as dop, not as you[\s\S]*--creds-file/);
  });
});

describe('dop connect --export', () => {
  it('writes an encrypted file of the picked sign-ins (0600); --update keeps the ids; the values only inside', async () => {
    const root = tmp('dop-export-');
    const fx = fakeCliHome(root);
    if (process.getuid?.() === 0) chownSync(fx.home, uid, uid);
    const file = join(root, 'out', 'dop-credentials');
    mkdirSync(join(root, 'out'));
    const io = () => { const out: string[] = [], err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };
    const pw = 'a long enough password';
    const a = io();
    expect(await connect(['--export', file, '--yes'], a.io, { uid, home: fx.home, path: fx.path, secret: async () => pw }), a.err.join('\n')).toBe(0);
    expect(a.out.join('\n')).toMatch(/dop local up --creds-file/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const text = readFileSync(file, 'utf8');
    for (const s of CLI_SECRET_VALUES) expect(text.includes(s)).toBe(false);
    const h = readCredsHeader(text);
    expect(h.items).toBeUndefined();
    const first = (await decryptCredsFile(text, pw)).payload;
    expect(first.items.length).toBeGreaterThan(0);
    for (const i of first.items) { expect(i.value.length).toBeGreaterThan(3); expect(text.includes(i.value)).toBe(false); }
    // two passwords that differ: nothing written
    const b = io();
    let n = 0;
    expect(await connect(['--export', join(root, 'out', 'other'), '--yes'], b.io, { uid, home: fx.home, path: fx.path, secret: async () => (n++ ? 'another long password' : pw) })).not.toBe(0);
    expect(existsSync(join(root, 'out', 'other'))).toBe(false);
    // --update with --password-stdin and public names: the same ids, the created date kept
    const c = io();
    expect(await connect(['--export', file, '--update', '--yes', '--password-stdin', '--public-metadata'], c.io, { uid, home: fx.home, path: fx.path, stdin: async () => `${pw}\n` })).toBe(0);
    const t2 = readFileSync(file, 'utf8');
    const again = (await decryptCredsFile(t2, pw)).payload;
    expect(again.items.map((i) => [i.sid, i.id])).toEqual(first.items.map((i) => [i.sid, i.id]));
    expect(again.created).toBe(first.created);
    expect(readCredsHeader(t2).items?.map((i) => i.id)).toEqual(first.items.map((i) => i.id));
    // too short, as root: refused
    expect(await connect(['--export', join(root, 'out', 'x'), '--yes', '--password-stdin'], io().io, { uid, home: fx.home, path: fx.path, stdin: async () => 'short\n' })).not.toBe(0);
    expect(await connect(['--export', file, '--yes'], io().io, { uid: 0, home: fx.home, path: fx.path })).toBe(2);
    expect(await connect(['--export', file, '--copy'], io().io, { uid, home: fx.home, path: fx.path })).toBe(2);
  });
});
