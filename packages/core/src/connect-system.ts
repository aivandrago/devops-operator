/**
 * Connect a system (owner 2026-12-28):
 * one flow instead of four editors. Pick the system (GitHub, GitLab, Gitea, Kubernetes, servers over SSH, AWS, Slack,
 * Jira…), its sign-in (found on this machine, a stored token, an app), and what dop does with it: read tickets or
 * alerts from it (an Intake or a Source) and give its tools to agents (a ToolServer at Read or Read + write, the agents
 * ticked). One save makes or changes the Credential, the Source, the ToolServer and the Agent grants together; when
 * any part needs a person's approval, the whole bundle is one proposal (Settings.proposeBundle).
 *
 * The other way round, connectionCards groups what a profile already has into one card per sign-in: the system, the
 * sign-in and its state, what dop reads through it, which agents have its tools and at what level.
 */
import { expandItems, renderTemplate, type Agent, type Credential, type Intake, type Source, type TemplateCatalogue, type ToolServer } from '@devops-operator/resources';
import { describeServer, levelOf, withLevel, type ToolLevel } from './agent-tools.js';

type Doc = Record<string, unknown>;
type CredType = Credential['spec']['type'];

export interface SystemDef {
  id: string;
  title: string;
  /** One plain line: what dop does with it. */
  line: string;
  /** The provider of the connection whose token it signs in with (stored in step 1 of #connect/<id>, or #connect/other/<provider>). */
  provider?: string;
  /** Credential types that sign in to it. */
  types: CredType[];
  /** host-config Credentials of these CLIs sign in to it too. */
  hostTools?: string[];
  /** cli-creds findings (docs/cli-credentials.md) of these CLIs: "found on this machine". */
  via?: string[];
  /** The template of a Credential made from a stored connection, and the inputs it needs besides name and connection. */
  credential?: { template: string; asks?: string[] };
  /** Reads through it: an Intake (tickets) or a Source (alerts). */
  reads?: { template: string; what: 'tickets' | 'alerts'; kind: 'Intake' | 'Source'; type: string; asks: string[] };
  /** Tools for agents: a ToolServer template and the server types that count as its tools. */
  tools?: { template: string; types: ToolServer['spec']['type'][]; match?: RegExp; asks?: string[] };
  /** Its tools need no sign-in (servers inside your network). */
  noSignIn?: true;
}

export const SYSTEMS: SystemDef[] = [
  { id: 'github', title: 'GitHub', line: 'pull requests, issues, CI runs and code; branches and pull requests for agents', provider: 'github', types: ['github-token', 'github-app'], hostTools: ['gh'], via: ['gh', 'netrc'],
    credential: { template: 'cred-github-token' }, tools: { template: 'tools-github-cli', types: ['cli', 'mcp-stdio', 'mcp-http'], match: /\bgh\b|github/ } },
  { id: 'gitlab', title: 'GitLab', line: 'merge requests, pipelines and code over git and glab', provider: 'git', types: ['git-https'], via: ['glab'],
    credential: { template: 'cred-git-https' }, tools: { template: 'tools-gitlab-cli', types: ['cli'], match: /glab|gitlab/, asks: ['host'] } },
  { id: 'bitbucket', title: 'Bitbucket', line: 'pull requests, pipelines and code of Bitbucket Cloud', provider: 'bitbucket', types: ['bitbucket-token'],
    credential: { template: 'cred-bitbucket-token' }, tools: { template: 'tools-bitbucket-cli', types: ['cli'], match: /\bbb\b|bitbucket/ } },
  { id: 'gitea', title: 'Gitea', line: 'issues as tickets; repositories, pull requests, CI and files for agents', provider: 'gitea', types: ['gitea-token'],
    credential: { template: 'cred-gitea-token', asks: ['repositories'] }, reads: { template: 'intake-gitea', what: 'tickets', kind: 'Intake', type: 'gitea', asks: ['repository', 'labels'] }, tools: { template: 'tools-gitea', types: ['gitea'] } },
  { id: 'kubernetes', title: 'Kubernetes', line: 'pods, events, logs and rollouts of a cluster', types: ['kubeconfig'], hostTools: ['kubectl'], via: ['kubeconfig'],
    tools: { template: 'tools-kubectl-read', types: ['cli', 'kubernetes'], match: /kubectl|kubernetes/, asks: ['hosts'] } },
  { id: 'ssh', title: 'Servers over SSH', line: 'commands on your Linux servers: reads at once, changes after a person approves', provider: 'ssh', types: ['ssh-key', 'ssh-ca'],
    credential: { template: 'cred-ssh-key' }, tools: { template: 'tools-ssh-hosts', types: ['ssh'], asks: ['host', 'address', 'user'] } },
  { id: 'aws', title: 'AWS', line: 'describe, list, logs and costs of an AWS account', provider: 'aws', types: ['aws-sts'], hostTools: ['aws'], via: ['aws-config'],
    tools: { template: 'tools-aws', types: ['cli'], match: /\baws\b/ } },
  { id: 'jira', title: 'Jira', line: 'tickets that match a query', provider: 'jira', types: ['atlassian-token'], via: ['acli'],
    credential: { template: 'cred-atlassian' }, reads: { template: 'intake-jira', what: 'tickets', kind: 'Intake', type: 'jira', asks: ['site', 'jql'] } },
  { id: 'linear', title: 'Linear', line: 'issues of a team with a label', provider: 'linear', types: ['linear-token'],
    credential: { template: 'cred-linear' }, reads: { template: 'intake-linear', what: 'tickets', kind: 'Intake', type: 'linear', asks: ['teams', 'labels'] } },
  { id: 'slack', title: 'Slack', line: 'asks for the team in its channels, with replies a person sends', provider: 'slack', types: ['slack-bot'],
    credential: { template: 'cred-slack' }, reads: { template: 'intake-slack', what: 'tickets', kind: 'Intake', type: 'slack', asks: ['channels'] } },
  { id: 'alertmanager', title: 'Prometheus Alertmanager', line: 'firing alerts in the Inbox, read-only', provider: 'alertmanager', types: ['alertmanager-auth'],
    credential: { template: 'cred-alertmanager' }, reads: { template: 'source-alertmanager', what: 'alerts', kind: 'Source', type: 'alertmanager', asks: [] } },
  { id: 'datadog', title: 'Datadog', line: 'monitors in Alert, Warn or No Data in the Inbox, read-only', provider: 'datadog', types: ['datadog-auth'],
    credential: { template: 'cred-datadog' }, reads: { template: 'source-datadog', what: 'alerts', kind: 'Source', type: 'datadog', asks: [] } },
  { id: 'prometheus', title: 'Prometheus', line: 'PromQL queries, rules and alerts for agents, read-only', provider: 'prometheus', types: ['monitoring-auth'],
    tools: { template: 'tools-prometheus', types: ['cli', 'monitoring'], match: /prometheus|monitoring/, asks: ['prometheusHost', 'alertmanagerHost'] }, noSignIn: true },
];

