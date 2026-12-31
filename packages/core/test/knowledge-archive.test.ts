/**
 * Archive with Undo: a fact (back to the status it had, `knowledge.fact.restored` linked to the archive) and a node of
 * the knowledge tree (a template-made service: through the config Delete, its facts with it, refused while nodes hang
 * under it). Only a person: an API token gets 403; dop's own parts change facts in process and still do.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, KnowledgeView, Operator, ScriptedModel, Settings, Templates } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-karch-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  const store = memState();
  const config = memConfig();
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: '' }) } as never), workspace: 'acme' });
  const know = store.knowledge('acme');
  const view = new KnowledgeView({ store, know, catalogue: () => settings.catalogue, workspace: 'acme' });
  const templates = new Templates({ settings: () => settings });
  // the small company: globex → platform → billing, shop (Services and OrgUnits of this profile, as Settings saves them)
  const made = templates.knowledgeApply('knowledge-small-company', { company: 'globex', companyTitle: 'Globex', team: 'platform', teamTitle: 'Platform team', service1: 'billing', service2: 'shop', repo2: 'acme/shop', facts: true }, 'anna', (f) => view.draft('anna', f, 'knowledge-small-company'));
  expect(made.results.map((x) => x.status)).toEqual(['saved', 'saved', 'saved', 'saved']);
  return { dir, store, settings, op: op!, know, view };
}

const kinds = (store: ReturnType<typeof memState>, kind: string) => store.auditRows(0, 5000).filter((r) => r.kind === kind);

describe('archive a fact, with Undo', () => {
  it('Archive keeps the state before; restore puts it back as it was, audited and linked to the archive, once', () => {
    const { store, know, view } = world();
    const f = know.addFact({ node: 'service:billing', text: 'Billing deploys on weekdays.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const a = view.archiveFact('anna', f.id);
    expect(a.fact.status).toBe('retired');
    const row = kinds(store, 'knowledge.retire').at(-1)!;
    expect(row.seq).toBe(a.archive);
    expect(row.data).toMatchObject({ workspace: 'acme', id: f.id, before: [{ status: 'confirmed' }], after: [{ status: 'retired' }] });
    const r = view.restoreFact('boris', f.id, a.archive);
    expect(r).toMatchObject({ archive: a.archive, status: 'confirmed' });
    expect(know.getFact(f.id)!.status).toBe('confirmed');
    expect(kinds(store, 'knowledge.fact.restored').at(-1)!.data).toMatchObject({ id: f.id, archive: a.archive, status: 'confirmed' });
    // not twice; a fact that is not archived is not restored
    expect(() => view.restoreFact('boris', f.id)).toThrow(/only an archived fact/);
    // a rejected proposal goes back to proposed
    const p = know.addFact({ node: 'service:billing', text: 'Billing has two replicas.', status: 'proposed', source: { kind: 'agent', by: 'ops' } });
    view.act('anna', p.id, { action: 'reject' });
    expect(view.restoreFact('anna', p.id).status).toBe('proposed');
    // an archive from before snapshots were kept: the status its history had before
    const old = know.addFact({ node: 'service:billing', text: 'Billing has a status page.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    know.decideFact(old.id, 'retired', 'anna');
    expect(view.restoreFact('anna', old.id)).toMatchObject({ archive: null, status: 'confirmed' });
  });

  it('the internal paths still archive in process (the chat card, auto-discard, a source gone): no HTTP, no person check', () => {
    const { know, view } = world();
    const f = know.addFact({ node: 'service:billing', text: 'Billing writes to the ledger.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    // the knowledge chat's archive goes through KnowledgeView.act; the worker, discard and vacuum through the store
    expect(view.act('dop', f.id, { action: 'retire' }).status).toBe('retired');
    expect(view.restoreFact('anna', f.id).status).toBe('confirmed');
    expect(know.decideFact(f.id, 'retired', 'dop').status).toBe('retired');
  });
});

describe('archive a node of the knowledge tree', () => {
  it('a template-made service: config Delete + its facts retired, gone from the tree; restore brings both back; children refuse', () => {
    const { store, settings, know, view } = world();
    const na = view.nodeArchiver(() => settings);
    const f = know.addFact({ node: 'service:shop', text: 'Shop takes card payments.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    const plan = na.plan('service:shop');
    expect(plan).toMatchObject({ kind: 'service', backing: 'config', children: [] });
    expect(plan.facts).toBeGreaterThanOrEqual(1);
    // a team with services under it is refused: archive those first
    expect(na.plan('org:platform').children.map((c) => c.id).sort()).toEqual(['service:billing', 'service:shop']);
    expect(() => na.archive('anna', 'org:platform')).toThrow(/under it.*archive them first/);
    const a = na.archive('anna', 'service:shop');
    expect(a).toMatchObject({ node: 'service:shop', backing: 'config', facts: plan.facts });
    expect(view.tree().nodes.has('service:shop')).toBe(false);
    expect(know.getFact(f.id)!.status).toBe('retired');
    expect(settings.deleted().map((x) => `${x.kind}/${x.name}`)).toContain('Service/shop');
    expect(kinds(store, 'knowledge.node.archived').at(-1)!.data).toMatchObject({ node: 'service:shop', backing: { type: 'config', kind: 'Service', name: 'shop', workspace: 'acme' } });
    expect(na.archived().map((x) => x.node)).toEqual(['service:shop']);
    const r = na.restore('boris', a.archive);
    expect(r).toMatchObject({ status: 'restored', node: 'service:shop' });
    expect(view.tree().nodes.has('service:shop')).toBe(true);
    expect(know.getFact(f.id)!.status).toBe('confirmed');
    expect(kinds(store, 'knowledge.node.restored').at(-1)!.data).toMatchObject({ archive: a.archive, node: 'service:shop' });
    expect(na.archived()).toEqual([]);
    expect(() => na.restore('boris', a.archive)).toThrow(/restored already/);
    // a resource brought back by Recently deleted's own Restore first: the restore brings only the facts back
    const b = na.archive('anna', 'service:shop');
    const del = settings.deleted().find((x) => x.name === 'shop')!;
    settings.revert('Service', 'shop', 'acme', del.version - 1, 'anna');
    expect(know.getFact(f.id)!.status).toBe('retired');
    expect(na.restore('anna', b.archive).status).toBe('restored');
    expect(know.getFact(f.id)!.status).toBe('confirmed');
    // once both services are archived, the team goes too
    na.archive('anna', 'service:shop'); na.archive('anna', 'service:billing');
    expect(na.archive('anna', 'org:platform')).toMatchObject({ kind: 'team', backing: 'config' });
    // a repository or an environment goes with its service
    expect(() => na.archive('anna', 'org:nowhere')).toThrow(/no node/);
  });

  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('the API: a token gets 403 on archive, reject, edit, restore and the node routes; a person gets 200; Recently deleted links the archive', async () => {
    const w = world();
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const t = tokens.add('bob', ['platform-lead']);
    api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.settings.catalogue, settings: w.settings, workspace: 'acme', tokens, knowledge: w.view } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
      return { status: r.status, json: await r.json().catch(() => null) as Record<string, any> };
    };
    const f = w.know.addFact({ node: 'service:billing', text: 'Billing runs three replicas.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
    for (const action of ['retire', 'reject', 'edit', 'restore']) {
      const r = await call('POST', `/api/knowledge/facts/${f.id}`, { token: t, body: { action, text: 'x' } });
      expect(r.status, action).toBe(403);
      expect(JSON.stringify(r.json)).toMatch(/a person signed in to the dashboard does, not an API token/);
    }
    expect((await call('POST', '/api/knowledge/nodes/archive', { token: t, body: { node: 'service:shop' } })).status).toBe(403);
    expect((await call('POST', '/api/knowledge/nodes/restore', { token: t, body: { archive: 1 } })).status).toBe(403);
    expect(w.know.getFact(f.id)!.status).toBe('confirmed');
    // reading stays open to the token: what an archive would take with it
    expect((await call('GET', '/api/knowledge/nodes/archive?node=service%3Ashop', { token: t })).json).toMatchObject({ node: 'service:shop', backing: 'config' });

    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t }) })).headers.get('set-cookie')!.split(';')[0]!;
    const arch = await call('POST', `/api/knowledge/facts/${f.id}`, { cookie, body: { action: 'retire' } });
    expect(arch.status).toBe(200);
    expect(arch.json).toMatchObject({ id: f.id, status: 'retired' });
    expect(typeof arch.json.archive).toBe('number');
    // the Archived filter of the node lists it
    expect((await call('GET', '/api/knowledge/node/service/billing?filter=archived', { cookie })).json.facts.items.map((x: { id: number }) => x.id)).toContain(f.id);
    const back = await call('POST', `/api/knowledge/facts/${f.id}`, { cookie, body: { action: 'restore', archive: arch.json.archive } });
    expect(back.status).toBe(200);
    expect(back.json).toMatchObject({ status: 'confirmed', archive: arch.json.archive, restored: true });
    expect((await call('POST', `/api/knowledge/facts/${f.id}`, { cookie, body: { action: 'edit', text: 'Billing runs four replicas.' } })).status).toBe(200);
    // a token still confirms nothing it may not, and reads: unchanged routes
    expect((await call('GET', `/api/knowledge/facts/${f.id}/history`, { token: t })).status).toBe(200);

    const n = await call('POST', '/api/knowledge/nodes/archive', { cookie, body: { node: 'service:shop' } });
    expect(n.status).toBe(200);
    expect(n.json).toMatchObject({ node: 'service:shop', backing: 'config' });
    expect((await call('POST', '/api/knowledge/nodes/archive', { cookie, body: { node: 'org:platform' } })).status).toBe(409);
    const gone = (await call('GET', '/api/config/deleted', { cookie })).json as unknown as { kind: string; name: string; knowledge?: { archive: number } }[];
    expect(gone.find((x) => x.kind === 'Service' && x.name === 'shop')!.knowledge).toMatchObject({ archive: n.json.archive });
    const rs = await call('POST', '/api/knowledge/nodes/restore', { cookie, body: { archive: n.json.archive } });
    expect(rs.status).toBe(200);
    expect(rs.json).toMatchObject({ status: 'restored' });
    expect((await call('GET', '/api/knowledge/node/service/shop', { cookie })).status).toBe(200);
  });
});
