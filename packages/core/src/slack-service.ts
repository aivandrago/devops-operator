/**
 * Slack for one profile: for every Slack Intake that is on and has its connection, one Socket Mode connection that
 * reads messages into inbox cards. Looked at again every half minute, so a connection entered in the dashboard starts
 * by itself and a switched-off Intake stops. Listening costs no tokens: Slack pushes, nothing is polled.
 */
import type { Intake } from '@devops-operator/resources';
import type { Ask, StateStore } from '@devops-operator/state';
import type { ModelPort } from './model.js';
import { SlackError, SlackGroups, SlackThreads, SlackWeb, SocketMode, ThreadBook, handleAction, type ApprovalPort, type Envelope, type SlackFetch, type TaskCard, type WsFactory } from './slack.js';
import { SigninError, type PersonCredential } from './person-signins.js';
import { SlackIntake, type SlackMessage } from './slack-intake.js';
import { SlackReplier } from './slack-reply.js';
import { SlackJudge, type OpenTask } from './slack-filter.js';
import { recordUsage } from './usage.js';
import type { PollerSink } from './pollers.js';
import { SlackFiles, type SlackDownload, type SlackFile } from './slack-files.js';
import type { TicketMedia } from './ticket-media.js';

export interface SlackLogin {
  name: string;
  spec: Intake['spec'];
  /** Changes when the stored credential is replaced: the connection is opened again. */
  version: string;
  enabled: () => boolean;
  /** Why it does not read now, for the Pollers page. */
  off?: () => string | undefined;
  /** Its settings in the dashboard. */
  settings?: string;
  tokens: () => Promise<{ botToken: string; appToken: string }>;
}

export interface SlackServiceOptions {
  store: StateStore;
  workspace: string;
  logins: () => SlackLogin[];
  model: ModelPort;
  /** The model id of a ModelConfig by name; without one, the small model for sorting and the profile's own for replies. */
  modelId: (use: 'sort' | 'reply', config?: string) => string;
  openTasks: () => OpenTask[];
  /** False in dry-run: nothing is posted to Slack, not even by a click. */
  writes: () => boolean;
  /** Why no model may be called now (the daily budget). */
  blocked?: () => string | undefined;
  log?: (s: string) => void;
  fetch?: SlackFetch;
  ws?: WsFactory;
  waitMs?: number;
  /** The Pollers page: one component per Slack intake; code sorts first, the small model reads what is left. */
  pollers?: PollerSink;
  /** The buttons of a task's thread (Approve, Reject, Stop task, Retry step) and `stop` typed in it. */
  ops?: ApprovalPort;
  /** The task files' cache (ticket-media.ts): files posted in a task's thread are kept there; without it they are not read. */
  media?: TicketMedia;
  /** How a file's bytes are fetched (tests). */
  download?: SlackDownload;
}

/** A task's Slack thread as the loop and the outbox use it (SPEC §7.1): whichever connected bot holds the thread. */
export interface TaskThreadPort {
  covers(task: string): boolean;
  /** Why nothing can be posted to the task's thread now, or undefined. */
  blocked(task: string): string | undefined;
  reply: SlackThreads['reply'];
  /** A reply under a person's own name (their sign-in, on their own Send); `ts` of the message, kept as dop's own. */
  replyAs?(card: TaskCard, once: string, text: string, as: PersonCredential): Promise<{ status: 'posted' | 'already'; ts?: string }>;
  askApproval: SlackThreads['askApproval'];
}

/** Slack's answers that mean the person's token no longer works. */
const DEAD_TOKEN = new Set(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'no_permission', 'missing_scope']);

interface Running { name: string; version: string; web: SlackWeb; socket: SocketMode; intake: SlackIntake; replier: SlackReplier; judge: SlackJudge; threads: SlackThreads; groups: SlackGroups; files?: SlackFiles; cards?: string; refreshed: number }

/** A message event as far as deleted files go. */
type FileEvent = SlackMessage & { type?: string; file_id?: string; message?: { files?: SlackFile[] }; previous_message?: { files?: SlackFile[] } };

