/**
 * The template catalogue (docs/settings.md "Templates and starter packs"): ready resources shipped with devops-operator,
 * each a YAML file with `${{ input }}` places and an entry in templates/index.yaml (title, one line, kind, tags, the
 * inputs it asks for, what it needs). A starter pack is a list of templates with their inputs.
 *
 * Rendering never touches YAML text: the file is parsed first and the inputs are put into the parsed values, so an input
 * cannot add fields. A value that is exactly `${{ x }}` takes the input's type (a list stays a list); an empty optional
 * input leaves the field out. Templates hold no secrets: a Credential only names the connection that holds one.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { KINDS, type Agent } from './kinds.js';
import { scheduleRefs } from './refs.js';

export const TEMPLATES_DIR = fileURLToPath(new URL('../templates/', import.meta.url));

export type InputType = 'text' | 'name' | 'list' | 'number' | 'select' | 'ref' | 'bool' | 'schedule';
/** schedule: an agent's schedule (SPEC §5.21) as one value, the form's Schedule section. */
export type InputValue = string | number | boolean | string[] | Record<string, unknown>;

export interface TemplateInput {
  name: string;
  label: string;
  type?: InputType;
  default?: InputValue;
  hint?: string;
  /** Empty is allowed: the field it fills is left out. */
  optional?: boolean;
  /** select: [value, label]. */
  options?: [string, string][];
  /** ref: the kind of resource it names (the dashboard offers the existing ones). */
  ref?: string;
  /** A regular expression the value matches in full, and what to say when it does not. */
  pattern?: string;
  patternHint?: string;
  /** Left empty, it is made from this other input: a short name of it (a `name` input), or the same text. */
  from?: string;
  /** Filled in, it needs this other input too (a service needs its team). */
  requires?: string;
  /** A knowledge template's optional part: the form folds it under "Add more now (optional)", under this heading. */
  section?: string;
  /** Shown in the empty field as "e.g. …". */
  example?: string;
}

/** Another resource a template uses: made from `template` when the workspace has none of that name. */
export interface TemplateNeed {
  kind: string;
  name: string;
  template: string;
  inputs?: Record<string, InputValue>;
  /** Only when this input has this value. */
  when?: When;
}

export interface Template {
  id: string;
  kind: string;
  file: string;
  title: string;
  description: string;
  tags: string[];
  /** More words the search finds it by (other languages, synonyms); not shown. */
  keywords: string[];
  inputs: TemplateInput[];
  needs: TemplateNeed[];
  /** The parsed file, with its `${{ }}` places. */
  body: Record<string, unknown>;
}

/** A condition on an input: it has this value (`is`), or it is filled in at all (`set: true`) or left empty (`set: false`). */
export interface When { input: string; is?: string; set?: boolean }

/** A short name from a title: lower case letters, digits and dashes ("ACME Corp." → acme-corp); empty when nothing is left. */
export function shortName(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 63).replace(/-+$/, '');
}

export interface PackItem { template: string; inputs?: Record<string, InputValue>; when?: When }

export interface Pack {
  id: string;
  title: string;
  description: string;
  tags: string[];
  inputs: TemplateInput[];
  items: PackItem[];
}

/**
 * A profile template (Settings → Profiles, "Start from a template"): the new profile's rules (a Policy template), its
 * model (a ModelConfig template, or none), one starter pack and, if asked, the org starter. The rules and the model are
 * made with the profile (its approval covers them); the packs are added after it starts, by the normal checks there.
 */
export interface ProfileTemplate {
  id: string;
  title: string;
  description: string;
  tags: string[];
  /** The starter pack it adds; none: only the rules and the model. */
  pack?: string;
  /** The rules and the model chosen at first. */
  rules: string;
  model: string;
  /** Is the org starter ticked at first? */
  org: boolean;
}

/** What every profile template may choose from. */
export interface ProfileChoices { rules: string[]; models: string[]; org?: string }

/** A starter fact of a knowledge template: proposed, with `[to fill: …]` parts a person fills in before confirming. */
export interface KnowledgeFact { node: string; text: string; always?: boolean; when?: When }

/**
 * A knowledge template (the Knowledge page): OrgUnits and Services made from org templates, and starter facts that are
 * placeholders, never invented facts. `company` is offered while the tree is empty, `team` on a team ("Add a service").
 * Only what the top node needs is asked for; every other part is optional, and a part left empty makes nothing: an item
 * whose name is left empty is not made, nor a fact on its node. A bool input named `facts` turns the starter facts on.
 */
