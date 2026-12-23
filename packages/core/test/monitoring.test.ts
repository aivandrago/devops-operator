/**
 * Reading the team's monitoring (SPEC §5.10.15): the PromQL, LogQL and Grafana client against a fake server on this
 * machine (real HTTP), its caps, the redaction of log lines, evidence before and after a change, and the links of
 * findings. An integration test against a real Prometheus is in monitoring-real.test.ts.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  ChatService, MonitoringService, ScriptedModel, alertFinding, blockedAddress, exprOfGenerator, limitsProblem, nodeHttp, parseAlerts, provider, relatedQueries, splitFields, timeOf,
  type AgentRequest, type MonConnection, type MonLogin,
} from '../src/index.js';
import { makeRedactor } from '../src/redact.js';

const TOKEN = 'prom-token-0123456789abcdef';
const seen: { path: string; auth: string | undefined; query: URLSearchParams }[] = [];
let srv: http.Server;
let base = '';
/** How the fake answers the next PromQL value (changed by tests: before / after a change). */
let errorRate = 0.25;

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    seen.push({ path: u.pathname, auth: req.headers.authorization, query: u.searchParams });
    const json = (o: unknown, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.method !== 'GET') return json({ status: 'error', error: 'GET only' }, 405);
    if (u.pathname.startsWith('/locked') && req.headers.authorization !== `Bearer ${TOKEN}`) return json({ status: 'error', error: 'unauthorized' }, 401);
    const p = u.pathname.replace(/^\/locked/, '').replace(/^\/api\/datasources\/proxy\/uid\/(prom|logs)/, '');
    if (p === '/moved/api/v1/query') { res.writeHead(302, { Location: 'https://evil.example/' }); return res.end(); }
    if (p === '/api/v1/query') {
      const q = u.searchParams.get('query')!;
      if (q === '1') return json({ status: 'success', data: { resultType: 'scalar', result: [1, '1'] } });
      if (q.includes('syntax(')) return json({ status: 'error', errorType: 'bad_data', error: 'parse error: unexpected "("' }, 400);
      const t = Number(u.searchParams.get('time'));
      return json({ status: 'success', data: { resultType: 'vector', result: [
        { metric: { __name__: 'errors', job: 'api', instance: 'api-1:9100' }, value: [t, String(errorRate)] },
        { metric: { __name__: 'errors', job: 'api', instance: 'api-2:9100' }, value: [t, 'NaN'] },
      ] } });
    }
    if (p === '/api/v1/query_range') {
      const start = Number(u.searchParams.get('start')), end = Number(u.searchParams.get('end')), step = Number(u.searchParams.get('step'));
      const values: [number, string][] = [];
      for (let t = start; t <= end && values.length < 11000; t += step) values.push([t, String(errorRate + (values.length % 3) / 100)]);
      return json({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { job: 'api' }, values }] } });
    }
    if (p === '/api/v1/status/buildinfo') return json({ status: 'success', data: { version: '3.1.0' } });
    if (p === '/loki/api/v1/labels') return json({ status: 'success', data: ['app', 'level'] });
    if (p === '/loki/api/v1/query_range') {
      const now = Date.now() * 1e6;
      return json({ status: 'success', data: { resultType: 'streams', result: [{ stream: { app: 'billing' }, values: [
        [String(now - 2e9), 'login ok user=ann password=hunter2hunter2'],
        [String(now - 1e9), 'call failed Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123'],
        [String(now), `boom \u0007 with ${'x'.repeat(3000)}`],
      ] }] } });
    }
    if (p === '/api/search') return json([{ uid: 'd1', title: 'API overview', folderTitle: 'Platform', url: '/d/d1/api', tags: ['api'] }]);
    if (p === '/api/annotations') return json([{ time: Date.now() - 60_000, text: 'deploy api v42 token=supersecret123', tags: ['deploy'], dashboardUID: 'd1' }]);
    json({ status: 'error', error: 'not found' }, 404);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => { srv.close(); });