/**
 * Where a provider's sign-in is entered (owner 2026-12-29: one connect flow): a system that signs in with a stored
 * token takes it in its own step 1 (#connect/<system>?token=<provider>); every other provider, and a connection that
 * must have this very name (a credential names it already), is stored on #connect/other/<provider>[/<name>].
 * No provider: the system picker. The old #connection/new[/<provider>[/<name>]] addresses land on the same places.
 */
export function connectHref(provider?: string, name?: string): string {
  if (!provider) return '#connect';
  const sys = SYSTEMS.find((s) => s.credential && s.provider === provider);
  if (sys && !name) return `#connect/${sys.id}?token=${encodeURIComponent(provider)}`;
  return `#connect/other/${encodeURIComponent(provider)}${name ? `/${encodeURIComponent(name)}` : ''}`;
}

/** The system a Credential signs in to, by its type (a host-config one by its CLI). */
export function systemOf(c: Credential['spec'] | undefined): SystemDef | undefined {
  if (!c) return undefined;
  if (c.type === 'host-config') { const t = c.fromHostConfig?.tool; return SYSTEMS.find((s) => !!t && (s.hostTools ?? []).includes(t)); }
  if (c.type === 'git-https' && /github/.test(JSON.stringify(c.source ?? {}))) return SYSTEMS.find((s) => s.id === 'github');
  return SYSTEMS.find((s) => s.types.includes(c.type));
}

const signs = (sys: SystemDef, c: Credential['spec']) => systemOf(c)?.id === sys.id;
const credOfIntake = (i: Intake['spec']) => (i as { credential?: string }).credential;
const credOfSource = (s: Source['spec']) => (s as { credential?: string }).credential;
const toolsOf = (sys: SystemDef, name: string, t: ToolServer['spec']) => !!sys.tools && sys.tools.types.includes(t.type) && (!sys.tools.match || sys.tools.match.test(`${name} ${JSON.stringify(t.tools)}`));

export interface BundleRequest {
  system: string;
  /** An existing Credential, or a new one from a stored connection. */
  credential?: string;
  newCredential?: { name?: string; connection: string; inputs?: Record<string, unknown> };
  /** Read tickets or alerts through it; null: leave what reads as it is. */
  reads?: { inputs?: Record<string, unknown> } | null;
  /** Give its tools: at this level to these agents; the agents not listed that have them keep them unless `only`. */
  tools?: { level: 'read' | 'write'; agents: string[]; inputs?: Record<string, unknown>; only?: boolean } | null;
}

export interface BundleContext {
  workspace: string;
  templates: TemplateCatalogue;
  creds: Map<string, Credential['spec']>;
  servers: Map<string, ToolServer['spec']>;
  intakes: Map<string, Intake['spec']>;
  sources: Map<string, Source['spec']>;
  /** Agent documents as saved (cloned here before a change). */
  agents: Map<string, { spec: Agent['spec'] } & Doc>;
  /** Is there such a resource (in force or proposed)? */
  exists: (kind: string, name: string) => boolean;
}

export interface BundlePart { kind: string; name: string; doc: Doc; isNew: boolean; what: string }
export interface BundlePlan { system: SystemDef; credential: string; parts: BundlePart[]; problems: Record<string, string>; server?: string; reads?: string }

const API = 'dop.hypersurgery.dev/v1alpha1';
const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'x';

/**
 * What one save makes: in the order it is made (the Credential first, the agents last). What exists already is reused,
 * never made twice: the Credential named, a ToolServer or a reader of this system that signs in with it.
 */
