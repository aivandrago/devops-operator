/**
 * `dop update` and `dop local update` (docs/upgrade.md) against a fake release server and a fake container engine:
 * an update that works, --check, a checksum or signature that does not match (refused, nothing changed), a new version
 * that does not come up (back by itself: binary, compose files, images, data), and the dashboard's daily check.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { local } from '../src/local-kit.js';
import { ReleaseCheck, compareVersions, notesBetween, parseDigests, sha256, type Feed } from '../src/release-feed.js';
import { localUpdate, selfUpdate, stackVersion, type UpdateCtx } from '../src/update.js';
import { VERSION } from '../src/tui/remote.js';

const T = '9.9.9';
const D = (c: string) => c.repeat(64);
const DIGESTS = `ghcr.io/aivandrago/dop@sha256:${D('a')}\nghcr.io/aivandrago/dop-toolbox@sha256:${D('b')}\nghcr.io/aivandrago/dop-host-helper@sha256:${D('c')}\n`;
const CHANGELOG = `# Changelog

## [Unreleased]

- **Not out yet.** Nothing.

## [${T}] - 2027-01-10

- **Faster pages.** The Inbox draws at once.
- **Needs a step from you: the toolbox image moved.** Set DOP_TOOLBOX to the new name after the update
  (docs/upgrade.md).

## [9.9.0] - 2027-01-05

- **Chat answers cite sources.** Every answer names where it read it.

## [${VERSION}] - 2026-12-27

- **Already running.** Not shown.
`;

/** A release server with one release (T): its files, and how often each was read. */
function feedOf(o: { bin?: string; tamper?: boolean; bundle?: boolean; latest?: string; oldSums?: boolean; tamperDigests?: boolean } = {}) {
  const files: Record<string, Uint8Array> = {};
  const put = (p: string, s: string) => { files[p] = new TextEncoder().encode(s); };
  const bin = o.bin ?? 'NEW-BINARY';
  put('latest/VERSION', `${o.latest ?? T}\n`);
  put('edge/VERSION', '10.0.0-edge.1\n');
  put(`v${T}/dop-linux-x64`, o.tamper ? 'EVIL' : bin);
  put(`v${T}/images.digests`, DIGESTS);
  put(`v${T}/CHANGELOG.md`, CHANGELOG);
  put(`v${T}/SHA256SUMS`, [`${sha256(new TextEncoder().encode(bin))}  dop-linux-x64`, ...(o.oldSums ? [] : [`${sha256(files[`v${T}/images.digests`]!)}  images.digests`, `${sha256(files[`v${T}/CHANGELOG.md`]!)}  CHANGELOG.md`])].join('\n') + '\n');
  if (o.tamperDigests) put(`v${T}/images.digests`, DIGESTS.replace(D('a'), D('e')));
  if (o.bundle) put(`v${T}/SHA256SUMS.sigstore.json`, '{"bundle":1}');
  const reads: string[] = [];
  const feed: Feed = { base: 'https://releases.example.com/dop', get: async (p) => { reads.push(p); return files[p] ?? null; } };
  return { feed, reads };
}

const isCompose = (a: string[]) => a[0] === 'docker' && a[1] === 'compose';
const verb = (a: string[]) => a.find((x) => ['up', 'stop', 'run', 'exec', 'pull', 'down'].includes(x));

/**
 * dop on this machine at VERSION (written by `dop local up`), this binary a file, Docker with compose. `health`: does the
 * new version answer; `build`: the version its core says it is; `cosign`: none, ok, or a signature that does not match.
 */
