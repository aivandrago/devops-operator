/**
 * Datadog as a Source of alerts (docs/datadog.md), against a MOCKED Datadog API: the mapping of monitors to alerts and
 * findings, polling (pages, ETag, rate limit, refused keys, recovery), the connection's Test, the webhook payload, and
 * the webhook on core (401 without the source's token, 200 with it, Recovered resolves).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, Operator, Pollers, ScriptedModel, SourceReader, alertFinding, connectHref, ddFingerprint, dopCounterpart, fetchMonitors, findingKinds, findingRule,
  normScope, parseDatadogWebhook, parseMonitors, provider, splitFields, testDatadog, DatadogRateLimited,
} from '../src/index.js';

const SITE = 'datadoghq.eu';
const API_KEY = 'a'.repeat(32);
const APP_KEY = 'b'.repeat(40);

/** A multi-alert monitor (two groups alert, one OK), a simple one in Warn, one OK, one muted, one in No Data at P5. */
const MONITORS = [
  { id: 101, name: 'High CPU on {{host.name}}', message: '{{#is_alert}}CPU above 90% for 10 minutes.{{/is_alert}} @slack-ops @webhook-dop', tags: ['team:platform', 'env:prod', 'service:api'], priority: 2, overall_state: 'Alert', type: 'metric alert', query: 'avg(last_10m):avg:system.cpu.user{*} by {host} > 90',
    state: { groups: { 'host:web-1,env:prod': { status: 'Alert', last_triggered_ts: 1798106400 }, 'env:prod,host:web-2': { status: 'Alert', last_triggered_ts: 1798106460 }, 'host:web-3,env:prod': { status: 'OK' } } } },
  { id: 202, name: 'Checkout latency', message: 'p95 above 800 ms', tags: ['service:checkout', 'env:staging', 'canary'], priority: null, overall_state: 'Warn', overall_state_modified: '2026-12-30T08:00:00+00:00', state: { groups: {} } },
  { id: 303, name: 'Disk fine', message: '', tags: [], overall_state: 'OK', state: { groups: {} } },
  { id: 404, name: 'Muted one', message: '', tags: [], overall_state: 'Alert', options: { silenced: { '*': null } }, state: { groups: {} } },
  { id: 505, name: 'Heartbeat', message: '', tags: ['env:prod'], priority: 5, overall_state: 'No Data', state: { groups: {} } },
  { id: 606, name: 'In a downtime', message: '', tags: [], overall_state: 'Alert', matching_downtimes: [{ active: true, scope: ['*'] }], state: { groups: {} } },
];

type Call = { url: string; headers: Record<string, string> };
/** A mocked Datadog API: answers what `answer` says per call, records every call. */
function mockDatadog(answer: (u: URL, n: number, h: Record<string, string>) => Response) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url, headers });
    expect(init.redirect).toBe('manual');
    return answer(u, calls.length, headers);
  };
  return { fetch, calls };
}
const json = (v: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(v), { status: 200, ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) } });

