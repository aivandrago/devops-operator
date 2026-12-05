import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { SlackGroups, SlackReplier, SlackWeb, handleAction, type ModelPort, type SlackFetch } from '../src/index.js';

const BOT = 'U_BOT';
type Msg = { user?: string; bot_id?: string; text?: string; ts: string };

function fakeSlack(thread: Msg[]) {
  const posted: { method: string; args: Record<string, unknown> }[] = [];
  let n = 0;
  const f: SlackFetch = async (url, init) => {
    const method = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, unknown>;
    const ok = (j: Record<string, unknown>) => ({ status: 200, headers: { get: () => null }, json: async () => ({ ok: true, ...j }) });
    switch (method) {
      case 'usergroups.list': return ok({ usergroups: [{ id: 'S_SRE', handle: 'sre', users: ['U_SAM'] }, { id: 'S_DEVOPS', handle: 'devops', users: ['U_DANA', 'U_SAM'] }, { id: 'S_DESIGN', handle: 'design', users: ['U_ANNA'] }] });
      case 'conversations.replies': return ok({ messages: thread });
      case 'chat.postMessage': posted.push({ method, args }); return ok({ ts: `1800000000.00${++n}` });
      case 'chat.update': case 'chat.delete': posted.push({ method, args }); return ok({});
      default: return { status: 200, headers: { get: () => null }, json: async () => ({ ok: false, error: 'unknown_method' }) };
    }
  };
  return { f, posted };
}

type Draft = { text: string; recommend: 'reply' | 'ticket' | 'not-ours'; confidence: number; informational: boolean; ticket?: { title: string; body: string } };

function setup(o: { draft?: Partial<Draft>; thread?: Msg[]; reply?: 'manual' | 'suggest' | 'auto'; perChannel?: Record<string, 'manual' | 'suggest' | 'auto'>; mentions?: string[] } = {}) {
  const store = new SqliteStateStore(':memory:');
  const root: Msg = { user: 'U_ANNA', text: 'What is the staging VPN hostname? @devops', ts: '1700000000.0001' };
  const s = fakeSlack(o.thread ?? [root]);
  const prompts: string[] = [];
  const model = {
    async structured(req: { prompt: string; model: string }) {
      prompts.push(req.prompt);
      return { value: { text: 'It is vpn.staging.acme.internal; use your SSO login.', recommend: 'reply', confidence: 0.93, informational: true, ...o.draft }, usage: { costUsd: 0.004 } };
    },
  } as unknown as ModelPort;
  store.upsertTask({ key: 'PLAT-3', workspace: 'acme', title: 'staging VPN hostname change', state: 'Done' });
  store.audit({ task: 'PLAT-3', actor: 'core', kind: 'report', data: { summary: 'Moved the staging VPN to vpn.staging.acme.internal.' } });
  const r = new SlackReplier({
    web: new SlackWeb(async () => 'xoxb', { fetch: s.f }), store, workspace: 'acme', model, modelId: 'claude-sonnet-5-5', botUserId: BOT,
    spec: { type: 'slack', coordinator: 'coordinator', mentions: (o.mentions ?? ['@devops', '@sre']) as never, ...(o.reply ? { reply: o.reply } : {}), ...(o.perChannel ? { replyChannels: o.perChannel } : {}) },
    channelName: (id) => ({ C_HELP: 'devops-help', C_PAY: 'payments' } as Record<string, string>)[id],
  });
  const ask = (channel = 'C_HELP') => store.addAsk({ workspace: 'acme', channel, thread: root.ts, ts: root.ts, user: 'U_ANNA', groups: ['devops'], text: root.text! }).ask;
  return { store, s, r, ask, prompts };
}

