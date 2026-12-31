/**
 * `dop local …` (docs/laptop.md): outside a checkout dop writes its own compose files with the released images and
 * pulls them; inside a checkout, or with -f, the checkout's files are built as before.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOne } from '@devops-operator/resources';
import { RELEASE_REGISTRY, clientScan, discoverInImage, discoverOverride, isCheckout, local, localDir, releaseImages, type LocalCtx } from '../src/local-kit.js';
import type { Capture } from '../src/container-engine.js';
import { VERSION } from '../src/tui/remote.js';
import { groupOf, run as cli } from '../src/main.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function world(o: { env?: Record<string, string>; cwd?: string; ready?: boolean; docker?: boolean } = {}) {
  const home = tmp('dop-local-home-');
  const cwd = o.cwd ?? tmp('dop-local-cwd-');
  const calls: string[][] = [];
  const probes: string[][] = [];
  const out: string[] = [], err: string[] = [];
  const env = { DOP_LOCAL_DIR: join(home, 'kit'), CLAUDE_CODE_OAUTH_TOKEN: 'x', ...o.env };
  const c: LocalCtx = {
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    run: (argv) => { calls.push(argv); return 0; },
    // Docker with compose, unless docker: false (nothing on PATH)
    capture: (argv) => { probes.push(argv); return { code: o.docker === false ? 127 : 0, out: '', err: '' }; },
    env, cwd, home, uid: 1234, gid: 5678, platform: 'linux',
    now: () => new Date('2026-12-23T10:00:00Z'),
    ready: async () => o.ready ?? true, sleep: async () => {}, waitMs: 0,
  };
  return { c, home, cwd, calls, probes, out, err, dir: join(home, 'kit') };
}

const upCall = (calls: string[][]) => calls.find((x) => x.includes('up'))!;

describe('dop local up, the release way (no checkout)', () => {
  it('writes its own compose file with the image of this version and pulls it: nothing is built', async () => {
    const w = world();
    expect(await local(['up'], w.c)).toBe(0);
    const y = readFileSync(join(w.dir, 'compose.yaml'), 'utf8');
    expect(y).toContain(`image: \${DOP_IMAGE:-${RELEASE_REGISTRY}/dop:${VERSION}}`);
    expect(y).not.toMatch(/^\s*build:/m);
    expect(y).toContain('"127.0.0.1:8770:8770"');
    expect(y).toMatch(/read_only: true[\s\S]*cap_drop: \[ALL\]/);
    expect(parseOne(y).error).toBeUndefined();
    expect(w.probes.slice(0, 2)).toEqual([['docker', 'version', '--format', '{{.Server.Version}}'], ['docker', 'compose', 'version']]);
    expect(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')).engine).toBe('docker');
    expect(upCall(w.calls)).toEqual(['docker', 'compose', '--project-directory', w.dir, '-f', join(w.dir, 'compose.yaml'), 'up', '-d', '--pull', 'missing']);
    expect(w.out.join('\n')).toContain('dop is up: http://127.0.0.1:8770');
    expect(w.out.join('\n')).toContain('dop local admin api user add <you> --roles platform-lead');
    expect(statSync(join(w.dir, 'settings.json')).mode & 0o777).toBe(0o600);
  });

  it('keeps --solo-owner, --no-auth and --port for the next up; an empty --solo-owner clears it', async () => {
    const w = world();
    expect(await local(['up', '--solo-owner', 'anna', '--no-auth', '--port', '8899'], w.c)).toBe(0);
    let y = readFileSync(join(w.dir, 'compose.yaml'), 'utf8');
    expect(y).toContain('DOP_SOLO_OWNER: "anna"');
    expect(y).toContain('"--no-auth", "--as", "${DOP_AS:-local}"');
    expect(y).toContain('"127.0.0.1:8899:8770"');
    expect(await local(['up'], w.c)).toBe(0);
    y = readFileSync(join(w.dir, 'compose.yaml'), 'utf8');
    expect(y).toContain('DOP_SOLO_OWNER: "anna"');
    expect(await local(['up', '--solo-owner', '', '--auth'], w.c)).toBe(0);
    y = readFileSync(join(w.dir, 'compose.yaml'), 'utf8');
    expect(y).toContain('DOP_SOLO_OWNER: ""');
    expect(y).not.toContain('--no-auth');
    expect(await local(['up', '--solo-owner', 'no spaces'], w.c)).toBe(2);
  });

  /** The volumes the engine has. */
  const volumes = (w: ReturnType<typeof world>, names: string[], code = 0) => { const capture = w.c.capture!; w.c.capture = (argv, e) => (argv[1] === 'volume' ? { code, out: names.join('\n'), err: '' } : capture(argv, e)); };
  const yaml = (w: ReturnType<typeof world>) => readFileSync(join(w.dir, 'compose.yaml'), 'utf8');

  it('a new dop: the embedded store and a volume of daily backups; kept once there is data', async () => {
    const w = world();
    const have = ['other_data'];
    volumes(w, have);   // read at each call
    expect(await local(['up'], w.c)).toBe(0);
    expect(parseOne(yaml(w)).error).toBeUndefined();
    expect(yaml(w)).toMatch(/DOP_STORE: kurwa-embedded/);
    expect(yaml(w)).toContain('DOP_BACKUP_DIR: /op/backups');
    expect(yaml(w)).toContain('- backups:/op/backups');
    expect(yaml(w)).toMatch(/^  backups:\n    name: dop_backups\n    external: true$/m);
    have.push('dop_data', 'dop_backups');
    expect(await local(['up'], w.c)).toBe(0);
    expect(yaml(w)).toMatch(/DOP_STORE: kurwa-embedded/);
    expect(await local(['up', '--store', 'sqlite'], w.c)).toBe(2);
    expect(w.err.at(-1)).toContain('--store is gone');
    // its settings lost: the volume of its backups says which store it is
    writeFileSync(join(w.dir, 'settings.json'), '{}');
    expect(await local(['up'], w.c)).toBe(0);
    expect(yaml(w)).toMatch(/DOP_STORE: kurwa-embedded/);
  });

  it('an install with data in SQLite starts empty in the embedded store, told once', async () => {
    const w = world();
    const have = ['dop_data', 'dop_key'];
    volumes(w, have);
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, 'settings.json'), '{"engine":"docker"}');
    expect(await local(['up'], w.c)).toBe(0);
    expect(yaml(w)).toMatch(/DOP_STORE: kurwa-embedded/);
    expect(w.err.join('\n')).toMatch(/STARTS EMPTY[^]*stays untouched in SQLite/);
    have.push('dop_backups');
    w.err.length = 0;
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.err.join('\n')).not.toContain('STARTS EMPTY');
    expect(yaml(w)).toMatch(/DOP_STORE: kurwa-embedded/);
  });

  it('a failed look at the volumes changes nothing', async () => {
    const v = world();
    volumes(v, [], 1);
    expect(await local(['up'], v.c)).toBe(1);
    expect(v.err.at(-1)).toContain('cannot tell whether there is data already');
    expect(existsSync(join(v.dir, 'compose.yaml'))).toBe(false);
  });

  it('the backups are a volume of their own: made when it is not there, and nothing starts without it', async () => {
    const w = world();
    const asked: string[] = [];
    let create = 0;
    w.c.capture = ((of) => (argv, e) => {
      if (argv[1] !== 'volume') return of(argv, e);
      asked.push(argv.slice(2).join(' '));
      return { code: argv[2] === 'ls' ? 0 : argv[2] === 'create' ? create : 1, out: '', err: '' };
    })(w.c.capture!);
    expect(await local(['up'], w.c)).toBe(0);
    expect(asked).toEqual(['ls --format {{.Name}}', 'inspect dop_backups', 'create dop_backups']);
    create = 1;
    const calls = w.calls.length;
    expect(await local(['up'], w.c)).toBe(1);
    expect(w.err.at(-1)).toContain('volume create dop_backups');
    expect(w.calls).toHaveLength(calls);
  });

  it('--discover: the host helper of this version, pulled, your files read-only, nothing of the home folder itself', async () => {
    const w = world();
    mkdirSync(join(w.home, '.aws'));
    writeFileSync(join(w.home, '.aws', 'config'), '[profile prod]\nregion = eu-west-1\n');
    mkdirSync(join(w.home, '.ssh'));
    writeFileSync(join(w.home, '.ssh', 'id_ed25519'), 'PRIVATE');
    writeFileSync(join(w.home, '.ssh', 'config'), 'Host bastion\n');
    expect(await local(['up', '--discover'], w.c)).toBe(0);
    const d = readFileSync(join(w.dir, 'compose.discover.yaml'), 'utf8');
    expect(d).toContain(`image: \${DOP_HOST_HELPER_IMAGE:-${RELEASE_REGISTRY}/dop-host-helper:${VERSION}}`);
    expect(d).not.toMatch(/^\s*build:/m);
    expect(d).toContain(`"${w.home}/.aws:/host/root${w.home}/.aws:ro"`);
    expect(d).toContain(`"${w.home}/.ssh/config:/host/root${w.home}/.ssh/config:ro"`);
    expect(d).not.toContain('id_ed25519');
    expect(d).toContain('user: "1234:5678"');
    expect(parseOne(d).error).toBeUndefined();
    expect(upCall(w.calls)).toEqual(['docker', 'compose', '--project-directory', w.dir, '-f', join(w.dir, 'compose.yaml'), '-f', join(w.dir, 'compose.discover.yaml'), 'up', '-d', '--pull', 'missing']);
    // the next up (without --discover) keeps it, and says so
    expect(await local(['up', '--pull'], w.c)).toBe(0);
    expect(w.out.join('\n')).toContain('from an earlier up --discover');
    expect(w.calls.filter((x) => x.includes('up')).at(-1)!.slice(-2)).toEqual(['--pull', 'always']);
  });

  it('a compose.override.yaml of yours is read last and never written', async () => {
    const w = world();
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, 'compose.override.yaml'), 'services: { core: { environment: { X: "1" } } }\n');
    expect(await local(['up'], w.c)).toBe(0);
    expect(upCall(w.calls).slice(-6, -4)).toEqual(['-f', join(w.dir, 'compose.override.yaml')]);
    expect(readFileSync(join(w.dir, 'compose.override.yaml'), 'utf8')).toContain('X: "1"');
  });

  it('DOP_REGISTRY, DOP_IMAGE_TAG and DOP_IMAGE name other images', () => {
    expect(releaseImages({}, '9.9.9')).toEqual({ core: `${RELEASE_REGISTRY}/dop:9.9.9`, hostHelper: `${RELEASE_REGISTRY}/dop-host-helper:9.9.9`, toolbox: `${RELEASE_REGISTRY}/dop-toolbox:9.9.9` });
    expect(releaseImages({ DOP_REGISTRY: 'mirror.example.com/dop/', DOP_IMAGE_TAG: 'latest' }, '9.9.9').core).toBe('mirror.example.com/dop/dop:latest');
    expect(releaseImages({ DOP_IMAGE: 'x/y@sha256:abc' }, '9.9.9').core).toBe('x/y@sha256:abc');
  });

  it('--dry-run prints the files and runs nothing; --build needs a checkout; no Docker says what to install', async () => {
    const w = world();
    expect(await local(['up', '--dry-run'], w.c)).toBe(0);
    expect(w.calls).toEqual([]);
    expect(existsSync(join(w.dir, 'compose.yaml'))).toBe(false);
    expect(w.out.join('\n')).toContain(`dop:${VERSION}`);
    expect(await local(['up', '--build'], w.c)).toBe(2);
    expect(w.err.join('\n')).toContain('needs a checkout');
    const n = world({ docker: false });
    expect(await local(['up'], n.c)).toBe(1);
    expect(n.err.join('\n')).toContain('finds neither docker nor podman');
    expect(n.calls.some((x) => x.includes('up'))).toBe(false);
  });

  it('says where to look when dop does not answer; warns without a Claude token', async () => {
    const w = world({ ready: false, env: { CLAUDE_CODE_OAUTH_TOKEN: '' } });
    expect(await local(['up'], w.c)).toBe(1);
    expect(w.err.join('\n')).toContain('dop local logs core');
    expect(w.err.join('\n')).toContain('CLAUDE_CODE_OAUTH_TOKEN is not set');
  });

  it('down, ps, logs, admin and run use the same files', async () => {
    const w = world();
    expect(await local(['admin', 'doctor'], w.c)).toBe(1);
    expect(w.err.join('\n')).toContain('dop local up');
    expect(await local(['up'], w.c)).toBe(0);
    const files = ['--project-directory', w.dir, '-f', join(w.dir, 'compose.yaml')];
    w.calls.length = 0;
    expect(await local(['admin', 'api', 'user', 'add', 'anna', '--roles', 'platform-lead'], w.c)).toBe(0);
    expect(await local(['run', 'task', 'new', 'PLAT-1', 'Check'], w.c)).toBe(0);
    expect(await local(['logs', '-f', 'core'], w.c)).toBe(0);
    expect(await local(['down', '-v'], w.c)).toBe(0);
    expect(await local(['down', '--force'], w.c)).toBe(2);
    expect(w.calls).toEqual([
      ['docker', 'compose', ...files, 'run', '-T', '--rm', 'core', 'admin', 'api', 'user', 'add', 'anna', '--roles', 'platform-lead'],
      ['docker', 'compose', ...files, 'run', '-T', '--rm', 'core', 'task', 'new', 'PLAT-1', 'Check'],
      ['docker', 'compose', ...files, 'logs', '-f', 'core'],
      ['docker', 'compose', ...files, 'down', '-v'],
    ]);
    expect(await local(['admin'], w.c)).toBe(2);
  });

  it('the folder: DOP_LOCAL_DIR, else XDG_DATA_HOME/dop/local, else ~/.local/share/dop/local', () => {
    expect(localDir({ DOP_LOCAL_DIR: '/x/y' }, '/home/a')).toBe('/x/y');
    expect(localDir({ XDG_DATA_HOME: '/d' }, '/home/a')).toBe('/d/dop/local');
    expect(localDir({}, '/home/a')).toBe('/home/a/.local/share/dop/local');
  });
});

