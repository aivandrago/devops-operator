/**
 * The built-in fallback playbooks (SPEC §7.3): what the coordinator takes when no playbook of the profile fits, so no
 * task ends on "no playbook fits". They ship with dop (templates/builtin/playbooks/*.yaml), read-only first:
 *
 * - `investigate` (R): diagnose with read tools, write the findings and the proposed fix; nothing changes.
 * - `answer` (R): a question ("why …", "how …", "read only: …"): research and answer, citing the sources.
 * - `ops-disk-space`, `ops-unit-failed`, `ops-pod-crashloop`: the ops alert runbooks; read first, every fix a W1 step a
 *   person approves (a card in the task chat).
 *
 * Their `agent: auto` is filled per workspace with a task agent: the ops runbooks take the one with ssh or Kubernetes tools (none: the
 * runbook is not offered), investigate and answer the agent with the widest read tools. A profile playbook of the same
 * name always wins. They are never listed among the profile's resources (Settings, export, copy): only found by name.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, Playbook, ToolServer } from './kinds.js';
import type { Catalogue, Entry } from './loader.js';
import { parseResources } from './loader.js';
import { canonicalJson, sha256 } from './hash.js';
import { TEMPLATES_DIR } from './templates.js';

/** The built-in fallbacks in the order the coordinator considers them. */
export const BUILTIN_PLAYBOOKS = ['answer', 'investigate', 'ops-disk-space', 'ops-unit-failed', 'ops-pod-crashloop'] as const;
export type BuiltinPlaybook = (typeof BUILTIN_PLAYBOOKS)[number];
/** The ops runbooks: offered only with an agent that has ssh or Kubernetes tools. */
export const OPS_RUNBOOKS: readonly BuiltinPlaybook[] = ['ops-disk-space', 'ops-unit-failed', 'ops-pod-crashloop'];
/** What a built-in entry says it comes from (instead of a file). */
export const BUILTIN_FILE = '(built in)';

export const isBuiltinPlaybook = (name: string): name is BuiltinPlaybook => (BUILTIN_PLAYBOOKS as readonly string[]).includes(name);

let loaded: Map<string, Entry> | undefined;
/** The built-in documents as they ship (agent still `auto`), schema-checked once. An invalid one is left out. */
export function builtinPlaybookEntries(dir = join(TEMPLATES_DIR, 'builtin', 'playbooks')): Map<string, Entry> {
  if (loaded) return loaded;
  const out = new Map<string, Entry>();
  for (const name of BUILTIN_PLAYBOOKS) {
    let text: string;
    try { text = readFileSync(join(dir, `${name}.yaml`), 'utf8'); } catch { continue; }
    const e = parseResources(text, `builtin/playbooks/${name}.yaml`)[0];
    if (e?.status === 'Ready' && e.kind === 'Playbook' && e.name === name) out.set(name, e);
  }
  loaded = out;
  return out;
}

/** The agents of a workspace that may run a playbook (role task or specialist): its own, then the shared ones it does not shadow. */
function agentsOf(cat: Catalogue, workspace: string | undefined): { name: string; spec: Agent['spec'] }[] {
  const all = cat.entries.filter((e) => e.kind === 'Agent' && e.resource && (!e.workspace || e.workspace === workspace) && ['task', 'specialist'].includes((e.resource as Agent).spec.role));
  const own = all.filter((e) => e.workspace);
  const seen = new Set(own.map((e) => e.name));
  return [...own, ...all.filter((e) => !e.workspace && !seen.has(e.name))].map((e) => ({ name: e.name, spec: (e.resource as Agent).spec }));
}

/** The types of the tool servers an agent has (ssh, kubernetes, gitea, …), one per server. */
function serverTypes(cat: Catalogue, workspace: string | undefined, a: Agent['spec']): string[] {
  return (a.tools ?? []).map((t) => (cat.find('ToolServer', t.server, workspace)?.resource as ToolServer | undefined)?.spec.type).filter((x): x is NonNullable<typeof x> => !!x);
}

/**
 * The agent a built-in playbook runs with in this workspace, or undefined when none can (no agent at all; for an ops
 * runbook no agent with ssh or Kubernetes tools). Most tools of the kind wanted first, then the agent the profile's own
 * playbooks use most, then the name.
 */
export function builtinAgent(cat: Catalogue, workspace: string | undefined, name: BuiltinPlaybook): string | undefined {
  const agents = agentsOf(cat, workspace);
  if (!agents.length) return undefined;
  const ops = OPS_RUNBOOKS.includes(name);
  const want: string[] | undefined = name === 'ops-pod-crashloop' ? ['kubernetes'] : name === 'ops-disk-space' || name === 'ops-unit-failed' ? ['ssh', 'kubernetes'] : undefined;
  const uses = new Map<string, number>();
  for (const e of cat.entries) if (e.kind === 'Playbook' && e.resource && (!e.workspace || e.workspace === workspace)) {
    const a = (e.resource as Playbook).spec.agent;
    uses.set(a, (uses.get(a) ?? 0) + 1);
  }
  const scored = agents.map((a) => {
    const types = serverTypes(cat, workspace, a.spec);
    // ssh first for a server runbook: the disk and the unit live on a server more often than in a pod
    const fit = want ? types.filter((t) => want.includes(t)).length + (types.some((t) => t === want[0]) ? 0.5 : 0) : 0;
    return { name: a.name, fit, tools: new Set(types).size + (a.spec.tools?.length ?? 0) / 1000, uses: uses.get(a.name) ?? 0 };
  });
  const pool = ops ? scored.filter((s) => s.fit > 0) : scored;
  pool.sort((x, y) => y.fit - x.fit || y.tools - x.tools || y.uses - x.uses || x.name.localeCompare(y.name));
  return pool[0]?.name;
}

/** The built-in playbook `name` as an entry of this workspace (its agent filled in), or undefined when it cannot run here. */
export function builtinPlaybook(cat: Catalogue, name: string, workspace?: string): Entry | undefined {
  if (!isBuiltinPlaybook(name)) return undefined;
  const base = builtinPlaybookEntries().get(name);
  if (!base?.resource) return undefined;
  const agent = builtinAgent(cat, workspace, name);
  if (!agent) return undefined;
  const pb = base.resource as Playbook;
  const resource = { ...pb, spec: { ...pb.spec, agent } } as Playbook;
  return { ...base, file: BUILTIN_FILE, builtin: true, resource, hash: sha256(canonicalJson(resource)) };
}

/** The built-in playbooks that can run in this workspace (a profile playbook of the same name hides its built-in). */
export function builtinPlaybooksOf(cat: Catalogue, workspace?: string): string[] {
  return BUILTIN_PLAYBOOKS.filter((n) => !cat.entries.some((e) => e.kind === 'Playbook' && e.name === n && e.resource && (!e.workspace || e.workspace === workspace)) && !!builtinPlaybook(cat, n, workspace));
}