export function planBundle(req: BundleRequest, ctx: BundleContext): BundlePlan {
  const sys = SYSTEMS.find((s) => s.id === req.system);
  if (!sys) throw new Error(`no system ${req.system}: one of ${SYSTEMS.map((s) => s.id).join(', ')}`);
  const problems: Record<string, string> = {};
  const parts: BundlePart[] = [];
  const made = (kind: string, name: string) => parts.some((p) => p.kind === kind && p.name === name);
  const exists = (kind: string, name: string) => made(kind, name) || ctx.exists(kind, name);
  const meta = (name: string) => ({ name, workspace: ctx.workspace });
  const tpl = (id: string) => ctx.templates.templates.find((t) => t.id === id);
  const creds = new Map(ctx.creds);
  const servers = new Map(ctx.servers);

  // the sign-in
  let cred = req.credential?.trim() ?? '';
  if (cred) {
    const c = creds.get(cred);
    if (!c) problems.credential = `no Credential ${cred} in this profile`;
    else if (!signs(sys, c)) problems.credential = `${cred} is a ${c.type} credential: it does not sign in to ${sys.title}`;
  } else if (req.newCredential) {
    if (!sys.credential) problems.credential = `${sys.title} is not signed in with a stored token here: use the sign-in found on this machine, or add the credential in Connections → All sign-ins`;
    else {
      const t = tpl(sys.credential.template);
      const conn = String(req.newCredential.connection ?? '').trim();
      if (!t) problems.credential = `no template ${sys.credential.template}`;
      else if (!conn) problems.connection = 'the stored connection that holds the token';
      else {
        cred = slugOf(req.newCredential.name?.trim() || conn);
        if (exists('Credential', cred)) problems.credential = `a Credential ${cred} exists: pick it, or name the new one`;
        const r = renderTemplate(t, { ...(req.newCredential.inputs ?? {}), name: cred, connection: conn });
        for (const [k, v] of Object.entries(r.problems)) problems[`credential.${k}`] = v;
        r.doc.metadata = meta(cred);
        parts.push({ kind: 'Credential', name: cred, doc: r.doc, isNew: true, what: `signs in to ${sys.title} with the stored connection ${conn}` });
        creds.set(cred, (r.doc as { spec: Credential['spec'] }).spec);
      }
    }
  } else if (!sys.noSignIn) problems.credential = `how dop signs in to ${sys.title}`;
  const out = (): BundlePlan => ({ system: sys, credential: cred, parts, problems });
  if (Object.keys(problems).length) return out();

  // reads: an Intake or a Source of this system that signs in with it, else a new one
  let readsName: string | undefined;
  if (req.reads && sys.reads) {
    const rd = sys.reads;
    const own = rd.kind === 'Intake' ? [...ctx.intakes].find(([, s]) => (s as { type?: string }).type === rd.type && credOfIntake(s) === cred) : [...ctx.sources].find(([, s]) => (s as { type?: string }).type === rd.type && credOfSource(s) === cred);
    if (own) readsName = own[0];
    else {
      let name = slugOf(String(req.reads.inputs?.name ?? '') || `${cred}-${rd.what}`);
      for (let n = 2; exists(rd.kind, name); n++) name = `${slugOf(cred)}-${rd.what}-${n}`;
      const coordinator = [...ctx.agents].find(([, a]) => a.spec.role === 'coordinator')?.[0];
      const inputs: Record<string, unknown> = { ...(req.reads.inputs ?? {}), name, credential: cred, ...(coordinator ? { coordinator } : {}) };
      const ex = expandItems(ctx.templates, [{ template: rd.template, inputs }], exists);
      for (const e of ex.errors) problems[`reads.${e}`] = e;
      for (const it of ex.items) {
        for (const [k, v] of Object.entries(it.problems)) problems[`reads.${k}`] = v;
        it.doc.metadata = meta(it.name);
        parts.push({ kind: it.kind, name: it.name, doc: it.doc, isNew: true, what: it.kind === rd.kind ? `reads ${rd.what} from ${sys.title}` : `${it.kind} ${it.name}, which it needs` });
        if (it.kind === 'Agent') ctx.agents.set(it.name, it.doc as { spec: Agent['spec'] } & Doc);
      }
      readsName = name;
    }
  } else if (req.reads && !sys.reads) problems.reads = `dop reads nothing from ${sys.title} yet: give its tools to agents instead`;

  // tools: a ToolServer of this system that signs in with it, else a new one from the template
  let server: string | undefined;
  if (req.tools && sys.tools) {
    const st = sys.tools;
    const usesCred = (t: ToolServer['spec']) => (t.credential ?? '') === cred;
    const own = [...servers].find(([n, t]) => toolsOf(sys, n, t) && usesCred(t));
    let spec: ToolServer['spec'];
    if (own) { server = own[0]; spec = own[1]; }
    else {
      const t = tpl(st.template);
      if (!t) { problems.tools = `no template ${st.template}`; return out(); }
      const base = String(req.tools.inputs?.name ?? '') || `${String(t.inputs.find((i) => i.name === 'name')?.default ?? sys.id)}`;
      let name = slugOf(base);
      if (exists('ToolServer', name)) name = slugOf(`${base}-${cred}`);
      for (let n = 2; exists('ToolServer', name); n++) name = slugOf(`${base}-${cred}-${n}`);
      const r = renderTemplate(t, { ...(req.tools.inputs ?? {}), name, ...(t.inputs.some((i) => i.name === 'credential') ? { credential: cred } : {}) });
      for (const [k, v] of Object.entries(r.problems)) problems[`tools.${k}`] = v;
      r.doc.metadata = meta(name);
      spec = (r.doc as { spec: ToolServer['spec'] }).spec;
      // a CLI that signs in with the agent's session (AWS): the server names the credential, so the agent is given it
      if (cred && !spec.credential && spec.type === 'cli' && SESSION_TYPES.has(creds.get(cred)?.type ?? '')) spec.credential = cred;
      server = name;
      servers.set(name, spec);
      parts.push({ kind: 'ToolServer', name, doc: r.doc, isNew: true, what: `${describeServer(name, spec).line}` });
    }
    const level = req.tools.level === 'write' ? 'write' : 'read';
    const want = new Set(req.tools.agents);
    for (const a of want) if (!ctx.agents.has(a)) problems[`tools.agent.${a}`] = `no agent ${a} in this profile`;
    const touch = req.tools.only ? [...ctx.agents.keys()] : [...want];
    for (const a of touch) {
      const cur = ctx.agents.get(a);
      if (!cur) continue;
      const doc = structuredClone(cur);
      const has = levelOf((cur.spec.tools ?? []).find((g) => g.server === server)?.allow, spec);
      const to: 'off' | 'read' | 'write' = want.has(a) ? level : 'off';
      if ((to === 'off' && has === 'off') || has === to) continue;
      try { withLevel(doc, server, to, spec, creds, servers); } catch (e) { problems[`tools.${a}`] = (e as Error).message; continue; }
      const madeHere = parts.find((p) => p.kind === 'Agent' && p.name === a);
      if (madeHere) { madeHere.doc = doc; continue; }
      parts.push({ kind: 'Agent', name: a, doc, isNew: false, what: to === 'off' ? `${server} taken away` : `${server} at ${to === 'read' ? 'read' : 'read + write'}` });
    }
  } else if (req.tools && !sys.tools) problems.tools = `${sys.title} has no tools for agents yet`;
  return { ...out(), ...(server ? { server } : {}), ...(readsName ? { reads: readsName } : {}) };
}