describe('dop local up, the source way (in a checkout)', () => {
  const checkout = () => {
    const d = tmp('dop-checkout-');
    writeFileSync(join(d, 'compose.yaml'), 'services: {}\n');
    mkdirSync(join(d, 'images', 'core'), { recursive: true });
    writeFileSync(join(d, 'images', 'core', 'Dockerfile'), 'FROM scratch\n');
    return d;
  };

  it("uses the checkout's compose file; --discover builds the host helper from it", async () => {
    const cwd = checkout();
    expect(isCheckout(cwd)).toBe(true);
    const w = world({ cwd });
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.calls).toEqual([['docker', 'compose', '-f', join(cwd, 'compose.yaml'), 'up', '-d']]);
    expect(await local(['up', '--discover'], w.c)).toBe(0);
    const d = readFileSync(join(cwd, 'compose.discover.yaml'), 'utf8');
    expect(d).toContain('build: { context: ., dockerfile: images/host-helper/Dockerfile }');
    expect(d).toContain('image: ${DOP_HOST_HELPER_IMAGE:-dop-host-helper:latest}');
    expect(w.calls.at(-1)).toEqual(['docker', 'compose', '-f', join(cwd, 'compose.yaml'), '-f', join(cwd, 'compose.discover.yaml'), 'up', '-d', '--build']);
    expect(existsSync(join(w.dir, 'compose.yaml'))).toBe(false);
    w.calls.length = 0;
    expect(await local(['down'], w.c)).toBe(0);
    expect(w.calls).toEqual([['docker', 'compose', '-f', join(cwd, 'compose.yaml'), '-f', join(cwd, 'compose.discover.yaml'), 'down']]);
  });

  it("reads the checkout's compose.override.yaml as compose does; release-way flags say where they go", async () => {
    const cwd = checkout();
    writeFileSync(join(cwd, 'compose.override.yaml'), 'services: {}\n');
    const w = world({ cwd });
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.calls).toEqual([['docker', 'compose', '-f', join(cwd, 'compose.yaml'), '-f', join(cwd, 'compose.override.yaml'), 'up', '-d']]);
    expect(await local(['admin', 'doctor'], w.c)).toBe(0);
    expect(w.calls.at(-1)).toEqual(['docker', 'compose', '-f', join(cwd, 'compose.yaml'), '-f', join(cwd, 'compose.override.yaml'), 'run', '-T', '--rm', 'core', 'admin', 'doctor']);
    expect(await local(['up', '--solo-owner', 'alice'], w.c)).toBe(2);
    expect(w.err.join('\n')).toContain('compose.override.yaml');
  });

  it('--release in a checkout runs the released images anyway; --source outside one needs its compose file', async () => {
    const cwd = checkout();
    const w = world({ cwd });
    expect(await local(['up', '--release'], w.c)).toBe(0);
    expect(upCall(w.calls)).toContain('--project-directory');
    const o = world();
    expect(await local(['up', '--source'], o.c)).toBe(2);
    expect(o.err.join('\n')).toContain('no compose.yaml here');
  });
});

