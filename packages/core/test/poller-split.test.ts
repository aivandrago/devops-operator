import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConnectionStore, SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, ConnectionService, Daemon, Operator, PollerHub, PollerRunner, Pollers, ScriptedModel, SourceReader, WebhookReceiver,
  type GiteaHttp, type Runner, type Script,
} from '../src/index.js';

const TOKEN = 'b'.repeat(40);
const OTHER = 'c'.repeat(40);
const API = 'https://git.example.com/api/v1/repos/acme/infra';

/** Gitea as far as the intake reads it (the same fake as gitea-intake.test.ts, read-only). */
function fakeGitea() {
  const g = {
    issues: [{ number: 7, title: 'Bump the AWS provider in infra', body: 'in dev', user: { login: 'anna' }, labels: [{ name: 'devops' }], state: 'open' }] as Record<string, any>[],
    comments: [] as { id: number; issue: number; body: string; user: string; created_at: string; updated_at: string }[],
    calls: [] as { method: string; path: string; auth: string }[],
    clock: Date.now(),
  };
  const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
  const shown = (c: (typeof g.comments)[number]) => ({ id: c.id, body: c.body, user: { login: c.user }, created_at: c.created_at, updated_at: c.updated_at, issue_url: `${API.replace('/api/v1/repos', '')}/issues/${c.issue}` });
  const f: GiteaHttp = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace('/api/v1', '');
    g.calls.push({ method: init.method, path: `${path}${u.search}`, auth: init.headers.Authorization! });
    const page = Number(u.searchParams.get('page') ?? 1);
    const paged = <T>(l: T[]) => l.slice((page - 1) * 50, page * 50);
    if (path === '/repos/acme/infra/issues' && init.method === 'GET') return ok(paged(g.issues.filter((i) => i.state === 'open')));
    if (path === '/repos/acme/infra/issues/comments') return ok(paged(g.comments.filter((c) => Date.parse(c.updated_at) >= Date.parse(u.searchParams.get('since')!))).map(shown));
    const m = /^\/repos\/acme\/infra\/issues\/(\d+)\/comments$/.exec(path);
    if (m && init.method === 'GET') return ok(paged(g.comments.filter((c) => c.issue === Number(m[1]))).map(shown));
    return ok({ message: 'not here' }, 404);
  };
  const said = (issue: number, user: string, body: string) => {
    const at = new Date(g.clock += 1000).toISOString();
    g.comments.push({ id: g.comments.length + 100, issue, body, user, created_at: at, updated_at: at });
  };
  return { g, f, said };
}

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
function catalogue(extra = '', policy = '') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-pollers-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', `metadata: { name: default }\nspec:\n  autonomy: auto\n${policy}`));
  writeFileSync(join(dir, 'pollers.yaml'), `${M} Credential
metadata: { name: gitea-intake, workspace: acme }
spec: { type: gitea-token, source: { store: gitea-write }, repositories: [acme/*] }
---
${M} Intake
metadata: { name: issues, workspace: acme }
spec: { type: gitea, credential: gitea-intake, repository: acme/infra, labels: [devops], coordinator: coordinator }
---
${M} Credential
metadata: { name: gitea-other, workspace: acme }
spec: { type: gitea-token, source: { store: gitea-other }, repositories: [acme/*] }
---
${M} Intake
metadata: { name: docs, workspace: acme }
spec: { type: gitea, credential: gitea-other, repository: acme/docs, labels: [devops], coordinator: coordinator }
${extra}`);
  const c = loadCatalogue(dir);
  expect(c.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  return c;
}

