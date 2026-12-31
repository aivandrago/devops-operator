/**
 * Slack connector (SPEC §7): Socket Mode (no public URL), one thread per task, buttons for approve / reject / stop.
 *
 * - Every envelope is acknowledged at once, before any work, so Slack never retries it.
 * - Every post carries message metadata with its once key; before posting, the channel or thread is searched for it,
 *   so a crash between the post and `markPosted` never posts twice. The task's thread is found the same way.
 * - A button click is checked against the policy's approver list through the clicker's Slack user groups.
 */
import type { OncePort } from './jira.js';

export type SlackFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }>;

export class SlackError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = 'SlackError';
  }
}

export class SlackWeb {
  private readonly f: SlackFetch;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(private readonly token: () => Promise<string>, opts: { fetch?: SlackFetch; sleep?: (ms: number) => Promise<void>; api?: string } = {}) {
    this.f = opts.fetch ?? (globalThis.fetch as unknown as SlackFetch);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.api = opts.api ?? 'https://slack.com/api';
  }
  private readonly api: string;

  async call<T = Record<string, unknown>>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const r = await this.f(`${this.api}/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await this.token()}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(args),
      });
      if (r.status === 429 && attempt < 4) {
        const ra = Number(r.headers.get('retry-after'));
        await this.sleep((Number.isFinite(ra) && ra > 0 ? Math.min(ra, 120) : 2 ** attempt) * 1000);
        continue;
      }
      const j = (await r.json()) as { ok: boolean; error?: string } & T;
      if (!j.ok) throw new SlackError(`Slack ${method}: ${j.error ?? r.status}`, j.error ?? String(r.status));
      return j;
    }
  }
}

// ---------------------------------------------------------------- Socket Mode

export interface WsLike {
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (ev: { data?: unknown }) => void): void;
}
export type WsFactory = (url: string) => WsLike;

export interface Envelope { envelope_id?: string; type: string; payload?: unknown; reason?: string }

/**
 * One Socket Mode connection with reconnect. `handler` runs after the ack; its errors are reported, never thrown into
 * the socket. Slack asks for a reconnect with a `disconnect` envelope (about every few hours): a new URL is opened.
 */
export class SocketMode {
  private ws?: WsLike;
  private stopped = false;
  private attempt = 0;
  constructor(
    private readonly appWeb: SlackWeb,
    private readonly handler: (e: Envelope) => Promise<void>,
    private readonly o: { ws?: WsFactory; onError?: (e: Error) => void; sleep?: (ms: number) => Promise<void> } = {},
  ) {}

  async start(): Promise<void> {
    this.stopped = false;
    const { url } = await this.appWeb.call<{ url: string }>('apps.connections.open');
    const make = this.o.ws ?? ((u: string) => {
      const W = (globalThis as { WebSocket?: new (u: string) => WsLike }).WebSocket;
      if (!W) throw new Error('this Node has no WebSocket; use Node 22 or later');
      return new W(u);
    });
    const ws = make(url);
    this.ws = ws;
    ws.addEventListener('open', () => { this.attempt = 0; });
    ws.addEventListener('message', (ev) => { void this.onMessage(ws, String(ev.data)); });
    ws.addEventListener('close', () => { if (this.ws === ws) void this.reconnect(); });
    ws.addEventListener('error', () => { /* a close follows */ });
  }

  stop(): void {
    this.stopped = true;
    const ws = this.ws;
    this.ws = undefined;
    ws?.close();
  }

  private async reconnect(): Promise<void> {
    if (this.stopped) return;
    this.ws = undefined;
    const wait = Math.min(30_000, 1000 * 2 ** this.attempt++);
    await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(wait);
    if (this.stopped) return;
    try {
      await this.start();
    } catch (e) {
      this.o.onError?.(e as Error);
      void this.reconnect();
    }
  }

  private async onMessage(ws: WsLike, raw: string): Promise<void> {
    let e: Envelope;
    try { e = JSON.parse(raw) as Envelope; } catch { return; }
    if (e.envelope_id) ws.send(JSON.stringify({ envelope_id: e.envelope_id }));
    if (e.type === 'hello') return;
    if (e.type === 'disconnect') {
      // open the new connection first, then drop this one
      const old = ws;
      this.ws = undefined;
      try { await this.start(); } catch (err) { this.o.onError?.(err as Error); void this.reconnect(); }
      old.close();
      return;
    }
    try { await this.handler(e); } catch (err) { this.o.onError?.(err as Error); }
  }
}

// ---------------------------------------------------------------- threads and posts

/** The metadata type of every message dop posts (with the bot, or with a person's own token from dop). */
export const EVENT = 'devops_operator';
interface Meta { event_type: string; event_payload: { task: string; once: string } }
interface Msg { ts: string; thread_ts?: string; metadata?: Meta }

export interface TaskCard { key: string; title: string; state: string; url?: string; summary?: string }

/** Where a task's Slack thread is: the channel and the thread's root message. */
export interface ThreadBinding { channel: string; ts: string; intake?: string }

/** The audit rows the bindings are kept in: no table of their own. */
export interface ThreadAudit {
  audit(e: { task?: string; actor: string; kind: string; data: unknown }): unknown;
  auditOf(kinds: string[], o?: { sinceMs?: number; task?: string }): { task?: string | null; data: unknown }[];
}

/**
 * Which Slack thread belongs to which task, kept as `slack.thread` audit rows (one per task, written once) and read
 * back on the first look after a start: a reply in the thread reaches its task after a restart too. The first thread
 * a task gets is its thread for good.
 */
export class ThreadBook {
  private byTask?: Map<string, ThreadBinding>;
  private byTs = new Map<string, string>();
  constructor(private readonly store: ThreadAudit) {}

  private load(): Map<string, ThreadBinding> {
    if (this.byTask) return this.byTask;
    const m = new Map<string, ThreadBinding>();
    for (const r of this.store.auditOf(['slack.thread'])) {
      const d = r.data as Partial<ThreadBinding>;
      if (!r.task || m.has(r.task) || typeof d.channel !== 'string' || typeof d.ts !== 'string') continue;
      m.set(r.task, { channel: d.channel, ts: d.ts, ...(typeof d.intake === 'string' ? { intake: d.intake } : {}) });
    }
    this.byTask = m;
    for (const [k, b] of m) this.byTs.set(`${b.channel}:${b.ts}`, k).set(b.ts, this.byTs.get(b.ts) ?? k);
    return m;
  }

  of(task: string): ThreadBinding | undefined { return this.load().get(task); }

  /** The task of a thread; with the channel when it is known (a ts is unique within one channel). */
  taskOf(ts: string, channel?: string): string | undefined {
    this.load();
    return channel ? this.byTs.get(`${channel}:${ts}`) : this.byTs.get(ts);
  }

  /** Binds the thread to the task unless the task has one: true when this call bound it. */
  bind(task: string, b: ThreadBinding, by: string, how: 'card' | 'key'): boolean {
    const m = this.load();
    if (m.has(task) || this.byTs.has(`${b.channel}:${b.ts}`)) return false;
    m.set(task, b);
    this.byTs.set(`${b.channel}:${b.ts}`, task).set(b.ts, this.byTs.get(b.ts) ?? task);
    this.store.audit({ task, actor: by, kind: 'slack.thread', data: { channel: b.channel, ts: b.ts, how, ...(b.intake ? { intake: b.intake } : {}) } });
    return true;
  }
}

export class SlackThreads {
  private readonly threads = new Map<string, { channel: string; ts: string }>();
  /**
   * `channel`: where a task without a thread gets its card (Intake spec.taskThreads); without one, only tasks whose
   * thread is in the book (named in Slack, or carded before) have a thread.
   */
  constructor(private readonly web: SlackWeb, private readonly channel: string | undefined, private readonly once: OncePort, private readonly book?: ThreadBook, private readonly intake?: string) {}

  /** Does this task have a Slack thread, or get one on its first message? */
  covers(task: string): boolean {
    return this.threads.has(task) || !!this.book?.of(task) || !!this.channel;
  }

  /** The thread a task has already (in memory or in the book), without asking Slack. */
  known(task: string): { channel: string; ts: string } | undefined {
    const m = this.threads.get(task);
    if (m) return m;
    const b = this.book?.of(task);
    return b ? { channel: b.channel, ts: b.ts } : undefined;
  }

  /** The thread of a task: the card posted once, found again by its metadata after a restart. */
  async thread(card: TaskCard): Promise<string> {
    return (await this.where(card)).ts;
  }

  private async where(card: TaskCard): Promise<{ channel: string; ts: string }> {
    const known = this.known(card.key);
    if (known) { this.threads.set(card.key, known); return known; }
    const channel = this.channel;
    if (!channel) throw new Error(`${card.key} has no Slack thread: it gets one when someone names it in Slack, or set taskThreads on the Slack intake`);
    const onceKey = `${card.key}:card`;
    const found = await this.find(channel, onceKey);
    const ts = found ?? (await this.post(channel, onceKey, card.key, cardText(card), cardBlocks(card)));
    this.once.markPosted(`slack:${onceKey}`);
    const at = { channel, ts };
    this.threads.set(card.key, at);
    this.book?.bind(card.key, { ...at, ...(this.intake ? { intake: this.intake } : {}) }, 'core', 'card');
    return at;
  }

  /** A reply in the task's thread, once per key. */
  async reply(card: TaskCard, onceKey: string, text: string, blocks?: unknown[]): Promise<'posted' | 'already'> {
    const at = await this.where(card);
    if (await this.find(at.channel, onceKey, at.ts)) { this.once.markPosted(`slack:${onceKey}`); return 'already'; }
    await this.post(at.channel, onceKey, card.key, text, blocks, at.ts);
    this.once.markPosted(`slack:${onceKey}`);
    return 'posted';
  }

  /**
   * A reply under a person's own name (their Slack user token, My sign-ins), once per key. The thread and the look for
   * a reply posted before are the bot's (it reads the channel; the person's token only writes). `posting` is told the
   * place right before the post, so the message pushed back by Slack is known as dop's own and not heard as new input.
   */
  async replyAs(card: TaskCard, onceKey: string, text: string, as: SlackWeb, posting?: (channel: string, thread: string) => void): Promise<{ status: 'posted' | 'already'; ts?: string; channel: string }> {
    const at = await this.where(card);
    const known = await this.find(at.channel, onceKey, at.ts);
    if (known) { this.once.markPosted(`slack:${onceKey}`); return { status: 'already', ts: known, channel: at.channel }; }
    posting?.(at.channel, at.ts);
    const r = await as.call<{ ts: string }>('chat.postMessage', {
      channel: at.channel, text, thread_ts: at.ts, unfurl_links: false, metadata: { event_type: EVENT, event_payload: { task: card.key, once: onceKey } },
    });
    this.once.markPosted(`slack:${onceKey}`);
    return { status: 'posted', ts: r.ts, channel: at.channel };
  }

  /** The approval request: who may approve, and the buttons. */
  async askApproval(card: TaskCard, a: { step: string; planVersion: number; tier: string; what: string; approvers: string[]; fourEyes: boolean }): Promise<'posted' | 'already'> {
    const value = JSON.stringify({ task: card.key, step: a.step, v: a.planVersion });
    const text = `Approval needed for ${card.key} step ${a.step} (${a.tier}): ${a.what}. Approvers: ${a.approvers.map((x) => `@${x}`).join(', ')}${a.fourEyes ? ' (four eyes: not the requester)' : ''}.`;
    return this.reply(card, `${card.key}:approve:${a.planVersion}:${a.step}`, text, [
      { type: 'section', text: { type: 'mrkdwn', text: esc(text) } },
      { type: 'actions', elements: [
        { type: 'button', action_id: 'dop.approve', style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value },
        { type: 'button', action_id: 'dop.reject', text: { type: 'plain_text', text: 'Reject' }, value },
        { type: 'button', action_id: 'dop.stop', style: 'danger', text: { type: 'plain_text', text: 'Stop task' }, value,
          confirm: { title: { type: 'plain_text', text: 'Stop the task?' }, text: { type: 'plain_text', text: 'The running step is aborted and its credentials are revoked.' }, confirm: { type: 'plain_text', text: 'Stop' }, deny: { type: 'plain_text', text: 'Cancel' } } },
      ] },
    ]);
  }

  /** The task a thread belongs to (for `stop` typed in a thread, and replies without the key). */
  taskOfThread(ts: string, channel?: string): string | undefined {
    for (const [k, v] of this.threads) if (v.ts === ts && (!channel || v.channel === channel)) return k;
    return this.book?.taskOf(ts, channel);
  }

  private async post(channel: string, onceKey: string, task: string, text: string, blocks?: unknown[], thread?: string): Promise<string> {
    const r = await this.web.call<{ ts: string }>('chat.postMessage', {
      channel, text, ...(blocks ? { blocks } : {}), ...(thread ? { thread_ts: thread } : {}),
      unfurl_links: false, metadata: { event_type: EVENT, event_payload: { task, once: onceKey } },
    });
    return r.ts;
  }

  private async find(channel: string, onceKey: string, thread?: string): Promise<string | undefined> {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await this.web.call<{ messages: Msg[]; response_metadata?: { next_cursor?: string } }>(thread ? 'conversations.replies' : 'conversations.history', {
        channel, ...(thread ? { ts: thread } : {}), include_all_metadata: true, limit: 200, ...(cursor ? { cursor } : {}),
      });
      const m = r.messages.find((x) => x.metadata?.event_type === EVENT && x.metadata.event_payload?.once === onceKey);
      if (m) return m.ts;
      cursor = r.response_metadata?.next_cursor || undefined;
      if (!cursor) return undefined;
    }
    return undefined;
  }
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function cardText(c: TaskCard): string { return `${c.key}: ${c.title} (${c.state})`; }
function cardBlocks(c: TaskCard): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: `*${esc(c.key)}* ${esc(c.title)}${c.url ? `  <${c.url}|open>` : ''}\n${esc(c.summary ?? '')}` } },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `state: *${esc(c.state)}* · reply \`stop\` in this thread to stop the task` }] },
  ];
}