describe('the scan of the client binary, in the image', () => {
  it('mounts only the planned paths, read-only, as you, without network', () => {
    const a = discoverInImage({ home: '/Users/anna', mounts: [{ host: '/Users/anna/.aws', container: '/host/root/Users/anna/.aws', why: '', dir: true }], uid: 501, gid: 20, image: 'img:1', json: true });
    expect(a.slice(0, 3)).toEqual(['docker', 'run', '--rm']);
    expect(a.join(' ')).toContain('--network none --read-only --cap-drop ALL');
    expect(a).toContain('501:20');
    expect(a).toContain('/Users/anna/.aws:/host/root/Users/anna/.aws:ro');
    expect(a.filter((x) => x.includes(':/host/root'))).toHaveLength(1);
    expect(a.slice(a.indexOf('img:1'))).toEqual(['img:1', 'discover', '--root', '/host/root', '--home', '/Users/anna', '--json']);
  });
});

describe('the command tree', () => {
  it('dop local down/ps/logs/run have no flat form; dop up still has', async () => {
    expect(groupOf('up')).toBe('local');
    for (const c of ['down', 'ps', 'logs', 'run', 'compose', 'dir']) expect(groupOf(c), c).toBeUndefined();
    expect(groupOf('admin')).toBeUndefined();
    const out: string[] = [];
    expect(await cli(['local', 'dir'], { out: (s) => out.push(s), err: () => {} })).toBe(0);
    expect(out[0]).toBe(localDir());
  });
});