export class SlackService {
  private readonly on = new Map<string, Running>();
  private readonly failed = new Map<string, { why: string; until: number; version: string }>();
  private readonly work = new Set<Promise<void>>();
  /** Which thread is which task's, kept in the audit (survives a restart). */
  readonly book: ThreadBook;
  /** One look at a task's files at a time, across connections (slack-files.ts). */
  private readonly fileQueue = new Map<string, Promise<unknown>>();
  /**
   * Replies a person is sending from dop as themselves right now (`channel thread user` → until when): Slack pushes the
   * message back, often before its post has answered, and it must not be heard as their new input.
   */
  private readonly posting = new Map<string, number[]>();
  constructor(private readonly o: SlackServiceOptions) { this.book = new ThreadBook(o.store); }

  private log(s: string): void { this.o.log?.(s); }

  /** Start, stop and refresh connections until the signal aborts. */
  async run(signal: AbortSignal, everyMs = 30_000): Promise<void> {
    while (!signal.aborted) {
      await this.tick();
      await new Promise<void>((r) => {
        if (signal.aborted) return r();
        const end = () => { clearTimeout(t); signal.removeEventListener('abort', end); r(); };
        const t = setTimeout(end, everyMs);
        signal.addEventListener('abort', end);
      });
    }
    await this.close();
  }

  async tick(): Promise<void> {
    const logins = this.o.logins();
    this.o.pollers?.replaceGroup('slack', logins.map((l) => ({
      id: `slack:${l.name}`, name: `Slack intake ${l.name}`, service: 'Slack', kind: 'filter' as const, unit: 'message', every: 'pushed by Slack (Socket Mode); channels listed again every hour',
      perItem: 'message' as const, usage: 'slack-sort', ...(l.settings ? { link: { href: l.settings, label: `Intake ${l.name}` } } : {}),
      does: 'Slack pushes every message of the channels the bot is in. Code routes what it can by itself: replies in a ticket\'s thread, ticket keys, mentions of the bot, chatter. Only the rest is sorted by the small model, ten messages at a time, into "for the team" or not.',
      saves: 'Most messages never reach a model, and the ones that do go to the small model in batches instead of one full agent turn each.',
      calls: [
        { method: 'POST', path: 'apps.connections.open', note: 'once, for the Socket Mode WebSocket' },
        { method: 'WebSocket', path: 'events_api: message', note: 'pushed by Slack, nothing is polled' },
        { method: 'POST', path: 'users.conversations', note: 'the channels it is in, every hour' },
      ],
      state: () => {
        const why = l.off?.() ?? (l.enabled() ? undefined : 'off');
        if (why) return { on: false, why };
        const bad = this.failed.get(l.name);
        return bad ? { on: true, why: `not connected: ${bad.why}` } : this.on.has(l.name) ? { on: true, why: `reads ${this.on.get(l.name)!.intake.watched().length} channel(s)` } : { on: true, why: 'connecting' };
      },
    })));
    const want = new Map(logins.filter((l) => l.enabled()).map((l) => [l.name, l]));
    for (const [name, r] of this.on) if (want.get(name)?.version !== r.version) { await this.drop(name); this.log(`slack ${name}: disconnected`); }
    for (const [name, l] of want) {
      const r = this.on.get(name);
      const bad = this.failed.get(name);
      try {
        if (r) { if (Date.now() - r.refreshed > 3_600_000) { r.refreshed = Date.now(); await r.intake.refresh(); } } else if (!bad || bad.version !== l.version || bad.until < Date.now()) await this.connect(l);
        this.failed.delete(name);
      } catch (e) {
        const why = (e as Error).message;
        if (bad?.why !== why) { this.log(`slack ${name}: ${why}`); this.o.pollers?.report(`slack:${name}`, { ok: false, error: why }); }
        this.failed.set(name, { why, until: Date.now() + 300_000, version: l.version });
      }
      const run = this.on.get(name);
      const c = run?.intake.takeCounts();
      if (c) this.o.store.audit({ actor: 'core', kind: 'slack.sorted', data: { intake: name, ...c } });
      // Slack pushes: a run here is a look at the connection, with the messages that came since the last one
      if (run) this.o.pollers?.report(`slack:${name}`, { ok: true, read: c?.messages ?? 0, byModel: c?.byModel ?? 0, byCode: c ? c.messages - c.byModel : 0 });
    }
  }

