/**
 * "Remember this" in the chat (SPEC §5.6.14): prefix words in English and Russian, the node from the text or the
 * conversation, a confirmed fact of the person with its audit, a one-line question when dop cannot tell, Undo and Move;
 * never from a token or a seat, never a secret; the chat agent's remember_fact is the model fallback.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ChatMemory, ChatService, KnowledgeTree, ScriptedModel, factOfMessage, pickNode, rememberIntent, type AgentRequest } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
const YAML = [
  `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
  `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
  `${H('Service', 'billing')}spec: { title: Billing API, team: payments, environments: [prod] }`,
  `${H('Service', 'ledger')}spec: { title: Ledger, team: payments }`,
].join('\n---\n');

function world(agent?: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-remember-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'knowledge.yaml'), YAML);
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = memState();
  const know = store.knowledge('acme');
  const at = Date.now();
  for (const h of ['build-1', 'store-2']) know.upsertLearned({ kind: 'node', type: 'host', name: h, title: h, node: `host:${h}`, status: 'accepted', confidence: 0.9, source: { kind: 'task', ref: 'OPS-1', title: 'x', at }, by: 'learn' });
  const memory = new ChatMemory({ store, know, catalogue: () => cat, workspace: 'acme' });
  const model = new ScriptedModel({ structured: {}, agent: agent ?? (() => ({ calls: [], text: 'ok' })) });
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, memory });
  return { store, know, memory, chat, model, tree: () => new KnowledgeTree(cat, 'acme', know) };
}

describe('remember: the intent by prefix words', () => {
  it('English and Russian prefixes; a request to do something is not a fact', () => {
    expect(rememberIntent('remember: backups of build-1 go to store-2 at 03:15')).toBe('backups of build-1 go to store-2 at 03:15');
    expect(rememberIntent('Please remember that prod deploys only on Saturdays')).toBe('prod deploys only on Saturdays');
    expect(rememberIntent('dop, remember — the VPN is at vpn.example.org')).toBe('the VPN is at vpn.example.org');
    expect(rememberIntent('note: Ledger owns the invoices table')).toBe('Ledger owns the invoices table');
    expect(rememberIntent('запомни: бэкапы build-1 в 03:15 уходят на store-2')).toBe('бэкапы build-1 в 03:15 уходят на store-2');
    expect(rememberIntent('Запомни, что релизы только по субботам')).toBe('релизы только по субботам');
    expect(rememberIntent('запиши: дежурный — Анна')).toBe('дежурный — Анна');
    expect(rememberIntent('запомните пожалуйста: сертификаты обновляет certbot')).toBe('сертификаты обновляет certbot');
    for (const no of ['remember to restart the pods', 'do you remember the outage?', 'what is on build-1?', 'remember:', 'notes are in the wiki']) expect(rememberIntent(no), no).toBeUndefined();
    expect(factOfMessage('Backups run at 03:15')).toBe('Backups run at 03:15');
  });
});

describe('remember: where it goes', () => {
  it('a node the text names first (the first one), else the conversation, else ask', () => {
    const w = world();
    const tree = w.tree();
    expect(pickNode(tree, 'бэкапы build-1 в 03:15 уходят на store-2', {})).toMatchObject({ node: 'host:build-1', why: 'the text names host build-1' });
    expect(pickNode(tree, 'Billing API retries three times', { service: 'ledger' }).node).toBe('service:billing');
    expect(pickNode(tree, 'retries three times', { task: 'PAY-1', service: 'ledger' })).toMatchObject({ node: 'service:ledger', why: 'the service of task PAY-1' });
    expect(pickNode(tree, 'the Payments team reviews on Fridays', {}).node).toBe('org:payments');
    expect(pickNode(tree, 'retries three times', { node: 'service:billing/env:prod' }).node).toBe('service:billing/env:prod');
    const ask = pickNode(tree, 'retries three times', {});
    expect(ask.node).toBeUndefined();
    expect(ask.choices.map((c) => c.node).slice(0, 3)).toEqual(['org:acme-co', 'service:billing', 'service:ledger']);
  });
});

describe('remember: the fact, its card, Undo and Move', () => {
  it('kept at once, and the close facts of its node are shown for the person to judge', () => {
    const w = world();
    const add = (node: string, text: string) => w.know.addFact({ node, text, status: 'confirmed', source: { kind: 'person', by: 'ben' } });
    const old = add('host:build-1', 'Backups of build-1 go to store-2 at 02:00');
    add('host:store-2', 'Backups of build-1 go to store-2 at 04:00');
    const { id } = w.chat.ask('anna', 'remember: backups of build-1 go to store-2 at 03:15');
    const m = w.chat.get(id, 'anna').messages[1]!;
    const card = m.data!.remembered as { fact: number };
    expect(card).toMatchObject({ state: 'saved', close: [{ fact: old.id, text: old.text }] });
    expect(m.text).toBe(`Remembered on build-1: backups of build-1 go to store-2 at 03:15\nClose to what is there already:\nF${old.id}: ${old.text}`);
    expect(w.know.getFact(card.fact)!.status).toBe('confirmed');
  });

  it('a confirmed fact of the person on the node the text names, audited; no model is called', async () => {
    const w = world();
    const { id } = w.chat.ask('anna', 'запомни: бэкапы build-1 в 03:15 уходят на store-2');
    const msgs = w.chat.get(id, 'anna').messages;
    const card = msgs[1]!.data!.remembered as { state: string; fact: number; where: string; via: string; of: number };
    expect(card).toMatchObject({ state: 'saved', where: 'build-1', via: 'prefix', of: msgs[0]!.id });
    expect(msgs[1]!.text).toBe('Remembered on build-1: бэкапы build-1 в 03:15 уходят на store-2');
    expect(w.know.getFact(card.fact)).toMatchObject({ status: 'confirmed', node: 'host:build-1', by: 'anna', decidedBy: 'anna', source: { kind: 'person', by: 'anna', note: 'remembered (prefix)', origin: { kind: 'chat', ref: id } } });
    expect(w.store.auditOf(['knowledge.remember']).at(-1)).toMatchObject({ actor: 'anna', data: { fact: card.fact, node: 'host:build-1', via: 'prefix', chat: id } });
    expect(w.model.log).toEqual([]);
    // Move, then Undo: the card shows both
    w.memory.move('anna', card.fact, 'host:store-2', id);
    let now = w.chat.get(id, 'anna').messages[1]!.data!.rememberedNow as { moved: boolean; where: string };
    expect(now).toMatchObject({ moved: true, where: 'store-2' });
    expect(() => w.memory.undo('ben', card.fact)).toThrow(/not remembered by ben/);
    w.memory.undo('anna', card.fact, id);
    now = w.chat.get(id, 'anna').messages[1]!.data!.rememberedNow as { moved: boolean; where: string };
    expect(now).toMatchObject({ undone: true, status: 'retired' });
    expect(w.store.auditOf(['knowledge.remember.move', 'knowledge.remember.undo']).map((r) => r.kind)).toEqual(['knowledge.remember.move', 'knowledge.remember.undo']);
  });

  it('a task chat keeps it on the task\'s service; the same fact twice is known already', () => {
    const w = world();
    w.store.upsertTask({ key: 'PAY-12', workspace: 'acme', title: 't', state: 'New' });
    w.store.audit({ task: 'PAY-12', actor: 'anna', kind: 'task.service', data: { service: 'ledger', why: 'set' } });
    const r = w.memory.remember('anna', 'retries go to the dead-letter queue', 'task:PAY-12', 'prefix');
    expect(r.card).toMatchObject({ state: 'saved', node: 'service:ledger', why: 'the service of task PAY-12' });
    expect(w.know.getFact(r.card.fact!)!.source.task).toBe('PAY-12');
    expect(w.memory.remember('anna', 'retries go to the dead-letter queue', 'task:PAY-12', 'prefix').card).toMatchObject({ state: 'duplicate', fact: r.card.fact });
  });

  it('cannot tell: asks in one line; the choice keeps it', () => {
    const w = world();
    const r = w.memory.remember('anna', 'retries three times', 'question', 'prefix', { chat: 'c1' });
    expect(r.card.state).toBe('ask');
    expect(r.text).toMatch(/^Where should I keep it\?/);
    expect(w.know.listFacts()).toEqual([]);
    const c = w.memory.remember('anna', 'retries three times', 'question', 'prefix', { chat: 'c1', node: 'service:billing', ask: 7 });
    expect(c.card).toMatchObject({ state: 'saved', node: 'service:billing', why: 'chosen by the person' });
    expect(() => w.memory.remember('anna', 'x y z', 'question', 'prefix', { node: 'service:nowhere' })).toThrow(/not a node/);
  });

  it('never a secret, never from a token or a seat', () => {
    const w = world();
    expect(w.memory.remember('anna', 'the build-1 root password is hunter2hunter2 password=hunter2hunter2', 'question', 'prefix').card).toMatchObject({ state: 'refused', why: 'secret' });
    expect(w.memory.remember('anna', 'build-1 backups at 03:15', 'question', 'prefix', { person: false }).card).toMatchObject({ state: 'refused', why: 'not a person' });
    expect(w.memory.remember('hyperhands:acme', 'build-1 backups at 03:15', 'question', 'prefix').card).toMatchObject({ state: 'refused', why: 'not a person' });
    expect(w.know.listFacts()).toEqual([]);
    // through the chat: a token's words are answered with the refusal; a pasted secret is refused before anything
    const t = w.chat.ask('ci-bot', 'remember: build-1 backups at 03:15', undefined, undefined, undefined, { person: false });
    expect(w.chat.get(t.id, 'ci-bot').messages[1]!.text).toMatch(/^Not remembered: only a person/);
    const s = w.chat.ask('anna', 'remember: build-1 token ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789AB');
    expect(w.chat.get(s.id, 'anna').messages[1]!.data!.secretRefused).toBeTruthy();
    expect(w.know.listFacts()).toEqual([]);
    expect(w.store.auditOf(['knowledge.remember.refused']).length).toBe(4);
  });

  it('the model fallback: the chat agent calls remember_fact when the chat calls the model anyway; a person only', async () => {
    const w = world((req) => (req.tools.some((t) => t.name === 'remember_fact')
      ? { calls: [{ tool: 'remember_fact', input: { text: 'Ledger invoices are archived monthly', where: 'ledger' } }], text: 'Noted.' }
      : { calls: [], text: 'no tool' }));
    const { id } = w.chat.ask('anna', 'keep in mind that ledger invoices are archived monthly');
    await w.chat.idle();
    const msgs = w.chat.get(id, 'anna').messages;
    const card = msgs.find((m) => m.data?.remembered)!.data!.remembered as { fact: number; via: string; node: string };
    expect(card).toMatchObject({ via: 'model', node: 'service:ledger' });
    expect(w.know.getFact(card.fact)).toMatchObject({ status: 'confirmed', by: 'anna' });
    // a token's chat has no remember_fact
    const t = w.chat.ask('ci-bot', 'keep in mind that ledger is slow', undefined, undefined, undefined, { person: false });
    await w.chat.idle();
    expect(w.chat.get(t.id, 'ci-bot').messages.at(-1)!.text).toBe('no tool');
  });
});
