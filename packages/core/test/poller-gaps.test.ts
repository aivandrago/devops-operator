/**
 * The gaps of the pollers split (SPEC §11.1.1): the waits as a `checks` group, the pollers through core's egress proxy,
 * the receiver's own limits and its replicas.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ApiServer, ApiTokens, EgressProxy, Operator, PollerHub, PollerRunner, Pollers, PushError, ScriptedModel, SourceReader, Watcher, WebhookReceiver,
  pollerEgressHosts, proxyFetch, signedDeps,
  type CoreFetch, type ProbeDeps, type RemoteCheck, type Runner, type WatchEvent,
} from '../src/index.js';

const T0 = Date.UTC(2026, 11, 18, 9);
const GH_TOKEN = 'ghp_wait_token_0123456789abcdef';

const closers: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const c of closers.splice(0)) await c.close(); });

/** Core's poller hub, as the internal API answers a pod: beat and push, with their refusals as HTTP statuses. */
function bridge(hub: PollerHub, token = 'pods', groups: string[] = []): CoreFetch {
  return async (url, init) => {
    const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
    try {
      const r = url.endsWith('/beat') ? await hub.beat(token, groups, body) : await hub.push(token, body);
      return { status: 200, text: async () => JSON.stringify(r) };
    } catch (e) {
      return { status: e instanceof PushError ? e.status : 500, text: async () => JSON.stringify({ error: (e as Error).message }) };
    }
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Core with waits and DOP_POLLERS=external; core's own probe only records that it was asked. */
function checksCore() {
  const clock = { t: T0 };
  const now = () => clock.t;
  const store = new SqliteStateStore(':memory:', { now });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing' });
  const pollers = new Pollers({ store });
  const coreCalls: string[] = [];
  const deps: ProbeDeps = { fetch: async (_s, url) => { coreCalls.push(url); return new Response('', { status: 503 }); } };
  const events: WatchEvent[] = [];
  const watcher = new Watcher({
    store, pollers, deps, now, notify: (e) => { events.push(e); },
    signIn: (s) => (s === 'github' ? { base: 'https://api.github.com', headers: { Authorization: `Bearer ${GH_TOKEN}` } } : undefined),
  });
  const hub = new PollerHub({ mode: 'external', store, workspace: 'acme', now, graceMs: 0, heartbeatMs: 1000, missed: 3 });
  hub.showOn(pollers);
  hub.connect({ checks: watcher });
  watcher.placedBy(hub);
  return { clock, now, store, pollers, watcher, hub, coreCalls, events };
}

describe('waits as a checks group', () => {
  it('a checks pod gets only the due waits of its group, each with the sign-in of its own service; core keeps the state and the wake-up', async () => {
    const c = checksCore();
    const gh = c.watcher.add('PLAT-1', 'pr', 'github-checks', 'acme/infra#812', '1h');
    const web = c.watcher.add('PLAT-1', 'pr', 'http', 'https://status.acme.io/health', '1h');
    const clockOnly = c.watcher.add('PLAT-1', 'pr', 'until', new Date(T0 + 3_600_000).toISOString(), '2h');
    const seen: { url: string; auth?: string }[] = [];
    const checkFetch = async (url: string, init?: RequestInit) => {
      seen.push({ url, ...((init?.headers as Record<string, string> | undefined)?.Authorization ? { auth: (init!.headers as Record<string, string>).Authorization } : {}) });
      if (url.endsWith('/pulls/812')) return json({ head: { sha: 'abc1234' } });
      if (url.includes('/check-runs')) return json({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] });
      return new Response('', { status: 503 });
    };
    const log: string[] = [];
    const pod = new PollerRunner({ core: 'http://core:8771', token: 'x'.repeat(40), pod: 'checks-0', groups: ['checks'], coreFetch: bridge(c.hub), checkFetch, now: c.now, log: (s) => log.push(s), sleep: async () => undefined });

    const r = await pod.cycle();
    expect(r.errors).toEqual([]);
    const a = r.assignment;
    expect(a.intakes).toEqual([]);
    expect(a.checks.map((x: RemoteCheck) => [x.id, x.watch]).sort()).toEqual([['watch:github-checks', gh.id], ['watch:http', web.id]]); // never the clock-only kind
    expect(a.checks.find((x) => x.kind === 'github-checks')!.signIn).toEqual({ base: 'https://api.github.com', headers: { Authorization: `Bearer ${GH_TOKEN}` } });
    expect(a.checks.find((x) => x.kind === 'http')!.signIn).toBeUndefined();
    // the token goes to GitHub only, never to the URL of an http wait
    expect(seen.filter((x) => x.url.startsWith('https://api.github.com/')).every((x) => x.auth === `Bearer ${GH_TOKEN}`)).toBe(true);
    expect(seen.find((x) => x.url.startsWith('https://status.acme.io'))).toEqual({ url: 'https://status.acme.io/health' });

    // core took what the pod saw exactly as its own look: CI green ends the wait, the endpoint keeps waiting with backoff
    expect(c.events.map((e) => [e.watch, e.outcome, e.summary])).toEqual([[gh.id, 'fired', 'CI green, 1/1 checks']]);
    expect(c.store.getWatch(web.id)).toMatchObject({ status: 'active', attempts: 1, nextAt: T0 + 30_000, result: { summary: 'https://status.acme.io/health answered 503' } });
    expect(c.pollers.view().components.find((x) => x.id === 'watch:http')).toMatchObject({ where: { at: 'pod', pod: 'checks-0' }, today: expect.objectContaining({ read: 1, byCode: 1 }) });

    // core's tick: no probe of its own for what the pod looks at; the clock-only wait stays core's
    await c.watcher.tick();
    expect(c.coreCalls).toEqual([]);
    expect(c.store.getWatch(clockOnly.id)).toMatchObject({ status: 'active', attempts: 1 });
    expect((await pod.cycle()).assignment.checks).toEqual([]);           // nothing due now

    // the deadline is core's: a wait past it ends as a timeout, the pod never gets it
    const short = c.watcher.add('PLAT-1', 'pr', 'http', 'https://slow.acme.io/', '60s');
    c.clock.t += 61_000;
    await pod.beat();                                                      // stays live
    const ended = await c.watcher.tick();
    expect(ended.map((e) => [e.watch, e.outcome])).toEqual([[short.id, 'timeout']]);
    expect((await c.hub.beat('pods', [], { pod: 'checks-0', groups: ['checks'] })).checks.map((x) => x.watch)).toEqual([web.id]);

    // the pod goes silent: after three missed heartbeats core looks itself again, with the same backoff
    c.clock.t += 3_001;
    await c.watcher.tick();
    expect(c.coreCalls).toEqual(['https://status.acme.io/health']);
    expect(c.store.auditOf(['pollers.fallback']).at(-1)!.data).toMatchObject({ group: 'checks' });
    expect(JSON.stringify(log)).not.toContain(GH_TOKEN);
    expect(JSON.stringify(c.store.auditRows(1, 10_000))).not.toContain(GH_TOKEN);
  });

  it('a wait handed to one pod is not handed to another, nor taken from it; a token for intakes may not run checks; a result is checked', async () => {
    const c = checksCore();
    const web = c.watcher.add('PLAT-1', 'pr', 'http', 'https://status.acme.io/health', '1h');
    await c.hub.beat('pods', [], { pod: 'checks-0', groups: ['checks'] });
    expect((await c.watcher.remoteChecks('checks-1', () => true, 3000)).map((x) => x.watch)).toEqual([]);
    await expect(c.watcher.takeCheck('checks-1', web.id, 'http', { state: 'ok', summary: 'x' })).rejects.toThrow(/not handed to pod checks-1/);
    await expect(c.hub.beat('intakes-only', ['intakes'], { pod: 'p-x', groups: ['checks'] })).rejects.toThrow(/may not run checks/);
    const push = (b: Record<string, unknown>) => c.hub.push('pods', { pod: 'checks-0', poller: 'watch:http', ...b });
    await expect(push({ once: 'run-0001', kind: 'probe', watch: web.id, state: 'green', summary: 'x' })).rejects.toThrow(/state/);
    await expect(push({ once: 'run-0002', kind: 'probe', state: 'ok', summary: 'x' })).rejects.toThrow(/watch/);
    // an error counts towards the five in a row, like core's own
    expect(await push({ once: 'run-0003', kind: 'error', watch: web.id, error: 'connect ECONNREFUSED' })).toEqual({ ok: true });
    expect(c.store.getWatch(web.id)).toMatchObject({ errors: 1, status: 'active' });
    expect(await push({ once: 'run-0003', kind: 'error', watch: web.id, error: 'connect ECONNREFUSED' })).toEqual({ ok: true, already: true });
    // a wait that ended meanwhile (a webhook fired it) takes nothing
    c.clock.t += 30_000;
    await c.hub.beat('pods', [], { pod: 'checks-0', groups: ['checks'] });
    await c.watcher.fire(web.id, 'deployed', 'webhook');
    expect(await push({ once: 'run-0004', kind: 'probe', watch: web.id, state: 'pending', summary: 'answered 503' })).toEqual({ ok: true });
    expect(c.store.getWatch(web.id)).toMatchObject({ status: 'fired' });
  });

  it('inline (no hub): GitHub and Jira waits sign in with the stored connection, only on their own origin', async () => {
    const got: { url: string; auth?: string }[] = [];
    const deps = signedDeps({ jira: { base: 'https://acme.atlassian.net/', headers: { Authorization: 'Basic abc' } } }, async (url, init) => {
      got.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
      return json({ fields: { status: { name: 'Done', statusCategory: { key: 'done' } } } });
    });
    expect(deps.jiraBase).toBe('https://acme.atlassian.net');
    await deps.fetch('jira', 'https://acme.atlassian.net/rest/api/3/issue/PLAT-1?fields=status');
    await deps.fetch('jira', 'https://evil.example/rest/api/3/issue/PLAT-1');
    await deps.fetch('http', 'https://acme.atlassian.net/status');
    expect(got).toEqual([
      { url: 'https://acme.atlassian.net/rest/api/3/issue/PLAT-1?fields=status', auth: 'Basic abc' },
      { url: 'https://evil.example/rest/api/3/issue/PLAT-1', auth: undefined },
      { url: 'https://acme.atlassian.net/status', auth: undefined },
    ]);
  });
});

describe('poller egress through core\'s proxy', () => {
  it('the allow-list of an assignment: exactly the hosts of what the pod runs', () => {
    const x = pollerEgressHosts({
      intakes: [
        { id: 'intake:jira:j', source: 'jira:j', intake: 'j', spec: { type: 'jira', site: 'https://acme.atlassian.net' }, auth: 'a:b', everyMs: 1 },
        { id: 'intake:linear:l', source: 'linear:l', intake: 'l', spec: { type: 'linear' }, auth: 'k', everyMs: 1 },
        { id: 'intake:gitea:g', source: 'gitea:g', intake: 'g', spec: { type: 'gitea' }, auth: JSON.stringify({ url: 'https://git.example.com:3000', token: 't' }), everyMs: 1 },
      ],
      sources: [
        { id: 'source:prom', source: 'prom', everyMs: 1, mark: '1', alertmanager: { url: 'http://alertmanager.monitoring.svc:9093' } },
        { id: 'source:skt', source: 'skt', everyMs: 1, mark: '1', kube: { title: 'SKT', group: 'g', version: 'v1', plurals: ['x'] } },
      ],
      checks: [
        { id: 'watch:http', watch: 1, kind: 'http', spec: { url: 'https://status.acme.io/health', code: '2xx' }, deadline: 1 },
        { id: 'watch:github-checks', watch: 2, kind: 'github-checks', spec: { repo: 'a/b', pr: '1' }, deadline: 1 },
        { id: 'watch:dns', watch: 3, kind: 'dns', spec: { name: 'x', type: 'A', value: '1.2.3.4' }, deadline: 1 },
      ],
    }, { host: '10.43.0.1', port: 443 });
    expect(x).toEqual({
      hosts: ['10.43.0.1', 'acme.atlassian.net', 'alertmanager.monitoring.svc', 'api.github.com', 'api.linear.app', 'git.example.com', 'status.acme.io'],
      ports: [443, 3000, 9093],
    });
  });

  it('a pod reads its Alertmanager through the proxy with its own sign-in; another host is refused; a silent pod\'s sign-in is taken back', async () => {
    const amHits: string[] = [];
    const am = http.createServer((req, res) => {
      amHits.push(String(req.headers.authorization));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([{ fingerprint: 'f1', labels: { alertname: 'DiskFull', severity: 'critical', instance: 'db-1:9100' }, annotations: {}, startsAt: '2026-12-18T09:00:00Z' }]));
    });
    await new Promise<void>((r) => am.listen(0, '127.0.0.1', r));
    closers.push({ close: () => new Promise((r) => am.close(() => r())) });
    const other = http.createServer((_q, res) => { res.end('should not be reached'); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    closers.push({ close: () => new Promise((r) => other.close(() => r())) });
    const amUrl = `http://127.0.0.1:${(am.address() as AddressInfo).port}`;

    const denied: string[] = [];
    const proxy = new EgressProxy({ allowLoopback: true, onDenied: (d) => denied.push(`${d.task} ${d.host}:${d.port} ${d.why}`) });
    await proxy.listen({ port: 0, host: '127.0.0.1' });
    closers.push(proxy);
    const proxyUrl = `http://127.0.0.1:${proxy.address()!.port}`;

    let clock = T0;
    const store = new SqliteStateStore(':memory:', { now: () => clock });
    const took: unknown[] = [];
    const hub = new PollerHub({ mode: 'external', store, workspace: 'acme', now: () => clock, graceMs: 0, heartbeatMs: 1000, missed: 3, egress: { proxy, url: proxyUrl } });
    hub.connect({
      sources: {
        remoteSources: () => [{ id: 'source:prom', source: 'prom', everyMs: 60_000, mark: '1', alertmanager: { url: amUrl, token: 'am-secret-token-123' } }],
        takeLists: () => undefined,
        takeAlerts: (_n, alerts) => { took.push(alerts); },
        takeError: (n, e) => { took.push(`${n}: ${e}`); },
      },
    });
    const pod = new PollerRunner({ core: 'http://core:8771', token: 'x'.repeat(40), pod: 'src-0', groups: ['sources'], coreFetch: bridge(hub), now: () => clock, sleep: async () => undefined });
    const r = await pod.cycle();
    expect(r.errors).toEqual([]);
    expect(r.assignment.egress).toEqual({ url: proxyUrl, user: 'poller-src-0', token: expect.any(String) });
    expect(took).toEqual([[expect.objectContaining({ fingerprint: 'f1' })]]);
    expect(amHits).toEqual(['Bearer am-secret-token-123']);              // the sign-in of the Alertmanager went through the tunnel

    const route = r.assignment.egress!;
    const via = proxyFetch(route);
    const otherUrl = `http://127.0.0.1:${(other.address() as AddressInfo).port}/`;
    await expect(via(otherUrl)).rejects.toThrow(/egress proxy refused 127\.0\.0\.1:\d+: HTTP 403 egress: port \d+ is not allowed/);
    await expect(via('https://evil.example/x')).rejects.toThrow(/egress proxy refused evil\.example:443/);
    expect(denied).toEqual([expect.stringMatching(/^poller-src-0 127\.0\.0\.1:\d+ port \d+ is not allowed$/), 'poller-src-0 evil.example:443 port 443 is not allowed']);

    // the pod goes silent; the next heartbeat of any pod takes its sign-in back
    clock += 3_001;
    await hub.beat('pods', [], { pod: 'src-1', groups: ['sources'] });
    await expect(via(`${amUrl}/api/v2/alerts`)).rejects.toThrow(/egress proxy refused/);
  });
});

// ---------------------------------------------------------------- the receiver

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const script = { structured: {}, agent: () => ({ calls: [], text: 'ok' }) };
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });
const hook = { version: '4', receiver: 'dop', status: 'firing', alerts: [{ status: 'firing', fingerprint: 'abc1', labels: { alertname: 'Down', instance: 'web-1:80' }, annotations: {}, startsAt: '2026-12-18T09:00:00Z' }] };
const post = async (url: string, token: string, body: unknown) => {
  const r = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { status: r.status, retryAfter: r.headers.get('retry-after'), body: await r.json() as Record<string, unknown> };
};