describe('reply modes', () => {
  it('defaults to suggest; per channel by name, #name or id; a DM is never auto', () => {
    const { r } = setup({ perChannel: { '#devops-help': 'auto', C_PAY: 'manual' } });
    expect(r.modeFor('C_HELP')).toBe('auto');
    expect(r.modeFor('C_PAY')).toBe('manual');
    expect(r.modeFor('C_OTHER')).toBe('suggest');
    expect(r.modeFor('C_HELP', true)).toBe('suggest');
  });

  it('manual: nothing drafted', async () => {
    const { r, ask, prompts } = setup({ reply: 'manual' });
    expect(await r.handle(ask())).toEqual({ mode: 'manual' });
    expect(prompts).toHaveLength(0);
  });

  it('suggest: a draft on the card, with the related closed task, sent by a person in one click', async () => {
    const { r, ask, store, s, prompts } = setup();
    const a = ask();
    const h = await r.handle(a);
    expect(h).toMatchObject({ mode: 'suggest', draft: { recommend: 'reply', informational: true, sources: ['thread', 'PLAT-3'] } });
    expect(prompts[0]).toContain('PLAT-3 staging VPN hostname change: Moved the staging VPN');
    expect(prompts[0]).toContain('[U_ANNA] What is the staging VPN hostname?');
    expect(s.posted).toHaveLength(0);
    expect(store.getAsk(a.id)!.draft!.text).toContain('vpn.staging');

    const again = await r.draft(store.getAsk(a.id)!, true);
    expect(again.regenerated).toBe(1);
    expect(prompts[1]).toContain('A person asked for another draft');

    const sent = await r.send(a.id, 'slack:U_DANA', 'vpn.staging.acme.internal (SSO).');
    expect(sent).toMatchObject({ by: 'slack:U_DANA', auto: false, text: 'vpn.staging.acme.internal (SSO).' });
    expect(s.posted[0]).toMatchObject({ method: 'chat.postMessage', args: { channel: 'C_HELP', thread_ts: '1700000000.0001' } });
    expect(store.getAsk(a.id)!.status).toBe('replied');
    await expect(r.send(a.id, 'slack:U_DANA')).rejects.toThrow('is replied');
  });

  it('auto: answers an informational ask once, marked as the bot, naming the group that follows up', async () => {
    const { r, ask, store, s } = setup({ reply: 'auto' });
    const a = ask();
    const h = await r.handle(a);
    expect(h.reply).toMatchObject({ by: 'bot', auto: true });
    expect(s.posted).toHaveLength(1);
    const text = String(s.posted[0]!.args.text);
    expect(text).toContain('vpn.staging.acme.internal');
    expect(text).toContain('Answered automatically by the DevOps operator');
    expect(text).toContain('<!subteam^S_DEVOPS> will follow up');
    expect(store.getAsk(a.id)).toMatchObject({ status: 'replied', reply: { auto: true } });
    expect(store.auditRows(0, 1000).map((x) => x.kind)).toContain('ask.auto-replied');
  });

  it('auto holds back: a ticket, work, low confidence, a team answer, the bot already there, no team groups', async () => {
    const held = async (o: Parameters<typeof setup>[0]) => {
      const w = setup({ reply: 'auto', ...o });
      const h = await w.r.handle(w.ask());
      expect(w.s.posted).toHaveLength(0);
      return h.held!;
    };
    expect(await held({ draft: { recommend: 'ticket', ticket: { title: 'Open VPN for Anna', body: '...' } } })).toContain('a ticket');
    expect(await held({ draft: { informational: false } })).toContain('promise or ask for work');
    expect(await held({ draft: { confidence: 0.6 } })).toContain('below 0.85');
    const root = { user: 'U_ANNA', text: 'vpn?', ts: '1700000000.0001' };
    expect(await held({ thread: [root, { user: 'U_SAM', text: 'looking', ts: '1700000000.0002' }] })).toContain('already answering');
    expect(await held({ thread: [root, { bot_id: 'B1', user: BOT, text: 'hi', ts: '1700000000.0003' }] })).toContain('bot already wrote');
    expect(await held({ mentions: [] })).toContain('auto is off');
  });

  it('auto never answers the same thread twice', async () => {
    const { r, ask, store, s } = setup({ reply: 'auto' });
    const a = ask();
    store.markPosted(`autoreply:acme:${a.channel}:${a.thread}`, 60_000);
    expect((await r.handle(a)).held).toContain('already answered');
    expect(s.posted).toHaveLength(0);
  });

  it('the inbox reviews an auto reply: good, corrected (edits the message), deleted', async () => {
    const { r, ask, store, s } = setup({ reply: 'auto' });
    const a = ask();
    await r.handle(a);
    expect((await r.review(a.id, 'slack:U_DANA', 'corrected', 'vpn-stg.acme.internal')).text).toBe('vpn-stg.acme.internal');
    expect(s.posted[1]).toMatchObject({ method: 'chat.update', args: { text: 'vpn-stg.acme.internal' } });
    await expect(r.review(a.id, 'slack:U_DANA', 'corrected', ' ')).rejects.toThrow('needs the new text');
    expect((await r.review(a.id, 'slack:U_DANA', 'deleted')).review).toMatchObject({ verdict: 'deleted', by: 'slack:U_DANA' });
    expect(s.posted[2]!.method).toBe('chat.delete');
    await expect(r.review(a.id, 'slack:U_DANA', 'good')).rejects.toThrow('was deleted');
    expect(store.getAsk(a.id)!.reply!.review!.verdict).toBe('deleted');
  });
});

describe('Retry step button', () => {
  it('passes the clicker and their groups to retry', async () => {
    const s = fakeSlack([]);
    const groups = new SlackGroups(new SlackWeb(async () => 'xoxb', { fetch: s.f }));
    const seen: unknown[] = [];
    const ops = { approve() {}, async stop() {}, async retry(...a: unknown[]) { seen.push(a); return { state: 'AwaitingApproval' }; } };
    const res = await handleAction({ actions: [{ action_id: 'dop.retry', value: JSON.stringify({ task: 'PLAT-21', step: 'plan' }) }], user: { id: 'U_SAM' } }, ops, groups);
    expect(res).toEqual({ ok: true, text: 'PLAT-21/plan retried: AwaitingApproval' });
    expect(seen[0]).toEqual(['PLAT-21', 'slack:U_SAM', 'plan', ['sre', 'devops']]);
    expect(await handleAction({ actions: [{ action_id: 'dop.retry', value: '{"task":"X","step":"y"}' }], user: { id: 'U_SAM' } }, { approve() {}, async stop() {} }, groups)).toEqual({ ok: false, text: 'retry is not available here' });
  });
});
