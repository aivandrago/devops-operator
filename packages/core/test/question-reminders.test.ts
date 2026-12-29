/**
 * Unanswered questions never fail a task (SPEC §7.4): reminders at 1 h, 8 h, 24 h (the Policy may change them), a
 * second person after 24 h when the Policy names one, and after 72 h the task pauses in Waiting; an answer resumes it.
 * OPS-1 of the failure analysis is the case: it asked a question, nobody answered, it was stopped as failed.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Daemon, Operator, ScriptedModel, outboxMessage as message, prodSignals, questionPlan, waitMs, type Script, type TriageAnswer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const H = 3_600_000;

function catalogue(questions?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-q-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (questions) {
    const p = join(dir, 'policy.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', `metadata: { name: default }\nspec:\n  questions: ${questions}\n`));
  }
  const cat = loadCatalogue(dir);
  expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
  return cat;
}

function world(questions?: string) {
  const store = new SqliteStateStore(':memory:');
  let now = Date.parse('2026-12-27T10:00:00Z');
  const script: Script = {
    structured: {
      triage: (): TriageAnswer => ({ summary: 'disk', playbook: 'p0-unknown', environment: 'dev', inputs: [], questions: [], tags: [] }),
      plan: (req) => ({ steps: (req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum.map((id) => ({ id, detail: id })), risks: [], rollback: 'x' }),
      report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
    },
    agent: () => ({ calls: [], text: 'ok' }),
  };
  const op = new Operator({ store, catalogue: catalogue(questions), model: new ScriptedModel(script), workspace: 'acme', owner: 't', now: () => now, runner: async () => ({ code: 0, signal: null, stdout: 'ok', stderr: '', truncated: false, timedOut: false, ms: 1 }) });
  return { store, op, at: (ms: number) => { now = ms; }, start: now };
}

/** A Clarifying task as OPS-1 was: the question is asked at `start`. */
function clarifying(w: ReturnType<typeof world>, key = 'OPS-1') {
  w.op.intake({ key, title: 'Ops: DiskSpaceHigh on example: disk 91% full', requester: 'anna' });
  w.store.audit({ task: key, actor: 'coordinator', kind: 'task.state', data: { from: 'New', to: 'Clarifying', reason: 'questions for the requester' } });
  w.store.setTaskState(key, 'Clarifying');
  w.store.audit({ task: key, actor: 'coordinator', kind: 'question', data: { questions: ['Which runbook URL should the rule carry?'] } });
  return w.store.auditOf(['question'], { task: key })[0]!.at;
}

describe('the plan of reminders', () => {
  it('defaults 1h, 8h, 24h, no escalation, a pause after 72h; the Policy changes them; never keeps it waiting', () => {
    expect(waitMs('30m')).toBe(30 * 60_000);
    expect(waitMs('3d')).toBe(72 * H);
    expect(waitMs('0h')).toBeUndefined();
    expect(questionPlan(undefined)).toEqual({ remind: [{ after: '1h', ms: H }, { after: '8h', ms: 8 * H }, { after: '24h', ms: 24 * H }], expire: { after: '72h', ms: 72 * H } });
    expect(questionPlan({ remind: [], escalate: { to: ['platform-lead'] }, expire: 'never' })).toEqual({ remind: [], escalate: { after: '24h', ms: 24 * H, to: ['platform-lead'] } });
  });
});

