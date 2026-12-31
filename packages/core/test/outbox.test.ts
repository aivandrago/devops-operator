/**
 * The outbox (SPEC §7.2): every message core writes outside is a draft first; a person sends it (their edit is the
 * final text), writes it again with an instruction, goes back to an earlier version or discards it. Only kinds the
 * workspace lets go alone are sent without a person. Texts are in the ticket's language and in plain words.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { type OutboxKind } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import {
  ApiServer, ApiTokens, Daemon, DEFAULT_STYLE, Operator, Outbox, ScriptedModel, detectLang, jargonIn, outboxPolicy, templateText, writerFacts,
  type OutboxPolicy, type SlackThreads, type StructuredRequest, type Tracker,
} from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function tracker() {
  const posted: { key: string; once: string; text: string }[] = [];
  const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (key, once, text) => { posted.push({ key, once, text }); return 'posted'; }, transition: async () => 'moved' };
  return { t, posted };
}

function slack() {
  const replies: { key: string; once: string; text: string; blocks?: unknown[] }[] = [];
  const cards: string[] = [];
  const threads = {
    reply: async (c: { key: string }, once: string, text: string, blocks?: unknown[]) => { replies.push({ key: c.key, once, text, ...(blocks ? { blocks } : {}) }); return 'posted' as const; },
    askApproval: async (c: { key: string }) => { cards.push(c.key); return 'posted' as const; },
  } as unknown as SlackThreads;
  return { threads, replies, cards };
}

/** A task of the Jira intake (its `ticket` row tells the loop where it came from), with a plan whose step has a plain description, and every kind of row the outbox takes. */
function world(o: { title?: string; body?: string } = {}) {
  const store = memState();
  store.upsertTask({ key: 'PLAT-3', workspace: 'acme', title: o.title ?? 'Resize the staging node group', state: 'AwaitingApproval' });
  store.audit({ task: 'PLAT-3', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-3', title: o.title ?? 'Resize the staging node group', body: o.body ?? 'Please make the nodes bigger, builds are slow.' } });
  store.addPlan('PLAT-3', [{ id: 'apply-tf', do: 'Apply the Terraform change to the node group', tier: 'W1' }]);
  return store;
}

const ROWS: [string, Record<string, unknown>, string][] = [
  ['question', { questions: ['Which instance type do you need?'] }, 'coordinator'],
  ['approval.requested', { step: 'apply-tf', tier: 'W1', approvers: ['platform-lead'], fourEyes: true }, 'core'],
  ['step.diagnosis', { step: 'apply-tf', cause: 'expired-session', system: 'aws-sso', fix: 'Sign in to AWS SSO again.', evidence: [] }, 'core'],
  ['step.blocked', { step: 'apply-tf', outcome: 'blocked', reason: 'the plan shows a replacement of the cluster' }, 'core'],
  ['ticket.note', { step: 'cause', text: 'Root cause: the disk is full.' }, 'core'],
  ['report', { outcome: 'done', summary: 'The node group now runs m7i.xlarge.', links: [] }, 'reporter'],
  ['task.stopped', { from: 'Executing', reason: 'not needed any more' }, 'ann'],
];

const policy = (p: Partial<OutboxPolicy>): (() => OutboxPolicy) => () => ({ auto: [], notifyApprovals: false, style: DEFAULT_STYLE, ...p });

describe('the outbox: every writer goes through it', () => {
  it('nothing goes out without Send: each message becomes one draft per place, once; Send posts it once with its once key', async () => {
    const store = world();
    const { t, posted } = tracker();
    const sl = slack();
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({ notifyApprovals: 'draft' }) });
    for (const [kind, data, actor] of ROWS) store.audit({ task: 'PLAT-3', actor, kind, data });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], slack: { threads: sl.threads }, outbox, taskLink: (k) => `https://ops.example.com/w/acme/#task/${k}` });
    const r = await d.flush();
    expect(r.errors).toEqual([]);
    expect(posted).toEqual([]);
    expect(sl.replies).toEqual([]);
    expect(sl.cards).toEqual(['PLAT-3']);   // the approval card with its buttons is the team's control, not a message
    const drafts = outbox.list({ status: 'draft' });
    const kinds = (via: string) => drafts.filter((x) => x.where.via === via).map((x) => x.kind);
    expect(kinds('comment')).toEqual(['question', 'approval', 'root-cause', 'status-note', 'root-cause', 'summary', 'status-note'] satisfies OutboxKind[]);
    expect(kinds('slack-thread')).toEqual(['question', 'root-cause', 'status-note', 'root-cause', 'summary', 'status-note']);
    for (const x of drafts) expect(jargonIn(x.text, ['platform-lead', 'apply-tf']), x.text).toEqual([]);
    expect(drafts.every((x) => x.text.endsWith('Details: https://ops.example.com/w/acme/#task/PLAT-3'))).toBe(true);
    // a second pass: nothing new
    await d.flush();
    expect(outbox.list()).toHaveLength(drafts.length);
    // Send: once, with the audit row's once key, so the tracker knows its own comment
    const q = drafts[0]!;
    await outbox.send(q.id, 'ann');
    expect(posted).toEqual([{ key: 'PLAT-3', once: q.once, text: q.text }]);
    expect(q.once).toMatch(/^PLAT-3:question:\d+$/);
    await expect(outbox.send(q.id, 'ann')).rejects.toThrow('is sent');
    expect(posted).toHaveLength(1);
    // the Slack one goes to the task's thread with the Retry button of the diagnosis
    const diag = drafts.find((x) => x.where.via === 'slack-thread' && x.kind === 'root-cause' && !x.facts.note)!;
    await outbox.send(diag.id, 'ann');
    expect(sl.replies[0]).toMatchObject({ key: 'PLAT-3', once: diag.once.replace(/^slack:/, '') });
    expect(JSON.stringify(sl.replies[0]!.blocks)).toContain('dop.retry');
  });

  it('approval notices: none by default; draft or auto by notifyApprovals', async () => {
    for (const [mode, expectDraft, expectPosted] of [[false, 0, 0], ['draft', 1, 0], ['auto', 0, 1]] as const) {
      const store = world();
      const { t, posted } = tracker();
      const outbox = new Outbox({ store, workspace: 'acme', policy: policy({ notifyApprovals: mode }) });
      store.audit({ task: 'PLAT-3', actor: 'core', kind: 'approval.requested', data: ROWS[1]![1] });
      const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
      await d.flush();
      expect(outbox.list({ status: 'draft' }), String(mode)).toHaveLength(expectDraft);
      expect(posted, String(mode)).toHaveLength(expectPosted);
    }
  });

  it('auto kinds go out alone (audited as sent by itself), the rest wait; dry-run makes no ticket draft at all', async () => {
    const store = world();
    const { t, posted } = tracker();
    let writes = true;
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({ auto: ['status-note'] }) });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'step.blocked', data: ROWS[3]![1] });
    store.audit({ task: 'PLAT-3', actor: 'reporter', kind: 'report', data: ROWS[5]![1] });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox, trackersWrite: () => writes });
    const r = await d.flush();
    expect(posted.map((x) => x.text.split('\n')[0])).toEqual(['We ran into a problem: the plan shows a replacement of the cluster']);
    expect(r.posted).toHaveLength(1);
    expect(store.auditOf(['outbox.sent'])).toMatchObject([{ actor: 'auto', data: { kind: 'status-note', auto: true, edited: false } }]);
    expect(outbox.list({ status: 'draft' }).map((x) => x.kind)).toEqual(['summary']);
    writes = false;
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'step.blocked', data: ROWS[3]![1] });
    await d.flush();
    expect(posted).toHaveLength(1);
    expect(outbox.list()).toHaveLength(2);
    await expect(outbox.send(outbox.list({ status: 'draft' })[0]!.id, 'ann')).rejects.toThrow('dry-run');
  });

  it('a send that fails stays a draft with its error and is tried again; a person cannot send it twice at once', async () => {
    const store = world();
    let fail = true;
    const posted: string[] = [];
    const t: Tracker = { source: 'jira:platform-jira', name: 'Jira', poll: async () => [], comment: async (_k, _o, text) => { if (fail) throw new Error('Jira 503'); posted.push(text); return 'posted'; }, transition: async () => 'moved' };
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({ auto: ['summary'] }) });
    store.audit({ task: 'PLAT-3', actor: 'reporter', kind: 'report', data: ROWS[5]![1] });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    expect((await d.flush()).errors.join()).toContain('Jira 503');
    expect(outbox.list({ status: 'draft' })[0]).toMatchObject({ error: 'Jira 503' });
    expect(store.auditOf(['outbox.failed'])).toHaveLength(1);
    fail = false;
    expect((await d.flush()).errors).toEqual([]);   // the loop goes on from the same row
    expect(posted).toHaveLength(1);
    expect(outbox.list({ status: 'sent' })).toHaveLength(1);
  });
});

