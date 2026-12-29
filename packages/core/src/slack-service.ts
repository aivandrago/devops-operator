/**
 * Slack for one profile: for every Slack Intake that is on and has its connection, one Socket Mode connection that
 * reads messages into inbox cards. Looked at again every half minute, so a connection entered in the dashboard starts
 * by itself and a switched-off Intake stops. Listening costs no tokens: Slack pushes, nothing is polled.
 */
import type { Intake } from '@devops-operator/resources';
import type { Ask, StateStore } from '@devops-operator/state';
import type { ModelPort } from './model.js';
import { SlackWeb, SocketMode, type Envelope, type SlackFetch, type WsFactory } from './slack.js';
import { SlackIntake, type SlackMessage } from './slack-intake.js';
import { SlackReplier } from './slack-reply.js';
import { SlackJudge, type OpenTask } from './slack-filter.js';
import { recordUsage } from './usage.js';
import type { PollerSink } from './pollers.js';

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
}

interface Running { version: string; web: SlackWeb; socket: SocketMode; intake: SlackIntake; replier: SlackReplier; judge: SlackJudge; refreshed: number }

export class SlackService {
  private readonly on = new Map<string, Running>();
  private readonly failed = new Map<string, { why: string; until: number; version: string }>();
  private readonly work = new Set<Promise<void>>();
  constructor(private readonly o: SlackServiceOptions) {}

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
    const intake = new SlackIntake({ web, store, workspace, spec: l.spec, botUserId: me.user_id, openTasks: this.o.openTasks, enabled: l.enabled, judge });
    const replier = new SlackReplier({
      web, store, workspace, spec: l.spec, model, modelId: this.o.modelId('reply', l.spec.replyModel), botUserId: me.user_id, writes: this.o.writes,
      channelName: (id) => intake.watched().find((c) => c.id === id)?.name, ...(this.o.blocked ? { blocked: this.o.blocked } : {}),
    });
    const r = await intake.refresh();
    const socket = new SocketMode(new SlackWeb(async () => t.appToken, http), async (e) => {
      const p = this.message(e, intake, replier);
      this.work.add(p);
      try { await p; } finally { this.work.delete(p); }
    }, { onError: (e) => this.log(`slack ${l.name}: ${e.message}`), ...(this.o.ws ? { ws: this.o.ws } : {}) });
    await socket.start();
    this.on.set(l.name, { version: l.version, web, socket, intake, replier, judge, refreshed: Date.now() });
    this.log(`slack ${l.name}: reads ${r.channels.length} channel(s)${r.missingGroups.length ? `; no such group: ${r.missingGroups.join(', ')}` : ''}`);
  }

  private async message(e: Envelope, intake: SlackIntake, replier: SlackReplier): Promise<void> {
    const ev = (e.payload as { event?: SlackMessage & { type?: string } } | undefined)?.event;
    if (e.type !== 'events_api' || ev?.type !== 'message') return;
    const r = await intake.route(ev);
    if (r.kind === 'maybe') this.o.store.audit({ task: r.task, actor: `slack:${ev.user}`, kind: 'slack.maybe', data: { channel: ev.channel, ts: ev.ts, score: r.score, text: (ev.text ?? '').slice(0, 500) } });
    // no draft for a message the model could not even sort: it is away or over budget; a person can ask for one
    if (r.kind === 'ask' && r.created && r.why !== 'unsorted') await replier.handle(r.ask, { dm: ev.channel_type === 'im' });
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
