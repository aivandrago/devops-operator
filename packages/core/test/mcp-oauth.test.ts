/**
 * The Claude app as a custom connector (oauth.ts, oauth-http.ts) and voice control (voice.ts): discovery, Dynamic
 * Client Registration, PKCE, sign-in with the one-time code, consent, tokens, refresh rotation, revoke, the resource
 * check; and the control tools: two phases, the same approval rules as the dashboard, production by link only, the
 * kill switch on but never off, static tokens and seats never control.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, CLAUDE_REDIRECTS, ChatIssues, ChatService, Confirmations, GiteaIssues, OAuthStore, OPEN_TEXT, Operator, Outbox, ScriptedModel, addAsk, getAsk, makeRedactor, matchStep, move, matchTask, redirectAllowed, redirectMatches, refuseSeat, stepAt, totp, unreadReason, type GiteaHttp, type Runner, type Script } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const CB = CLAUDE_REDIRECTS[0]!;

const script = (env: string): Script => ({
  structured: {
    triage: () => ({ summary: 'resize', playbook: 'p6-terraform-change', environment: env, inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: env }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'done (dry run)', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
  costUsd: 0.01,
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

/** Gitea as an issue from the chat uses it: labels by name, new issues recorded. */
function fakeGitea() {
  const posts: { path: string; body: Record<string, unknown> }[] = [];
  const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
  const fetch: GiteaHttp = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    if (init.method === 'GET' && /^\/repos\/acme\/[a-z]+\/labels$/.test(path)) return ok([{ id: 1, name: 'bug' }, { id: 2, name: 'dop' }]);
    if (init.method === 'GET' && path === '/orgs/acme/labels') return ok([]);
    if (init.method === 'POST' && /^\/repos\/acme\/[a-z]+\/issues$/.test(path)) {
      posts.push({ path, body: JSON.parse(init.body!) as Record<string, unknown> });
      const n = 40 + posts.length;
      return ok({ number: n, html_url: `https://git.example.com${path.replace('/repos', '')}/${n}` }, 201);
    }
    return ok({ message: 'not found' }, 404);
  };
  return { posts, fetch };
}

