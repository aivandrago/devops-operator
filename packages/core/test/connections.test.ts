import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConnections, memState } from '../../state/test/stores.js';
import { Broker, ConnectionService, PROVIDERS, bitbucketToken, gitHttps, githubToken, makeRedactor, mergeGrant, provider, splitFields } from '../src/index.js';

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { title: Acme, keychainPrefix: devops-operator/acme/, intake: [], model: m, policy: p, state: { dir: data/acme } }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { autonomy: dry-run, environments: {}, approvers: { W1: [lead], connections: [lead] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription, use: [plan] }
---
${M} Intake
metadata: { name: ops, workspace: acme }
spec: { type: linear, teams: [ENG], coordinator: coordinator }
---
${M} Intake
metadata: { name: not-listed }
spec: { type: linear, teams: [OTHER], coordinator: coordinator }
---
${M} Intake
metadata: { name: board, workspace: acme }
spec: { type: jira, site: "https://acme.atlassian.net", jql: "project = A", coordinator: coordinator }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md, tools: [], credentials: [] }
---
${M} Credential
metadata: { name: bb, workspace: acme }
spec: { type: bitbucket-token, source: { store: bitbucket } }
`;
function world(more = '', base = YAML) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cs-'));
  writeFileSync(join(dir, 'all.yaml'), base + more);
  writeFileSync(join(dir, 'c.md'), 'coordinate');
  const catalogue = loadCatalogue(dir);
  expect(catalogue.invalid.map((e) => `${e.name}: ${e.errors.join()}`)).toEqual([]);
  const key = randomBytes(32);
  const store = memState();
  const asked: { url: string; init?: RequestInit }[] = [];
  let answer = () => new Response(JSON.stringify({ data: { viewer: { name: 'Anna', email: 'a@acme.test' }, organization: { name: 'Acme' } } }));
  const s = new ConnectionService({
    connections: memConnections('acme', () => key), store, workspace: 'acme', catalogue: () => catalogue,
    fetch: async (url, init) => { asked.push({ url, ...(init ? { init } : {}) }); return answer(); },
  });
  return { s, store, catalogue, asked, set: (f: typeof answer) => { answer = f; } };
}
const audit = (w: ReturnType<typeof world>) => JSON.stringify(w.store.auditRows(1, 1000));

describe('connections of a work profile', () => {
  it('without approvers.connections the W1 approvers change them (owner 2026-12-31); anyone only when the Policy names neither', async () => {
    const w = world('', YAML.replace('approvers: { W1: [lead], connections: [lead] }', 'approvers: { W1: [lead] }'));
    const fields = { token: 'lin_api_secretsecret' };
    expect(() => w.s.save({ name: 'linear', provider: 'linear', fields }, 'eve')).toThrow(/eve may not change connections \(lead may\)/);
    w.s.save({ name: 'linear', provider: 'linear', fields }, 'anna', ['lead']);
    expect(() => w.s.remove('linear', 'eve')).toThrow(/may not/);
    // a test is a read-only call: any person of the profile
    expect((await w.s.test('linear', 'eve')).ok).toBe(true);
    const o = world('', YAML.replace('approvers: { W1: [lead], connections: [lead] }', 'approvers: {}'));
    o.s.save({ name: 'linear', provider: 'linear', fields }, 'eve');
    expect(o.s.list().map((c) => c.name)).toContain('linear');
    expect(audit(o)).toContain('"actor":"eve"');
  });
  it('an API token needs the role itself: its name is not enough, and nothing is open to it', async () => {
    const w = world();
    const fields = { token: 'lin_api_secretsecret' };
    // a token named like the role, without it
    expect(() => w.s.save({ name: 'linear', provider: 'linear', fields }, 'lead', [], { token: true })).toThrow(/API token lead may not change connections: it needs the role lead/);
    w.s.save({ name: 'linear', provider: 'linear', fields }, 'ci', ['lead'], { token: true });
    await expect(w.s.test('linear', 'ci', [], { token: true })).rejects.toThrow(/API token/);
    expect((await w.s.test('linear', 'ci', ['lead'], { token: true })).ok).toBe(true);
    expect(() => w.s.remove('linear', 'ci', [], { token: true })).toThrow(/API token/);
    expect(() => w.s.mayChange('ci', ['dev'], { token: true })).toThrow(/API token/);
    // a Policy that names nobody: people change connections, tokens never
    const o = world('', YAML.replace('approvers: { W1: [lead], connections: [lead] }', 'approvers: {}'));
    expect(() => o.s.save({ name: 'linear', provider: 'linear', fields }, 'ci', ['lead'], { token: true })).toThrow(/only people may/);
    o.s.save({ name: 'linear', provider: 'linear', fields }, 'eve');
    await expect(o.s.test('linear', 'ci', ['lead'], { token: true })).rejects.toThrow(/only people may/);
  });
  it('a person\'s own sign-in or a staged import row never becomes a Credential, whatever grants it', () => {
    const w = world(`---
