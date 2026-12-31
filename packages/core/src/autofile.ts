/**
 * Findings become tickets (SPEC §5.11, §5.11.3): by hand with "Create ticket", or by the Policy's auto-filing rule
 * (`spec.improve.autoFile`). Both go through one FindingFiler, so a finding never gets two tickets: the finding is
 * taken in the state store before the tracker is asked, and only the ticket's key gives it back. A filing that a crash
 * cut short stays taken: the tracker may have the ticket, so it is never filed again by itself; a person looks.
 */
import { randomUUID } from 'node:crypto';
import type { AutoFile, Catalogue, Policy, Source, Workspace } from '@devops-operator/resources';
import type { Finding, OutboxDraft, StateStore } from '@devops-operator/state';
import { findingTicketDraft } from './flowscan.js';
import type { Filer, Tracker, TicketDraft } from './tracker.js';
import { findingLink } from './links.js';
import { Outbox, OutboxError, outboxPolicy } from './outbox.js';
import { KnowledgeTree } from './knowledge.js';
import { routeFinding, ticketOwners, type Route } from './route-findings.js';
import { scopedMuteOf } from './finding-quick.js';

const DAY = 86_400_000;
export type Severity = 'low' | 'medium' | 'high';
const RANK: Record<Severity, number> = { low: 0, medium: 1, high: 2 };
const isSeverity = (x: unknown): x is Severity => x === 'low' || x === 'medium' || x === 'high';

/**
 * How bad a finding is, from its kind and figure. Fixed rules, code, no model:
 * - flow scan: approvals waiting 8 h or more, 80% on one person, the same blocker 6×, 6 reopened tickets: high; less: medium;
 * - a theme: 20 people's hours a month or more high, 5 h or 10 tickets medium, else low;
 * - operators: alert rules that may never warn, overlapping networks, a machine that went silent, a subnet 90% full: high;
 *   noise, kernel limits, a switched-off agent, an approval SKT waits for, a fuller subnet: medium; hygiene and wins: low.
 * - an Alertmanager alert: critical high, warning medium, info low (its figure 4, 2, 1).
 * A finding that carries `data.severity` (low, medium or high) keeps its own.
 */
export function findingSeverity(f: Pick<Finding, 'kind' | 'key' | 'figure' | 'hours' | 'data'>): Severity {
  if (isSeverity(f.data.severity)) return f.data.severity;
  if (f.kind === 'alert') return f.figure >= 4 ? 'high' : f.figure >= 2 ? 'medium' : 'low';
  if (f.kind === 'theme') return (f.hours ?? 0) >= 20 ? 'high' : (f.hours ?? 0) >= 5 || f.figure >= 10 ? 'medium' : 'low';
  if (f.kind === 'bottleneck') {
    if (f.key === 'approval-wait') return f.figure >= 8 ? 'high' : 'medium';
    if (f.key === 'approver-share') return f.figure >= 0.8 ? 'high' : 'medium';
    return f.figure >= 6 ? 'high' : 'medium';   // blocker:<hash>, rework
  }
  // source:<name>:<what the operator found>
  const what = f.key.split(':').slice(2).join(':');
  if (what === 'gap' || what === 'overlap' || what.endsWith(':silent')) return 'high';
  if (what.startsWith('full:')) return f.figure >= 90 ? 'high' : 'medium';
  if (what === 'hygiene' || what.endsWith(':win') || what.endsWith(':kept')) return 'low';
  return 'medium';   // noise, kernel limits, symptoms, disabled, approval
}

/**
 * The kinds a finding counts as for a rule's `kinds`: bottleneck, theme, or source and source:<operator type>.
 * An Alertmanager alert only as source:alertmanager, a Datadog one as source:datadog: a rule for every operator
 * (`source`) does not file alerts.
 */
export function findingKinds(f: Pick<Finding, 'kind' | 'data'>, sourceType?: (name: string) => string | undefined): string[] {
  if (f.kind === 'alert') return [f.data.provider === 'datadog' ? 'source:datadog' : 'source:alertmanager'];
  if (f.kind !== 'source') return [f.kind];
  const t = sourceType?.(String(f.data.source ?? ''));
  return t ? ['source', `source:${t}`] : ['source'];
}