async function world(o: { env?: string; people?: Record<string, string[]>; soloOwner?: string; issues?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-oauth-'));
  const store = new SqliteStateStore(':memory:');
  const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
  const catalogue = loadCatalogue(EXAMPLES);
  expect(catalogue.ok).toBe(true);
  const model = new ScriptedModel(script(o.env ?? 'staging'));
  const op = new Operator({ store, catalogue, model, workspace: 'acme', runner, owner: 'oauth-test' });
  // issues from the chat: acme/infra is read by an intake, acme/web only has a credential that writes there
  const gitea = fakeGitea();
  const chat = o.issues ? new ChatService({ store, workspace: 'acme', catalogue: () => catalogue, model }) : undefined;
  const outbox = o.issues ? new Outbox({ store, workspace: 'acme' }) : undefined;
  const chatIssues = chat && outbox ? new ChatIssues({
    store, workspace: 'acme', catalogue: () => catalogue, chat, outbox, writes: () => true, trackers: () => [],
    gitea: {
      repos: () => [{ repo: 'acme/infra', intake: 'gitea-issues', labels: ['dop'] }, { repo: 'acme/web', credential: 'gitea-write' }],
      issues: (repo) => (/^acme\/(infra|web)$/.test(repo) ? new GiteaIssues({ repository: repo, auth: async () => JSON.stringify({ url: 'https://git.example.com', token: 'c'.repeat(40) }), fetch: gitea.fetch }) : undefined),
    },
  }) : undefined;
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const lead = tokens.add('platform-lead', ['platform-lead']);
  const users = new ApiUsers(join(dir, 'api-users.json'));
  const people = o.people ?? { anna: ['platform-lead'], bob: ['platform-lead'], carl: [], dana: [], erin: [] };
  const seeds = new Map(Object.entries(people).map(([n, r]) => [n, users.add(n, r).secret]));
  const mcpTokens = new ApiTokens(join(dir, 'mcp-tokens.json'));
  const staticToken = mcpTokens.add('claude-code', ['scope:tasks:read', 'scope:approvals:read', 'scope:control'], 'dopmcp_');
  let clock = Date.now();
  const now = () => clock;
  const oauth = new OAuthStore(join(dir, 'mcp-oauth.json'), { now });
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, users, mcpTokens, oauth, now, pollMs: 20, ...(o.soloOwner ? { soloOwner: o.soloOwner } : {}), ...(chat && chatIssues && outbox ? { chat, chatIssues, outbox } : {}) });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  // a code a step on from the last one of that person: each code signs in once
  const steps = new Map<string, number>();
  const code = (name: string) => { const s = (steps.get(name) ?? stepAt(Date.now()) - 2) + 1; steps.set(name, s); return totp(seeds.get(name)!, s); };

  const register = async (body: unknown = { redirect_uris: [CB], client_name: 'Claude' }) => {
    const r = await fetch(`${base}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() as Record<string, unknown> };
  };
  const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
  const authorize = async (client: string, q: Record<string, string> = {}) => {
    const u = new URL(`${base}/oauth/authorize`);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client, redirect_uri: CB, state: 'st-1', resource: `${base}/api/mcp`, ...q })) if (v !== '') u.searchParams.set(k, v);
    const r = await fetch(u, { redirect: 'manual' });
    const html = await r.text();
    return { status: r.status, html, location: r.headers.get('location'), flow: /name="flow" value="([^"]+)"/.exec(html)?.[1] ?? '' };
  };
  const form = async (body: Record<string, string>, headers: Record<string, string> = {}) => {
    const r = await fetch(`${base}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(body).toString() });
    return { status: r.status, html: await r.text(), location: r.headers.get('location') };
  };
  const token = async (body: Record<string, string>) => {
    const r = await fetch(`${base}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() });
    return { status: r.status, json: await r.json() as Record<string, string> };
  };
  /** The whole flow as the Claude app runs it: register, authorize, sign in, allow, exchange. */
  const connect = async (person: string, level: 'read' | 'write' | 'control' = 'control', resource = `${base}/api/mcp`) => {
    const c = (await register()).json.client_id as string;
    const p = pkce();
    const a = await authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256', scope: 'read write control', resource });
    expect(a.status).toBe(200);
    const s = await form({ flow: a.flow, step: 'signin', profile: 'acme', name: person, code: code(person) });
    expect(s.status).toBe(200);
    expect(s.html).toContain('data-oauth-consent');
    const back = await form({ flow: a.flow, step: 'consent', level, decision: 'allow' });
    expect(back.status).toBe(302);
    const loc = new URL(back.location!);
    expect(loc.origin + loc.pathname).toBe(CB);
    expect(loc.searchParams.get('state')).toBe('st-1');
    const t = await token({ grant_type: 'authorization_code', code: loc.searchParams.get('code')!, redirect_uri: CB, client_id: c, code_verifier: p.verifier, resource });
    expect(t.status).toBe(200);
    return { client: c, access: t.json.access_token!, refresh: t.json.refresh_token!, scope: t.json.scope, expires: Number(t.json.expires_in) };
  };
  let id = 0;
  const mcp = async (bearer: string | undefined, method: string, params?: unknown, path = '/api/mcp') => {
    const r = await fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, ...(params ? { params } : {}) }) });
    const text = await r.text();
    return { status: r.status, auth: r.headers.get('www-authenticate'), json: text ? JSON.parse(text) as { result?: Record<string, unknown>; error?: { message: string } } : null };
  };
  const tool = async (bearer: string, name: string, args: Record<string, unknown> = {}) => {
    const r = (await mcp(bearer, 'tools/call', { name, arguments: args })).json!.result as { content: { text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> };
    return { error: !!r.isError, text: r.content[0]!.text, data: r.structuredContent ?? {} };
  };
  const names = async (bearer: string) => ((await mcp(bearer, 'tools/list')).json!.result!.tools as { name: string }[]).map((t) => t.name);
  const waiting = async (key: string, requester: string) => {
    op.intake({ key, title: 'Resize staging node group', requester });
    expect((await op.run(key)).state).toBe('AwaitingApproval');
  };
  const talk = async (by: string, text: string) => { const r = chat!.ask(by, text); await chat!.idle(); return r.id; };
  return { dir, store, op, base, lead, staticToken, oauth, register, authorize, form, token, connect, mcp, tool, names, waiting, pkce, code, gitea, talk, tick: (ms: number) => { clock += ms; } };
}

describe('the Claude connector: OAuth 2.1 for /api/mcp', () => {
  it('discovery: 401 points to the resource metadata; RFC 9728 and RFC 8414 documents', async () => {
    const w = await world();
    const r = await w.mcp(undefined, 'tools/list');
    expect(r.status).toBe(401);
    expect(r.auth).toBe(`Bearer resource_metadata="${w.base}/.well-known/oauth-protected-resource/api/mcp"`);
    const pr = await (await fetch(`${w.base}/.well-known/oauth-protected-resource/api/mcp`)).json() as Record<string, unknown>;
    expect(pr).toMatchObject({ resource: `${w.base}/api/mcp`, authorization_servers: [w.base], scopes_supported: ['read', 'write', 'control'] });
    expect(await (await fetch(`${w.base}/.well-known/oauth-protected-resource`)).json()).toMatchObject({ resource: `${w.base}/api/mcp` });
    expect(await (await fetch(`${w.base}/.well-known/oauth-protected-resource/w/acme/api/mcp`)).json()).toMatchObject({ resource: `${w.base}/w/acme/api/mcp` });
    expect((await fetch(`${w.base}/.well-known/oauth-protected-resource/api/other`)).status).toBe(404);
    const as = await (await fetch(`${w.base}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
    expect(as).toMatchObject({ issuer: w.base, authorization_endpoint: `${w.base}/oauth/authorize`, token_endpoint: `${w.base}/oauth/token`, registration_endpoint: `${w.base}/oauth/register`,
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'], grant_types_supported: ['authorization_code', 'refresh_token'] });
    // a wrong token: 401 with invalid_token, so the app refreshes or signs in again
    expect((await w.mcp('dopoa_nonsense_nonsense_nonsense', 'tools/list')).auth).toContain('error="invalid_token"');
  });

  it('registration: the Claude apps\' callbacks and loopback only, public clients only', async () => {
    const w = await world();
    const ok = await w.register();
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ client_name: 'Claude', redirect_uris: [CB], token_endpoint_auth_method: 'none' });
    expect(String(ok.json.client_id)).toMatch(/^dopc_/);
    expect((await w.register({ redirect_uris: ['http://127.0.0.1:33418/callback'] })).status).toBe(201);
    expect((await w.register({ redirect_uris: ['https://evil.example/cb'] })).json.error).toBe('invalid_redirect_uri');
    expect((await w.register({ redirect_uris: [CB], token_endpoint_auth_method: 'client_secret_basic' })).json.error).toBe('invalid_client_metadata');
    expect((await w.register({})).status).toBe(400);
    expect(redirectAllowed('https://claude.com/api/mcp/auth_callback')).toBe(true);
    expect(redirectAllowed('http://evil.example/cb')).toBe(false);
    expect(redirectMatches(['http://localhost/callback'], 'http://localhost:5512/callback')).toBe(true);
    expect(redirectMatches(['http://localhost/callback'], 'http://localhost:5512/other')).toBe(false);
  });

  it('end to end: sign in with the code, allow control, call MCP as the person; audit mcp.oauth.*', async () => {
    const w = await world();
    const c = await w.connect('bob');
    expect(c.access).toMatch(/^dopoa_/);
    expect(c.refresh).toMatch(/^dopor_/);
    expect(c.scope).toBe('read write control');
    expect(c.expires).toBe(3600);
    const init = await w.mcp(c.access, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
    expect(String(init.json!.result!.instructions)).toContain('confirm');
    const n = await w.names(c.access);
    expect(n).toEqual(expect.arrayContaining(['whats_waiting', 'daily_brief', 'task_status', 'explain', 'approve_step', 'confirm', 'kill_switch_on', 'post_message', 'open_task']));
    expect(w.store.auditOf(['mcp.oauth.allowed', 'mcp.oauth.granted', 'api.signin']).map((r) => [r.actor, r.kind])).toEqual([['bob', 'api.signin'], ['bob', 'mcp.oauth.allowed'], ['bob', 'mcp.oauth.granted']]);
    expect(w.store.auditOf(['mcp.initialize']).at(-1)).toMatchObject({ actor: 'bob via claude' });
    // the stored file holds hashes, never a token
    const file = JSON.stringify(w.oauth.list('acme'));
    expect(file).not.toContain(c.access);
    // the profile path works too, with the same token
    expect((await w.mcp(c.access, 'tools/list', undefined, '/w/acme/api/mcp')).status).toBe(200);
  });

  it('read and write levels: the scopes they give, never control', async () => {
    const w = await world();
    const r = await w.connect('carl', 'read');
    const n = await w.names(r.access);
    expect(n).toContain('whats_waiting');
    expect(n).not.toContain('open_task');
    expect(n.some((x) => ['approve_step', 'confirm', 'kill_switch_on'].includes(x))).toBe(false);
    expect((await w.tool(r.access, 'kill_switch_on', { reason: 'x' })).text).toContain('lacks the scope control');
    const wr = await w.connect('bob', 'write');
    expect(await w.names(wr.access)).toContain('open_task');
    expect(await w.names(wr.access)).not.toContain('approve_step');
  });

  it('refresh rotates; a refresh token used twice ends the grant; revoke ends it at once', async () => {
    const w = await world();
    const c = await w.connect('bob');
    const r1 = await w.token({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: c.client });
    expect(r1.status).toBe(200);
    expect(r1.json.refresh_token).not.toBe(c.refresh);
    expect((await w.mcp(c.access, 'tools/list')).status).toBe(401);
    expect((await w.mcp(r1.json.access_token, 'tools/list')).status).toBe(200);
    // the old refresh token again: a copy was used, the grant ends
    const again = await w.token({ grant_type: 'refresh_token', refresh_token: c.refresh, client_id: c.client });
    expect(again.status).toBe(400);
    expect(again.json.error).toBe('invalid_grant');
    expect((await w.mcp(r1.json.access_token, 'tools/list')).status).toBe(401);
    // revoke
    const d = await w.connect('bob');
    expect((await fetch(`${w.base}/oauth/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `token=${d.refresh}` })).status).toBe(200);
    expect((await w.mcp(d.access, 'tools/list')).status).toBe(401);
    expect(w.store.auditOf(['mcp.oauth.revoked'])).toHaveLength(2);
    // the access token ends after an hour; the refresh token after 30 idle days
    const e = await w.connect('bob');
    w.tick(3601_000);
    expect((await w.mcp(e.access, 'tools/list')).status).toBe(401);
    // another client's refresh token is refused; its own works after the hour
    expect((await w.token({ grant_type: 'refresh_token', refresh_token: e.refresh, client_id: c.client })).json.error).toBe('invalid_grant');
    const r2 = await w.token({ grant_type: 'refresh_token', refresh_token: e.refresh, client_id: e.client });
    expect(r2.status).toBe(200);
    w.tick(31 * 86_400_000);
    expect((await w.token({ grant_type: 'refresh_token', refresh_token: r2.json.refresh_token, client_id: e.client })).json.error).toBe('invalid_grant');
  });

  it('refused: wrong resource, no PKCE, a wrong verifier, a used or expired code, deny, a wrong code, another site\'s form', async () => {
    const w = await world();
    const c = (await w.register()).json.client_id as string;
    const p = w.pkce();
    const bad = await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256', resource: 'https://other.example/api/mcp' });
    expect(bad.status).toBe(302);
    expect(new URL(bad.location!).searchParams.get('error')).toBe('invalid_target');
    expect(new URL((await w.authorize(c, { code_challenge: '' })).location!).searchParams.get('error')).toBe('invalid_request');
    expect(new URL((await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'plain' })).location!).searchParams.get('error')).toBe('invalid_request');
    expect((await w.authorize('dopc_unknown', { code_challenge: p.challenge, code_challenge_method: 'S256' })).status).toBe(400);
    expect((await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256', redirect_uri: 'https://evil.example/cb' })).status).toBe(400);
    // a wrong code
    const a = await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256' });
    const wrong = await w.form({ flow: a.flow, step: 'signin', profile: 'acme', name: 'bob', code: '000000' });
    expect(wrong.status).toBe(401);
    expect(wrong.html).toContain('Wrong profile, name or code');
    expect((await w.form({ flow: a.flow, step: 'signin', profile: 'nope', name: 'bob', code: '123456' })).html).toContain('Wrong profile, name or code');
    // consent before sign-in, another site's form
    expect((await w.form({ flow: a.flow, step: 'consent', level: 'control', decision: 'allow' })).status).toBe(400);
    expect((await w.form({ flow: a.flow, step: 'signin', profile: 'acme', name: 'bob', code: '123456' }, { Origin: 'https://evil.example' })).status).toBe(403);
    // deny
    expect((await w.form({ flow: a.flow, step: 'signin', profile: 'acme', name: 'bob', code: w.code('bob') })).status).toBe(200);
    const no = await w.form({ flow: a.flow, step: 'consent', decision: 'deny' });
    expect(new URL(no.location!).searchParams.get('error')).toBe('access_denied');
    // a code: wrong verifier, used twice, expired
    const b = await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256' });
    await w.form({ flow: b.flow, step: 'signin', profile: 'acme', name: 'dana', code: w.code('dana') });
    const code1 = new URL((await w.form({ flow: b.flow, step: 'consent', level: 'read', decision: 'allow' })).location!).searchParams.get('code')!;
    expect((await w.token({ grant_type: 'authorization_code', code: code1, redirect_uri: CB, client_id: c, code_verifier: w.pkce().verifier })).json.error).toBe('invalid_grant');
    expect((await w.token({ grant_type: 'authorization_code', code: code1, redirect_uri: CB, client_id: c, code_verifier: p.verifier })).json.error).toBe('invalid_grant');
    const d = await w.authorize(c, { code_challenge: p.challenge, code_challenge_method: 'S256' });
    await w.form({ flow: d.flow, step: 'signin', profile: 'acme', name: 'erin', code: w.code('erin') });
    const code2 = new URL((await w.form({ flow: d.flow, step: 'consent', level: 'read', decision: 'allow' })).location!).searchParams.get('code')!;
    w.tick(6 * 60_000);
    expect((await w.token({ grant_type: 'authorization_code', code: code2, redirect_uri: CB, client_id: c, code_verifier: p.verifier })).json.error).toBe('invalid_grant');
    expect((await w.token({ grant_type: 'password', client_id: c })).json.error).toBe('unsupported_grant_type');
    expect((await w.token({ grant_type: 'authorization_code', client_id: c, client_secret: 'x' })).status).toBe(401);
  });

  it('Settings lists the connectors and revokes them; a removed person\'s grant stops', async () => {
    const w = await world();
    const c = await w.connect('bob');
    const list = await (await fetch(`${w.base}/api/settings/mcp`, { headers: { Authorization: `Bearer ${w.lead}` } })).json() as { scopes: string[]; oauth: boolean; connectors: { id: string; person: string; client: string; level: string; lastUsed: number | null }[] };
    expect(list.oauth).toBe(true);
    expect(list.scopes).not.toContain('control');
    expect(list.connectors).toEqual([expect.objectContaining({ person: 'bob', client: 'Claude', level: 'control' })]);
    const r = await fetch(`${w.base}/api/settings/mcp-connectors/${list.connectors[0]!.id}`, { method: 'POST', headers: { Authorization: `Bearer ${w.lead}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'revoke' }) });
    expect(r.status).toBe(200);
    expect((await w.mcp(c.access, 'tools/list')).status).toBe(401);
    // a static token never gets control, from the API either
    const made = await fetch(`${w.base}/api/settings/mcp/helper`, { method: 'POST', headers: { Authorization: `Bearer ${w.lead}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'make', scopes: ['control'] }) });
    expect(made.status).toBe(400);
  });
});

describe('voice control through the connector', () => {
  it('approve: two phases, as the person; another person, a replay and an expired id are refused', async () => {
    const w = await world();
    await w.waiting('PLAT-28', 'anna');
    const bob = await w.connect('bob');
    const carl = await w.connect('carl');
    const ww = await w.tool(bob.access, 'whats_waiting');
    expect(String(ww.data.say)).toMatch(/^1 thing needs you\. First: task 28 waits for approval of step apply \(W1\)/);
    const p = await w.tool(bob.access, 'approve_step', { task: 'resize staging' });
    expect(p.error).toBe(false);
    expect(String(p.data.say)).toMatch(/^Approve step apply \(W1.*of task 28, Resize staging node group, in staging\. Shall I\? Say yes to confirm \d{4}\.$/);
    const id = String(p.data.confirm);
    expect(w.store.auditOf(['approval.approved'])).toEqual([]);
    // carl's connector cannot confirm bob's id
    expect((await w.tool(carl.access, 'confirm', { id })).text).toContain('not prepared by you');
    const done = await w.tool(bob.access, 'confirm', { id });
    expect(done.error).toBe(false);
    expect(String(done.data.say)).toBe('Approved step apply of task 28; dop goes on.');
    const ap = w.store.auditOf(['approval.approved']);
    expect(ap).toEqual([expect.objectContaining({ actor: 'bob', task: 'PLAT-28' })]);
    expect((ap[0]!.data as { comment: string }).comment).toBe('bob via claude (voice)');
    expect(w.store.auditOf(['mcp.control']).map((r) => (r.data as { phase: string; via: string }).phase)).toEqual(['prepared', 'refused', 'done']);
    expect(w.store.auditOf(['mcp.control']).every((r) => (r.data as { via: string }).via === 'claude')).toBe(true);
    expect((await w.tool(bob.access, 'confirm', { id })).text).toContain('nothing to confirm');
    await api!.idle();
    // expired after two minutes
    await w.waiting('PLAT-29', 'anna');
    const q = await w.tool(bob.access, 'reject_step', { task: '29', reason: 'not now' });
    w.tick(121_000);
    expect((await w.tool(bob.access, 'confirm', { id: String(q.data.confirm) })).text).toContain('older than two minutes');
    expect(w.store.auditOf(['approval.rejected'])).toEqual([]);
  });

  it('the Policy as in the dashboard: own W1 change refused, a non-approver refused, cancel', async () => {
    const w = await world();
    await w.waiting('PLAT-30', 'anna');
    const anna = await w.connect('anna');
    const carl = await w.connect('carl');
    expect((await w.tool(anna.access, 'approve_step', { task: '30' })).text).toMatch(/^This is your own change\. A W1 step needs a second person/);
    expect((await w.tool(carl.access, 'approve_step', { task: '30' })).text).toMatch(/^You are not an approver for W1 here \(platform-lead\)/);
    expect((await w.tool(carl.access, 'explain', { task: '30' })).data.say).toMatch(/waits for approval of step apply \(W1\) by platform-lead.*You are not an approver/);
    const p = await w.tool(anna.access, 'stop_task', { task: '30' });
    expect((await w.tool(anna.access, 'cancel', { id: String(p.data.confirm) })).data.say).toBe('Cancelled; nothing was done.');
    expect(w.store.getTask('PLAT-30')!.state).toBe('AwaitingApproval');
    expect(w.store.auditOf(['approval.approved'])).toEqual([]);
  });

  it('the solo owner approves their own change by voice, with the confirmation', async () => {
    const w = await world({ people: { anna: ['platform-lead'] }, soloOwner: 'anna' });
    await w.waiting('PLAT-31', 'anna');
    const anna = await w.connect('anna');
    const p = await w.tool(anna.access, 'approve_step', { task: '31' });
    expect(String(p.data.say)).toContain('your own change as the solo owner');
    expect((await w.tool(anna.access, 'confirm', { id: String(p.data.confirm) })).error).toBe(false);
    expect(w.store.auditOf(['approval.approved'])[0]).toMatchObject({ actor: 'anna', data: expect.objectContaining({ solo: true, self: true }) });
    await api!.idle();
  });

  it('answer_question: a plan step that waits for its requester is answered too, with the read-back and the confirmation', async () => {
    const w = await world();
    await w.waiting('PLAT-33', 'anna');
    const anna = await w.connect('anna');
    // nothing asked: refused as before
    expect((await w.tool(anna.access, 'answer_question', { task: '33', text: 'x' })).text).toMatch(/task 33 is AwaitingApproval: it asks nothing now/);
    // the task runs and its first step waits for two answers (ask_person)
    const plan = w.store.getPlan('PLAT-33')!;
    const step = plan.steps[0]!;
    move(w.store, 'PLAT-33', 'Executing', 'core', 'approved');
    const ask = addAsk(w.store, { task: 'PLAT-33', kind: 'step', step: step.id, by: 'task-agent', questions: [{ id: 'q1', text: 'Which node group?', node: 'task:PLAT-33' }, { id: 'q2', text: 'May it drain now?', node: 'task:PLAT-33' }] }, makeRedactor());
    w.store.setStep({ task: 'PLAT-33', step: step.id, planVersion: plan.version, tier: step.tier, state: 'waiting', result: { text: 'asked' } });
    expect(String((await w.tool(anna.access, 'task_status', { task: '33' })).data.say)).toContain(`waits for an answer in step ${step.id}: Which node group? (and 1 more)`);
    const p = await w.tool(anna.access, 'answer_question', { task: '33', text: '1. ng-blue\n2. yes, now' });
    expect(p.error).toBe(false);
    expect(String(p.data.say)).toContain(`Answer step ${step.id} of task 33, Resize staging node group, which waits for 2 answers; it asked "1. Which node group? 2. May it drain now?"`);
    expect(getAsk(w.store, ask.id)!.status).toBe('open');
    const done = await w.tool(anna.access, 'confirm', { id: String(p.data.confirm) });
    expect(done.error).toBe(false);
    expect(String(done.data.say)).toBe(`Answered step ${step.id} of task 33; dop goes on.`);
    const a = getAsk(w.store, ask.id)!;
    expect(a).toMatchObject({ status: 'answered', answeredBy: 'anna' });
    expect(a.answers!.map((x) => [x.q, x.text])).toEqual([['q1', 'ng-blue'], ['q2', 'yes, now']]);
    // answered: it asks nothing now
    expect((await w.tool(anna.access, 'answer_question', { task: '33', text: 'again' })).text).toMatch(/it asks nothing now/);
    await api!.idle();
  });

  it('answer_question with an open question: sent, dop decides it (never saved as a fact); all of them later sends nothing', async () => {
    const w = await world();
    await w.waiting('PLAT-34', 'anna');
    const anna = await w.connect('anna');
    const plan = w.store.getPlan('PLAT-34')!;
    const step = plan.steps[0]!;
    move(w.store, 'PLAT-34', 'Executing', 'core', 'approved');
    const ask = addAsk(w.store, { task: 'PLAT-34', kind: 'step', step: step.id, by: 'task-agent', questions: [{ id: 'q1', text: 'Which node group?', node: 'task:PLAT-34' }, { id: 'q2', text: 'May it drain now?', node: 'task:PLAT-34' }] }, makeRedactor());
    w.store.setStep({ task: 'PLAT-34', step: step.id, planVersion: plan.version, tier: step.tier, state: 'waiting', result: { text: 'asked' } });
    // all of them asked again later: nothing to send, said at once (no confirmation id)
    expect((await w.tool(anna.access, 'answer_question', { task: '34', text: '1. ?\n2. ?', open: 'later' })).text).toMatch(/Nothing to send/);
    const p = await w.tool(anna.access, 'answer_question', { task: '34', text: '1. ng-blue' });
    expect(p.error).toBe(false);
    expect(String(p.data.say)).toContain('Question 2 is left open: dop decides and states its assumption on the task.');
    const done = await w.tool(anna.access, 'confirm', { id: String(p.data.confirm) });
    expect(String(done.data.say)).toBe(`Answered step ${step.id} of task 34; dop goes on. 1 left open: dop decides and says what it assumed.`);
    const a = getAsk(w.store, ask.id)!;
    expect(a.status).toBe('answered');
    expect(a.answers!.map((x) => [x.q, x.text])).toEqual([['q1', 'ng-blue'], ['q2', OPEN_TEXT.decide]]);
    expect(a.answers!.find((x) => x.q === 'q2')!.fact).toBeUndefined();
    await api!.idle();
  });

  it('production: never approved by voice, only the link to finish it in dop', async () => {
    const w = await world({ env: 'prod' });
    await w.waiting('PLAT-40', 'anna');
    const bob = await w.connect('bob');
    const r = await w.tool(bob.access, 'approve_step', { task: '40' });
    expect(r.error).toBe(false);
    expect(r.data.confirm).toBeUndefined();
    expect(String(r.data.say)).toMatch(/production is approved in dop, not by voice.*Open dop to finish: http:\/\/127\.0\.0\.1:\d+\/w\/acme\/#task\/PLAT-40$/);
    expect(w.store.auditOf(['approval.approved'])).toEqual([]);
    expect(w.store.auditOf(['mcp.control']).map((x) => (x.data as { phase: string }).phase)).toEqual(['link']);
  });

  it('kill switch: on at once by voice; off is not served; stop needs the confirmation', async () => {
    const w = await world();
    await w.waiting('PLAT-50', 'anna');
    const carl = await w.connect('carl');
    const k = await w.tool(carl.access, 'kill_switch_on', { reason: 'something is wrong' });
    expect(String(k.data.say)).toMatch(/^The kill switch is on/);
    expect(w.store.isDenied(['workspace:acme'])?.reason).toContain('something is wrong');
    expect(w.store.auditOf(['kill.on'])[0]).toMatchObject({ actor: 'carl', data: expect.objectContaining({ via: 'claude' }) });
    const off = await w.tool(carl.access, 'kill_switch_off', {});
    expect(off.text).toMatch(/nothing is approved, answered, run, changed or read/);
    expect(w.store.isDenied(['workspace:acme'])).toBeTruthy();
    const s = await w.tool(carl.access, 'stop_task', { task: '50' });
    await w.tool(carl.access, 'confirm', { id: String(s.data.confirm) });
    expect(w.store.getTask('PLAT-50')!.state).toBe('Failed');
  });

  it('static tokens and seats never control: no control tools, even with scope:control in the file', async () => {
    const w = await world();
    await w.waiting('PLAT-60', 'anna');
    const n = await w.names(w.staticToken);
    expect(n).toContain('list_approvals');
    expect(n.some((x) => ['approve_step', 'confirm', 'kill_switch_on', 'stop_task'].includes(x))).toBe(false);
    const r = await w.tool(w.staticToken, 'approve_step', { task: '60' });
    expect(r.error).toBe(true);
    expect(r.text).toMatch(/nothing is approved, answered, run, changed or read/);
    expect(() => refuseSeat('mcp:claude-code')).toThrow(/may not approve/);
    expect(() => w.op.approve('PLAT-60', 'apply', 'mcp:claude-code', 'approved', 'x', ['platform-lead'])).toThrow(/may not approve/);
    expect(w.store.auditOf(['approval.approved'])).toEqual([]);
  });

  it('create_issue with take: the read-back says dop takes it, the label is added only on confirm; refused where no intake reads the repository', async () => {
    const w = await world({ issues: true });
    const bob = await w.connect('bob');
    await w.talk('bob', 'why does web-1 restart?');
    // take: true where an intake reads it: the summary says so; nothing is filed before confirm
    const p = await w.tool(bob.access, 'create_issue', { title: 'Raise the memory limit of web', body: '## What\n\nRaise it.', target: 'gitea:acme/infra', take: true });
    expect(p.error).toBe(false);
    expect(String(p.data.say)).toMatch(/^Create an issue in Gitea acme\/infra from your conversation "[^"]+": "Raise the memory limit of web", and dop takes it now \(label “dop”, intake gitea-issues\)\. Shall I\? Say yes to confirm \d{4}\.$/);
    expect(w.gitea.posts).toEqual([]);
    expect(w.store.auditOf(['chat.issue.created'])).toEqual([]);
    expect(w.store.auditOf(['mcp.control']).at(-1)).toMatchObject({ actor: 'bob', data: { tool: 'create_issue', phase: 'prepared', via: 'claude', take: true, target: 'gitea:acme/infra', label: 'dop', intake: 'gitea-issues' } });
    const done = await w.tool(bob.access, 'confirm', { id: String(p.data.confirm) });
    expect(done.error).toBe(false);
    expect(done.data).toMatchObject({ say: 'Created acme/infra#41; dop takes it now.', key: 'acme/infra#41', take: true });
    expect(w.gitea.posts).toHaveLength(1);
    expect(w.gitea.posts[0]!.body).toMatchObject({ title: 'Raise the memory limit of web', labels: [2] });
    expect(w.store.auditOf(['chat.issue.created'])[0]).toMatchObject({ actor: 'bob', data: { key: 'acme/infra#41', labels: ['dop'], dop: true } });

    // without take (the default): as before, no label, no word about dop taking it
    const plain = await w.tool(bob.access, 'create_issue', { title: 'Check the web disk', target: 'gitea:acme/web' });
    expect(String(plain.data.say)).not.toContain('dop takes it');
    expect(w.store.auditOf(['mcp.control']).at(-1)).toMatchObject({ data: { phase: 'prepared', take: false } });
    expect((await w.tool(bob.access, 'confirm', { id: String(plain.data.confirm) })).data.say).toBe('Created acme/web#42.');
    expect(w.gitea.posts[1]!.body.labels ?? []).toEqual([]);

    // take: true where no intake of this profile reads it: refused with the dashboard's reason, nothing prepared or filed
    const prepared = w.store.auditOf(['mcp.control']).length;
    const no = await w.tool(bob.access, 'create_issue', { title: 'Check the web disk', target: 'gitea:acme/web', take: true });
    expect(no.error).toBe(true);
    expect(no.text).toBe(`${unreadReason({ label: 'Gitea acme/web', dopLabel: 'dop' })} Create it without take, or in a repository an intake of this profile reads.`);
    expect(no.text).toMatch(/^No intake of this profile reads Gitea acme\/web: dop would not see the label “dop”\./);
    expect(w.store.auditOf(['mcp.control']).slice(prepared).map((r) => (r.data as { phase: string }).phase)).not.toContain('prepared');
    expect(w.gitea.posts).toHaveLength(2);
    expect((await w.tool(bob.access, 'create_issue', { title: 'x', target: 'gitea:acme/infra', take: 'maybe' })).text).toContain('take is true or false');

    // the tool says what take does; static tokens never see it
    const listed = ((await w.mcp(bob.access, 'tools/list')).json!.result!.tools as { name: string; inputSchema: { properties: Record<string, { type: string; default?: unknown }> } }[]).find((t) => t.name === 'create_issue')!;
    expect(listed.inputSchema.properties.take).toMatchObject({ type: 'boolean', default: false });
    expect(await w.names(w.staticToken)).not.toContain('create_issue');
  });

  it('read tools speak: brief, status, explain; ambiguous names ask which one', async () => {
    const w = await world();
    await w.waiting('PLAT-70', 'anna');
    const carl = await w.connect('carl', 'read');
    expect(String((await w.tool(carl.access, 'daily_brief')).data.say)).toMatch(/^In the last 24 hours 0 tasks finished and 0 failed; 1 wait for a person/);
    expect(String((await w.tool(carl.access, 'task_status', { task: 'task 70' })).data.say)).toBe('task 70, Resize staging node group, waits for approval of step apply (W1).');
    w.op.intake({ key: 'PLAT-71', title: 'Resize staging node group', requester: 'anna' });
    expect((await w.tool(carl.access, 'task_status', { task: 'resize staging node group' })).text).toMatch(/^Which one: task 7[01], Resize staging node group/);
    expect((await w.tool(carl.access, 'task_status', { task: 'nothing like it' })).text).toContain('I find no task');
  });
});

describe('failures by voice (SPEC §5.10.22)', () => {
  it('whats_waiting and daily_brief name the open failures and what dop prepared', async () => {
    const w = await world();
    w.op.intake({ key: 'PLAT-80', title: 'Clean the disk', requester: 'anna' });
    const mv = (from: string, to: string, reason: string, actor = 'core') => { w.store.setTaskState('PLAT-80', to as never); w.store.audit({ task: 'PLAT-80', actor, kind: 'task.state', data: { from, to, reason } }); };
    mv('New', 'Blocked', 'step read: checkout of acme/shop: connect ECONNREFUSED 10.0.0.1:443');
    mv('Blocked', 'Failed', 'stopped by anna: later', 'anna');
    const bob = await w.connect('bob');
    expect(String((await w.tool(bob.access, 'daily_brief')).data.say)).toContain('1 failure open.');
    const ww = await w.tool(bob.access, 'whats_waiting');
    const it = (ww.data.items as { kind: string; say: string; link: string }[]).find((x) => x.kind === 'failures')!;
    expect(it.say).toMatch(/^1 failure to look at; first: task 80: /);
    // the list is Inbox → Jobs → Why tasks fail now (owner 2026-12-28: the Failures tab is gone)
    expect(it.link).toMatch(/\/#tasks\/failures$/);
  });
});

describe('voice helpers', () => {
  it('matchTask and matchStep by number, words and order', () => {
    const tasks = [{ key: 'PLAT-28', title: 'Resize staging node group' }, { key: 'OPS-3', title: 'Rotate the TLS certificate' }];
    expect(matchTask(tasks, 'task 28')).toEqual({ one: tasks[0] });
    expect(matchTask(tasks, 'plat-28')).toEqual({ one: tasks[0] });
    expect(matchTask(tasks, 'the tls certificate')).toEqual({ one: tasks[1] });
    expect(matchTask(tasks, '99')).toEqual({ none: true });
    const steps = [{ id: 'plan' }, { id: 'apply' }];
    expect(matchStep(steps, 'step 2')).toEqual({ id: 'apply' });
    expect(matchStep(steps, 'first')).toEqual({ id: 'plan' });
    expect(matchStep(steps, 'apply')).toEqual({ id: 'apply' });
    expect(matchStep(steps, '5')).toBeUndefined();
  });

  it('confirmations: once, for the person and grant, two minutes', async () => {
    let t = 0;
    const c = new Confirmations(() => t);
    const p = c.prepare({ person: 'bob', grant: 'g1', tool: 'x', summary: 's', run: () => ({ say: 'ok' }) });
    expect(p.id).toMatch(/^\d{4}$/);
    expect(() => c.take(p.id, 'anna', 'g1')).toThrow('not prepared by you');
    expect(() => c.take(p.id, 'bob', 'g2')).toThrow('not prepared by you');
    expect(c.take(p.id, 'bob', 'g1').tool).toBe('x');
    expect(() => c.take(p.id, 'bob', 'g1')).toThrow('nothing to confirm');
    const q = c.prepare({ person: 'bob', grant: 'g1', tool: 'x', summary: 's', run: () => ({ say: 'ok' }) });
    t += 120_001;
    expect(() => c.take(q.id, 'bob', 'g1')).toThrow('older than two minutes');
  });
});
