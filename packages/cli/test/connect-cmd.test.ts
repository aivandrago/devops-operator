/**
 * dop under another user than the person (docs/cli-credentials.md §dop under a separate user or in podman): a real
 * serve with NO host helper (it runs "as a service account"), a second user simulated by a FAKE home folder with
 * FAKE gh, glab and git (core/test/cli-creds-fixture.ts) and its own uid; `dop connect` and `dop helper` run as
 * that person. Said plainly on the card; by reference through the helper's socket (round trip, each request
 * audited, only what was shared); helper offline on Health; Store a copy; a 401 makes the "run dop connect again"
 * card, and dop connect again renews the copy. Never as root; no secret in an answer, the log or dop's data folder.
 */
import { chownSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { stepAt, totp, type ReachFetch } from '@devops-operator/core';
import { serve } from '../src/serve.js';
import { run } from '../src/main.js';
import { connect, helper, helperUnit } from '../src/connect-cmd.js';
import { helperSocketOverride, localUp } from '../src/local-kit.js';
import { CredStore } from '../src/tui/creds.js';
import { SECRET_VALUES, TREE } from '../../core/test/discover-fixture.js';
import { CLI_SECRET_VALUES, fakeCliHome } from '../../core/test/cli-creds-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const ALL = [...CLI_SECRET_VALUES, ...SECRET_VALUES];
const noSecret = (what: string, t: string) => { for (const s of ALL) expect(t.includes(s), `${what}: a secret leaked (${s.slice(0, 8)}…)`).toBe(false); };
const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((f) => { const p = join(dir, f); const s = statSync(p); return s.isDirectory() ? filesUnder(p) : s.isFile() ? [p] : []; });
/** The person: another uid than this process when it runs as root (CI containers), their own home folder. */
const PERSON_UID = process.getuid?.() === 0 ? 4242 : process.getuid?.() ?? 1000;

let bitbucketSays = 200;
const reachFetch = (seen: string[]): ReachFetch => async (url) => {
  seen.push(url);
  const ok = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({ ok: status < 300, status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => body });
  if (url === 'https://api.bitbucket.org/2.0/user') return ok({ username: 'anna-bb' }, bitbucketSays);
  if (url.startsWith('https://api.github.com/user/repos')) return ok([{ full_name: 'acme/infra', permissions: { push: true } }]);
  if (url.startsWith('https://api.github.com/user/orgs')) return ok([{ login: 'acme' }]);
  if (url.startsWith('https://api.github.com/user')) return ok({ login: 'anna-dev' }, 200, { 'x-oauth-scopes': 'repo' });
  return ok({}, 404);
};

async function world(o: { personSocket?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-connect-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme'];
  const out: string[] = [];
  expect(await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined })).toBe(0);
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const vars: Record<string, string> = { DOP_CLOUD_POLLER: 'off', DOP_SERVICE_USER: '1', ...(o.personSocket ? { DOP_PERSON_HELPER: `unix://${o.personSocket}` } : {}) };
  Object.assign(process.env, vars);
  const ac = new AbortController();
  let done!: Promise<number>;
  const logs: string[] = [];
  const seen: string[] = [];
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...common, '--store-key', join(dir, 'k'), '--model', 'none'], { out: (s) => logs.push(s), err: (s) => logs.push(s) }, { signal: ac.signal, onListen: r, cloudFetch: offline, cliFetch: reachFetch(seen) }); });
  for (const k of Object.keys(vars)) delete process.env[k];
  const url = `http://127.0.0.1:${port}`;
  const r = await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(secret, stepAt(Date.now())) }) });
  expect(r.status).toBe(200);
  const cookie = (r.headers.get('set-cookie') ?? '').split(';')[0]!;
  const bodies: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const x = await fetch(`${url}${path}`, { method, headers: { 'X-DOP': '1', 'Content-Type': 'application/json', Cookie: cookie }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const t = await x.text();
    bodies.push(t);
    return { status: x.status, j: JSON.parse(t) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  // `dop login` as the person: their terminal's session (a stand-in: the calls go with the code-signed-in cookie)
  const creds = new CredStore({ dir: join(dir, 'client'), keychain: null });
  creds.save({ url, name: 'anna', device: 'laptop', session: 's', access: 'dopd_x', refresh: 'dopr_x', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 }, 'here');
  const wire: string[] = [];
  const asPerson = (async (input: string | URL | Request, init?: RequestInit) => {
    const h = { ...(init?.headers as Record<string, string>) };
    expect(h.Authorization).toBe('Bearer dopd_x');
    delete h.Authorization;
    wire.push(String(init?.body ?? ''));
    return fetch(input, { ...init, headers: { ...h, Cookie: cookie, 'X-DOP': '1' } });
  }) as typeof fetch;
  return { dir, url, logs, call, bodies, creds, asPerson, wire, stop: async () => { ac.abort(); await done; } };
}

function person(root: string) {
  const fx = fakeCliHome(root);
  if (process.getuid?.() === 0) chownSync(fx.home, PERSON_UID, PERSON_UID);
  return fx;
}
const io = () => { const out: string[] = [], err: string[] = []; return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } }; };