describe('Datadog: monitors to alerts', () => {
  it('one alert per monitor and group in Alert, Warn or No Data; muted and OK ones left out; tags as labels', () => {
    const a = parseMonitors(MONITORS, SITE);
    expect(a.map((x) => [x.labels.monitor_id, x.labels.state, x.labels.severity, x.labels.host ?? ''])).toEqual([
      ['101', 'Alert', 'critical', 'web-1'], ['101', 'Alert', 'critical', 'web-2'], ['202', 'Warn', 'warning', ''], ['505', 'No Data', 'warning', ''],
    ]);
    const cpu = a[0]!;
    expect(cpu.fingerprint).toBe(ddFingerprint('101', 'env:prod,host:web-1'));
    expect(cpu.labels).toMatchObject({ alertname: 'High CPU on {{host.name}}', priority: 'P2', team: 'platform', env: 'prod', service: 'api', scope: 'env:prod,host:web-1' });
    expect(cpu.annotations.description).toBe('CPU above 90% for 10 minutes.');
    expect(cpu.link).toBe('https://app.datadoghq.eu/monitors/101');
    expect(cpu.startsAt).toBe(new Date(1798106400 * 1000).toISOString());
    expect(a[2]!.labels.tags).toBe('canary');
    expect(a[3]!.labels.priority).toBe('P5');
    // only the states asked for
    expect(parseMonitors(MONITORS, SITE, ['Alert']).map((x) => x.labels.monitor_id)).toEqual(['101', '101']);
    expect(() => parseMonitors({ errors: ['x'] }, SITE)).toThrow(/not a list of monitors/);
  });

  it('the same group in any order is one fingerprint; the finding links back to the monitor', () => {
    expect(normScope('host:a, env:prod,*')).toBe('env:prod,host:a');
    expect(ddFingerprint('7', 'host:a,env:prod')).toBe(ddFingerprint('7', 'env:prod , host:a'));
    expect(ddFingerprint('7', '')).toBe('dd7');
    const f = alertFinding('dd-prod', parseMonitors(MONITORS, SITE)[0]!);
    expect(f.title).toBe('High CPU on {{host.name}} on web-1 (prod)');
    expect(f.figure).toBe(4);
    expect(f.proposal).toContain('Monitor: https://app.datadoghq.eu/monitors/101');
    expect(f.data).toMatchObject({ source: 'dd-prod', provider: 'datadog', alert: 'High CPU on {{host.name}}', severity: 'critical', host: 'web-1', state: 'firing', ddState: 'Alert', priority: 'P2', monitorId: '101', link: 'https://app.datadoghq.eu/monitors/101' });
    expect((f.data.labels as Record<string, string>).monitor_id).toBeUndefined();
    // its own rule and auto-file kind
    expect(findingRule({ kind: 'alert', key: 'k', title: f.title, data: f.data })).toMatchObject({ key: 'dd:101', src: 'datadog' });
    expect(findingKinds({ kind: 'alert', data: f.data })).toEqual(['source:datadog']);
  });
});

