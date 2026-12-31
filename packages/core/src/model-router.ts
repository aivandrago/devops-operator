/**
 * Which model answers a call (SPEC §5.1.1). Core talks to one ModelPort; this one sends each call to the model set for
 * it and falls back in order when a model does not answer.
 *
 * - **Routes.** Workspace and Policy `spec.models.routes`: `playbook:<name>` wins over `agent:<name>`, over the use
 *   (`learn`, `wording`, … or the role of a task stage), over `*`. A Policy route wins over the Workspace's for the same
 *   key. Without a route the model the caller names is used, then the `fallback` of its ModelConfig.
 * - **Models.** `claude-…` goes to the Claude adapter; `<provider>/<model>` to an own model of a ModelProvider.
 * - **Tools.** A model whose ModelProvider entry does not say `tools: true` is skipped for calls with tools: it serves
 *   only jobs without tools (learn, wording, review, summaries, triage, plan, report).
 * - **Local only.** `models.localOnly` (Workspace or Policy, either is enough) skips every model outside your network
 *   (Claude, a provider with `location: external`). When nothing is left the call is refused before any byte leaves,
 *   audited as `model.refused`; task egress refuses hosted model APIs too (egress.ts).
 * - **Fallback.** A call without tools moves on after any error; a call with tools only when the model gave no answer at
 *   all (nothing ran yet): an agent that already used tools is never started again on another model.
 */
import type { Catalogue, ModelConfig, ModelProvider, Policy, Workspace } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { ModelUnavailableError, OwnModel, ownModelSpec, type OwnFetch, type OwnModelSpec } from './own-model.js';
import { ClaudeNotConnectedError, QuotaError, type AgentRequest, type AgentResult, type ModelPort, type StructuredRequest, type StructuredResult, type Usage } from './model.js';

export interface ModelsInForce {
  localOnly: boolean;
  /** Who turned local only on: the Workspace, the Policy, or both. */
  localOnlyBy: ('Workspace' | 'Policy')[];
  routes: Record<string, string[]>;
}

/** The routing of a workspace: its Workspace's and its Policy's `spec.models` together (the Policy wins per key). */
export function modelsInForce(cat: Catalogue, workspace: string): ModelsInForce {
  const ws = cat.find('Workspace', workspace)?.resource as Workspace | undefined;
  const pol = cat.find('Policy', ws?.spec.policy ?? 'default', workspace)?.resource as Policy | undefined;
  const w = ws?.spec.models, p = pol?.spec.models;
  const by: ModelsInForce['localOnlyBy'] = [];
  if (w?.localOnly) by.push('Workspace');
  if (p?.localOnly) by.push('Policy');
  return { localOnly: by.length > 0, localOnlyBy: by, routes: { ...(w?.routes ?? {}), ...(p?.routes ?? {}) } };
}

/** The route keys of a call, most specific first. */
export function routeKeys(req: { role: string; use?: string; agent?: string; playbook?: string }): string[] {
  return [req.playbook ? `playbook:${req.playbook}` : '', req.agent ? `agent:${req.agent}` : '', req.use ?? '', req.role, '*'].filter(Boolean);
}

export interface Candidate { ref: string; claude: boolean; local: boolean; own?: OwnModelSpec }
export interface Plan { use: string; wanted: string[]; try: Candidate[]; skipped: { model: string; why: string }[]; localOnly: boolean; route?: string }

/** Refused before any byte left: local only, and no local model fits the call. */
export class LocalOnlyError extends Error {
  constructor(message: string) { super(message); this.name = 'LocalOnlyError'; }
}

export interface RouterOptions {
  /** The Claude adapter (Agent SDK), or a scripted one in tests. */
  claude: ModelPort;
  catalogue: () => Catalogue;
  workspace: string;
  /** The key of a model-api Credential (ConnectionService.modelKey). */
  key?: (credential: string, usedFor: string) => string | undefined;
  fetch?: OwnFetch;
  now?: () => number;
  store?: StateStore;
  log?: (line: string) => void;
}

export class RoutedModel implements ModelPort {
  private readonly own = new Map<string, OwnModel>();
  constructor(private readonly o: RouterOptions) {}

