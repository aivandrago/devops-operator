import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, ScriptedModel, SourceReader, alertmanagerDashboard, amUiUrl, parseWebhook } from '../src/index.js';

const FIXTURE = readFileSync(join(import.meta.dirname, 'fixtures/alertmanager-alerts.json'), 'utf8');
const HOOK = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/alertmanager-webhook-firing.json'), 'utf8')) as Record<string, any>;

let alerts = JSON.parse(FIXTURE) as Record<string, any>[];
const servers: http.Server[] = [];
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; for (const s of servers.splice(0)) await new Promise((r) => s.close(r)); alerts = JSON.parse(FIXTURE); });

async function fakeAm(): Promise<string> {
  const s = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(req.url!.startsWith('/am/api/v2/alerts') ? JSON.stringify(alerts) : '{}'); });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  servers.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/am`;
}

async function world(spec: (url: string) => string) {
  const url = await fakeAm();
  const dir = mkdtempSync(join(tmpdir(), 'dop-amd-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'am.yaml'), `---\napiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: prom, workspace: acme }\nspec: ${spec(url)}\n`);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => e.errors.join('; '))).toEqual([]);
  let now = Date.parse('2026-12-18T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const sources = new SourceReader({ store, workspace: 'acme', catalogue: () => cat, now: () => now });
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {} }), workspace: 'acme', owner: 't' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const t = tokens.add('anna', ['platform-lead']);
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, sources, now: () => now } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const call = async (path: string) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${t}` } }); return { status: r.status, json: await r.json() as Record<string, any> }; };
  return { url, store, sources, call, later: (ms: number) => { now += ms; }, now: () => now };
}

