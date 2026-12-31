/**
 * The knowledge vacuum (SPEC §5.6.7): like a database's autovacuum, it tidies the knowledge by itself.
 *
 * - **When.** Nightly at `at` (UTC, 03:00), and early when `newLearned` items were learned since its last run or more
 *   than `dupRatio` of the facts sit in possible duplicates; never inside `quiet` (a maintenance window); at most once
 *   an hour. "Run now" on the Knowledge page runs it at once.
 * - **Cheap pass first, no model:** the same text once normalised, and a learned node that is a configured one.
 * - **Then the model, only for near duplicates**, a part of the tree at a time and only where facts changed (the review
 *   help's pass), within `usdPerDay` (stage `vacuum` in Spend).
 * - **Alone only when safe:** exact duplicates (the confirmed / a person's one is kept), near duplicates the model is at
 *   least `autoMerge` sure of with no person's fact among them; a learned fact nobody read for `staleDays` that a newer
 *   fact says better (archived); a learned link whose end is gone (archived). A conflict, or anything less sure, is never
 *   done alone: it stays a card under To review. A fact a person wrote or confirmed is only ever touched as an exact
 *   duplicate, and then it is the one kept.
 * - **Undo.** Every action is a combine of the run (`knowledge_combines.run`): one action or the whole run is undone.
 *   Archiving is soft (retired, rejected): nothing is deleted.
 * - **Dry run** (`dryRun`, on by default): the run only reports what it would do.
 */
import type { Catalogue, Policy, Workspace } from '@devops-operator/resources';
import type { Combine, Fact, KnowledgeStore, StateStore } from '@devops-operator/state';
import { KnowledgeError } from '@devops-operator/state';
import { KnowledgeTree } from './knowledge.js';
import type { DupGroup, Reviewer } from './knowledge-review.js';
import { words } from './knowledge-review.js';

export interface VacuumSettings { enabled: boolean; dryRun: boolean; at: string; quiet: string | null; newLearned: number; dupRatio: number; autoMerge: number; staleDays: number; usdPerDay: number }
export const VACUUM_DEFAULTS: VacuumSettings = { enabled: true, dryRun: true, at: '03:00', quiet: null, newLearned: 25, dupRatio: 0.1, autoMerge: 0.9, staleDays: 60, usdPerDay: 0.1 };

/** The vacuum settings of a profile: the Workspace's `context.vacuum`, the Policy's on top; and where they live. */
export function vacuumSettings(cat: Catalogue, workspace: string): VacuumSettings & { policy: { name: string; workspace: string | null } | null } {
  const ws = cat.find('Workspace', workspace, workspace)?.resource as Workspace | undefined;
  const polE = cat.find('Policy', ws?.spec.policy ?? 'default', workspace);
  const pol = polE?.resource as Policy | undefined;
  const v = { ...(ws?.spec.context?.vacuum ?? {}), ...(pol?.spec.context?.vacuum ?? {}) };
  return { ...VACUUM_DEFAULTS, ...Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined)), policy: polE ? { name: polE.name, workspace: polE.workspace ?? null } : null } as VacuumSettings & { policy: { name: string; workspace: string | null } | null };
}

export interface VacuumAction {
  /** The combine that did it (none in a dry run). */
  combine?: number;
  kind: 'merge' | 'archive';
  why: string;
  keep?: string;
  items: string[];
  text?: string;
  undone?: boolean;
}
export interface VacuumRun {
  run: string;
  at: number;
  by: string;
  trigger: 'schedule' | 'learned' | 'duplicates' | 'now';
  dry: boolean;
  actions: VacuumAction[];
  merged: number;
  archived: number;
  /** Groups left for a person: conflicts and the less sure. */
  left: number;
  costUsd: number;
  stopped?: string;
}

export interface VacuumOptions {
  store: StateStore;
  know: KnowledgeStore;
  workspace: string;
  catalogue: () => Catalogue;
  reviewer: Reviewer;
  /** Why the model may not be called (the kill switch, the profile's daily budget). */
  blocked?: () => string | undefined;
  now?: () => number;
  log?: (s: string) => void;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const money = (n: number) => Math.round(n * 1e6) / 1e6;
const minutes = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h! * 60 + m!; };

