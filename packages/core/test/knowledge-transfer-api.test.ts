/**
 * Knowledge export and import over the API: a person of the profile only (dashboard with a code, or a terminal
 * signed in as them), never an API token, a session opened with a token, or nobody; plan, import and undo.
 */
import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ApiUsers, ClaudeNotConnectedError, DeviceLogins, IMPORT_BODY_BYTES, IMPORT_FILE_BYTES, KnowledgeView, LEARN_DEFAULTS, Operator, ScriptedModel, ageDecrypt, isAge, stepAt, totp, unzip, zip } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [`${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`, `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`, `${H('Service', 'billing')}spec: { title: Billing, team: payments }`].join('\n---\n');

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { knowledge?: Partial<ConstructorParameters<typeof KnowledgeView>[0]>; api?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kxapi-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), TREE);
  const cat = loadCatalogue(dir);
  const store = memState();
  const know = store.knowledge('acme');
  const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 'test' });
  const knowledge = new KnowledgeView({ store, know, catalogue: () => cat, workspace: 'acme', ...o.knowledge });
  const tokens = new ApiTokens(join(dir, 'api-tokens.json'));
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seeds = new Map(['anna', 'boris'].map((n) => [n, users.add(n, ['platform-lead']).secret]));
  const devices = new DeviceLogins(join(dir, 'devices.json'), { audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  const service = tokens.add('anna', ['platform-lead']);
  api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, users, devices, knowledge, pollMs: 20, ...o.api } as ConstructorParameters<typeof ApiServer>[0]);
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
  const device = async (name: string) => {
    const st = (await call('POST', '/api/device/start', { body: { device: `${name}-mac` } })).json;
    await call('POST', '/api/device/approve', { cookie: await signIn(name), body: { code: st.userCode } });
    return (await call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json.access as string;
  };
  know.addFact({ node: 'service:billing', text: 'Billing deploys through Argo CD.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  know.addFact({ node: 'org:payments', text: 'Payments on-call is in #pay-oncall.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  return { store, know, call, signIn, device, service, base };
}

describe('knowledge export and import over the API', () => {
  it('a person exports (JSON, Markdown, encrypted, one branch); an API token, a token session and nobody may not', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    const j = await w.call('POST', '/api/knowledge/export', { cookie: c, body: {} });
    expect(j.status).toBe(200);
    expect(j.json).toMatchObject({ name: 'acme', format: 'json', encrypted: false, filename: 'acme.knowledge.json', counts: { facts: 2 } });
    expect(JSON.parse(Buffer.from(j.json.file, 'base64').toString()).schema).toBe('dop.knowledge/v1');
    const md = await w.call('POST', '/api/knowledge/export', { cookie: c, body: { format: 'md', node: 'org:payments' } });
    expect(md.json.filename).toBe('acme-acme-co-payments.knowledge.zip');
    expect(unzip(Buffer.from(md.json.file, 'base64')).map((f) => f.path)).toEqual(['README.md', 'payments.md', 'payments/billing.md']);
    const files = await w.call('POST', '/api/knowledge/export', { cookie: c, body: { format: 'md', layout: 'files' } });
    expect(files.json.files.length).toBe(4);
    const enc = await w.call('POST', '/api/knowledge/export', { cookie: c, body: { passphrase: 'correct horse battery staple' } });
    const file = Buffer.from(enc.json.file, 'base64');
    expect(isAge(file)).toBe(true);
    expect(ageDecrypt(file, { passphrase: 'correct horse battery staple' }).toString()).toContain('Argo CD');
    expect((await w.call('POST', '/api/knowledge/export', { cookie: c, body: { format: 'pdf' } })).status).toBe(400);
    expect((await w.call('POST', '/api/knowledge/export', { cookie: c, body: { node: 'nowhere' } })).status).toBe(404);
    // a terminal signed in as the person may
    expect((await w.call('POST', '/api/knowledge/export', { token: await w.device('anna'), body: {} })).status).toBe(200);
    // never an API token, a session opened with one, or nobody
    expect((await w.call('POST', '/api/knowledge/export', { token: w.service, body: {} })).status).toBe(403);
    const tc = await fetch(`${w.base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: w.service }) });
    expect((await w.call('POST', '/api/knowledge/export', { cookie: tc.headers.get('set-cookie')!.split(';')[0]!, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/knowledge/export', { body: {} })).status).toBe(401);
    expect(w.store.auditOf(['knowledge.exported']).length).toBe(5);
    expect(JSON.stringify(w.store.auditRows(1, 1000))).not.toContain('correct horse');
  }, 90_000);

  it('import: the plan stores nothing; import is one batch; undo takes it back; tokens may do none of it', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    const exp = (await w.call('POST', '/api/knowledge/export', { cookie: c, body: {} })).json;
    const b = JSON.parse(Buffer.from(exp.file, 'base64').toString());
    b.facts[0].text = 'Billing deploys through Argo CD, never by hand.';
    b.facts.push({ id: -1, node: 'service:billing', text: 'Billing has a canary.', status: 'confirmed', author: 'anna', authorKind: 'person', created: 0, updated: 0, source: { kind: 'person', by: 'anna' } });
    const body = { text: JSON.stringify(b) };
    for (const p of ['/api/knowledge/import/plan', '/api/knowledge/import']) expect((await w.call('POST', p, { token: w.service, body })).status).toBe(403);
    expect((await w.call('GET', '/api/knowledge/imports', { token: w.service })).status).toBe(403);
    const plan = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body });
    expect(plan.status).toBe(200);
    expect(plan.json).toMatchObject({ digest: 'edited', counts: { changed: 1, new: 1, same: 1 } });
    expect(w.know.listFacts().length).toBe(2);
    // keep-status: boris may not keep the statuses of anna's export
    const boris = await w.signIn('boris');
    expect((await w.call('POST', '/api/knowledge/import', { cookie: boris, body: { ...body, keepStatus: true } })).status).toBe(403);
    const r = await w.call('POST', '/api/knowledge/import', { cookie: c, body: { ...body, keepStatus: true } });
    expect(r.status).toBe(200);
    expect(r.json.batch).toMatchObject({ id: 'I1', keepStatus: true, counts: { facts: 2, confirmed: 2 } });
    expect(w.know.listFacts({ status: ['confirmed'] }).map((f) => f.text).sort()).toEqual(['Billing deploys through Argo CD, never by hand.', 'Billing has a canary.', 'Payments on-call is in #pay-oncall.']);
    expect((await w.call('GET', '/api/knowledge/imports', { cookie: c })).json.imports.map((x: { id: string }) => x.id)).toEqual(['I1']);
    expect((await w.call('POST', '/api/knowledge/imports/I1/undo', { token: w.service, body: {} })).status).toBe(403);
    const u = await w.call('POST', '/api/knowledge/imports/I1/undo', { cookie: c, body: {} });
    expect(u.status).toBe(200);
    expect(w.know.listFacts({ status: ['confirmed'] }).map((f) => f.text).sort()).toEqual(['Billing deploys through Argo CD.', 'Payments on-call is in #pay-oncall.']);
    expect((await w.call('POST', '/api/knowledge/imports/I1/undo', { cookie: c, body: {} })).status).toBe(409);
    expect(w.store.auditOf(['knowledge.import.applied', 'knowledge.import.undone']).map((a) => a.kind)).toEqual(['knowledge.import.applied', 'knowledge.import.undone']);
    expect((await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { text: 'nope' } })).status).toBe(400);
  }, 90_000);

  it('your own Markdown: a plan as documents into this profile; documents only without a model; a zip with folders; undo', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    const md = '---\ntitle: DevOps KB\n---\n# DevOps KB & handoff\n\n## Deploys\n\nBilling deploys through Argo CD on Tuesdays.\n';
    const file = Buffer.from(md).toString('base64');
    const p = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file, name: 'DevOps KB & handoff.md' } });
    expect(p.status).toBe(200);
    expect(p.json).toMatchObject({ kind: 'documents', name: 'acme', file: 'DevOps KB & handoff.md', format: 'md', counts: { files: 1 }, ai: { on: false, why: expect.any(String) } });
    // the model is not set up here: extraction says why, and documents only works
    const x = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file, name: 'kb.md', extract: true } });
    expect(x.status).toBe(409);
    expect((await w.call('POST', '/api/knowledge/import', { token: w.service, body: { file, name: 'kb.md' } })).status).toBe(403);
    const a = await w.call('POST', '/api/knowledge/import', { cookie: c, body: { file, name: 'DevOps KB & handoff.md', mode: 'documents' } });
    expect(a.status).toBe(200);
    expect(a.json.batch).toMatchObject({ format: 'docs', counts: { docs: 1, facts: 0 } });
    expect(w.know.chunks({ service: '.dop:import' }).length).toBeGreaterThan(0);
    const z = zip([{ path: 'kb/Payments/runbook.md', text: '# Runbook\n\nRestart one pod at a time.' }, { path: 'kb/New team/notes.md', text: '# Notes\n\nx' }]);
    const zp = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: z.toString('base64'), name: 'kb.zip' } });
    expect(zp.json.files.map((f: { node: string }) => f.node)).toEqual(['org:payments', 'org:new-team']);
    const one = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: z.toString('base64'), name: 'kb.zip', layout: 'one', root: 'service:billing' } });
    expect(one.json.files.map((f: { node: string }) => f.node)).toEqual(['service:billing', 'service:billing']);
    const list = await w.call('GET', '/api/knowledge/imports', { cookie: c });
    expect(list.json.imports[0]).toMatchObject({ from: 'file DevOps KB & handoff.md', counts: { docs: 1 } });
    expect((await w.call('POST', `/api/knowledge/imports/${a.json.batch.id}/undo`, { cookie: c, body: {} })).status).toBe(200);
    expect(w.know.chunks({ service: '.dop:import' })).toEqual([]);
    const bad = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: Buffer.from([0x89, 0x50, 0, 1]).toString('base64'), name: 'x.png' } });
    expect(bad).toMatchObject({ status: 400, json: { error: expect.stringContaining('not a text file') } });
  }, 60_000);
});

describe('the size of an import upload (owner 2026-12-31: a zip under 1 MB got 413)', () => {
  it('a 1 MB zip plans; up to 25 MB is read; a larger file or body is 413 with the limit; the list says maxBytes', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    expect(IMPORT_FILE_BYTES).toBe(25 * 1024 * 1024);
    expect((await w.call('GET', '/api/knowledge/imports', { cookie: c })).json.maxBytes).toBe(IMPORT_FILE_BYTES);
    // a zip of about 1 MB of notes (the reported case): over the old 128k of a proxy, well under the limit
    const notes = Array.from({ length: 80 }, (_, i) => ({ path: `kb/Payments/note-${i}.md`, text: `# Note ${i}\n\n${randomBytes(12000).toString('base64')}\n` }));
    const z = zip(notes);
    expect(z.length).toBeGreaterThan(800 * 1024);
    expect(z.length).toBeLessThan(1024 * 1024);
    const ok = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: z.toString('base64'), name: 'kb.zip' } });
    expect(ok.status, ok.json?.error).toBe(200);
    expect(ok.json.counts.files).toBe(80);
    // a file just over the limit: read whole (the body fits), refused by its size, with the limit in the words
    const big = Buffer.alloc(IMPORT_FILE_BYTES + 1, 0x61);
    const r = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: big.toString('base64'), name: 'big.md' } });
    expect(r.status).toBe(413);
    expect(r.json.error).toMatch(/big\.md is 25 MB: an import takes files up to 25 MB/);
    // a body past what an import takes: cut off as it comes, 413 with maxBytes
    const huge = 'a'.repeat(IMPORT_BODY_BYTES + 10);
    const h = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file: huge, name: 'huge.md' } });
    expect(h.status).toBe(413);
    expect(h.json).toMatchObject({ maxBytes: IMPORT_FILE_BYTES, error: expect.stringMatching(/files up to 25 MB/) });
    // the export keeps its own small body
    expect((await w.call('POST', '/api/knowledge/export', { cookie: c, body: { note: 'x'.repeat(13 * 1024 * 1024) } })).status).toBe(413);
  }, 120_000);
});

