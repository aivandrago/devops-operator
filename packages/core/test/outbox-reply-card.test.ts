/**
 * The reply card (SPEC §7.2): a prepared message has three actions. Regenerate writes dop's draft again with the task
 * as it is now (its state, the comments and Slack messages since, what we sent), with the person's "what to change";
 * Undo is the version before. Cancel drops the draft; Undo (reopen) puts it back as it was. A person's own reply is not
 * rewritten by dop. Over the budget or with the kill switch on, the model is not called: the plain template writes it.
 */
import { describe, expect, it } from 'vitest';
import type { StateStore } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { Outbox, OutboxError, ScriptedModel, type StructuredRequest } from '../src/index.js';

function world(o: { blocked?: () => string | undefined } = {}) {
  const store = memState() as unknown as StateStore;
  store.upsertTask({ key: 'PLAT-7', workspace: 'acme', title: 'The build host disk fills up', state: 'Executing' });
  const prompts: StructuredRequest[] = [];
  let n = 0;
  const model = new ScriptedModel({ structured: { report: (req) => { prompts.push(req); n++; return { text: n === 1 ? 'We are looking at the disk now.' : `Version ${n}: we prune the cache tonight.` }; } } });
  const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test', ...(o.blocked ? { blocked: o.blocked } : {}) });
  outbox.handle('comment', { send: async () => undefined });
  return { store, outbox, prompts, model };
}

const q = { workspace: 'acme', once: 'PLAT-7:status', target: 'jira', where: { via: 'comment' as const, source: 'jira:platform-jira', label: 'PLAT-7' }, kind: 'status-note' as const, task: 'PLAT-7', facts: { ticket: 'The build host disk fills up', note: 'looking at it' }, author: 'core' };

describe('the reply card: Regenerate, Cancel, Undo', () => {
  it('Regenerate writes with the task as it is now and the person\'s hint; Undo is the text before', async () => {
    const { store, outbox, prompts } = world();
    const { draft } = await outbox.queue(q);
    expect(draft.text).toBe('We are looking at the disk now.');
    // said since the draft was written: a ticket comment, a Slack message in its thread, and the task moved on
    store.audit({ task: 'PLAT-7', actor: 'jira:platform-jira', kind: 'ticket.comment', data: { id: 'c1', author: 'maria', text: 'It is full again, 98% now.' } });
    store.audit({ task: 'PLAT-7', actor: 'slack:U1', kind: 'slack.context', data: { channel: 'C1', ts: '1.2', thread: '1.0', text: 'Can we prune the docker cache?' } });
    store.upsertTask({ key: 'PLAT-7', workspace: 'acme', title: 'The build host disk fills up', state: 'AwaitingApproval' });
    const r = await outbox.regenerate(draft.id, 'ann', 'mention tonight');
    expect(r.text).toBe('Version 2: we prune the cache tonight.');
    const p = prompts.at(-1)!.prompt;
    expect(p).toContain('<conversation>');
    expect(p).toContain('maria on the ticket: It is full again, 98% now.');
    expect(p).toContain('a team member in Slack: Can we prune the docker cache?');
    expect(p).toContain('"state": "AwaitingApproval"');
    expect(p).toContain('The person asks for: mention tonight');
    expect(p).toContain('<previous>\nWe are looking at the disk now.');
    // capped like every outbox call, and written down
    expect(prompts.at(-1)!.maxBudgetUsd).toBe(0.05);
    expect(store.auditOf(['outbox.regenerated'])).toHaveLength(1);
    // Undo: the version before is the text again
    const back = outbox.restore(draft.id, 'ann', r.versions.length - 2);
    expect(back.text).toBe('We are looking at the disk now.');
    expect(back.status).toBe('draft');
  });

  it('what we already sent on the task is context too, the draft itself is not', async () => {
    const { outbox, prompts } = world();
    const first = await outbox.queue({ ...q, once: 'PLAT-7:first' });
    await outbox.send(first.draft.id, 'ann');
    const { draft } = await outbox.queue(q);
    await outbox.regenerate(draft.id, 'ann');
    expect(prompts.at(-1)!.prompt).toContain('we (to PLAT-7): We are looking at the disk now.');
  });

  it('without the model (budget spent, kill switch) Regenerate is the plain template, no call', async () => {
    let off: string | undefined;
    const { outbox, model } = world({ blocked: () => off });
    const { draft } = await outbox.queue(q);
    off = 'the daily model budget is spent';
    const calls = model.log.length;
    const r = await outbox.regenerate(draft.id, 'ann');
    expect(r.source).toBe('template');
    expect(model.log.length).toBe(calls);
  });

  it('Cancel drops the draft, Undo puts it back as it was; nothing is sent', async () => {
    const { store, outbox } = world();
    const { draft } = await outbox.queue(q);
    const gone = outbox.discard(draft.id, 'ann');
    expect(gone.status).toBe('discarded');
    expect(outbox.list({ status: 'draft' })).toEqual([]);
    const back = outbox.reopen(draft.id, 'ann');
    expect(back).toMatchObject({ status: 'draft', text: draft.text });
    expect(back.discardedBy).toBeUndefined();
    expect(outbox.list({ status: 'draft' }).map((d) => d.id)).toEqual([draft.id]);
    expect(store.auditOf(['outbox.reopened'])).toHaveLength(1);
    // only a cancelled one comes back
    expect(() => outbox.reopen(draft.id, 'ann')).toThrow(OutboxError);
    await outbox.send(draft.id, 'ann');
    expect(() => outbox.reopen(draft.id, 'ann')).toThrow(/sent/);
  });

  it('a person\'s own reply is theirs: dop does not write it again', async () => {
    const { outbox, model } = world();
    const { draft } = await outbox.queue({ ...q, once: 'PLAT-7:reply:x', kind: 'reply', author: 'ann', text: 'We prune it tonight.' });
    const calls = model.log.length;
    await expect(outbox.regenerate(draft.id, 'ann')).rejects.toThrow(/own reply/);
    expect(model.log.length).toBe(calls);
    expect(outbox.edit(draft.id, 'ann', 'We prune it tonight at 22:00.').text).toBe('We prune it tonight at 22:00.');
  });
});