describe('dop local with Podman', () => {
  const SOCK = '/var/folders/ab/T/podman/podman-machine-default-api.sock';
  /** A second macOS user: the main user's Docker refuses, Podman's own machine runs; compose via docker-compose. */
  const podmanWorld = (o: { env?: Record<string, string>; cwd?: string } = {}) => {
    const w = world(o);
    const table: Record<string, string> = {
      'podman version --format {{.Client.Version}}': '6.2.1',
      'podman machine inspect --format {{.State}}|{{.ConnectionInfo.PodmanSocket.Path}}|{{.Rootful}}': `running|${SOCK}|false`,
      'podman info --format {{.Version.Version}}': '6.2.1',
      'docker-compose version': 'Docker Compose version v5.8.1',
      'podman volume ls --format {{.Name}}': '',
      'podman volume create dop_backups': 'dop_backups',
    };
    const capture: Capture = (argv) => {
      w.probes.push(argv);
      const k = argv.join(' ');
      if (k in table) return { code: 0, out: table[k]!, err: '' };
      if (argv[0] === 'docker') return { code: 1, out: '', err: 'permission denied while trying to connect to the docker API at unix:///var/run/docker.sock' };
      return { code: 1, out: '', err: '' };
    };
    const envs: (Record<string, string | undefined> | undefined)[] = [];
    w.c.capture = capture;
    w.c.platform = 'darwin';
    w.c.run = (argv, env) => { w.calls.push(argv); envs.push(env); return 0; };
    return { ...w, envs };
  };

  it('up: docker-compose at the machine socket, the engine kept for down, logs and admin', async () => {
    const w = podmanWorld();
    expect(await local(['up', '--discover', '--solo-owner', 'test'], w.c)).toBe(0);
    const files = ['--project-directory', w.dir, '-f', join(w.dir, 'compose.yaml'), '-f', join(w.dir, 'compose.discover.yaml')];
    expect(upCall(w.calls)).toEqual(['docker-compose', ...files, 'up', '-d', '--pull', 'missing']);
    expect(w.envs.at(-1)).toEqual({ DOCKER_HOST: `unix://${SOCK}` });
    expect(w.out.join('\n')).toContain(`engine: Podman (rootless) (docker-compose at ${SOCK})`);
    expect(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8'))).toMatchObject({ engine: 'podman', soloOwner: 'test' });
    // the socket volume shared under SELinux (:z), the helper still as you (the machine shares /Users as you)
    const d = readFileSync(join(w.dir, 'compose.discover.yaml'), 'utf8');
    expect(d.match(/- dop-host:\/run\/dop-host:z$/gm)).toHaveLength(2);
    expect(d).toContain('user: "1234:5678"');
    expect(d).not.toContain('label=disable');
    expect(parseOne(d).error).toBeUndefined();
    w.calls.length = 0; w.probes.length = 0;
    expect(await local(['down', '-v'], w.c)).toBe(0);
    expect(w.calls).toEqual([['docker-compose', ...files, 'down', '-v']]);
    // the saved engine: Docker is not even asked
    expect(w.probes.some((p) => p[0] === 'docker' && p[1] === 'version')).toBe(false);
    expect(await local(['ps', '--engine', 'docker'], w.c)).toBe(1);
    expect(w.err.at(-1)).toMatch(/^dop local ps: .*permission denied/);
  });

  it('--engine docker on a machine where only Podman works: Docker\'s own message, nothing started', async () => {
    const w = podmanWorld();
    expect(await local(['up', '--engine', 'docker'], w.c)).toBe(1);
    expect(w.err.join('\n')).toContain("permission denied");
    expect(w.calls).toEqual([]);
    expect(await local(['up', '--engine', 'lxc'], w.c)).toBe(1);
    expect(w.err.join('\n')).toContain('--engine: docker, podman or auto (got lxc)');
  });

  it('a stopped machine: up says podman machine start and runs nothing', async () => {
    const w = podmanWorld({ env: { DOP_CONTAINER_ENGINE: 'podman' } });
    const inner = w.c.capture!;
    w.c.capture = (argv, env) => (argv[1] === 'machine' ? { code: 0, out: `stopped|${SOCK}|false`, err: '' } : inner(argv, env));
    expect(await local(['up'], w.c)).toBe(1);
    expect(w.err.join('\n')).toContain('podman machine start');
    expect(w.calls).toEqual([]);
  });

  it('the source way with --engine podman; down --engine podman', async () => {
    const cwd = tmp('dop-checkout-');
    writeFileSync(join(cwd, 'compose.yaml'), 'services: {}\n');
    mkdirSync(join(cwd, 'images', 'core'), { recursive: true });
    writeFileSync(join(cwd, 'images', 'core', 'Dockerfile'), 'FROM scratch\n');
    const w = podmanWorld({ cwd });
    expect(await local(['up', '--engine', 'podman', '--dry-run'], w.c)).toBe(0);
    expect(w.out.at(-1)).toBe(`podman compose -f ${join(cwd, 'compose.yaml')} up -d`);
    expect(await local(['up', '--engine', 'podman'], w.c)).toBe(0);
    expect(w.calls.at(-1)).toEqual(['docker-compose', '-f', join(cwd, 'compose.yaml'), 'up', '-d']);
    expect(await local(['down', '--engine', 'podman'], w.c)).toBe(0);
    expect(w.calls.at(-1)).toEqual(['docker-compose', '-f', join(cwd, 'compose.yaml'), 'down']);
  });

  it('an earlier compose.discover.yaml written for Docker: up on Podman says to write it again', async () => {
    const w = podmanWorld();
    mkdirSync(w.dir, { recursive: true });
    writeFileSync(join(w.dir, 'compose.discover.yaml'), discoverOverride({ home: '/Users/a', uid: 1, gid: 2, mounts: [], at: 'x', platform: 'darwin' }));
    expect(await local(['up'], w.c)).toBe(0);
    expect(w.err.join('\n')).toContain('was written for Docker: run dop local up --discover again');
  });

  it('rootless on Linux: the helper is uid 0 of its namespace (you), unlabelled for SELinux; the volume shared', () => {
    const d = discoverOverride({ home: '/home/anna', uid: 1000, gid: 1000, mounts: [{ host: '/home/anna/.aws', container: '/host/root/home/anna/.aws' }], at: 'x', platform: 'linux', image: 'h:1', engine: { name: 'podman', rootless: true } });
    expect(d).toContain('user: "0:0"');
    expect(d).toContain('group_add: ["0"]');
    expect(d).toContain('o: "uid=0,gid=0,mode=0770,size=1m"');
    expect(d).toContain('security_opt: ["no-new-privileges:true", "label=disable"]');
    expect(d.match(/:z$/gm)).toHaveLength(2);
    expect(parseOne(d).error).toBeUndefined();
    // rootful Podman on Linux: your uid as with Docker
    const r = discoverOverride({ home: '/home/anna', uid: 1000, gid: 1000, mounts: [], at: 'x', platform: 'linux', engine: { name: 'podman', rootless: false } });
    expect(r).toContain('user: "1000:1000"');
    // Docker: as before, no :z, no label option
    const k = discoverOverride({ home: '/home/anna', uid: 1000, gid: 1000, mounts: [], at: 'x', platform: 'linux', engine: { name: 'docker', rootless: false } });
    expect(k).not.toMatch(/:z$|label=disable/m);
    const a = discoverInImage({ home: '/home/anna', mounts: [], uid: 1000, gid: 1000, image: 'i', json: false, cli: 'podman', engine: { name: 'podman', rootless: true }, platform: 'linux' });
    expect(a.join(' ')).toContain('--security-opt label=disable --user 0:0');
  });

  it("the client's scan runs with podman run", () => {
    const w = podmanWorld();
    mkdirSync(join(w.home, '.aws'));
    writeFileSync(join(w.home, '.aws', 'config'), '[default]\n');
    expect(clientScan({ home: w.home, json: false, extra: [] }, w.c)).toBe(0);
    expect(w.calls.at(-1)!.slice(0, 3)).toEqual(['podman', 'run', '--rm']);
  });
});
