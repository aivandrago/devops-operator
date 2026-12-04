import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import {
  Operator, ScriptedModel, SlackError, SlackGroups, SlackThreads, SlackWeb, SocketMode, handleAction, isStopReply,
  type Envelope, type Runner, type Script, type SlackFetch, type WsLike,
} from '../src/index.js';

interface Msg { ts: string; thread_ts?: string; text: string; blocks?: unknown; metadata?: { event_type: string; event_payload: { task: string; once: string } } }

function fakeSlack() {
  const msgs: Msg[] = [];
  const calls: { method: string; args: Record<string, unknown>; auth: string }[] = [];
  let seq = 0;
  let throttle = 0;
  const f: SlackFetch = async (url, init) => {
    const method = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ method, args, auth: init.headers.Authorization! });
    const res = (j: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, json: async () => j });
    if (throttle > 0) { throttle--; return res({ ok: false, error: 'ratelimited' }, 429, { 'retry-after': '3' }); }
    switch (method) {
      case 'apps.connections.open': return res({ ok: true, url: `wss://wss.example/link-${++seq}` });
      case 'chat.postMessage': {
        const m: Msg = { ts: `17000000${String(++seq).padStart(2, '0')}.0001`, text: String(args.text), ...(args.thread_ts ? { thread_ts: String(args.thread_ts) } : {}), ...(args.metadata ? { metadata: args.metadata as Msg['metadata'] } : {}) };
        msgs.push(m);
        return res({ ok: true, ts: m.ts });
      }
      case 'conversations.history': return res({ ok: true, messages: msgs.filter((m) => !m.thread_ts).reverse().map((m) => (args.include_all_metadata ? m : { ...m, metadata: undefined })) });
      case 'conversations.replies': return res({ ok: true, messages: msgs.filter((m) => m.ts === args.ts || m.thread_ts === args.ts) });
      case 'usergroups.list': return res({ ok: true, usergroups: [{ handle: 'platform-lead', users: ['U_LEAD'] }, { handle: 'sre', users: ['U_LEAD', 'U_SRE'] }] });
      default: return res({ ok: false, error: 'unknown_method' });
    }
  };
  return { msgs, calls, f, throttleNext: (n: number) => { throttle = n; } };
}

class FakeWs implements WsLike {
  static all: FakeWs[] = [];
  sent: string[] = [];
  closed = false;
  private ls: Record<string, ((ev: { data?: unknown }) => void)[]> = {};
  constructor(readonly url: string) { FakeWs.all.push(this); }
  send(d: string) { this.sent.push(d); }
  close() { if (this.closed) return; this.closed = true; this.emit('close'); }
  addEventListener(t: string, fn: (ev: { data?: unknown }) => void) { (this.ls[t] ??= []).push(fn); }
  emit(t: string, data?: unknown) { for (const fn of this.ls[t] ?? []) fn({ data }); }
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Slack web API', () => {
  it('uses the bot token, waits on 429, and throws Slack errors with their code', async () => {
    const s = fakeSlack();
    const slept: number[] = [];
    const web = new SlackWeb(async () => 'xoxb-bot-token', { fetch: s.f, sleep: async (ms) => { slept.push(ms); } });
    s.throttleNext(1);
    await web.call('chat.postMessage', { channel: 'C1', text: 'hi' });
    expect(slept).toEqual([3000]);
    expect(s.calls[0]!.auth).toBe('Bearer xoxb-bot-token');
    const e = await web.call('nope').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SlackError);
    expect((e as SlackError).code).toBe('unknown_method');
  });
});

