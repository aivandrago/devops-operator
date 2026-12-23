/**
 * Ask a person (the Context's gap card): a person asks the people who know a service one open question. It is the same
 * ask as ask_person's (Needs you, the job's chat), to the service's owners (else the job's requester); the answer is a
 * CONFIRMED fact on the service; at most PERSON_ASKS_PER_HOUR a person; never a seat or an API token; no model call.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, AskError, KnowledgeTree, Operator, PERSON_ASKS_PER_HOUR, ScriptedModel, askPerson, askRecipients, listAsks, makeRedactor, type Runner } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const TREE = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co, owners: [maria, oleg] }`,
  `${H('OrgUnit', 'tools')}spec: { level: team, title: Tools, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, match: { projects: [PAY] } }`,
  `${H('Service', 'wiki')}spec: { title: Wiki, team: tools, match: { projects: [WIKI] } }`,
].join('\n---\n');

const runner: Runner = async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 });
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kask-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'tree.yaml'), TREE);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const know = store.knowledge('acme');
  let calls = 0;
  const model = new ScriptedModel({ structured: { triage: () => { calls++; return {}; } }, agent: () => { calls++; return { calls: [], text: '' }; } });
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', runner, owner: 't', knowledge: know });
  op.intake({ key: 'PAY-7', title: 'Rotate the billing key', requester: 'ivan' }, 'cli');
  op.intake({ key: 'WIKI-2', title: 'Move the wiki', requester: 'zoe' }, 'cli');
  return { dir, cat, store, know, op, modelCalls: () => calls };
}

describe('Ask a person', () => {
  it('goes to the owners of the service (from the team above), else the requester; the answer is a confirmed fact on the service', async () => {
    const w = world();
    const tree = new KnowledgeTree(w.cat, 'acme', w.know);
    expect(askRecipients(tree, 'billing', 'ivan')).toEqual(['maria', 'oleg']);
    expect(askRecipients(tree, 'wiki', 'zoe')).toEqual(['zoe']); // nobody owns Tools: the job's requester
    expect(askRecipients(tree, undefined, undefined)).toEqual([]);

    const a = w.op.askPeople('anna', { task: 'PAY-7', question: 'What should dop know about Billing API for: Rotate the billing key?' });
    expect(a).toMatchObject({ kind: 'person', by: 'anna', task: 'PAY-7', to: ['maria', 'oleg'], status: 'open' });
    expect(a.questions).toEqual([expect.objectContaining({ node: 'service:billing', plain: true })]);
    // the same ask as ask_person's: listed with the task's questions (Needs you, the job's chat), with its audit row
    expect(listAsks(w.store, { task: 'PAY-7' }).map((x) => [x.id, x.kind, x.to])).toEqual([[a.id, 'person', ['maria', 'oleg']]]);
    expect(w.store.auditOf(['ask.asked'], { task: 'PAY-7' })[0]).toMatchObject({ actor: 'anna', data: expect.objectContaining({ kind: 'person', to: ['maria', 'oleg'] }) });

    // the answer by itself is the fact (not "What should dop know…: …"), confirmed, on the service, under the person
    const done = await w.op.answer(a.id, 'maria', { answers: { q1: 'Billing keys rotate through the vault job, never by hand.' } });
    const f = w.know.getFact(done.answers![0]!.fact!)!;
    expect(f).toMatchObject({ node: 'service:billing', status: 'confirmed', text: 'Billing keys rotate through the vault job, never by hand.' });
    expect(f.source).toMatchObject({ kind: 'person', by: 'maria', task: 'PAY-7' });

    // a job without owners above it: its requester; "to" may name the people instead
    expect(w.op.askPeople('anna', { task: 'WIKI-2', question: 'Who runs the wiki?' }).to).toEqual(['zoe']);
    expect(w.op.askPeople('anna', { service: 'wiki', question: 'Where are its backups?', to: 'lena, max' })).toMatchObject({ to: ['lena', 'max'], task: '' });
    expect(w.modelCalls()).toBe(0); // no model call anywhere
  });

  it('refuses a seat, an empty or secret question, an unknown service, bad names, and more than the hourly cap', () => {
    const w = world();
    const tree = new KnowledgeTree(w.cat, 'acme', w.know);
    const base = { store: w.store, tree, redact: makeRedactor(), now: Date.now(), by: 'anna', service: 'billing' };
    const code = (f: () => unknown) => { try { f(); return 0; } catch (e) { return e instanceof AskError ? e.status : -1; } };
    expect(code(() => askPerson({ ...base, by: 'mcp:ci', question: 'q?' }))).toBe(403);
    expect(code(() => askPerson({ ...base, question: '  ' }))).toBe(400);
    expect(code(() => askPerson({ ...base, question: 'is the key AKI\x41IOSFODNN7EXAMPLE still used?' }))).toBe(400);
    expect(code(() => askPerson({ ...base, service: 'nope', question: 'q?' }))).toBe(404);
    expect(code(() => askPerson({ ...base, question: 'q?', to: ['ok', 'not a name'] }))).toBe(400);
    expect(code(() => askPerson({ ...base, service: undefined, question: 'q?' }))).toBe(400);
    for (let i = 0; i < PERSON_ASKS_PER_HOUR; i++) askPerson({ ...base, question: `question ${i}?` });
    expect(code(() => askPerson({ ...base, question: 'one more?' }))).toBe(429);
    expect(code(() => askPerson({ ...base, by: 'boris', question: 'mine?' }))).toBe(0); // per person
    expect(code(() => askPerson({ ...base, now: Date.now() + 3_700_000, question: 'an hour later?' }))).toBe(0);
  });

  it('POST /api/knowledge/ask: a person in the dashboard; shown in Needs you; an API token may not', async () => {
    const w = world();
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const lead = tokens.add('platform-lead');
    api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.cat, workspace: 'acme', tokens, noAuth: { name: 'anna', roles: [] } } as unknown as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const post = async (body: unknown, token?: string) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/knowledge/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DOP': '1', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as Record<string, unknown> };
    };
    const r = await post({ task: 'PAY-7', question: 'What should dop know about Billing API for: Rotate the billing key?' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: 'person', by: 'anna', to: ['maria', 'oleg'], title: 'Rotate the billing key' });
    expect((r.body.questions as { where: string }[])[0]!.where).toBe('Billing API');
    const ib = await (await fetch(`http://127.0.0.1:${port}/api/inbox`, { headers: { 'X-DOP': '1' } })).json() as { questions: { id: number }[] };
    expect(ib.questions.map((q) => q.id)).toContain(r.body.id);
    expect((await post({ task: 'nope key', question: 'q?' })).status).toBe(400);
    expect((await post({ task: 'PAY-404', question: 'q?' })).status).toBe(404);
    await api.close();
    // with sign-in on, an API token is not a person in the dashboard
    api = new ApiServer({ store: w.store, operator: w.op, catalogue: w.cat, workspace: 'acme', tokens } as unknown as ConstructorParameters<typeof ApiServer>[0]);
    const p2 = (await api.listen(0)).port;
    const t = await fetch(`http://127.0.0.1:${p2}/api/knowledge/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lead}` }, body: JSON.stringify({ task: 'PAY-7', question: 'q?' }) });
    expect(t.status).toBe(403);
  });
});