// ---------------------------------------------------------------- interactions

export interface ApprovalPort {
  approve(key: string, step: string, by: string, decision: 'approved' | 'rejected', comment?: string, roles?: string[]): void;
  stop(key: string, by: string, reason?: string): Promise<unknown>;
  retry?(key: string, by: string, step?: string, roles?: string[]): Promise<{ state: string }>;
}

/** The "Retry step" button under a diagnosis (SPEC §5.4.2). */
export function retryBlocks(text: string, task: string, step: string): unknown[] {
  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    { type: 'actions', elements: [{ type: 'button', action_id: 'dop.retry', text: { type: 'plain_text', text: 'Retry step' }, value: JSON.stringify({ task, step }) }] },
  ];
}

/** Slack user group handles per user, cached for five minutes. */
export class SlackGroups {
  private cache?: { at: number; byUser: Map<string, string[]> };
  constructor(private readonly web: SlackWeb, private readonly now: () => number = Date.now) {}
  async of(user: string): Promise<string[]> {
    if (!this.cache || this.now() - this.cache.at > 300_000) {
      const r = await this.web.call<{ usergroups: { handle: string; users?: string[] }[] }>('usergroups.list', { include_users: true });
      const byUser = new Map<string, string[]>();
      for (const g of r.usergroups) for (const u of g.users ?? []) byUser.set(u, [...(byUser.get(u) ?? []), g.handle]);
      this.cache = { at: this.now(), byUser };
    }
    return this.cache.byUser.get(user) ?? [];
  }
}