const script: Script = {
  structured: {
    triage: () => ({ summary: 's', playbook: 'none', environment: 'dev', inputs: [], questions: ['Which account?'], tags: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
};
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

/** Core as serve builds it with DOP_POLLERS=external: store, connections, daemon, sources, the hub and the API. */
function core(o: { mode?: 'inline' | 'external'; graceMs?: number; extra?: string; policy?: string } = {}) {
  const { g, f, said } = fakeGitea();
  const cat = catalogue(o.extra, o.policy);
  let clock = Date.now();
  const now = () => clock;
  const store = new SqliteStateStore(':memory:');
  const key = randomBytes(32);
  const cs = new ConnectionService({ connections: new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key), store, workspace: 'acme', catalogue: () => cat });
  cs.save({ name: 'gitea-write', provider: 'gitea', fields: { url: 'https://git.example.com', token: TOKEN } }, 'platform-lead');
  cs.save({ name: 'gitea-other', provider: 'gitea', fields: { url: 'https://git.example.com', token: OTHER } }, 'platform-lead');
  const pollers = new Pollers({ store });
  const hub = new PollerHub({ mode: o.mode ?? 'external', store, workspace: 'acme', now, graceMs: o.graceMs ?? 0, heartbeatMs: 1000, missed: 3 });
  hub.showOn(pollers);
  const operator = new Operator({ store, catalogue: cat, model: new ScriptedModel(script), workspace: 'acme', runner, owner: 'core-1' });
  const daemon = new Daemon({ operator, store, trackers: () => cs.trackers(f), pollers, pollerHub: hub, trackersWrite: () => false });
  const sources = new SourceReader({ store, catalogue: () => cat, workspace: 'acme', pollers, pollerHub: hub, alertmanager: (n, u) => cs.alertmanager(n, u) });
  hub.connect({ intakes: daemon, sources });
  const dir = mkdtempSync(join(tmpdir(), 'dop-pollers-tokens-'));
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const person = tokens.add('anna', ['platform-lead']);
  const pollerTokens = new ApiTokens(join(dir, 'poller-tokens.json'));
  const pt = pollerTokens.add('pods', ['pollers']);
  const sourcesOnly = pollerTokens.add('sources-pods', ['pollers', 'group:sources']);
  const receiverOnly = pollerTokens.add('edge', ['receiver']);
  const api = (x: { internalApart?: boolean } = {}) => new ApiServer({ store, operator, catalogue: cat, workspace: 'acme', tokens, pollers, pollerHub: hub, pollerTokens, ...x });
  return { g, f, said, store, hub, daemon, sources, pollers, operator, api, cs, cat, person, pt, sourcesOnly, receiverOnly, later: (ms: number) => { clock += ms; }, now };
}

const servers: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await s.close(); });

async function listen(s: ApiServer, internal = false): Promise<string> {
  const a = internal ? await s.listenInternal(0) : await s.listen(0);
  servers.push(s);
  return `http://127.0.0.1:${a.port}`;
}
const post = async (url: string, token: string, body: unknown, headers: Record<string, string> = {}) => {
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() as any };
};