async function world(o: { health?: boolean; build?: string; cosign?: 'none' | 'ok' | 'bad-blob' | 'bad-image'; doctorAfter?: number; feed?: ReturnType<typeof feedOf>; self?: string | null; tty?: boolean; answer?: boolean; discover?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dop-update-'));
  const dir = join(home, 'kit');
  const out: string[] = [], err: string[] = [], calls: string[][] = [], probes: string[][] = [], asked: string[] = [];
  const restored: { argv: string[]; data: string }[] = [];
  const bindir = join(home, 'bin'); mkdirSync(bindir);
  const self = o.self === undefined ? join(bindir, 'dop') : o.self;
  if (self) writeFileSync(self, 'OLD-BINARY', { mode: 0o755 });
  const f = o.feed ?? feedOf();
  let started = false; // the new version's up ran
  const c: UpdateCtx = {
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
    env: { DOP_LOCAL_DIR: dir, CLAUDE_CODE_OAUTH_TOKEN: 'x' }, home, cwd: home, uid: 1000, gid: 1000, platform: 'linux',
    now: () => new Date('2027-01-11T09:30:00Z'),
    run: (argv) => { calls.push(argv); return 0; },
    capture: (argv) => {
      probes.push(argv);
      if (argv[0] === 'cosign') {
        const cs = o.cosign ?? 'none';
        if (cs === 'none') return { code: 127, out: '', err: '' };
        if (argv[1] === 'verify-blob') return { code: cs === 'bad-blob' ? 1 : 0, out: '', err: cs === 'bad-blob' ? 'error: invalid signature' : '' };
        if (argv[1] === 'verify') return { code: cs === 'bad-image' ? 1 : 0, out: '', err: '' };
        return { code: 0, out: 'cosign v2', err: '' };
      }
      if (argv[1] === 'version' && argv[0]!.endsWith('.new')) return { code: 0, out: `dop ${T} (linux-x64)\n`, err: '' };
      if (isCompose(argv) && argv.includes('exec')) return { code: 0, out: JSON.stringify({ version: started ? (o.build ?? T) : VERSION, commit: 'x', date: 'y' }), err: '' };
      if (isCompose(argv) && argv.includes('doctor')) return { code: started ? (o.doctorAfter ?? 0) : 0, out: started && o.doctorAfter ? 'fail  resources  invalid\n' : 'ok\n', err: '' };
      return { code: 0, out: '', err: '' };
    },
    ready: async () => (started ? (o.health ?? true) : true), sleep: async () => {}, waitMs: 0,
    feed: f.feed, self, os: 'linux', arch: 'x64', tty: o.tty ?? true, ask: async (q) => { asked.push(q); return o.answer ?? true; },
    toFile: (argv, _env, file) => { calls.push(argv); writeFileSync(file, 'BACKUP-OF-DATA'); return 0; },
    fromFile: (argv, _env, file) => { calls.push(argv); restored.push({ argv, data: readFileSync(file, 'utf8') }); started = false; return 0; },
    runBinary: (bin, args) => {
      calls.push([bin, ...args]);
      // the new binary's own `local up`: its compose file, with the pinned image of settings.json
      const s = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { pin: { core: string } };
      writeFileSync(join(dir, 'compose.yaml'), `# written by \`dop local up\` (dop ${T}) on 2027-01-11\nservices:\n  core:\n    image: \${DOP_IMAGE:-${s.pin.core}}\n`);
      started = true;
      return 0;
    },
  };
  // dop on this machine, as `dop local up` left it
  expect(await local(['up', ...(o.discover ? ['--discover', '--paths', 'aws'] : [])], { ...c, run: () => 0 })).toBe(0);
  out.length = 0; err.length = 0; probes.length = 0;
  const composeBefore = readFileSync(join(dir, 'compose.yaml'), 'utf8');
  return { c, dir, home, self, out, err, calls, probes, asked, restored, reads: f.reads, composeBefore };
}

const text = (xs: string[]) => xs.join('\n');

describe('versions, digests and release notes', () => {
  it('orders versions as semver does', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBe(1);
    expect(compareVersions('1.7.0-edge.2', '1.7.0')).toBe(-1);
    expect(compareVersions('1.7.0-edge.10', '1.7.0-edge.9')).toBe(1);
    expect(compareVersions('1.6.0', '1.6.0')).toBe(0);
  });

  it('reads images.digests by image name', () => {
    const m = parseDigests(DIGESTS);
    expect(m.get('dop')).toBe(`ghcr.io/aivandrago/dop@sha256:${D('a')}`);
    expect(m.get('dop-host-helper')).toContain('@sha256:');
    expect(parseDigests('ghcr.io/x/dop:1.0.0\n').size).toBe(0); // a tag is not a pin
  });

  it('takes the versions between, newest first, with what needs a step from you marked', () => {
    const n = notesBetween(CHANGELOG, VERSION, T);
    expect(n.map((x) => x.version)).toEqual([T, '9.9.0']);
    expect(n[0]!.date).toBe('2027-01-10');
    expect(n[0]!.items.map((i) => [i.title, i.step])).toEqual([['Faster pages', false], ['Needs a step from you: the toolbox image moved', true]]);
    expect(n[0]!.items[1]!.text).toContain('Set DOP_TOOLBOX to the new name after the update (docs/upgrade.md)');
  });
});