describe('dop runs as another user: dop connect and dop helper', () => {
  it('no helper at all: the card says who dop runs as and to run dop connect; nothing is read', async () => {
    const w = await world();
    try {
      const v = (await w.call('GET', '/api/cli-creds')).j;
      expect(v.helper).toBe(false);
      expect(v.runAs.service).toBe(true);
      expect(v.note).toMatch(/^dop runs as user \S+.*; your gh, git, glab and ~\/\.netrc sign-ins are in your own account, which dop does not read: run dop connect in your own terminal, as yourself/);
      expect((await w.call('POST', '/api/cli-creds/scan', {})).status).toBe(404);
    } finally { await w.stop(); }
  }, 60_000);

  it('by reference through the helper: shared ones only, each request audited, helper offline on Health', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-person-'));
    const fx = person(root);
    const share = join(root, 'share');
    mkdirSync(share, { mode: 0o770 });
    const sock = join(share, 'anna.sock');
    const w = await world({ personSocket: sock });
    const ac = new AbortController();
    let helperDone: Promise<number> | undefined;
    try {
      // dop sees that a helper is configured and that it is offline: said on the card, scan refused
      let v = (await w.call('GET', '/api/cli-creds?fresh=1')).j;
      expect(v.personHelper).toMatchObject({ configured: true, online: false });
      expect(v.note).toMatch(/your sign-ins come from your own helper, and it is offline/);
      // as root: refused, before anything is read
      const root0 = io();
      expect(await connect(['--yes'], root0.io, { uid: 0, home: fx.home, path: fx.path, creds: w.creds, fetch: w.asPerson })).toBe(2);
      expect(root0.err[0]).toMatch(/not as root \(and not with sudo\)/);
      expect(await helper(['--socket', sock], io().io, { uid: 0, home: fx.home })).toBe(2);

      // the person starts their helper, then connects gh by reference
      const h = io();
      await new Promise<void>((r) => { helperDone = helper(['--socket', sock], h.io, { uid: PERSON_UID, home: fx.home, path: fx.path, signal: ac.signal, onListen: () => r() }); });
      expect(h.out[0]).toMatch(/listening on .*anna\.sock \(only you: give --group for dop's user\); answers for 0 shared sign-ins/);
      expect(statSync(sock).mode & 0o777).toBe(0o600);
      const c = io();
      expect(await connect(['--reference', '--only', 'gh:github.com:anna-dev'], c.io, { uid: PERSON_UID, home: fx.home, path: fx.path, creds: w.creds, fetch: w.asPerson })).toBe(0);
      expect(c.out.join('\n')).toMatch(/\[x\] +1 +GitHub/);
      expect(c.out.join('\n')).toMatch(/connected github-anna-dev by reference/);
      const shared = JSON.parse(readFileSync(join(fx.home, '.config/dop/helper.json'), 'utf8'));
      expect(shared.shared).toEqual([expect.objectContaining({ source: { cli: 'gh', host: 'github.com', account: 'anna-dev' }, type: 'github-token' })]);
      v = (await w.call('GET', '/api/cli-creds?fresh=1')).j;
      expect(v.personHelper).toMatchObject({ configured: true, online: true, shared: 1 });
      expect(v.note).toBeUndefined();
      expect(v.items.map((x: any) => x.id)).toEqual(['gh:github.com:anna-dev']); // only what was shared
      expect((await w.call('GET', '/api/cli-creds/states')).j['github-anna-dev']).toMatchObject({ source: 'gh · github.com · anna-dev', reference: true, write: 0 });
      // at use time: the value through the helper's socket (round trip), audited there
      expect((await w.call('GET', '/api/cli-creds/reach?credential=github-anna-dev&fresh=1')).j).toMatchObject({ service: 'GitHub', account: 'anna-dev' });
      const audit = readFileSync(join(fx.home, '.local/state/dop/helper-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      expect(audit.map((x) => `${x.call} ${x.source ?? ''} ${x.ok}`)).toEqual(expect.arrayContaining(['cli-scan  true', 'secret gh · github.com · anna-dev true']));
      noSecret('the helper audit', JSON.stringify(audit));
      noSecret('the helper log', h.out.join('\n'));

      // the helper stops: "helper offline" on the credential and in the credential checks
      ac.abort();
      await helperDone;
      helperDone = undefined;
      v = (await w.call('GET', '/api/cli-creds?fresh=1')).j;
      expect(v.personHelper.online).toBe(false);
      expect((await w.call('GET', '/api/cli-creds/states')).j['github-anna-dev'].offline).toMatch(/^helper offline/);
      const checks = (await w.call('GET', '/api/credentials')).j as any[];
      expect(checks.find((x) => x.credential === 'github-anna-dev')).toMatchObject({ ok: false, error: expect.stringMatching(/^helper offline → gh · github\.com · anna-dev unavailable/), fix: expect.stringMatching(/dop helper/) });

      for (const b of w.bodies) noSecret('an answer', b);
      noSecret('the wire to dop (by reference: no value)', w.wire.join('\n'));
      noSecret('the log', w.logs.join('\n'));
      for (const f of filesUnder(join(w.dir, 'data'))) noSecret(f, readFileSync(f).toString('latin1'));
    } finally { ac.abort(); await helperDone; await w.stop(); }
  }, 90_000);

  it('Store a copy: no helper reachable, the person says yes; a 401 asks for dop connect again, which renews it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-person-'));
    const fx = person(root);
    const w = await world();
    try {
      const say = io();
      // no terminal and no --copy: nothing is shared
      expect(await connect(['--only', 'git-credential:bitbucket.org:anna-bb'], say.io, { uid: PERSON_UID, home: fx.home, path: fx.path, creds: w.creds, fetch: w.asPerson })).toBe(1);
      expect(say.out.join('\n')).toMatch(/cannot reach a helper of yours \(dop runs as user \S+/);
      // asked, the person says yes
      const c = io();
      const asked: string[] = [];
      expect(await connect([], c.io, { uid: PERSON_UID, home: fx.home, path: fx.path, creds: w.creds, fetch: w.asPerson, ask: async (q) => { asked.push(q); return asked.length === 1 ? '4' : 'y'; } })).toBe(0);
      expect(asked[1]).toMatch(/Store a copy of each in dop instead/);
      expect(c.out.join('\n')).toMatch(/stored a copy as bitbucket-anna-bb \(encrypted in dop/);
      let st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['bitbucket-anna-bb']).toMatchObject({ reference: false, copiedFrom: 'git credential · bitbucket.org', expires: '2030-01-01T00:00:00.000Z' });
      expect((await w.call('POST', '/api/cli-creds/verify', {})).j.stale).toEqual([]);
      // Bitbucket says 401: the stored copy no longer works
      bitbucketSays = 401;
      expect((await w.call('POST', '/api/cli-creds/verify', {})).j.stale).toEqual(['bitbucket-anna-bb']);
      const card = (await w.call('GET', '/api/inbox')).j.cliCreds;
      expect(card).toEqual([expect.objectContaining({ stale: true, credential: 'bitbucket-anna-bb', service: 'Bitbucket', fix: expect.stringMatching(/run dop connect again/) })]);
      const checks = (await w.call('GET', '/api/credentials')).j as any[];
      expect(checks.find((x) => x.credential === 'bitbucket-anna-bb')).toMatchObject({ ok: false, error: expect.stringMatching(/^sign-in no longer works: Bitbucket answered 401/) });
      // dop connect again: the same credential, a new value, not stale any more
      bitbucketSays = 200;
      const again = io();
      expect(await connect(['--copy', '--only', 'git-credential:bitbucket.org:anna-bb'], again.io, { uid: PERSON_UID, home: fx.home, path: fx.path, creds: w.creds, fetch: w.asPerson })).toBe(0);
      expect(again.out.join('\n')).toMatch(/renewed the stored copy of bitbucket-anna-bb/);
      expect((await w.call('GET', '/api/inbox')).j.cliCreds).toEqual([]);
      st = (await w.call('GET', '/api/cli-creds/states')).j;
      expect(st['bitbucket-anna-bb'].stale).toBeUndefined();
      for (const b of w.bodies) noSecret('an answer', b);
      noSecret('the log', w.logs.join('\n'));
      for (const f of filesUnder(join(w.dir, 'data'))) noSecret(f, readFileSync(f).toString('latin1'));
    } finally { bitbucketSays = 200; await w.stop(); }
  }, 90_000);

  it('dop helper --install: a systemd --user unit or a launchd agent; local up --helper-socket for Podman', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-person-'));
    const fx = person(root);
    const ran: string[][] = [];
    const o = io();
    expect(await helper(['--install', '--socket', '/srv/dop-helper/anna.sock', '--group', 'dop'], o.io, { uid: PERSON_UID, home: fx.home, platform: 'linux', self: ['/usr/bin/node', '/opt/dop/main.js'], run: (a) => { ran.push(a); return { code: 0, err: '' }; } })).toBe(0);
    const unit = readFileSync(join(fx.home, '.config/systemd/user/dop-helper.service'), 'utf8');
    expect(unit).toMatch(/^ExecStart=\/usr\/bin\/node \/opt\/dop\/main\.js helper --socket \/srv\/dop-helper\/anna\.sock --group dop$/m);
    expect(ran).toEqual([['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'dop-helper.service']]);
    expect(helperUnit({ self: ['/usr/local/bin/dop'], socket: '/Users/Shared/dop/anna.sock', platform: 'darwin' }).text).toMatch(/<string>\/usr\/local\/bin\/dop<\/string><string>helper<\/string><string>--socket<\/string>/);
    expect(await helper(['--uninstall'], o.io, { uid: PERSON_UID, home: fx.home, platform: 'linux', run: (a) => { ran.push(a); return { code: 0, err: '' }; } })).toBe(0);
    expect(existsSync(join(fx.home, '.config/systemd/user/dop-helper.service'))).toBe(false);
    // the compose override: only the socket's folder, the group (Docker) or keep-groups and :z (Podman)
    const podman = helperSocketOverride({ socket: '/srv/dop-helper/anna.sock', gid: 991, at: '2026-12-28', engine: { name: 'podman', rootless: true } });
    expect(podman).toContain('DOP_PERSON_HELPER: "unix:///run/dop-person/anna.sock"');
    expect(podman).toContain('- "/srv/dop-helper:/run/dop-person:z"');
    expect(podman).toContain('run.oci.keep_original_groups: "1"');
    expect(helperSocketOverride({ socket: '/srv/dop-helper/anna.sock', gid: 991, at: '2026-12-28' })).toContain('group_add: ["991"]');
    const dry = io();
    const env = { DOP_LOCAL_DIR: join(root, 'local'), DOP_CONTAINER_ENGINE: 'podman' };
    expect(await localUp(['--dry-run', '--release', '--helper-socket', '/srv/dop-helper/anna.sock'], { io: dry.io, env, home: fx.home, cwd: root, uid: 1001, gid: 1001, platform: 'linux' })).toBe(0);
    expect(dry.out.join('\n')).toMatch(/compose\.helper\.yaml\n# made by `dop local up --helper-socket`/);
    // the docs show the same for Podman by hand
    const doc = readFileSync(join(import.meta.dirname, '../../../docs/cli-credentials.md'), 'utf8');
    expect(doc).toContain('-v /srv/dop-helper:/run/dop-person:z');
    expect(doc).toContain('--group-add keep-groups');
    expect(doc).toContain('--userns=keep-id');
  });
});
