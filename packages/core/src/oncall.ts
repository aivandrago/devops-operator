/**
 * On call (SPEC §5.21): an agent with a schedule watches production while it is on duty. Code only, $0: the round reads
 * what dop knows already (the production bell's signals, failed tasks, the store's backups, certificates in alerts) and
 * never asks a model; an incident is an ordinary task (OPS-n) with the built-in runbooks and investigate, read first.
 *
 * - Round: every `round.every` (15 min) during the watch. A critical or high signal opens an incident task, or joins
 *   the one its finding has. A lower one is noted for the morning report.
 * - Paging: critical pages the first person of `escalate` at once, through each of their channels, and again every
 *   `paging.repeat` (10 min) until someone acknowledges; after `paging.tries` (3) pages the next person is paged too.
 *   High pages when it is still there after `paging.highAfter` (30 min). A page whose signal is gone closes by itself.
 * - Nothing is fixed by itself: a fix is a W1 step and waits for a person, also at night. The one exception is the
 *   Policy's `nightActions` (empty by default; adding one is a Policy change, always approved): an exact step of a
 *   playbook that runs without a person while the agent is on duty, audited and reported at once.
 * - Everything is in the audit log (oncall.*): shifts, rounds, incidents, pages, acknowledgements, night actions. The
 *   night report reads it back: what happened, what dop did, what waits.
 */
import { randomBytes } from 'node:crypto';
import type { AgentSchedule, NightAction } from '@devops-operator/resources';
import type { AuditRow, PlanStep, StateStore } from '@devops-operator/state';
import { dutyAt, dutyLine, durationMs, lastShift, upcomingHolidays, windowsLine, clockWord, type Duty } from './schedule.js';

export type OnSeverity = 'critical' | 'high' | 'low';
export type RoundWatch = 'alerts' | 'health' | 'failures' | 'backups' | 'certs';
export const ALL_WATCHES: RoundWatch[] = ['alerts', 'health', 'failures', 'backups', 'certs'];
export type PageChannel = 'bell' | 'slack' | 'email' | 'telegram';

/** One thing a round saw: stable `id` while it lasts. */
export interface OnSignal {
  id: string;
  severity: OnSeverity;
  title: string;
  watch: RoundWatch;
  where?: string;
  link?: string;
  finding?: number;
  task?: string;
}
export interface OnAgent { name: string; title: string; schedule: AgentSchedule }
export interface OnPerson { name: string; roles: string[]; email?: string }

export interface OnCallOptions {
  store: StateStore;
  workspace: string;
  now?: () => number;
  /** The agents of this profile that have a schedule. */
  agents: () => OnAgent[];
  /** What a round sees, only of the watches asked for. */
  signals: (watch: RoundWatch[]) => Promise<OnSignal[]>;
  /** Opens the incident task of a signal, or joins the task it has; undefined when no task can be made. */
  incident: (agent: string, s: OnSignal) => { task: string; joined: boolean } | undefined;
  people: () => OnPerson[];
  /** Sends a page outside the dashboard; absent or refusing: the channel is "not set up" and the bell still has it. */
  send?: (channel: Exclude<PageChannel, 'bell'>, to: string, text: string) => Promise<{ ok: boolean; note?: string }>;
  /** Which outside channels this install can send through (for the Schedule tab). */
  channels?: () => Partial<Record<Exclude<PageChannel, 'bell'>, boolean>>;
  /** The Policy's night actions in force and the Policy's name. */
  nightActions?: () => { policy: string; actions: NightAction[] };
  /** Starts a task again after core approved a step of it. */
  kick?: (task: string) => void;
  /** A dashboard link for an address (#task/OPS-3), for the text of a page. */
  link?: (hash: string) => string | undefined;
  log?: (s: string) => void;
}

/** An audit row of on call: its data is always an object (oncall.* rows are written here). */
type OnRow = Omit<AuditRow, 'data'> & { data: Record<string, unknown> };

const KINDS = ['oncall.shift', 'oncall.round', 'oncall.incident', 'oncall.signal', 'oncall.page', 'oncall.page.sent', 'oncall.page.ack', 'oncall.page.closed', 'oncall.night-action'];
const ACTOR = 'dop-oncall';
const KEEP_MS = 4 * 86_400_000;

