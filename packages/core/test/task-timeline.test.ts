/**
 * One timeline of a task (SPEC §5.6.23): the ticket, its comments with edits and deletions, the Slack thread, files of
 * both places, dop's steps, approvals, questions and answers, state changes, messages sent and the findings that joined,
 * in order; filters by source and kind; pages; and no duplicates (a reply the tracker gives back, a Slack message heard
 * twice).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { memState as mem } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, Operator, Outbox, ScriptedModel, timelineItems, timelinePage } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const memState = (): StateStore => mem() as unknown as StateStore;
const T0 = Date.UTC(2026, 11, 30, 9, 0);

/** PLAT-5 from Jira, with a bit of everything; the reply ann sent is given back by Jira's next read. */
async function world() {
  const store = memState();
  store.upsertTask({ key: 'PLAT-5', workspace: 'acme', title: 'The api is slow after the deploy', state: 'Executing' });
  const J = 'jira:platform-jira';
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket', data: { key: 'PLAT-5', title: 'The api is slow after the deploy', requester: 'Bob', body: 'p99 is 3 s.' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.full', data: { summary: 'The api is slow after the deploy', description: 'p99 is **3 s**.', url: 'https://acme.atlassian.net/browse/PLAT-5', status: 'To Do' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment', data: { id: '1', version: '1', author: 'Bob', at: T0 + 1000, text: 'since 10:00' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment.full', data: { id: '1', version: '1', author: 'Bob', at: T0 + 1000, markdown: 'since **10:00**' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.attachment', data: { id: '10001', name: 'p99.png', mime: 'image/png', size: 2048, stored: true, author: 'Bob', created: T0 + 1500 } });
  store.audit({ task: 'PLAT-5', actor: 'slack:U1', kind: 'slack.thread', data: { channel: 'C1', ts: '5.1', how: 'named' } });
  store.audit({ task: 'PLAT-5', actor: 'slack:U1', kind: 'slack.context', data: { channel: 'C1', ts: '5.2', thread: '5.1', text: 'Same on staging' } });
  // the same Slack message heard again (a reconnect) is one item
  store.audit({ task: 'PLAT-5', actor: 'slack:U1', kind: 'slack.context', data: { channel: 'C1', ts: '5.2', thread: '5.1', text: 'Same on staging' } });
  store.audit({ task: 'PLAT-5', actor: 'slack:U2', kind: 'slack.file', data: { id: 'F1', name: 'trace.txt', mime: 'text/plain', size: 900, stored: true, author: 'Eve' } });
  store.audit({ task: 'PLAT-5', actor: 'core', kind: 'task.state', data: { from: 'Triaged', to: 'Planned', reason: 'the plan is ready' } });
  const plan = store.addPlan('PLAT-5', [{ id: 's1', tier: 'R', do: 'Read the api latency' }, { id: 's2', tier: 'W1', do: 'Scale the api to 4 replicas' }] as never);
  store.audit({ task: 'PLAT-5', actor: 'coordinator', kind: 'plan', data: { version: plan.version } });
  store.setStep({ task: 'PLAT-5', step: 's1', planVersion: plan.version, tier: 'R' as never, state: 'done' });
  store.audit({ task: 'PLAT-5', actor: 'core', kind: 'approval.requested', data: { step: 's2', tier: 'W1', approvers: ['ann'] } });
  const ask = store.audit({ task: 'PLAT-5', actor: 'task-agent', kind: 'ask.asked', data: { task: 'PLAT-5', kind: 'step', step: 's2', questions: [{ id: 'q1', text: 'May the api restart now?', node: 'task:PLAT-5' }] } });
  store.audit({ task: 'PLAT-5', actor: 'ann', kind: 'ask.answered', data: { id: ask.seq, answers: [{ q: 'q1', text: 'Yes, after 18:00' }] } });
  store.audit({ task: 'PLAT-5', actor: 'ann', kind: 'approval.approved', data: { step: 's2', planVersion: plan.version, comment: 'go' } });
  store.audit({ task: 'PLAT-5', actor: 'ann', kind: 'finding.task', data: { workspace: 'acme', id: 12, key: 'api-latency', level: 'warning' } });
  // Bob edits his comment, then deletes another one
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment', data: { id: '1', version: '1@9', author: 'Bob', at: T0 + 1000, edited: T0 + 9000, text: 'since 10:00 UTC' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment', data: { id: '2', version: '2', author: 'Eve', at: T0 + 9500, text: 'wrong ticket, sorry' } });
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment.deleted', data: { id: '2' } });
  // ann's reply goes to Jira; Jira's next read gives it back as a comment
  const posted: string[] = [];
  const outbox = new Outbox({ store, workspace: 'acme' });
  outbox.handle('comment', { send: async (_d, text) => { posted.push(text); } });
  const { draft } = await outbox.queue({ workspace: 'acme', once: 'PLAT-5:reply:1', target: 'jira', where: { via: 'comment', source: J, label: 'PLAT-5' }, kind: 'reply', task: 'PLAT-5', facts: {}, author: 'ann', text: 'We scale it at 18:00.' });
  await outbox.send(draft.id, 'ann');
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.comment', data: { id: '3', version: '3', author: 'dop bot', at: Date.now() + 1000, text: 'We scale it at 18:00.' } });
  // a dropped message
  const { draft: d2 } = await outbox.queue({ workspace: 'acme', once: 'PLAT-5:summary:1', target: 'slack', where: { via: 'slack-thread', label: 'the Slack thread of PLAT-5' }, kind: 'summary', task: 'PLAT-5', facts: {}, author: 'dop', text: 'Summary: scaled.' });
  outbox.discard(d2.id, 'ann');
  outbox.reopen(d2.id, 'ann');   // Undo, then cancelled again: dropped once
  outbox.discard(d2.id, 'ann');
  store.audit({ task: 'PLAT-5', actor: J, kind: 'ticket.full', data: { summary: 'The api is slow after the deploy', description: 'p99 is **3 s**.', url: 'https://acme.atlassian.net/browse/PLAT-5', status: 'In Progress' } });
  return { store, posted };
}

