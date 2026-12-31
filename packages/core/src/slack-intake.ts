/**
 * Slack intake (SPEC §7.1): channels the bot is in, team group mentions (@devops, @sre, @devopsteam), DMs and mentions
 * of the bot. Each message is routed once (`seen` slack:<channel>:<ts>), in this order:
 *   1. it concerns an open task (its thread, or the ticket key in the text): live context, or `stop` in the thread;
 *   2. a watched group is mentioned, it is a DM or a bot mention: an inbox item "Asked in Slack, no ticket yet", one per
 *      thread;
 *   3. plain code looks for a question, a request, a problem or the words of an open task (slack-filter.ts); only what
 *      it lets through is judged by the model: an ask (an inbox item), "maybe related" to a task, or nothing;
 *   4. anything else is ignored.
 * Steps 1 and 2 never need a model. The operator only listens through its own bot; it never reads as a person.
 */
import type { Ask, StateStore } from '@devops-operator/state';
import type { Intake } from '@devops-operator/resources';
import type { SlackWeb } from './slack.js';
import { sift, type Verdict } from './slack-filter.js';
import { EVENT, isStopReply } from './slack.js';
import type { SlackFile } from './slack-files.js';

export interface SlackMessage {
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  /** Files posted with the message (subtype file_share): kept for its task by slack-files.ts. */
  files?: SlackFile[];
  /** Message metadata: dop's own messages carry its event type (also those a person sent from dop as themselves). */
  metadata?: { event_type?: string };
}

export interface SlackClassifier {
  judge(text: string, related: { key: string; title: string }[]): Promise<Verdict>;
}

/** Messages of watched channels since the last look: all, and those the model read. */
export interface SlackCounts { messages: number; byModel: number }

export type Route =
  | { kind: 'ignored'; why: string }
  | { kind: 'duplicate' }
  | { kind: 'context'; task: string; by: 'thread' | 'key' }
  | { kind: 'stop'; task: string; by: string }
  | { kind: 'maybe'; task: string; score: number }
  | { kind: 'ask'; ask: Ask; created: boolean; why: 'group' | 'dm' | 'bot-mention' | 'classifier' | 'unsorted' };

export interface SlackIntakeOptions {
  web: SlackWeb;
  store: StateStore;
  workspace: string;
  spec: Intake['spec'];
  botUserId: string;
  /** Threads of tasks: carded by this core, or where someone named the task (SlackThreads.taskOfThread). */
  taskOfThread?: (ts: string, channel: string) => string | undefined;
  /** A message names an open task outside any task's thread: its thread becomes the task's, unless the task has one. */
  bindThread?: (task: string, channel: string, thread: string, by: string) => void;
  /** Open tasks, for ticket keys in text and the classifier. */
  openTasks: () => { key: string; title: string }[];
  /** Without it only mentions, DMs and ticket keys count. */
  judge?: SlackClassifier;
  threshold?: number;
  /** Settings → Operators: while this returns false nothing is read (the Intake is off). */
  enabled?: () => boolean;
  /** A message a person sent from dop with their own Slack sign-in, pushed back by Slack: dop's own, not new input. */
  ownPost?: (m: SlackMessage) => boolean;
}

export interface WatchedChannel { id: string; name: string }

export class SlackIntake {
  private channels = new Map<string, string>();
  private groups = new Map<string, string>(); // subteam id -> handle (watched ones only)
  private counts: SlackCounts = { messages: 0, byModel: 0 };
  constructor(private readonly o: SlackIntakeOptions) {}

  /** The counts since the last call, or nothing when no message came. */
  takeCounts(): SlackCounts | undefined {
    const c = this.counts;
    this.counts = { messages: 0, byModel: 0 };
    return c.messages ? c : undefined;
  }