export interface PageView {
  id: string;
  agent: string;
  severity: OnSeverity | 'test' | 'info';
  title: string;
  link?: string;
  task?: string;
  signal?: string;
  created: number;
  /** open: waits for an acknowledgement; acked; closed (the signal went away). */
  status: 'open' | 'acked' | 'closed';
  /** Who was paged, how often and through what. */
  sent: { at: number; people: string[]; channels: Record<string, string>; step: number; try: number }[];
  ackedBy?: string;
  ackedAt?: number;
  closedWhy?: string;
  /** The people a page goes to next, and when. */
  next?: { at: number; people: string[] };
  notice?: boolean;
}

export interface NightReport {
  agent: string;
  title: string;
  from: number;
  to: number;
  /** Still on duty: the report so far. */
  running: boolean;
  rounds: number;
  incidents: { signal: string; title: string; severity: OnSeverity; task?: string; state?: string; joined?: boolean; at: number }[];
  pages: { id: string; title: string; severity: string; status: string; ackedBy?: string; ackedAt?: number; sent: number }[];
  actions: { id: string; task: string; step: string; does: string; at: number }[];
  /** Lower signals, for the morning. */
  notes: { title: string; at: number }[];
  /** Incident tasks a person must look at: approvals, questions, blocked or failed. */
  waiting: { task: string; state: string; title: string }[];
  say: string;
}

export class OnCallError extends Error { constructor(readonly status: number, message: string) { super(message); } }

export class OnCall {
  private readonly now: () => number;
  private busy = false;
  constructor(private readonly o: OnCallOptions) { this.now = o.now ?? Date.now; }

  private rows(since = this.now() - KEEP_MS): OnRow[] { return this.o.store.auditOf(KINDS, { sinceMs: since }) as OnRow[]; }
  private audit(kind: string, data: Record<string, unknown>, task?: string): void {
    this.o.store.audit({ actor: ACTOR, kind, ...(task ? { task } : {}), data: { workspace: this.o.workspace, ...data } });
  }
  private agent(name: string): OnAgent | undefined { return this.o.agents().find((a) => a.name === name); }

  // ---------------------------------------------------------------- who is paged
  /** The escalation steps of an agent: each the people it pages and through what. No list: every person, bell only. */
  steps(a: OnAgent): { people: string[]; channels: PageChannel[]; slack?: string; telegram?: string; label: string }[] {
    const ps = this.o.people();
    const es = a.schedule.escalate ?? [];
    if (!es.length) return ps.length ? [{ people: ps.map((p) => p.name), channels: ['bell'], label: 'everyone (no escalation set)' }] : [];
    return es.map((e) => {
      const people = e.person ? [e.person] : ps.filter((p) => p.roles.includes(e.role!)).map((p) => p.name);
      return { people, channels: e.channels, ...(e.slack ? { slack: e.slack } : {}), ...(e.telegram ? { telegram: e.telegram } : {}), label: e.person ? e.person : `role ${e.role}` };
    }).filter((s) => s.people.length || s.slack || s.telegram);
  }

  private paging(a: OnAgent) {
    const p = a.schedule.paging ?? {};
    return { repeat: durationMs(p.repeat, 10 * 60_000), tries: p.tries ?? 3, highAfter: durationMs(p.highAfter, 30 * 60_000) };
  }