describe('a profile without its own Claude over the API (owner 2026-12-31: never "internal error")', () => {
  it('Extract facts answers 409 claude-not-connected with the link; /api/claude and Needs you say so', async () => {
    let state: 'none' | 'connected' = 'none';
    const status = () => ({ state, via: state === 'none' ? 'none' as const : 'connection' as const, route: 'subscription', link: '#connections/add/other/claude' });
    // Claude Code said "Not logged in" although the state looked fine (a token that stopped working)
    const model = new ScriptedModel({ structured: { report: () => { throw new ClaudeNotConnectedError('missing'); } } } as never);
    const learn = () => ({ blocked: () => undefined, settings: () => LEARN_DEFAULTS, spentToday: () => 0 });
    const w = await served({ knowledge: { model, learn, claude: () => status() }, api: { claudeStatus: status } });
    const c = await w.signIn('anna');
    const file = Buffer.from('# DevOps KB & handoff\n\n## Deploys\n\nBilling deploys through Argo CD.\n').toString('base64');
    const x = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file, name: 'DevOps KB & handoff.md', extract: true } });
    expect(x.status).toBe(409);
    expect(x.json).toMatchObject({ code: 'claude-not-connected', link: '#connections/add/other/claude', error: expect.stringMatching(/^Claude is not connected in this profile/) });
    expect((await w.call('GET', '/api/claude', { cookie: c })).json).toMatchObject({ state: 'none', link: '#connections/add/other/claude' });
    expect((await w.call('GET', '/api/inbox', { cookie: c })).json.claude).toMatchObject({ state: 'none' });
    expect((await w.call('GET', '/api/inbox', { cookie: c })).json.needOrder.of.claude).toBe('approve');
    state = 'connected';
    expect((await w.call('GET', '/api/inbox', { cookie: c })).json.claude).toBeUndefined();
    const y = await w.call('POST', '/api/knowledge/import/plan', { cookie: c, body: { file, name: 'DevOps KB & handoff.md', extract: true } });
    expect(y.status).toBe(409);
    expect(y.json.code).toBe('claude-not-connected');
  }, 60_000);
});