describe('dop local update', () => {
  it('--check says what would change and changes nothing', async () => {
    const w = await world();
    expect(await localUpdate(['--check'], w.c)).toBe(0);
    expect(w.out).toEqual([
      `dop on this machine: ${VERSION}`,
      `newest stable: ${T}`,
      `What changes from ${VERSION} to ${T} (CHANGELOG.md):`,
      `  ${T} (2027-01-10)`,
      '    ! Needs a step from you: the toolbox image moved. Set DOP_TOOLBOX to the new name after the update (docs/upgrade.md).',
      '    - Faster pages',
      '  9.9.0 (2027-01-05)',
      '    - Chat answers cite sources',
      'Lines marked ! need a step from you: read them before you go on.',
      'to update: dop local update',
    ]);
    expect(w.calls).toEqual([]);
    expect(readFileSync(w.self!, 'utf8')).toBe('OLD-BINARY');
    expect(readFileSync(join(w.dir, 'compose.yaml'), 'utf8')).toBe(w.composeBefore);
    expect(w.reads).not.toContain(`v${T}/dop-linux-x64`);
  });

  it('is up to date when the channel has nothing newer', async () => {
    const w = await world({ feed: feedOf({ latest: VERSION }) });
    expect(await localUpdate([], w.c)).toBe(0);
    expect(text(w.out)).toContain(`up to date: dop ${VERSION}`);
    expect(w.calls).toEqual([]);
  });

  it('refuses an older --version: downgrades are not supported', async () => {
    const w = await world();
    expect(await localUpdate(['--version', '0.1.0'], w.c)).toBe(2);
    expect(text(w.err)).toContain('downgrades are not supported');
  });

  it('updates: checked files, images by digest, a backup with dop stopped, the new binary, a health check', async () => {
    const w = await world({ discover: true });
    expect(await localUpdate([], w.c)).toBe(0);
    expect(w.asked).toEqual([`Update dop on this machine from ${VERSION} to ${T}? It stops for about a minute; a backup is taken first.`]);
    // the binary in place, the old one kept
    expect(readFileSync(w.self!, 'utf8')).toBe('NEW-BINARY');
    expect(readFileSync(`${w.self}.previous`, 'utf8')).toBe('OLD-BINARY');
    expect(statSync(w.self!).mode & 0o111).toBeTruthy();
    // pulled by digest, before dop was stopped; then stopped, backed up, started by the new binary
    const order = w.calls.map((a) => (isCompose(a) ? `compose ${verb(a)}${a.includes('backup') ? ' backup' : ''}` : a[1] === 'pull' ? `pull ${a[2]}` : a.slice(1, 3).join(' ')));
    expect(order).toEqual([`pull ghcr.io/aivandrago/dop@sha256:${D('a')}`, `pull ghcr.io/aivandrago/dop-host-helper@sha256:${D('c')}`, 'compose stop', 'compose run backup', 'local up']);
    expect(w.calls.at(-1)).toEqual([w.self, 'local', 'up', '--release', '--no-wait']);
    const s = JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8'));
    expect(s.pin).toEqual({ version: T, core: `ghcr.io/aivandrago/dop@sha256:${D('a')}`, hostHelper: `ghcr.io/aivandrago/dop-host-helper@sha256:${D('c')}` });
    expect(readFileSync(join(w.dir, 'compose.discover.yaml'), 'utf8')).toContain(`image: \${DOP_HOST_HELPER_IMAGE:-ghcr.io/aivandrago/dop-host-helper@sha256:${D('c')}}`);
    expect(stackVersion(w.dir)).toBe(T);
    const backup = join(w.dir, 'backups', `dop-${VERSION}-before-${T}-20270111T093000Z.tar.gz`);
    expect(readFileSync(backup, 'utf8')).toBe('BACKUP-OF-DATA');
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(existsSync(join(w.dir, 'rollback', '20270111T093000Z', 'compose.yaml'))).toBe(true);
    // the health check read the running core's build and ran doctor
    expect(w.probes.some((a) => a.includes('exec') && a.includes('/app/build.json'))).toBe(true);
    expect(w.out.filter((l) => !l.startsWith('What') && !l.startsWith('  ') && !l.startsWith('Lines'))).toEqual([
      `dop on this machine: ${VERSION}`,
      `newest stable: ${T}`,
      'release files checked against the release\'s SHA256SUMS',
      'cosign is not on this machine: the images are pulled by the digests the release names (images.digests, listed in its SHA256SUMS). Install cosign to check their signatures too.',
      'stopping dop for a consistent backup…',
      `backup: ${backup} (the key of the stored connections stays in its own volume, untouched)`,
      'doctor: ok',
      `dop ${T} runs on http://127.0.0.1:8770: binary, images and data updated`,
      `keep the backup until you are sure (${backup}): dop never downgrades its data, so the way back to ${VERSION} is that backup`,
      'check: dop local admin doctor · what changed: CHANGELOG.md of the release',
    ]);
    expect(w.err).toEqual([]);
  });

  it('takes images.digests of an older release that SHA256SUMS does not list, and says so', async () => {
    const w = await world({ feed: feedOf({ oldSums: true }) });
    expect(await localUpdate(['--yes'], w.c)).toBe(0);
    expect(text(w.out)).toContain('note: images.digests is not in this release\'s SHA256SUMS (an older release)');
    expect(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')).pin.core).toBe(`ghcr.io/aivandrago/dop@sha256:${D('a')}`);
  });

  it('checks the signatures with cosign when it is here', async () => {
    const w = await world({ cosign: 'ok', feed: feedOf({ bundle: true }) });
    expect(await localUpdate(['--yes'], w.c)).toBe(0);
    expect(w.asked).toEqual([]);
    expect(w.probes.find((a) => a[1] === 'verify-blob')).toEqual(expect.arrayContaining(['--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com']));
    expect(w.probes.find((a) => a[0] === 'cosign' && a[1] === 'verify')!.at(-1)).toBe(`ghcr.io/aivandrago/dop@sha256:${D('a')}`);
    expect(text(w.out)).toContain('its signature verified with cosign');
  });

  for (const [name, o, says] of [
    ['a binary whose checksum does not match', { feed: feedOf({ tamper: true }) }, 'checksum mismatch for dop-linux-x64'],
    ['a SHA256SUMS whose signature does not match', { cosign: 'bad-blob' as const, feed: feedOf({ bundle: true }) }, 'the signature of the release\'s SHA256SUMS does not match'],
    ['images.digests whose checksum does not match', { feed: feedOf({ tamperDigests: true }) }, 'checksum mismatch for images.digests'],
    ['an image whose signature does not match', { cosign: 'bad-image' as const }, `the signature of ghcr.io/aivandrago/dop@sha256:${D('a')} does not match`],
  ] as const) {
    it(`refuses ${name}: nothing changed`, async () => {
      const w = await world(o);
      expect(await localUpdate(['--yes'], w.c)).toBe(1);
      expect(text(w.err)).toContain(says);
      expect(text(w.err)).toContain('refused');
      expect(readFileSync(w.self!, 'utf8')).toBe('OLD-BINARY');
      expect(existsSync(`${w.self}.new`)).toBe(false);
      expect(existsSync(`${w.self}.previous`)).toBe(false);
      expect(readFileSync(join(w.dir, 'compose.yaml'), 'utf8')).toBe(w.composeBefore);
      expect(w.calls.filter((a) => isCompose(a))).toEqual([]); // never stopped
    });
  }

  for (const [name, o, says] of [
    ['does not answer', { health: false }, `dop ${T} did not answer on http://127.0.0.1:8770`],
    ['runs another build', { build: '1.0.0' }, `the running core is 1.0.0, not ${T}`],
    ['fails doctor that passed before', { doctorAfter: 1 }, `dop admin doctor fails on ${T} (it passed on ${VERSION})`],
  ] as const) {
    it(`goes back by itself when the new version ${name}: binary, compose files, images and the backup`, async () => {
      const w = await world(o);
      expect(await localUpdate(['--yes'], w.c)).toBe(1);
      expect(w.calls.some((x) => x[0] === w.self && x[2] === 'up')).toBe(true); // the new version was started
      expect(text(w.err)).toContain(says);
      expect(readFileSync(w.self!, 'utf8')).toBe('OLD-BINARY');
      expect(existsSync(`${w.self}.previous`)).toBe(false);
      expect(readFileSync(join(w.dir, 'compose.yaml'), 'utf8')).toBe(w.composeBefore);
      expect(JSON.parse(readFileSync(join(w.dir, 'settings.json'), 'utf8')).pin).toBeUndefined();
      // the backup of before restored with the old version, then the old one started
      expect(w.restored).toHaveLength(1);
      expect(w.restored[0]!.data).toBe('BACKUP-OF-DATA');
      expect(w.restored[0]!.argv.slice(-5)).toEqual(['core', 'admin', 'restore', '-', '--force']);
      const last = w.calls.at(-1)!;
      expect(isCompose(last) && last.slice(-2)).toEqual(['up', '-d']);
      expect(text(w.err)).toContain(`back on ${VERSION}: binary, compose files, images, data as before the update.`);
      expect(text(w.err)).toContain(`What ${T} wrote is kept aside in the data volume`);
    });
  }

  it('asks first, and without a terminal needs --yes', async () => {
    const no = await world({ answer: false });
    expect(await localUpdate([], no.c)).toBe(1);
    expect(text(no.out)).toContain('nothing changed');
    expect(no.calls).toEqual([]);
    const pipe = await world({ tty: false });
    expect(await localUpdate([], pipe.c)).toBe(2);
    expect(text(pipe.err)).toContain('add --yes');
  });

  it('a checkout updates with git, not here; nothing set up yet says so', async () => {
    const w = await world();
    mkdirSync(join(w.home, 'images', 'core'), { recursive: true });
    writeFileSync(join(w.home, 'compose.yaml'), 'services: {}\n');
    writeFileSync(join(w.home, 'images', 'core', 'Dockerfile'), 'FROM x\n');
    expect(await localUpdate([], w.c)).toBe(2);
    expect(text(w.err)).toContain('git pull, then dop local up --build');
    const none = await world();
    expect(await localUpdate([], { ...none.c, env: { DOP_LOCAL_DIR: join(none.home, 'nothing') } })).toBe(1);
    expect(text(none.err)).toContain('dop local up');
  });

  it('the not-single-binary dop (npm, image) asks to be updated first', async () => {
    const w = await world({ self: null });
    expect(await localUpdate(['--yes'], w.c)).toBe(2);
    expect(text(w.err)).toContain('does not replace itself');
  });

  it('runs from the command line: dop local update --check', async () => {
    const w = await world();
    expect(await local(['update', '--check'], w.c)).toBe(0);
    expect(text(w.out)).toContain('to update: dop local update');
  });
});

describe('dop update (this binary)', () => {
  it('replaces this binary after the checksum, keeps the old one, and names dop local update for the machine', async () => {
    const w = await world();
    expect(await selfUpdate(['--yes'], w.c)).toBe(0);
    expect(readFileSync(w.self!, 'utf8')).toBe('NEW-BINARY');
    expect(readFileSync(`${w.self}.previous`, 'utf8')).toBe('OLD-BINARY');
    expect(text(w.out)).toContain(`dop ${T} in ${w.self} (checked against the release's SHA256SUMS); the old one is dop.previous next to it`);
    expect(text(w.out)).toContain(`dop on this machine still runs ${VERSION}: dop local update brings it to ${T}`);
    expect(w.calls).toEqual([]); // the stack is not touched
  });

  it('refuses a tampered binary; --check and the edge channel only say', async () => {
    const bad = await world({ feed: feedOf({ tamper: true }) });
    expect(await selfUpdate(['--yes'], bad.c)).toBe(1);
    expect(readFileSync(bad.self!, 'utf8')).toBe('OLD-BINARY');
    const edge = await world();
    expect(await selfUpdate(['--check', '--channel', 'edge'], edge.c)).toBe(0);
    expect(edge.out[1]).toBe('newest edge: 10.0.0-edge.1');
    expect(text(edge.out)).toContain('to update: dop update --channel edge');
  });

  it('is not the single binary: says how instead', async () => {
    const w = await world({ self: null });
    expect(await selfUpdate(['--yes'], w.c)).toBe(2);
    expect(text(w.err)).toContain('docs/upgrade.md');
  });
});

describe('the dashboard\'s check (/api/release)', () => {
  it('asks at most once a day, with the notes between; air-gapped or off never asks', async () => {
    const f = feedOf();
    let now = Date.parse('2027-01-11T09:00:00Z');
    const rc = new ReleaseCheck({ current: VERSION, env: { DOP_INSTALL: 'local' }, feed: f.feed, now: () => now });
    const v = await rc.view();
    expect(v).toMatchObject({ current: VERSION, latest: T, newer: true, install: 'local', command: 'dop local update', docs: 'docs/upgrade.md' });
    expect(v.notes.map((n) => n.version)).toEqual([T, '9.9.0']);
    expect(v.notes[0]!.items.find((i) => i.step)!.title).toBe('Needs a step from you: the toolbox image moved');
    await rc.view(); now += 23 * 3600e3; await rc.view();
    expect(f.reads.filter((p) => p === 'latest/VERSION')).toHaveLength(1);
    now += 2 * 3600e3; await rc.view();
    expect(f.reads.filter((p) => p === 'latest/VERSION')).toHaveLength(2);

    for (const env of [{ DOP_AIR_GAPPED: '1' }, { DOP_UPDATE_CHECK: 'off' }]) {
      const g = feedOf();
      const r = await new ReleaseCheck({ current: VERSION, env, feed: g.feed }).view();
      expect(r.off).toBe(env.DOP_AIR_GAPPED ? 'air-gapped' : 'off');
      expect(r.latest).toBeNull();
      expect(g.reads).toEqual([]);
    }
    const k = await new ReleaseCheck({ current: VERSION, env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' }, feed: feedOf().feed }).view();
    expect(k.install).toBe('kubernetes');
    expect(k.command).toBeUndefined();
    const down = await new ReleaseCheck({ current: VERSION, env: {}, feed: { base: 'x', get: async () => { throw new Error('offline'); } } }).view();
    expect(down).toMatchObject({ latest: null, newer: false, error: 'offline' });
  });
});
