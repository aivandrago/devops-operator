import { describe, expect, it } from 'vitest';
import { SqliteStateStore } from '@devops-operator/state';
import { SlackIntake, SlackWeb, type SlackClassifier, type SlackFetch, type SlackMessage } from '../src/index.js';

const BOT = 'U_BOT';

function fakeSlack() {
  const calls: string[] = [];
  const f: SlackFetch = async (url, init) => {
    const method = url.split('/').pop()!;
    const args = JSON.parse(init.body) as Record<string, unknown>;
    calls.push(method);
    const ok = (j: Record<string, unknown>) => ({ status: 200, headers: { get: () => null }, json: async () => ({ ok: true, ...j }) });
    switch (method) {
      case 'users.conversations':
        return args.cursor
          ? ok({ channels: [{ id: 'C_RANDOM', name: 'random' }, { id: 'C_INFRA', name: 'infra' }] })
          : ok({ channels: [{ id: 'C_PAY', name: 'payments' }, { id: 'C_DEVOPS', name: 'devops' }], response_metadata: { next_cursor: 'p2' } });
      case 'usergroups.list': return ok({ usergroups: [{ id: 'S_SRE', handle: 'sre' }, { id: 'S_DEVOPS', handle: 'devops' }, { id: 'S_DESIGN', handle: 'design' }] });
      case 'chat.getPermalink': return ok({ permalink: `https://acme.slack.com/archives/${args.channel}/p${String(args.message_ts).replace('.', '')}` });
      default: return { status: 200, headers: { get: () => null }, json: async () => ({ ok: false, error: 'unknown_method' }) };
    }
  };
  return { f, calls };
}

function setup(over: { channels?: 'auto' | string[]; classifier?: SlackClassifier } = {}) {
  const s = fakeSlack();
  const store = new SqliteStateStore(':memory:');
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 'bump terraform', state: 'Executing' });
  const intake = new SlackIntake({
    web: new SlackWeb(async () => 'xoxb', { fetch: s.f }), store, workspace: 'acme', botUserId: BOT,
    spec: { type: 'slack', mode: 'socket', channels: over.channels ?? 'auto', excludeChannels: ['#random'], mentions: ['@devops', '@sre', '@devopsteam'], coordinator: 'coordinator' },
    taskOfThread: (ts) => (ts === '1700000000.0001' ? 'PLAT-1' : undefined),
    openTasks: () => store.listTasks({ states: ['Executing'] }).map((t) => ({ key: t.key, title: t.title })),
    ...(over.classifier ? { judge: over.classifier } : {}),
  });
  return { s, store, intake };
}
const msg = (m: Partial<SlackMessage>): SlackMessage => ({ channel: 'C_PAY', user: 'U_ANNA', ts: `17000001${Math.floor(Math.random() * 1e6)}.0001`, text: '', ...m });

