/**
 * Credentials from local CLIs (docs/cli-credentials.md) with FAKE gh, glab and git (cli-creds-fixture.ts) in a FAKE
 * home folder: the scan keeps metadata only (no token, no password in anything it returns), respects a keychain that
 * said no, follows a token the CLI rotated, says "source gone" when a sign-in is removed, lists what a credential
 * reaches with GET calls only, and keeps a credential by reference read-only in git until repositories are listed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogueFromDocs } from './cli-creds-catalogue.js';
import { SqliteStateStore } from '@devops-operator/state';
import { Broker, bitbucketToken, githubToken, gitHttps, makeRedactor } from '../src/index.js';
import {
  SourceGoneError, SourceUnreachableError, credentialReach, describeSource, parseCredentialFill, parseGhStatus, parseGlabStatus, parseNetrc, pushGuard, remoteHost,
  scanCliSignIns, sourceSecret, cliExec, type CliScan, type ReachFetch,
} from '../src/cli-creds.js';
import { LocalHostHelper, helperExec, hostHelperServer, personHelperClient } from '../src/host-helper.js';
import { PersonHelper, readHelperConfig, writeShared } from '../src/person-helper.js';
import { credentialCheck, homeOwnerProblem, sameSource } from '../src/cli-creds.js';
import { mountPlan } from '../src/discover-paths.js';
import { HOME, SECRET_VALUES } from './discover-fixture.js';
import { CLI_SECRETS, CLI_SECRET_VALUES, fakeCliHome } from './cli-creds-fixture.js';

let root: string;
let fx: ReturnType<typeof fakeCliHome>;
let scan: CliScan;
const layout = () => ({ root, home: HOME });
const ropts = () => ({ layout: layout(), exec: cliExec, path: fx.path, timeoutMs: 10_000 });
const noSecret = (x: unknown) => { const t = JSON.stringify(x); for (const s of [...CLI_SECRET_VALUES, ...SECRET_VALUES]) expect(t, `a secret leaked: ${s.slice(0, 8)}…`).not.toContain(s); };
const calls = () => (existsSync(join(fx.home, '.calls')) ? readFileSync(join(fx.home, '.calls'), 'utf8') : '');

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'dop-cli-creds-'));
  fx = fakeCliHome(root);
  scan = await scanCliSignIns({ layout: layout(), path: fx.path, now: 1_800_000_000_000 });
});

describe('the parsers', () => {
  it('gh auth status: the JSON of gh 2.61+, the text of newer and older gh, a failed account', () => {
    expect(parseGhStatus('{"hosts":{"github.com":[{"state":"success","active":true,"login":"a","tokenSource":"keyring","scopes":"repo, workflow"}]}}')).toEqual([{ host: 'github.com', login: 'a', active: true, tokenSource: 'keyring', scopes: ['repo', 'workflow'], ok: true }]);
    const text = 'github.com\n  ✓ Logged in to github.com account anna (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************************************\n  - Token scopes: \'gist\', \'read:org\', \'repo\'\n\n  X Failed to log in to github.com account old (keyring)\n  - The token in keyring is invalid.\n';
    expect(parseGhStatus(text)).toEqual([
      { host: 'github.com', login: 'anna', active: true, scopes: ['gist', 'read:org', 'repo'], ok: true, tokenSource: 'keyring' },
      expect.objectContaining({ host: 'github.com', login: 'old', ok: false }),
    ]);
    expect(parseGhStatus('', 'ghe.example.com\n  ✓ Logged in to ghe.example.com as bob (/home/bob/.config/gh/hosts.yml)\n  ✓ Token: *******************\n')).toEqual([{ host: 'ghe.example.com', login: 'bob', active: true, scopes: [], ok: true, tokenSource: 'oauth_token' }]);
  });

  it('glab auth status, .netrc, remote URLs, git credential fill (the password is dropped)', () => {
    expect(parseGlabStatus('gitlab.com\n  ✓ Logged in to gitlab.com as anna (/x/config.yml)\n  ✓ Token: ****\ngit.corp.example\n  x git.corp.example: api call failed: 401 Unauthorized\n')).toEqual([
      { host: 'gitlab.com', user: 'anna', ok: true }, expect.objectContaining({ host: 'git.corp.example', ok: false })]);
    expect(parseNetrc('machine a.example login u password p1\n# x\nmachine b.example\n  login v\ndefault login anon password z\nmacdef init\nfoo\n')).toEqual([
      { machine: 'a.example', login: 'u', hasPassword: true }, { machine: 'b.example', login: 'v', hasPassword: false }]);
    expect(parseNetrc('machine a.example login u password p1', true)[0]!.password).toBe('p1');
    expect(remoteHost('https://u@bitbucket.org/acme/shop.git')).toEqual({ host: 'bitbucket.org', path: 'acme/shop' });
    expect(remoteHost('git@git.acme.example:ops/tools.git')).toEqual({ host: 'git.acme.example', path: 'ops/tools' });
    expect(remoteHost('ssh://git@code.acme.example:7999/plat/infra.git')).toEqual({ host: 'code.acme.example', path: 'plat/infra' });
    expect(remoteHost('https://git.example.com:8443/a/b')).toEqual({ host: 'git.example.com:8443', path: 'a/b' });
    expect(remoteHost('/srv/repos/x.git')).toBeUndefined();
    const f = parseCredentialFill('protocol=https\nhost=h\nusername=u\npassword=very-secret-value\npassword_expiry_utc=1893456000\n');
    expect(f).toEqual({ username: 'u', hasPassword: true, expires: '2030-01-01T00:00:00.000Z' });
    expect(JSON.stringify(f)).not.toContain('very-secret-value');
  });
});

describe('the scan at start: metadata only, never a prompt', () => {
  const item = (id: string) => { const i = scan.items.find((x) => x.id === id); if (!i) throw new Error(`no ${id}: ${scan.items.map((x) => x.id).join(', ')}`); return i; };

  it('gh, glab, git\'s helper for Bitbucket and the remotes\' hosts, ~/.netrc, kubectl, AWS and Docker', () => {
    expect(item('gh:github.com:anna-dev')).toMatchObject({ service: 'GitHub', scopes: ['repo', 'workflow', 'read:org'], stored: 'the system keychain', checked: true,
      credential: { kind: 'Credential', metadata: { name: 'github-anna-dev' }, spec: { type: 'github-token', source: { cli: 'gh', host: 'github.com', account: 'anna-dev' } } } });
    expect(item('gh:github.acme.example:anna').credential).toMatchObject({ spec: { type: 'git-https', source: { cli: 'gh', host: 'github.acme.example', account: 'anna' } } });
    expect(item('glab:gitlab.com:anna').credential).toMatchObject({ metadata: { name: 'gitlab-anna' }, spec: { type: 'git-https', source: { cli: 'glab', host: 'gitlab.com', account: 'anna' } } });
    expect(item('git-credential:bitbucket.org:anna-bb')).toMatchObject({ service: 'Bitbucket', workspace: 'acme', expires: '2030-01-01T00:00:00.000Z', stored: 'git\'s credential helper osxkeychain',
      credential: { metadata: { name: 'bitbucket-anna-bb' }, spec: { type: 'bitbucket-token', source: { 'git-credential': 'bitbucket.org' } } } });
    expect(item('netrc:git.internal.example:ci-bot').credential).toMatchObject({ spec: { type: 'git-https', source: { netrc: 'git.internal.example' } } });
    expect(scan.items.some((x) => x.id.startsWith('netrc:api.example.org'))).toBe(false); // no password: nothing to connect
    expect(item('kubeconfig:staging')).toMatchObject({ checked: true, credential: { spec: { type: 'host-config', fromHostConfig: { tool: 'kubectl', context: 'staging' } } } });
    expect(item('kubeconfig:prod-admin')).toMatchObject({ admin: true, checked: false });
    expect(item('docker-config:registry.acme.example')).toMatchObject({ checked: false, cannot: expect.stringMatching(/never used/) });
    expect(scan.items.some((x) => x.via === 'aws-config')).toBe(true);
    // github.com is gh's: git's helper is not asked for it; the ssh remote's host is asked, has nothing
    expect(calls()).toMatch(/git credential fill bitbucket\.org/);
    expect(calls()).toMatch(/git credential fill code\.acme\.example/);
    expect(calls()).not.toMatch(/git credential fill github\.com/);
  });

  it('no token or password in the scan, and none in the arguments of a call', () => {
    noSecret(scan);
    noSecret(calls());
  });

  it('a keychain that said no is remembered; the next scan at start does not ask it, Scan again does', async () => {
    expect(scan.denied).toEqual(['git-credential:git.acme.example']);
    writeFileSync(join(fx.home, '.calls'), '');
    const again = await scanCliSignIns({ layout: layout(), path: fx.path, skip: scan.denied });
    expect(again.passed).toEqual(['git-credential:git.acme.example']);
    expect(calls()).not.toMatch(/git credential fill git\.acme\.example/);
    const forced = await scanCliSignIns({ layout: layout(), path: fx.path, skip: [] });
    expect(forced.denied).toEqual(['git-credential:git.acme.example']);
    // gh's keychain said no: no account, the source is denied
    writeFileSync(join(fx.home, '.fake/gh-deny'), '');
    try { const d = await scanCliSignIns({ layout: layout(), path: fx.path, skip: [] }); expect(d.denied).toContain('gh'); expect(d.items.some((x) => x.via === 'gh')).toBe(false); } finally { rmSync(join(fx.home, '.fake/gh-deny')); }
  });

  it('a CLI that does not answer in time is skipped, not waited for', async () => {
    const slow = await scanCliSignIns({ layout: layout(), path: fx.path, timeoutMs: 10_000, exec: async (argv) => (argv[0] === 'gh' ? { code: 124, stdout: '', stderr: 'gh: no answer within 10 s', timedOut: true } : { code: 127, stdout: '', stderr: '' }) });
    expect(slow.skipped).toEqual([{ what: 'gh', why: 'gh: no answer within 10 s' }]);
    const real = await cliExec(['/bin/sh', '-c', 'sleep 5'], { env: { PATH: '/usr/bin:/bin' }, timeoutMs: 200 });
    expect(real).toMatchObject({ code: 124, timedOut: true });
  });

  it('the mounts of up --discover add ~/.netrc and the .git/config of the checkouts, nothing else of them', () => {
    const m = mountPlan(layout(), { platform: 'linux' }).map((x) => x.host);
    expect(m).toEqual(expect.arrayContaining([`${HOME}/.netrc`, `${HOME}/src/shop/.git/config`, `${HOME}/src/tools/.git/config`, `${HOME}/work/acme/infra/.git/config`]));
    expect(m.some((x) => x.endsWith('/src/shop') || x.endsWith('/.git'))).toBe(false);
  });
});

describe('at use time: the value of a reference', () => {
  it('gh: the token gh gives now, so a rotated token is the one used; signed out is source gone', async () => {
    expect(await sourceSecret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token', ropts())).toEqual({ value: CLI_SECRETS.ghToken });
    writeFileSync(join(fx.home, '.fake/gh-token'), `${CLI_SECRETS.ghToken2}\n`);
    expect((await sourceSecret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token', ropts())).value).toBe(CLI_SECRETS.ghToken2);
    expect(JSON.parse((await sourceSecret({ cli: 'gh', host: 'github.acme.example', account: 'anna' }, 'git-https', ropts())).value)).toEqual({ host: 'github.acme.example', username: 'anna', token: CLI_SECRETS.ghEnterprise });
    writeFileSync(join(fx.home, '.fake/gh-gone'), '');
    try {
      await expect(sourceSecret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token', ropts())).rejects.toThrow(SourceGoneError);
      await expect(sourceSecret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token', ropts())).rejects.toThrow(/^source gone: gh is not signed in to github\.com as anna-dev/);
    } finally { rmSync(join(fx.home, '.fake/gh-gone')); writeFileSync(join(fx.home, '.fake/gh-token'), `${CLI_SECRETS.ghToken}\n`); }
  });

  it('git\'s helper and ~/.netrc in the form of each type; glab; a CLI not installed is "not reachable here"', async () => {
    expect(JSON.parse((await sourceSecret({ 'git-credential': 'bitbucket.org' }, 'bitbucket-token', ropts())).value)).toEqual({ username: 'anna-bb', token: CLI_SECRETS.bbPassword });
    expect((await sourceSecret({ 'git-credential': 'bitbucket.org' }, 'bitbucket-token', ropts())).expiresAt).toBe(1893456000000);
    expect(JSON.parse((await sourceSecret({ netrc: 'git.internal.example' }, 'git-https', ropts())).value)).toEqual({ host: 'git.internal.example', username: 'ci-bot', token: CLI_SECRETS.netrcPassword });
    expect(JSON.parse((await sourceSecret({ cli: 'glab', host: 'gitlab.com', account: 'anna' }, 'git-https', ropts())).value)).toEqual({ host: 'gitlab.com', username: 'anna', token: CLI_SECRETS.glabToken });
    await expect(sourceSecret({ netrc: 'gone.example' }, 'git-https', ropts())).rejects.toThrow(/^source gone: ~\/\.netrc has no machine gone\.example/);
    await expect(sourceSecret({ 'git-credential': 'nothing.example' }, 'git-https', ropts())).rejects.toThrow(SourceGoneError);
    await expect(sourceSecret({ cli: 'gh' }, 'github-token', { ...ropts(), path: '/nonexistent' })).rejects.toThrow(SourceUnreachableError);
    expect(describeSource({ cli: 'gh', host: 'github.com', account: 'a' })).toBe('gh · github.com · a');
    expect(describeSource({ 'git-credential': 'bitbucket.org' })).toBe('git credential · bitbucket.org');
  });

  it('the host helper serves the scan and the value; its errors keep the words, never a value', async () => {
    const h = new LocalHostHelper({ layout: layout(), exec: helperExec, path: fx.path });
    const s = await h.cliScan({ skip: ['git-credential:git.acme.example'] });
    expect(s.passed).toEqual(['git-credential:git.acme.example']);
    expect((await h.secret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token')).value).toBe(CLI_SECRETS.ghToken);
    await expect(h.secret({ netrc: 'gone.example' }, 'git-https')).rejects.toMatchObject({ code: 'failed', message: expect.stringMatching(/^source gone/) });
  });
});

describe('the broker and the minters', () => {
  const catalogue = () => loadCatalogueFromDocs([
    { kind: 'Credential', metadata: { name: 'gh-ref', workspace: 'acme' }, spec: { type: 'github-token', source: { cli: 'gh', host: 'github.com', account: 'anna-dev' } } },
    { kind: 'Credential', metadata: { name: 'bb-ref', workspace: 'acme' }, spec: { type: 'bitbucket-token', source: { 'git-credential': 'bitbucket.org' }, writeRepositories: ['acme/shop'] } },
    { kind: 'Credential', metadata: { name: 'gh-stored', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'gh' } } },
  ]);

  it('validation: one way per source, the types a reference may give to, write only for a reference', () => {
    const bad = loadCatalogueFromDocs([
      { kind: 'Credential', metadata: { name: 'two', workspace: 'acme' }, spec: { type: 'github-token', source: { cli: 'gh', store: 'x' } } },
      { kind: 'Credential', metadata: { name: 'glab-gh', workspace: 'acme' }, spec: { type: 'github-token', source: { cli: 'glab' } } },
      { kind: 'Credential', metadata: { name: 'aws-cli', workspace: 'acme' }, spec: { type: 'aws-sts', roleArn: 'arn:aws:iam::111111111111:role/x', source: { netrc: 'x.example' } } },
      { kind: 'Credential', metadata: { name: 'bb-other', workspace: 'acme' }, spec: { type: 'bitbucket-token', source: { netrc: 'bb.corp.example' } } },
      { kind: 'Credential', metadata: { name: 'w-stored', workspace: 'acme' }, spec: { type: 'github-token', source: { store: 'x' }, writeRepositories: ['a/b'] } },
      { kind: 'Credential', metadata: { name: 'host-no-cli', workspace: 'acme' }, spec: { type: 'git-https', source: { netrc: 'x.example', host: 'x.example' } } },
    ]);
    const err = (n: string) => bad.invalid.find((x) => x.name === n)?.errors.join('; ') ?? '';
    expect(err('two')).toMatch(/one of keychain, store, cli, git-credential, netrc or file/);
    expect(err('glab-gh')).toMatch(/glab signs in to GitLab/);
    expect(err('aws-cli')).toMatch(/cannot come from netrc/);
    expect(err('bb-other')).toMatch(/for bitbucket\.org/);
    expect(err('w-stored')).toMatch(/writeRepositories: only for type gitea-token, or a git credential by reference/);
    expect(err('host-no-cli')).toMatch(/host and account are only for cli/);
    expect(catalogue().invalid.filter((x) => ['gh-ref', 'bb-ref', 'gh-stored'].includes(x.name))).toEqual([]);
  });

  it('mints from the source at use time; read-only in git unless listed; no host helper is "not reachable here"', async () => {
    const store = new SqliteStateStore(':memory:');
    const redact = makeRedactor();
    const got: string[] = [];
    const broker = new Broker({ store, catalogue: catalogue(), workspace: 'acme', redact, minters: [githubToken(), bitbucketToken(), gitHttps()],
      sourceSecret: async (src, type) => { got.push(`${describeSource(src)} ${type}`); return sourceSecret(src, type, ropts()); } });
    const p = await broker.probe('gh-ref');
    expect(p).toMatchObject({ ok: true, checked: 'mint' });
    expect(got).toEqual(['gh · github.com · anna-dev github-token']);
    expect(redact(`x ${CLI_SECRETS.ghToken} y`)).not.toContain(CLI_SECRETS.ghToken);
    const pb = await broker.probe('bb-ref');
    expect(pb.ok).toBe(true);
    const none = new Broker({ store, catalogue: catalogue(), workspace: 'acme', redact, minters: [githubToken()] });
    expect(await none.probe('gh-ref')).toMatchObject({ ok: false, error: expect.stringMatching(/^source not reachable here: gh · github\.com · anna-dev/) });
    // gone on the machine: the probe says so
    writeFileSync(join(fx.home, '.fake/gh-gone'), '');
    try { expect(await broker.probe('gh-ref')).toMatchObject({ ok: false, error: expect.stringMatching(/^source gone/) }); } finally { rmSync(join(fx.home, '.fake/gh-gone')); }
    noSecret(store.auditOf(['cred.probe', 'cred.minted', 'cred.failed']));
  });

  it('pushInsteadOf: every push refused except to the listed repositories, fetch untouched', async () => {
    expect(pushGuard('bitbucket.org', ['acme/shop'])).toEqual([
      ['url.dop-read-only://bitbucket.org/.pushinsteadof', 'https://bitbucket.org/'],
      ['url.https://bitbucket.org/acme/shop.git.pushinsteadof', 'https://bitbucket.org/acme/shop.git'],
      ['url.https://bitbucket.org/acme/shop/.pushinsteadof', 'https://bitbucket.org/acme/shop/'],
    ]);
    const ctx = (spec: Record<string, unknown>) => ({ task: 't', workspace: 'acme', name: 'n', spec: spec as never, now: () => 0, dependency: async () => { throw new Error('none'); }, root: async () => CLI_SECRETS.ghToken });
    const ref = await githubToken().mint(ctx({ type: 'github-token', source: { cli: 'gh' } }));
    expect(ref.env).toMatchObject({ GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'url.dop-read-only://github.com/.pushinsteadof', GIT_CONFIG_VALUE_1: 'https://github.com/' });
    const stored = await githubToken().mint(ctx({ type: 'github-token', source: { store: 'x' } }));
    expect(stored.env!.GIT_CONFIG_COUNT).toBe('1');
    const bb = await bitbucketToken().mint({ ...ctx({ type: 'bitbucket-token', source: { 'git-credential': 'bitbucket.org' }, writeRepositories: ['acme/shop'] }), root: async () => JSON.stringify({ username: 'anna-bb', token: CLI_SECRETS.bbPassword }) });
    expect(bb.env!.GIT_CONFIG_COUNT).toBe('4');
    expect(bb.files!['git/credentials']).toBe(`https://anna-bb:${CLI_SECRETS.bbPassword}@bitbucket.org\n`);
    expect(bb.files!['bitbucket/curlrc']).toBe(`user = "anna-bb:${CLI_SECRETS.bbPassword}"\n`);
  });
});

describe('what a credential reaches: GET calls only', () => {
  const answers = (map: Record<string, { status?: number; body: unknown; headers?: Record<string, string> }>) => {
    const seen: { url: string; method: string; auth: string }[] = [];
    const f: ReachFetch = async (url, init) => {
      seen.push({ url, method: 'GET', auth: init.headers.Authorization ?? '' });
      const a = Object.entries(map).find(([k]) => url.startsWith(k))?.[1];
      const status = a ? a.status ?? 200 : 404;
      return { ok: status < 300, status, headers: { get: (n: string) => a?.headers?.[n.toLowerCase()] ?? null }, json: async () => a?.body };
    };
    return { f, seen };
  };

  it('GitHub: the account, scopes, expiry, repositories with what the token may do, organisations', async () => {
    const { f, seen } = answers({
      'https://api.github.com/user/repos': { body: [{ full_name: 'acme/infra', permissions: { admin: false, push: true } }, { full_name: 'acme/docs', permissions: { admin: false, push: false } }, { full_name: 'anna-dev/notes', permissions: { admin: true, push: true } }] },
      'https://api.github.com/user/orgs': { body: [{ login: 'acme' }] },
      'https://api.github.com/user': { body: { login: 'anna-dev' }, headers: { 'x-oauth-scopes': 'repo, workflow', 'github-authentication-token-expiration': '2027-03-01 10:00:00 UTC' } },
    });
    const r = await credentialReach('github-token', CLI_SECRETS.ghToken, { cli: 'gh', host: 'github.com' }, f, 5);
    expect(r).toEqual({ at: 5, service: 'GitHub', host: 'github.com', account: 'anna-dev', scopes: ['repo', 'workflow'], expires: '2027-03-01T10:00:00.000Z', more: false, orgs: ['acme'],
      repos: [{ name: 'acme/docs', access: 'read' }, { name: 'acme/infra', access: 'write' }, { name: 'anna-dev/notes', access: 'admin' }] });
    expect(seen.every((x) => x.method === 'GET' && x.auth === `Bearer ${CLI_SECRETS.ghToken}`)).toBe(true);
    noSecret(r);
  });

  it('Bitbucket with an app password (Basic), GitLab, and a host dop cannot list', async () => {
    const { f, seen } = answers({
      'https://api.bitbucket.org/2.0/user/permissions/repositories': { body: { values: [{ permission: 'write', repository: { full_name: 'acme/shop' } }, { permission: 'read', repository: { full_name: 'acme/site' } }] } },
      'https://api.bitbucket.org/2.0/user/permissions/workspaces': { body: { values: [{ workspace: { slug: 'acme' } }] } },
    });
    const r = await credentialReach('bitbucket-token', JSON.stringify({ username: 'anna-bb', token: CLI_SECRETS.bbPassword }), { 'git-credential': 'bitbucket.org' }, f, 1);
    expect(r).toMatchObject({ service: 'Bitbucket', account: 'anna-bb', orgs: ['acme'], repos: [{ name: 'acme/shop', access: 'write' }, { name: 'acme/site', access: 'read' }] });
    expect(seen[0]!.auth).toBe(`Basic ${Buffer.from(`anna-bb:${CLI_SECRETS.bbPassword}`).toString('base64')}`);
    const gl = answers({
      'https://gitlab.com/api/v4/user': { body: { username: 'anna' } },
      'https://gitlab.com/api/v4/personal_access_tokens/self': { body: { scopes: ['read_api', 'write_repository'], expires_at: '2027-01-31' } },
      'https://gitlab.com/api/v4/projects': { body: [{ path_with_namespace: 'acme/platform/api', permissions: { project_access: { access_level: 30 }, group_access: null } }, { path_with_namespace: 'acme/wiki', permissions: { project_access: null, group_access: { access_level: 20 } } }] },
      'https://gitlab.com/api/v4/groups': { body: [{ full_path: 'acme' }, { full_path: 'acme/platform' }] },
    });
    const g = await credentialReach('git-https', JSON.stringify({ host: 'gitlab.com', username: 'anna', token: CLI_SECRETS.glabToken }), { cli: 'glab', host: 'gitlab.com' }, gl.f, 1);
    expect(g).toMatchObject({ service: 'GitLab', account: 'anna', scopes: ['read_api', 'write_repository'], orgs: ['acme', 'acme/platform'], repos: [{ name: 'acme/platform/api', access: 'write' }, { name: 'acme/wiki', access: 'read' }] });
    const none = answers({});
    const n = await credentialReach('git-https', JSON.stringify({ host: 'git.internal.example', username: 'ci-bot', token: CLI_SECRETS.netrcPassword }), { netrc: 'git.internal.example' }, none.f, 1);
    expect(n.note).toMatch(/cannot list the repositories of git\.internal\.example/);
    expect(none.seen.map((x) => new URL(x.url).pathname)).toEqual(['/api/v4/version', '/rest/api/1.0/application-properties', '/api/v1/version', '/api/v3/meta']);
  });
});

describe('dop under another user: never another user\'s home, the person\'s own helper', () => {
  it('a home folder of another uid is refused, even as root (a second user simulated by its uid)', async () => {
    const me = process.getuid!();
    expect(homeOwnerProblem(layout(), { uid: me })).toBeUndefined();
    expect(homeOwnerProblem(layout(), { uid: me + 4242 })).toMatch(/belongs to another user \(uid \d+\); dop runs as uid \d+ and never reads another user's home folder, even as root/);
    // the helper container (its user set by up --discover): only root is refused another owner's folder
    expect(homeOwnerProblem(layout(), { uid: me + 4242, mode: 'root' })).toBeUndefined();
    if (me !== 0) expect(homeOwnerProblem(layout(), { uid: 0, mode: 'root' })).toMatch(/even as root/);
    const other = new LocalHostHelper({ layout: layout(), exec: helperExec, path: fx.path, uid: me + 4242 });
    writeFileSync(join(fx.home, '.calls'), '');
    await expect(other.cliScan()).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/another user/) });
    await expect(other.secret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token')).rejects.toMatchObject({ code: 'refused' });
    expect(calls()).toBe(''); // no CLI was even asked
  });

  it('the person\'s helper over its socket: only what was shared, each call audited, never a value in the audit', async () => {
    const home = fx.home;
    expect(readHelperConfig(home).shared).toEqual([]);
    const sock = join(root, 'person.sock');
    const lines: string[] = [];
    const person = new PersonHelper({ inner: new LocalHostHelper({ layout: layout(), exec: helperExec, path: fx.path }), home, log: (x) => lines.push(x) });
    const server = hostHelperServer(person);
    await new Promise<void>((r) => server.listen(sock, () => r()));
    const client = personHelperClient(sock);
    try {
      expect(await client.hello()).toMatchObject({ person: true, shared: 0 });
      expect((await client.cliScan()).items).toEqual([]);
      await expect(client.secret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token')).rejects.toMatchObject({ code: 'refused', message: expect.stringMatching(/was not shared with dop: run dop connect/) });
      await expect(client.scan()).rejects.toMatchObject({ code: 'refused' });
      await expect(client.resolve({ tool: 'kubectl', context: 'staging' })).rejects.toMatchObject({ code: 'refused' });
      writeShared(home, [{ source: { cli: 'gh', host: 'github.com', account: 'anna-dev' }, type: 'github-token', at: 1 }], { socket: sock });
      expect(readHelperConfig(home)).toMatchObject({ socket: sock, shared: [{ type: 'github-token' }] });
      expect((await client.cliScan()).items.map((x) => x.id)).toEqual(['gh:github.com:anna-dev']);
      expect((await client.secret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'github-token')).value).toBe(CLI_SECRETS.ghToken);
      // shared as a github-token, not as anything else
      await expect(client.secret({ cli: 'gh', host: 'github.com', account: 'anna-dev' }, 'git-https')).rejects.toMatchObject({ code: 'refused' });
      const audit = readFileSync(join(home, '.local/state/dop/helper-audit.jsonl'), 'utf8');
      expect(audit.trim().split('\n').map((l) => JSON.parse(l)).map((x) => `${x.call}:${x.ok}`)).toEqual(['cli-scan:true', 'secret:false', 'cli-scan:true', 'secret:true', 'secret:false']);
      noSecret(audit);
      noSecret(lines);
      expect(sameSource({ cli: 'gh', host: 'github.com', account: 'a' }, { cli: 'gh', host: 'github.com', account: 'b' })).toBe(false);
      expect(sameSource({ netrc: 'x' }, { netrc: 'x' })).toBe(true);
    } finally { await new Promise((r) => server.close(r)); }
    // not running: "helper offline", in words a person understands
    await expect(client.secret({ cli: 'gh' }, 'github-token')).rejects.toMatchObject({ code: 'unavailable', message: expect.stringMatching(/^helper offline \((ENOENT|ECONNREFUSED)\): the dop helper of the person who connected this sign-in does not run/) });
    writeShared(home, [], { remove: [{ cli: 'gh', host: 'github.com', account: 'anna-dev' }] });
    expect(readHelperConfig(home).shared).toEqual([]);
  });

  it('a stored copy that a service refuses: 401/403 is "no longer works"; an unknown host is not judged', async () => {
    const f = (status: number): ReachFetch => async () => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => ({}) });
    expect(await credentialCheck('github-token', CLI_SECRETS.ghToken, undefined, f(401))).toEqual({ ok: false, status: 401, service: 'GitHub', known: true });
    expect(await credentialCheck('bitbucket-token', JSON.stringify({ username: 'u', token: 't' }), undefined, f(403))).toMatchObject({ ok: false, service: 'Bitbucket' });
    expect(await credentialCheck('github-token', CLI_SECRETS.ghToken, undefined, f(200))).toMatchObject({ ok: true, known: true });
    expect(await credentialCheck('git-https', JSON.stringify({ host: 'git.internal.example', username: 'u', token: 't' }), undefined, f(401))).toEqual({ ok: true, known: false });
  });
});