const SESSION_TYPES = new Set<string>(['aws-sts', 'host-config', 'kubeconfig', 'gcp-impersonation']);

// ---------------------------------------------------------------- the cards of what is connected

export interface ConnectionCard {
  /** The Credential it signs in with; null for the cluster dop runs in. */
  credential: string | null;
  system: string;
  title: string;
  type?: CredType;
  signIn: { state: string; reason: string; how: 'reference' | 'helper' | 'file' | 'app' | 'stored' | 'keychain' | 'cluster' | 'other'; from?: string; connection?: string };
  reads: { kind: 'Intake' | 'Source'; name: string; what: string; on: boolean }[];
  tools: { server: string; title: string; agents: { name: string; level: ToolLevel }[] }[];
  /** Agents that hold the Credential itself (their playbooks sign in with it). */
  holders: string[];
  /** Other things that name the Credential (a removal keeps it for them). */
  elsewhere: string[];
}

export interface CardsInput {
  creds: Map<string, Credential['spec']>;
  servers: Map<string, ToolServer['spec']>;
  intakes: Map<string, Intake['spec']>;
  sources: Map<string, Source['spec']>;
  agents: Map<string, Agent['spec']>;
  credState: (name: string) => { state: string; reason: string } | undefined;
  /** Other resources (kind/name) that name a credential, besides servers, readers and agents. */
  refs?: (credential: string) => string[];
}

/**
 * How a sign-in gets its value: by reference to a CLI of the person's machine (gh, glab, ~/.netrc), through a helper
 * (git's credential helper, a host config of this machine), an item of an encrypted credentials file, an app (a GitHub
 * App mints short tokens), a stored token, a keychain item.
 */
export const signInHow = (c: Credential['spec']): ConnectionCard['signIn']['how'] => {
  const s = (c.source ?? {}) as Record<string, unknown>;
  if (s.cli || s.netrc) return 'reference';
  if (s['git-credential'] || c.fromHostConfig) return 'helper';
  if (s.file) return 'file';
  if (c.type === 'github-app') return 'app';
  if (s.store) return 'stored';
  if (s.keychain) return 'keychain';
  return 'other';
};
const howOf = signInHow;
const fromOf = (c: Credential['spec']): string | undefined => {
  const s = (c.source ?? {}) as Record<string, string | Record<string, string>>;
  if (s.cli && typeof s.cli === 'string') return `the ${s.cli} sign-in of a machine`;
  if (c.fromHostConfig) return `the ${c.fromHostConfig.tool} sign-in of this machine`;
  if (typeof s.store === 'string') return `the stored connection ${s.store}`;
  if (typeof s.keychain === 'string') return `the keychain item ${s.keychain}`;
  if (typeof s.file === 'string') return `the credentials file ${s.file}`;
  if (typeof s['git-credential'] === 'string') return `git's credential helper for ${s['git-credential']}`;
  if (typeof s.netrc === 'string') return `~/.netrc of a machine (${s.netrc})`;
  return undefined;
};

/**
 * One card per sign-in: every Credential that a tool server, a reader or an agent uses (and every one of a known
 * system), with what goes through it; the cluster dop runs in is a card of its own when a server reads it.
 */