describe('Datadog: polling the monitors API', () => {
  const auth = { site: SITE, apiKey: API_KEY, appKey: APP_KEY };

  it('both keys to the API host of the site only; pages until a short one; the states and tags in the query', async () => {
    const big = Array.from({ length: 200 }, (_, i) => ({ id: 1000 + i, name: `m${i}`, overall_state: 'OK', state: { groups: {} } }));
    const m = mockDatadog((u) => json(u.searchParams.get('page') === '0' ? big : MONITORS));
    const r = await fetchMonitors(m.fetch, auth, { monitorTags: ['team:platform'] });
    expect(m.calls).toHaveLength(2);
    const u = new URL(m.calls[0]!.url);
    expect(u.host).toBe('api.datadoghq.eu');
    expect(u.pathname).toBe('/api/v1/monitor');
    expect(u.searchParams.get('group_states')).toBe('alert,warn,no data');
    expect(u.searchParams.get('monitor_tags')).toBe('team:platform');
    expect(m.calls[0]!.headers).toMatchObject({ 'dd-api-key': API_KEY, 'dd-application-key': APP_KEY });
    expect(r.alerts).toHaveLength(4);
    expect(r.cache).toEqual({});   // two pages: no ETag kept
  });

  it('an ETag answer is asked again with If-None-Match: a 304 keeps the last alerts', async () => {
    const m = mockDatadog((_u, n, h) => (n === 1 ? json(MONITORS, { headers: { ETag: '"v1"' } }) : h['if-none-match'] === '"v1"' ? new Response(null, { status: 304 }) : json([])));
    const first = await fetchMonitors(m.fetch, auth);
    expect(first.cache.etag).toBe('"v1"');
    const second = await fetchMonitors(m.fetch, auth, { cache: first.cache });
    expect(second.notModified).toBe(true);
    expect(second.alerts).toHaveLength(4);
    expect(m.calls[1]!.headers['if-none-match']).toBe('"v1"');
  });

  it('rate limit: a 429 says when to call again; no calls left delays the next read', async () => {
    const now = Date.parse('2026-12-30T10:00:00Z');
    const limited = mockDatadog(() => new Response('{}', { status: 429, headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '42' } }));
    const e = await fetchMonitors(limited.fetch, auth, { now: () => now }).catch((x) => x);
    expect(e).toBeInstanceOf(DatadogRateLimited);
    expect((e as DatadogRateLimited).until).toBe(now + 42_000);
    const last = mockDatadog(() => json(MONITORS, { headers: { 'X-RateLimit-Limit': '100', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': '300' } }));
    expect((await fetchMonitors(last.fetch, auth, { now: () => now })).waitUntil).toBe(now + 300_000);
    const refused = mockDatadog(() => new Response('{}', { status: 403 }));
    await expect(fetchMonitors(refused.fetch, auth)).rejects.toThrow(/monitors_read/);
    const moved = mockDatadog(() => new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example/' } }));
    await expect(fetchMonitors(moved.fetch, auth)).rejects.toThrow(/redirect/);
  });

  it('the Test: the API key, then the monitors with the application key', async () => {
    const ok = mockDatadog((u) => json(u.pathname === '/api/v1/validate' ? { valid: true } : MONITORS));
    expect(await testDatadog(ok.fetch, auth)).toBe('keys work on EU1 (datadoghq.eu); reads monitors: 6 on the first page, 4 in Alert, Warn or No Data');
    expect(ok.calls[0]!.headers['dd-application-key']).toBeUndefined();
    const noScope = mockDatadog((u) => (u.pathname === '/api/v1/validate' ? json({ valid: true }) : new Response('{}', { status: 403 })));
    await expect(testDatadog(noScope.fetch, auth)).rejects.toThrow(/the application key cannot read monitors .*monitors_read/);
    const badKey = mockDatadog(() => new Response('{}', { status: 403 }));
    await expect(testDatadog(badKey.fetch, auth)).rejects.toThrow(/refused the API key/);
  });

  it('the connection: a site by name, title or address; keys checked; only the site is public', () => {
    const p = provider('datadog')!;
    expect(splitFields(p, { site: 'https://app.datadoghq.eu/monitors', apiKey: API_KEY, appKey: APP_KEY })).toEqual({ public: { site: 'datadoghq.eu' }, secret: { apiKey: API_KEY, appKey: APP_KEY } });
    expect(splitFields(p, { site: 'US5', apiKey: API_KEY, appKey: APP_KEY }).public.site).toBe('us5.datadoghq.com');
    expect(() => splitFields(p, { site: 'datadog.example', apiKey: API_KEY, appKey: APP_KEY })).toThrow(/the site is one of/);
    expect(() => splitFields(p, { site: 'datadoghq.com', apiKey: 'short', appKey: APP_KEY })).toThrow(/API key/);
    expect(JSON.parse(p.root({ site: 'ap1.datadoghq.com', apiKey: API_KEY, appKey: APP_KEY }))).toEqual({ site: 'ap1.datadoghq.com', apiKey: API_KEY, appKey: APP_KEY });
  });

  it('discover: the claude.ai Datadog connector now opens dop\'s Datadog connection', () => {
    expect(dopCounterpart('Datadog')).toMatchObject({ title: 'Datadog', href: '#connect/datadog?token=datadog' });
    expect(connectHref('datadog')).toBe('#connect/datadog?token=datadog');
  });
});

// ---------------------------------------------------------------- the reader and the webhook on core
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const doc = (kind: string, name: string, spec: string) => `---\n${M} ${kind}\nmetadata: { name: ${name}, workspace: acme }\nspec: ${spec}\n`;
const POLLED = doc('Source', 'dd-prod', '{ type: datadog, credential: dd, datadog: { pollEvery: 60s, exclude: [{ env: staging }] } }');
const PUSHED = doc('Source', 'dd-hook', '{ type: datadog, datadog: { receive: true } }');
const CRED = doc('Credential', 'dd', '{ type: datadog-auth, source: { store: datadog } }');
function cat(...docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-dd-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'datadog.yaml'), docs.join(''));
  return loadCatalogue(dir);
}
const ok = (c: ReturnType<typeof cat>) => { expect(c.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]); return c; };

describe('Datadog Sources: what the catalogue takes', () => {
  it('polled with a datadog-auth credential, or pushed with none; mixed ones refused', () => {
    ok(cat(CRED, POLLED, PUSHED));
    const bad = cat(CRED, doc('Source', 'x1', '{ type: datadog }'), doc('Source', 'x2', '{ type: datadog, credential: dd, datadog: { receive: true } }'),
      doc('Source', 'x3', '{ type: datadog, credential: dd, datadog: { pollEvery: 10s } }'), doc('Source', 'x4', '{ type: skt, inCluster: true, datadog: { receive: true } }'));
    const errs = Object.fromEntries(bad.invalid.map((e) => [e.name, e.errors.join('; ')]));
    expect(errs.x1).toContain('datadog.receive: true');
    expect(errs.x2).toContain('a pushed source has no credential');
    expect(errs.x3).toContain('at least 30s');
    expect(errs.x4).toContain('only for type datadog');
  });
});

describe('Datadog Sources: polling into findings', () => {
  it('Alert, Warn and No Data become findings; recovered resolves; a failed or limited read changes none and waits', async () => {
    let now = Date.parse('2026-12-30T10:00:00Z');
    const store = memState({ now: () => now });
    const catalogue = ok(cat(CRED, POLLED));
    let monitors: unknown[] = MONITORS;
    let status = 200;
    const m = mockDatadog(() => (status === 200 ? json(monitors) : new Response('{}', { status, headers: { 'X-RateLimit-Reset': '120' } })));
    const pollers = new Pollers({ store, now: () => now });
    const r = new SourceReader({ store, workspace: 'acme', catalogue: () => catalogue, now: () => now, pollers, fetch: m.fetch, datadog: (c) => { expect(c).toBe('dd'); return { site: SITE, apiKey: API_KEY, appKey: APP_KEY }; } });
    const open = () => store.listFindings({ workspace: 'acme', status: 'open' }).filter((f) => f.kind === 'alert').map((f) => `${f.data.monitorId}:${f.data.host ?? '-'}`).sort();
    expect(await r.tick()).toEqual([]);
    // Checkout latency is env:staging: left out by exclude
    expect(open()).toEqual(['101:web-1', '101:web-2', '505:-']);
    expect(r.state('dd-prod')).toMatchObject({ ok: true, firing: 3, note: '1 of 4 firing alerts left out by match and exclude' });
    const row = pollers.view().components.find((c) => c.id === 'source:dd-prod')!;
    expect(row).toMatchObject({ name: 'Datadog dd-prod', service: 'Datadog monitors API' });
    expect(r.state('dd-prod')!.points!.some((p) => p.name === 'web-1' && p.clusterLabel === 'Datadog dd-prod')).toBe(true);

    // web-2 recovers: its finding is resolved, the others stay
    monitors = MONITORS.map((x) => (x.id === 101 ? { ...x, state: { groups: { 'host:web-1,env:prod': { status: 'Alert' }, 'host:web-2,env:prod': { status: 'OK' } } } } : x));
    now += 61_000;
    await r.tick();
    expect(open()).toEqual(['101:web-1', '505:-']);
    const res = store.listFindings({ workspace: 'acme', status: 'resolved' }).filter((f) => f.kind === 'alert');
    expect(res.map((f) => [f.data.host, f.data.state])).toEqual([['web-2', 'resolved']]);

    // a 429: nothing changes, the next read waits for the reset (not the 60 s interval)
    status = 429;
    now += 61_000;
    const calls = m.calls.length;
    expect((await r.tick())[0]).toMatch(/rate limit/);
    expect(open()).toEqual(['101:web-1', '505:-']);
    expect(r.state('dd-prod')).toMatchObject({ ok: false });
    status = 200;
    now += 61_000;
    await r.tick();
    expect(m.calls.length).toBe(calls + 1);   // still waiting
    now += 60_000;
    await r.tick();
    expect(m.calls.length).toBe(calls + 2);
    expect(r.state('dd-prod')).toMatchObject({ ok: true });
    // read-only: only GET was ever sent
    expect(m.calls.every((c) => new URL(c.url).pathname === '/api/v1/monitor')).toBe(true);
  });
});

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

describe('Datadog webhook on core', () => {
  const firing = (o: Record<string, unknown> = {}) => ({ alert_id: '101', alert_transition: 'Triggered', alert_type: 'error', alert_priority: 'P1', alert_title: '[Triggered on {host:web-1}] High CPU',
    alert_scope: 'host:web-1,env:prod', hostname: 'web-1', tags: 'env:prod,service:api,monitor', body: 'CPU above 90%', link: 'https://app.datadoghq.eu/event/event?id=1', date: '1798106400000', ...o });

  it('the payload: transitions to firing and resolved; the same group as polling', () => {
    const { alerts } = parseDatadogWebhook(firing());
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.status).toBe('firing');
    expect(alerts[0]!.alert).toMatchObject({ fingerprint: ddFingerprint('101', 'env:prod,host:web-1'), link: 'https://app.datadoghq.eu/monitors/101', provider: 'datadog',
      labels: { alertname: 'High CPU', severity: 'critical', state: 'Alert', priority: 'P1', host: 'web-1', env: 'prod', service: 'api', tags: 'monitor' } });
    expect(parseDatadogWebhook(firing({ alert_transition: 'Recovered', alert_type: 'success' })).alerts[0]!.status).toBe('resolved');
    expect(parseDatadogWebhook(firing({ alert_transition: 'Warn', alert_type: 'warning' })).alerts[0]!.alert.labels.severity).toBe('warning');
    expect(parseDatadogWebhook(firing({ alert_transition: 'No Data', alert_type: 'error' })).alerts[0]!.alert.labels.state).toBe('No Data');
    expect(parseDatadogWebhook(firing({ alert_transition: 'Muted', alert_type: 'info' })).alerts).toEqual([]);
    expect(() => parseDatadogWebhook({ hello: 1 })).toThrow(/alert_id/);
  });

  async function world() {
    const dir = mkdtempSync(join(tmpdir(), 'dop-ddw-api-'));
    const now = Date.parse('2026-12-30T10:00:00Z');
    const store = memState({ now: () => now });
    const catalogue = ok(cat(PUSHED, doc('Source', 'am-hook', '{ type: alertmanager, alertmanager: { receive: true } }')));
    const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }), costUsd: 0 }), workspace: 'acme', runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }), owner: 't' });
    const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
    const sourceTokens = new ApiTokens(join(dir, 'source-tokens.json'));
    const token = sourceTokens.add('dd-hook', ['source:dd-hook'], 'dopam_');
    const amToken = sourceTokens.add('am-hook', ['source:am-hook'], 'dopam_');
    const pollers = new Pollers({ store, now: () => now });
    const sources = new SourceReader({ store, workspace: 'acme', catalogue: () => catalogue, now: () => now, pollers });
    api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, sourceTokens, sources, pollers, now: () => now, log: () => undefined } as ConstructorParameters<typeof ApiServer>[0]);
    await sources.tick();
    const { port } = await api.listen(0);
    const push = async (body: unknown, auth: string | null, path = '/api/sources/dd-hook/datadog') => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return { status: r.status, json: await r.json().catch(() => null) as Record<string, unknown> | null };
    };
    return { store, sources, token, amToken, push, alerts: (s: 'open' | 'resolved' = 'open') => store.listFindings({ workspace: 'acme', status: s }).filter((f) => f.kind === 'alert') };
  }

  it('401 without the source\'s token or with another\'s; 200 opens a finding, Recovered resolves it; the token is in no finding', async () => {
    const w = await world();
    expect((await w.push(firing(), null)).status).toBe(401);
    expect((await w.push(firing(), 'dopam_wrong')).status).toBe(401);
    expect((await w.push(firing(), w.amToken)).status).toBe(401);
    expect(w.alerts()).toEqual([]);
    const r = await w.push(firing(), w.token);
    expect(r).toEqual({ status: 200, json: { ok: true, firing: 1, resolved: 0, left: 0 } });
    expect(w.alerts().map((f) => [f.title, f.data.provider, f.data.link])).toEqual([['High CPU on web-1 (prod)', 'datadog', 'https://app.datadoghq.eu/monitors/101']]);
    // the same notification again (Renotify): still one finding
    await w.push(firing({ alert_transition: 'Renotify' }), w.token);
    expect(w.alerts()).toHaveLength(1);
    expect((await w.push(firing({ alert_transition: 'Recovered', alert_type: 'success' }), w.token)).json).toMatchObject({ firing: 0, resolved: 1 });
    expect(w.alerts()).toEqual([]);
    expect(w.alerts('resolved').map((f) => f.data.state)).toEqual(['resolved']);
    expect(JSON.stringify(w.store.listFindings({ workspace: 'acme' }))).not.toContain(w.token);
    // a Datadog source is not an Alertmanager one, and the other way round
    expect((await w.push({ version: '4', alerts: [] }, w.token, '/api/sources/dd-hook/alertmanager')).status).toBe(404);
    expect((await w.push(firing(), w.amToken, '/api/sources/am-hook/datadog')).status).toBe(404);
    expect((await w.push({ nope: true }, w.token)).status).toBe(400);
    expect(w.sources.state('dd-hook')).toMatchObject({ ok: true, pushedAt: Date.parse('2026-12-30T10:00:00Z') });
    expect(w.sources.state('dd-hook')!.stale).toBeUndefined();
  });
});