export interface KnowledgeTemplate {
  id: string;
  scope: 'company' | 'team';
  title: string;
  description: string;
  tags: string[];
  inputs: TemplateInput[];
  items: PackItem[];
  facts: KnowledgeFact[];
}

export interface TemplateCatalogue {
  templates: Template[];
  packs: Pack[];
  profiles: ProfileTemplate[];
  profileChoices: ProfileChoices;
  knowledge: KnowledgeTemplate[];
  errors: string[];
}

/** The marker of a placeholder in a starter fact: such a fact is not confirmed until it is filled in. */
export const TO_FILL = /\[to fill\b[^\]]*\]/i;
const FACT_NODE = /^(org|service):[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Does this condition hold for these values? */
export function holds(when: When | undefined, values: Record<string, InputValue | undefined>): boolean {
  if (!when) return true;
  const v = values[when.input];
  if (when.set !== undefined) return when.set === !empty(v);
  return String(v ?? '') === when.is;
}

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const PLACE = /\$\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}/g;
const WHOLE = /^\$\{\{\s*([A-Za-z][A-Za-z0-9_]*)\s*\}\}$/;

function asInputs(raw: unknown, at: string, errors: string[]): TemplateInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) { errors.push(`${at}.inputs: a list`); return []; }
  const out: TemplateInput[] = [];
  for (const [i, x] of raw.entries()) {
    const r = x as Partial<TemplateInput>;
    if (!r || typeof r.name !== 'string' || typeof r.label !== 'string') { errors.push(`${at}.inputs[${i}]: name and label`); continue; }
    if (r.type === 'select' && !Array.isArray(r.options)) errors.push(`${at}.inputs[${i}]: a select needs options`);
    out.push(r as TemplateInput);
  }
  return out;
}