  private provider(name: string): ModelProvider | undefined {
    const cat = this.o.catalogue();
    return cat.find('ModelProvider', name, this.o.workspace)?.resource as ModelProvider | undefined;
  }

  /** The ModelConfig fallback of a model id (the first ModelConfig of this workspace that names it). */
  private fallbackOf(model: string): string[] {
    const e = this.o.catalogue().ofKind('ModelConfig').find((x) => x.resource && (!x.workspace || x.workspace === this.o.workspace) && (x.resource as ModelConfig).spec.model === model);
    return (e?.resource as ModelConfig | undefined)?.spec.fallback ?? [];
  }

  private candidate(ref: string): Candidate | string {
    // anything that is not <provider>/<model> is the Claude adapter's to judge (claude-…, or what a caller names)
    const i = ref.indexOf('/');
    if (i < 1) return { ref, claude: true, local: false };
    const name = ref.slice(0, i), model = ref.slice(i + 1);
    const p = this.provider(name);
    if (!p) return `there is no ModelProvider ${name}`;
    const own = ownModelSpec(name, p.spec, model);
    if (!own) return `ModelProvider ${name} lists no model ${model}`;
    return { ref, claude: false, local: own.local, own };
  }

  /** What would answer this call, in order, and what was left out and why. No call is made. */
  plan(req: StructuredRequest | AgentRequest, withTools: boolean): Plan {
    const m = modelsInForce(this.o.catalogue(), this.o.workspace);
    const keys = routeKeys(req);
    const route = keys.find((k) => m.routes[k]?.length);
    const wanted = route ? m.routes[route]! : [req.model ?? '', ...this.fallbackOf(req.model)];
    const out: Plan = { use: keys[0] === '*' ? req.role : keys.find((k) => k !== '*')!, wanted, try: [], skipped: [], localOnly: m.localOnly, ...(route ? { route } : {}) };
    for (const ref of [...new Set(wanted.map((x) => String(x)))]) {
      const c = this.candidate(ref);
      if (typeof c === 'string') { out.skipped.push({ model: ref, why: c }); continue; }
      if (m.localOnly && !c.local) { out.skipped.push({ model: ref, why: `local only: ${c.claude ? 'Claude' : `ModelProvider ${c.own!.provider}`} is outside your network` }); continue; }
      if (withTools && c.own && !c.own.tools) { out.skipped.push({ model: ref, why: 'it cannot call tools (ModelProvider models[].tools is not true)' }); continue; }
      out.try.push(c);
    }
    return out;
  }

  private model(c: Candidate): ModelPort {
    if (c.claude) return this.o.claude;
    const s = c.own!;
    const key = JSON.stringify(s);
    let m = this.own.get(key);
    if (!m) {
      const cred = this.provider(s.provider)?.spec.credential;
      m = new OwnModel(s, { ...(cred && this.o.key ? { key: () => this.o.key!(cred, `the model ${c.ref}`) } : {}), ...(this.o.fetch ? { fetch: this.o.fetch } : {}), ...(this.o.now ? { now: this.o.now } : {}) });
      // one per configuration: a changed provider makes a new one (the old ones are few and small)
      this.own.set(key, m);
    }
    return m;
  }

  private refuse(p: Plan): never {
    const why = p.skipped.map((s) => `${s.model}: ${s.why}`).join('; ') || 'no model is set';
    this.o.store?.audit({ actor: 'core', kind: 'model.refused', data: { workspace: this.o.workspace, use: p.use, wanted: p.wanted, skipped: p.skipped, localOnly: p.localOnly } });
    if (p.localOnly && p.skipped.some((s) => s.why.startsWith('local only'))) throw new LocalOnlyError(`no local model for ${p.use} (local only is on): ${why}`);
    throw new Error(`no model can take ${p.use}: ${why}`);
  }

  private tag(u: Usage, c: Candidate, fell: { model: string; why: string }[]): Usage {
    return { ...u, ...(c.claude ? {} : { model: c.ref, provider: c.own!.provider, local: c.local }), ...(fell.length ? { fellBack: fell } : {}) };
  }