describe('the outbox: one open question per task and step', () => {
  it('a question, its reminders and its second person update one unsent draft per place; after Send the next one is new', async () => {
    const store = world();
    const { t, posted } = tracker();
    const sl = slack();
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({}) });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], slack: { threads: sl.threads }, outbox });
    const ask = { at: 1, kind: 'clarify', questions: ['Which instance type do you need?'] };
    store.audit({ task: 'PLAT-3', actor: 'coordinator', kind: 'question', data: { questions: ask.questions } });
    // as #357 had it: the same reminder written on two ticks, then the next reminders and the second person
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { ...ask, n: 3, after: '24h' } });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { ...ask, n: 3, after: '24h' } });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.escalated', data: { ...ask, to: ['platform-lead'], after: '24h' } });
    expect((await d.flush()).errors).toEqual([]);
    const open = (via: string) => outbox.list({ status: 'draft' }).filter((x) => x.where.via === via);
    expect(open('comment')).toHaveLength(1);
    expect(open('slack-thread')).toHaveLength(1);
    const q = open('comment')[0]!;
    expect(q.once).toMatch(/^PLAT-3:question:\d+$/);          // Send still posts with the first row's key
    expect(q.facts).toMatchObject({ thread: 'question:', alsoAsked: ['platform lead'] });
    expect(q.facts.merged).toHaveLength(3);
    expect(q.versions.length).toBeGreaterThan(1);              // the earlier texts stay in the versions
    expect(q.text).toContain('platform lead');
    expect(store.auditOf(['outbox.updated'])).toHaveLength(6);
    // the dashboard and the writer never see the outbox's own facts
    for (const x of open('comment')) expect(Object.keys(writerFacts(x.facts))).not.toEqual(expect.arrayContaining(['thread']));
    expect(Object.keys(writerFacts(q.facts))).toEqual(expect.not.arrayContaining(['thread', 'merged', 'ids', 'link']));
    // a flush again changes nothing
    await d.flush();
    expect(outbox.list()).toHaveLength(2);
    // a person's own text is kept when the question is asked again
    outbox.edit(q.id, 'ann', 'Which instance type, please?');
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { ...ask, n: 4, after: '48h' } });
    await d.flush();
    expect(outbox.get(q.id)).toMatchObject({ text: 'Which instance type, please?', source: 'person', facts: { reminder: 4 } });
    // sent: the next reminder is a new draft (a new comment), and only one again
    await outbox.send(q.id, 'ann');
    expect(posted).toHaveLength(1);
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { ...ask, n: 5, after: '72h' } });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { ...ask, n: 5, after: '72h' } });
    await d.flush();
    expect(open('comment')).toHaveLength(1);
    expect(open('comment')[0]!.id).not.toBe(q.id);
  });

  it('a question of another step, or another kind of message, is its own draft', async () => {
    const store = world();
    const { t } = tracker();
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({}) });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    store.audit({ task: 'PLAT-3', actor: 'coordinator', kind: 'question', data: { questions: ['Which instance type?'] } });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'question.reminder', data: { at: 1, kind: 'step', ask: 5, step: 'apply-tf', questions: ['Which account?'], n: 1, after: '1h' } });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'step.blocked', data: ROWS[3]![1] });
    await d.flush();
    expect(outbox.list({ status: 'draft' }).map((x) => [x.kind, x.facts.thread ?? null])).toEqual([['question', 'question:'], ['question', 'question:apply-tf'], ['status-note', null]]);
  });
});