/** Read templates/index.yaml and every file it names. Problems are listed, not thrown: the rest stays usable. */
export function loadTemplates(dir: string = TEMPLATES_DIR): TemplateCatalogue {
  const errors: string[] = [];
  let index: { templates?: unknown[]; packs?: unknown[]; profiles?: unknown[]; profileChoices?: Partial<ProfileChoices>; knowledge?: unknown[] };
  try {
    index = parse(readFileSync(join(dir, 'index.yaml'), 'utf8'), { merge: true }) as typeof index;
  } catch (e) {
    return { templates: [], packs: [], profiles: [], profileChoices: { rules: [], models: [] }, knowledge: [], errors: [`index.yaml: ${(e as Error).message}`] };
  }
  const templates: Template[] = [];
  for (const [i, x] of (index.templates ?? []).entries()) {
    const t = x as Partial<Template>;
    const at = `templates[${i}]${t?.id ? ` (${t.id})` : ''}`;
    if (!t || typeof t.id !== 'string' || typeof t.file !== 'string' || typeof t.kind !== 'string' || typeof t.title !== 'string') { errors.push(`${at}: id, kind, file and title`); continue; }
    if (!(KINDS as string[]).includes(t.kind)) errors.push(`${at}: unknown kind ${t.kind}`);
    if (templates.some((o) => o.id === t.id)) errors.push(`${at}: id ${t.id} twice`);
    let body: Record<string, unknown>;
    try {
      body = parse(readFileSync(join(dir, t.file), 'utf8')) as Record<string, unknown>;
    } catch (e) { errors.push(`${at}: ${t.file}: ${(e as Error).message}`); continue; }
    if (!body || body.kind !== t.kind) errors.push(`${at}: ${t.file} is not a ${t.kind}`);
    const inputs = asInputs(t.inputs, at, errors);
    if (!inputs.some((n) => n.name === 'name')) errors.push(`${at}: every template asks for its name`);
    templates.push({ id: t.id, kind: t.kind, file: t.file, title: t.title, description: t.description ?? '', tags: t.tags ?? [], keywords: (t.keywords ?? []).map(String), inputs, needs: (t.needs ?? []) as TemplateNeed[], body });
  }
  const packs: Pack[] = [];
  for (const [i, x] of (index.packs ?? []).entries()) {
    const p = x as Partial<Pack>;
    const at = `packs[${i}]${p?.id ? ` (${p.id})` : ''}`;
    if (!p || typeof p.id !== 'string' || typeof p.title !== 'string' || !Array.isArray(p.items) || !p.items.length) { errors.push(`${at}: id, title and items`); continue; }
    for (const it of p.items) if (!templates.some((t) => t.id === it.template)) errors.push(`${at}: no template ${it.template}`);
    packs.push({ id: p.id, title: p.title, description: p.description ?? '', tags: p.tags ?? [], inputs: asInputs(p.inputs, at, errors), items: p.items });
  }
  for (const t of templates) for (const n of t.needs) if (!templates.some((o) => o.id === n.template) && !n.template.includes('${{')) errors.push(`${t.id}: needs ${n.template}, which is not in the catalogue`);
  const kindOf = (id: string) => templates.find((t) => t.id === id)?.kind;
  const pc = index.profileChoices ?? {};
  const profileChoices: ProfileChoices = { rules: pc.rules ?? [], models: pc.models ?? [], ...(pc.org ? { org: pc.org } : {}) };
  for (const r of profileChoices.rules) if (kindOf(r) !== 'Policy') errors.push(`profileChoices.rules: ${r} is not a Policy template`);
  for (const m of profileChoices.models) if (kindOf(m) !== 'ModelConfig') errors.push(`profileChoices.models: ${m} is not a ModelConfig template`);
  if (profileChoices.org && !packs.some((p) => p.id === profileChoices.org)) errors.push(`profileChoices.org: no pack ${profileChoices.org}`);
  const profiles: ProfileTemplate[] = [];
  for (const [i, x] of (index.profiles ?? []).entries()) {
    const p = x as Partial<ProfileTemplate>;
    const at = `profiles[${i}]${p?.id ? ` (${p.id})` : ''}`;
    if (!p || typeof p.id !== 'string' || typeof p.title !== 'string' || typeof p.rules !== 'string' || typeof p.model !== 'string') { errors.push(`${at}: id, title, rules and model`); continue; }
    if (p.pack !== undefined && !packs.some((k) => k.id === p.pack)) errors.push(`${at}: no pack ${p.pack}`);
    if (!profileChoices.rules.includes(p.rules)) errors.push(`${at}: rules ${p.rules} is not one of profileChoices.rules`);
    if (p.model !== '' && !profileChoices.models.includes(p.model)) errors.push(`${at}: model ${p.model} is not one of profileChoices.models`);
    if (p.org && !profileChoices.org) errors.push(`${at}: org needs profileChoices.org`);
    if (profiles.some((o) => o.id === p.id)) errors.push(`${at}: id ${p.id} twice`);
    profiles.push({ id: p.id, title: p.title, description: p.description ?? '', tags: p.tags ?? [], ...(p.pack ? { pack: p.pack } : {}), rules: p.rules, model: p.model, org: p.org === true });
  }
  const knowledge: KnowledgeTemplate[] = [];
  for (const [i, x] of (index.knowledge ?? []).entries()) {
    const k = x as Partial<KnowledgeTemplate>;
    const at = `knowledge[${i}]${k?.id ? ` (${k.id})` : ''}`;
    if (!k || typeof k.id !== 'string' || typeof k.title !== 'string' || (k.scope !== 'company' && k.scope !== 'team') || !Array.isArray(k.items) || !k.items.length) { errors.push(`${at}: id, title, scope (company or team) and items`); continue; }
    for (const it of k.items) {
      const kind = kindOf(it.template);
      if (!kind) errors.push(`${at}: no template ${it.template}`);
      else if (kind !== 'OrgUnit' && kind !== 'Service') errors.push(`${at}: ${it.template} makes a ${kind}; a knowledge template makes OrgUnits and Services`);
    }
    const facts = (k.facts ?? []) as KnowledgeFact[];
    for (const [j, f] of facts.entries()) {
      if (!f || typeof f.node !== 'string' || typeof f.text !== 'string' || !f.text.trim()) { errors.push(`${at}.facts[${j}]: node and text`); continue; }
      if (!TO_FILL.test(f.text)) errors.push(`${at}.facts[${j}]: a starter fact has a [to fill: …] part (it is a placeholder, not a fact)`);
    }
    if (knowledge.some((o) => o.id === k.id)) errors.push(`${at}: id ${k.id} twice`);
    const inputs = asInputs(k.inputs, at, errors);
    // only the top node is asked for: an input the first item does not use is optional (owner 2026-12-31)
    const top = JSON.stringify(k.items[0]?.inputs ?? {});
    for (const i of inputs) {
      const used = new RegExp(`\\$\\{\\{\\s*${i.name}\\s*\\}\\}`).test(top);
      if (!i.optional && !used) errors.push(`${at}: ${i.name} is not needed for the top node, so it is optional`);
      if (i.section && !i.optional && !i.from) errors.push(`${at}: ${i.name} is under "${i.section}" (folded), so it is optional or made from another input`);
      for (const ref of [i.from, i.requires]) if (ref && !inputs.some((o) => o.name === ref)) errors.push(`${at}: ${i.name} names ${ref}, which is not one of its inputs`);
    }
    knowledge.push({ id: k.id, scope: k.scope, title: k.title, description: k.description ?? '', tags: k.tags ?? [], inputs, items: k.items, facts });
  }
  return { templates, packs, profiles, profileChoices, knowledge, errors };
}