/** Does the rule take this finding? Open, no ticket, of one of its kinds, at least its severity. Dismissed and resolved ones never. */
export function autoFileMatches(f: Finding, rule: AutoFile, sourceType?: (name: string) => string | undefined): boolean {
  if (f.status !== 'open' || f.ticket) return false;
  const kinds = findingKinds(f, sourceType);
  return rule.kinds.some((k) => kinds.includes(k)) && RANK[findingSeverity(f)] >= RANK[rule.minSeverity ?? 'medium'];
}

/** The auto-filing rule in force for a workspace: its Policy's `spec.improve.autoFile`, and the Policy's name. */
export function autoFileRule(cat: Catalogue, workspace: string): { rule: AutoFile; policy: string } | undefined {
  const ws = cat.find('Workspace', workspace)?.resource as Workspace | undefined;
  const name = ws?.spec.policy ?? 'default';
  const rule = (cat.find('Policy', name, workspace)?.resource as Policy | undefined)?.spec.improve?.autoFile;
  return rule ? { rule, policy: name } : undefined;
}

/**
 * The text of a ticket the rule files: the draft of "Create ticket", its severity, and why it was filed. `confirmed`:
 * a person sends it from Inbox → To send (the default); otherwise it goes out alone (`spec.outbox.auto: [new-ticket]`).
 */
export function autoTicketDraft(f: Finding, policy: string, link?: string, confirmed = false, route?: string): TicketDraft {
  const d = findingTicketDraft(f);
  return {
    summary: d.summary,
    description: [
      d.description, '',
      `Severity: ${findingSeverity(f)}`,
      confirmed
        ? `Proposed by the rule improve.autoFile of Policy ${policy}; a person of the team read it before it was filed.`
        : `Filed automatically by the rule improve.autoFile of Policy ${policy}; nobody confirmed this draft.`,
      ...(route ? [`Where: ${route}.`] : []),
      ...(link ? [`Findings: ${link}`] : []),
    ].join('\n'),
  };
}

/** A new ticket's draft text back into title and description: the first line, then the rest. */
export function splitTicketText(text: string): TicketDraft {
  const t = text.trim();
  const i = t.indexOf('\n');
  return i < 0 ? { summary: t.slice(0, 250), description: '' } : { summary: t.slice(0, i).trim().slice(0, 250), description: t.slice(i + 1).trim() };
}

export type FileResult =
  | { ok: true; finding: Finding; ticket: string; url?: string }
  | { ok: false; why: 'taken'; finding: Finding }
  | { ok: false; why: 'refused'; error: string; released: boolean };

/** Is this error the tracker's "no" (nothing was filed), not a lost answer? Only a 4xx with a status says so. */
function refusal(e: unknown): boolean {
  const s = (e as { status?: unknown }).status;
  return typeof s === 'number' && s >= 400 && s < 500 && s !== 408;
}

/** Files a finding's ticket exactly once, for a person and for the rule alike. One per profile, shared by the API and the loop. */
export class FindingFiler {
  /** This process's mark on a finding it is filing. */
  readonly owner = `core-${randomUUID().slice(0, 8)}`;
  private readonly busy = new Set<number>();
  constructor(private readonly store: StateStore) {}

  /** Being filed by this process right now. */
  filing(id: number): boolean { return this.busy.has(id); }
  /** Taken, but not by a filing that is running now: a crash cut it short, and the tracker may have the ticket. */
  interrupted(f: Finding): boolean { return !!f.filing && !this.busy.has(f.id); }