describe('the dashboard of an Alertmanager source', () => {
  it('amUiUrl links only a plain http(s) address, without a user, query or trailing path slash doubled', () => {
    expect(amUiUrl('https://am.example.org/alertmanager/')).toBe('https://am.example.org/alertmanager/');
    expect(amUiUrl('http://am.example.org:9093')).toBe('http://am.example.org:9093/');
    expect(amUiUrl('https://u:p@am.example.org')).toBeNull();
    expect(amUiUrl('javascript:alert(1)')).toBeNull();
    expect(amUiUrl('https://am.example.org/?token=x')).toBe('https://am.example.org/');
    expect(amUiUrl(undefined)).toBeNull();
  });

  it('a polled source: firing alerts by severity and host, each with its finding; then one resolves; the settings say how it is read', async () => {
    const w = await world((url) => `{ type: alertmanager, alertmanager: { url: "${url}", exclude: [{ alertname: Watchdog }] } }`);
    await w.sources.tick();
    const r = await w.call('/api/operators/prom/dashboard');
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ source: 'prom', type: 'alertmanager', enabled: true, read: { ok: true, firing: 2 } });
    const d = r.json.dashboard;
    expect(d).toMatchObject({ type: 'alertmanager', mode: 'pull', url: `${w.url}/`, tiles: { firing: 2, critical: 1, warning: 1, info: 0, hosts: 2, resolved24h: 0 }, resolved: [] });
    // the critical one first; every row names the finding it became
    expect(d.firing.map((a: any) => [a.alert, a.level, a.host])).toEqual([['NodeDown', 'critical', 'node-b'], ['DiskWillFillIn24h', 'warning', 'node-a']]);
    expect(d.firing[0]).toMatchObject({ key: 'alert:prom:a2b3c4d5e6f70812', status: 'open', summary: 'node-b does not answer', description: expect.stringContaining('down for 5 minutes'), runbook: 'https://runbooks.example.com/node-down', since: '2026-12-18T09:55:00.000Z', task: null });
    expect(d.firing[1].labels).toMatchObject({ mountpoint: '/var', device: '/dev/sda1' });
    expect(d.firing[1].labels.alertname).toBeUndefined();
    expect(w.store.getFinding(d.firing[0].finding)?.key).toBe('alert:prom:a2b3c4d5e6f70812');
    expect(d.hosts).toEqual([{ host: 'node-b', critical: 1, warning: 0, info: 0 }, { host: 'node-a', critical: 0, warning: 1, info: 0 }]);

    // NodeDown stops firing: it moves to "recently resolved"
    alerts = alerts.filter((a) => a.labels.alertname !== 'NodeDown');
    w.later(61_000);
    await w.sources.tick();
    const d2 = (await w.call('/api/operators/prom/dashboard')).json.dashboard;
    expect(d2.tiles).toMatchObject({ firing: 1, critical: 0, resolved24h: 1 });
    expect(d2.resolved).toMatchObject([{ alert: 'NodeDown', status: 'resolved', resolvedAt: new Date(w.now()).toISOString() }]);

    const s = (await w.call('/api/operators/prom/settings')).json;
    expect(s.settings).toEqual({ mode: 'pull', url: `${w.url}/`, pollEvery: '1m', match: {}, exclude: [{ alertname: 'Watchdog' }] });
    expect((await w.call('/api/operators/nope/dashboard')).status).toBe(404);
  });

  it('a pushed source has no address to link to; a filed alert links its task', async () => {
    const w = await world(() => '{ type: alertmanager, alertmanager: { receive: true } }');
    await w.sources.tick();
    w.sources.receive('prom', parseWebhook(HOOK).alerts);
    const f = w.store.listFindings({ workspace: 'acme' }).find((x) => x.kind === 'alert')!;
    w.store.ticketFinding(f.id, 'OPS-12');
    w.store.upsertTask({ key: 'OPS-12', workspace: 'acme', title: f.title, state: 'New' });
    const d = (await w.call('/api/operators/prom/dashboard')).json;
    expect(d.read).toMatchObject({ ok: true, firing: 2, pushedAt: w.now() });
    expect(d.dashboard).toMatchObject({ mode: 'push', url: null, tiles: { firing: 2, warning: 2, hosts: 2 } });
    expect(d.dashboard.firing.find((a: any) => a.key === f.key)).toMatchObject({ status: 'ticketed', ticket: 'OPS-12', task: 'OPS-12' });
    const s = (await w.call('/api/operators/prom/settings')).json.settings;
    expect(s).toMatchObject({ mode: 'push', url: null, path: 'api/sources/prom/alertmanager', staleAfter: '3h' });
  });

  it('is made from findings alone: other sources and other kinds stay out, resolved older than a week too', () => {
    const at = Date.parse('2026-12-18T10:00:00Z');
    const base = { workspace: 'acme', figure: 2, proposal: '', hours: null, first: at, last: at, seen: 1 };
    const f = (id: number, data: Record<string, unknown>, kind = 'alert', status = 'open') => ({ ...base, id, key: `k${id}`, kind, status, title: 't', data }) as any;
    const d = alertmanagerDashboard('prom', [
      f(1, { source: 'prom', alert: 'A', severity: 'page', state: 'firing', labels: { instance: 'node-1.example.org:9100' } }),
      f(2, { source: 'other', alert: 'B', severity: 'critical', state: 'firing' }),
      f(3, { source: 'prom', alert: 'C', state: 'firing' }, 'source'),
      f(4, { source: 'prom', alert: 'D', severity: 'warning', state: 'resolved', resolvedAt: new Date(at - 8 * 86_400_000).toISOString() }, 'alert', 'resolved'),
      f(5, { source: 'prom', alert: 'E', severity: 'warning', state: 'resolved', resolvedAt: new Date(at - 2 * 86_400_000).toISOString() }, 'alert', 'resolved'),
      f(6, { source: 'prom', alert: 'F', state: 'firing' }),
    ], { mode: 'pull', url: 'https://am.example.org', now: at });
    expect(d.firing.map((a) => [a.alert, a.level, a.host])).toEqual([['A', 'critical', 'node-1.example.org'], ['F', 'info', null]]);
    expect(d.resolved.map((a) => a.alert)).toEqual(['E']);
    expect(d.tiles).toEqual({ firing: 2, critical: 1, warning: 0, info: 1, hosts: 1, resolved24h: 0 });
    expect(d.hosts.map((x) => x.host)).toEqual(['node-1.example.org', '(no host)']);
    expect(d.url).toBe('https://am.example.org/');
  });
});
