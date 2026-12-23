/**
 * The monitoring API of one profile (SPEC §5.10.15): off without a connection, a stored Prometheus-compatible
 * connection tested and queried read-only, links on an alert finding, a task's evidence on its page.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { openWorkspaceState } from '@devops-operator/state';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

/** A Prometheus API: `up` is 1 for two targets, anything else is 0.5; a range has 30 points. */
async function fakeProm() {
  const queries: string[] = [];
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://x');
    const json = (o: unknown, s = 200) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const q = u.searchParams.get('query') ?? '';
    queries.push(`${q} ${req.headers.authorization ?? ''}`);
    if (u.pathname === '/api/v1/query') return json({ status: 'success', data: q === '1' ? { resultType: 'scalar', result: [1, '1'] } : { resultType: 'vector', result: q === 'up' ? [{ metric: { __name__: 'up', job: 'a' }, value: [1, '1'] }, { metric: { __name__: 'up', job: 'b' }, value: [1, '1'] }] : [{ metric: {}, value: [1, '0.5'] }] } });
    if (u.pathname === '/api/v1/query_range') {
      const start = Number(u.searchParams.get('start')), step = Number(u.searchParams.get('step'));
      return json({ status: 'success', data: { resultType: 'matrix', result: [{ metric: { job: 'a' }, values: Array.from({ length: 30 }, (_, i) => [start + i * step, String(i % 5)]) }] } });
    }
    if (u.pathname === '/api/v1/status/buildinfo') return json({ status: 'success', data: { version: '3.0.0' } });
    json({ status: 'error', error: 'not found' }, 404);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, queries, close: () => srv.close() };
}

describe('monitoring API', () => {
  it('off until a connection is added; then a test, read-only queries, links on an alert, evidence on the task', async () => {
    const prom = await fakeProm();
    const dir = mkdtempSync(join(tmpdir(), 'dop-mon-api-'));
    // the Alertmanager the alert came from (pushed, so nothing is polled): an alert of a source that is gone is closed
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(agents, 'am.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Source\nmetadata: { name: am, workspace: acme }\nspec:\n  type: alertmanager\n  alertmanager: { receive: true }\n');
    const token = 'm'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'ann', DOP_TOKEN_ROLES: 'platform-lead' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: r }); });
    for (const k of ['DOP_TOKEN', 'DOP_TOKEN_NAME', 'DOP_TOKEN_ROLES']) delete process.env[k];
    const url = `http://127.0.0.1:${port}`;
    const H = { Authorization: `Bearer ${token}`, 'X-DOP': '1', 'Content-Type': 'application/json' };
    const get = async (p: string) => (await fetch(`${url}${p}`, { headers: H })).json() as Promise<any>;
    const post = async (p: string, b: unknown) => { const r = await fetch(`${url}${p}`, { method: 'POST', headers: H, body: JSON.stringify(b) }); return { status: r.status, body: await r.json() as any }; };
    try {
      // seeded: an alert finding with its rule, and a task with a before and an after
      const st = openWorkspaceState(join(dir, 'data'), 'acme');
      st.upsertFinding({ workspace: 'acme', kind: 'alert', key: 'alert:am:f1', title: 'HighErrors on api', figure: 4, proposal: 'look', hours: null, data: { source: 'am', alert: 'HighErrors', expr: 'rate(errors[5m]) > 0.1', labels: { instance: 'api-1:9100' }, state: 'firing' } });
      st.upsertTask({ key: 'OPS-7', workspace: 'acme', title: 'errors after deploy', state: 'Done' });
      st.audit({ task: 'OPS-7', actor: 'agent', kind: 'evidence.before', data: { phase: 'before', label: 'error rate', connection: 'prom', kind: 'instant', query: 'sum(rate(errors[5m]))', value: 0.25, series: [], points: [], at: 1, by: 'agent' } });
      st.audit({ task: 'OPS-7', actor: 'core', kind: 'evidence.after', data: { phase: 'after', label: 'error rate', connection: 'prom', kind: 'instant', query: 'sum(rate(errors[5m]))', value: 0.05, before: { at: 1, value: 0.25 }, change: -0.2, changePct: -80, series: [], points: [], at: 2, by: 'core' } });
      st.close();

      expect(await get('/api/monitoring')).toEqual({ enabled: false, connections: [] });
      expect((await post('/api/monitoring/query', { query: 'up' })).status).toBe(409);
      expect((await get('/api/findings')).findings[0].metrics).toBeUndefined();

      const saved = await post('/api/connections/save', { name: 'prom', provider: 'prometheus', fields: { url: prom.url, perMinute: '4' } });
      expect(saved.status).toBe(200);
      expect((await post('/api/connections/test', { name: 'prom' })).body).toEqual({ ok: true, note: 'PromQL works (version 3.0.0)' });
      expect(await get('/api/monitoring')).toEqual({ enabled: true, connections: [{ name: 'prom', provider: 'prometheus', url: prom.url }] });

      const inst = await post('/api/monitoring/query', { connection: 'prom', query: 'up' });
      expect(inst.body).toMatchObject({ kind: 'instant', connection: 'prom', query: 'up', count: 2, series: [{ labels: 'up{job="a"}', value: 1 }, { labels: 'up{job="b"}', value: 1 }] });
      const rng = await post('/api/monitoring/query', { connection: 'prom', kind: 'range', query: 'errors', start: '1h' });
      expect(rng.body.series[0]).toMatchObject({ labels: '{job="a"}', min: 0, max: 4 });
      expect(rng.body.series[0].points).toHaveLength(30);
      expect((await post('/api/monitoring/query', { connection: 'prom', kind: 'range', query: 'errors', start: '30d' })).status).toBe(422);
      // four a minute (the refused range counted too): the fifth query in this minute is refused
      expect((await post('/api/monitoring/query', { connection: 'prom', query: 'up' })).status).toBe(200);
      const over = await post('/api/monitoring/query', { connection: 'prom', query: 'up' });
      expect(over.status).toBe(422);
      expect(over.body.error).toContain('at most 4 queries a minute');

      const f = (await get('/api/findings')).findings[0];
      expect(f.metrics.map((m: { label: string }) => m.label)).toEqual(['HighErrors: its rule', 'is the target up']);
      expect(f.metrics[0].url).toContain(`${prom.url}/graph?g0.expr=`);

      const t = await get('/api/tasks/OPS-7');
      expect(t.evidence.map((e: { phase: string; value: number }) => [e.phase, e.value])).toEqual([['before', 0.25], ['after', 0.05]]);
      expect(prom.queries.every((q) => !q.includes(token))).toBe(true);
    } finally { ac.abort(); await done; prom.close(); }
  }, 30_000);
});