  /**
   * Take the finding, ask the tracker once, record the key. A refusal of the tracker gives the finding back
   * (`release`: always, for a person who sees the error; only a 4xx, for the rule, so a lost answer is never filed twice).
   */
  async file(f: Finding, o: { filer: Filer; source: string; draft: TicketDraft; actor: string; auto?: boolean; release?: 'always' | 'refused'; forIntake?: boolean; route?: string }): Promise<FileResult> {
    if (this.busy.has(f.id) || !this.store.claimFindingTicket(f.id, this.owner)) return { ok: false, why: 'taken', finding: this.store.getFinding(f.id) ?? f };
    this.busy.add(f.id);
    const by = o.auto ? { by: 'auto' as const } : {};
    try {
      let made: { key: string; url?: string; labels?: string[]; note?: string };
      try { made = await o.filer.create(o.draft); } catch (e) {
        const release = (o.release ?? 'always') === 'always' || refusal(e);
        if (release) this.store.releaseFindingTicket(f.id, this.owner);
        const error = (e as Error).message.slice(0, 300);
        this.store.audit({ actor: o.actor, kind: 'finding.ticket.failed', data: { id: f.id, key: f.key, tracker: o.source, error, ...by, ...(release ? {} : { held: true }) } });
        return { ok: false, why: 'refused', error, released: release };
      }
      // the intake must never take our own ticket back as work, unless it was filed for the intake (a finding's Ticket, SPEC §5.11.5)
      if (!o.forIntake) this.store.markSeen(o.source, made.key);
      this.store.audit({ actor: o.actor, kind: 'finding.ticket', data: { id: f.id, key: f.key, ticket: made.key, tracker: o.source, ...(o.route ? { route: o.route } : {}), ...(o.forIntake ? { forIntake: true } : {}), ...(made.url ? { url: made.url } : {}), ...(made.labels ? { labels: made.labels } : {}), ...(made.note ? { note: made.note } : {}), ...by } });
      const done = this.store.ticketFinding(f.id, made.key, made.url, o.auto ? 'auto' : undefined);
      return { ok: true, finding: done ?? this.store.getFinding(f.id) ?? f, ticket: made.key, ...(made.url ? { url: made.url } : {}) };
    } finally { this.busy.delete(f.id); }
  }
}

export interface AutoFileStatus {
  /** It files now: a rule, writes allowed, no kill switch, its tracker on and able to file. */
  on: boolean;
  /** Why it does not file now (no rule, dry-run, kill switch, the tracker is off …). */
  why?: string;
  policy?: string;
  rule?: AutoFile & { perDay: number; minSeverity: Severity };
  /** The tracker the rule names: its intake, kind and where it files. */
  tracker?: { intake: string; name?: string; fileIn?: string };
  /** Tickets the rule filed today (UTC) and its cap. */
  today: number;
  perDay: number;
  /** Open findings the rule takes and has not filed: what it files next, or would file when it is not on. */
  next: { id: number; key: string; title: string; severity: Severity; to?: string; fileIn?: string; why?: string; by?: Route['by'] }[];
  /** Findings whose filing a crash cut short: a person looks in the tracker. */
  interrupted: { id: number; key: string; title: string; since: number }[];
  /** Tickets the rule drafted or filed in the last 7 days, and the newest of them. */
  week: number;
  last?: { at: number; key: string; fileIn?: string };
  /** Open findings by where they come from (bottleneck, theme, source:<operator type>…): how many, how many the rule takes, whether its kinds name it. */
  sources: { kind: string; open: number; taken: number; on: boolean }[];
}

export interface AutoFilerOptions {
  store: StateStore;
  workspace: string;
  catalogue: () => Catalogue;
  trackers: () => Tracker[];
  /** May core write outside? False in dry-run (Policy autonomy). */
  writes: () => boolean;
  filer: FindingFiler;
  /**
   * Where the tickets wait for a person (SPEC §7.2), shared with the API. Without one it keeps its own, with the
   * workspace's outbox settings: a ticket goes out alone only with `spec.outbox.auto: [new-ticket]`.
   */
  outbox?: Outbox;
  now?: () => number;
  log?: (s: string) => void;
  /** The knowledge tree (with what the learn step knows), for routing by owner; built from the catalogue when left out. */
  tree?: () => KnowledgeTree;
}