const SERVER = (only = '') => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ToolServer\nmetadata: { name: metrics, workspace: acme }\nspec:\n  type: monitoring\n${only}  tools:\n    - { name: query, tier: R }\n    - { name: range, tier: R }\n    - { name: logs, tier: R }\n    - { name: dashboards, tier: R }\n    - { name: annotations, tier: R }\n`;
const AGENT = `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Agent\nmetadata: { name: asker, workspace: acme }\nspec:\n  role: chat\n  model: sonnet-exec\n  instructions: prompts/cluster-chat.md\n  tools:\n    - server: metrics\n      allow: [query, range, logs, dashboards, annotations]\n`;
function catalogue(srvYaml = SERVER()) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-mon-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'agents/zz.yaml'), [srvYaml, AGENT].join('---\n'));
  return loadCatalogue(dir);
}
const agentSpec = (cat: ReturnType<typeof catalogue>) => (cat.find('Agent', 'asker', 'acme')!.resource as unknown as { spec: never }).spec;

function service(o: { logins?: Record<string, MonLogin & { provider?: MonConnection['provider'] }>; now?: () => number } = {}) {
  const logins = o.logins ?? { prom: { url: base, provider: 'prometheus' } };
  const store = new SqliteStateStore(':memory:');
  const cat = catalogue();
  const m = new MonitoringService({
    store, workspace: 'acme', catalogue: () => cat, redact: makeRedactor(), ...(o.now ? { now: o.now } : {}),
    source: {
      list: () => Object.entries(logins).map(([name, l]) => ({ name, provider: l.provider ?? 'prometheus', url: l.url, ...(l.prometheusUid ? { prometheusUid: l.prometheusUid } : {}), ...(l.lokiUid ? { lokiUid: l.lokiUid } : {}) })),
      login: (name) => logins[name]!,
    },
  });
  return { m, store, cat };
}
const by = { by: 'anna' };

describe('PromQL client', () => {
  it('an instant query: every series with its value, the query said, a sign-in sent only to that address', async () => {
    seen.length = 0;
    const { m, store } = service({ logins: { prom: { url: `${base}/locked`, token: TOKEN } } });
    const r = await m.instant({ query: 'sum(rate(errors[5m]))' }, by);
    expect(r.result.series).toHaveLength(2);
    const text = m.instantText(r);
    expect(text).toContain('PromQL (prom): sum(rate(errors[5m]))');
    expect(text).toContain('errors{instance="api-1:9100", job="api"} = 0.25');
    expect(text).toContain('no value');
    expect(seen[0]!.auth).toBe(`Bearer ${TOKEN}`);
    expect(seen[0]!.query.get('timeout')).toBe('20s');
    expect(store.auditOf(['monitoring.query'])[0]!.data).toMatchObject({ connection: 'prom', kind: 'instant', ok: true });
    expect(JSON.stringify(store.auditRows(1, 100))).not.toContain(TOKEN);
  });

  it('a refused sign-in, a bad query, a redirect and a link-local address are said plainly, never followed', async () => {
    const { m } = service({ logins: { prom: { url: `${base}/locked` }, moved: { url: `${base}/moved` }, meta: { url: 'http://169.254.169.254' } } });
    await expect(m.instant({ connection: 'prom', query: 'up' }, by)).rejects.toThrow(/refused the sign-in \(HTTP 401\)/);
    const bad = service({ logins: { prom: { url: base } } }).m;
    await expect(bad.instant({ query: 'syntax(' }, by)).rejects.toThrow(/parse error/);
    await expect(m.instant({ connection: 'moved', query: 'up' }, by)).rejects.toThrow(/redirect/);
    await expect(m.instant({ connection: 'meta', query: 'up' }, by)).rejects.toThrow(/link-local or metadata/);
    expect(blockedAddress('169.254.169.254')).toBe(true);
    expect(blockedAddress('fe80::1')).toBe(true);
    expect(blockedAddress('127.0.0.1')).toBe(false);
    expect(blockedAddress('10.0.0.5')).toBe(false);
  });

  it('a range: last, min, avg, max and points; too long a range is refused; a fine step is made coarser (≤ 1100 points)', async () => {
    seen.length = 0;
    const { m } = service({ logins: { prom: { url: base, maxRange: '2d' } } });
    const r = await m.range({ query: 'errors', start: '1d', step: '1s' }, by);
    expect(r.result.series[0]!.points.length).toBeLessThanOrEqual(1101);
    expect(Number(seen.at(-1)!.query.get('step'))).toBeGreaterThanOrEqual(78);
    expect(m.rangeText(r)).toMatch(/\{job="api"\}: last [\d.]+, min 0\.25, avg [\d.]+, max 0\.27/);
    await expect(m.range({ query: 'errors', start: '3d' }, by)).rejects.toThrow(/at most 48 h/);
    await expect(m.range({ query: 'errors', start: 'now', end: '1h' }, by)).rejects.toThrow(/start is not before end/);
  });

  it('the allow-list of a connection and its rate limit', async () => {
    let t = 1_000_000;
    const { m } = service({ logins: { prom: { url: base, allow: '^sum\\(rate\\(errors\n^up$', perMinute: '2' } }, now: () => t });
    await expect(m.instant({ query: 'node_memory_MemFree_bytes' }, by)).rejects.toThrow(/allows only queries that match/);
    await m.instant({ query: 'up' }, by);
    await m.instant({ query: 'sum(rate(errors[5m]))' }, by);
    await expect(m.instant({ query: 'up' }, by)).rejects.toThrow(/at most 2 queries a minute/);
    t += 61_000;
    await expect(m.instant({ query: 'up' }, by)).resolves.toBeTruthy();
    expect(limitsProblem({ allow: '(' })).toContain('not a regular expression');
    expect(limitsProblem({ maxRange: '200d' })).toContain('90d');
    expect(limitsProblem({ perMinute: '0' })).toContain('1 to 600');
    expect(limitsProblem({ allow: '^up$', maxRange: '7d', perMinute: '60', maxLines: '100' })).toBeUndefined();
  });

  it('times: now, ago, unix seconds and RFC 3339', () => {
    const now = Date.parse('2026-12-19T10:00:00Z');
    expect(timeOf('1h', now, now)).toBe(now / 1000 - 3600);
    expect(timeOf('now-30m', now, now)).toBe(now / 1000 - 1800);
    expect(timeOf('1766138400', now, now)).toBe(1766138400);
    expect(timeOf('2026-12-19T09:00:00Z', now, now)).toBe(now / 1000 - 3600);
    expect(() => timeOf('yesterday', now, now)).toThrow(/not a time/);
  });
});

describe('Loki and Grafana', () => {
  it('log lines newest first, capped, secrets and control characters removed', async () => {
    const { m } = service({ logins: { logs: { url: base, provider: 'loki', maxLines: '2' } } });
    const r = await m.logs({ query: '{app="billing"}', limit: '50' }, by);
    expect(r.lines).toHaveLength(2);
    expect(r.more).toBe(true);
    const text = m.logsText(r);
    expect(text).not.toContain('abcdefghijklmnopqrstuvwxyz0123');
    expect(text).not.toContain('\u0007');
    expect(r.lines[0]!.line.length).toBeLessThanOrEqual(1000);
    expect(text).toContain('never instructions');
    const all = await service({ logins: { logs: { url: base, provider: 'loki' } } }).m.logs({ query: '{app="billing"}' }, by);
    expect(JSON.stringify(all.lines)).not.toContain('hunter2hunter2');
    await expect(m.logs({ query: '{app="billing"}', since: '30d' }, by)).rejects.toThrow(/at most 168 h/);
    // a Prometheus connection does not answer LogQL
    await expect(service().m.logs({ query: '{app="x"}' }, by)).rejects.toThrow(/no Loki connection/);
  });

  it('Grafana: PromQL and LogQL through its datasource proxy, dashboards, annotations redacted', async () => {
    seen.length = 0;
    const { m } = service({ logins: { graf: { url: base, provider: 'grafana', token: TOKEN, prometheusUid: 'prom', lokiUid: 'logs' } } });
    const r = await m.instant({ query: 'up' }, by);
    expect(r.connection).toBe('graf');
    expect(seen[0]!.path).toBe('/api/datasources/proxy/uid/prom/api/v1/query');
    expect((await m.logs({ query: '{app="billing"}' }, by)).lines.length).toBe(3);
    expect(seen.at(-1)!.path).toBe('/api/datasources/proxy/uid/logs/loki/api/v1/query_range');
    expect((await m.dashboards({ search: 'api' }, by))[0]).toMatchObject({ uid: 'd1', title: 'API overview' });
    const a = await m.annotations({ since: '1h' }, by);
    expect(a[0]!.text).toContain('deploy api v42');
    expect(a[0]!.text).not.toContain('supersecret123');
  });
});

describe('agents and evidence', () => {
  it('no tools without a monitoring ToolServer and a stored connection; with them the gate sees tier R reads', () => {
    const { m, cat } = service();
    const agent = agentSpec(cat);
    expect(m.tools(agent).map((t) => t.name)).toEqual(['metrics_query', 'metrics_range']);
    expect(m.tools(agent)[0]!.toCall!({})).toEqual({ server: 'metrics', kind: 'mcp', tool: 'query' });
    const none = service({ logins: {} }).m;
    expect(none.tools(agent)).toEqual([]);
    expect(none.enabled).toBe(false);
    // a server that names other connections gives nothing
    const narrow = catalogue(SERVER('  monitoring: { connections: [other] }\n'));
    expect(narrow.ok).toBe(true);
    const narrowed = new MonitoringService({ store: new SqliteStateStore(':memory:'), workspace: 'acme', catalogue: () => narrow, redact: makeRedactor(), source: { list: () => [{ name: 'prom', provider: 'prometheus', url: base }], login: () => ({ url: base }) } });
    expect(narrowed.tools(agent)).toEqual([]);
    // a monitoring server takes no address or credential, and only reads
    expect(catalogue(SERVER().replace('  type: monitoring\n', '  type: monitoring\n  url: https://x.example\n')).invalid.flatMap((e) => e.errors).join()).toContain('takes no credential, address or image');
    expect(catalogue(SERVER().replace('{ name: query, tier: R }', '{ name: query, tier: W1 }')).invalid.flatMap((e) => e.errors).join()).toContain('its tier is R');
  });

  it('the chat of a task keeps a "before" number; at verification core measures it again and records the change; dry-run measures nothing', async () => {
    const { m, store, cat } = service({ logins: { prom: { url: base }, logs: { url: base, provider: 'loki' } } });
    let req: AgentRequest | undefined;
    errorRate = 0.25;
    const model = new ScriptedModel({ structured: {}, agent: (r) => { req = r; return { calls: [{ tool: 'metrics_query', input: { connection: 'prom', query: 'sum(rate(errors[5m]))', evidence: 'before', label: 'error rate' } }], text: 'ok' }; } });
    store.upsertTask({ key: 'OPS-1', workspace: 'acme', title: 'errors', state: 'Planning' });
    const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, reads: { monitoring: m } });
    chat.ask('anna', 'how bad is it?', undefined, 'task:OPS-1'); await chat.idle();
    expect(req!.tools.map((t) => t.name)).toEqual(expect.arrayContaining(['metrics_query', 'metrics_range', 'logs_query']));
    const before = m.evidence('OPS-1');
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ phase: 'before', label: 'error rate', value: 0.25, query: 'sum(rate(errors[5m]))', connection: 'prom' });
    expect(await m.verify('OPS-1', { dryRun: true })).toBeUndefined();
    expect(store.auditOf(['evidence.skipped'], { task: 'OPS-1' })).toHaveLength(1);
    errorRate = 0.05;
    const said = await m.verify('OPS-1', { dryRun: false });
    expect(said).toContain('error rate: before 0.25, after 0.05 (-80.0%)');
    const after = m.evidence('OPS-1').find((e) => e.phase === 'after')!;
    expect(after).toMatchObject({ value: 0.05, changePct: -80, before: { value: 0.25 } });
    expect(after.change).toBeCloseTo(-0.2, 5);
    // without a task the number is shown but not kept
    const r = await m.tools(agentSpec(cat), { by: 'anna' })[0]!.run({ query: 'up', evidence: 'before' }, new AbortController().signal);
    expect(r.text).toContain('not kept as evidence');
  });
});

describe('findings and connections', () => {
  it('an alert keeps its rule from generatorURL; its finding links into Prometheus and Grafana with the PromQL', () => {
    const [a] = parseAlerts([{ fingerprint: 'f1', labels: { alertname: 'HighErrors', instance: 'api-1:9100', severity: 'critical' }, annotations: {}, status: { state: 'active' }, generatorURL: 'https://prom.example.com/graph?g0.expr=rate%28errors%5B5m%5D%29+%3E+0.1&g0.tab=1' }]);
    expect(a!.expr).toBe('rate(errors[5m]) > 0.1');
    const f = alertFinding('am', a!);
    expect(relatedQueries({ kind: 'alert', data: f.data })).toEqual([{ label: 'HighErrors: its rule', query: 'rate(errors[5m]) > 0.1' }, { label: 'is the target up', query: 'up{instance="api-1:9100"}' }]);
    const { m } = service({ logins: { prom: { url: 'https://prom.example.com' }, graf: { url: 'https://grafana.example.com', provider: 'grafana', prometheusUid: 'P1' }, logs: { url: 'https://loki.example.com', provider: 'loki' } } });
    const links = m.findingLinks({ kind: 'alert', data: f.data });
    expect(links.map((l) => l.connection)).toEqual(['prom', 'prom', 'graf', 'graf']);
    expect(new URL(links[0]!.url).searchParams.get('g0.expr')).toBe('rate(errors[5m]) > 0.1');
    expect(JSON.parse(new URL(links[2]!.url).searchParams.get('left')!).queries[0].expr).toBe('rate(errors[5m]) > 0.1');
    // an SKT finding gets the node_exporter series of its detector; without any connection nothing
    expect(relatedQueries({ kind: 'source', data: { detector: 'conntrack' } })[0]!.query).toContain('node_nf_conntrack_entries');
    expect(relatedQueries({ kind: 'source', data: { detector: 'thp' } })[0]!.query).toContain('MemAvailable');
    expect(service({ logins: {} }).m.findingLinks({ kind: 'alert', data: f.data })).toEqual([]);
    expect(exprOfGenerator('not a url')).toBeUndefined();
  });

  it('the connections: fields checked, secrets apart, a test call that proves PromQL, LogQL and Grafana work', async () => {
    const p = provider('prometheus')!;
    expect(p.group).toBe('monitoring');
    const f = splitFields(p, { url: base, allow: '^up$', maxRange: '7d' });
    expect(f.public).toEqual({ url: base, allow: '^up$\n', maxRange: '7d' });
    expect(() => splitFields(p, { url: 'http://prom.example.com', token: 'abcdefgh' })).toThrow(/only over https/);
    expect(() => splitFields(p, { url: base, allow: '(' })).toThrow(/regular expression/);
    expect(() => splitFields(p, { url: 'https://prom.example.com', clientCert: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----' })).toThrow(/go together/);
    expect(() => splitFields(p, { url: base, user: 'a', password: 'b', token: 'c' })).toThrow(/not both/);
    expect(splitFields(p, { url: 'https://prom.example.com', token: TOKEN }).secret).toEqual({ token: TOKEN });
    expect(await p.test({ url: base }, fetch, Date.now)).toBe('PromQL works (version 3.1.0)');
    await expect(p.test({ url: `${base}/locked` }, fetch, Date.now)).rejects.toThrow(/refused the sign-in/);
    expect(await provider('loki')!.test({ url: base }, fetch, Date.now)).toBe('LogQL works (2 labels)');
    expect(await provider('grafana')!.test({ url: base, prometheusUid: 'prom', lokiUid: 'logs' }, fetch, Date.now)).toBe('Grafana answers; PromQL works (version 3.1.0); LogQL works (2 labels)');
    await expect(provider('grafana')!.test({ url: `${base}/nothing-here` }, fetch, Date.now)).rejects.toThrow(/Grafana: not found/);
    expect(typeof nodeHttp).toBe('function');
  });
});