/** Inputs with their defaults, read from text where they come as text (a query string, a form). */
export function withDefaults(inputs: TemplateInput[], given: Record<string, unknown> = {}): Record<string, InputValue | undefined> {
  const out: Record<string, InputValue | undefined> = {};
  for (const i of inputs) {
    let v = given[i.name];
    if (v === undefined || v === null) v = i.default;
    if (typeof v === 'string' && i.type === 'list') v = v.split(',').map((x) => x.trim()).filter(Boolean);
    if (typeof v === 'string' && i.type === 'number' && v.trim() !== '') v = Number(v);
    if (typeof v === 'string' && i.type === 'bool') v = v === 'true';
    if (typeof v === 'string' && i.type === 'schedule') { try { v = JSON.parse(v) as unknown; } catch { /* left as text: inputProblems says so */ } }
    if (i.type === 'schedule' && v && typeof v === 'object') v = structuredClone(v);
    if (typeof v === 'string' && i.type !== 'text') v = v.trim();
    out[i.name] = v as InputValue | undefined;
  }
  // an input left empty is made from the one it comes from (twice: a title from a name made from a title)
  for (let n = 0; n < 2; n++) {
    for (const i of inputs) {
      if (!i.from || !empty(out[i.name])) continue;
      const src = out[i.from];
      if (typeof src !== 'string' || !src.trim()) continue;
      const v = i.type === 'name' || i.type === 'ref' ? shortName(src) : src.trim();
      if (v) out[i.name] = v;
    }
  }
  return out;
}

const empty = (v: unknown) => v === undefined || v === '' || (Array.isArray(v) && !v.length);

/** What is wrong with the inputs, per input, in plain words. */
export function inputProblems(inputs: TemplateInput[], values: Record<string, InputValue | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of inputs) {
    const v = values[i.name];
    if (empty(v)) {
      const src = i.from ? values[i.from] : undefined;
      if (!i.optional) out[i.name] = i.from && typeof src === 'string' && src.trim() ? 'Give it a short name: lower case letters, digits and dashes.' : 'Fill this in.';
      continue;
    }
    if (i.requires && empty(values[i.requires])) {
      const r = inputs.find((x) => x.name === i.requires);
      out[i.name] = `Fill in "${r ? r.label : i.requires}" too: this belongs to it.`;
      continue;
    }
    const t = i.type ?? 'text';
    if ((t === 'name' || t === 'ref') && (typeof v !== 'string' || !NAME.test(v))) out[i.name] = 'Lower case letters, digits and dashes, e.g. platform-tools.';
    else if (t === 'number' && (typeof v !== 'number' || Number.isNaN(v))) out[i.name] = 'A number.';
    else if (t === 'select' && !(i.options ?? []).some(([o]) => o === v)) out[i.name] = `One of ${(i.options ?? []).map(([o]) => o).join(', ')}.`;
    else if (t === 'list' && (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim()))) out[i.name] = 'Comma separated values.';
    else if (t === 'schedule') {
      const sv = v as { timezone?: unknown; watch?: unknown };
      if (!sv || typeof sv !== 'object' || Array.isArray(sv) || typeof sv.timezone !== 'string' || !Array.isArray(sv.watch)) out[i.name] = 'A schedule: a time zone and its watch windows.';
      else { const p = scheduleRefs(sv as NonNullable<Agent['spec']['schedule']>); if (p.length) out[i.name] = p[0]!.replace(/^spec\.schedule\./, ''); }
    }
    else if (i.pattern && (Array.isArray(v) ? v : [String(v)]).some((x) => !new RegExp(`^(?:${i.pattern})$`).test(x))) out[i.name] = i.patternHint ?? `It must match ${i.pattern}.`;
  }
  return out;
}