describe('poller hub: who runs a poller', () => {
  it('inline mode: core runs everything, and a pod is refused', async () => {
    const c = core({ mode: 'inline' });
    expect(c.hub.inline('intakes', 'intake:gitea:issues')).toBe(true);
    expect(c.hub.status()).toBeUndefined();
    await expect(c.hub.beat('pods', [], { pod: 'p1', groups: ['intakes'] })).rejects.toThrow(/DOP_POLLERS=inline/);
  });

  it('external: waits the grace for a first pod, then runs it itself and says so; a pod takes over; a silent pod gives it back', async () => {
    const c = core({ graceMs: 10_000 });
    expect(c.hub.inline('intakes')).toBe(false);                          // within the grace: nobody yet, and no fallback said
    expect(c.store.auditOf(['pollers.fallback'])).toEqual([]);
    c.later(10_001);
    expect(c.hub.inline('intakes')).toBe(true);                           // the grace is over: core runs them
    expect(c.store.auditOf(['pollers.fallback']).map((r) => r.data)).toEqual([expect.objectContaining({ group: 'intakes', why: expect.stringContaining('no poller pod') })]);
    await c.hub.beat('pods', [], { pod: 'pollers-0', groups: ['intakes', 'sources'] });
    expect(c.hub.inline('intakes')).toBe(false);
    expect(c.hub.inline('sources', 'source:x')).toBe(false);
    expect(c.store.auditOf(['pollers.external']).map((r) => (r.data as any).pod)).toContain('pollers-0');
    expect(c.pollers.view().components.find((x) => x.id === 'intake:gitea:issues')).toBeUndefined(); // not registered until a tick
    await c.daemon.tick();
    expect(c.pollers.view().components.find((x) => x.id === 'intake:gitea:issues')!.where).toMatchObject({ at: 'pod', pod: 'pollers-0' });
    c.later(2_999);
    expect(c.hub.inline('intakes')).toBe(false);                          // two heartbeats missed: still the pod's
    c.later(2);
    expect(c.hub.inline('intakes')).toBe(true);                           // three: silent, core runs them again
    const fb = c.store.auditOf(['pollers.fallback']).at(-1)!.data as any;
    expect(fb.why).toMatch(/pollers-0 is silent .*3 heartbeats missed/);
    expect(c.hub.status()!.find((x) => x.group === 'intakes')).toMatchObject({ at: 'inline', fallback: true });
    const row = c.pollers.view().components.find((x) => x.id === 'intake:gitea:issues')!;
    expect(row.where).toMatchObject({ at: 'inline', note: expect.stringContaining('silent') });
    expect(c.pollers.view().placement.pods).toEqual([expect.objectContaining({ pod: 'pollers-0', silent: true })]);
  });

  it('gives each pod the sign-in of exactly the intakes it runs, nothing of the others', async () => {
    const c = core();
    const a = await c.hub.beat('pods', [], { pod: 'p-docs', groups: ['intakes'], only: ['intake:gitea:docs'] });
    expect(a.intakes.map((x) => x.id)).toEqual(['intake:gitea:docs']);
    expect(a.intakes[0]!.auth).toContain(OTHER);
    expect(JSON.stringify(a)).not.toContain(TOKEN);
    const b = await c.hub.beat('pods', [], { pod: 'p-all', groups: ['intakes'] });
    expect(b.intakes.map((x) => x.id)).toEqual(['intake:gitea:issues']);  // docs is p-docs's: never twice
    expect(JSON.stringify(b)).not.toContain(OTHER);
    const s = await c.hub.beat('pods', [], { pod: 'p-src', groups: ['sources'] });
    expect(s.intakes).toEqual([]);
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    // a token limited to sources may not take intakes
    await expect(c.hub.beat('sources-pods', ['sources'], { pod: 'p-x', groups: ['intakes'] })).rejects.toThrow(/may not run intakes/);
    // nothing of the secrets in the audit
    expect(JSON.stringify(c.store.auditRows(1, 10_000))).not.toContain(TOKEN);
    expect(JSON.stringify(c.store.auditRows(1, 10_000))).not.toContain(OTHER);
  });

  it('takes a push once: a retry with the same key changes nothing; a poller the pod does not run is refused', async () => {
    const c = core();
    await c.hub.beat('pods', [], { pod: 'p1', groups: ['intakes'], only: ['intake:gitea:issues'] });
    const push = { pod: 'p1', once: 'run1-0001', poller: 'intake:gitea:issues', kind: 'tickets', ms: 12, tickets: [{ key: 'acme/infra#7', title: 'Bump the AWS provider', requester: 'anna' }] };
    expect(await c.hub.push('pods', push)).toEqual({ ok: true });
    expect(await c.hub.push('pods', push)).toEqual({ ok: true, already: true });
    expect(c.store.getTask('acme/infra#7')).toMatchObject({ title: 'Bump the AWS provider', state: 'New' });
    expect(c.store.pollerRuns('intake:gitea:issues')).toHaveLength(1);
    await expect(c.hub.push('pods', { ...push, once: 'run1-0002', poller: 'intake:gitea:docs' })).rejects.toThrow(/not run by pod p1/);
    await expect(c.hub.push('other', { ...push, once: 'run1-0003' })).rejects.toThrow(/not said hello with this token/);
    await expect(c.hub.push('pods', { ...push, once: 'x' })).rejects.toThrow(/once/);
    // an error of the pod is shown, with no secret in it
    await c.hub.push('pods', { pod: 'p1', once: 'run1-0004', poller: 'intake:gitea:issues', kind: 'error', error: 'Gitea answered 502' });
    expect(c.store.pollerRuns('intake:gitea:issues')[0]).toMatchObject({ ok: false, error: 'Gitea answered 502' });
  });
});