export function connectionCards(i: CardsInput): ConnectionCard[] {
  const cards: ConnectionCard[] = [];
  const agentsOf = (server: string, spec: ToolServer['spec']) => [...i.agents].flatMap(([n, a]) => { const g = (a.tools ?? []).find((t) => t.server === server); return g ? [{ name: n, level: levelOf(g.allow, spec) }] : []; });
  for (const [name, c] of i.creds) {
    const sys = systemOf(c);
    const st = i.credState(name);
    const reads: ConnectionCard['reads'] = [
      ...[...i.intakes].filter(([, s]) => credOfIntake(s) === name).map(([n, s]) => ({ kind: 'Intake' as const, name: n, what: 'tickets', on: (s as { enabled?: boolean }).enabled !== false })),
      ...[...i.sources].filter(([, s]) => credOfSource(s) === name).map(([n, s]) => ({ kind: 'Source' as const, name: n, what: ['alertmanager', 'datadog'].includes(String((s as { type?: string }).type)) ? 'alerts' : 'findings', on: (s as { enabled?: boolean }).enabled !== false })),
    ];
    const tools = [...i.servers].filter(([, t]) => t.credential === name).map(([n, t]) => ({ server: n, title: describeServer(n, t).title, agents: agentsOf(n, t) }));
    const holders = [...i.agents].filter(([, a]) => (a.credentials ?? []).includes(name)).map(([n]) => n);
    const from = fromOf(c);
    cards.push({
      credential: name, system: sys?.id ?? 'other', title: sys?.title ?? c.type, type: c.type,
      signIn: { state: st?.state ?? 'unknown', reason: st?.reason ?? 'not checked yet', how: howOf(c), ...(from ? { from } : {}), ...(typeof c.source?.store === 'string' ? { connection: c.source.store } : {}) },
      reads, tools, holders, elsewhere: i.refs?.(name) ?? [],
    });
  }
  for (const sys of SYSTEMS.filter((s) => s.noSignIn)) {
    const free = [...i.servers].filter(([n, t]) => !t.credential && toolsOf(sys, n, t));
    if (free.length) cards.push({ credential: null, system: sys.id, title: `${sys.title} (no sign-in)`, signIn: { state: 'ok', reason: 'needs no sign-in', how: 'other' }, reads: [], tools: free.map(([n, t]) => ({ server: n, title: describeServer(n, t).title, agents: agentsOf(n, t) })), holders: [], elsewhere: [] });
  }
  const cluster = [...i.servers].filter(([, t]) => t.type === 'kubernetes' && !t.credential);
  if (cluster.length) cards.push({ credential: null, system: 'kubernetes', title: 'This cluster', signIn: { state: 'ok', reason: "reads with the pod's service account", how: 'cluster' }, reads: [], tools: cluster.map(([n, t]) => ({ server: n, title: describeServer(n, t).title, agents: agentsOf(n, t) })), holders: [], elsewhere: [] });
  const rank = (c: ConnectionCard) => (c.tools.length || c.reads.length ? 0 : 1);
  return cards.sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title) || String(a.credential).localeCompare(String(b.credential)));
}

/**
 * What a removal takes away, in the order it goes: the agents' grants of its tool servers first (and the credential
 * from the agents that only held it for those), then the servers and the readers, the Credential last. `keep`: the
 * credential stays because something else still names it.
 */
export function removalPlan(card: ConnectionCard, parts: { kind: string; name: string }[] | 'all'): { grants: { agent: string; server: string }[]; remove: { kind: string; name: string }[]; keep?: string } {
  const all = parts === 'all';
  const want = (kind: string, name: string) => all || parts.some((p) => p.kind === kind && p.name === name);
  const servers = card.tools.filter((t) => want('ToolServer', t.server));
  const grants = servers.flatMap((t) => t.agents.map((a) => ({ agent: a.name, server: t.server })));
  const remove = [...servers.map((t) => ({ kind: 'ToolServer', name: t.server })), ...card.reads.filter((r) => want(r.kind, r.name)).map((r) => ({ kind: r.kind, name: r.name }))];
  let keep: string | undefined;
  if (card.credential && want('Credential', card.credential)) {
    const left = [
      ...card.tools.filter((t) => !servers.includes(t)).map((t) => `ToolServer ${t.server}`),
      ...card.reads.filter((r) => !want(r.kind, r.name)).map((r) => `${r.kind} ${r.name}`),
      ...card.elsewhere,
    ];
    if (left.length) keep = `kept: ${left.join(', ')} still ${left.length === 1 ? 'uses' : 'use'} it`;
    else remove.push({ kind: 'Credential', name: card.credential });
  }
  return { grants, remove, ...(keep ? { keep } : {}) };
}

/** "connect GitHub", «подключи github»: the system the person asks to connect, from their own words. */
export function connectAsk(text: string): SystemDef | undefined {
  const t = text.toLowerCase();
  if (!/\b(connect|hook up|link|add)\b|подключ|присоедин|добав/.test(t)) return undefined;
  if (/\bagent\b|агент/.test(t) && /\baccess\b|доступ/.test(t)) return undefined;
  const words: [string, RegExp][] = [['github', /github|гитхаб/], ['gitlab', /gitlab|гитлаб/], ['bitbucket', /bitbucket|битбакет/], ['gitea', /gitea|гитеа/], ['kubernetes', /kubernetes|k8s|кластер|кубер/],
    ['ssh', /\bssh\b|сервер/], ['aws', /\baws\b|амазон/], ['jira', /\bjira\b|джир/], ['linear', /\blinear\b/], ['slack', /\bslack\b|слак/], ['alertmanager', /alertmanager|алерт/], ['datadog', /datadog|датадог/], ['prometheus', /prometheus|прометеус/]];
  const hit = words.find(([, re]) => re.test(t));
  return hit ? SYSTEMS.find((s) => s.id === hit[0]) : undefined;
}

// ---------------------------------------------------------------- one card per system (Connections, owner 2026-12-28)

/** A stored connection of the profile: its name, its provider and the provider's title; what uses it (connection-service usedBy). */
export interface StoredConnection { name: string; provider: string; title?: string; route?: string; usedBy?: string[] }
/** A sign-in found on the person's machine (cli-creds): by what it was found, and whether it is connected already. */
export interface FoundSignIn { via: string; state?: string; exists?: boolean }