export interface ActionResult { ok: boolean; text: string }

/** Handle a block action from Socket Mode. Returns what to tell the clicker (posted ephemeral by the caller). */
export async function handleAction(p: { actions: { action_id: string; value?: string }[]; user: { id: string } }, ops: ApprovalPort, groups: SlackGroups): Promise<ActionResult | undefined> {
  const a = p.actions[0];
  if (!a || !['dop.approve', 'dop.reject', 'dop.stop', 'dop.retry'].includes(a.action_id)) return undefined;
  let v: { task: string; step: string; v: number };
  try { v = JSON.parse(a.value ?? '') as typeof v; } catch { return { ok: false, text: 'bad button value' }; }
  const by = `slack:${p.user.id}`;
  try {
    if (a.action_id === 'dop.retry') {
      if (!ops.retry) return { ok: false, text: 'retry is not available here' };
      const out = await ops.retry(v.task, by, v.step, await groups.of(p.user.id));
      return { ok: true, text: `${v.task}/${v.step} retried: ${out.state}` };
    }
    if (a.action_id === 'dop.stop') {
      await ops.stop(v.task, by, 'Slack button');
      return { ok: true, text: `${v.task} stopped` };
    }
    const decision = a.action_id === 'dop.approve' ? 'approved' : 'rejected';
    ops.approve(v.task, v.step, by, decision, `from Slack, plan v${v.v}`, await groups.of(p.user.id));
    return { ok: true, text: `${v.task}/${v.step} ${decision}` };
  } catch (e) {
    return { ok: false, text: (e as Error).message };
  }
}

/** `stop` typed as a reply in a task thread. */
export function isStopReply(text: string): boolean {
  return /^\s*(stop|стоп)\s*[.!]?\s*$/i.test(text);
}