describe('Run now (SPEC §11.1.2)', () => {
  const sessionOf = async (url: string, token: string) => (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  const asked = (url: string, id: string, cookie: string) => fetch(`${url}/api/pollers/${encodeURIComponent(id)}/run`, { method: 'POST', headers: { Cookie: cookie, 'X-DOP': '1', 'Content-Type': 'application/json' }, body: '{}' });

  it('a person asks; the pod that runs the intake gets it with its next heartbeat and reads it at once, once; an API token is refused; again within 30 s; the kill switch', async () => {
    const c = core();
    const url = await listen(c.api());
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined });
    expect((await pod.cycle()).ran.sort()).toEqual(['intake:gitea:docs', 'intake:gitea:issues']);
    await c.daemon.tick();                                                // the intakes are on the Pollers page now
    c.later(10);
    expect((await pod.cycle()).ran).toEqual([]);                          // not due
    const t = await post(`${url}/api/pollers/${encodeURIComponent('intake:gitea:issues')}/run`, c.person, {});
    expect(t.status).toBe(403);
    expect(t.body.error).toContain('spec.pollers.tokensRunNow');
    const cookie = await sessionOf(url, c.person);
    const r = await asked(url, 'intake:gitea:issues', cookie);
    expect(r.status).toBe(202);
    expect(await r.json()).toMatchObject({ poller: 'intake:gitea:issues', where: { at: 'pod', pod: 'pollers-0' }, said: 'poller pod pollers-0 runs it at its next heartbeat' });
    const before = c.g.calls.length;
    const r2 = await pod.cycle();
    expect(r2.assignment.now).toEqual(['intake:gitea:issues']);
    expect(r2.ran).toEqual(['intake:gitea:issues']);                      // docs keeps its interval
    expect(c.g.calls.slice(before).some((x) => x.path.startsWith('/repos/acme/infra/issues?'))).toBe(true);
    expect((await pod.cycle()).assignment.now).toBeUndefined();           // handed over once
    const r3 = await asked(url, 'intake:gitea:issues', cookie);
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toMatch(/^[1-9]\d*$/);
    expect(((await r3.json()) as { error: string }).error).toMatch(/once in 30 s, again in \d+ s/);
    c.store.addDeny('workspace:acme', 'stop (anna)');
    const r4 = await asked(url, 'intake:gitea:docs', cookie);
    expect(r4.status).toBe(409);
    expect(((await r4.json()) as { error: string }).error).toContain('the kill switch is on');
    expect(c.store.auditOf(['pollers.run']).map((x) => [x.actor, x.data])).toEqual([['anna', { poller: 'intake:gitea:issues', where: 'pod:pollers-0' }]]);
  });

  it('a token runs one when the Policy says so; comments go to the pod as their intake; a request no pod took is dropped after two minutes', async () => {
    const c = core({ policy: '  pollers: { tokensRunNow: true }\n' });
    const url = await listen(c.api());
    await c.hub.beat('pods', [], { pod: 'p1', groups: ['intakes'] });
    await c.daemon.tick();
    const t = await post(`${url}/api/pollers/${encodeURIComponent('intake:gitea:docs')}/run`, c.person, {});
    expect(t.status).toBe(202);
    c.hub.wake('comments:gitea:issues');
    c.hub.wake('watch:http');                                             // a wait is due in core already: nothing to hand over
    expect((await c.hub.beat('pods', [], { pod: 'p1', groups: ['intakes'] })).now?.sort()).toEqual(['intake:gitea:docs', 'intake:gitea:issues']);
    c.hub.wake('intake:gitea:docs');
    c.later(120_001);
    expect((await c.hub.beat('pods', [], { pod: 'p1', groups: ['intakes'] })).now).toBeUndefined();
  });
});