  // ---------------------------------------------------------------- the loop
  /** One look: shifts, the round when due, night actions, and the pages that are due again. Never throws. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = this.now();
      const rows = this.rows();
      for (const a of this.o.agents()) {
        try {
          const d = dutyAt(a.schedule, now);
          const last = rows.filter((r) => r.kind === 'oncall.shift' && r.data.agent === a.name).at(-1);
          if (!last || (last.data.on === true) !== d.on) this.audit('oncall.shift', { agent: a.name, on: d.on, line: dutyLine(d, now) });
          if (d.on) {
            const every = durationMs(a.schedule.round?.every, 15 * 60_000);
            const lastRound = rows.filter((r) => r.kind === 'oncall.round' && r.data.agent === a.name).at(-1);
            if (!lastRound || now - lastRound.at >= every) await this.round(a, d);
            this.nightActions(a, d);
          }
        } catch (e) { this.o.log?.(`on call ${a.name}: ${(e as Error).message}`); }
      }
      await this.escalate();
    } finally { this.busy = false; }
  }

  /** The read-only round: what is wrong now, incidents for the serious, pages when due, notes for the rest. */
  async round(a: OnAgent, d: Duty = dutyAt(a.schedule, this.now())): Promise<{ signals: number; incidents: number; pages: number }> {
    const now = this.now();
    const watch = (a.schedule.round?.watch ?? ALL_WATCHES) as RoundWatch[];
    const signals = await this.o.signals(watch);
    const since = d.since ?? now - 86_400_000;
    const rows = this.rows(Math.min(since, now - 86_400_000));
    const mine = (kind: string) => rows.filter((r) => r.kind === kind && r.data.agent === a.name);
    const incidents = mine('oncall.incident');
    const noted = new Set(mine('oncall.signal').filter((r) => r.at >= since).map((r) => String(r.data.signal)));
    // every page of the agent, acknowledged and closed ones too: an acknowledged signal is not paged again for a day
    const pages = this.pages({ agent: a.name, all: true });
    const { highAfter } = this.paging(a);
    let opened = 0, paged = 0;
    for (const s of signals) {
      if (s.severity === 'low') {
        if (!noted.has(s.id)) { this.audit('oncall.signal', { agent: a.name, signal: s.id, title: s.title, severity: s.severity, watch: s.watch }); noted.add(s.id); }
        continue;
      }
      // one incident per signal while it lasts (a day at most): a signal seen again joins it
      let inc = incidents.filter((r) => r.data.signal === s.id && now - r.at < 86_400_000).at(-1);
      if (!inc) {
        let r: { task: string; joined: boolean } | undefined;
        try { r = this.o.incident(a.name, s); } catch (e) { this.o.log?.(`on call ${a.name}: no incident task for ${s.id}: ${(e as Error).message}`); }
        this.audit('oncall.incident', { agent: a.name, signal: s.id, title: s.title, severity: s.severity, watch: s.watch, ...(s.link ? { link: s.link } : {}), ...(r ? { task: r.task, joined: r.joined } : {}) }, r?.task);
        inc = this.rows(now - 1000).filter((x) => x.kind === 'oncall.incident' && x.data.agent === a.name && x.data.signal === s.id).at(-1);
        opened++;
      }
      const task = inc?.data.task as string | undefined;
      const has = pages.find((p) => p.signal === s.id && (p.status === 'open' || (p.status === 'acked' && now - (p.ackedAt ?? 0) < 86_400_000)));
      if (has) continue;
      if (s.severity === 'critical' || (s.severity === 'high' && inc && now - inc.at >= highAfter)) {
        await this.page(a, { severity: s.severity, title: s.title, signal: s.id, ...(s.link ? { link: s.link } : {}), ...(task ? { task } : {}) });
        paged++;
      }
    }
    // a page whose signal is gone: nothing to wake anyone for
    const seen = new Set(signals.map((s) => s.id));
    for (const p of pages) if (p.status === 'open' && p.signal && !seen.has(p.signal)) this.audit('oncall.page.closed', { id: p.id, agent: a.name, why: 'resolved: the round no longer sees it' }, p.task);
    this.audit('oncall.round', { agent: a.name, signals: signals.length, incidents: opened, pages: paged, watch });
    return { signals: signals.length, incidents: opened, pages: paged };
  }

  /** A new page, sent to the first step at once. */
  async page(a: OnAgent, p: { severity: PageView['severity']; title: string; signal?: string; link?: string; task?: string; notice?: boolean }): Promise<PageView> {
    const id = `pg-${randomBytes(4).toString('hex')}`;
    this.audit('oncall.page', { id, agent: a.name, ...p }, p.task);
    await this.send(a, id, 0, 1);
    return this.pages({ agent: a.name }).find((x) => x.id === id)!;
  }