describe('the outbox: human text', () => {
  it('detects the language of the ticket: Russian ticket, Russian reply', async () => {
    expect(detectLang('Расширьте, пожалуйста, группу узлов в staging')).toBe('ru');
    expect(detectLang('Дайте доступ к S3 bucket prod-logs для команды аналитики')).toBe('ru');
    expect(detectLang('Please resize the staging node group')).toBe('en');
    expect(detectLang('Resize node group', 'ok')).toBe('en');
    const store = world({ title: 'Увеличить группу узлов staging', body: 'Сборки идут медленно, нужны узлы побольше.' });
    const { t } = tracker();
    const outbox = new Outbox({ store, workspace: 'acme', policy: policy({}) });
    store.audit({ task: 'PLAT-3', actor: 'coordinator', kind: 'question', data: ROWS[0]![1] });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    await d.flush();
    const q = outbox.list()[0]!;
    expect(q.lang).toBe('ru');
    expect(q.text).toMatch(/^Здравствуйте! Прежде чем начать/);
  });

  it('the template has no jargon for any kind, in both languages; plain words for roles and tiers', () => {
    const facts: Record<OutboxKind, Record<string, unknown>> = {
      question: { questions: ['Which instance type do you need?'] },
      approval: { what: 'Apply the Terraform change to the node group', who: ['platform-lead', 'sre'], notRequester: true },
      'status-note': { what: 'x', reason: 'the plan (W1) asks @platform-lead to look', failed: false },
      'root-cause': { problem: 'expired session in aws sso', fix: 'Sign in again.' },
      summary: { summary: 'Done: bigger nodes.', links: ['https://github.com/acme/infra/pull/7'], done: true },
      'new-ticket': { title: 'Approvals wait', body: 'They wait 9 h.' },
      reply: { text: 'Hi' },
    };
    for (const lang of ['en', 'ru'] as const) {
      for (const [k, f] of Object.entries(facts)) {
        const text = templateText(k as OutboxKind, f, lang);
        expect(jargonIn(text, ['platform-lead']), `${lang} ${k}: ${text}`).toEqual([]);
        expect(text).not.toMatch(/^#/m);
      }
    }
    expect(templateText('approval', facts.approval, 'en')).toBe("Quick update: everything is ready for the next part of the work, and we're waiting for a go-ahead from platform lead or sre (someone other than the requester). We'll carry on as soon as it's approved.");
    expect(jargonIn('Step apply-tf (W1) needs approval from @platform-lead', ['apply-tf'])).toEqual(['W1', 'Step', '@platform-lead', 'apply-tf']);
  });

  it('the model writes from plain facts; its text is used only without jargon, else the template; a style and signature apply', async () => {
    const store = world();
    const prompts: StructuredRequest[] = [];
    let answer = "We're all set to update the node group and are waiting for someone from the platform team to approve it.";
    const model = new ScriptedModel({ structured: { report: (req) => { prompts.push(req); return { text: answer }; } } });
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test', policy: policy({ notifyApprovals: 'draft', style: { tone: 'warm', formality: 'formal', signature: 'The platform team' } }) });
    store.audit({ task: 'PLAT-3', actor: 'core', kind: 'approval.requested', data: ROWS[1]![1] });
    const { t } = tracker();
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    await d.flush();
    const a = outbox.list()[0]!;
    expect(a).toMatchObject({ source: 'model', lang: 'en', text: `${answer}\n\nThe platform team` });
    // the facts the model gets are plain already: the step's description, roles in words, no tier, no step id
    const facts = /<facts>\n([\s\S]*)\n<\/facts>/.exec(prompts[0]!.prompt)![1]!;
    expect(facts).toContain('Apply the Terraform change to the node group');
    expect(facts).toContain('platform lead');
    expect(facts).not.toMatch(/W1|apply-tf|platform-lead/);
    expect(prompts[0]!.prompt).toContain('Language: English');
    expect(prompts[0]!.prompt).toContain('formal');
    expect(prompts[0]!.system).toContain('no "step"');
    // the model slips into jargon: the plain template instead, and the audit says why
    answer = 'Step apply-tf (W1) needs approval from @platform-lead.';
    const r = await outbox.regenerate(a.id, 'ann');
    expect(r.source).toBe('template');
    expect(r.text).toMatch(/^Quick update: /);
    expect(store.auditOf(['outbox.template'])[0]!.data).toMatchObject({ why: expect.stringContaining('jargon') });
    // over the budget (or no model): the template, no model call
    const calls = prompts.length;
    const off = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test', blocked: () => 'the daily budget of $5 is spent', policy: policy({}) });
    expect((await off.regenerate(a.id, 'ann')).source).toBe('template');
    expect(prompts).toHaveLength(calls);
  });

  it('Regenerate keeps every version (with its instruction) and can go back; a person\'s edit wins and the audit has both texts', async () => {
    const store = world();
    const texts = ['First draft, a bit long.', 'Short one.', 'Краткий ответ.'];
    let n = 0;
    const seen: string[] = [];
    const model = new ScriptedModel({ structured: { report: (req) => { seen.push(req.prompt); return { text: texts[n++] }; } } });
    const { t, posted } = tracker();
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test', policy: policy({}) });
    store.audit({ task: 'PLAT-3', actor: 'reporter', kind: 'report', data: ROWS[5]![1] });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    await d.flush();
    const id = outbox.list()[0]!.id;
    let x = await outbox.regenerate(id, 'ann', 'shorter');
    expect(x.text).toBe('Short one.');
    expect(seen[1]).toContain('The person asks for: shorter');
    expect(seen[1]).toContain('First draft, a bit long.');   // the draft before, so the new one differs
    x = await outbox.regenerate(id, 'ann', 'in Russian');
    expect(x).toMatchObject({ text: 'Краткий ответ.', lang: 'ru' });
    expect(seen[2]).toContain('Language: Russian');
    expect(x.versions.map((v) => [v.text, v.source, v.instruction ?? null])).toEqual([['First draft, a bit long.', 'model', null], ['Short one.', 'model', 'shorter'], ['Краткий ответ.', 'model', 'in Russian']]);
    x = outbox.restore(id, 'ann', 1);
    expect(x.text).toBe('Short one.');
    expect(x.versions).toHaveLength(4);
    // the person's edit is what goes out
    const sent = await outbox.send(id, 'ann', 'Short one. Thanks for waiting!');
    expect(sent).toMatchObject({ status: 'sent', sentText: 'Short one. Thanks for waiting!', sentBy: 'ann', source: 'person' });
    expect(posted.map((p) => p.text)).toEqual(['Short one. Thanks for waiting!']);
    expect(store.auditOf(['outbox.sent'])[0]).toMatchObject({ actor: 'ann', data: { modelText: 'Short one.', sentText: 'Short one. Thanks for waiting!', edited: true, written: 'model' } });
    await expect(outbox.regenerate(id, 'ann')).rejects.toThrow('is sent');
    expect(() => outbox.discard(id, 'ann')).toThrow('is sent');
  });
});

describe('the outbox: settings and the API', () => {
  it('spec.outbox of the Policy, then of the Workspace field by field; defaults: nothing alone, no approval notices', () => {
    const cat = loadCatalogue(EXAMPLES);
    expect(outboxPolicy(cat, 'acme')).toEqual({ auto: [], notifyApprovals: false, style: DEFAULT_STYLE });
    const pol = cat.find('Policy', 'default')!.resource! as unknown as { spec: Record<string, unknown> };
    const ws = cat.find('Workspace', 'acme')!.resource! as unknown as { spec: Record<string, unknown> };
    const c2 = loadCatalogue(EXAMPLES, { overrides: [
      { kind: 'Policy', name: 'default', doc: { ...pol, spec: { ...pol.spec, outbox: { auto: ['status-note'], notifyApprovals: 'draft', style: { tone: 'brief' } } } }, label: 'test' },
      { kind: 'Workspace', name: 'acme', doc: { ...ws, spec: { ...ws.spec, outbox: { style: { signature: 'Platform team' } } } }, label: 'test' },
    ] });
    expect(c2.invalid).toEqual([]);
    expect(outboxPolicy(c2, 'acme')).toEqual({ auto: ['status-note'], notifyApprovals: 'draft', style: { tone: 'brief', formality: 'neutral', signature: 'Platform team' } });
    const bad = loadCatalogue(EXAMPLES, { overrides: [{ kind: 'Policy', name: 'default', doc: { ...pol, spec: { ...pol.spec, outbox: { auto: ['everything'] } } }, label: 'test' }] });
    expect(bad.entries.find((x) => x.kind === 'Policy' && x.name === 'default')!.status).toBe('Invalid');
  });

  it('Inbox lists the drafts; send, regenerate, restore, edit, discard by HTTP; the task page has its drafts', async () => {
    const store = world();
    const { t, posted } = tracker();
    const cat = loadCatalogue(EXAMPLES);
    const model = new ScriptedModel({ structured: { report: (req) => ({ text: req.prompt.includes('shorter') ? 'Short.' : 'A longer text from the model.' }) } });
    const outbox = new Outbox({ store, workspace: 'acme', model, modelId: () => 'claude-test', policy: policy({}) });
    store.audit({ task: 'PLAT-3', actor: 'reporter', kind: 'report', data: ROWS[5]![1] });
    store.audit({ task: 'PLAT-3', actor: 'coordinator', kind: 'question', data: ROWS[0]![1] });
    const d = new Daemon({ operator: {} as never, store, trackers: [t], outbox });
    await d.flush();
    const dir = mkdtempSync(join(tmpdir(), 'dop-outbox-'));
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, trackers: () => [t], trackersWrite: () => true, outbox });
    const { port } = await api.listen(0);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: (await r.json()) as Record<string, any> };
    };
    try {
      const ib = (await call('GET', '/api/inbox')).json;
      expect(ib.outbox.map((x: { kind: string }) => x.kind)).toEqual(['summary', 'question']);
      expect(ib.outbox[0]).toMatchObject({ target: 'jira', where: { via: 'comment', label: 'PLAT-3' }, title: 'Resize the staging node group', blocked: null, auto: false });
      expect(ib.outbox[0].facts.ids).toBeUndefined();
      const [sum, q] = ib.outbox as { id: number }[];
      expect((await call('POST', `/api/outbox/${sum!.id}/regenerate`, { instruction: 'shorter' })).json).toMatchObject({ text: 'Short.', versions: [{}, { instruction: 'shorter' }] });
      expect((await call('POST', `/api/outbox/${sum!.id}/restore`, { version: 0 })).json.text).toBe('A longer text from the model.');
      expect((await call('POST', `/api/outbox/${sum!.id}/edit`, { text: 'Kept edit.' })).json).toMatchObject({ text: 'Kept edit.', source: 'person' });
      expect((await call('POST', `/api/outbox/${sum!.id}/send`, {})).json).toMatchObject({ status: 'sent', sentText: 'Kept edit.', sentBy: 'ann' });
      expect(posted.map((p) => p.text)).toEqual(['Kept edit.']);
      expect((await call('POST', `/api/outbox/${sum!.id}/send`, {})).status).toBe(409);
      expect((await call('POST', `/api/outbox/${q!.id}/discard`, {})).json.status).toBe('discarded');
      expect((await call('POST', '/api/outbox/999/send', {})).status).toBe(404);
      expect((await call('GET', '/api/inbox')).json.outbox).toEqual([]);
      const task = (await call('GET', '/api/tasks/PLAT-3')).json;
      expect(task.outbox.map((x: { status: string }) => x.status)).toEqual(['sent', 'discarded']);
      expect((await call('GET', '/api/outbox?status=all')).json).toHaveLength(2);
    } finally { await api.close(); }
  });
});