const DROP = Symbol('drop');

function fill(node: unknown, values: Record<string, InputValue | undefined>, unknown: Set<string>): unknown {
  if (typeof node === 'string') {
    const w = WHOLE.exec(node);
    if (w) {
      if (!(w[1]! in values)) { unknown.add(w[1]!); return node; }
      const v = values[w[1]!];
      return empty(v) ? DROP : Array.isArray(v) ? [...v] : v && typeof v === 'object' ? structuredClone(v) : v;
    }
    return node.replace(PLACE, (m, n: string) => {
      if (!(n in values)) { unknown.add(n); return m; }
      const v = values[n];
      return v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v);
    });
  }
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const x of node) {
      const v = fill(x, values, unknown);
      if (v === DROP) continue;
      // a list input put where one item stands joins the list (e.g. egress: [github.com, "${{ hosts }}"])
      if (typeof x === 'string' && WHOLE.test(x) && Array.isArray(v)) out.push(...v);
      else out.push(v);
    }
    return out;
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    // `_if: ${{ x }}`: the whole mapping is there only when x is given (an optional tool grant, an optional step)
    if ('_if' in node) {
      const c = fill((node as Record<string, unknown>)._if, values, unknown);
      if (c === DROP || c === false || empty(c)) return DROP;
    }
    for (const [k, x] of Object.entries(node)) {
      if (k === '_if') continue;
      const v = fill(x, values, unknown);
      // a mapping left empty by optional inputs goes too
      if (v === DROP || (v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length && x && typeof x === 'object' && Object.keys(x).length)) continue;
      out[k] = v;
    }
    return out;
  }
  return node;
}

/** Put values into a parsed template; names of places with no input are listed (a mistake in the catalogue). */
export function fillValues<T>(node: T, values: Record<string, InputValue | undefined>): { value: T; unknown: string[] } {
  const unknown = new Set<string>();
  const v = fill(node, values, unknown);
  return { value: (v === DROP ? undefined : v) as T, unknown: [...unknown] };
}

export interface Rendered {
  template: string;
  kind: string;
  name: string;
  doc: Record<string, unknown>;
  values: Record<string, InputValue | undefined>;
  /** Per input: what is wrong with it. */
  problems: Record<string, string>;
  needs: { kind: string; name: string; template: string; inputs: Record<string, InputValue> }[];
}

/** A template with these inputs (defaults for the rest): the resource and what it needs. */
export function renderTemplate(t: Template, given: Record<string, unknown> = {}): Rendered {
  const values = withDefaults(t.inputs, given);
  const problems = inputProblems(t.inputs, values);
  const { value: doc, unknown } = fillValues(t.body, values);
  for (const u of unknown) problems[`_${u}`] = `the template uses \${{ ${u} }}, which is not one of its inputs`;
  const needs: Rendered['needs'] = [];
  for (const n of t.needs) {
    const { value: r } = fillValues(n, values);
    if (!r || !holds(r.when, values) || empty(r.name)) continue;
    needs.push({ kind: r.kind, name: String(r.name), template: r.template, inputs: { ...(r.inputs ?? {}), name: String(r.name) } });
  }
  const meta = (doc.metadata ?? {}) as { name?: unknown };
  return { template: t.id, kind: t.kind, name: typeof meta.name === 'string' ? meta.name : '', doc, values, problems, needs };
}

/** A pack's items with the pack's inputs put in: template ids and the inputs each gets. */
export function packItems(p: Pick<Pack, 'inputs' | 'items'>, given: Record<string, unknown> = {}): { items: { template: string; inputs: Record<string, InputValue> }[]; values: Record<string, InputValue | undefined>; problems: Record<string, string> } {
  const values = withDefaults(p.inputs, given);
  const problems = inputProblems(p.inputs, values);
  const items: { template: string; inputs: Record<string, InputValue> }[] = [];
  for (const it of p.items) {
    if (!holds(it.when, values)) continue;
    const { value } = fillValues(it.inputs ?? {}, values);
    items.push({ template: it.template, inputs: (value ?? {}) as Record<string, InputValue> });
  }
  return { items, values, problems };
}