describe('Socket Mode', () => {
  it('acks every envelope before handling it, reconnects on disconnect and after a drop', async () => {
    FakeWs.all = [];
    const s = fakeSlack();
    const app = new SlackWeb(async () => 'xapp-app-token', { fetch: s.f });
    const seen: Envelope[] = [];
    let acksAtHandle = -1;
    const sm = new SocketMode(app, async (e) => { acksAtHandle = FakeWs.all[0]!.sent.length; seen.push(e); }, { ws: (u) => new FakeWs(u), sleep: async () => {} });
    await sm.start();
    const ws1 = FakeWs.all[0]!;
    expect(ws1.url).toBe('wss://wss.example/link-1');
    ws1.emit('message', JSON.stringify({ type: 'hello' }));
    ws1.emit('message', JSON.stringify({ envelope_id: 'e1', type: 'events_api', payload: { event: { type: 'message', text: 'hi' } } }));
    await flush();
    expect(ws1.sent).toEqual([JSON.stringify({ envelope_id: 'e1' })]);
    expect(acksAtHandle).toBe(1); // the ack went out before the handler ran
    expect(seen.map((e) => e.type)).toEqual(['events_api']);

    ws1.emit('message', JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }));
    await flush(); await flush();
    expect(FakeWs.all).toHaveLength(2);
    expect(ws1.closed).toBe(true);
    expect(FakeWs.all.filter((w) => !w.closed)).toHaveLength(1); // no reconnect storm from the old socket's close

    FakeWs.all[1]!.close(); // network drop
    await flush(); await flush();
    expect(FakeWs.all).toHaveLength(3);
    sm.stop();
    await flush();
    expect(FakeWs.all).toHaveLength(3);
  });
});

describe('task threads', () => {
  it('one card per task and one reply per key, found again after a restart by message metadata', async () => {
    const s = fakeSlack();
    const web = new SlackWeb(async () => 'xoxb', { fetch: s.f });
    const card = { key: 'PLAT-7', title: 'bump terraform <aws>', state: 'Planned' };
    const t1 = new SlackThreads(web, 'C_DEVOPS', new SqliteStateStore(':memory:'));
    const ts = await t1.thread(card);
    expect(await t1.reply(card, 'PLAT-7:plan:v1', 'Plan v1: 3 steps')).toBe('posted');
    expect(await t1.reply(card, 'PLAT-7:plan:v1', 'Plan v1: 3 steps')).toBe('already');

    const t2 = new SlackThreads(web, 'C_DEVOPS', new SqliteStateStore(':memory:')); // restart: nothing in memory or store
    expect(await t2.thread(card)).toBe(ts);
    expect(await t2.reply(card, 'PLAT-7:plan:v1', 'Plan v1: 3 steps')).toBe('already');
    expect(s.msgs.filter((m) => !m.thread_ts)).toHaveLength(1);
    expect(s.msgs.filter((m) => m.thread_ts === ts)).toHaveLength(1);
    expect(JSON.stringify(s.calls.find((c) => c.method === 'chat.postMessage')!.args.blocks)).toContain('bump terraform &lt;aws&gt;');
    expect(t2.taskOfThread(ts)).toBe('PLAT-7');
  });

  it('approval buttons carry task, step and plan version; stop asks to confirm', async () => {
    const s = fakeSlack();
    const t = new SlackThreads(new SlackWeb(async () => 'xoxb', { fetch: s.f }), 'C1', new SqliteStateStore(':memory:'));
    await t.askApproval({ key: 'PLAT-8', title: 't', state: 'AwaitingApproval' }, { step: 'apply', planVersion: 2, tier: 'W1', what: 'terraform apply', approvers: ['platform-lead'], fourEyes: true });
    const blocks = s.calls.filter((c) => c.method === 'chat.postMessage').at(-1)!.args.blocks as { type: string; elements?: { action_id: string; value: string; confirm?: unknown }[] }[];
    const els = blocks.find((b) => b.type === 'actions')!.elements!;
    expect(els.map((e) => e.action_id)).toEqual(['dop.approve', 'dop.reject', 'dop.stop']);
    expect(JSON.parse(els[0]!.value)).toEqual({ task: 'PLAT-8', step: 'apply', v: 2 });
    expect(els[2]!.confirm).toBeDefined();
  });

  it('stop replies', () => {
    expect(['stop', ' Stop! ', 'стоп'].every(isStopReply)).toBe(true);
    expect(['please stop the deploy', 'stopper'].some(isStopReply)).toBe(false);
  });
});

// ---------------------------------------------------------------- with the operator

function autoCatalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'policy.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('metadata: { name: default }\nspec:\n', 'metadata: { name: default }\nspec:\n  autonomy: auto\n'));
  return loadCatalogue(dir);
}
const script = (env: string): Script => ({
  structured: {
    triage: () => ({ summary: 's', playbook: 'p6-terraform-change', environment: env, inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: env }, { name: 'change', value: 'x' }], questions: [], tags: [] }),
    plan: (req) => ({ steps: (req.schema as any).properties.steps.items.properties.id.enum.map((id: string) => ({ id, detail: id })), risks: [], rollback: 'revert' }),
    report: () => ({ outcome: 'done', summary: 'ok', links: [] }),
  },
  agent: () => ({ calls: [], text: 'ok' }),
});
const runner: Runner = async () => ({ code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 });

describe('buttons and stop with the operator', () => {
  it('approve only through an approver group; the person is recorded; four eyes compares people', async () => {
    const s = fakeSlack();
    const groups = new SlackGroups(new SlackWeb(async () => 'xoxb', { fetch: s.f }));
    const store = new SqliteStateStore(':memory:');
    const op = new Operator({ store, catalogue: autoCatalogue(), model: new ScriptedModel(script('prod')), workspace: 'acme', runner, owner: 'core-1' });
    op.intake({ key: 'PLAT-9', title: 'prod change', requester: 'slack:U_LEAD' });
    const out = await op.run('PLAT-9');
    expect(out).toMatchObject({ state: 'AwaitingApproval' });
    const step = (out as { step: string }).step;
    const click = (user: string, id = 'dop.approve') => handleAction({ actions: [{ action_id: id, value: JSON.stringify({ task: 'PLAT-9', step, v: 1 }) }], user: { id: user } }, op, groups);

    expect(await click('U_SRE')).toMatchObject({ ok: false, text: expect.stringContaining('not an approver') });
    expect(await click('U_LEAD')).toMatchObject({ ok: false, text: expect.stringContaining('four eyes') }); // the requester
    expect(store.getApproval('PLAT-9', step, 1)).toBeUndefined();
    expect(await click('U_OTHER', 'dop.unknown')).toBeUndefined();

    // the same lead approves a task somebody else asked for: allowed, and the person is what is recorded
    store.upsertTask({ ...store.getTask('PLAT-9')!, requester: 'jira:acc-7' });
    expect(await click('U_LEAD')).toEqual({ ok: true, text: `PLAT-9/${step} approved` });
    expect(store.getApproval('PLAT-9', step, 1)).toMatchObject({ decision: 'approved', by: 'slack:U_LEAD' });
  });

  it('stop aborts the running step, ends the task Failed and records who stopped it', async () => {
    const store = new SqliteStateStore(':memory:');
    const model = new ScriptedModel(script('dev'));
    let started!: () => void;
    const running = new Promise<void>((r) => { started = r; });
    model.agent = (req) => new Promise((resolve, reject) => {
      started();
      req.signal?.addEventListener('abort', () => reject(req.signal!.reason));
    });
    const op = new Operator({ store, catalogue: autoCatalogue(), model, workspace: 'acme', runner, owner: 'core-1' });
    op.intake({ key: 'PLAT-10', title: 'long change' });
    const run = op.run('PLAT-10');
    await running;
    const s = fakeSlack();
    const groups = new SlackGroups(new SlackWeb(async () => 'xoxb', { fetch: s.f }));
    expect(await handleAction({ actions: [{ action_id: 'dop.stop', value: JSON.stringify({ task: 'PLAT-10', step: 'x', v: 1 }) }], user: { id: 'U_SRE' } }, op, groups)).toEqual({ ok: true, text: 'PLAT-10 stopped' });
    expect(await run).toMatchObject({ state: 'Failed' });
    expect(store.getTask('PLAT-10')!.state).toBe('Failed');
    expect(store.getSteps('PLAT-10').find((x) => x.state === 'failed')!.result).toBe('stopped');
    expect(store.exportAudit()).toContain('"kind":"task.stopped"');
    expect(store.exportAudit()).toContain('slack:U_SRE');
    expect(await op.stop('PLAT-10', 'slack:U_SRE')).toEqual({ state: 'Failed' }); // twice is fine
  });
});
