/**
 * Slack intake (SPEC §7.1): channels the bot is in, team group mentions (@devops, @sre, @devopsteam), DMs and mentions
 * of the bot. Each message is routed once (`seen` slack:<channel>:<ts>), in this order:
 *   1. it concerns an open task (its thread, or the ticket key in the text): live context, or `stop` in the thread;
 *   2. the classifier matches it to an open task: "maybe related", nothing happens until a person confirms;
 *   3. a watched group is mentioned, it is a DM or a bot mention, or the classifier calls it an ask in a watched channel:
 *      an inbox item "Asked in Slack, no ticket yet", one per thread;
 *   4. anything else is ignored.
 * Steps 1 and 3 by mention need no model. The operator only listens through its own bot; it never reads as a person.
 */
import type { Ask, StateStore } from '@devops-operator/state';
import type { Intake } from '@devops-operator/resources';
import type { SlackWeb } from './slack.js';
import { isStopReply } from './slack.js';

export interface SlackMessage {
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
}

export interface SlackClassifier {
  /** Is this message about one of these open tasks? */
  match?(text: string, tasks: { key: string; title: string }[]): Promise<{ task: string; score: number } | undefined>;
  /** Is this a question or request for the team? */
  isAsk?(text: string): Promise<boolean>;
}

export type Route =
  | { kind: 'ignored'; why: string }
  | { kind: 'duplicate' }
  | { kind: 'context'; task: string; by: 'thread' | 'key' }
  | { kind: 'stop'; task: string; by: string }
  | { kind: 'maybe'; task: string; score: number }
  | { kind: 'ask'; ask: Ask; created: boolean; why: 'group' | 'dm' | 'bot-mention' | 'classifier' };

export interface SlackIntakeOptions {
  web: SlackWeb;
  store: StateStore;
  workspace: string;
  spec: Intake['spec'];
  botUserId: string;
  /** Threads of tasks this core posted (SlackThreads.taskOfThread). */
  taskOfThread?: (ts: string) => string | undefined;
  /** Open tasks, for ticket keys in text and the classifier. */
  openTasks: () => { key: string; title: string }[];
  classifier?: SlackClassifier;
  threshold?: number;
  /** Settings → Operators: while this returns false nothing is read (the Intake is off). */
  enabled?: () => boolean;
}

export interface WatchedChannel { id: string; name: string }

export class SlackIntake {
  private channels = new Map<string, string>();
  private groups = new Map<string, string>(); // subteam id -> handle (watched ones only)
  constructor(private readonly o: SlackIntakeOptions) {}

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
    if (m.subtype && m.subtype !== 'thread_broadcast') return { kind: 'ignored', why: `subtype ${m.subtype}` };
    if (m.bot_id || !m.user || m.user === this.o.botUserId) return { kind: 'ignored', why: 'from a bot' };
    const text = m.text ?? '';
    const dm = m.channel_type === 'im';
    if (!dm && !this.channels.has(m.channel)) return { kind: 'ignored', why: 'not a watched channel' };
    if (!this.o.store.markSeen('slack', `${m.channel}:${m.ts}`)) return { kind: 'duplicate' };

    // 1. an open task: its thread, or its key in the text
    const thread = m.thread_ts ?? m.ts;
    const viaThread = m.thread_ts ? this.o.taskOfThread?.(m.thread_ts) : undefined;
    const open = this.o.openTasks();
    const viaKey = viaThread ? undefined : open.find((t) => new RegExp(`(^|[^A-Z0-9-])${t.key}(?![0-9])`).test(text))?.key;
    const task = viaThread ?? viaKey;
    if (task) {
      if (viaThread && isStopReply(text)) return { kind: 'stop', task, by: `slack:${m.user}` };
      this.o.store.audit({ task, actor: `slack:${m.user}`, kind: 'slack.context', data: { channel: m.channel, ts: m.ts, thread, text: text.slice(0, 2000) } });
      return { kind: 'context', task, by: viaThread ? 'thread' : 'key' };
    }

    // 2. maybe related, for a person to confirm
    const matched = this.o.classifier?.match && open.length ? await this.o.classifier.match(text, open) : undefined;
    if (matched && matched.score >= (this.o.threshold ?? 0.8) && open.some((t) => t.key === matched.task)) return { kind: 'maybe', task: matched.task, score: matched.score };

    // 3. an ask for the team
    const groups = [...text.matchAll(/<!subteam\^([^|>]+)(?:\|[^>]*)?>/g)].map((x) => this.groups.get(x[1]!)).filter((h): h is string => !!h);
    const botMention = text.includes(`<@${this.o.botUserId}>`);
    const why = groups.length ? 'group' : dm ? 'dm' : botMention ? 'bot-mention' : this.o.classifier?.isAsk && (await this.o.classifier.isAsk(text)) ? 'classifier' : undefined;
    if (!why) return { kind: 'ignored', why: 'not for the team' };
    const link = await this.o.web.call<{ permalink: string }>('chat.getPermalink', { channel: m.channel, message_ts: m.ts }).then((r) => r.permalink, () => undefined);
    const { ask, created } = this.o.store.addAsk({
      workspace: this.o.workspace, channel: m.channel, thread, ts: m.ts, user: m.user, groups: [...new Set(groups)], text: text.slice(0, 4000), ...(link ? { link } : {}),
    });
    return { kind: 'ask', ask, created, why };
  }
}