export class Vacuum {
  private busy = false;
  private checked: number;

  // the first look is ten minutes after the start: a boot does not run it
  constructor(private readonly o: VacuumOptions) { this.checked = (o.now ?? Date.now)(); }

  private get now(): number { return (this.o.now ?? Date.now)(); }
  settings() { return vacuumSettings(this.o.catalogue(), this.o.workspace); }

  private runs(limit = 20): VacuumRun[] {
    return this.o.store.auditOf(['knowledge.vacuum'], { sinceMs: this.now - 30 * DAY }).filter((r) => (r.data as { workspace?: string }).workspace === this.o.workspace)
      .map((r) => r.data as unknown as VacuumRun).sort((a, b) => b.at - a.at).slice(0, limit);
  }
  last(): VacuumRun | undefined { return this.runs(1)[0]; }

  /** What the vacuum spent on the model today (UTC day). */
  spentToday(): number {
    const day = Math.floor(this.now / DAY) * DAY;
    let usd = 0;
    for (const r of this.o.store.auditOf(['model.usage'], { sinceMs: day })) {
      const d = r.data as { what?: string; costUsd?: number; workspace?: string };
      if (d.what === 'vacuum' && (d.workspace ?? this.o.workspace) === this.o.workspace) usd += d.costUsd ?? 0;
    }
    return money(usd);
  }

  private inQuiet(t: number, quiet: string | null): boolean {
    if (!quiet) return false;
    const [a, b] = quiet.split('-').map(minutes);
    const m = Math.floor((t % DAY) / 60_000);
    return a! <= b! ? m >= a! && m < b! : m >= a! || m < b!;
  }

  /** The next nightly run, outside the quiet window. */
  next(): number {
    const s = this.settings();
    const day = Math.floor(this.now / DAY) * DAY;
    let t = day + minutes(s.at) * 60_000;
    const last = this.last();
    if (t <= this.now && last && last.at >= t) t += DAY;
    else if (t <= this.now) t = this.now;
    while (this.inQuiet(t, s.quiet)) t += 15 * 60_000;
    return t;
  }

  /** Why a run is due now, or undefined: the night, many new learned items, many duplicates. Checked every ten minutes. */
  due(): VacuumRun['trigger'] | undefined {
    const s = this.settings();
    if (!s.enabled || this.inQuiet(this.now, s.quiet)) return undefined;
    const last = this.last();
    if (last && this.now - last.at < HOUR) return undefined;
    const day = Math.floor(this.now / DAY) * DAY;
    const nightly = day + minutes(s.at) * 60_000;
    if (this.now >= nightly && (!last || last.at < nightly)) return 'schedule';
    const since = last?.at ?? 0;
    const learned = this.o.know.listFacts({ limit: 5000 }).filter((f) => f.source.kind === 'learned' && f.created > since).length
      + this.o.know.listLearned({ since, limit: 5000 }).filter((i) => i.created > since).length;
    if (learned >= s.newLearned) return 'learned';
    const facts = this.o.know.listFacts({ status: ['proposed', 'confirmed'], limit: 5000 }).length;
    const inGroups = this.o.reviewer.groups().reduce((n, g) => n + g.members.filter((m) => m.kind === 'fact').length, 0);
    if (facts >= 10 && inGroups / facts > s.dupRatio) return 'duplicates';
    return undefined;
  }

  /** The daemon's hook: run when due (at most every ten minutes to check). */
  async tick(): Promise<VacuumRun | undefined> {
    if (this.busy || this.now - this.checked < 10 * 60_000) return undefined;
    this.checked = this.now;
    const why = this.due();
    return why ? this.run('vacuum', why) : undefined;
  }