/** The auto-filing rule at work: after each flow scan and each operator read that adds findings (SPEC §5.11.3). */
export class AutoFiler {
  private running?: Promise<AutoFileRun>;
  private lastRule = '';
  private readonly now: () => number;
  readonly outbox: Outbox;
  constructor(private readonly o: AutoFilerOptions) {
    this.now = o.now ?? Date.now;
    this.outbox = o.outbox ?? new Outbox({ store: o.store, workspace: o.workspace, policy: () => outboxPolicy(o.catalogue(), o.workspace), ...(o.now ? { now: o.now } : {}) });
    // a draft of a new ticket is filed by the one filer: never twice, also against a concurrent "Create ticket"
    this.outbox.handle('file-ticket', {
      blocked: () => {
        const found = autoFileRule(this.o.catalogue(), this.o.workspace);
        if (!found) return 'no rule: the Policy has no improve.autoFile';
        const b = this.blocked(found.rule, this.tracker(found.rule));
        return 'why' in b ? b.why : undefined;
      },
      send: async (d, text, by) => {
        const found = autoFileRule(this.o.catalogue(), this.o.workspace);
        const f = d.finding !== undefined ? this.o.store.getFinding(d.finding) : undefined;
        if (!found || !f) throw new Error(found ? 'the finding is gone' : 'no rule: the Policy has no improve.autoFile');
        if (f.status !== 'open' || f.ticket) throw new Error(`the finding is ${f.status}${f.ticket ? ` (${f.ticket})` : ''}`);
        // the tracker the draft was routed to (SPEC §5.20.3), else the rule's
        const t = (d.where.source ? this.o.trackers().find((x) => x.source === d.where.source) : undefined) ?? this.tracker(found.rule);
        const b = this.blocked(found.rule, t, t ? t.source.slice(t.source.indexOf(':') + 1) : found.rule.tracker);
        if ('why' in b) throw new Error(b.why);
        const auto = by === 'auto';
        const route = typeof d.facts.route === 'string' ? d.facts.route : undefined;
        const r = await this.o.filer.file(f, { filer: b.filer, source: t!.source, draft: splitTicketText(text), actor: auto ? 'core' : by, auto, release: auto ? 'refused' : 'always', ...(route ? { route } : {}) });
        if (!r.ok) throw Object.assign(new Error(r.why === 'taken' ? 'the finding is being filed already' : r.error), { why: r.why });
        this.o.log?.(`${auto ? 'auto-filed' : `filed (sent by ${by})`} ${r.ticket} for "${f.title}"`);
        return { ref: r.ticket, ...(r.url ? { url: r.url } : {}) };
      },
    });
  }

  private sourceType = (name: string): string | undefined =>
    (this.o.catalogue().find('Source', name, this.o.workspace)?.resource as Source | undefined)?.spec.type;

  private dayStart(): number { return Math.floor(this.now() / DAY) * DAY; }

  /** Today's rows of these kinds that the rule wrote (by: auto). */
  private today(kinds: string[]): Record<string, unknown>[] {
    return this.o.store.auditOf(kinds, { sinceMs: this.dayStart() }).map((r) => (r.data ?? {}) as Record<string, unknown>).filter((d) => d.by === 'auto');
  }

  private tracker(rule: AutoFile): Tracker | undefined {
    const all = this.o.trackers();
    // an Intake that lists repositories: its first repository with the role tickets (routing by owner: SPEC §5.20.3)
    return all.find((t) => t.source.slice(t.source.indexOf(':') + 1) === rule.tracker) ?? all.find((t) => t.via === rule.tracker);
  }

  /** Where the rule files each finding (SPEC §5.20.3): its rules, the owner up the tree, the default. */
  private router(rule: AutoFile): (f: Finding) => Route {
    const cat = this.o.catalogue();
    const tree = this.o.tree?.() ?? new KnowledgeTree(cat, this.o.workspace);
    const trackers = this.o.trackers();
    const owners = ticketOwners(cat, this.o.workspace, tree);
    return (f) => routeFinding(f, rule, { tree, trackers, owners, sourceType: this.sourceType });
  }