describe('receiver: limits and replicas', () => {
  /** A receiver in front of a core that answers 200 to every webhook. */
  async function edge(limits: ConstructorParameters<typeof WebhookReceiver>[0]['limits'], now: () => number) {
    const forwarded: string[] = [];
    const rcv = new WebhookReceiver({ core: 'http://core:8771', token: 't'.repeat(40), limits, now, fetch: async (url) => { forwarded.push(url); return { status: 200, text: async () => '{"ok":true}' }; } });
    const at = await rcv.listen(0);
    closers.push(rcv);
    return { url: (s: string) => `http://127.0.0.1:${at.port}/api/sources/${s}/alertmanager`, forwarded };
  }

  it('a token bucket per source and one for all: 429 with Retry-After, before core sees it', async () => {
    let clock = T0;
    const e = await edge({ perSource: { perSec: 0.5, burst: 2 }, global: { perSec: 100, burst: 3 } }, () => clock);
    expect((await post(e.url('a'), 'dopam_x', hook)).status).toBe(200);
    expect((await post(e.url('a'), 'dopam_x', hook)).status).toBe(200);
    const third = await post(e.url('a'), 'dopam_x', hook);
    expect(third).toMatchObject({ status: 429, retryAfter: '2', body: { error: expect.stringContaining('source a') } });
    expect((await post(e.url('b'), 'dopam_x', hook)).status).toBe(200);   // another source has its own bucket
    const all = await post(e.url('c'), 'dopam_x', hook);                 // but all together are over 3
    expect(all).toMatchObject({ status: 429, body: { error: expect.stringContaining('all sources') } });
    expect(e.forwarded).toHaveLength(3);
    clock += 2_000;
    expect((await post(e.url('a'), 'dopam_x', hook)).status).toBe(200);   // refilled
  });

  it('refuses a body over its limit before core sees it', async () => {
    const e = await edge({ maxBytes: 200 }, Date.now);
    const big = JSON.stringify({ ...hook, pad: 'x'.repeat(500) });
    expect(await post(e.url('a'), 'dopam_x', big)).toMatchObject({ status: 413, body: { error: expect.stringContaining('at most 200 bytes') } });
    expect(e.forwarded).toEqual([]);
    expect(() => new WebhookReceiver({ core: 'http://x', token: 't', limits: { global: { perSec: 0, burst: 1 } } })).toThrow(/rate above 0/);
  });

  it('two receivers, the same webhook through both: core takes it once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rcv-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    writeFileSync(join(dir, 'pushed.yaml'), `${M} Source\nmetadata: { name: pushed, workspace: acme }\nspec: { type: alertmanager, alertmanager: { receive: true } }\n`);
    const cat = loadCatalogue(dir);
    expect(cat.invalid).toEqual([]);
    const store = new SqliteStateStore(':memory:');
    const pollers = new Pollers({ store });
    const sources = new SourceReader({ store, catalogue: () => cat, workspace: 'acme', pollers });
    const operator = new Operator({ store, catalogue: cat, model: new ScriptedModel(script as never), workspace: 'acme', runner, owner: 'core-1' });
    const sourceTokens = new ApiTokens(join(dir, 'source-tokens.json'));
    const st = sourceTokens.add('pushed', ['source:pushed'], 'dopam_');
    const s = new ApiServer({ store, operator, catalogue: cat, workspace: 'acme', tokens: new ApiTokens(join(dir, 'api-tokens.json')), pollerTokens: new ApiTokens(join(dir, 'p.json')), sourceTokens, sources, internalApart: true });
    const pt = new ApiTokens(join(dir, 'p.json')).add('edge', ['receiver']);
    await s.listen(0);
    closers.push(s);
    const inner = `http://127.0.0.1:${(await s.listenInternal(0)).port}`;
    const ports: number[] = [];
    for (let i = 0; i < 2; i++) {
      const rcv = new WebhookReceiver({ core: inner, token: pt });
      ports.push((await rcv.listen(0)).port);
      closers.push(rcv);
    }
    const [a, b] = await Promise.all(ports.map((p) => post(`http://127.0.0.1:${p}/api/sources/pushed/alertmanager`, st, hook)));
    expect(a).toMatchObject({ status: 200, body: { ok: true, firing: 1 } });
    expect(b).toMatchObject({ status: 200, body: { ok: true, firing: 1 } });
    const alerts = store.listFindings({ workspace: 'acme' }).filter((f) => f.kind === 'alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.data).toMatchObject({ alert: 'Down', state: 'firing' });
    expect(sources.state('pushed')).toMatchObject({ firing: 1 });
  });
});