describe('poller tokens: the internal API and nothing else', () => {
  it('a poller token opens no other route; a person\'s token does not open the internal API', async () => {
    const c = core();
    const url = await listen(c.api());
    for (const p of ['/api/tasks', '/api/me', '/api/pollers', '/api/inbox']) {
      expect((await fetch(`${url}${p}`, { headers: { Authorization: `Bearer ${c.pt}` } })).status, p).toBe(401);
    }
    expect((await post(`${url}/api/tasks/acme%2Finfra%237/approve`, c.pt, { step: 'apply' })).status).toBe(401);
    expect((await post(`${url}/api/config/apply`, c.pt, {})).status).toBe(401);
    expect((await post(`${url}/api/session`, c.pt, { token: c.pt })).status).toBe(401);
    expect((await post(`${url}/api/internal/pollers/beat`, c.person, { pod: 'p1', groups: ['intakes'] })).status).toBe(401);
    expect((await post(`${url}/api/internal/pollers/beat`, c.receiverOnly, { pod: 'p1', groups: ['intakes'] })).status).toBe(403);
    expect((await post(`${url}/api/internal/pollers/beat`, c.sourcesOnly, { pod: 'p1', groups: ['intakes'] })).status).toBe(403);
    const ok = await post(`${url}/api/internal/pollers/beat`, c.pt, { pod: 'p1', groups: ['intakes'] });
    expect(ok.status).toBe(200);
    expect(ok.body.intakes.map((x: { id: string }) => x.id).sort()).toEqual(['intake:gitea:docs', 'intake:gitea:issues']);
    expect(c.store.auditOf(['pollers.refused']).length).toBeGreaterThan(0);
  });

  it('with an internal port, the dashboard\'s port refuses the internal API and the internal port serves nothing else', async () => {
    const c = core();
    const s = c.api({ internalApart: true });
    const url = await listen(s);
    const inner = `http://127.0.0.1:${(await s.listenInternal(0)).port}`;
    expect((await post(`${url}/api/internal/pollers/beat`, c.pt, { pod: 'p1', groups: ['intakes'] })).status).toBe(404);
    expect((await post(`${inner}/api/internal/pollers/beat`, c.pt, { pod: 'p1', groups: ['intakes'] })).status).toBe(200);
    expect((await fetch(`${inner}/api/session`)).status).toBe(404);
    expect((await fetch(`${inner}/`)).status).toBe(404);
  });
});