  async structured<T>(req: StructuredRequest): Promise<StructuredResult<T>> {
    const p = this.plan(req, false);
    if (!p.try.length) this.refuse(p);
    const fell: { model: string; why: string }[] = [];
    for (const [i, c] of p.try.entries()) {
      try {
        const r = await this.model(c).structured<T>(c.claude && c.ref === (req.model ?? '') ? req : { ...req, model: c.ref });
        return { ...r, usage: this.tag(r.usage, c, fell) };
      } catch (e) {
        if ((e as Error).name === 'AbortError' || i === p.try.length - 1) throw e;
        fell.push({ model: c.ref, why: (e as Error).message.slice(0, 200) });
        this.o.log?.(`model ${c.ref} did not answer (${(e as Error).message.slice(0, 120)}): trying ${p.try[i + 1]!.ref}`);
      }
    }
    throw new Error('unreachable');
  }

  async agent(req: AgentRequest): Promise<AgentResult> {
    const p = this.plan(req, req.tools.length > 0);
    if (!p.try.length) this.refuse(p);
    const fell: { model: string; why: string }[] = [];
    // a Claude session cannot be resumed on another model: an own model starts the step afresh
    const { resume: _resume, resumePrompt: _resumePrompt, ...rest } = req;
    for (const [i, c] of p.try.entries()) {
      try {
        const r = await this.model(c).agent(c.claude ? (c.ref === (req.model ?? '') ? req : { ...req, model: c.ref }) : { ...rest, model: c.ref });
        return { ...r, usage: this.tag(r.usage, c, fell) };
      } catch (e) {
        const again = e instanceof ModelUnavailableError || e instanceof QuotaError || e instanceof ClaudeNotConnectedError;
        if (!again || i === p.try.length - 1) throw e;
        fell.push({ model: c.ref, why: (e as Error).message.slice(0, 200) });
        this.o.log?.(`model ${c.ref} did not answer (${(e as Error).message.slice(0, 120)}): trying ${p.try[i + 1]!.ref}`);
      }
    }
    throw new Error('unreachable');
  }

  /** Settings → Agents & models: the providers, the routing in force, and what each use would go to. */
  view(): ModelsView {
    const cat = this.o.catalogue();
    const m = modelsInForce(cat, this.o.workspace);
    const providers = cat.ofKind('ModelProvider').filter((e) => e.resource && (!e.workspace || e.workspace === this.o.workspace)).map((e) => {
      const s = (e.resource as ModelProvider).spec;
      return { name: e.name, type: s.type, url: s.url, location: s.location ?? 'local', credential: s.credential ?? null, gpuUsdPerHour: s.gpuUsdPerHour ?? 0,
        models: s.models.map((x) => ({ name: x.name, ref: `${e.name}/${x.name}`, tools: x.tools ?? false, contextTokens: x.contextTokens ?? 8192, usdPerMInput: x.usdPerMInput ?? 0, usdPerMOutput: x.usdPerMOutput ?? 0 })) };
    });
    return { localOnly: m.localOnly, localOnlyBy: m.localOnlyBy, routes: m.routes, providers };
  }

  /** The health check of one provider: does it answer, and does it serve the models listed? */
  async check(provider: string): Promise<{ provider: string; ok: boolean; models: { name: string; ok: boolean; text: string }[] }> {
    const p = this.provider(provider);
    if (!p) throw new Error(`there is no ModelProvider ${provider}`);
    const models: { name: string; ok: boolean; text: string }[] = [];
    for (const x of p.spec.models) {
      const r = await (this.model({ ref: `${provider}/${x.name}`, claude: false, local: true, own: ownModelSpec(provider, p.spec, x.name)! }) as OwnModel).check();
      models.push({ name: x.name, ok: r.ok, text: r.text });
    }
    this.o.store?.audit({ actor: 'core', kind: 'model.check', data: { workspace: this.o.workspace, provider, models } });
    return { provider, ok: models.every((x) => x.ok), models };
  }
}

export interface ModelsView {
  localOnly: boolean;
  localOnlyBy: ('Workspace' | 'Policy')[];
  routes: Record<string, string[]>;
  providers: { name: string; type: string; url: string; location: string; credential: string | null; gpuUsdPerHour: number; models: { name: string; ref: string; tools: boolean; contextTokens: number; usdPerMInput: number; usdPerMOutput: number }[] }[];
}