  /** Sends a page to the people of one step through their channels. */
  private async send(a: OnAgent, id: string, step: number, attempt: number): Promise<void> {
    const steps = this.steps(a);
    const s = steps[step];
    const page = this.pages({ agent: a.name, all: true }).find((x) => x.id === id);
    if (!s || !page) { this.audit('oncall.page.sent', { id, agent: a.name, step, try: attempt, people: [], channels: { bell: 'ok' }, note: 'nobody to page: the bell has it' }); return; }
    const sev = page.severity === 'test' ? 'TEST' : page.severity === 'info' ? 'Done at night' : page.severity.toUpperCase();
    const link = page.task ? this.o.link?.(`task/${encodeURIComponent(page.task)}`) : page.link && /^https:\/\//.test(page.link) ? page.link : undefined;
    const text = `[dop ${sev}] ${page.title}${page.task ? ` · task ${page.task}` : ''}${link ? ` · ${link}` : ''}${page.notice ? '' : ' · acknowledge in dop (the bell)'}`;
    const people = this.o.people();
    const channels: Record<string, string> = {};
    for (const c of s.channels) {
      if (c === 'bell') { channels.bell = 'ok'; continue; }
      const to = c === 'slack' ? s.slack : c === 'telegram' ? s.telegram : s.people.map((n) => people.find((x) => x.name === n)?.email).filter(Boolean).join(',');
      if (!to) { channels[c] = c === 'email' ? 'not sent: no e-mail on the person' : `not sent: no ${c} address`; continue; }
      if (!this.o.send) { channels[c] = 'not set up in this install'; continue; }
      try { const r = await this.o.send(c, to, text); channels[c] = r.ok ? 'ok' : `not sent: ${r.note ?? 'refused'}`; } catch (e) { channels[c] = `not sent: ${(e as Error).message.slice(0, 120)}`; }
    }
    if (!channels.bell) channels.bell = 'ok';
    this.audit('oncall.page.sent', { id, agent: a.name, step, try: attempt, people: s.people, channels }, page.task);
  }

  /** Open pages that are due: again to the same people, or the next step after `tries`. */
  private async escalate(): Promise<void> {
    const now = this.now();
    for (const p of this.pages({ open: true })) {
      if (p.severity === 'test' || p.notice) continue;
      const a = this.agent(p.agent);
      if (!a) continue;
      const { repeat, tries } = this.paging(a);
      const last = p.sent.at(-1);
      if (last && now - last.at < repeat) continue;
      const steps = this.steps(a);
      const step = last?.step ?? 0;
      const onStep = p.sent.filter((x) => x.step === step).length;
      if (onStep < tries || step + 1 >= steps.length) await this.send(a, p.id, step, onStep + 1);
      else await this.send(a, p.id, step + 1, 1);
    }
  }

  /** A person acknowledges a page: it stops repeating. */
  ack(id: string, by: string): PageView {
    const p = this.pages({ all: true }).find((x) => x.id === id);
    if (!p) throw new OnCallError(404, `no page ${id}`);
    if (p.status !== 'open') throw new OnCallError(409, `page ${id} is ${p.status === 'acked' ? `acknowledged by ${p.ackedBy}` : 'closed'} already`);
    this.audit('oncall.page.ack', { id, agent: p.agent, by }, p.task);
    return this.pages({ all: true }).find((x) => x.id === id)!;
  }

  /** "Test page now": one page to the first step, said as a test, never repeated. */
  async test(agent: string, by: string): Promise<PageView> {
    const a = this.agent(agent);
    if (!a) throw new OnCallError(404, `agent ${agent} has no schedule`);
    if (!this.steps(a).length) throw new OnCallError(409, `${agent} has nobody to page: add a person to its escalation`);
    return this.page(a, { severity: 'test', title: `Test page from ${a.title}, asked by ${by}` });
  }

