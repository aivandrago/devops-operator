/**
 * One Agent page (owner 2026-12-29): a role's model, its connections and its jobs are seen and changed
 * together. Underneath stay the resources (Agent, Playbook, Credential, ToolServer); the page's one Save is one change
 * set over them, saved through Settings' saveBundle: in force at once when nothing gives more access, otherwise ONE
 * proposal that waits for Approve (and nothing of it is in force before).
 *
 * A connection's level on the page is one of four: Off, Read (its R tools), Write (R and W0: the writes that run as
 * the Policy says) and W1-ask (R, W0 and W1: also the writes that wait for a person each time). Each maps to the
 * agent's allow list of the server; a level never gives a tool the server's tiers do not put in it.
 */
import { repoInList, type Agent, type Credential, type Playbook, type ToolServer } from '@devops-operator/resources';
import { presetOf, withLevel } from './agent-tools.js';

export type PageLevel = 'off' | 'read' | 'w0' | 'write' | 'custom';
type Doc = Record<string, unknown>;

/** The four presets of a server: Read (R), Write (R + W0), W1-ask (R + W0 + W1). */
export function pagePresets(spec: ToolServer['spec']): { read: string[]; w0: string[]; write: string[] } {
  const p = presetOf(spec);
  const w0 = p.write.filter((w) => w.tier === 'W0').map((w) => w.name);
  return { read: p.read, w0: [...p.read, ...w0], write: [...p.read, ...p.write.map((w) => w.name)] };
}

/** Which of the four an allow list is (custom: anything else, the Advanced form). */
export function pageLevelOf(allow: string[] | undefined, spec: ToolServer['spec']): PageLevel {
  if (!allow?.length) return 'off';
  const names = spec.tools.map((t) => t.name);
  if (allow.some((a) => !names.includes(a))) return 'custom';
  const p = pagePresets(spec);
  const same = (xs: string[]) => xs.length === new Set(allow).size && xs.every((x) => allow.includes(x));
  if (p.read.length && same(p.read)) return 'read';
  if (same(p.write)) return 'write';
  if (same(p.w0)) return 'w0';
  return 'custom';
}

export interface AgentChange {
  /** A ModelConfig of the profile, or null: the workspace's default model. Left out: unchanged. */
  model?: string | null;
  /** Levels of its servers (a new server here is a new connection of the agent). */
  tools?: { server: string; level: 'off' | 'read' | 'w0' | 'write'; repositories?: string[] | null }[];
  /** What the agent's connections may read and write in: the credential's lists. */
  scopes?: { credential: string; repositories?: string[]; writeRepositories?: string[] }[];
  /** Its jobs: whole Playbook documents, new or changed (spec.agent must be this agent). */
  playbooks?: Doc[];
}

export interface ChangeInput {
  agent: string;
  /** The Agent document as saved (Settings' resource). */
  agentDoc: Doc & { spec: Agent['spec'] };
  servers: Map<string, ToolServer['spec']>;
  creds: Map<string, Credential['spec']>;
  /** The Credential document of a name, as saved. */
  credDoc: (name: string) => (Doc & { spec: Credential['spec'] }) | undefined;
  /** The agent of an existing playbook of the profile, by name. */
  playbookAgent: (name: string) => string | undefined;
  models: Set<string>;
  workspace: string;
}

export class ChangeError extends Error {}

/** The documents one Save of the page changes, in order: credentials, the agent, its playbooks. */
export function agentChangeSet(i: ChangeInput, c: AgentChange): Doc[] {
  const agent = structuredClone(i.agentDoc);
  const s = agent.spec;
  if (c.model !== undefined) {
    if (c.model === null) delete (s as { model?: string }).model;
    else if (!i.models.has(c.model)) throw new ChangeError(`no model ${c.model} in this profile (Settings → AI → Models)`);
    else s.model = c.model;
  }
  for (const t of c.tools ?? []) {
    const spec = i.servers.get(t.server);
    if (!spec) throw new ChangeError(`no connection ${t.server} in this profile: add it in Connections first`);
    const p = pagePresets(spec);
    if (t.level === 'off') { withLevel(agent, t.server, 'off', spec, i.creds, i.servers); continue; }
    const allow = t.level === 'read' ? p.read : t.level === 'w0' ? p.w0 : p.write;
    if (!allow.length) throw new ChangeError(`${t.server} has no tools for ${t.level === 'read' ? 'Read' : t.level === 'w0' ? 'Write' : 'W1-ask'}`);
    if (t.level === 'w0' && allow.length === p.read.length) throw new ChangeError(`${t.server} has no W0 writes: pick Read or W1-ask`);
    // withLevel keeps the credential bookkeeping of a worker-run server; then the allow list is the level's
    withLevel(agent, t.server, 'write', spec, i.creds, i.servers, t.repositories);
    const g = s.tools!.find((x) => x.server === t.server)!;
    g.allow = allow;
  }
  const docs: Doc[] = [];
  // a scope only of a credential the agent uses (a granted server's, or one it holds)
  const uses = new Set([...(s.credentials ?? []), ...(s.tools ?? []).map((t) => i.servers.get(t.server)?.credential).filter((x): x is string => !!x)]);
  for (const sc of c.scopes ?? []) {
    if (!uses.has(sc.credential)) throw new ChangeError(`agent ${i.agent} does not use ${sc.credential}: give it the connection first`);
    const d = i.credDoc(sc.credential);
    if (!d) throw new ChangeError(`Credential ${sc.credential} does not read: open it in YAML`);
    const x = structuredClone(d);
    const clean = (xs: string[]) => [...new Set(xs.map((r) => r.trim()).filter(Boolean))];
    if (sc.repositories) { if (sc.repositories.length) x.spec.repositories = clean(sc.repositories); else delete x.spec.repositories; }
    if (sc.writeRepositories) {
      const w = clean(sc.writeRepositories);
      // a repository it may write in is one it may read
      const miss = w.filter((r) => x.spec.repositories?.length && !repoInList(x.spec.repositories, r));
      if (miss.length) x.spec.repositories = [...(x.spec.repositories ?? []), ...miss];
      if (w.length) x.spec.writeRepositories = w; else delete x.spec.writeRepositories;
    }
    docs.push(x);
  }
  docs.push(agent);
  for (const p of c.playbooks ?? []) {
    const doc = structuredClone(p) as Doc & { kind?: string; metadata?: { name?: string; workspace?: string }; spec?: Playbook['spec'] };
    if (doc.kind !== 'Playbook') throw new ChangeError('a job is a Playbook');
    const name = doc.metadata?.name;
    if (!name) throw new ChangeError('a job needs a name');
    if (doc.spec?.agent !== i.agent) throw new ChangeError(`job ${name} is of agent ${String(doc.spec?.agent)}, not ${i.agent}`);
    const was = i.playbookAgent(name);
    if (was && was !== i.agent) throw new ChangeError(`job ${name} belongs to agent ${was}`);
    doc.apiVersion ??= 'dop.hypersurgery.dev/v1alpha1';
    doc.metadata = { ...doc.metadata, name, ...(doc.metadata?.workspace === undefined && !was ? { workspace: i.workspace } : {}) };
    docs.push(doc);
  }
  return docs;
}
