import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, Operator, ScriptedModel, Settings, stepAt, totp } from '../src/index.js';

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

/** A served profile (two-person rule off), anna signed in with a code: `call` as her browser. */
export async function served(profile: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-agent-page-'));
  writeFileSync(join(dir, 'all.yaml'), profile);
  const store = new SqliteStateStore(':memory:');
  const config = new ConfigStore(':memory:');
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  expect(settings.catalogue.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) }), workspace: 'acme', owner: 'test' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  const users = new ApiUsers(join(dir, 'api-users.json'));
  const seed = users.add('anna', ['platform-lead']).secret;
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens, users, twoPerson: false, pollMs: 20 });
  const { port } = await api.listen(0);
  const r = await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'anna', code: totp(seed, stepAt(Date.now())) }) });
  expect(r.status).toBe(200);
  const cookie = r.headers.get('set-cookie')!.split(';')[0]!;
  const call = async (method: string, path: string, body?: unknown) => {
    const x = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Cookie: cookie, 'X-DOP': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await x.text();
    return { status: x.status, json: text ? JSON.parse(text) as Record<string, unknown> : null };
  };
  const spec = <T = Record<string, unknown>>(kind: string, name: string) => (settings.catalogue.find(kind as never, name, 'acme')!.resource as unknown as { spec: T }).spec;
  return { settings, store, call, spec };
}