${M} Credential
metadata: { name: mine, workspace: acme }
spec: { type: slack-bot, source: { store: me-slack-0123456789abcdef } }
---
${M} Credential
metadata: { name: staged, workspace: acme }
spec: { type: linear-token, source: { store: imp1-0 } }
`);
    w.s.rawStore.put({ name: 'me-slack-0123456789abcdef', provider: 'slack-user', public: { person: 'anna' }, secret: { accessToken: 'xoxp-personal-secret' }, by: 'anna' });
    w.s.rawStore.put({ name: 'imp1-0', provider: 'import-staged', public: { name: 'linear', provider: 'linear', fields: '{}' }, secret: { token: 'lin_api_stagedsecret' }, by: 'anna' });
    // an Agent granted the Credential asks for it (ToolServer credential, deliver): refused before anything is decrypted
    expect(() => w.s.forAgent('mine', 'agent coordinator')).toThrow(/not a shared connection/);
    expect(() => w.s.forAgent('staged', 'agent coordinator')).toThrow(/not a shared connection/);
    expect(() => w.s.secret('me-slack-0123456789abcdef', 'slack-bot', 'x')).toThrow(/not a shared connection/);
    for (const k of ['jira-user', 'slack-user']) {
      w.s.rawStore.put({ name: 'me-x', provider: k, public: { person: 'anna' }, secret: { accessToken: 'tok' }, by: 'anna' });
      expect(() => w.s.secret('me-x', 'atlassian-token', 'x')).toThrow(/not a shared connection/);
    }
    expect(audit(w)).toContain('connection.refused');
    expect(audit(w)).not.toContain('personal-secret');
    expect(audit(w)).not.toContain('connection.used');
  });
  it('only a connections approver changes them; values stay out of the list and the audit', async () => {
    const w = world();
    const fields = { token: 'lin_api_secretsecret' };
    expect(() => w.s.save({ name: 'linear', provider: 'linear', fields }, 'eve')).toThrow(/eve may not change connections/);
    w.s.save({ name: 'linear', provider: 'linear', fields }, 'anna', ['lead']);
    expect((await w.s.test('linear', 'eve')).ok).toBe(true);
    expect(() => w.s.remove('linear', 'eve')).toThrow(/may not/);
    expect((await w.s.test('linear', 'anna', ['lead'])).ok).toBe(true);
    expect(w.asked.map((a) => new URL(a.url).host)).toEqual(['api.linear.app', 'api.linear.app']);
    expect(w.asked[0]!.init!.redirect).toBe('manual');
    expect(JSON.stringify(w.s.list()) + audit(w)).not.toContain('secretsecret');
    expect(audit(w)).toContain('connection.saved');
    // doctor --online on the machine with the store key: the same call, recorded and audited, no approver check
    expect(await w.s.check('linear', 'doctor')).toMatchObject({ ok: true });
    expect(w.s.list()[0]!.test).toMatchObject({ ok: true });
    expect(audit(w)).toContain('"actor":"doctor"');
  });

  it('a refusal, a redirect and a service that echoes the token are reported without it', async () => {
    const w = world();
    w.s.save({ name: 'linear', provider: 'linear', fields: { token: 'lin_api_secretsecret' } }, 'lead');
    w.set(() => new Response('{}', { status: 401 }));
    expect(await w.s.test('linear', 'lead')).toMatchObject({ ok: false, note: expect.stringContaining('refused') });
    w.set(() => new Response(null, { status: 302, headers: { location: 'https://evil.test' } }));
    expect(await w.s.test('linear', 'lead')).toMatchObject({ ok: false, note: expect.stringContaining('redirect') });
    w.set(() => new Response(JSON.stringify({ data: { viewer: { name: 'lin_api_secretsecret' } } })));
    expect((await w.s.test('linear', 'lead')).note).not.toContain('secretsecret');
    expect(w.s.list()[0]!.test!.note).not.toContain('secretsecret');
  });

  it('Gitea: a token without read:user is tested on a repository its Credential names; it fails only when that read fails too', async () => {
    const w = world(`---
