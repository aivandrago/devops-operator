/**
 * Templates and starter packs in a workspace (docs/settings.md "Templates and starter packs"): what a template or a pack
 * would make here, and making it through the normal save of Settings. Nothing goes around the tiers: a W1 item becomes
 * a proposal for a second person, and an item that uses a proposed one waits until that proposal is decided.
 */
import { randomUUID } from 'node:crypto';
import { TO_FILL, expandItems, knowledgeItems, loadTemplates, packItems, renderTemplate, templateSummary, toYaml, type TemplateCatalogue } from '@devops-operator/resources';
import type { Settings } from './settings.js';

type Doc = Record<string, unknown>;

export type PlanAction = 'create' | 'propose' | 'after' | 'skip' | 'error';

export interface PlanItem {
  template: string;
  kind: string;
  name: string;
  title: string;
  /** create: in force when saved; propose: a second person approves; after: made once the proposals before it are
   * decided; skip: a resource of this name is there already; error: it would not load. */
  action: PlanAction;
  /** Why it is W1, why it waits, or what is wrong. */
  why: string[];
  /** The resource this one was added for (a need), if not asked for itself. */
  neededBy?: string;
  doc: Doc;
}

export interface Plan {
  items: PlanItem[];
  /** Per input of the template or pack: what is wrong with it. */
  problems: Record<string, string>;
  errors: string[];
}

export interface ApplyResult {
  template: string;
  kind: string;
  name: string;
  status: 'saved' | 'proposed' | 'waiting' | 'skipped' | 'failed';
  version?: number;
  proposal?: number;
  why?: string;
}

export interface TemplateRequest {
  template?: string;
  pack?: string;
  inputs?: Record<string, unknown>;
  /** Also what the template needs and the workspace lacks (default true). */
  withNeeds?: boolean;
}

/** A starter fact of a knowledge template: proposed (to review), with its `[to fill: …]` parts. */
export interface PlannedFact { node: string; text: string; always: boolean }

export interface FactResult extends PlannedFact { status: 'proposed' | 'failed'; id?: number; why?: string }

/** Adds a starter fact as a proposal (KnowledgeView.draft); throws when it cannot. */
export type AddFact = (f: PlannedFact) => { id: number };

export class TemplateError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export class Templates {
  readonly catalogue: TemplateCatalogue;

  constructor(private readonly o: { settings: () => Settings; catalogue?: TemplateCatalogue }) {
    this.catalogue = o.catalogue ?? loadTemplates();
  }

  private template(id: string) {
    const t = this.catalogue.templates.find((x) => x.id === id);
    if (!t) throw new TemplateError(`no template ${id}`, 404);
    return t;
  }

  /** A free name: the default, else the default with -2, -3, … */
  freeName(kind: string, base: string): string {
    const s = this.o.settings();
    let n = base;
    for (let i = 2; s.has(kind, n); i++) n = `${base}-${i}`;
    return n;
  }

  list() {
    const s = this.o.settings();
    return {
      templates: this.catalogue.templates.map((t) => {
        const def = String(t.inputs.find((i) => i.name === 'name')?.default ?? '');
        return { ...templateSummary(t), exists: !!def && s.has(t.kind, def) };
      }),
      packs: this.catalogue.packs.map((p) => ({ id: p.id, title: p.title, description: p.description, tags: p.tags, inputs: p.inputs, size: p.items.length })),
      knowledge: this.catalogue.knowledge.map((k) => ({ id: k.id, scope: k.scope, title: k.title, description: k.description, tags: k.tags, inputs: k.inputs, size: k.items.length, facts: k.facts.length })),
      waiting: s.waiting().map((w) => ({ kind: w.kind, name: w.name, by: w.by, at: w.at, after: w.after })),
      errors: this.catalogue.errors,
    };
  }

  /** One template with these inputs: the resource, its YAML, what it needs and whether the workspace has it. */
  render(id: string, given: Record<string, unknown> = {}) {
    const t = this.template(id);
    const s = this.o.settings();
    const def = t.inputs.find((i) => i.name === 'name')?.default;
    const inputs = { ...given };
    if (inputs.name === undefined && typeof def === 'string') inputs.name = this.freeName(t.kind, def);
    const r = renderTemplate(t, inputs);
    return {
      template: templateSummary(t), kind: r.kind, name: r.name, values: r.values, problems: r.problems, doc: r.doc, yaml: toYaml(r.doc),
      exists: !!r.name && s.has(r.kind, r.name),
      needs: r.needs.map((n) => ({ kind: n.kind, name: n.name, template: n.template, have: s.has(n.kind, n.name) })),
    };
  }

  private items(req: TemplateRequest): { list: { template: string; inputs?: Record<string, unknown> }[]; problems: Record<string, string> } {
    if (req.pack) {
      const p = this.catalogue.packs.find((x) => x.id === req.pack);
      if (!p) throw new TemplateError(`no pack ${req.pack}`, 404);
      const { items, problems } = packItems(p, req.inputs ?? {});
      return { list: items, problems };
    }
    if (!req.template) throw new TemplateError('template or pack', 400);
    this.template(req.template);
    return { list: [{ template: req.template, inputs: req.inputs ?? {} }], problems: {} };
  }

  /** What a template or pack would do here, item by item, in the order it is made. Saves nothing. */
  plan(req: TemplateRequest): Plan {
    const { list, problems } = this.items(req);
    return this.planList(list, problems, req.withNeeds !== false);
  }