/** How a reader does now: read or pushed lately (ok), failing, its sign-in not there (unset), or not read yet. */
export interface ReadState { state: 'ok' | 'failing' | 'unset' | 'unknown'; reason?: string; at?: number; pushedAt?: number }

export interface SystemRead {
  kind: 'Intake' | 'Source'; name: string; what: string; on: boolean; credential: string | null;
  /** How it does now (readState); off when switched off. */
  state?: 'ok' | 'failing' | 'stale' | 'unset' | 'unknown' | 'off'; reason?: string;
  /** A push receiver (an Alertmanager Source with receive: true): the path its webhook posts to, and its last push. */
  receive?: { path: string; staleAfter: string; pushedAt: number | null; stale: boolean };
}

export interface SystemGroup {
  /** The system (SYSTEMS id), a credential type (`other-<type>`), a provider without a system, or `tools` for tool servers of no system. */
  id: string;
  title: string;
  line?: string;
  /** A system the Connect a system flow knows (#connect/<id>). */
  known: boolean;
  /** warning: it works, but a receiver got nothing for longer than its staleAfter. */
  state: 'ok' | 'failing' | 'warning' | 'unknown' | 'unset';
  /** Its parts need no sign-in at all (a push receiver, tools without a credential): connected without one. */
  noSignIn: boolean;
  /** One line on why it is warning or failing (a receiver with no push lately, a reader that fails). */
  warning?: string;
  /** Every sign-in of this system: one card per Credential (and the cluster's service account, or no sign-in at all). */
  signIns: ConnectionCard[];
  /** Stored connections of this system no Credential signs in with, but something else uses (an Intake by its site). */
  stored: { name: string; title: string; usedBy?: string[] }[];
  /** What dop reads from it: Intakes (tickets) and Sources (alerts, findings), with the credential they read with. */
  reads: SystemRead[];
  /** Its tool servers and which agents have them at what level. */
  tools: { server: string; title: string; credential: string | null; agents: { name: string; level: ToolLevel; pending?: { id: number; level: ToolLevel; mayApprove: boolean; stale: boolean } }[]; reads?: number; writes?: number; writeIn?: string[]; type?: ToolServer['spec']['type'] }[];
  /** How the viewer's tool switches are saved (the API fills it in): at once, or as a proposal. */
  toolGrants?: { mode: 'direct' | 'propose'; you: boolean; why: string };
  /** Sign-ins of this system found on the person's machine and not connected yet. */
  found: number;
}

/** A sign-in only models use (a Claude key, the key of an own model server): Settings → AI → Models, not a system. */
export interface ModelSignIn { name: string; kind: 'Credential' | 'connection'; title: string; type?: string; connection?: string; usedBy: { kind: 'ModelConfig' | 'ModelProvider'; name: string }[] }
/** A sign-in nothing uses: All sign-ins → Unused sign-ins, with Remove; `system`: the Connect a system flow that would use it. */
export interface UnusedSignIn { name: string; kind: 'Credential' | 'connection'; title: string; type?: string; provider?: string; system?: string }

export interface GroupsInput extends CardsInput {
  connections?: StoredConnection[];
  found?: FoundSignIn[];
  /** The readers' state now (a Source's last read or push, an Intake's sign-in). */
  readState?: (kind: 'Intake' | 'Source', name: string) => ReadState | undefined;
  /** The models of the profile and the servers of own models: who uses a model sign-in. */
  modelConfigs?: Map<string, { model: string; route: string; credential?: string }>;
  modelProviders?: Map<string, { credential?: string }>;
  now?: number;
}

export interface SystemsView { systems: SystemGroup[]; models: ModelSignIn[]; unused: UnusedSignIn[] }

const VIEW_WORDS = new Set(['sign-ins', 'reads', 'found', 'checks']);
const keyOf = (s: string) => { const k = slugOf(s); return VIEW_WORDS.has(k) ? `${k}-system` : k; };
/** Credential types of models (ModelConfig, ModelProvider): never a system dop works on. */
const MODEL_TYPES = new Set<string>(['anthropic-api', 'model-api']);
/** staleAfter of a receiver (`30m`, `3h`) in ms: at least 5 minutes, 3 hours without one (operators.ts staleMs). */
const staleAfterMs = (v: string) => { const m = /^(\d+)(m|h)$/.exec(v); return m ? Math.max(5 * 60_000, Number(m[1]) * (m[2] === 'h' ? 3_600_000 : 60_000)) : 3 * 3_600_000; };

/** The systems' cards without the model and unused sign-ins (Connections → All systems). */
export function systemGroups(i: GroupsInput): SystemGroup[] { return systemsView(i).systems; }

/**
 * One card per external system: the sign-in cards of connectionCards grouped by their system (a credential of a system
 * dop does not know by its type), the readers and tool servers that sign in with none, and what was found on the
 * person's machine. Tool servers of no system are one card, `tools`. Not a system: a sign-in only models use (Models)
 * and a stored connection or a model key nothing uses (Unused sign-ins).
 *
 * A system whose parts need no sign-in (an Alertmanager that pushes to dop's webhook, tools without a credential) is
 * connected when its parts are on and do well; a receiver with no push for longer than its staleAfter is a warning.
 * "Not set up" only when nothing of it exists.
 */