describe('poller pod end to end, on localhost', () => {
  it('a ticket the pod reads becomes a task in core; comments come the same way; core does not poll Gitea while the pod beats; a silent pod hands it back', async () => {
    const c = core();
    const url = await listen(c.api());
    const log: string[] = [];
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, log: (s) => log.push(s), sleep: async () => undefined });
    const r1 = await pod.cycle();
    expect(r1.errors).toEqual([]);
    expect(r1.ran.sort()).toEqual(['intake:gitea:docs', 'intake:gitea:issues']);
    expect(c.store.getTask('acme/infra#7')).toMatchObject({ title: 'Bump the AWS provider in infra', state: 'New' });
    expect(c.g.calls.filter((x) => x.path.startsWith('/repos/acme/infra/issues?')).every((x) => x.auth === `token ${TOKEN}`)).toBe(true);

    // core's loop: triage runs (the model), but Gitea is not asked by core: the pod reads it
    const before = c.g.calls.length;
    const t = await c.daemon.tick();
    expect(t.errors).toEqual([]);
    expect(t.picked).toEqual([]);
    expect(t.ran).toEqual({ 'acme/infra#7': 'Clarifying' });
    expect(c.g.calls.length).toBe(before);

    // the requester answers on the issue: the pod reads it with core's plan, core hears it
    c.said(7, 'anna', 'the eu-west-1 account');
    c.later(10);
    const r2 = await pod.cycle();
    expect(r2.ran).toEqual([]);                                           // not due yet
    (pod as unknown as { next: Map<string, number> }).next.clear();
    const r3 = await pod.cycle();
    expect(r3.errors).toEqual([]);
    expect(c.store.auditOf(['ticket.comment'], { task: 'acme/infra#7' }).map((r) => (r.data as { text: string }).text)).toEqual(['the eu-west-1 account']);
    expect(c.operator.answered('acme/infra#7')).toBe(true);
    const row = c.pollers.view().components.find((x) => x.id === 'comments:gitea:issues')!;
    expect(row).toMatchObject({ today: expect.objectContaining({ read: 1, byModel: 1 }), where: { at: 'pod', pod: 'pollers-0' }, on: true, why: '1 open' });

    // the pod stops: after three missed heartbeats core polls Gitea itself again
    c.later(3_001);
    const n = c.g.calls.length;
    await c.daemon.tick();
    expect(c.g.calls.length).toBeGreaterThan(n);
    expect(c.store.auditOf(['pollers.fallback']).at(-1)!.data).toMatchObject({ group: 'intakes' });
    expect(JSON.stringify(log)).not.toContain(TOKEN);
  });

  it('an Alertmanager source read by the pod becomes findings in core; its sign-in goes only to the pod that reads it', async () => {
    const am = http.createServer((req, res) => {
      res.writeHead(req.headers.authorization === 'Bearer am-secret-token-123' ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ fingerprint: 'f1', labels: { alertname: 'DiskFull', severity: 'critical', instance: 'db-1:9100' }, annotations: { summary: 'disk 95%' }, startsAt: '2026-12-18T09:00:00Z' }]));
    });
    await new Promise<void>((r) => am.listen(0, '127.0.0.1', r));
    servers.push({ close: () => new Promise((r) => am.close(() => r())) });
    const amUrl = `http://127.0.0.1:${(am.address() as AddressInfo).port}`;
    const c = core({ extra: `---\n${M} Credential\nmetadata: { name: am, workspace: acme }\nspec: { type: alertmanager-auth, source: { store: alertmanager } }\n---\n${M} Source\nmetadata: { name: prom, workspace: acme }\nspec: { type: alertmanager, credential: am }\n` });
    const url = await listen(c.api());
    // no stored connection yet: nothing to hand over (core reads it and shows why it cannot)
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['sources'], sleep: async () => undefined });
    expect((await pod.cycle()).assignment.sources).toEqual([]);
    c.cs.save({ name: 'alertmanager', provider: 'alertmanager', fields: { url: amUrl, token: 'am-secret-token-123' } }, 'platform-lead');
    const r = await pod.cycle();
    expect(r.errors).toEqual([]);
    expect(r.assignment.sources).toEqual([expect.objectContaining({ id: 'source:prom', alertmanager: { url: amUrl, token: 'am-secret-token-123' } })]);
    expect(c.store.listFindings({ workspace: 'acme' }).filter((f) => f.kind === 'alert').map((f) => f.data.alert)).toEqual(['DiskFull']);
    expect(c.sources.state('prom')).toMatchObject({ ok: true, firing: 1 });
    // core's own tick does not ask the Alertmanager while the pod reads it
    await c.sources.tick();
    expect(c.pollers.view().components.find((x) => x.id === 'source:prom')!.where).toMatchObject({ at: 'pod', pod: 'pollers-0' });
    // a pod for intakes never gets the Alertmanager's sign-in
    const other = await post(`${url}/api/internal/pollers/beat`, c.pt, { pod: 'intakes-0', groups: ['intakes'] });
    expect(JSON.stringify(other.body)).not.toContain('am-secret-token-123');
  });
});