  private planList(list: { template: string; inputs?: Record<string, unknown> }[], problems: Record<string, string>, withNeeds: boolean): Plan {
    const s = this.o.settings();
    const x = expandItems(this.catalogue, list, (k, n) => !withNeeds || s.has(k, n));
    const all: Doc[] = [];
    const now: Doc[] = [];
    const items: PlanItem[] = [];
    for (const r of x.items) {
      const title = this.catalogue.templates.find((t) => t.id === r.template)?.title ?? r.template;
      const base = { template: r.template, kind: r.kind, name: r.name, title, ...(r.neededBy ? { neededBy: r.neededBy } : {}) };
      const own = Object.entries(r.problems).map(([k, v]) => `${k}: ${v}`);
      if (own.length) { items.push({ ...base, action: 'error', why: own, doc: r.doc }); Object.assign(problems, r.problems); continue; }
      if (s.has(r.kind, r.name)) { items.push({ ...base, action: 'skip', why: ['a resource of this name is there already; it is left as it is'], doc: r.doc }); continue; }
      // as if everything before it were in force: does it load at all?
      const whole = s.check({ doc: r.doc }, all);
      if (!whole.ok) { items.push({ ...base, action: 'error', why: [...whole.errors, ...whole.breaks.map((b) => `breaks ${b}`)], doc: whole.doc ?? r.doc }); continue; }
      const doc = whole.doc!;
      all.push(doc);
      // with only what is in force at once: can it be made now, or does it wait for a proposal before it?
      const real = s.check({ doc }, now);
      if (real.ok) {
        if (real.tier === 'W1') items.push({ ...base, action: 'propose', why: real.why, doc });
        else { items.push({ ...base, action: 'create', why: [], doc }); now.push(doc); }
      } else {
        items.push({ ...base, action: 'after', why: ['uses resources above that wait for a second person; it is made when they are approved'], doc });
      }
    }
    return { items, problems, errors: x.errors };
  }

  /** Make a plan: saved, proposed or waiting, item by item; the same checks as any save. */
  apply(req: TemplateRequest, by: string, why?: string): { results: ApplyResult[]; problems: Record<string, string> } {
    return this.applyPlan(this.plan(req), by, why?.trim() || (req.pack ? `starter pack ${req.pack}` : `template ${req.template}`));
  }

  private applyPlan(plan: Plan, by: string, reason: string): { results: ApplyResult[]; problems: Record<string, string> } {
    const s = this.o.settings();
    if (Object.keys(plan.problems).length) throw new TemplateError(`fix the inputs: ${Object.entries(plan.problems).map(([k, v]) => `${k}: ${v}`).join('; ')}`, 422);
    if (plan.errors.length) throw new TemplateError(plan.errors.join('; '), 422);
    const group = randomUUID();
    const proposals: number[] = [];
    const results: ApplyResult[] = [];
    for (const it of plan.items) {
      const head = { template: it.template, kind: it.kind, name: it.name };
      if (it.action === 'skip') { results.push({ ...head, status: 'skipped', why: it.why[0]! }); continue; }
      if (it.action === 'error') { results.push({ ...head, status: 'failed', why: it.why.join('; ') }); continue; }
      if (it.action === 'after') {
        if (!proposals.length) { results.push({ ...head, status: 'failed', why: 'what it uses could not be made' }); continue; }
        s.wait(group, proposals, it.doc, by, reason);
        results.push({ ...head, status: 'waiting', why: `made when #${proposals.join(', #')} ${proposals.length === 1 ? 'is' : 'are'} approved` });
        continue;
      }
      try {
        const r = s.save({ doc: it.doc }, by, reason);
        if (r.status === 'proposed') { proposals.push(r.id); results.push({ ...head, status: 'proposed', proposal: r.id, why: r.why.join('; ') }); }
        else results.push({ ...head, status: 'saved', version: r.version });
      } catch (e) {
        results.push({ ...head, status: 'failed', why: (e as Error).message });
      }
    }
    return { results, problems: plan.problems };
  }

  // ---------------------------------------------------------------- knowledge templates
  private knowledgeTemplate(id: string) {
    const k = this.catalogue.knowledge.find((x) => x.id === id);
    if (!k) throw new TemplateError(`no knowledge template ${id}`, 404);
    return k;
  }

  /**
   * What a knowledge template would make here: its OrgUnits and Services (as a pack's items, with the same checks) and
   * its starter facts, which come as proposals with `[to fill: …]` parts. Saves nothing.
   */
  knowledgePlan(id: string, inputs: Record<string, unknown> = {}): Plan & { facts: PlannedFact[] } {
    const k = this.knowledgeTemplate(id);
    const { items, problems, facts } = knowledgeItems(k, inputs);
    const plan = this.planList(items, problems, true);
    return { ...plan, facts };
  }

  /**
   * Make a knowledge template: the tree items through the normal save (a person's save: OrgUnits and Services are in
   * force at once), then each starter fact as a proposal on its node. A fact whose node is not there is not made.
   */
  knowledgeApply(id: string, inputs: Record<string, unknown>, by: string, addFact: AddFact, why?: string): { results: ApplyResult[]; facts: FactResult[]; problems: Record<string, string> } {
    const plan = this.knowledgePlan(id, inputs);
    const { results, problems } = this.applyPlan(plan, by, why?.trim() || `knowledge template ${id}`);
    const facts: FactResult[] = [];
    for (const f of plan.facts) {
      if (!TO_FILL.test(f.text)) { facts.push({ ...f, status: 'failed', why: 'a starter fact has a [to fill: …] part' }); continue; }
      try { facts.push({ ...f, status: 'proposed', id: addFact(f).id }); } catch (e) { facts.push({ ...f, status: 'failed', why: (e as Error).message }); }
    }
    return { results, facts, problems };
  }
}