  /** A learned fact nobody read for staleDays that a newer confirmed fact on its node says (nearly all of its words). */
  private stale(s: VacuumSettings): { fact: Fact; by: Fact }[] {
    const old = this.now - s.staleDays * DAY;
    const confirmed = this.o.know.listFacts({ status: ['confirmed'], limit: 5000 });
    const out: { fact: Fact; by: Fact }[] = [];
    for (const f of confirmed) {
      if (f.source.kind !== 'learned' || f.created > old || (f.lastRead ?? 0) > old || (f.decidedBy && !['core', 'learn', f.source.by].includes(f.decidedBy))) continue;
      const w = words(f.text);
      if (w.size < 3) continue;
      const by = confirmed.find((g) => g.id !== f.id && g.node === f.node && g.created > f.created && (() => { const x = words(g.text); let n = 0; for (const t of w) if (x.has(t)) n++; return n / w.size >= 0.8; })());
      if (by) out.push({ fact: f, by });
    }
    return out;
  }

  /** Learned links whose end is not a node of the tree any more. */
  private orphans(): { id: number; why: string }[] {
    const tree = new KnowledgeTree(this.o.catalogue(), this.o.workspace, this.o.know);
    return this.o.know.listLearned({ kind: 'edge', status: ['accepted', 'review'] }).filter((e) => !tree.nodes.has(e.node) || !tree.nodes.has(e.target!))
      .map((e) => ({ id: e.id, why: `its end ${tree.nodes.has(e.node) ? e.target : e.node} is gone` }));
  }

  /** One run. Dry: only the report. */
  async run(by: string, trigger: VacuumRun['trigger'] = 'now', o: { dry?: boolean } = {}): Promise<VacuumRun> {
    if (this.busy) throw new KnowledgeError(409, 'the vacuum is running: wait for it');
    this.busy = true;
    const s = this.settings();
    const dry = o.dry ?? s.dryRun;
    const run: VacuumRun = { run: `vac-${this.now.toString(36)}`, at: this.now, by, trigger, dry, actions: [], merged: 0, archived: 0, left: 0, costUsd: 0 };
    try {
      if (!dry && this.o.store.isDenied([`workspace:${this.o.workspace}`])) { run.stopped = 'the kill switch is on'; return run; }
      const act = (a: VacuumAction, c: () => Combine) => {
        if (!dry) { try { a.combine = c().id; } catch (e) { this.o.log?.(`vacuum ${a.items.join(',')}: ${(e as Error).message}`); return; } }
        run.actions.push(a);
        if (a.kind === 'merge') run.merged += a.items.length; else run.archived += a.items.length;
      };
      const handled = new Set<string>();
      const doGroups = (gs: DupGroup[], pass: 'exact' | 'model') => {
        for (const g of gs) {
          if (g.members.some((m) => handled.has(m.ref))) continue;
          const auto = g.safe && (pass === 'exact' ? g.how === 'exact' || g.how === 'name' : g.how === 'model' && g.confidence >= s.autoMerge);
          if (!auto) continue;
          const items = g.members.map((m) => m.ref).filter((r) => r !== g.keep);
          const isFact = g.members.every((m) => m.kind === 'fact');
          const text = isFact && g.how === 'model' && g.merged && !g.members.find((m) => m.ref === g.keep)!.person ? g.merged : undefined;
          g.members.forEach((m) => handled.add(m.ref));
          act({ kind: 'merge', why: g.how === 'exact' ? 'the same text' : g.how === 'name' ? 'the same node' : `near duplicate (${Math.round(g.confidence * 100)}% sure): ${g.why}`, keep: g.keep, items, ...(text ? { text } : {}) },
            () => this.o.know.combine({ action: 'merge', keep: g.keep, items, ...(text ? { text } : {}), by: 'vacuum', run: run.run, note: g.why }));
        }
      };
      // 1. no model: the same text, the same node
      doGroups(this.o.reviewer.groups(), 'exact');
      // 2. the model, near duplicates only, within the day's budget
      const blocked = () => this.o.blocked?.() ?? (this.spentToday() + this.o.reviewer.perCallUsd() > s.usdPerDay ? `the vacuum budget of today is spent ($${this.spentToday()} of $${s.usdPerDay})` : undefined);
      if (s.usdPerDay > 0 && !blocked()) {
        const d = await this.o.reviewer.dedupe('vacuum', Math.max(0, s.usdPerDay - this.spentToday()), { what: 'vacuum', blocked });
        run.costUsd = d.spent;
        if (d.stopped) run.stopped = d.stopped;
      } else if (s.usdPerDay > 0) run.stopped = blocked();
      doGroups(this.o.reviewer.groups(), 'model');
      if (!dry) this.o.reviewer.markScopes();
      // 3. stale learned facts a newer one says better
      for (const { fact, by: newer } of this.stale(s)) {
        const ref = `F${fact.id}`;
        if (handled.has(ref)) continue;
        handled.add(ref);
        act({ kind: 'archive', why: `not read for ${s.staleDays} days; F${newer.id} says it, newer`, items: [ref] }, () => this.o.know.combine({ action: 'archive', items: [ref], by: 'vacuum', run: run.run, note: `stale: F${newer.id} says it` }));
      }
      // 4. learned links whose end is gone
      for (const e of this.orphans()) act({ kind: 'archive', why: `a learned link: ${e.why}`, items: [`L${e.id}`] }, () => this.o.know.combine({ action: 'archive', items: [`L${e.id}`], by: 'vacuum', run: run.run, note: e.why }));
      run.left = this.o.reviewer.groups().filter((g) => !g.members.some((m) => handled.has(m.ref))).length;
      return run;
    } finally {
      this.busy = false;
      this.o.store.audit({ actor: by, kind: 'knowledge.vacuum', data: { workspace: this.o.workspace, ...run, costUsd: money(run.costUsd) } as unknown as Record<string, unknown> });
    }
  }