describe('receiver: the webhook on its own address', () => {
  it('forwards a webhook with the source token to core; a wrong source token is refused by core; nothing else is served', async () => {
    const c = core({ extra: `---\n${M} Source\nmetadata: { name: pushed, workspace: acme }\nspec: { type: alertmanager, alertmanager: { receive: true } }\n` });
    const dir = mkdtempSync(join(tmpdir(), 'dop-src-tokens-'));
    const sourceTokens = new ApiTokens(join(dir, 'source-tokens.json'));
    const st = sourceTokens.add('pushed', ['source:pushed'], 'dopam_');
    const s = new ApiServer({ store: c.store, operator: c.operator, catalogue: c.cat, workspace: 'acme', tokens: new ApiTokens(join(dir, 'api-tokens.json')), pollerTokens: new ApiTokens(join(dir, 'p.json')), sourceTokens, sources: c.sources, internalApart: true });
    const pt = new ApiTokens(join(dir, 'p.json')).add('edge', ['receiver']);
    await s.listen(0);
    servers.push(s);
    const inner = `http://127.0.0.1:${(await s.listenInternal(0)).port}`;
    const rcv = new WebhookReceiver({ core: inner, token: pt });
    const at = await rcv.listen(0);
    servers.push(rcv);
    const hook = { version: '4', receiver: 'dop', status: 'firing', alerts: [{ status: 'firing', fingerprint: 'abc1', labels: { alertname: 'Down', instance: 'web-1:80' }, annotations: {}, startsAt: '2026-12-18T09:00:00Z' }] };
    const send = (token: string) => post(`http://127.0.0.1:${at.port}/api/sources/pushed/alertmanager`, token, hook);
    const good = await send(st);
    expect(good).toMatchObject({ status: 200, body: { ok: true, firing: 1 } });
    expect((await send('dopam_wrong-token-of-enough-length')).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${at.port}/api/tasks`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${at.port}/`)).status).toBe(404);
    // a poller token without the receiver role cannot forward
    const plain = new ApiTokens(join(dir, 'p.json')).add('pods', ['pollers']);
    expect((await post(`${inner}/api/internal/receiver/sources/pushed/alertmanager`, plain, hook, { 'X-DOP-Source-Authorization': `Bearer ${st}` })).status).toBe(403);
  });
});

/**
 * The store cluster as the pollers see it (DOP_POLLERS_CLUSTER=on): leases with fences, marks once, fenced writes.
 * `away` makes every call fail as an unreachable cluster does; `steal` gives a lease to another pod after its grant.
 */
function fakeCluster() {
  const leases = new Map<string, { owner: string; fence: number; exp: number }>();
  const sets = new Map<string, Set<string>>();
  let fence = 0;
  const f = { away: false, steal: undefined as string | undefined, calls: [] as string[], leases, sets, now: () => Date.now() };
  const down = () => { if (f.away) throw Object.assign(new Error('KURWA_CONN: no replica answers'), { code: 'KURWA_CONN' }); };
  const client = {
    async leaseAcquire(key: string, owner: string, ttlMs: number) {
      down();
      f.calls.push(`acquire ${key} ${owner}`);
      const l = leases.get(key);
      if (l && l.owner !== owner && l.exp > f.now()) return { ok: false, fence: l.fence, owner: l.owner, exp: l.exp };
      const g = { owner, fence: l && l.owner === owner && l.exp > f.now() ? l.fence : ++fence, exp: f.now() + ttlMs };
      leases.set(key, g);
      return { ok: true, ...g };
    },
    async leaseRelease(key: string, owner: string, fn: number) {
      down();
      const l = leases.get(key);
      if (l && l.owner === owner && l.fence === fn) leases.delete(key);
      return true;
    },
    async fenced(lease: { key: string; owner: string; fence: number }, method: string, set: string, key: string) {
      down();
      if (f.steal && set.endsWith('fx.poller_push')) { leases.set(lease.key, { owner: f.steal, fence: ++fence, exp: f.now() + 60_000 }); }
      const l = leases.get(lease.key);
      if (!l || l.owner !== lease.owner || l.fence !== lease.fence || l.exp <= f.now()) throw Object.assign(new Error('KURWA_FENCED: the lease is not held'), { code: 'KURWA_FENCED' });
      expect(method).toBe('setMark');
      f.calls.push(`mark ${set} ${key}`);
      const s = sets.get(set) ?? new Set<string>();
      sets.set(set, s);
      if (s.has(key)) return false;
      s.add(key);
      return true;
    },
  };
  return { f, client };
}