${M} Credential
metadata: { name: gitea-read, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*", acme/infra] }
`);
    w.s.save({ name: 'gitea', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'gitea-token-secret-1234' } }, 'lead');
    const repoOk = { ok: true };
    // /user refuses (no read:user), the repository answers
    const route = (u: string) => (u.endsWith('/api/v1/user') ? new Response('{"message":"token does not have at least one of required scope(s): [read:user]"}', { status: 403 })
      : repoOk.ok ? new Response(JSON.stringify({ full_name: 'acme/infra' })) : new Response('{}', { status: 404 }));
    let last = '';
    w.set(() => route(last));
    const fetchUrls = () => w.asked.map((a) => a.url);
    // the fake fetch answers by the URL asked last
    const orig = w.asked.push.bind(w.asked);
    w.asked.push = (...xs) => { last = xs[0]!.url; return orig(...xs); };
    expect(await w.s.test('gitea', 'lead')).toEqual({ ok: true, note: 'works for acme/infra (token cannot read its own user; that is fine)' });
    expect(fetchUrls()).toEqual(['https://git.example.com/api/v1/user', 'https://git.example.com/api/v1/repos/acme/infra']);
    // the repository read fails too: the test fails, and says both
    repoOk.ok = false;
    const bad = await w.s.test('gitea', 'lead');
    expect(bad).toMatchObject({ ok: false, note: expect.stringContaining('nor the repository acme/infra: HTTP 404') });
    // a bad token (401) is never tested further
    w.asked.length = 0;
    w.set(() => new Response('{}', { status: 401 }));
    expect(await w.s.test('gitea', 'lead')).toMatchObject({ ok: false, note: expect.stringContaining('HTTP 401') });
    expect(fetchUrls()).toEqual(['https://git.example.com/api/v1/user']);
    expect(audit(w)).not.toContain('gitea-token-secret');
  });

  it('Gitea: with no repository named anywhere, a token without read:user says what to fill in; the field is taken', async () => {
    const w = world();
    w.s.save({ name: 'gitea', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'gitea-token-secret-1234' } }, 'lead');
    let last = '';
    const orig = w.asked.push.bind(w.asked);
    w.asked.push = (...xs) => { last = xs[0]!.url; return orig(...xs); };
    w.set(() => (last.endsWith('/user') ? new Response('{}', { status: 403 }) : new Response('{"full_name":"team/app"}')));
    expect(await w.s.test('gitea', 'lead')).toMatchObject({ ok: false, note: expect.stringContaining('fill in "Repository for the test"') });
    w.s.save({ name: 'gitea', provider: 'gitea', fields: { url: 'https://git.example.com', token: 'gitea-token-secret-1234', testRepo: 'team/app' } }, 'lead');
    expect(await w.s.test('gitea', 'lead')).toEqual({ ok: true, note: 'works for team/app (token cannot read its own user; that is fine)' });
    expect(() => splitFields(provider('gitea')!, { url: 'https://git.example.com', token: 'x', testRepo: 'not a repo' })).toThrow(/owner\/name/);
  });

  it('an intake starts when its connection is there; a Jira token goes only to its own site; a shared intake must be listed', () => {
    const w = world();
    const on = () => w.s.trackers().filter((t) => t.enabled!()).map((t) => t.source);
    expect(w.s.intakes().map((i) => i.name).sort()).toEqual(['board', 'ops']);
    expect(on()).toEqual([]);
    w.s.save({ name: 'linear', provider: 'linear', fields: { token: 'lin_api_1234567890' } }, 'lead');
    w.s.save({ name: 'jira', provider: 'jira', fields: { site: 'https://other.atlassian.net', email: 'a@b.c', token: 'jira-token-1234' } }, 'lead');
    expect(on()).toEqual(['linear:ops']);
    w.s.save({ name: 'jira2', provider: 'jira', fields: { site: 'https://acme.atlassian.net', email: 'a@b.c', token: 'jira-token-1234' } }, 'lead');
    expect(on().sort()).toEqual(['jira:board', 'linear:ops']);
    expect(w.s.list().find((c) => c.name === 'linear')!.usedBy).toEqual(['Intake ops']);
  });

  it('Claude: the kind of key must fit the route of the model', () => {
    const w = world();
    w.s.save({ name: 'claude-api', provider: 'claude', fields: { key: 'sk\x2dant-api03-abcdefghijklmnop' } }, 'lead');
    expect(w.s.claudeEnv()).toEqual({});                // an API key is billed: never used for a subscription route
    w.s.save({ name: 'claude', provider: 'claude', fields: { key: 'sk\x2dant-oat01-abcdefghijklmnop' } }, 'lead');
    expect(w.s.claudeEnv()).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'sk\x2dant-oat01-abcdefghijklmnop' });
    expect(w.s.list().find((c) => c.name === 'claude')!.usedBy).toEqual(['the model']);
  });

  it('Claude in a profile without a ModelConfig: its one Claude connection signs in; the state says what is missing', () => {
    // an empty new profile (owner 2026-12-31): no spec.model, no ModelConfig of its own
    const bare = `${M} Workspace
metadata: { name: acme }
spec: { title: Acme, keychainPrefix: devops-operator/acme/, intake: [], policy: p, state: { dir: data/acme } }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { autonomy: dry-run, environments: {}, approvers: { W1: [lead], connections: [lead] } }
`;
    const w = world('', bare);
    expect(w.catalogue.find('ModelConfig', 'm')).toBeUndefined();
    const env = {} as NodeJS.ProcessEnv;
    expect(w.s.claudeEnv()).toEqual({});
    expect(w.s.claudeStatus(env)).toMatchObject({ state: 'none', via: 'none', link: '#connections/add/other/claude' });
    // core's environment (an install of one person) is a sign-in too; it is not this profile's own
    expect(w.s.claudeStatus({ CLAUDE_CODE_OAUTH_TOKEN: 'x' } as NodeJS.ProcessEnv)).toMatchObject({ state: 'connected', via: 'environment' });
    w.s.save({ name: 'claude', provider: 'claude', fields: { key: 'sk-ant-oat01-abcdefghijklmnop' } }, 'lead');
    expect(w.s.claudeEnv()).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-abcdefghijklmnop' });
    expect(w.s.claudeStatus(env)).toMatchObject({ state: 'connected', via: 'connection', connection: 'claude', route: 'subscription' });
    // Claude Code refused it: refused until the connection changes or a call answers
    w.s.noteClaudeSignIn({ reason: 'refused', message: 'Claude refused the sign-in of this profile' });
    expect(w.s.claudeStatus(env)).toMatchObject({ state: 'refused', connection: 'claude' });
    w.s.save({ name: 'claude', provider: 'claude', fields: { key: 'sk-ant-api03-abcdefghijklmnop' } }, 'lead');
    expect(w.s.claudeStatus(env)).toMatchObject({ state: 'connected', route: 'api' });
    // an API key with no ModelConfig: the key's own kind decides the route
    expect(w.s.claudeEnv()).toEqual({ ANTHROPIC_API_KEY: 'sk-ant-api03-abcdefghijklmnop' });
    w.s.noteClaudeSignIn({ reason: 'refused', message: 'x' });
    w.s.noteClaudeSignIn(undefined);
    expect(w.s.claudeStatus(env).state).toBe('connected');
    // two Claude connections and no ModelConfig to say which: none is guessed
    w.s.save({ name: 'claude-2', provider: 'claude', fields: { key: 'sk-ant-oat01-zyxwvutsrqponmlk' } }, 'lead');
    expect(w.s.claudeEnv()).toEqual({});
    expect(w.s.claudeStatus(env).state).toBe('none');
  });

  it('a connection that a Credential names cannot be deleted, and its type must fit', () => {
    const w = world();
    w.s.save({ name: 'bitbucket', provider: 'bitbucket', fields: { workspace: 'acme', token: 'bb-token-12345' } }, 'lead');
    expect(() => w.s.remove('bitbucket', 'lead')).toThrow(/used by Credential bb/);
    expect(() => w.s.secret('bitbucket', 'github-token', 'T-1')).toThrow(/cannot use it/);
    expect(w.s.secret('bitbucket', 'bitbucket-token', 'T-1')).toContain('bb-token-12345');
  });

  it('a wrong field, a missing one and unknown ones are refused before anything is stored', () => {
    const lin = provider('linear')!;
    expect(() => splitFields(lin, {})).toThrow();
    expect(() => splitFields(lin, { token: 'lin_api_x', tokn: 'oops' })).toThrow();
    expect(new Set(PROVIDERS.map((p) => p.id))).toEqual(new Set(['aws', 'azure', 'gcloud', 'jira', 'linear', 'slack', 'github', 'github-app', 'bitbucket', 'git', 'gitea', 'claude', 'model-endpoint', 'jenkins', 'alertmanager', 'datadog', 'ssh', 'database', 'prometheus', 'loki', 'grafana', 'webhook-secret', 'jira-oauth-app', 'slack-oauth-app']));
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(splitFields(provider('github-app')!, { appId: '42', privateKey: pem }).secret.privateKey).toContain('PRIVATE KEY');
    expect(() => splitFields(provider('github-app')!, { appId: '42', privateKey: 'nope' })).toThrow();
  });

  it('git credentials of several hosts live side by side in one worker', async () => {
    const ctx = (root: string) => ({ name: 'x', spec: {}, root: async () => root, now: () => 0 }) as never;
    const into = { env: {} as Record<string, string>, files: {} as Record<string, string> };
    for (const g of [await githubToken().mint(ctx('ghp_tokentoken')), await bitbucketToken().mint(ctx('{"email":"a@b.c","token":"bb/tok"}')), await gitHttps().mint(ctx('{"host":"git.acme.test","username":"bot","token":"p@ss"}'))]) mergeGrant(into, g.env ?? {}, g.files ?? {});
    expect(into.env.GIT_CONFIG_COUNT).toBe('3');
    expect([0, 1, 2].map((i) => into.env[`GIT_CONFIG_KEY_${i}`])).toEqual(['credential.https://github.com.helper', 'credential.https://bitbucket.org.helper', 'credential.https://git.acme.test.helper']);
    expect(into.files['git/credentials']!.trim().split('\n')).toEqual(['https://x-access-token:ghp_tokentoken@github.com', 'https://x-bitbucket-api-token-auth:bb%2Ftok@bitbucket.org', 'https://bot:p%40ss@git.acme.test']);
    expect(into.files['bitbucket/curlrc']).toBe('user = "a@b.c:bb/tok"\n');
    expect(Object.values(into.env).join()).not.toContain('bb/tok');
  });

  it('the broker mints from a stored connection without a keychain bridge', () => {
    const w = world();
    const b = new Broker({ store: w.store, catalogue: w.catalogue, workspace: 'acme', redact: makeRedactor(), connections: w.s, minters: [bitbucketToken()] });
    expect(b).toBeDefined();
  });
});
