/**
 * GET /api/store/metrics (the KurwaDB page): as Health, any signed-in caller of the profile (a person in the dashboard or
 * an API token), nobody else; ?range is 24h or 7d; ?series=0 for the Fleet card; "off" while the double write is off.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, stepAt, totp } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(on: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kwapi-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const cat = loadCatalogue(dir);
  const store = new SqliteStateStore(':memory:');
  const asked: unknown[][] = [];
  if (on) (store as unknown as { storeMetrics: (...a: unknown[]) => unknown }).storeMetrics = (...a: unknown[]) => { asked.push(a); return { mode: 'dual', open: true, status: 'degraded', why: '2 side-by-side reads differed', parts: ['knowledge'], shadow: { diffs: 2 } }; };
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seed = users.add('anna', ['platform-lead']).secret;
  const token = tokens.add('ci-bot', ['viewer']);
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (path: string, x: { token?: string; cookie?: string } = {}) => {
    const r = await fetch(`${base}${path}`, { headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie } : {}) } });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signIn = async () => {
    clock += 30_000;
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(seed, stepAt(clock)) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { call, signIn, token, asked };
}

describe('GET /api/store/metrics', () => {
  it('a person and an API token read it; nobody without a sign-in; the range and series are passed on', async () => {
    const w = await served(true);
    expect((await w.call('/api/store/metrics')).status).toBe(401);
    expect((await w.call('/api/store/metrics', { token: 'not-a-token' })).status).toBe(401);
    const t = await w.call('/api/store/metrics', { token: w.token });
    expect(t.status).toBe(200);
    expect(t.json).toMatchObject({ workspace: 'acme', store: { mode: 'dual', status: 'degraded', shadow: { diffs: 2 } } });
    expect(t.json.build).toBeDefined();
    const p = await w.call('/api/store/metrics?range=7d&series=0', { cookie: await w.signIn() });
    expect(p.status).toBe(200);
    expect(w.asked).toEqual([['24h', { series: true }], ['7d', { series: false }]]);
    const bad = await w.call('/api/store/metrics?range=30d', { token: w.token });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/24h or 7d/);
  });

  it('with the double write off: mode off (the Fleet card is not shown)', async () => {
    const w = await served(false);
    const t = await w.call('/api/store/metrics', { token: w.token });
    expect(t.status).toBe(200);
    expect(t.json.store).toEqual({ mode: 'off' });
  });
});
