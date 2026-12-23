import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConnectionStore, SqliteStateStore } from '@devops-operator/state';
import { ConnectionService, Pollers, SourceReader, alertFinding, fetchAlerts, filterAlerts, findingTicketDraft, hostOf, parseAlerts, provider, safeLink, severityOf, splitFields } from '../src/index.js';

const FIXTURE = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/alertmanager-alerts.json'), 'utf8')) as Record<string, unknown>[];
const clone = () => JSON.parse(JSON.stringify(FIXTURE)) as Record<string, any>[];

/** A fake Alertmanager: answers its API v2, remembers what it was asked and with which Authorization header. */
async function fakeAm() {
  const asked: { method: string; path: string; auth?: string }[] = [];
  let alerts: unknown[] = clone();
  let status = 200;
  const server = http.createServer((req, res) => {
    asked.push({ method: req.method!, path: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}) });
    if (status === 302) { res.writeHead(302, { Location: 'http://elsewhere.example/' }); res.end(); return; }
    if (status !== 200) { res.writeHead(status); res.end('{}'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url!.startsWith('/am/api/v2/alerts')) res.end(JSON.stringify(alerts));
    else if (req.url === '/am/api/v2/status') res.end(JSON.stringify({ versionInfo: { version: '0.28.1' }, cluster: { status: 'ready' } }));
    else { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/am`;
  servers.push(server);
  return { url, asked, set: (a: unknown[]) => { alerts = a; }, fail: (s: number) => { status = s; } };
}
const servers: http.Server[] = [];
afterEach(async () => { for (const s of servers.splice(0)) await new Promise((r) => s.close(r)); });

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const source = (spec: string, name = 'prom') => `---\n${M} Source\nmetadata: { name: ${name}, workspace: acme }\nspec: ${spec}\n`;
const CRED = `---\n${M} Credential\nmetadata: { name: am, workspace: acme }\nspec: { type: alertmanager-auth, source: { store: alertmanager } }\n`;
function cat(...docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-am-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'alertmanager.yaml'), docs.join(''));
  return loadCatalogue(dir);
}
const ok = (c: ReturnType<typeof cat>) => { expect(c.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]); return c; };

function reader(c: ReturnType<typeof cat>, auth?: (n: string) => { url: string; user?: string; password?: string; token?: string }) {
  let now = Date.parse('2026-12-18T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  let current = c;
  const r = new SourceReader({ store, catalogue: () => current, workspace: 'acme', now: () => now, ...(auth ? { alertmanager: auth } : {}) });
  const mine = (status: 'open' | 'resolved' | 'ticketed' | 'dismissed' = 'open') => store.listFindings({ workspace: 'acme', status }).filter((f) => f.kind === 'alert');
  return { r, store, mine, later: (ms = 61_000) => { now += ms; }, use: (x: ReturnType<typeof cat>) => { current = x; } };
}

describe('Alertmanager alerts', () => {
  it('reads what it knows of an alert: severity, host, safe links only', () => {
    const a = parseAlerts([...FIXTURE, { fingerprint: 'zz', labels: {} }, { labels: { alertname: 'x' } }, 'junk', { fingerprint: 'b1', labels: { alertname: 'Old' }, status: { state: 'suppressed' } }]);
    expect(a.map((x) => x.labels.alertname)).toEqual(['DiskWillFillIn24h', 'NodeDown', 'Watchdog']);
    expect(a.map(severityOf)).toEqual(['warning', 'critical', 'info']);
    expect(a.map(hostOf)).toEqual(['node-a', 'node-b', undefined]);
    expect(hostOf({ fingerprint: 'f', labels: { alertname: 'x', instance: '[fd00::1]:9100' }, annotations: {} })).toBe('fd00::1');
    expect(safeLink('http://runbooks.example.com/x')).toBeUndefined();
    expect(safeLink('https://user:pw@runbooks.example.com/x')).toBeUndefined();
    expect(safeLink('javascript:alert(1)')).toBeUndefined();
    expect(safeLink('https://runbooks.example.com/node-down')).toBe('https://runbooks.example.com/node-down');
    expect(() => parseAlerts({ data: [] })).toThrow('API v2');
  });

  it('match and exclude work like Prometheus matchers: the whole value, a missing label is empty', () => {
    const a = parseAlerts(FIXTURE);
    const names = (f: Parameters<typeof filterAlerts>[1]) => filterAlerts(a, f).map((x) => x.labels.alertname);
    expect(names({ exclude: [{ alertname: 'Watchdog' }] })).toEqual(['DiskWillFillIn24h', 'NodeDown']);
    expect(names({ match: { severity: 'warning|critical' } })).toEqual(['DiskWillFillIn24h', 'NodeDown']);
    expect(names({ match: { severity: 'warn' } })).toEqual([]);                       // not a prefix match
    expect(names({ match: { job: 'node' }, exclude: [{ severity: 'critical', instance: 'node-b:.*' }] })).toEqual(['DiskWillFillIn24h']);
    expect(names({ match: { host: '' } })).toEqual(['NodeDown', 'Watchdog']);
  });

  it('a finding carries the labels and annotations; the ticket draft shows them', () => {
    const [disk, down] = parseAlerts(FIXTURE);
    const f = alertFinding('prom', disk!);
    expect(f.title).toBe('DiskWillFillIn24h on node-a: Filesystem /var on node-a will be full within 24 hours');
    expect(f.figure).toBe(2);
    expect(f.data).toMatchObject({ source: 'prom', alert: 'DiskWillFillIn24h', severity: 'warning', host: 'node-a', state: 'firing',
      labels: { host: 'node-a', instance: 'node-a:9100', job: 'node', mountpoint: '/var', role: 'web', device: '/dev/sda1', fstype: 'ext4' } });
    expect(f.proposal).toContain('no https runbook_url');
    const g = alertFinding('prom', down!);
    expect(g.figure).toBe(4);
    expect(g.proposal).toBe('The node exporter of node-b has been down for 5 minutes. Runbook: https://runbooks.example.com/node-down');
    const draft = findingTicketDraft({ ...f, id: 1, workspace: 'acme', kind: 'alert', key: 'k', hours: null, first: 0, last: 0, seen: 1, status: 'open' });
    expect(draft.description).toContain('An alert of the Alertmanager connected as prom, firing');
    expect(draft.description).toContain('mountpoint');
  });

  it('polls GET only, with the sign-in of the credential; never follows a redirect', async () => {
    const am = await fakeAm();
    await fetchAlerts(fetch, { url: am.url, user: 'reader', password: 'pw-123456' });
    await fetchAlerts(fetch, { url: `${am.url}/`, token: 'tok-abcdef' });
    await fetchAlerts(fetch, { url: am.url });
    expect(am.asked.map((a) => [a.method, a.path, a.auth])).toEqual([
      ['GET', '/am/api/v2/alerts?active=true&silenced=false&inhibited=false', `Basic ${Buffer.from('reader:pw-123456').toString('base64')}`],
      ['GET', '/am/api/v2/alerts?active=true&silenced=false&inhibited=false', 'Bearer tok-abcdef'],
      ['GET', '/am/api/v2/alerts?active=true&silenced=false&inhibited=false', undefined],
    ]);
    am.fail(302);
    await expect(fetchAlerts(fetch, { url: am.url, token: 't' })).rejects.toThrow('redirect');
    expect(am.asked).toHaveLength(4);                                                  // nothing went to the other address
    am.fail(401);
    await expect(fetchAlerts(fetch, { url: am.url, token: 't' })).rejects.toThrow('refused the credential (HTTP 401)');
  });

  it('firing alerts become findings and points; resolved ones are kept as resolved; firing again reopens', async () => {
    const am = await fakeAm();
    const w = reader(ok(cat(CRED, source('{ type: alertmanager, credential: am, alertmanager: { exclude: [{ alertname: Watchdog }] } }'))), (n) => { expect(n).toBe('am'); return { url: am.url, user: 'reader', password: 'pw-123456' }; });
    expect(await w.r.tick()).toEqual([]);
    expect(am.asked[0]!.auth).toMatch(/^Basic /);
    expect(w.mine().map((f) => [f.key, f.figure])).toEqual([['alert:prom:a2b3c4d5e6f70812', 4], ['alert:prom:6f1c2a9d0e4b7a31', 2]]);
    const st = w.r.state('prom')!;
    expect(st).toMatchObject({ ok: true, objects: 3, findings: 2, firing: 2, note: '1 of 3 firing alerts left out by match and exclude' });
    expect(st.points!.map((p) => [p.name, p.state, p.kind, p.operator, p.clusterLabel])).toEqual([
      ['node-a', 'symptom', 'host', 'alertmanager', 'Alertmanager prom'], ['node-b', 'error', 'host', 'alertmanager', 'Alertmanager prom']]);
    const a = st.points!.find((p) => p.name === 'node-a')!;
    expect(Object.fromEntries(a.facts)).toMatchObject({ Firing: 'DiskWillFillIn24h (warning)', DiskWillFillIn24h: 'Filesystem /var on node-a will be full within 24 hours' });
    expect(Object.fromEntries(a.facts)['DiskWillFillIn24h: labels']).toContain('mountpoint=/var');
    expect(st.points!.find((p) => p.name === 'node-b')!.links).toEqual([{ label: 'NodeDown: runbook', url: 'https://runbooks.example.com/node-down' }]);

    // not due again before a minute
    await w.r.tick();
    expect(am.asked).toHaveLength(1);
    // the same alert again: one finding, not a second one
    w.later(); await w.r.tick();
    expect(am.asked).toHaveLength(2);
    expect(w.mine()).toHaveLength(2);

    // the disk alert resolves: its finding is kept as resolved, its host stays on the map as fine
    am.set(clone().filter((x) => x.labels.alertname !== 'DiskWillFillIn24h'));
    w.later(); await w.r.tick();
    expect(w.mine().map((f) => f.data.alert)).toEqual(['NodeDown']);
    const [res] = w.mine('resolved');
    expect(res!.data).toMatchObject({ alert: 'DiskWillFillIn24h', state: 'resolved', resolvedAt: '2026-12-18T10:02:02.000Z' });
    expect(w.r.state('prom')!.points!.map((p) => [p.name, p.state])).toEqual([['node-a', 'ok'], ['node-b', 'error']]);

    // it fires again: the same finding opens again
    am.set(clone());
    w.later(); await w.r.tick();
    expect(w.mine('resolved')).toEqual([]);
    expect(w.mine().find((f) => f.data.alert === 'DiskWillFillIn24h')).toMatchObject({ id: res!.id, status: 'open', data: { state: 'firing' } });
    const changes = w.store.auditOf(['source.alert']).map((r) => `${String(r.data.alert)} ${String(r.data.change)}`);
    expect(changes).toEqual(['DiskWillFillIn24h firing', 'NodeDown firing', 'DiskWillFillIn24h resolved', 'DiskWillFillIn24h firing again']);
    // nothing of the sign-in in findings, the state or the audit
    const all = JSON.stringify([w.store.listFindings({ workspace: 'acme' }), w.r.state('prom'), w.store.auditRows(1, 1000)]);
    expect(all).not.toContain('pw-123456');
    expect(all).not.toContain('reader');
  });

  it('a filed alert stays filed when it resolves; a failed read changes nothing; a source turned off takes its alerts', async () => {
    const am = await fakeAm();
    const on = ok(cat(source(`{ type: alertmanager, alertmanager: { url: "URL", match: { severity: "critical" } } }`.replace('URL', am.url))));
    const w = reader(on);
    await w.r.tick();
    expect(am.asked[0]!.auth).toBeUndefined();
    const [down] = w.mine();
    expect(down!.data.alert).toBe('NodeDown');
    w.store.ticketFinding(down!.id, 'OPS-7');
    am.set([]);
    w.later(); await w.r.tick();
    expect(w.store.getFinding(down!.id)).toMatchObject({ status: 'ticketed', ticket: 'OPS-7', data: { state: 'resolved' } });

    am.set(clone());
    w.later(); await w.r.tick();
    expect(w.store.getFinding(down!.id)).toMatchObject({ status: 'ticketed', data: { state: 'firing' } });
    am.fail(503);
    w.later(); expect(await w.r.tick()).toEqual(['prom: Alertmanager answered HTTP 503']);
    expect(w.r.state('prom')).toMatchObject({ ok: false, findings: 1, points: [{ state: 'unread', kind: 'cluster' }] });
    expect(w.store.getFinding(down!.id)!.data.state).toBe('firing');
    w.later(); expect(await w.r.tick()).toEqual([]);                                   // said once

    // a resolved one and an open one go with the source; the filed one stays
    am.fail(200);
    am.set(clone().map((x) => ({ ...x, labels: { ...x.labels, severity: 'critical' } })));
    w.later(); await w.r.tick();
    am.set(clone().filter((x) => x.labels.alertname === 'NodeDown'));
    w.later(); await w.r.tick();
    expect(w.mine().length + w.mine('resolved').length).toBe(2);
    w.use(ok(cat(source(`{ type: alertmanager, enabled: false, alertmanager: { url: "${am.url}" } }`))));
    w.later(); await w.r.tick();
    expect([...w.mine(), ...w.mine('resolved')]).toEqual([]);
    expect(w.mine('ticketed')).toHaveLength(1);
  });

  it('pollEvery sets how often it is read', async () => {
    const am = await fakeAm();
    const w = reader(ok(cat(source(`{ type: alertmanager, alertmanager: { url: "${am.url}", pollEvery: 5m } }`))));
    await w.r.tick();
    w.later(2 * 60_000); await w.r.tick();
    expect(am.asked).toHaveLength(1);
    w.later(3 * 60_000); await w.r.tick();
    expect(am.asked).toHaveLength(2);
  });

  it('each source is a row on the Pollers page: every alert read is settled by code; a failed read is its error', async () => {
    const am = await fakeAm();
    let now = Date.parse('2026-12-18T10:00:00Z');
    const store = new SqliteStateStore(':memory:', { now: () => now });
    const pollers = new Pollers({ store, now: () => now });
    const r = new SourceReader({ store, catalogue: () => ok(cat(source(`{ type: alertmanager, alertmanager: { url: "${am.url}", pollEvery: 2m } }`))), workspace: 'acme', now: () => now, pollers });
    await r.tick();
    const row = () => pollers.view().components.find((c) => c.id === 'source:prom')!;
    expect(row()).toMatchObject({ name: 'Alertmanager prom', service: 'Alertmanager API', kind: 'operator-read', unit: 'alert', on: true, everyMs: 120_000, link: { href: '#config/Source/prom' } });
    expect(row().today).toMatchObject({ runs: 1, read: 3, byCode: 3, byModel: 0 });   // the left-out Watchdog was read too
    am.fail(503);
    now += 121_000; await r.tick();
    expect(row()).toMatchObject({ today: { runs: 2, errors: 1, read: 3 }, last: { ok: false, error: 'Alertmanager answered HTTP 503' } });
  });

  it('a wrong Source is refused when it is loaded', () => {
    const errs = (...d: string[]) => cat(...d).invalid.filter((e) => e.kind === 'Source').flatMap((e) => e.errors);
    expect(errs(source('{ type: alertmanager }'))).toEqual([expect.stringContaining('either credential')]);
    expect(errs(CRED, source('{ type: alertmanager, credential: am, alertmanager: { url: "https://am.example.com" } }'))).toEqual([expect.stringContaining('either credential')]);
    expect(errs(source('{ type: alertmanager, alertmanager: { url: "https://am.example.com", match: { severity: "(" } } }'))).toEqual(['spec.alertmanager.match.severity: not a regular expression']);
    expect(errs(source('{ type: alertmanager, alertmanager: { url: "https://am.example.com", pollEvery: 5s } }'))).toEqual(['spec.alertmanager.pollEvery: at least 15s']);
    expect(errs(source('{ type: skt, inCluster: true, alertmanager: { url: "https://am.example.com" } }'))).toEqual(['spec.alertmanager: only for type alertmanager']);
    expect(errs(source('{ type: alertmanager, inCluster: true, alertmanager: { url: "https://am.example.com" } }'))).toEqual([expect.stringContaining('leave out clusters')]);
    expect(errs(source('{ type: alertmanager, credential: aws-nonprod }'))).toEqual(['spec.credential: "aws-nonprod" is not an alertmanager-auth credential']);
    expect(errs(CRED, source('{ type: skt, inCluster: true, credential: am }'))).toEqual(['spec.credential: "am" is not a credential for reading another operator']);
    expect(cat(source('{ type: alertmanager, alertmanager: { url: "https://user:pw@am.example.com" } }')).invalid.some((e) => e.kind === 'Source')).toBe(true);
    // an agent never gets it
    const agent = cat(CRED, `---\n${M} Agent\nmetadata: { name: am-reader, workspace: acme }\nspec: { role: task, model: sonnet-exec, instructions: x, credentials: [am] }\n`).invalid.find((e) => e.name === 'am-reader');
    expect(agent!.errors).toEqual(expect.arrayContaining(['spec.credentials: "am" is held by core only and cannot be given to an agent']));
  });

  it('the connection: checked, tested with GET /api/v2/status, read by the source through its credential', async () => {
    const am = await fakeAm();
    const p = provider('alertmanager')!;
    expect(() => splitFields(p, { url: 'http://am.example.com', user: 'u', password: 'p' })).toThrow('only over https');
    expect(() => splitFields(p, { url: 'https://am.example.com', user: 'u' })).toThrow('both the user and the password');
    expect(() => splitFields(p, { url: 'https://am.example.com', user: 'u', password: 'p', token: 't' })).toThrow('not both');
    expect(() => splitFields(p, { url: 'https://u:p@am.example.com' })).toThrow('without a user');
    expect(splitFields(p, { url: 'http://alertmanager.monitoring.svc:9093', token: 't' }).secret).toEqual({ token: 't' });
    expect(splitFields(p, { url: 'http://am.example.com' })).toEqual({ public: { url: 'http://am.example.com' }, secret: {} });

    const catalogue = ok(cat(CRED, source('{ type: alertmanager, credential: am }')));
    const store = new SqliteStateStore(':memory:');
    const key = randomBytes(32);
    const s = new ConnectionService({ connections: new ConnectionStore(new DatabaseSync(':memory:'), 'acme', () => key), store, workspace: 'acme', catalogue: () => catalogue });
    s.save({ name: 'alertmanager', provider: 'alertmanager', fields: { url: am.url, user: 'reader', password: 'pw-123456' } }, 'anna', ['platform-lead']);
    expect(await s.check('alertmanager', 'anna')).toEqual({ ok: true, note: 'Alertmanager 0.28.1, cluster ready' });
    expect(am.asked[0]).toEqual({ method: 'GET', path: '/am/api/v2/status', auth: `Basic ${Buffer.from('reader:pw-123456').toString('base64')}` });
    expect(s.list()[0]!.usedBy).toEqual(['Credential am']);
    const r = new SourceReader({ store, catalogue: () => catalogue, workspace: 'acme', alertmanager: (n, f) => s.alertmanager(n, f) });
    expect(await r.tick()).toEqual([]);
    expect(r.state('prom')).toMatchObject({ ok: true, firing: 3 });
    expect(store.auditOf(['connection.used'])[0]!.data).toMatchObject({ name: 'alertmanager', for: 'source prom' });
    expect(() => s.alertmanager('aws-nonprod', 'x')).toThrow('no alertmanager-auth credential');
    expect(JSON.stringify([store.auditRows(1, 1000), store.listFindings({ workspace: 'acme' }), r.state('prom')])).not.toContain('pw-123456');
  });
});