/** A knowledge template with these inputs: its items (as a pack's) and its starter facts with the inputs put in. */
export function knowledgeItems(k: KnowledgeTemplate, given: Record<string, unknown> = {}) {
  const r = packItems(k, given);
  // a part left empty makes nothing: an item without its name is not made (the org template's default is never used)
  const kept = k.items.filter((x) => holds(x.when, r.values));
  r.items = r.items.filter((it, i) => !(kept[i]?.inputs && 'name' in kept[i]!.inputs!) || !empty(it.inputs.name));
  const facts: { node: string; text: string; always: boolean }[] = [];
  const factsOn = !k.inputs.some((i) => i.name === 'facts') || r.values.facts === true;
  for (const f of factsOn ? k.facts : []) {
    if (!holds(f.when, r.values)) continue;
    const { value } = fillValues({ node: f.node, text: f.text }, r.values);
    if (!value || typeof value.node !== 'string' || typeof value.text !== 'string') continue;
    if (/^(org|service):$/.test(value.node)) continue;   // on a part left empty
    if (!FACT_NODE.test(value.node)) { r.problems[`_fact ${value.node}`] = `a starter fact goes on org:<name> or service:<name>, not ${value.node}`; continue; }
    facts.push({ node: value.node, text: value.text.trim(), always: f.always === true });
  }
  return { ...r, facts };
}

/** The list the dashboard shows: no file bodies. */
export function templateSummary(t: Template) {
  const steps = t.kind === 'Playbook' ? ((t.body.spec as { steps?: { id: string; tier?: string }[] } | undefined)?.steps ?? []).map((s) => ({ id: s.id, tier: s.tier ?? 'R' })) : undefined;
  return {
    id: t.id, kind: t.kind, title: t.title, description: t.description, tags: t.tags, keywords: t.keywords, inputs: t.inputs,
    needs: t.needs.map((n) => ({ kind: n.kind, name: n.name, template: n.template, ...(n.when ? { when: n.when } : {}) })), ...(steps ? { steps } : {}),
  };
}

export interface Expanded {
  /** In the order they are made: what an item needs comes before it. */
  items: (Rendered & { neededBy?: string })[];
  errors: string[];
}

/**
 * Templates with their inputs and, before each, what it needs that `exists` does not know: from the named template
 * with the name the item uses. An item of the list wins over a need of the same kind and name.
 */
export function expandItems(tc: TemplateCatalogue, list: { template: string; inputs?: Record<string, unknown> }[], exists: (kind: string, name: string) => boolean): Expanded {
  const errors: string[] = [];
  const key = (k: string, n: string) => `${k}/${n}`;
  const find = (id: string) => tc.templates.find((t) => t.id === id);
  const explicit = new Map<string, Rendered>();
  const first: Rendered[] = [];
  for (const it of list) {
    const t = find(it.template);
    if (!t) { errors.push(`no template ${it.template}`); continue; }
    const r = renderTemplate(t, it.inputs);
    first.push(r);
    if (!explicit.has(key(r.kind, r.name))) explicit.set(key(r.kind, r.name), r);
  }
  const out: Expanded['items'] = [];
  const done = new Set<string>();
  const visit = (r: Rendered, by: string | undefined, depth: number) => {
    const k = key(r.kind, r.name);
    if (done.has(k)) return;
    done.add(k);
    if (depth > 8) { errors.push(`${k}: needs go too deep`); return; }
    for (const n of r.needs) {
      const nk = key(n.kind, n.name);
      if (done.has(nk) || exists(n.kind, n.name)) continue;
      const own = explicit.get(nk);
      if (own) { visit(own, undefined, depth + 1); continue; }
      const t = find(n.template);
      if (!t) { errors.push(`${k} needs ${n.kind} ${n.name}: no template ${n.template}`); continue; }
      if (t.kind !== n.kind) { errors.push(`${k} needs a ${n.kind}, template ${n.template} makes a ${t.kind}`); continue; }
      visit(renderTemplate(t, n.inputs), r.name, depth + 1);
    }
    out.push(by ? { ...r, neededBy: by } : r);
  };
  for (const r of first) visit(r, undefined, 0);
  return { items: out, errors };
}