  /** Run now, in the background (a run with the model may take a while): the panel shows it running, then its report. */
  start(by: string, o: { dry?: boolean } = {}): { started: true; dry: boolean } {
    if (this.busy) throw new KnowledgeError(409, 'the vacuum is running: wait for it');
    const dry = o.dry ?? this.settings().dryRun;
    void this.run(by, 'now', { dry }).catch((e) => this.o.log?.(`vacuum: ${(e as Error).message}`));
    return { started: true, dry };
  }
  /** Wait for a run in the background (tests). */
  async settle(): Promise<void> { while (this.busy) await new Promise((r) => setTimeout(r, 5)); }

  /** Undo one action, or every action of a run (newest first; one changed since is left and said). */
  undo(by: string, o: { run?: string; combine?: number }) {
    const done: number[] = [];
    const failed: { combine: number; why: string }[] = [];
    const list = o.combine ? [this.o.know.getCombine(o.combine)].filter((c): c is Combine => !!c && !!c.run) : o.run ? this.o.know.listCombines({ run: o.run, limit: 5000 }) : [];
    if (!list.length) throw new KnowledgeError(404, 'no such vacuum action');
    for (const c of list.sort((a, b) => b.id - a.id)) {
      if (c.undone) continue;
      try { this.o.know.undoCombine(c.id, by); done.push(c.id); } catch (e) { failed.push({ combine: c.id, why: (e as Error).message }); }
    }
    this.o.store.audit({ actor: by, kind: 'knowledge.vacuum.undo', data: { workspace: this.o.workspace, ...(o.run ? { run: o.run } : {}), done, failed } });
    return { done, failed };
  }

  /** The panel: settings, last runs with their actions (and which are undone), the next run, today's spend. */
  view() {
    const s = this.settings();
    const undone = new Set(this.o.know.listCombines({ since: this.now - 30 * DAY, limit: 5000 }).filter((c) => c.undone).map((c) => c.id));
    const runs = this.runs(10).map((r) => ({ ...r, actions: r.actions.map((a) => ({ ...a, undone: a.combine !== undefined && undone.has(a.combine) })) }));
    return { settings: s, runs, next: s.enabled ? this.next() : null, spentToday: this.spentToday(), running: this.busy };
  }
}