describe('the timeline of a task', () => {
  it('every source in order, edits and deletions, files of both places, no duplicates', async () => {
    const { store, posted } = await world();
    expect(posted).toEqual(['We scale it at 18:00.']);
    const plan = store.getPlan('PLAT-5')!;
    const items = timelineItems({ task: store.getTask('PLAT-5')!, rows: store.auditOf([...new Set(store.auditRows(1, 1000).map((r) => r.kind))], { task: 'PLAT-5' }), plan, steps: store.getSteps('PLAT-5', plan.version), outbox: store.listOutbox({ task: 'PLAT-5' }) });
    const line = (i: (typeof items)[number]) => `${i.source}/${i.kind} ${i.who}: ${i.title}`;
    const lines = items.map(line);
    expect(lines).toContain('jira/ticket Bob: opened the ticket in Jira');
    expect(lines).toContain('jira/comment Bob: commented');
    expect(lines).toContain('jira/comment Bob: edited a comment');
    expect(lines).toContain('jira/comment Eve: deleted a comment');
    expect(lines).toContain('jira/file Bob: added a file');
    expect(lines).toContain('slack/file Eve: posted a file in the thread');
    expect(lines).toContain('slack/status U1: linked the Slack thread');
    expect(lines).toContain('dop/status dop: moved to Planned');
    expect(lines).toContain('dop/step dop: planned v1: 2 steps');
    expect(lines).toContain('dop/step dop: step s1 done');
    expect(lines).toContain('dop/approval dop: asked to approve step s2 (W1)');
    expect(lines).toContain('dop/question dop: asked (step s2)');
    expect(lines).toContain('person/question ann: answered');
    expect(lines).toContain('person/approval ann: approved step s2');
    expect(lines).toContain('person/alert ann: joined the finding F12');
    expect(lines).toContain('person/sent ann: sent to Jira');
    expect(lines).toContain('person/sent ann: dropped a message: not sent');
    expect(lines.filter((l) => l.includes('dropped a message'))).toHaveLength(1);
    expect(lines).toContain('jira/ticket Jira: changed status In Progress');
    // one Slack message, though heard twice; the reply Jira gave back is the sent item, not a comment of its own
    expect(items.filter((i) => i.kind === 'message')).toHaveLength(1);
    expect(items.filter((i) => i.kind === 'comment' && i.text === 'We scale it at 18:00.')).toEqual([]);
    expect(items.filter((i) => i.kind === 'sent' && i.text === 'We scale it at 18:00.')).toHaveLength(1);
    // the first version is marked edited and keeps its Markdown; the deleted comment is marked
    const first = items.find((i) => i.comment === '1' && i.title === 'commented')!;
    expect(first).toMatchObject({ edited: true, markdown: 'since **10:00**', text: 'since 10:00', at: T0 + 1000 });
    expect(items.find((i) => i.comment === '2' && i.title === 'commented')).toMatchObject({ deleted: true });
    expect(items.find((i) => i.title === 'answered')!.text).toBe('May the api restart now?\n→ Yes, after 18:00');
    // the first whole read is the description above the timeline, no item
    expect(items.filter((i) => i.kind === 'ticket')).toHaveLength(2);
    // in order of time
    expect(items.map((i) => i.at)).toEqual([...items.map((i) => i.at)].sort((a, b) => a - b));
  });

  it('filters, both orders, pages without gaps or repeats; the API answers it', async () => {
    const { store } = await world();
    const op = new Operator({ store, catalogue: loadCatalogue(EXAMPLES), model: new ScriptedModel({}), workspace: 'acme', owner: 't' });
    const tokens = new ApiTokens(join(mkdtempSync(join(tmpdir(), 'dop-tl-')), 'tokens.json'));
    const api = new ApiServer({ store, operator: op, catalogue: loadCatalogue(EXAMPLES), workspace: 'acme', tokens, noAuth: { name: 'ann', roles: [] } });
    const { port } = await api.listen(0);
    const get = async (q: string) => { const r = await fetch(`http://127.0.0.1:${port}/api/tasks/PLAT-5/timeline${q}`, { headers: { 'X-DOP': '1' } }); return { status: r.status, json: (await r.json()) as ReturnType<typeof timelinePage> }; };
    try {
      const all = (await get('?limit=500')).json;
      expect(all.total).toBe(all.all);
      expect(all.more).toBe(0);
      expect(all.cursor).toBeNull();
      expect(all.sources).toEqual({ jira: 7, slack: 3, dop: 5, person: 5 });
      expect(all.kinds.comment).toBe(4);
      // pages of 5, oldest first: the newest five, then the five before them, … together the whole list once
      const seen: string[] = [];
      let before = '';
      for (;;) {
        const p = (await get(`?limit=5${before ? `&before=${before}` : ''}`)).json;
        expect(p.order).toBe('asc');
        seen.unshift(...p.items.map((i) => i.id));
        if (!p.cursor) { expect(p.more).toBe(0); break; }
        expect(p.cursor).toBe(p.items[0]!.id);
        before = p.cursor;
      }
      expect(seen).toEqual(all.items.map((i) => i.id));
      // newest first
      const desc = (await get('?order=desc&limit=3')).json;
      expect(desc.items.map((i) => i.id)).toEqual(all.items.slice(-3).reverse().map((i) => i.id));
      expect(desc.cursor).toBe(desc.items.at(-1)!.id);
      expect((await get(`?order=desc&limit=3&before=${desc.cursor}`)).json.items.map((i) => i.id)).toEqual(all.items.slice(-6, -3).reverse().map((i) => i.id));
      // filters: by source, by kind, both
      const slack = (await get('?source=slack')).json;
      expect(slack.items.every((i) => i.source === 'slack')).toBe(true);
      expect(slack.total).toBe(3);
      expect((await get('?kind=comment,file')).json.items.map((i) => i.kind).sort()).toEqual(['comment', 'comment', 'comment', 'comment', 'file', 'file']);
      expect((await get('?source=jira&kind=file')).json.items.map((i) => i.file?.name)).toEqual(['p99.png']);
      // the counts of the chips stay those of every item
      expect(slack.sources).toEqual(all.sources);
      expect((await get('/x')).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/api/tasks/NOPE-1/timeline`, { headers: { 'X-DOP': '1' } })).status).toBe(404);
    } finally { await api.close(); }
  });
});
