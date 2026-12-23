/**
 * `dop local …` (docs/laptop.md): outside a checkout dop writes its own compose files with the released images and
 * pulls them; inside a checkout, or with -f, the checkout's files are built as before.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseOne } from '@devops-operator/resources';
import { RELEASE_REGISTRY, discoverInImage, isCheckout, local, localDir, releaseImages, type LocalCtx } from '../src/local-kit.js';
import { VERSION } from '../src/tui/remote.js';
import { groupOf, run as cli } from '../src/main.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

function world(o: { env?: Record<string, string>; cwd?: string; ready?: boolean; docker?: boolean } = {}) {
  const home = tmp('dop-local-home-');
  const cwd = o.cwd ?? tmp('dop-local-cwd-');
  const calls: string[][] = [];
  const out: string[] = [], err: string[] = [];
  const env = { DOP_LOCAL_DIR: join(home, 'kit'), CLAUDE_CODE_OAUTH_TOKEN: 'x', ...o.env };
  const c: LocalCtx = {
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    run: (argv) => { calls.push(argv); return o.docker === false && argv[1] === 'compose' && argv[2] === 'version' ? 127 : 0; },
    env, cwd, home, uid: 1234, gid: 5678, platform: 'linux',
    now: () => new Date('2026-12-23T10:00:00Z'),
    ready: async () => o.ready ?? true, sleep: async () => {}, waitMs: 0,
  };
  return { c, home, cwd, calls, out, err, dir: join(home, 'kit') };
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
    expect(w.calls[0]).toEqual(['docker', 'compose', 'version']);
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
    expect(n.err.join('\n')).toContain('needs Docker with Compose v2');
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