describe('an unanswered question reminds, escalates and pauses; it never fails the task', () => {
  it('OPS-1: reminders at 1 h, 8 h, 24 h once each, the second person at 24 h, Waiting at 72 h', () => {
    const w = world('{ remind: [1h, 8h, 24h], escalate: { after: 24h, to: [platform-lead] }, expire: 72h }');
    const q = w.op.questionReminders();
    const at = clarifying(w);
    w.at(at + 30 * 60_000);
    expect(q.tick()).toEqual({ reminded: [], escalated: [], paused: [] });
    expect(q.waits()[0]).toMatchObject({ task: 'OPS-1', kind: 'clarify', reminders: 0, nextReminder: at + H, expires: at + 72 * H });
    w.at(at + H + 1);
    expect(q.tick().reminded).toEqual(['OPS-1']);
    expect(q.tick().reminded).toEqual([]);                                   // once
    w.at(at + 9 * H);
    q.tick();
    w.at(at + 25 * H);
    expect(q.tick()).toMatchObject({ reminded: ['OPS-1'], escalated: ['OPS-1'] });
    const rem = w.store.auditOf(['question.reminder'], { task: 'OPS-1' }).map((r) => (r.data as { n: number; after: string }));
    expect(rem.map((r) => [r.n, r.after])).toEqual([[1, '1h'], [2, '8h'], [3, '24h']]);
    expect(q.waits()[0]).toMatchObject({ reminders: 3, escalatedTo: ['platform-lead'] });
    expect(w.store.getTask('OPS-1')!.state).toBe('Clarifying');
    w.at(at + 73 * H);
    expect(q.tick().paused).toEqual(['OPS-1']);
    expect(w.store.getTask('OPS-1')!.state).toBe('Waiting');
    const moved = w.store.auditOf(['task.state'], { task: 'OPS-1' }).at(-1)!.data as { to: string; reason: string };
    expect(moved).toMatchObject({ to: 'Waiting', reason: 'no answer in 72h: paused, not failed; an answer resumes it' });
    expect(q.waits()[0]).toMatchObject({ task: 'OPS-1', paused: true });
    expect(q.tick()).toEqual({ reminded: [], escalated: [], paused: [] });   // paused: no more reminders
  });

  it('a core that was down for a day sends one reminder, not three', () => {
    const w = world();
    const at = clarifying(w);
    w.at(at + 30 * H);
    w.op.questionReminders().tick();
    expect(w.store.auditOf(['question.reminder'], { task: 'OPS-1' }).map((r) => (r.data as { n: number }).n)).toEqual([3]);
    // the next ticks: that one reminder is the last one (#357 had it written on every tick until there were three)
    for (const h of [30.1, 30.2, 31, 40]) { w.at(at + h * H); expect(w.op.questionReminders().tick().reminded).toEqual([]); }
    expect(w.store.auditOf(['question.reminder'], { task: 'OPS-1' })).toHaveLength(1);
    expect(w.op.questionReminders().waits()[0]).toMatchObject({ reminders: 3 });
    expect(w.op.questionReminders().waits()[0]!.nextReminder).toBeUndefined();
  });

  it('an answer resumes a Waiting task: triage again, it goes on', async () => {
    const w = world();
    const at = clarifying(w);
    w.at(at + 100 * H);
    w.op.questionReminders().tick();
    expect(w.store.getTask('OPS-1')!.state).toBe('Waiting');
    expect(w.op.answered('OPS-1')).toBe(false);
    w.store.audit({ task: 'OPS-1', actor: 'anna', kind: 'ticket.comment', data: { id: 'c1', author: 'anna', at: at + 101 * H, text: 'https://runbooks.example.com/disk' } });
    expect(w.op.answered('OPS-1')).toBe(true);
    await w.op.run('OPS-1');
    const t = w.store.getTask('OPS-1')!;
    expect(t.state).not.toBe('Waiting');
    expect(t.state).not.toBe('Failed');
    expect(t.playbook).toBe('p0-unknown');
    expect(w.store.auditOf(['task.state'], { task: 'OPS-1' }).map((r) => (r.data as { to: string }).to)).toContain('Clarifying');
  });

  it('reminders go out the same way as the question (the ticket, the Slack thread), and the bell rings for production', () => {
    const r = { seq: 1, at: 0, task: 'OPS-1', actor: 'core', kind: 'question.reminder', data: { questions: ['Which URL?'], n: 2, after: '8h' }, hash: '', prev: '' };
    expect(message(r as never, { getPlan: () => undefined } as never)).toMatchObject({ kind: 'question', facts: { questions: ['Which URL?'], reminder: 2 } });
    const e = { ...r, kind: 'question.escalated', data: { questions: ['Which URL?'], to: ['platform-lead'], after: '24h' } };
    expect(message(e as never, { getPlan: () => undefined } as never).facts).toMatchObject({ alsoAsked: ['platform lead'] });
    const x = { ...r, kind: 'question.expired', data: { questions: ['Which URL?'], after: '72h', paused: true } };
    expect(String(message(x as never, { getPlan: () => undefined } as never).facts.note)).toMatch(/paused this ticket \(nothing failed\)/);
    const base = { servers: [], clusters: [], pools: [], cloud: [], sources: [], services: [], ssh: [], inventories: [], findings: [], tasks: [], facts: [] };
    const now = 50 * H;
    const sig = prodSignals({ ...base, questions: [{ task: 'OPS-1', title: 'disk 91%', env: 'prod', at: 0, reminders: 2 }, { task: 'OPS-2', title: 'x', env: 'dev', at: 0, reminders: 3 }, { task: 'OPS-3', title: 'y', env: 'prod', at: 0, reminders: 0 }] }, new Map(), now);
    expect(sig).toEqual([expect.objectContaining({ id: 'question:OPS-1', kind: 'question', env: 'production', severity: 'warning', fp: 'r2', link: '#task/OPS-1' })]);
  });

  it('the daemon runs the reminders in its loop and posts them through the outbox', async () => {
    const w = world();
    const at = clarifying(w);
    w.at(at + 2 * H);
    const d = new Daemon({ operator: w.op, store: w.store });
    const res = await d.tick();
    expect(res.errors.filter((e) => /questions/.test(e))).toEqual([]);
    expect(w.store.auditOf(['question.reminder'], { task: 'OPS-1' })).toHaveLength(1);
  });
});
