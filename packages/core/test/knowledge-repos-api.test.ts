/**
 * Knowledge bases over the API (docs/knowledge-repos.md): the cards and Needs a place as each person may see them; a
 * file labelled internal is only for the Policy's readers (by default the W1 approvers).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ApiUsers, DeviceLogins, KbSync, KnowledgeView, Operator, ScriptedModel, stepAt, totp, type DocsFile, type DocsHost } from '../src/index.js';

const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const YAML = `${M} Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }
---
${M} Policy
metadata: { name: p, workspace: acme }
spec: { environments: {}, approvers: { W1: [lead] } }
---
${M} ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
${M} Agent
metadata: { name: coordinator }
spec: { role: coordinator, model: m, instructions: c.md }
---
${M} Credential
metadata: { name: gitea-ro, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }
---
${M} OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
${M} OrgUnit
metadata: { name: payments, workspace: acme }
spec: { level: team, parent: acme-co, title: Payments }
---
${M} Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea-ro
  repositories:
    - { repository: acme/handbook, as: handbook, roles: [knowledge-base], knowledge: { internal: ["internal/**"] } }
`;
const FILES: Record<string, string> = {
  'misc/invoices.md': '# Invoices\n\nThe payments team sends invoices on the first of the month. [[vault]]\n',
  'internal/vault.md': '# Vault\n\nThe vault unseal ceremony needs two officers.\n',
};

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kbapi-'));
  writeFileSync(join(dir, 'all.yaml'), YAML);
  writeFileSync(join(dir, 'c.md'), 'coordinate');
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => e.errors.join())).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  const commit = { v: 'c1c1c1c1' };
  const host: DocsHost = {
    async head() { return commit.v; },
    async list() { return Object.entries(FILES).map(([path, t]): DocsFile => ({ path, sha: `s${t.length}`, size: t.length })); },
    async read(_r, _c, f) { return Buffer.from(FILES[f.path]!); },
  };
  const kb = new KbSync({ know, store, catalogue: () => cat, workspace: 'acme', hostFor: () => host });
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
  const knowledge = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seeds = new Map([['anna', users.add('anna', ['lead']).secret], ['boris', users.add('boris', ['dev']).secret]]);
  const devices = new DeviceLogins(join(dir, 'devices.json'), { audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  const borisToken = tokens.add('boris', ['dev']);
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, devices, knowledge, kb, pollMs: 20 } as ConstructorParameters<typeof ApiServer>[0]);
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signIn = async (name: string) => {
    clock += 30_000;
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: totp(seeds.get(name)!, stepAt(clock)) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  return { kb, call, signIn, commit, borisToken };
}

describe('knowledge bases over the API', () => {
  it('a reader of internal files sees them; another person never', async () => {
    const { call, signIn, borisToken } = await served();
    const anna = await signIn('anna'), boris = await signIn('boris');
    // Read now: counts only
    const read = await call('POST', '/api/knowledge/kb/read', { cookie: boris, body: { source: 'handbook' } });
    expect(read.json).toMatchObject({ source: 'handbook', ok: true, commit: 'c1c1c1c1', read: 2, files: 2, links: { resolved: 1, open: 0 }, flagged: 0 });
    // the reader of internal files (a W1 approver)
    const a = (await call('GET', '/api/knowledge/kb', { cookie: anna })).json;
    expect(a.internal).toBe(true);
    expect(a.sources[0]).toMatchObject({ name: 'handbook', files: 2, internal: 1, internalHidden: false, links: { resolved: 1 } });
    expect(a.queue.map((u: { path: string }) => u.path)).toEqual(['internal/vault.md', 'misc/invoices.md']);
    expect((await call('GET', '/api/knowledge/kb/file?source=handbook&path=internal%2Fvault.md', { cookie: anna })).status).toBe(200);
    expect((await call('GET', '/api/knowledge/kb/files?source=handbook', { cookie: anna })).json.map((f: { path: string; internal: boolean }) => [f.path, f.internal])).toEqual([['internal/vault.md', true], ['misc/invoices.md', false]]);
    expect((await call('GET', '/api/knowledge/kb/files?source=handbook', { cookie: boris })).json.map((f: { path: string }) => f.path)).toEqual(['misc/invoices.md']);
    // another person: the file is not there for them, not even as a link target or a page of chunks
    const b = (await call('GET', '/api/knowledge/kb', { cookie: boris })).json;
    expect(b).toMatchObject({ internal: false, sources: [{ files: 1, internalHidden: true, links: { resolved: 0 } }] });
    expect(b.queue.map((u: { path: string }) => u.path)).toEqual(['misc/invoices.md']);
    expect((await call('GET', '/api/knowledge/kb/file?source=handbook&path=internal%2Fvault.md', { cookie: boris })).status).toBe(404);
    const inv = (await call('GET', '/api/knowledge/kb/file?source=handbook&path=misc%2Finvoices.md', { cookie: boris })).json;
    expect(inv.out).toMatchObject([{ target: 'vault', to: '' }]);
    expect((await call('GET', '/api/knowledge/chunks?service=.kb%3Ahandbook%21internal', { cookie: boris })).json).toEqual([]);
    expect((await call('GET', '/api/knowledge/chunks?service=.kb%3Ahandbook%21internal', { cookie: anna })).json).toHaveLength(1);
    // the same person with an API token: the same answer (an MCP token or Hyperhands never reads them: knowledge-repos.test.ts)
    expect((await call('GET', '/api/knowledge/kb', { token: borisToken })).json).toMatchObject({ internal: false, sources: [{ files: 1 }] });
    // a person places a file that waits
    expect((await call('POST', '/api/knowledge/kb/place', { cookie: boris, body: { source: 'handbook', path: 'internal/vault.md', node: 'org:payments' } })).status).toBe(404);
    expect((await call('POST', '/api/knowledge/kb/place', { cookie: boris, body: { source: 'handbook', path: 'misc/invoices.md', node: 'org:payments' } })).json).toEqual({ placed: 'misc/invoices.md', node: 'org:payments' });
    expect((await call('GET', '/api/knowledge/kb', { cookie: boris })).json.queue).toEqual([]);
  });

  it('the push webhook is a doorbell: no sign-in, its own repository only, a push of a new commit makes dop look', async () => {
    const { kb, call, signIn, commit } = await served();
    const boris = await signIn('boris');
    await call('POST', '/api/knowledge/kb/read', { cookie: boris, body: { source: 'handbook' } });
    expect((await call('POST', '/api/hooks/knowledge/nope', { body: { ref: 'refs/heads/main', after: 'c2' } })).status).toBe(404);
    expect((await call('POST', '/api/hooks/knowledge/handbook', { body: { ref: 'refs/heads/main', after: 'c2', repository: { full_name: 'other/repo' } } })).status).toBe(404);
    expect((await call('POST', '/api/hooks/knowledge/handbook', { body: { ref: 'refs/heads/main', after: 'c1c1c1c1', repository: { full_name: 'acme/handbook' } } })).json).toEqual({ ok: true, queued: false, why: 'that commit is read already' });
    commit.v = 'c2c2c2c2';
    expect((await call('POST', '/api/hooks/knowledge/handbook', { body: { ref: 'refs/heads/main', after: 'c2c2c2c2', repository: { full_name: 'acme/handbook' } } })).json).toEqual({ ok: true, queued: true });
    const [r] = await kb.tick();
    expect(r).toMatchObject({ ok: true, commit: 'c2c2c2c2' });
    expect((await call('GET', '/api/knowledge/kb', { cookie: boris })).json.sources[0].hook).toMatchObject({ ok: true });
    expect((await call('GET', '/api/hooks/knowledge/handbook')).status).toBe(405);
  });
});