describe('Slack intake', () => {
  it('auto = every channel the bot is in, minus excluded; group handles resolved, a missing one reported', async () => {
    const { intake } = setup();
    const r = await intake.refresh();
    expect(r.channels.map((c) => c.name)).toEqual(['payments', 'devops', 'infra']);
    expect(r.groups).toEqual(['devops', 'sre']);
    expect(r.missingGroups).toEqual(['devopsteam']);
    const listed = setup({ channels: ['#devops', 'C_INFRA', '#random'] });
    expect((await listed.intake.refresh()).channels.map((c) => c.name)).toEqual(['devops', 'infra']); // excluded wins
  });

  it('a group mention becomes one ask per thread, with the group, the asker and a link; no model needed', async () => {
    const { intake, store } = setup();
    await intake.refresh();
    const root = msg({ ts: '1700000100.0001', text: '<!subteam^S_SRE|@sre> can someone look at 502s on checkout?' });
    const r = await intake.route(root);
    expect(r).toMatchObject({ kind: 'ask', created: true, why: 'group', ask: { channel: 'C_PAY', thread: '1700000100.0001', user: 'U_ANNA', groups: ['sre'], link: 'https://acme.slack.com/archives/C_PAY/p17000001000001' } });
    expect(await intake.route(root)).toEqual({ kind: 'duplicate' }); // Socket Mode redelivery
    const again = await intake.route(msg({ ts: '1700000101.0001', thread_ts: '1700000100.0001', user: 'U_BOB', text: '<!subteam^S_SRE> still 502' }));
    expect(again).toMatchObject({ kind: 'ask', created: false, ask: { messages: 2 } });
    expect(store.listAsks({ status: 'open' })).toHaveLength(1);
  });

  it('a mention of an unwatched group, an excluded channel, a bot or an edit is ignored', async () => {
    const { intake, store } = setup();
    await intake.refresh();
    expect(await intake.route(msg({ text: '<!subteam^S_DESIGN> new icons?' }))).toMatchObject({ kind: 'ignored', why: 'nobody of the team is mentioned' });
    expect(await intake.route(msg({ channel: 'C_RANDOM', text: '<!subteam^S_SRE> lunch?' }))).toMatchObject({ kind: 'ignored', why: 'not a watched channel' });
    expect(await intake.route(msg({ user: BOT, text: '<!subteam^S_SRE>' }))).toMatchObject({ kind: 'ignored', why: 'from a bot' });
    expect(await intake.route(msg({ subtype: 'message_changed', text: '<!subteam^S_SRE>' }))).toMatchObject({ kind: 'ignored' });
    expect(store.listAsks()).toEqual([]);
  });

  it('DMs and bot mentions always count', async () => {
    const { intake } = setup();
    await intake.refresh();
    expect(await intake.route(msg({ channel: 'D_ANNA', channel_type: 'im', text: 'can you check the VPN?' }))).toMatchObject({ kind: 'ask', why: 'dm' });
    expect(await intake.route(msg({ channel: 'C_DEVOPS', text: `<@${BOT}> rotate the staging cert?` }))).toMatchObject({ kind: 'ask', why: 'bot-mention' });
  });

  it('a task thread or a ticket key goes to the task as context; stop in the thread stops it; PLAT-12 is not PLAT-1', async () => {
    const { intake, store } = setup();
    await intake.refresh();
    expect(await intake.route(msg({ thread_ts: '1700000000.0001', text: 'the plan looks fine <!subteam^S_SRE>' }))).toEqual({ kind: 'context', task: 'PLAT-1', by: 'thread' });
    expect(await intake.route(msg({ channel: 'C_DEVOPS', text: 'how is PLAT-1 going?' }))).toEqual({ kind: 'context', task: 'PLAT-1', by: 'key' });
    expect(await intake.route(msg({ channel: 'C_DEVOPS', text: 'and PLAT-12?' }))).toMatchObject({ kind: 'ignored' });
    expect(await intake.route(msg({ thread_ts: '1700000000.0001', user: 'U_LEAD', text: 'stop' }))).toEqual({ kind: 'stop', task: 'PLAT-1', by: 'slack:U_LEAD' });
    expect(store.exportAudit().match(/"kind":"slack.context"/g)).toHaveLength(2);
    expect(store.listAsks()).toEqual([]); // a mention inside a task thread is context, not a new ask
  });

  it('what code lets through goes to the model: an ask, maybe a ticket, or nothing; an unsure or failed answer goes to a person', async () => {
    const asked: string[] = [];
    const { intake, store } = setup({
      classifier: {
        judge: async (text, related) => {
          asked.push(text);
          if (text.includes('terraform')) return { kind: 'task', task: related[0]!.key, score: text.includes('prod') ? 0.5 : 0.9 };
          return text.includes('lunch') ? { kind: 'none' } : text.includes('DNS') ? { kind: 'ask' } : { kind: 'unsorted', why: 'the model did not answer' };
        },
      },
    });
    await intake.refresh();
    expect(await intake.route(msg({ text: 'is the terraform bump done' }))).toEqual({ kind: 'maybe', task: 'PLAT-1', score: 0.9 });
    expect(await intake.route(msg({ text: 'terraform bump on prod?' }))).toMatchObject({ kind: 'ask', why: 'classifier' });
    expect(await intake.route(msg({ text: 'who owns the payments DNS?' }))).toMatchObject({ kind: 'ask', why: 'classifier', ask: { groups: [] } });
    expect(await intake.route(msg({ text: 'lunch at one?' }))).toMatchObject({ kind: 'ignored' });
    expect(await intake.route(msg({ text: 'deploys are broken' }))).toMatchObject({ kind: 'ask', why: 'unsorted' });
    expect(await intake.route(msg({ text: 'the release went out, great work' }))).toMatchObject({ kind: 'ignored', why: 'no question, request or problem' });
    expect(await intake.route(msg({ text: '<!subteam^S_SRE> please look at terraform' }))).toMatchObject({ kind: 'ask', why: 'group' }); // by name: no model
    expect(asked).toHaveLength(5);
    expect(intake.takeCounts()).toEqual({ messages: 7, byModel: 5 });
    expect(intake.takeCounts()).toBeUndefined();
    expect(store.listAsks()).toHaveLength(4);
  });
});