describe('poller pods with the store cluster (DOP_POLLERS_CLUSTER=on)', () => {
  const ISSUES = 'intake:gitea:issues';

  it('a pod takes each poller\'s lease and marks its period once: started again in the same period it does not read again', async () => {
    const c = core();
    const url = await listen(c.api());
    const { f, client } = fakeCluster();
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined, cluster: client, clusterNs: 'hs.' });
    const r1 = await pod.cycle();
    expect(r1.errors).toEqual([]);
    expect(r1.ran.sort()).toEqual(['intake:gitea:docs', ISSUES]);
    expect(c.store.getTask('acme/infra#7')).toBeDefined();
    expect(f.leases.get(`hs.poller.${ISSUES}`)).toMatchObject({ owner: 'pollers-0' });
    expect([...f.sets.get('hs.fx.poller_period')!].some((k) => k.startsWith(`${ISSUES}@`))).toBe(true);
    // every push was a fenced mark first
    expect(f.sets.get('hs.fx.poller_push')!.size).toBeGreaterThan(0);
    expect(pod.gate).toMatchObject({ runs: 2, skippedOnce: 0, fallbacks: 0 });
    // the pod starts again (a new process, the same name): the period ran already, Gitea is not asked again
    const calls = c.g.calls.length;
    const again = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined, cluster: client, clusterNs: 'hs.' });
    const r2 = await again.cycle();
    expect(r2.ran).toEqual([]);
    expect(r2.skipped!.sort()).toEqual([`intake:gitea:docs: this period ran already`, `${ISSUES}: this period ran already`]);
    expect(c.g.calls.length).toBe(calls);
    expect(again.gate.skippedOnce).toBe(2);
    await again.releaseLeases();
    expect(f.leases.size).toBe(0);
  });

  it('a poller whose lease another pod holds is not run here', async () => {
    const c = core();
    const url = await listen(c.api());
    const { f, client } = fakeCluster();
    f.leases.set(`poller.${ISSUES}`, { owner: 'pollers-9', fence: 99, exp: Date.now() + 60_000 });
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined, cluster: client });
    const r = await pod.cycle();
    expect(r.ran).toEqual(['intake:gitea:docs']);
    expect(r.skipped).toEqual([`${ISSUES}: run by pollers-9`]);
    expect(c.store.getTask('acme/infra#7')).toBeUndefined();
    expect(pod.gate.skippedHeld).toBe(1);
  });

  it('a pod that lost its lease before the push drops what it read instead of pushing it late', async () => {
    const c = core();
    const url = await listen(c.api());
    const { f, client } = fakeCluster();
    f.steal = 'pollers-1';
    const log: string[] = [];
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined, log: (s) => log.push(s), cluster: client });
    const r = await pod.cycle();
    expect(r.ran.sort()).toEqual(['intake:gitea:docs', ISSUES]);
    expect(c.store.getTask('acme/infra#7')).toBeUndefined();
    expect(pod.gate.dropped).toBeGreaterThan(0);
    expect(log.join('\n')).toMatch(/lost its lease in the store cluster .* dropped, not pushed late/);
  });

  it('the cluster away: core\'s API decides as without it, counted; tried again after 30 s', async () => {
    const c = core();
    const url = await listen(c.api());
    const { f, client } = fakeCluster();
    f.away = true;
    let t = Date.now();
    const log: string[] = [];
    const pod = new PollerRunner({ core: url, token: c.pt, pod: 'pollers-0', groups: ['intakes'], serviceFetch: c.f as never, sleep: async () => undefined, log: (s) => log.push(s), cluster: client, now: () => t });
    const r = await pod.cycle();
    expect(r.errors).toEqual([]);
    expect(r.ran.sort()).toEqual(['intake:gitea:docs', ISSUES]);
    expect(c.store.getTask('acme/infra#7')).toBeDefined();
    expect(pod.gate.fallbacks).toBe(1);
    expect(log.filter((l) => /store cluster: KURWA_CONN.*core decides alone for 30 s/.test(l))).toHaveLength(1);
    // within 30 s the cluster is not asked at all; after, it is again
    f.away = false;
    (pod as unknown as { next: Map<string, number> }).next.clear();
    t += 10_000;
    await pod.cycle();
    expect(f.calls).toEqual([]);
    (pod as unknown as { next: Map<string, number> }).next.clear();
    t += 30_000;
    await pod.cycle();
    expect(f.calls.some((x) => x.startsWith('acquire poller.'))).toBe(true);
  });
});