  /** The open findings the rule takes, most severe first, then as Improve lists them. */
  private candidates(rule: AutoFile): Finding[] {
    // a finding a person muted is never filed by the rule (SPEC §5.11.5)
    const get = (k: string) => this.o.store.getMute(this.o.workspace, k);
    const muted = (f: Finding) => { const m = get(f.key) ?? scopedMuteOf(get, f); return !!m && (m.until === null || m.until > this.now()); };
    const all = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => autoFileMatches(f, rule, this.sourceType) && !muted(f));
    return all.map((f, i) => ({ f, i, s: RANK[findingSeverity(f)] })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.f);
  }

  /** What stops it from filing now, if anything. */
  private blocked(rule: AutoFile, t: Tracker | undefined, name = rule.tracker): { why: string; filer?: Filer } | { filer: Filer } {
    const filer = t?.filer?.({ ...(rule.project ? { project: rule.project } : {}), ...(rule.issueType ? { issueType: rule.issueType } : {}), ...(rule.labels?.length ? { labels: rule.labels } : {}) });
    const keep = filer ? { filer } : {};
    if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) return { why: 'the kill switch is on', ...keep };
    if (!this.o.writes()) return { why: 'dry-run: the Policy autonomy writes nothing outside', ...keep };
    if (!t) return { why: `intake ${name} is not connected` };
    if (!(t.enabled?.() ?? true)) return { why: `intake ${name} is off`, ...keep };
    if (!filer) return { why: `intake ${name} cannot file with this rule` };
    return { filer };
  }

  status(): AutoFileStatus {
    const found = autoFileRule(this.o.catalogue(), this.o.workspace);
    const interrupted = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => this.o.filer.interrupted(f))
      .map((f) => ({ id: f.id, key: f.key, title: f.title, since: f.filing!.at }));
    const weekRows = this.o.store.auditOf(['finding.autofile.drafted'], { sinceMs: this.now() - 7 * DAY }).filter((r) => (r.data as Record<string, unknown> | null)?.by === 'auto');
    const lastRow = weekRows.reduce<typeof weekRows[number] | undefined>((m, r) => (!m || r.at > m.at ? r : m), undefined);
    const ld = (lastRow?.data ?? {}) as Record<string, unknown>;
    const seen = { week: weekRows.length, ...(lastRow ? { last: { at: lastRow.at, key: String(ld.key ?? ''), ...(typeof ld.fileIn === 'string' ? { fileIn: ld.fileIn } : {}) } } : {}) };
    const open = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => !f.ticket);
    const bySource = (rule?: AutoFile) => {
      const m = new Map<string, { kind: string; open: number; taken: number; on: boolean }>();
      for (const f of open) {
        const ks = findingKinds(f, this.sourceType);
        const k = ks[ks.length - 1]!;
        const row = m.get(k) ?? { kind: k, open: 0, taken: 0, on: !!rule && rule.kinds.some((x) => ks.includes(x)) };
        row.open += 1;
        if (rule && autoFileMatches(f, rule, this.sourceType)) row.taken += 1;
        m.set(k, row);
      }
      if (rule) for (const k of rule.kinds) if (![...m.values()].some((r) => r.kind === k || (k === 'source' && r.kind.startsWith('source:') && r.kind !== 'source:alertmanager' && r.kind !== 'source:datadog'))) m.set(k, { kind: k, open: 0, taken: 0, on: true });
      return [...m.values()].sort((a, b) => Number(b.on) - Number(a.on) || b.open - a.open || a.kind.localeCompare(b.kind));
    };
    if (!found) return { on: false, why: 'no rule: the Policy has no improve.autoFile', today: 0, perDay: 0, next: [], interrupted, ...seen, sources: bySource() };
    const { rule, policy } = found;
    const perDay = rule.perDay ?? 5;
    const t = this.tracker(rule);
    const b = this.blocked(rule, t);
    const route = this.router(rule);
    const next = this.candidates(rule).filter((f) => !f.filing).map((f) => {
      const r = route(f);
      return { id: f.id, key: f.key, title: f.title, severity: findingSeverity(f), to: r.to, ...(r.tracker?.fileIn ? { fileIn: r.tracker.fileIn } : {}), why: r.why, by: r.by };
    });
    return {
      on: !('why' in b), ...('why' in b ? { why: b.why } : {}), policy,
      rule: { ...rule, perDay, minSeverity: rule.minSeverity ?? 'medium' },
      tracker: { intake: rule.tracker, ...(t ? { name: t.name } : {}), ...(b.filer ? { fileIn: b.filer.fileIn } : t?.fileIn ? { fileIn: t.fileIn } : {}) },
      today: this.drafted().size, perDay, next, interrupted, ...seen, sources: bySource(rule),
    };
  }

  /**
   * A draft of the rule whose finding is gone (what it found went away) waits for nobody: it is discarded, so the Inbox does
   * not keep a ticket for a problem that is over. A draft whose finding is only resolved stays (out of the Inbox, see
   * isAutoDraftMoot): when the finding opens again it is the same draft, never a second one.
   */
  private sweep(): void {
    const ws = this.o.workspace;
    for (const d of this.o.store.listOutbox({ workspace: ws, status: 'draft' })) {
      if (!d.once.startsWith(`autofile:${ws}:`) || d.finding === undefined || this.o.store.getFinding(d.finding)) continue;
      try { this.outbox.discard(d.id, 'auto'); } catch (e) { if (!(e instanceof OutboxError)) throw e; }
    }
  }

  /** Findings the rule drafted (or filed) today: what counts against `perDay`. */
  private drafted(): Set<number> {
    return new Set(this.today(['finding.autofile.drafted']).map((d) => Number(d.id)));
  }

  /** Should the loop run it now? The rule changed, or a finding was added or updated since then. */
  due(sinceMs: number): boolean {
    const found = autoFileRule(this.o.catalogue(), this.o.workspace);
    const mark = JSON.stringify(found ?? null);
    if (mark !== this.lastRule) return true;
    return !!found && this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).some((f) => f.last >= sinceMs);
  }

  /** File every open finding the rule takes and that has no ticket yet, up to the day's cap. Never two at once. */
  run(): Promise<AutoFileRun> {
    this.running ??= this.pass().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async pass(): Promise<AutoFileRun> {
    const out: AutoFileRun = { filed: [], drafted: [], wouldFile: [], skipped: [], failed: [] };
    this.sweep();
    const found = autoFileRule(this.o.catalogue(), this.o.workspace);
    this.lastRule = JSON.stringify(found ?? null);
    if (!found) return out;
    const { rule, policy } = found;
    // a filing a crash cut short is never filed again by itself
    const list = this.candidates(rule).filter((f) => !f.filing);
    if (!list.length) return out;
    const t = this.tracker(rule);
    const b = this.blocked(rule, t);
    const where = b.filer?.fileIn ?? t?.fileIn ?? `intake ${rule.tracker}`;
    const route = this.router(rule);
    // a kill switch or dry-run stops all of them; a routed repository that is off or cannot file stops only its own
    const routing = rule.route === 'owner' || !!rule.rules?.length;
    const global = 'why' in b && (!routing || this.o.store.isDenied([`workspace:${this.o.workspace}`]) || !this.o.writes());
    if (global && 'why' in b) {
      // nothing is written outside; each finding it would file is audited once a day
      const told = new Set(this.today(['finding.autofile.dry-run']).map((d) => d.id));
      for (const f of list) {
        out.wouldFile.push(f.key);
        if (told.has(f.id)) continue;
        const r = route(f);
        const at = r.tracker?.fileIn ?? where;
        this.o.store.audit({ actor: 'core', kind: 'finding.autofile.dry-run', data: { id: f.id, key: f.key, title: f.title, severity: findingSeverity(f), fileIn: at, why: b.why, route: r.why, by: 'auto' } });
        this.o.log?.(`auto-filing (${b.why}): would file "${f.title}" in ${at}`);
      }
      return out;
    }
    const perDay = rule.perDay ?? 5;
    const drafted = this.drafted();
    // a finding the tracker refused today waits for tomorrow: no retry on every read
    const failed = new Set(this.today(['finding.ticket.failed']).map((d) => d.id));
    const skippedToday = new Set(this.today(['finding.autofile.skipped']).map((d) => d.id));
    const ws = this.o.workspace;
    const link = (f: Finding) => findingLink(this.o.catalogue(), ws, f.key);
    for (const f of list) {
      if (failed.has(f.id)) continue;
      const once = `autofile:${ws}:${f.id}`;
      const known = this.o.store.outboxByOnce(once);
      // drafted before: a person decides (or it waits for its send); never a second draft, also not after a Discard
      if (known && (known.status !== 'draft' || !this.outbox.isAuto('new-ticket'))) continue;
      if (!known && !drafted.has(f.id) && drafted.size >= perDay) {
        out.skipped.push(f.key);
        if (!skippedToday.has(f.id)) this.o.store.audit({ actor: 'core', kind: 'finding.autofile.skipped', data: { id: f.id, key: f.key, reason: `over the cap: ${perDay} ticket(s) a day`, by: 'auto' } });
        continue;
      }
      const ro = route(f);
      const ft = ro.tracker;
      const fb = ft === t ? b : this.blocked(rule, ft, ro.to);
      if ('why' in fb) {
        // the repository it is routed to cannot take it now: it waits, told once a day
        out.wouldFile.push(f.key);
        if (!skippedToday.has(f.id)) this.o.store.audit({ actor: 'core', kind: 'finding.autofile.skipped', data: { id: f.id, key: f.key, reason: `${ro.why}, but ${fb.why}`, by: 'auto' } });
        continue;
      }
      const at = fb.filer.fileIn;
      const draft = autoTicketDraft(f, policy, link(f), !this.outbox.isAuto('new-ticket'), ro.by === 'default' && !rule.route && !rule.rules?.length ? undefined : ro.why);
      if (!known) { drafted.add(f.id); this.o.store.audit({ actor: 'core', kind: 'finding.autofile.drafted', data: { id: f.id, key: f.key, fileIn: at, route: ro.why, by: 'auto' } }); }
      try {
        const r = await this.outbox.queue({
          workspace: ws, once, target: ft!.name.toLowerCase(), where: { via: 'file-ticket', source: ft!.source, label: at }, kind: 'new-ticket', finding: f.id,
          facts: { title: draft.summary, body: draft.description, severity: findingSeverity(f), finding: f.key, route: ro.why }, author: 'improve', context: [draft.summary],
        });
        if (r.sent) { const k = this.o.store.getFinding(f.id)?.ticket; if (k) out.filed.push(k); }
        else if (r.draft.status === 'draft') { out.drafted.push(f.key); if (!known) this.o.log?.(`auto-filing: "${f.title}" waits in To send`); }
      } catch (e) {
        if (!(e instanceof OutboxError)) throw e;
        out.failed.push(f.key);
        this.o.log?.(`auto-filing "${f.title}": ${e.message}`);
      }
    }
    return out;
  }
}

export interface AutoFileRun {
  /** Keys of the tickets filed (only a rule whose tickets go out alone: `spec.outbox.auto: [new-ticket]`). */
  filed: string[];
  /** Findings whose ticket waits in Inbox → To send for a person. */
  drafted: string[];
  /** Findings it would have filed (dry-run, kill switch, tracker off). */
  wouldFile: string[];
  /** Findings over the day's cap. */
  skipped: string[];
  failed: string[];
}

/** A ticket the rule drafted for a finding that is no longer open (resolved, gone, filed or dismissed): nothing to send now. */
export function isAutoDraftMoot(d: Pick<OutboxDraft, 'once' | 'finding'>, finding: (id: number) => Finding | undefined): boolean {
  if (!d.once.startsWith('autofile:') || d.finding === undefined) return false;
  return finding(d.finding)?.status !== 'open';
}