  // ---------------------------------------------------------------- night actions
  /** A waiting step of one of its incident tasks that the Policy pre-approved exactly: approved by core, audited, reported. */
  private nightActions(a: OnAgent, d: Duty): void {
    const na = this.o.nightActions?.();
    if (!na || !na.actions.length) return;
    const { store } = this.o;
    const now = this.now();
    const since = d.since ?? now - 86_400_000;
    const tasks = new Set(this.rows(since).filter((r) => r.kind === 'oncall.incident' && r.data.agent === a.name && r.data.task).map((r) => String(r.data.task)));
    for (const key of tasks) {
      const t = store.getTask(key);
      if (!t || t.state !== 'AwaitingApproval' || !t.playbook) continue;
      const plan = store.getPlan(key);
      if (!plan) continue;
      for (const st of store.getSteps(key, plan.version).filter((x) => x.state === 'awaiting-approval' || x.state === 'pending')) {
        const ps = plan.steps.find((x) => x.id === st.step);
        if (!ps || store.getApproval(key, ps.id, plan.version)) continue;
        const hit = matchNightAction(na.actions, a.name, t.playbook, ps);
        if (!hit) continue;
        const comment = `pre-approved night action ${hit.id} (Policy ${na.policy}): ${hit.why}`;
        store.approve({ task: key, step: ps.id, planVersion: plan.version, decision: 'approved', by: ACTOR, comment });
        store.audit({ task: key, actor: ACTOR, kind: 'approval.approved', data: { step: ps.id, planVersion: plan.version, comment, preapproved: hit.id, policy: na.policy, agent: a.name } });
        const does = stepWords(ps);
        this.audit('oncall.night-action', { agent: a.name, action: hit.id, task: key, step: ps.id, does, policy: na.policy }, key);
        void this.page(a, { severity: 'info', notice: true, title: `Ran the pre-approved night action ${hit.id} on ${key}: ${does}`, task: key }).catch(() => undefined);
        this.o.kick?.(key);
      }
    }
  }

  // ---------------------------------------------------------------- views
  /** The pages, newest first: open ones only by default. */
  pages(f: { agent?: string; open?: boolean; all?: boolean; since?: number } = {}): PageView[] {
    const rows = this.rows(f.since);
    const out = new Map<string, PageView>();
    for (const r of rows) {
      const d = r.data as Record<string, unknown>;
      if (r.kind === 'oncall.page') {
        out.set(String(d.id), { id: String(d.id), agent: String(d.agent), severity: d.severity as PageView['severity'], title: String(d.title), created: r.at, status: 'open', sent: [],
          ...(d.link ? { link: String(d.link) } : {}), ...(d.task ? { task: String(d.task) } : {}), ...(d.signal ? { signal: String(d.signal) } : {}), ...(d.notice ? { notice: true } : {}) });
        continue;
      }
      const p = out.get(String(d.id));
      if (!p) continue;
      if (r.kind === 'oncall.page.sent') p.sent.push({ at: r.at, people: (d.people as string[]) ?? [], channels: (d.channels as Record<string, string>) ?? {}, step: Number(d.step ?? 0), try: Number(d.try ?? 1) });
      if (r.kind === 'oncall.page.ack' && p.status === 'open') { p.status = 'acked'; p.ackedBy = String(d.by); p.ackedAt = r.at; }
      if (r.kind === 'oncall.page.closed' && p.status === 'open') { p.status = 'closed'; p.closedWhy = String(d.why ?? ''); }
    }
    let xs = [...out.values()];
    if (f.agent) xs = xs.filter((p) => p.agent === f.agent);
    if (!f.all && f.open !== false) xs = xs.filter((p) => p.status === 'open');
    for (const p of xs) {
      if (p.status !== 'open' || p.severity === 'test' || p.notice) continue;
      const a = this.agent(p.agent);
      const last = p.sent.at(-1);
      if (!a || !last) continue;
      const { repeat, tries } = this.paging(a);
      const steps = this.steps(a);
      const onStep = p.sent.filter((x) => x.step === last.step).length;
      const step = onStep < tries || last.step + 1 >= steps.length ? last.step : last.step + 1;
      p.next = { at: last.at + repeat, people: steps[step]?.people ?? [] };
    }
    return xs.sort((a, b) => b.created - a.created);
  }

