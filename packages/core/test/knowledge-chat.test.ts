import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ChatService, KnowledgeChat, KnowledgeView, Operator, ScriptedModel, type FactAction } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const YAML = [
  `${H('Credential', 'gitea-docs')}spec: { type: gitea-token, source: { store: gitea-docs }, repositories: ["acme/*"] }`,
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co, owners: [dana] }`,
  `${H('Service', 'billing')}spec:\n  title: Billing API\n  team: payments\n  repos: [{ host: gitea, credential: gitea-docs, repo: acme/billing, docsPath: docs/ }]\n  environments: [prod, staging]\n  dependsOn: [ledger]`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
].join('\n---\n');
const DAY = 86_400_000;

/** What the stubbed model answers: given by each test; it sees the system prompt (with the context) and the question. */
type Answer = { answer: string; unknown: boolean; actions: Record<string, string>[] };

function world(answer: (system: string, prompt: string) => Answer = () => ({ answer: 'ok', unknown: false, actions: [] })) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kchat-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  let now = Date.parse('2026-12-21T10:00:00Z');
  const store = new SqliteStateStore(':memory:', { now: () => now });
  const k = store.knowledge('acme');
  const anna = { kind: 'person' as const, by: 'anna' };
  const f = {
    team: k.addFact({ node: 'org:payments', text: 'Payments on-call is in #pay-oncall.', status: 'confirmed', source: anna }),
    replicas: k.addFact({ node: 'service:billing', text: 'Billing writes invoices to the ledger.', status: 'confirmed', source: anna }),
    restart: k.addFact({ node: 'service:billing', text: 'To restart billing, roll one replica at a time.', status: 'confirmed', source: anna, always: true }),
    prod: k.addFact({ node: 'service:billing/env:prod', text: 'Billing prod has three replicas.', status: 'confirmed', source: anna }),
    learned: k.addFact({ node: 'service:billing', text: 'Billing migrations take about four minutes.', status: 'proposed', source: { kind: 'learned', by: 'learn', confidence: 0.72, origin: { kind: 'task', ref: 'PAY-1', title: 'Slow deploy', at: now - DAY } } }),
    mine: k.addFact({ node: 'service:billing', text: 'Billing logs go to Loki.', status: 'confirmed', source: { kind: 'person', by: 'bob' } }),
    ledger: k.addFact({ node: 'service:ledger', text: 'Ledger is append-only; never delete rows.', status: 'confirmed', source: anna }),
    retired: k.addFact({ node: 'service:billing', text: 'Billing runs on VMs.', status: 'confirmed', source: anna }),
  };
  k.decideFact(f.retired.id, 'retired', 'anna');
  k.putFile({ service: 'billing', repo: 'gitea:acme/billing', path: 'docs/runbook.md', sha: 's1', commit: 'c1', bytes: 10, chunks: [{ heading: 'Restart', text: 'To restart billing run kubectl rollout restart deployment/billing.' }, { heading: 'Scale', text: 'kubectl scale deployment/billing --replicas 3' }] });
  const view = new KnowledgeView({ store, know: k, catalogue: () => cat, workspace: 'acme', now: () => now });
  const model = new ScriptedModel({ structured: { chat: (r) => answer(r.system, r.prompt) }, costUsd: 0.002 });
  const kc = new KnowledgeChat({ store, know: k, workspace: 'acme', view: () => view, model, modelId: () => 'claude-haiku-5-5', now: () => now });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, knowledge: kc });
  return { dir, cat, store, k, view, kc, chat, model, f, now: () => now, later: (ms: number) => { now += ms; } };
}

describe('the knowledge chat: a conversation about one node of the tree', () => {
  it('the context: its facts (confirmed first, learned with confidence), doc chunks for the question; below and related; a token cap', () => {
    const { kc, f, store, k, view } = world();
    const c = kc.context('service:billing', 'this', 'how do I restart billing?');
    const refs = c.facts.map((x) => x.ref);
    // its own facts and its environments', no retired one; confirmed first (always-given first), the learned one last
    expect(refs[0]).toBe(`F${f.restart.id}`);
    expect(refs).toContain(`F${f.prod.id}`);
    expect(refs.at(-1)).toBe(`F${f.learned.id}`);
    expect(refs).not.toContain(`F${f.retired.id}`);
    expect(refs).not.toContain(`F${f.ledger.id}`);
    expect(refs).not.toContain(`F${f.team.id}`);
    expect(c.text).toContain(`[F${f.learned.id}] (learned, waits for review, 72% sure; on service billing)`);
    expect(c.text).toContain(`[F${f.restart.id}] (confirmed by anna;`);
    // the doc chunk that matches the question
    expect(c.docs.map((d) => d.ref)).toEqual(['D1', 'D2'].slice(0, c.docs.length));
    expect(c.docs[0]).toMatchObject({ heading: 'Restart', path: 'docs/runbook.md' });
    expect(c.text).toContain('[D1] gitea:acme/billing docs/runbook.md — Restart');
    // below: a team gets the facts of its services
    const team = kc.context('org:payments', 'below', 'who is on call?');
    expect(team.facts.map((x) => x.id)).toEqual(expect.arrayContaining([f.team.id, f.restart.id, f.ledger.id]));
    expect(kc.context('org:payments', 'this', 'x').facts.map((x) => x.id)).toEqual([f.team.id]);
    // related: the key facts of what it depends on (and its team above), marked as related
    const rel = kc.context('service:billing', 'related', 'does it delete rows?');
    expect(rel.facts.find((x) => x.id === f.ledger.id)).toMatchObject({ related: true });
    expect(rel.text).toContain('## Key facts of related nodes');
    // a cap: fewer facts, and it says how many were left out
    const small = new KnowledgeChat({ store, know: k, workspace: 'acme', view: () => view, modelId: () => 'm', maxTokens: 60 });
    const s = small.context('service:billing', 'this', 'restart');
    expect(s.facts.length).toBeLessThan(c.facts.length);
    expect(s.tokens).toBeLessThan(c.tokens);
    expect(s.text).toMatch(/more facts here were left out/);
  });

  it('the answer, checked: references that exist become links, made-up ones are dropped; proposed actions parsed (add with env, archive, edit, bulk)', () => {
    const { kc, f } = world();
    const ctx = kc.context('service:billing', 'this', 'restart');
    const r = kc.check({
      answer: `Roll one replica at a time [F${f.restart.id}], see the runbook [D1]. It also uses Kafka [F99999].`, unknown: false,
      actions: [
        { op: 'add', text: 'Billing prod runs 3 replicas behind the gateway.', env: 'prod' },
        { op: 'add', text: 'The token is ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789' },
        { op: 'archive', fact: `F${f.replicas.id}`, why: 'invoices go to S3 now' },
        { op: 'edit', fact: `F${f.mine.id}`, text: 'Billing logs go to Loki and to S3.' },
        { op: 'edit', fact: `F${f.restart.id}`, text: 'To restart billing, roll one replica at a time.' },
        { op: 'archive', fact: `F${f.retired.id}` },
        { op: 'archive', fact: 'F99999' },
        { op: 'add', text: 'Billing has a weekly maintenance window.', node: 'service:nope' },
      ],
    }, ctx, 'bob');
    expect(r.text).toBe(`Roll one replica at a time [F${f.restart.id}], see the runbook [D1]. It also uses Kafka .`);
    expect(Object.keys(r.cites).sort()).toEqual(['D1', `F${f.restart.id}`].sort());
    expect(r.cites[`F${f.restart.id}`]).toMatchObject({ kind: 'fact', id: f.restart.id, node: 'service:billing', href: '#knowledge/node/service/billing' });
    expect(r.cites.D1).toMatchObject({ kind: 'doc', path: 'docs/runbook.md', href: '#knowledge/service/billing' });
    // the secret is dropped; an unchanged edit, a retired fact and a missing one are dropped; an unknown node falls back to this one
    expect(r.actions.map((a) => [a.op, a.op === 'add' ? a.node : a.fact])).toEqual([
      ['add', 'service:billing/env:prod'], ['archive', f.replicas.id], ['edit', f.mine.id], ['add', 'service:billing'],
    ]);
    const arch = r.actions[1] as Extract<FactAction, { op: 'archive' | 'edit' }>;
    expect(arch.before).toMatchObject({ text: 'Billing writes invoices to the ledger.', status: 'confirmed', confirmedBy: 'anna', where: 'service billing' });
    expect(arch.why).toBe('invoices go to S3 now');
    expect(r.actions.map((a) => a.i)).toEqual([0, 1, 2, 3]);
    // not covered: unknown, with the line it must say
    expect(kc.check({ answer: '', unknown: true, actions: [] }, ctx, 'bob')).toMatchObject({ unknown: true, text: "I don't know from what dop knows." });
  });

  it('asked in the chat: one structured call (use knowledge-chat, counted in Spend), cited; confirm, cancel, undo; another person\'s fact needs a reason', async () => {
    let seen = '';
    let F: ReturnType<typeof world>['f'];
    const w = world((system) => {
      seen = system;
      return { answer: `Invoices go to the ledger [F${F.replicas.id}]. Proposed: archive it, fix the logs fact, add the replicas.`, unknown: false, actions: [
        { op: 'archive', fact: `F${F.replicas.id}`, why: 'moved to S3' },
        { op: 'edit', fact: `F${F.mine.id}`, text: 'Billing logs go to Loki and S3.' },
        { op: 'add', text: 'Billing prod runs 3 replicas behind the gateway.', env: 'prod' },
      ] };
    });
    F = w.f;
    const { chat, kc, k, f, store } = w;
    const { id } = chat.ask('bob', 'invoices moved to S3; remove F that says ledger, fix logs, add: billing prod runs 3 replicas', undefined, 'node:service:billing', 'related');
    await chat.idle();
    expect(seen).toContain('Scope: this node and its related nodes');
    expect(seen).toContain('Ledger is append-only');
    const c = chat.get(id, 'bob');
    expect(c).toMatchObject({ label: 'About: Billing API (service)', href: '#knowledge/node/service/billing', context: 'node:service:billing' });
    expect(c.messages[0]!.data).toEqual({ scope: 'related' });
    const a = c.messages[1]!;
    expect(a.data).toMatchObject({ kchat: { node: 'service:billing', scope: 'related', unknown: false, cites: { [`F${f.replicas.id}`]: { id: f.replicas.id } } } });
    const acts = (a.data as { kfacts: (FactAction & { state: string })[] }).kfacts;
    expect(acts.map((x) => [x.op, x.state])).toEqual([['archive', 'open'], ['edit', 'open'], ['add', 'open']]);
    // the call: use knowledge-chat, its usage a Spend row of its own; nothing changed yet
    expect(store.auditOf(['model.usage']).map((r) => (r.data as { what: string }).what)).toEqual(['knowledge-chat']);
    expect(store.auditOf(['knowledge.chat.answered'])[0]!.data).toMatchObject({ node: 'service:billing', scope: 'related', actions: 3 });
    expect(k.getFact(f.replicas.id)!.status).toBe('confirmed');

    // anna confirmed the fact bob archives: without a reason it is refused, the others go
    const r1 = kc.confirm('bob', id, c.label, a.id, [{ i: 0 }, { i: 1 }, { i: 2, text: 'Billing prod runs 3 replicas behind the API gateway.' }]);
    expect(r1.failed).toEqual([{ i: 0, error: `F${f.replicas.id} was confirmed by anna: say why (a short reason)` }]);
    expect(r1.done.map((x) => x.op)).toEqual(['edit', 'add']);
    const added = k.getFact(r1.done[1]!.fact)!;
    // an added fact is confirmed under the person's name, on the environment's node, with this conversation as its origin
    expect(added).toMatchObject({ status: 'confirmed', node: 'service:billing/env:prod', text: 'Billing prod runs 3 replicas behind the API gateway.', source: { kind: 'person', by: 'bob', origin: { kind: 'chat', ref: id } } });
    // an edit keeps the old text in the history
    expect(k.getFact(f.mine.id)!.text).toBe('Billing logs go to Loki and S3.');
    expect(k.history(f.mine.id).map((x) => [x.action, x.text])).toEqual([['added', 'Billing logs go to Loki.'], ['edited', 'Billing logs go to Loki and S3.']]);
    const r2 = kc.confirm('bob', id, c.label, a.id, [{ i: 0, reason: 'invoices moved to S3 in December' }]);
    expect(r2.done).toEqual([{ i: 0, fact: f.replicas.id, op: 'archive' }]);
    expect(k.getFact(f.replicas.id)!.status).toBe('retired');
    expect(store.auditOf(['knowledge.chat.fact']).at(-1)!).toMatchObject({ actor: 'bob', data: { op: 'archive', state: 'done', other: 'anna', reason: 'invoices moved to S3 in December' } });
    // decided once only
    expect(kc.confirm('bob', id, c.label, a.id, [{ i: 0, reason: 'again' }]).failed).toEqual([{ i: 0, error: 'decided already' }]);
    const states = (chat.get(id, 'bob').messages[1]!.data as { kfacts: { state: string; decided?: { undoable: boolean } }[] }).kfacts;
    expect(states.map((x) => x.state)).toEqual(['done', 'done', 'done']);
    expect(states.every((x) => x.decided?.undoable)).toBe(true);

    // undo: the archived fact is back as it was, the added one archived
    kc.undo('bob', id, a.id, 0);
    expect(k.getFact(f.replicas.id)!.status).toBe('confirmed');
    expect(k.history(f.replicas.id).at(-1)).toMatchObject({ action: 'undone from the chat', status: 'confirmed' });
    kc.undo('bob', id, a.id, 2);
    expect(k.getFact(added.id)!.status).toBe('retired');
    expect(() => kc.undo('bob', id, a.id, 2)).toThrow(/only a confirmed action/);
    // after 7 days the edit is not undone from the chat any more
    w.later(8 * DAY);
    expect(() => kc.undo('bob', id, a.id, 1)).toThrow(/more than 7 days/);
    expect(k.getFact(f.mine.id)!.text).toBe('Billing logs go to Loki and S3.');
  });

  it('a bulk proposal: the person confirms some and cancels the rest; "I don\'t know" when nothing covers it', async () => {
    const w = world((_s, prompt) => (/kafka/i.test(prompt)
      ? { answer: "I don't know from what dop knows. It knows how billing restarts [F1].", unknown: true, actions: [] }
      : { answer: 'Three facts to add.', unknown: false, actions: [{ op: 'add', text: 'Billing uses Postgres 16.' }, { op: 'add', text: 'Billing has a weekly maintenance window on Sunday.' }, { op: 'add', text: 'Billing alerts go to #pay-alerts.' }] }));
    const { chat, kc, k } = w;
    const { id } = chat.ask('bob', 'add: postgres 16, maintenance on sunday, alerts to #pay-alerts', undefined, 'node:service:billing');
    await chat.idle();
    const m = chat.get(id, 'bob').messages[1]!;
    expect(kc.confirm('bob', id, 'x', m.id, [{ i: 0 }, { i: 2 }]).done.length).toBe(2);
    expect(kc.cancel('bob', id, m.id, [1])).toEqual({ cancelled: [1] });
    expect((chat.get(id, 'bob').messages[1]!.data as { kfacts: { state: string }[] }).kfacts.map((x) => x.state)).toEqual(['done', 'cancelled', 'done']);
    expect(k.listFacts({ nodes: ['service:billing'], status: ['confirmed'] }).map((x) => x.text)).toEqual(expect.arrayContaining(['Billing uses Postgres 16.', 'Billing alerts go to #pay-alerts.']));
    chat.ask('bob', 'does it use kafka?', id);
    await chat.idle();
    const ans = chat.get(id, 'bob').messages[3]!;
    expect(ans.data).toMatchObject({ kchat: { unknown: true } });
    // [F1] was not given to it for this node (F1 is the team's fact): the made-up reference is dropped
    expect(ans.text).toBe("I don't know from what dop knows. It knows how billing restarts .");
    // earlier questions about the node, newest first
    expect(kc.earlier('bob', id).map((q) => q.text)).toEqual(['does it use kafka?', 'add: postgres 16, maintenance on sunday, alerts to #pay-alerts']);
    expect(kc.earlier('anna', id)).toEqual([]);
  });

  let api: ApiServer | undefined;
  afterEach(async () => { await api?.close(); api = undefined; });

  it('the API: only a person signed in asks and confirms (a token gets 403); the node page lists earlier questions', async () => {
    const w = world(() => ({ answer: 'Add it?', unknown: false, actions: [{ op: 'add', text: 'Billing deploys on weekdays only.' }] }));
    const tokens = new ApiTokens(join(w.dir, 'api-tokens.json'));
    const t = tokens.add('bob', ['platform-lead']);
    const op = new Operator({ store: w.store, catalogue: w.cat, model: w.model, workspace: 'acme', owner: 't' });
    api = new ApiServer({ store: w.store, operator: op, catalogue: w.cat, workspace: 'acme', tokens, knowledge: w.view, chat: w.chat, knowledgeChat: w.kc } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
      return { status: r.status, json: await r.json().catch(() => null) as Record<string, any> };
    };
    // an API token reads the node, but may not chat about it nor change facts
    const asToken = await call('POST', '/api/chat', { token: t, body: { text: 'add: x', context: 'node:service:billing' } });
    expect(asToken.status).toBe(403);
    expect(JSON.stringify(asToken.json)).toMatch(/only a person signed in/);
    expect((await call('GET', '/api/knowledge/node/service/billing', { token: t })).json.chat).toEqual({ on: true, id: null, earlier: [] });
    const cookie = (await fetch(`http://127.0.0.1:${port}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: t }) })).headers.get('set-cookie')!.split(';')[0]!;
    const asked = await call('POST', '/api/chat', { cookie, body: { text: 'add: deploys on weekdays only', context: 'node:service:billing', scope: 'this' } });
    expect(asked.status).toBe(202);
    await w.chat.idle();
    const bad = await call('POST', '/api/chat', { cookie, body: { text: 'x', context: 'node:service:billing', scope: 'everything' } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).toContain('scope is this, below or related');
    const id = asked.json.id as string;
    const msg = (await call('GET', `/api/chat/${id}`, { cookie })).json.messages[1];
    expect(msg.data.kfacts[0]).toMatchObject({ op: 'add', state: 'open', text: 'Billing deploys on weekdays only.' });
    // a token may not confirm, even with the id
    expect((await call('POST', `/api/chat/${id}/facts`, { token: t, body: { message: msg.id, picks: [{ i: 0 }] } })).status).toBe(403);
    expect((await call('POST', `/api/chat/${id}/facts/undo`, { token: t, body: { message: msg.id, i: 0 } })).status).toBe(403);
    const ok = await call('POST', `/api/chat/${id}/facts`, { cookie, body: { message: msg.id, picks: [{ i: 0 }] } });
    expect(ok.status).toBe(200);
    expect(ok.json.done).toHaveLength(1);
    expect(w.k.getFact(ok.json.done[0].fact)).toMatchObject({ status: 'confirmed', source: { by: 'bob', origin: { kind: 'chat', ref: id } } });
    expect((await call('POST', `/api/chat/${id}/facts/undo`, { cookie, body: { message: msg.id, i: 0 } })).json).toEqual({ i: 0, fact: ok.json.done[0].fact });
    expect((await call('POST', `/api/chat/${id}/facts`, { cookie, body: { message: 12345, picks: [{ i: 0 }] } })).status).toBe(404);
    // the node page: earlier questions about it (this person's)
    const node = (await call('GET', '/api/knowledge/node/service/billing', { cookie })).json;
    expect(node.chat).toMatchObject({ on: true, id, earlier: [{ chat: id, text: 'add: deploys on weekdays only' }] });
    // an unknown node is not a conversation
    expect((await call('POST', '/api/chat', { cookie, body: { text: 'hi', context: 'node:service:nope' } })).status).toBe(404);
  });
});
