import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, Operator, Pollers, ScriptedModel, SourceReader, WEBHOOK_MAX_BYTES, parseWebhook } from '../src/index.js';

const fixture = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, `fixtures/alertmanager-webhook-${n}.json`), 'utf8')) as Record<string, any>;
const FIRING = fixture('firing');
const RESOLVED = fixture('resolved');
const FP_A = '4b8e6d2a91c3f705';
const FP_B = '9a0c1e3b5d7f2468';

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const source = (spec: string, name = 'infra-alerts') => `---\n${M} Source\nmetadata: { name: ${name}, workspace: acme }\nspec: ${spec}\n`;
const PUSHED = source('{ type: alertmanager, alertmanager: { receive: true, exclude: [{ alertname: Watchdog }] } }');
function cat(...docs: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-amw-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'alertmanager.yaml'), docs.join(''));
  return loadCatalogue(dir);
}
const ok = (c: ReturnType<typeof cat>) => { expect(c.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]); return c; };

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function world(o: { docs?: string[]; noAuth?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-amw-api-'));
  let now = Date.parse('2026-12-18T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  let catalogue = ok(cat(...(o.docs ?? [PUSHED, source('{ type: alertmanager, alertmanager: { receive: true } }', 'other-alerts')])));
  const op = new Operator({ store, catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }), costUsd: 0 }), workspace: 'acme', runner: async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }), owner: 't' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const person = tokens.add('platform-lead');
  const anna = tokens.add('anna');
  const sourceTokens = new ApiTokens(join(dir, 'source-tokens.json'));
  const token = sourceTokens.add('infra-alerts', ['source:infra-alerts'], 'dopam_');
  const otherToken = sourceTokens.add('other-alerts', ['source:other-alerts'], 'dopam_');
  const pollers = new Pollers({ store, now: () => now });
  const logs: string[] = [];
  const sources = new SourceReader({ store, workspace: 'acme', catalogue: () => catalogue, now: () => now, pollers });
  api = new ApiServer({ store, operator: op, catalogue, workspace: 'acme', tokens, sourceTokens, sources, pollers, now: () => now, log: (s: string) => logs.push(s), ...(o.noAuth ? { noAuth: { name: 'local', roles: [] } } : {}) } as ConstructorParameters<typeof ApiServer>[0]);
  // the loop registers the source on the Pollers page
  await sources.tick();
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const push = async (body: unknown, auth: string | null = token, o2: { path?: string; method?: string } = {}) => {
    const r = await fetch(`${base}${o2.path ?? '/api/sources/infra-alerts/alertmanager'}`, {
      method: o2.method ?? 'POST', headers: { ...(auth ? { Authorization: `Bearer ${auth}` } : {}), 'Content-Type': 'application/json' },
      ...((o2.method ?? 'POST') === 'POST' ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    return { status: r.status, headers: r.headers, json: await r.json().catch(() => null) as Record<string, unknown> | null };
  };
  const alerts = (status: 'open' | 'resolved' | 'ticketed' = 'open') => store.listFindings({ workspace: 'acme', status }).filter((f) => f.kind === 'alert');
  const row = () => pollers.view().components.find((c) => c.id === 'source:infra-alerts')!;
  return { store, sources, pollers, person, anna, token, otherToken, sourceTokens, push, alerts, row, base, logs, dir,
    later: (ms: number) => { now += ms; }, use: (c: ReturnType<typeof cat>) => { catalogue = ok(c); } };
}

describe('Alertmanager webhook: the payload', () => {
  it('reads version 4: every alert with its own status; the labels of the example', () => {
    const { receiver, alerts } = parseWebhook(FIRING);
    expect(receiver).toBe('devops-operator');
    expect(alerts.map((a) => [a.status, a.alert.fingerprint, a.alert.labels.host])).toEqual([['firing', FP_A, 'node-a'], ['firing', FP_B, 'node-b']]);
    expect(alerts[0]!.alert).toEqual({
      fingerprint: FP_A, startsAt: '2026-12-18T08:12:00.000Z', annotations: { summary: 'Filesystem / on node-a will fill up within 24 hours' },
      labels: { alertname: 'DiskWillFillIn24h', severity: 'warning', host: 'node-a', instance: 'node-a:9100', job: 'node', mountpoint: '/', device: '/dev/md2', fstype: 'ext4', role: 'db' },
      expr: 'predict_linear', // the rule, from generatorURL: for links into the monitoring
    });
    expect(parseWebhook(RESOLVED).alerts.map((a) => a.status)).toEqual(['resolved', 'firing']);
  });

  it('drops what it does not know; makes a fingerprint from the labels when there is none', () => {
    const body = { version: '4', alerts: [
      { status: 'pending', labels: { alertname: 'X' } }, { status: 'firing', labels: {} }, 'junk',
      { status: 'firing', labels: { job: 'node', alertname: 'NoPrint' } }, { status: 'firing', labels: { alertname: 'NoPrint', job: 'node' }, fingerprint: '../x' },
    ] };
    const { alerts } = parseWebhook(body);
    expect(alerts.map((a) => a.alert.labels.alertname)).toEqual(['NoPrint', 'NoPrint']);
    expect(alerts[0]!.alert.fingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(alerts[1]!.alert.fingerprint).toBe(alerts[0]!.alert.fingerprint);    // the same labels in another order
    expect(() => parseWebhook({ version: '3', alerts: [] })).toThrow('version 3');
    expect(() => parseWebhook({ version: '4' })).toThrow('no alerts list');
    expect(() => parseWebhook([])).toThrow('not an Alertmanager webhook');
  });

  it('receive is its own mode: no url, credential or pollEvery; staleAfter only with it', () => {
    const errs = (...d: string[]) => cat(...d).invalid.filter((e) => e.kind === 'Source').flatMap((e) => e.errors);
    expect(errs(PUSHED)).toEqual([]);
    expect(errs(source('{ type: alertmanager, alertmanager: { receive: true, staleAfter: 30m, match: { severity: "warning|critical" } } }'))).toEqual([]);
    expect(errs(source('{ type: alertmanager, alertmanager: { receive: true, url: "https://am.example.com" } }'))).toEqual([expect.stringContaining('spec.alertmanager.receive: a pushed source has no credential, url or pollEvery')]);
    expect(errs(source('{ type: alertmanager, alertmanager: { receive: true, pollEvery: 30s } }'))).toEqual([expect.stringContaining('no credential, url or pollEvery')]);
    expect(errs(source('{ type: alertmanager, alertmanager: { receive: true, staleAfter: 2m } }'))).toEqual(['spec.alertmanager.staleAfter: at least 5m']);
    expect(errs(source('{ type: alertmanager, alertmanager: { url: "https://am.example.com", staleAfter: 3h } }'))).toEqual([expect.stringContaining('staleAfter: only with receive: true')]);
    expect(errs(source('{ type: alertmanager, alertmanager: { receive: true, staleAfter: 3d } }'))).not.toEqual([]);
    expect(errs(source('{ type: skt, inCluster: true, alertmanager: { receive: true } }'))).toEqual(['spec.alertmanager: only for type alertmanager']);
  });
});

describe('Alertmanager webhook: POST /api/sources/<name>/alertmanager', () => {
  it('firing, then resolved, then firing again: the same mapping as a polled alert', async () => {
    const w = await world();
    const r = await w.push(FIRING);
    expect(r).toMatchObject({ status: 200, json: { ok: true, firing: 2, resolved: 0, left: 0 } });
    expect(w.alerts().map((f) => [f.key, f.figure, f.data.host, f.data.state])).toEqual([[`alert:infra-alerts:${FP_A}`, 2, 'node-a', 'firing'], [`alert:infra-alerts:${FP_B}`, 2, 'node-b', 'firing']]);
    const a = w.alerts().find((f) => f.data.host === 'node-a')!;
    expect(a.title).toBe('DiskWillFillIn24h on node-a: Filesystem / on node-a will fill up within 24 hours');
    expect(a.data).toMatchObject({ source: 'infra-alerts', alert: 'DiskWillFillIn24h', severity: 'warning', labels: { mountpoint: '/', device: '/dev/md2', fstype: 'ext4', role: 'db', job: 'node' } });
    const st = w.sources.state('infra-alerts')!;
    expect(st).toMatchObject({ ok: true, firing: 2, findings: 2, pushedAt: Date.parse('2026-12-18T10:00:00Z') });
    expect(st.stale).toBeUndefined();
    expect(st.points!.map((p) => [p.name, p.state, p.kind, p.operator])).toEqual([['node-a', 'symptom', 'host', 'alertmanager'], ['node-b', 'symptom', 'host', 'alertmanager']]);

    // the repeat of the same group (repeat_interval): no second finding
    w.later(60_000);
    expect((await w.push(FIRING)).status).toBe(200);
    expect(w.alerts()).toHaveLength(2);

    // node-a resolved, node-b still firing in the same group
    w.later(60_000);
    expect((await w.push(RESOLVED)).json).toMatchObject({ firing: 1, resolved: 1 });
    expect(w.alerts().map((f) => f.data.host)).toEqual(['node-b']);
    const [res] = w.alerts('resolved');
    expect(res!.data).toMatchObject({ host: 'node-a', state: 'resolved', resolvedAt: '2026-12-18T10:02:00.000Z' });
    expect(w.sources.state('infra-alerts')!.points!.map((p) => [p.name, p.state])).toEqual([['node-a', 'ok'], ['node-b', 'symptom']]);

    // a push of another group says nothing about these: node-b stays firing
    w.later(60_000);
    await w.push({ version: '4', status: 'firing', receiver: 'devops-operator', alerts: [{ status: 'firing', labels: { alertname: 'NodeDown', severity: 'critical', instance: 'node-c:9100' }, fingerprint: 'c0ffee', annotations: {}, startsAt: '2026-12-18T10:03:00Z' }] });
    expect(w.alerts().map((f) => [f.data.alert, f.figure])).toEqual([['NodeDown', 4], ['DiskWillFillIn24h', 2]]);

    // node-a fires again: the same finding opens again
    w.later(60_000);
    await w.push(FIRING);
    expect(w.alerts('resolved')).toEqual([]);
    expect(w.alerts().find((f) => f.data.host === 'node-a')).toMatchObject({ id: res!.id, status: 'open', data: { state: 'firing' } });
    expect(w.store.auditOf(['source.alert']).map((x) => `${String(x.data.alert)} ${String(x.data.host)} ${String(x.data.change)}`)).toEqual([
      'DiskWillFillIn24h node-a firing', 'DiskWillFillIn24h node-b firing', 'DiskWillFillIn24h node-a resolved', 'NodeDown node-c firing', 'DiskWillFillIn24h node-a firing again']);

    // a Watchdog is left out by exclude, but counted as read and settled by code
    await w.push({ version: '4', alerts: [{ status: 'firing', labels: { alertname: 'Watchdog' }, fingerprint: 'aa' }] }).then((x) => expect(x.json).toMatchObject({ firing: 0, left: 1 }));

    // the Pollers row: a push is a run; read = alerts in the push; all by code
    expect(w.row()).toMatchObject({ name: 'Alertmanager infra-alerts', service: 'Alertmanager webhook', kind: 'operator-read', unit: 'alert', everyMs: null, every: 'pushed by Alertmanager', on: true, warn: false });
    expect(w.row().today).toMatchObject({ runs: 6, errors: 0, read: 2 + 2 + 2 + 1 + 2 + 1, byCode: 10, byModel: 0 });
    // the token is in no row, no finding, no state, no log
    const all = JSON.stringify([w.store.auditRows(1, 1000), w.store.listFindings({ workspace: 'acme' }), w.sources.state('infra-alerts'), w.pollers.view(), w.logs]);
    expect(all).not.toContain(w.token);
    // the record mode keeps the file as a record (state/test/profile-files)
    if (existsSync(join(w.dir, 'source-tokens.json'))) expect(readFileSync(join(w.dir, 'source-tokens.json'), 'utf8')).not.toContain(w.token);
  });

  it('only the token of that source: not without one, not a wrong one, not a person\'s, not another source\'s', async () => {
    const w = await world();
    for (const auth of [null, 'dopam_wrong-token-123456789012345678', w.person, w.otherToken]) {
      const r = await w.push(FIRING, auth);
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toBe('Bearer');
    }
    expect((await w.push(FIRING, `${w.token}x`)).status).toBe(401);
    expect(await w.push(FIRING, null, { method: 'GET' })).toMatchObject({ status: 405 });
    expect((await w.push(FIRING, w.token, { method: 'PUT' })).status).toBe(405);
    expect(w.alerts()).toEqual([]);
    // refused tries: one audit row a minute, without the token
    const refused = w.store.auditOf(['source.push.refused']);
    expect(refused).toHaveLength(1);
    expect(JSON.stringify(refused)).not.toContain('wrong-token');

    // a source token opens nothing else of the API
    for (const p of ['/api/me', '/api/findings', '/api/settings/source-tokens', '/api/sources/infra-alerts']) {
      const r = await fetch(`${w.base}${p}`, { headers: { Authorization: `Bearer ${w.token}` } });
      expect([p, r.status]).toEqual([p, 401]);
    }
    // other paths under /api/sources need a sign-in as before
    expect((await fetch(`${w.base}/api/sources/infra-alerts/other`, { method: 'POST', headers: { Authorization: `Bearer ${w.token}` } })).status).toBe(401);
    // the other source takes its own token; the path of a profile works too (several profiles on one address)
    expect((await w.push({ version: '4', alerts: [] }, w.otherToken, { path: '/api/sources/other-alerts/alertmanager' })).status).toBe(200);
    expect((await w.push(FIRING, w.token, { path: '/w/acme/api/sources/infra-alerts/alertmanager' })).status).toBe(200);
  });

  it('without sign-in (serve --no-auth) the webhook still needs its token', async () => {
    const w = await world({ noAuth: true });
    expect((await w.push(FIRING, null)).status).toBe(401);
    expect((await w.push(FIRING)).status).toBe(200);
  });

  it('a rotated token: the old one is refused, the new one taken; revoked: none is', async () => {
    const w = await world();
    expect((await w.push(FIRING)).status).toBe(200);
    // from Settings: anyone signed in (the Policy lists no approvers.connections)
    const call = (auth: string, action: string) => fetch(`${w.base}/api/settings/source-tokens/infra-alerts`, { method: 'POST', headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
    const list = await (await fetch(`${w.base}/api/settings/source-tokens`, { headers: { Authorization: `Bearer ${w.person}` } })).json() as { sources: Record<string, unknown>[] };
    expect(list.sources).toEqual([
      { name: 'infra-alerts', path: 'api/sources/infra-alerts/alertmanager', token: { created: expect.any(Number) }, enabled: true, pushedAt: Date.parse('2026-12-18T10:00:00Z'), stale: null },
      { name: 'other-alerts', path: 'api/sources/other-alerts/alertmanager', token: { created: expect.any(Number) }, enabled: true, pushedAt: null, stale: expect.stringContaining('no push yet') },
    ]);
    expect(JSON.stringify(list)).not.toContain(w.token);
    const r = await call(w.person, 'rotate');
    const { token } = await r.json() as { token: string };
    expect(r.status).toBe(200);
    expect(token).toMatch(/^dopam_/);
    expect((await w.push(FIRING, w.token)).status).toBe(401);
    expect((await w.push(FIRING, token)).status).toBe(200);
    expect(w.store.auditOf(['source.token']).map((x) => [x.actor, x.data.change])).toEqual([['platform-lead', 'rotated']]);
    expect(JSON.stringify(w.store.auditRows(1, 1000))).not.toContain(token);

    expect((await call(w.person, 'revoke')).status).toBe(200);
    expect((await w.push(FIRING, token)).status).toBe(401);
    expect((await call(w.person, 'revoke')).status).toBe(404);
    expect((await call(w.person, 'nonsense')).status).toBe(400);
    // a source that is not pushed gets no token
    expect((await fetch(`${w.base}/api/settings/source-tokens/skt-cluster`, { method: 'POST', headers: { Authorization: `Bearer ${w.person}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'rotate' }) })).status).toBe(404);
  });

  it('413 above 1 MiB; 400 for a body that is not a webhook (shown on the Pollers row); 429 above the rate', async () => {
    const w = await world();
    const big = JSON.stringify({ version: '4', alerts: [], pad: 'x'.repeat(WEBHOOK_MAX_BYTES) });
    expect((await w.push(big)).status).toBe(413);
    // without the token a big body is refused before it is read
    expect((await w.push(big, null)).status).toBe(401);
    expect(await w.push('{"not json')).toMatchObject({ status: 400, json: { error: 'the body is not JSON' } });
    expect(await w.push({ version: '4' })).toMatchObject({ status: 400 });
    expect(w.row()).toMatchObject({ today: { errors: 3 }, last: { ok: false, error: expect.stringContaining('no alerts list') } });
    expect(w.alerts()).toEqual([]);

    let limited = 0;
    for (let i = 0; i < 70; i++) if ((await w.push({ version: '4', alerts: [] })).status === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    expect((await w.push({ version: '4', alerts: [] })).headers.get('retry-after')).toBe('5');
    // the other source has its own bucket
    expect((await w.push({ version: '4', alerts: [] }, w.otherToken, { path: '/api/sources/other-alerts/alertmanager' })).status).toBe(200);
    // and it refills: one a second
    w.later(10_000);
    expect((await w.push({ version: '4', alerts: [] })).status).toBe(200);
  });

  it('a source that is off refuses its webhook; an unknown one is 404', async () => {
    const w = await world();
    w.use(cat(source('{ type: alertmanager, enabled: false, alertmanager: { receive: true } }'), source('{ type: alertmanager, alertmanager: { receive: true } }', 'other-alerts')));
    expect((await w.push(FIRING)).status).toBe(409);
    w.use(cat(source('{ type: alertmanager, alertmanager: { receive: true } }', 'other-alerts')));
    expect((await w.push(FIRING)).status).toBe(404);
  });
});

describe('Alertmanager webhook: staleness', () => {
  it('no push for longer than staleAfter is stale in Fleet and Pollers; the alerts stay firing', async () => {
    const w = await world();
    await w.sources.tick();
    expect(w.sources.state('infra-alerts')).toMatchObject({ ok: true, firing: 0, stale: expect.stringContaining('no push yet') });
    expect(w.row()).toMatchObject({ on: true, warn: true, why: expect.stringContaining('no push yet') });

    await w.push(FIRING);
    await w.sources.tick();
    expect(w.sources.state('infra-alerts')!.stale).toBeUndefined();
    expect(w.row()).toMatchObject({ warn: false, why: null });

    // the default is 3 h: a little under it is fine, over it is stale
    w.later(3 * 3_600_000 - 60_000); await w.sources.tick();
    expect(w.sources.state('infra-alerts')!.stale).toBeUndefined();
    w.later(2 * 60_000); await w.sources.tick();
    expect(w.sources.state('infra-alerts')).toMatchObject({ stale: 'no push since 2026-12-18 10:00 UTC', firing: 2, pushedAt: Date.parse('2026-12-18T10:00:00Z') });
    expect(w.row()).toMatchObject({ warn: true, why: 'no push since 2026-12-18 10:00 UTC' });
    // nothing is resolved for it
    expect(w.alerts().map((f) => f.data.state)).toEqual(['firing', 'firing']);
    expect(w.sources.state('infra-alerts')!.points!.map((p) => p.state)).toEqual(['symptom', 'symptom']);

    // the next push ends it
    await w.push(FIRING);
    expect(w.sources.state('infra-alerts')!.stale).toBeUndefined();
  });

  it('staleAfter sets the window', async () => {
    const w = await world({ docs: [source('{ type: alertmanager, alertmanager: { receive: true, staleAfter: 30m } }')] });
    await w.push(FIRING);
    w.later(29 * 60_000); await w.sources.tick();
    expect(w.sources.state('infra-alerts')!.stale).toBeUndefined();
    w.later(2 * 60_000); await w.sources.tick();
    expect(w.sources.state('infra-alerts')!.stale).toContain('no push since');
  });

  it('after a restart the firing alerts and the last push come back from the store', async () => {
    const w = await world();
    await w.push(FIRING);
    await w.push(RESOLVED);
    w.later(60_000);
    const again = new SourceReader({ store: w.store, workspace: 'acme', catalogue: () => ok(cat(PUSHED)), now: () => Date.parse('2026-12-18T10:01:00Z') });
    await again.tick();
    expect(again.state('infra-alerts')).toMatchObject({ firing: 1, pushedAt: Date.parse('2026-12-18T10:00:00Z') });
    expect(again.state('infra-alerts')!.stale).toBeUndefined();
    expect(again.state('infra-alerts')!.points!.map((p) => [p.name, p.state])).toEqual([['node-b', 'symptom']]);
    // a later resolved push still finds it
    again.receive('infra-alerts', parseWebhook({ ...FIRING, alerts: FIRING.alerts.slice(1).map((a: Record<string, unknown>) => ({ ...a, status: 'resolved' })) }).alerts);
    expect(w.alerts()).toEqual([]);
    expect(w.alerts('resolved')).toHaveLength(2);
  });
});