  /** Every scheduled agent: on duty or not, until when, the windows, the holidays ahead, who it pages, its open pages. */
  status() {
    const now = this.now();
    const sends = this.o.channels?.() ?? {};
    return this.o.agents().map((a) => {
      const d = dutyAt(a.schedule, now);
      const steps = this.steps(a);
      return {
        agent: a.name, title: a.title, duty: d, line: dutyLine(d, now), windows: windowsLine(a.schedule), timezone: a.schedule.timezone,
        ...(d.until ? { untilWord: clockWord(a.schedule.timezone, d.until, now) } : {}), ...(d.next ? { nextWord: clockWord(a.schedule.timezone, d.next, now) } : {}),
        holidays: upcomingHolidays(a.schedule, now, 5),
        escalation: steps.map((s) => ({ label: s.label, people: s.people, channels: s.channels.map((c) => ({ channel: c, ready: c === 'bell' || !!sends[c] })) })),
        pages: this.pages({ agent: a.name }).length,
      };
    });
  }

  /** The night report of an agent: its last shift (or the running one), from the audit. */
  report(agent: string): NightReport | undefined {
    const a = this.agent(agent);
    if (!a) return undefined;
    const now = this.now();
    const d = dutyAt(a.schedule, now);
    const shift = d.on ? { start: d.since ?? now - 86_400_000, end: now } : lastShift(a.schedule, now);
    if (!shift) return undefined;
    const rows = this.rows(shift.start).filter((r) => r.at <= shift.end + 60_000 && r.data.agent === agent);
    const { store } = this.o;
    const incidents = rows.filter((r) => r.kind === 'oncall.incident').map((r) => {
      const task = r.data.task as string | undefined;
      const t = task ? store.getTask(task) : undefined;
      return { signal: String(r.data.signal), title: String(r.data.title), severity: r.data.severity as OnSeverity, at: r.at, ...(task ? { task } : {}), ...(t ? { state: t.state } : {}), ...(r.data.joined ? { joined: true } : {}) };
    });
    const pages = this.pages({ agent, all: true, since: shift.start }).filter((p) => p.created <= shift.end + 60_000 && p.severity !== 'test')
      .map((p) => ({ id: p.id, title: p.title, severity: p.severity, status: p.status, sent: p.sent.length, ...(p.ackedBy ? { ackedBy: p.ackedBy, ackedAt: p.ackedAt } : {}) }));
    const actions = rows.filter((r) => r.kind === 'oncall.night-action').map((r) => ({ id: String(r.data.action), task: String(r.data.task), step: String(r.data.step), does: String(r.data.does ?? ''), at: r.at }));
    const notes = rows.filter((r) => r.kind === 'oncall.signal').map((r) => ({ title: String(r.data.title), at: r.at }));
    const rounds = rows.filter((r) => r.kind === 'oncall.round').length;
    const WAIT = new Set(['AwaitingApproval', 'Clarifying', 'Blocked', 'Failed', 'NeedsPlaybook', 'Waiting']);
    const waiting = [...new Map(incidents.filter((i) => i.task && i.state && WAIT.has(i.state)).map((i) => [i.task!, { task: i.task!, state: i.state!, title: i.title }])).values()];
    const unacked = pages.filter((p) => p.status === 'open' && p.severity !== 'info').length;
    const tz = a.schedule.timezone;
    const span = `${clockWord(tz, shift.start, shift.start)}–${d.on ? 'now' : clockWord(tz, shift.end, shift.end)}`;
    const say = [
      `${a.title}, ${d.on ? 'the watch so far' : 'last watch'} (${span}): ${rounds} round${rounds === 1 ? '' : 's'}`,
      incidents.length ? `${incidents.length} incident${incidents.length === 1 ? '' : 's'} (${incidents.map((i) => `${i.title}${i.task ? ` → ${i.task}${i.state ? ` ${i.state}` : ''}` : ''}`).slice(0, 3).join('; ')})` : 'no incident',
      pages.filter((p) => p.severity !== 'info').length ? `${pages.filter((p) => p.severity !== 'info').length} page${pages.length === 1 ? '' : 's'}${unacked ? `, ${unacked} not acknowledged` : ''}` : 'nobody paged',
      actions.length ? `ran ${actions.length} pre-approved night action${actions.length === 1 ? '' : 's'}` : 'no fix ran without a person',
      notes.length ? `${notes.length} lower signal${notes.length === 1 ? '' : 's'} for the morning` : '',
      waiting.length ? `waiting for you: ${waiting.map((w) => `${w.task} (${w.state})`).join(', ')}` : '',
    ].filter(Boolean).join('; ');
    return { agent, title: a.title, from: shift.start, to: shift.end, running: d.on, rounds, incidents, pages, actions, notes, waiting, say: `${say}.` };
  }