  /** Resolve channels and group handles. Run on start and every hour. */
  async refresh(): Promise<{ channels: WatchedChannel[]; groups: string[]; missingGroups: string[] }> {
    const exclude = new Set((this.o.spec.excludeChannels ?? []).map((c) => c.replace(/^#/, '')));
    const all: WatchedChannel[] = [];
    let cursor: string | undefined;
    do {
      const r = await this.o.web.call<{ channels: { id: string; name: string }[]; response_metadata?: { next_cursor?: string } }>('users.conversations', {
        types: 'public_channel,private_channel', exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}),
      });
      all.push(...r.channels.map((c) => ({ id: c.id, name: c.name })));
      cursor = r.response_metadata?.next_cursor || undefined;
    } while (cursor);
    const wanted = this.o.spec.channels;
    const listed = wanted === 'auto' || wanted === undefined ? undefined : new Set(wanted.map((c) => c.replace(/^#/, '')));
    this.channels = new Map(all.filter((c) => !exclude.has(c.name) && !exclude.has(c.id) && (!listed || listed.has(c.name) || listed.has(c.id))).map((c) => [c.id, c.name]));

    const handles = (this.o.spec.mentions ?? []).map((m) => m.replace(/^@/, ''));
    const missing: string[] = [];
    this.groups = new Map();
    if (handles.length) {
      const r = await this.o.web.call<{ usergroups: { id: string; handle: string }[] }>('usergroups.list', { include_disabled: false });
      for (const h of handles) {
        const g = r.usergroups.find((x) => x.handle === h);
        if (g) this.groups.set(g.id, g.handle);
        else missing.push(h);
      }
    }
    return { channels: [...this.channels].map(([id, name]) => ({ id, name })), groups: [...this.groups.values()], missingGroups: missing };
  }

  /** What the UI shows: the channels it reads. */
  watched(): WatchedChannel[] {
    return [...this.channels].map(([id, name]) => ({ id, name }));
  }

  async route(m: SlackMessage): Promise<Route> {
    if (this.o.enabled && !this.o.enabled()) return { kind: 'ignored', why: 'the Slack intake is off' };
    if (m.subtype && m.subtype !== 'thread_broadcast' && m.subtype !== 'file_share') return { kind: 'ignored', why: `subtype ${m.subtype}` };
    if (m.bot_id || !m.user || m.user === this.o.botUserId) return { kind: 'ignored', why: 'from a bot' };
    // sent from dop under a person's own name (My sign-ins): its metadata, or the post dop is making right now
    // (the expected post is taken either way: it is this message)
    const expected = this.o.ownPost?.(m) ?? false;
    if (m.metadata?.event_type === EVENT || expected) { this.o.store.markSeen('slack', `${m.channel}:${m.ts}`); return { kind: 'ignored', why: 'sent from dop' }; }
    // a file posted with the message is named in its text (the task's model reads it): the file itself is slack-files.ts's
    const names = (m.files ?? []).filter((f) => f?.id && f.mode !== 'tombstone').map((f) => f.name || f.title || f.id);
    const text = [m.text ?? '', names.length ? `[files: ${names.join(', ')}]` : ''].filter(Boolean).join('\n');
    const dm = m.channel_type === 'im';
    if (!dm && !this.channels.has(m.channel)) return { kind: 'ignored', why: 'not a watched channel' };
    if (!this.o.store.markSeen('slack', `${m.channel}:${m.ts}`)) return { kind: 'duplicate' };
    this.counts.messages++;

    // 1. an open task: its thread, or its key in the text
    const thread = m.thread_ts ?? m.ts;
    const viaThread = m.thread_ts ? this.o.taskOfThread?.(m.thread_ts, m.channel) : undefined;
    const open = this.o.openTasks();
    const viaKey = viaThread ? undefined : open.find((t) => new RegExp(`(^|[^A-Z0-9-])${t.key}(?![0-9])`).test(text))?.key;
    const task = viaThread ?? viaKey;
    if (task) {
      if (viaThread && isStopReply(text)) return { kind: 'stop', task, by: `slack:${m.user}` };
      this.o.store.audit({ task, actor: `slack:${m.user}`, kind: 'slack.context', data: { channel: m.channel, ts: m.ts, thread, text: text.slice(0, 2000) } });
      // the conversation the task came up in is its thread from now on: later replies there need no key
      if (viaKey && !this.o.taskOfThread?.(thread, m.channel)) this.o.bindThread?.(viaKey, m.channel, thread, `slack:${m.user}`);
      return { kind: 'context', task, by: viaThread ? 'thread' : 'key' };
    }

    // 2. the team is asked by name
    const groups = [...text.matchAll(/<!subteam\^([^|>]+)(?:\|[^>]*)?>/g)].map((x) => this.groups.get(x[1]!)).filter((h): h is string => !!h);
    let why: Extract<Route, { kind: 'ask' }>['why'] | undefined = groups.length ? 'group' : dm ? 'dm' : text.includes(`<@${this.o.botUserId}>`) ? 'bot-mention' : undefined;

    // 3. code first, then the model for what is left
    if (!why) {
      const mode = this.o.spec.sort ?? 'words';
      if (!this.o.judge || mode === 'mentions') return { kind: 'ignored', why: 'nobody of the team is mentioned' };
      const s = sift(text, { open, inThread: !!m.thread_ts && m.thread_ts !== m.ts, ...(this.o.spec.keywords ? { keywords: this.o.spec.keywords } : {}) });
      if (s.to === 'drop') return { kind: 'ignored', why: s.why };
      this.counts.byModel++;
      const v = await this.o.judge.judge(text, s.related);
      if (v.kind === 'none') return { kind: 'ignored', why: 'not for the team' };
      if (v.kind === 'task' && v.score >= (this.o.threshold ?? 0.8)) return { kind: 'maybe', task: v.task, score: v.score };
      // not sure which ticket, or not judged at all: a person looks, so that it does not get lost
      why = v.kind === 'unsorted' ? 'unsorted' : 'classifier';
    }
    const link = await this.o.web.call<{ permalink: string }>('chat.getPermalink', { channel: m.channel, message_ts: m.ts }).then((r) => r.permalink, () => undefined);
    const { ask, created } = this.o.store.addAsk({
      workspace: this.o.workspace, channel: m.channel, thread, ts: m.ts, user: m.user, groups: [...new Set(groups)], text: text.slice(0, 4000), ...(link ? { link } : {}),
    });
    return { kind: 'ask', ask, created, why };
  }
}