  private async connect(l: SlackLogin): Promise<void> {
    const t = await l.tokens();
    const http = this.o.fetch ? { fetch: this.o.fetch } : {};
    const web = new SlackWeb(async () => t.botToken, http);
    const me = await web.call<{ user_id: string }>('auth.test');
    const { store, workspace, model } = this.o;
    const judge = new SlackJudge({
      model, modelId: () => this.o.modelId('sort', l.spec.classifier), used: (u) => recordUsage(store, u, 'slack-sort'), log: (s) => this.log(s),
      ...(this.o.blocked ? { blocked: this.o.blocked } : {}), ...(this.o.waitMs !== undefined ? { waitMs: this.o.waitMs } : {}),
    });
    // the files of a task's thread: the bot's own token, the one cache of the task's files
    const files = this.o.media ? new SlackFiles({ web, token: async () => t.botToken, media: this.o.media, store, botUserId: me.user_id, queue: this.fileQueue, log: (s) => this.log(s), ...(this.o.download ? { download: this.o.download } : {}) }) : undefined;
    // a task's thread: where someone named it, or its card in spec.taskThreads (resolved to the channel's id below)
    let threads = new SlackThreads(web, undefined, store, this.book, l.name);
    const intake = new SlackIntake({
      web, store, workspace, spec: l.spec, botUserId: me.user_id, openTasks: this.o.openTasks, enabled: l.enabled, judge,
      taskOfThread: (ts, channel) => threads.taskOfThread(ts, channel),
      ownPost: (m) => this.takePosting(m.channel, m.thread_ts, m.user),
      bindThread: (task, channel, thread, by) => {
        if (!this.book.bind(task, { channel, ts: thread, intake: l.name }, by, 'key')) return;
        this.log(`slack ${l.name}: ${task} is discussed in a thread of ${channel}; its messages go there`);
        // the message that started the thread, and the replies before the task was named, may carry files
        if (files) this.track(files.readThread(task, channel, thread).then(() => undefined), `${task}: files of its thread`);
      },
    });
    const replier = new SlackReplier({
      web, store, workspace, spec: l.spec, model, modelId: this.o.modelId('reply', l.spec.replyModel), botUserId: me.user_id, writes: this.o.writes,
      channelName: (id) => intake.watched().find((c) => c.id === id)?.name, ...(this.o.blocked ? { blocked: this.o.blocked } : {}),
    });
    const r = await intake.refresh();
    const want = l.spec.taskThreads?.replace(/^#/, '');
    const cards = want ? r.channels.find((c) => c.name === want || c.id === want)?.id ?? want : undefined;
    if (cards) threads = new SlackThreads(web, cards, store, this.book, l.name);
    const groups = new SlackGroups(web);
    const socket = new SocketMode(new SlackWeb(async () => t.appToken, http), async (e) => {
      const p = e.type === 'interactive' ? this.action(e, web, groups) : this.message(e, intake, replier, files);
      this.work.add(p);
      try { await p; } finally { this.work.delete(p); }
    }, { onError: (e) => this.log(`slack ${l.name}: ${e.message}`), ...(this.o.ws ? { ws: this.o.ws } : {}) });
    await socket.start();
    this.on.set(l.name, { name: l.name, version: l.version, web, socket, intake, replier, judge, threads, groups, ...(files ? { files } : {}), ...(cards ? { cards } : {}), refreshed: Date.now() });
    this.log(`slack ${l.name}: reads ${r.channels.length} channel(s)${r.missingGroups.length ? `; no such group: ${r.missingGroups.join(', ')}` : ''}`);
    // after a start: the threads of the open tasks are read again, for files posted or deleted while dop was away
    if (files) this.track(this.resync(l.name, files), `slack ${l.name}: files of task threads`);
  }

  /** Background work the service waits for when a connection drops. */
  private track(p: Promise<void>, what: string): void {
    const q = p.catch((e: Error) => this.log(`${what}: ${e.message}`));
    this.work.add(q);
    void q.finally(() => this.work.delete(q));
  }

  /** Every open task whose thread this connection holds, one after the other. */
  private async resync(name: string, files: SlackFiles): Promise<void> {
    for (const t of this.o.openTasks()) {
      const b = this.book.of(t.key);
      if (!b || (b.intake && b.intake !== name)) continue;
      if (!this.on.has(name)) return;
      try { await files.readThread(t.key, b.channel, b.ts); } catch (e) { this.log(`slack ${name}: ${t.key}: files of its thread: ${(e as Error).message}`); }
    }
  }

  /** Every look at files started so far has ended (tests). */
  async filesIdle(): Promise<void> {
    while (this.work.size) await Promise.allSettled([...this.work]);
  }

  private async message(e: Envelope, intake: SlackIntake, replier: SlackReplier, files?: SlackFiles): Promise<void> {
    const ev = (e.payload as { event?: FileEvent } | undefined)?.event;
    if (e.type !== 'events_api' || !ev) return;
    // a file deleted in Slack: marked deleted on the tasks that kept it (the event needs files:read and its subscription)
    if (ev.type === 'file_deleted') { if (files && ev.file_id) this.gone(files, [ev.file_id]); return; }
    if (ev.type !== 'message') return;
    if (ev.subtype === 'message_deleted') { if (files) this.gone(files, (ev.previous_message?.files ?? []).map((f) => f.id)); return; }
    if (ev.subtype === 'message_changed') { if (files) this.gone(files, (ev.message?.files ?? []).filter((f) => f.mode === 'tombstone').map((f) => f.id)); return; }
    const r = await intake.route(ev);
    if (r.kind === 'context' && files && ev.files?.length) await files.fromMessage(r.task, ev).catch((err: Error) => this.log(`slack: ${r.task}: files: ${err.message}`));
    if (r.kind === 'stop') {
      // `stop` in a task's thread: as the Stop task button; nobody but a person types in a thread
      if (!this.o.ops) return;
      try { await this.o.ops.stop(r.task, r.by, 'stop typed in its Slack thread'); this.log(`${r.task} stopped from its Slack thread by ${r.by}`); } catch (err) { this.log(`slack: stop ${r.task}: ${(err as Error).message}`); }
      return;
    }
    if (r.kind === 'maybe') this.o.store.audit({ task: r.task, actor: `slack:${ev.user}`, kind: 'slack.maybe', data: { channel: ev.channel, ts: ev.ts, score: r.score, text: (ev.text ?? '').slice(0, 500) } });
    // no draft for a message the model could not even sort: it is away or over budget; a person can ask for one
    if (r.kind === 'ask' && r.created && r.why !== 'unsorted') await replier.handle(r.ask, { dm: ev.channel_type === 'im' });
  }

  private gone(files: SlackFiles, ids: string[]): void {
    for (const id of ids) for (const task of files.gone(id)) this.log(`slack: ${task}: file ${id} was deleted in Slack`);
  }

  /** A button in a task's thread: Approve, Reject, Stop task, Retry step; the clicker alone sees what came of it. */
  private async action(e: Envelope, web: SlackWeb, groups: SlackGroups): Promise<void> {
    const p = e.payload as { type?: string; actions?: { action_id: string; value?: string }[]; user?: { id: string }; channel?: { id: string } } | undefined;
    if (p?.type !== 'block_actions' || !p.actions || !p.user || !this.o.ops) return;
    const out = await handleAction({ actions: p.actions, user: p.user }, this.o.ops, groups);
    if (!out) return;
    this.o.store.audit({ actor: `slack:${p.user.id}`, kind: 'slack.action', data: { action: p.actions[0]?.action_id, ok: out.ok, text: out.text.slice(0, 300) } });
    if (!p.channel || !this.o.writes()) return;
    await web.call('chat.postEphemeral', { channel: p.channel.id, user: p.user.id, text: out.ok ? out.text : `Not done: ${out.text}` }).catch((err: Error) => this.log(`slack: ephemeral: ${err.message}`));
  }

  /** The task threads, while a Slack bot is connected; undefined while none is. */
  threads(): { threads: TaskThreadPort } | undefined {
    return this.on.size ? { threads: this.port } : undefined;
  }

  /** The connection that holds the task's thread: the one it was bound with, else the one that cards new tasks. */
  private holder(task: string): Running | undefined {
    const all = [...this.on.values()];
    const b = this.book.of(task);
    if (b) return (b.intake ? this.on.get(b.intake) : undefined) ?? all.find((r) => r.intake.watched().some((c) => c.id === b.channel)) ?? (all.length === 1 ? all[0] : undefined);
    return all.find((r) => r.cards);
  }

  private readonly port: TaskThreadPort = {
    covers: (task) => !!this.holder(task)?.threads.covers(task),
    blocked: (task) => {
      if (!this.on.size) return 'Slack is not connected';
      if (!this.o.writes()) return 'this profile is in dry-run: nothing is posted to Slack';
      return this.holder(task) ? undefined : `${task} has no Slack thread: it gets one when someone names it in Slack, or set taskThreads on the Slack intake`;
    },
    reply: async (card: TaskCard, once: string, text: string, blocks?: unknown[]) => this.held(card.key).threads.reply(card, once, text, blocks),
    replyAs: async (card: TaskCard, once: string, text: string, as: PersonCredential) => {
      const r = this.held(card.key);
      const web = new SlackWeb(() => as.token(), this.o.fetch ? { fetch: this.o.fetch } : {});
      try {
        const out = await r.threads.replyAs(card, once, text, web, (channel, thread) => this.expectPosting(channel, thread, as.accountId));
        // its ts is known now: a push that comes later is a duplicate of a message already seen
        if (out.ts) this.o.store.markSeen('slack', `${out.channel}:${out.ts}`);
        return out;
      } catch (e) {
        if (e instanceof SigninError) throw e;
        if (e instanceof SlackError && DEAD_TOKEN.has(e.code)) throw as.refused(`Slack answered ${e.code}`);
        if (e instanceof SlackError && /not_in_channel|channel_not_found|restricted_action|is_archived/.test(e.code)) throw new SigninError('slack', 'refused', `Slack did not let your account post in that thread (${e.code}): join the channel, or send as dop instead`);
        throw e;
      }
    },
    // the team's own control, no message to anyone; in dry-run it waits in the dashboard as every approval does
    askApproval: async (card, a) => (this.o.writes() ? this.held(card.key).threads.askApproval(card, a) : 'already'),
  };

  /** A person's reply is about to be posted in this thread: its push-back is dop's own (for a minute, once). */
  private expectPosting(channel: string, thread: string, user: string): void {
    const k = `${channel} ${thread} ${user}`;
    const now = Date.now();
    this.posting.set(k, [...(this.posting.get(k) ?? []).filter((t) => t > now), now + 60_000]);
  }

  /** Is this message the push-back of a reply a person just sent from dop? Each expected post is taken once. */
  private takePosting(channel: string, thread: string | undefined, user: string | undefined): boolean {
    if (!thread || !user) return false;
    const k = `${channel} ${thread} ${user}`;
    const now = Date.now();
    const left = (this.posting.get(k) ?? []).filter((t) => t > now);
    if (!left.length) { this.posting.delete(k); return false; }
    left.shift();
    if (left.length) this.posting.set(k, left); else this.posting.delete(k);
    return true;
  }

  private held(task: string): Running {
    const r = this.holder(task);
    if (!r) throw new Error(this.port.blocked(task) ?? 'Slack is not connected');
    if (!this.o.writes()) throw new Error('this profile is in dry-run: nothing is posted to Slack');
    return r;
  }

  /** Is a Slack bot connected that a page can be posted with (on call, SPEC §5.21.3)? */
  canPage(): boolean { return this.on.size > 0; }
  /** Posts a page to a channel (#oncall, or its id) or a person's id (a DM), with the first connected bot. Never in dry-run. */
  async page(to: string, text: string): Promise<{ ok: boolean; note?: string }> {
    if (!this.o.writes()) return { ok: false, note: 'dry-run: nothing is posted to Slack' };
    const r = [...this.on.values()][0];
    if (!r) return { ok: false, note: 'no Slack bot is connected' };
    try {
      await r.web.call('chat.postMessage', { channel: to.replace(/^@/, ''), text, unfurl_links: false });
      return { ok: true };
    } catch (e) { return { ok: false, note: (e as Error).message.slice(0, 160) }; }
  }

  /** The replier whose bot is in the ask's channel. */
  replier(ask: Ask): SlackReplier | undefined {
    const all = [...this.on.values()];
    return (all.find((r) => r.intake.watched().some((c) => c.id === ask.channel)) ?? (all.length === 1 ? all[0] : undefined))?.replier;
  }

  private async drop(name: string): Promise<void> {
    const r = this.on.get(name);
    if (!r) return;
    this.on.delete(name);
    r.socket.stop();
    await r.judge.close();
    await Promise.all(this.work);
    const c = r.intake.takeCounts();
    if (c) this.o.store.audit({ actor: 'core', kind: 'slack.sorted', data: { intake: name, ...c } });
    if (c) this.o.pollers?.report(`slack:${name}`, { ok: true, read: c.messages, byModel: c.byModel, byCode: c.messages - c.byModel, count: false });
  }

  async close(): Promise<void> { for (const n of [...this.on.keys()]) await this.drop(n); }
}