  /** The reports of every scheduled agent that has one. */
  reports(): NightReport[] { return this.o.agents().map((a) => this.report(a.name)).filter((x): x is NightReport => !!x); }

  /** "Who is on duty today?" in a few sentences, in English or Russian. */
  whoWords(ru = false): string {
    const st = this.status();
    if (!st.length) return ru ? 'Ни у одного агента нет расписания: дежурного нет. Расписание задаётся в Settings → AI → Agents → агент → Schedule.' : 'No agent has a schedule, so nobody is on duty. Set one in Settings → AI → Agents → an agent → Schedule.';
    return st.map((s) => {
      const who = s.escalation.length ? s.escalation.map((e) => e.label).join(ru ? ', затем ' : ', then ') : ru ? 'никого' : 'nobody';
      if (ru) return s.duty.on ? `${s.title} дежурит сейчас${s.untilWord ? ` до ${s.untilWord}` : ''}${s.duty.holiday ? ` (праздник: ${s.duty.holiday})` : ''}; будит: ${who}.` : `${s.title} сейчас не дежурит${s.nextWord ? `, смена начнётся в ${s.nextWord}` : ''} (${s.windows}); будит: ${who}.`;
      return s.duty.on ? `${s.title} is on duty now${s.untilWord ? ` until ${s.untilWord}` : ''}${s.duty.holiday ? ` (holiday: ${s.duty.holiday})` : ''}; it pages ${who}.` : `${s.title} is off duty${s.nextWord ? `; its next shift starts at ${s.nextWord}` : ''} (${s.windows}); it pages ${who}.`;
    }).join(' ');
  }
}

/** The step in a few words: the change or the commands it makes. */
export function stepWords(ps: PlanStep): string {
  if (ps.change) return `${ps.change.action} ${ps.change.kind} ${ps.change.namespace}/${ps.change.name}`;
  if (ps.run) return ps.run.commands.join(' && ').slice(0, 300);
  return ps.do.slice(0, 200);
}

/** The night action that exactly allows this step, or undefined: the same playbook and step, and the very change or commands. */
export function matchNightAction(actions: readonly NightAction[], agent: string, playbook: string, ps: PlanStep): NightAction | undefined {
  if (ps.tier === 'X') return undefined;
  return actions.find((n) => {
    if (n.agent && n.agent !== agent) return false;
    if (n.playbook !== playbook || n.step !== ps.id) return false;
    if (n.change) {
      const c = ps.change;
      return !!c && !ps.run && c.action === n.change.action && c.kind.toLowerCase() === n.change.kind.toLowerCase() && c.namespace === n.change.namespace && c.name === n.change.name;
    }
    if (n.commands) return !!ps.run && !ps.change && ps.run.commands.length === n.commands.length && ps.run.commands.every((x, i) => x === n.commands![i]);
    return false;
  });
}

/** What is wrong with a Policy's night actions that the schema cannot see. */
export function nightActionProblems(actions: readonly NightAction[] = []): string[] {
  const out: string[] = [];
  const ids = new Set<string>();
  for (const [i, n] of actions.entries()) {
    if (ids.has(n.id)) out.push(`nightActions[${i}]: id ${n.id} twice`);
    ids.add(n.id);
    if (!!n.change === !!n.commands) out.push(`nightActions[${i}] (${n.id}): exactly one of change or commands: a night action allows one exact step`);
  }
  return out;
}