export function systemsView(i: GroupsInput): SystemsView {
  const now = i.now ?? Date.now();
  const groups = new Map<string, SystemGroup>();
  const sysById = (id: string) => SYSTEMS.find((s) => s.id === id);
  const group = (id: string, title?: string): SystemGroup => {
    let g = groups.get(id);
    if (!g) {
      const sys = sysById(id);
      g = { id, title: sys?.title ?? title ?? id, ...(sys ? { line: sys.line } : {}), known: !!sys, state: 'unset', noSignIn: false, signIns: [], stored: [], reads: [], tools: [], found: 0 };
      groups.set(id, g);
    }
    return g;
  };

  // who uses a model sign-in: ModelConfigs by their credential, or Claude's stored connection by their route; ModelProviders by their credential
  const configs = [...(i.modelConfigs ?? new Map())];
  const providers = [...(i.modelProviders ?? new Map())];
  const claudeConns = (i.connections ?? []).filter((c) => c.provider === 'claude');
  const modelUsersOfCred = (name: string): ModelSignIn['usedBy'] => [
    ...configs.filter(([, m]) => m.credential === name).map(([n]) => ({ kind: 'ModelConfig' as const, name: n })).sort((x, y) => x.name.localeCompare(y.name)),
    ...providers.filter(([, p]) => p.credential === name).map(([n]) => ({ kind: 'ModelProvider' as const, name: n })).sort((x, y) => x.name.localeCompare(y.name)),
  ];
  const modelUsersOfConn = (c: StoredConnection): ModelSignIn['usedBy'] => {
    const viaCred = [...i.creds].filter(([, x]) => x.source?.store === c.name).flatMap(([n]) => modelUsersOfCred(n));
    const direct = c.provider !== 'claude' ? [] : configs.filter(([, m]) => {
      if (m.credential || !m.model.startsWith('claude-') || (m.route !== 'api' && m.route !== 'subscription')) return false;
      const hits = claudeConns.filter((x) => x.route === m.route);
      return hits.length === 1 ? hits[0]!.name === c.name : !hits.length && claudeConns.length === 1;
    }).map(([n]) => ({ kind: 'ModelConfig' as const, name: n }));
    return [...viaCred, ...direct].sort((x, y) => x.kind.localeCompare(y.kind) || x.name.localeCompare(y.name));
  };
  const models: ModelSignIn[] = [];
  const unused: UnusedSignIn[] = [];

  const cards = connectionCards(i).filter((c) => {
    if (!c.credential || !MODEL_TYPES.has(c.type ?? '') || c.reads.length || c.tools.length || c.holders.length || c.elsewhere.length) return true;
    const store = c.signIn.connection;
    const usedBy = modelUsersOfCred(c.credential);
    if (usedBy.length) models.push({ name: c.credential, kind: 'Credential', title: c.title, ...(c.type ? { type: c.type } : {}), ...(store ? { connection: store } : {}), usedBy });
    else unused.push({ name: c.credential, kind: 'Credential', title: c.title, ...(c.type ? { type: c.type } : {}) });
    return false;
  });
  const onCard = { servers: new Set<string>(), reads: new Set<string>() };
  for (const c of cards) {
    const id = c.system === 'other' ? keyOf(`other-${c.type ?? 'credential'}`) : c.system;
    const g = group(id, c.title);
    g.signIns.push(c);
    for (const r of c.reads) { g.reads.push({ ...r, credential: c.credential }); onCard.reads.add(`${r.kind}/${r.name}`); }
    for (const t of c.tools) { g.tools.push({ ...t, credential: c.credential }); onCard.servers.add(t.server); }
  }
  // stored connections no Credential signs in with: a model's (Models), one nothing uses (Unused), else the system of their provider
  const usedStores = new Set([...i.creds.values()].map((c) => (typeof c.source?.store === 'string' ? c.source.store : '')).filter(Boolean));
  for (const c of i.connections ?? []) {
    if (usedStores.has(c.name)) continue;
    const sys = SYSTEMS.find((s) => s.provider === c.provider || (s.id === 'github' && c.provider === 'github-app'));
    const title = c.title ?? c.provider;
    const others = (c.usedBy ?? []).filter((u) => u !== 'the model');
    const mu = modelUsersOfConn(c);
    if (!others.length && (mu.length || (c.usedBy ?? []).includes('the model'))) { models.push({ name: c.name, kind: 'connection', title, connection: c.name, usedBy: mu }); continue; }
    if (!others.length) { unused.push({ name: c.name, kind: 'connection', title, provider: c.provider, ...(sys ? { system: sys.id } : {}) }); continue; }
    group(sys ? sys.id : keyOf(c.provider), title).stored.push({ name: c.name, title, usedBy: others });
  }
  // readers that sign in with no credential: the system that reads that type
  const agentsOf = (server: string, spec: ToolServer['spec']) => [...i.agents].flatMap(([n, a]) => { const g = (a.tools ?? []).find((t) => t.server === server); return g ? [{ name: n, level: levelOf(g.allow, spec) }] : []; });
  const readers: [string, 'Intake' | 'Source', { type?: string; enabled?: boolean }][] = [
    ...[...i.intakes].map(([n, s]) => [n, 'Intake', s as { type?: string }] as [string, 'Intake', { type?: string }]),
    ...[...i.sources].map(([n, s]) => [n, 'Source', s as { type?: string }] as [string, 'Source', { type?: string }]),
  ];
  for (const [n, kind, s] of readers) {
    if (onCard.reads.has(`${kind}/${n}`)) continue;
    const sys = SYSTEMS.find((x) => x.reads && x.reads.kind === kind && x.reads.type === s.type);
    if (!sys) continue;
    group(sys.id).reads.push({ kind, name: n, what: sys.reads!.what, on: s.enabled !== false, credential: null });
  }
  // how each reader does now; a push receiver with its webhook path and its last push
  for (const g of groups.values()) for (const r of g.reads) {
    const rs = i.readState?.(r.kind, r.name);
    const spec = r.kind === 'Source' ? i.sources.get(r.name) : undefined;
    const dd = spec?.type === 'datadog' && spec.datadog?.receive === true ? spec.datadog : undefined;
    const am = spec?.type === 'alertmanager' && spec.alertmanager?.receive === true ? spec.alertmanager : dd;
    if (am) {
      // Datadog posts only when a monitor changes: without staleAfter, only "nothing received yet" is stale
      const staleAfter = am.staleAfter ?? (dd ? 'never' : '3h');
      const pushedAt = rs?.pushedAt ?? null;
      r.receive = { path: `api/sources/${r.name}/${dd ? 'datadog' : 'alertmanager'}`, staleAfter, pushedAt, stale: pushedAt === null || (staleAfter !== 'never' && now - pushedAt > staleAfterMs(staleAfter)) };
    }
    if (!r.on) r.state = 'off';
    else if (rs?.state === 'failing') r.state = 'failing';
    else if (r.receive) r.state = r.receive.stale ? 'stale' : 'ok';
    else r.state = rs?.state ?? 'unknown';
    if (rs?.reason) r.reason = rs.reason;
  }
  // tool servers that sign in with none and are on no card: their system, or one card of tool servers
  for (const [n, t] of i.servers) {
    if (onCard.servers.has(n)) continue;
    const sys = SYSTEMS.find((s) => toolsOf(s, n, t));
    const g = sys ? group(sys.id) : group('tools', 'Other tool servers');
    g.tools.push({ server: n, title: describeServer(n, t).title, credential: t.credential ?? null, agents: agentsOf(n, t) });
  }
  for (const f of i.found ?? []) {
    if (f.state === 'connected' && f.exists) continue;
    const sys = SYSTEMS.find((s) => (s.via ?? []).includes(f.via));
    if (sys) group(sys.id).found++;
  }
  const ago = (ms: number) => { const m = Math.round((now - ms) / 60_000); return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`; };
  for (const g of groups.values()) {
    const st = g.signIns.map((c) => c.signIn.state);
    // the parts that need no sign-in: readers with no credential, tool servers with none (they work when they are there)
    const free = [...g.reads.filter((r) => r.credential === null).map((r) => r.state ?? 'unknown'), ...g.tools.filter((t) => t.credential === null && !onCard.servers.has(t.server)).map(() => 'ok')];
    const on = free.filter((s) => s !== 'off');
    // no credential anywhere: the no-sign-in card of a system (Prometheus inside the network), the cluster's service
    // account, readers and tools without one; an Intake without a credential still signs in (a stored connection of its site)
    g.noSignIn = g.signIns.every((c) => c.credential === null) && !g.stored.length && (free.length > 0 || g.signIns.length > 0) && g.reads.every((r) => r.kind === 'Source' && r.credential === null);
    const stale = g.reads.filter((r) => r.state === 'stale' && r.receive);
    const failing = g.reads.filter((r) => r.credential === null && r.state === 'failing');
    const missing = g.reads.filter((r) => r.credential === null && r.state === 'unset');
    // a tool server that names a credential this profile does not have: its tools cannot sign in
    const noCred = g.tools.filter((t) => t.credential !== null && !i.creds.has(t.credential));
    if (failing.length) g.warning = `${failing[0]!.kind} ${failing[0]!.name} fails${failing[0]!.reason ? `: ${failing[0]!.reason}` : ''}`;
    else if (missing.length) g.warning = `${missing[0]!.kind} ${missing[0]!.name} has no sign-in yet${missing[0]!.reason ? `: ${missing[0]!.reason}` : ''}`;
    else if (stale.length) {
      const r = stale[0]!;
      const sender = r.receive!.path.endsWith('/datadog') ? 'Datadog' : 'the Alertmanager';
      g.warning = r.receive!.pushedAt === null ? `nothing received yet: point ${sender}'s webhook at /${r.receive!.path}`
        : `nothing received for ${r.receive!.staleAfter} or more (last ${ago(r.receive!.pushedAt)} ago): check ${sender}'s webhook to /${r.receive!.path}`;
    } else if (noCred.length) g.warning = `ToolServer ${noCred[0]!.server} signs in with ${noCred[0]!.credential}, which is not a Credential of this profile: its tools cannot sign in`;
    let state: SystemGroup['state'];
    if (st.includes('failing') || failing.length) state = 'failing';
    else if (st.length) state = st.every((s) => s === 'ok' || s === 'off') ? 'ok' : st.includes('unset') ? 'unset' : 'unknown';
    else if (on.length) state = on.every((s) => s === 'ok' || s === 'stale') ? 'ok' : on.includes('unset') ? 'unset' : 'unknown';
    else if (free.length) state = 'unknown';
    else state = sysById(g.id)?.noSignIn || g.id === 'tools' ? 'ok' : g.stored.length ? 'unknown' : 'unset';
    if (state === 'ok' && (stale.length || noCred.length)) state = 'warning';
    g.state = state;
  }
  const rank = (g: SystemGroup) => (g.state === 'failing' ? 0 : g.tools.length || g.reads.length ? 1 : 2);
  return { systems: [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title)), models: models.sort((a, b) => a.name.localeCompare(b.name)), unused: unused.sort((a, b) => a.name.localeCompare(b.name)) };
}
