/**
 * Checks that go beyond one document's schema: references between resources, workspace scoping, and per-type required fields.
 * A broken reference makes the referring resource Invalid, so it is never used half-configured.
 */
import type { Catalogue, Entry } from './loader.js';
import { intakeRepositories } from './repos.js';
import { readOnlyGit, referenceSource } from './kinds.js';
import type { Agent, CloudAccount, Credential, Intake, Kind, ModelConfig, ModelProvider, ModelsSettings, OrgUnit, Playbook, Policy, Service, Source, ToolServer, Workspace } from './kinds.js';
import { allowSelects, globMatch, globToRegExp } from './glob.js';
import { canonicalJson, sha256 } from './hash.js';
import { agentGitSignIn, gitScopeRefused, type GitHost } from './git-signin.js';

const REQUIRED_BY_CREDENTIAL: Record<Credential['spec']['type'], (keyof Credential['spec'])[]> = {
  'aws-sts': ['roleArn', 'source'],
  'gcp-impersonation': ['serviceAccount', 'source'],
  'github-app': ['appId', 'source'],
  'bitbucket-token': ['source'],
  'atlassian-token': ['source'],
  'slack-bot': ['source'],
  'ssh-key': ['source'],
  'ssh-ca': ['source', 'hosts'],
  kubeconfig: ['cluster'],
  'anthropic-api': ['source'],
  'github-token': ['source'],
  'git-https': ['source'],
  'linear-token': ['source'],
  'azure-sp': ['source'],
  'jenkins-token': ['source'],
  'gitea-token': ['source', 'repositories'],
  'alertmanager-auth': ['source'],
  'datadog-auth': ['source'],
  'db-login': ['source'],
  'monitoring-auth': ['source'],
  'model-api': ['source'],
  'host-config': ['fromHostConfig'],
};

/** Credentials that only core may hold: task agents never receive them (SPEC §9.1.3). */
/** Single static tokens: the only credentials that can live in another agent's Secret. Short-lived ones would expire there. */
const DELIVERABLE: Credential['spec']['type'][] = ['anthropic-api', 'github-token', 'linear-token'];
/** May a credential go to this address? Plain http only inside the own cluster. */
function keepsSecrets(url: string): boolean {
  const u = new URL(url);
  return u.protocol === 'https:' || /\.svc(\.cluster\.local)?$/.test(u.hostname);
}
/** A host name or address of the own network: a single-label name (a compose or cluster service), .svc, .local, .internal, a private or loopback address. */
function privateHost(url: string): boolean {
  const h = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (!h.includes('.') || /\.(svc|svc\.cluster\.local|local|internal|lan|home\.arpa)$/.test(h) || h === 'localhost') return true;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (v4) { const [a, b] = [Number(v4[1]), Number(v4[2])]; return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127); }
  return /^(::1|f[cd][0-9a-f]{2}:)/i.test(h);
}
/** Static tokens core may send to an mcp-http server as its Authorization header (core broker.ts HEADER_TYPES). */
const MCP_HEADER: Credential['spec']['type'][] = ['github-token', 'linear-token', 'gitea-token', 'atlassian-token', 'jenkins-token', 'host-config'];
/** The credential types a reference source may give its root secret to (docs/cli-credentials.md). */
const REFERENCE_TYPES: Record<'cli' | 'git-credential' | 'netrc', Credential['spec']['type'][]> = {
  cli: ['github-token', 'git-https'], 'git-credential': ['github-token', 'git-https', 'bitbucket-token'], netrc: ['github-token', 'git-https', 'bitbucket-token'],
};
const CORE_ONLY: Credential['spec']['type'][] = ['atlassian-token', 'slack-bot', 'anthropic-api', 'linear-token', 'gitea-token', 'alertmanager-auth', 'db-login', 'monitoring-auth', 'model-api', 'datadog-auth'];
/** Database servers core queries itself (sql_query): their two tools. */
export const DB_TYPES: ToolServer['spec']['type'][] = ['postgres', 'mysql'];
const DB_TOOLS: Record<string, 'R' | 'W1'> = { read: 'R', write: 'W1' };

/** The tools core runs itself, all read-only, by server type. */
const READ_TOOLS: Partial<Record<ToolServer['spec']['type'], string[]>> = {
  kubernetes: ['list', 'get', 'describe', 'logs', 'events'],
  gitea: ['repos', 'pulls', 'pull', 'issues', 'issue', 'ci', 'ci_log', 'file', 'commits'],
  monitoring: ['query', 'range', 'logs', 'dashboards', 'annotations'],
};
/** The tools that write, with their lowest tier (core gitea.ts GITEA_WRITE_TIERS; also defaults.ts). */
const WRITE_TOOLS: Partial<Record<ToolServer['spec']['type'], Record<string, 'W0' | 'W1'>>> = {
  gitea: { comment: 'W0', labels: 'W0', issue_state: 'W1' },
};
const TIER_RANK = { R: 0, W0: 1, W1: 2, X: 3 } as const;

/** The credential an intake signs in with, by its type. */
const INTAKE_CREDENTIAL: Record<Intake['spec']['type'], Credential['spec']['type']> = { jira: 'atlassian-token', linear: 'linear-token', gitea: 'gitea-token', slack: 'slack-bot', github: 'github-token' };

/** The one project a JQL selects (as core's jqlProject). */
function jqlProject(jql: string): string | undefined {
  const m = [...jql.matchAll(/\bproject\s*(?:=\s*"?([A-Za-z][A-Za-z0-9_]*)"?|in\s*\(\s*"?([A-Za-z][A-Za-z0-9_]*)"?\s*\))/gi)];
  return m.length === 1 ? (m[0]![1] ?? m[0]![2])!.toUpperCase() : undefined;
}

/** Can this intake file the tickets of an auto-filing rule (SPEC §5.11.3)? The reasons it cannot. */
export function autoFileProblems(a: NonNullable<NonNullable<Policy['spec']['improve']>['autoFile']>, intake: Intake): string[] {
  const out: string[] = [];
  const s = intake.spec;
  const at = `spec.improve.autoFile`;
  if (s.type === 'slack') return [`${at}.tracker: "${intake.metadata.name}" is a slack intake; a ticket is filed in jira, linear or gitea`];
  if (a.issueType && s.type !== 'jira') out.push(`${at}.issueType: only for a jira intake`);
  if (a.project && s.type === 'gitea') out.push(`${at}.project: a gitea intake files in its repository`);
  if (s.type === 'jira' && !(a.project ?? s.project ?? jqlProject(s.jql ?? ''))) out.push(`${at}.project: "${intake.metadata.name}" names no project (its project, or one project in its jql): set project`);
  if (s.type === 'linear' && !(a.project ?? s.project ?? s.teams?.[0])) out.push(`${at}.project: "${intake.metadata.name}" names no team: set project`);
  const reads = new Set((s.labels ?? []).map((l) => l.toLowerCase()));
  for (const l of a.labels ?? []) {
    // the intake would take its own ticket back as work
    if ((s.type === 'gitea' || s.type === 'linear') && reads.has(l.toLowerCase())) out.push(`${at}.labels: "${l}" is a label ${intake.metadata.name} reads issues by: the ticket would come back as work`);
    if (s.type === 'jira' && new RegExp(`(^|[^A-Za-z0-9_-])"?${l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?($|[^A-Za-z0-9_-])`, 'i').test(s.jql ?? '')) out.push(`${at}.labels: "${l}" is in the jql of ${intake.metadata.name}: the ticket would come back as work`);
  }
  return out;
}

/** Instructions written into the resource (several lines) rather than a file of the resource folder (one line). */
export function inlineInstructions(text: string): boolean {
  return text.includes('\n');
}

/** Is the repository in a gitea-token list (`owner/name` or `owner/*`)? */
function listed(list: string[], repo: string): boolean {
  const r = repo.toLowerCase();
  return list.some((x) => { const a = x.toLowerCase(); return a.endsWith('/*') ? r.startsWith(a.slice(0, -1)) : a === r; });
}

/** `partial`: the catalogue has one workspace of several, so a name that only another one has cannot be told from a typo. */
/** What an agent's schedule (SPEC §5.21) gets wrong that the schema cannot see: the zone, empty windows, escalation. */
export function scheduleRefs(s: Agent['spec']['schedule']): string[] {
  if (!s) return [];
  const out: string[] = [];
  try { new Intl.DateTimeFormat('en-US', { timeZone: s.timezone }); } catch { out.push(`spec.schedule.timezone: ${s.timezone} is not a time zone (an IANA name, e.g. Europe/Amsterdam)`); }
  s.watch.forEach((w, i) => { if (w.from === w.to && w.from !== '00:00') out.push(`spec.schedule.watch[${i}]: from and to are both ${w.from}; 00:00 to 24:00 is the whole day`); });
  for (const d of s.holidays?.dates ?? []) { const [x, y] = d.split('..'); if (Number.isNaN(Date.parse(`${x}T00:00:00Z`)) || (y && (Number.isNaN(Date.parse(`${y}T00:00:00Z`)) || y < x!))) out.push(`spec.schedule.holidays.dates: ${d} is not a day or a range from an earlier to a later day`); }
  (s.escalate ?? []).forEach((x, i) => {
    if (!!x.person === !!x.role) out.push(`spec.schedule.escalate[${i}]: a person or a role, one of them`);
    if (x.channels.includes('slack') && !x.slack) out.push(`spec.schedule.escalate[${i}]: slack needs the channel or user it posts to (slack: "#oncall")`);
    if (x.channels.includes('telegram') && !x.telegram) out.push(`spec.schedule.escalate[${i}]: telegram needs the chat id`);
  });
  return out;
}

export function checkReferences(cat: Catalogue, readRelative: (rel: string) => string | undefined, partial = false): void {
  // the one-repository intakes of an Intake that lists repositories are checked as intakes of their own (SPEC §5.20)
  const ready = [...cat.entries, ...cat.derived].filter((e) => e.status === 'Ready' && e.resource);

  // A resource in workspace W sees W's resources and the shared ones. A shared resource is usable by any workspace,
  // so a name it references must exist in the shared scope or in at least one workspace.
  const resolve = (from: Entry, kind: Kind, name: string, scope = from.workspace): Entry | undefined => {
    if (scope) return ready.find((e) => e.kind === kind && e.name === name && (e.workspace === scope || !e.workspace));
    return ready.find((e) => e.kind === kind && e.name === name);
  };
  const need = (from: Entry, kind: Kind, name: string | undefined, field: string, scope?: string): Entry | undefined => {
    if (!name) return undefined;
    const hit = resolve(from, kind, name, scope ?? from.workspace);
    if (!hit && partial && !scope && !from.workspace) from.warnings.push(`${field}: ${kind} "${name}" is not in this workspace: what needs it stops`);
    else if (!hit) from.errors.push(`${field}: ${kind} "${name}" not found${scope || from.workspace ? ` in workspace ${scope ?? from.workspace} or shared` : ''}${from.defaults?.some((d) => d.path === field) ? ` (filled in by default: say which ${kind} to use)` : ''}`);
    return hit;
  };

  // an own model is <provider>/<model>: the ModelProvider must exist where it is used and list the model
  const modelRef = (e: Entry, ref: string | undefined, field: string, scope?: string) => {
    if (!ref || ref.startsWith('claude-')) return;
    const i = ref.indexOf('/');
    const p = need(e, 'ModelProvider', ref.slice(0, i), field, scope);
    if (p && !(p.resource as ModelProvider).spec.models.some((m) => m.name === ref.slice(i + 1))) e.errors.push(`${field}: ModelProvider "${ref.slice(0, i)}" lists no model "${ref.slice(i + 1)}"`);
  };
  const routeRefs = (e: Entry, m: ModelsSettings | undefined, scope?: string) => {
    for (const [use, refs] of Object.entries(m?.routes ?? {})) refs.forEach((r, i) => modelRef(e, r, `spec.models.routes.${use}[${i}]`, scope));
  };

  for (const e of ready) {
    switch (e.kind) {
      case 'Workspace': {
        const w = e.resource as Workspace;
        if (e.workspace) e.errors.push('metadata.workspace: a Workspace cannot belong to another workspace');
        const ws = w.metadata.name;
        // a renamed profile keeps the keychain items of a former name (spec.aliases): they are not moved
        if (![ws, ...(w.spec.aliases ?? [])].some((n) => w.spec.keychainPrefix === `devops-operator/${n}/`)) e.errors.push(`spec.keychainPrefix: must be "devops-operator/${ws}/"`);
        for (const a of w.spec.aliases ?? []) if (a === ws) e.errors.push(`spec.aliases: "${a}" is the profile's own name`);
        for (const i of w.spec.intake ?? []) need(e, 'Intake', i, 'spec.intake', ws);
        need(e, 'ModelConfig', w.spec.model, 'spec.model', ws);
        routeRefs(e, w.spec.models, ws);
        modelRef(e, w.spec.context?.learning?.model?.includes('/') ? w.spec.context.learning.model : undefined, 'spec.context.learning.model', ws);
        const pol = need(e, 'Policy', w.spec.policy, 'spec.policy', ws);
        const af = (pol?.resource as Policy | undefined)?.spec.improve?.autoFile;
        if (af) {
          // the tracker must be one of this workspace's intakes: its own, or a shared one it lists
          const it = resolve(e, 'Intake', af.tracker, ws);
          if (!it || (!it.workspace && !(w.spec.intake ?? []).includes(af.tracker))) {
            (pol!.workspace ? pol!.errors : e.warnings).push(`spec.improve.autoFile.tracker: "${af.tracker}" is not an intake of workspace ${ws}${pol!.workspace ? '' : ': nothing is filed automatically there'}`);
          }
        }
        break;
      }
      case 'Policy': {
        routeRefs(e, (e.resource as Policy).spec.models);
        // night actions (SPEC §5.21.5): one exact step each, a unique id, an agent that exists
        const seen = new Set<string>();
        ((e.resource as Policy).spec.nightActions ?? []).forEach((n, k) => {
          if (seen.has(n.id)) e.errors.push(`spec.nightActions[${k}].id: ${n.id} twice`);
          seen.add(n.id);
          if (!!n.change === !!n.commands) e.errors.push(`spec.nightActions[${k}]: exactly one of change or commands (one exact step)`);
          if (n.agent) need(e, 'Agent', n.agent, `spec.nightActions[${k}].agent`);
        });
        const a = (e.resource as Policy).spec.improve?.autoFile;
        if (!a) break;
        const hit = need(e, 'Intake', a.tracker, 'spec.improve.autoFile.tracker');
        // an Intake that lists repositories files in its first repository with the role tickets (SPEC §5.20)
        const into = hit?.expanded ? ready.find((x) => x.via === hit.name && x.workspace === hit.workspace) : hit;
        if (hit?.expanded && !into) e.errors.push(`spec.improve.autoFile.tracker: Intake ${a.tracker} has no repository with the role tickets`);
        if (into) e.errors.push(...autoFileProblems(a, into.resource as Intake));
        // a rule's intake must exist and take the rule's labels, like the tracker (SPEC §5.20.3)
        const { project: _p, issueType: _i, ...labelsOnly } = a;
        (a.rules ?? []).forEach((r, k) => {
          const to = need(e, 'Intake', r.to, `spec.improve.autoFile.rules[${k}].to`);
          const t = to?.expanded ? ready.find((x) => x.via === to.name && x.workspace === to.workspace) : to;
          if (t) e.errors.push(...autoFileProblems(labelsOnly, t.resource as Intake).map((m) => m.replace('spec.improve.autoFile.', `spec.improve.autoFile.rules[${k}]: `)));
          if (!r.kinds?.length && !r.words?.length) e.errors.push(`spec.improve.autoFile.rules[${k}]: give kinds or words, or it takes every finding`);
        });
        break;
      }
      case 'ModelConfig': {
        const m = e.resource as ModelConfig;
        const c = need(e, 'Credential', m.spec.credential, 'spec.credential');
        if (c && (c.resource as Credential).spec.type !== 'anthropic-api') e.errors.push(`spec.credential: "${m.spec.credential}" is not an anthropic-api credential`);
        const own = !m.spec.model.startsWith('claude-');
        if (!own && m.spec.route === 'api' && !m.spec.apiKeyRef && !m.spec.credential) e.errors.push('spec: route "api" needs apiKeyRef or credential');
        if (own && m.spec.credential) e.errors.push('spec.credential: an own model signs in with the credential of its ModelProvider');
        modelRef(e, m.spec.model, 'spec.model');
        (m.spec.fallback ?? []).forEach((r, i) => modelRef(e, r, `spec.fallback[${i}]`));
        if ((m.spec.fallback ?? []).includes(m.spec.model)) e.errors.push('spec.fallback: lists the model itself');
        break;
      }
      case 'ModelProvider': {
        const p = e.resource as ModelProvider;
        const c = need(e, 'Credential', p.spec.credential, 'spec.credential');
        if (c && (c.resource as Credential).spec.type !== 'model-api') e.errors.push(`spec.credential: "${p.spec.credential}" is not a model-api credential`);
        if (c && !keepsSecrets(p.spec.url) && !privateHost(p.spec.url)) e.errors.push('spec.url: a key goes over plain http only to a host of your own network (a cluster service, a private address); use https');
        const names = p.spec.models.map((m) => m.name);
        const dup = names.find((n, i) => names.indexOf(n) !== i);
        if (dup) e.errors.push(`spec.models: "${dup}" is listed twice`);
        if (p.spec.location === 'external' && !/^https:/.test(p.spec.url)) e.errors.push('spec.url: an external provider is reached over https');
        break;
      }
      case 'ToolServer': {
        const t = e.resource as ToolServer;
        need(e, 'Credential', t.spec.credential, 'spec.credential');
        const credOf = (n: string) => resolve(e, 'Credential', n)?.resource as Credential | undefined;
        // dop link: the commands of a server whose credential stays on a person's laptop run there (cli only, no folder)
        // (an ssh server: ssh_run on its pinned hosts with the person's own key; each host is the laptop's ssh:<host name>)
        const lc = t.spec.credential ? credOf(t.spec.credential) : undefined;
        // (linkCopy: the commands run in a worker with a short-lived copy the laptop mints for the step)
        if (lc?.spec.heldBy === 'link' && !lc.spec.linkCopy) {
          const tool = lc.spec.fromHostConfig?.tool;
          if (t.spec.type === 'ssh') {
            if (tool !== 'ssh') e.errors.push(`spec.credential: "${t.spec.credential}" is a ${tool} sign-in of the laptop; an ssh server through a dop link needs one of tool ssh`);
            if (lc.spec.fromHostConfig?.host) e.errors.push(`spec.credential: "${t.spec.credential}" names one Host; for an ssh server leave host out (each host of the server is offered as ssh:<host name>)`);
          } else if (t.spec.type !== 'cli') e.errors.push(`spec.credential: "${t.spec.credential}" is kept on a person's laptop (heldBy link); only a cli or an ssh server runs commands through a dop link`);
          else if (tool === 'ssh' && !lc.spec.fromHostConfig?.host) e.errors.push(`spec.credential: "${t.spec.credential}" names no Host; a cli server runs ssh through a link only with one (fromHostConfig.host)`);
          if (t.spec.workdir) e.errors.push('spec.workdir: commands through a dop link run in an empty folder on the laptop');
        }
        if (lc?.spec.heldBy === 'link' && lc.spec.linkCopy && t.spec.type !== 'cli') e.errors.push(`spec.credential: "${t.spec.credential}" is copied for a step (linkCopy): only a cli server runs commands in a worker with it`);
        if (t.spec.type === 'cli') {
          t.spec.tools.forEach((tool, i) => { if (!tool.match) e.errors.push(`spec.tools[${i}] (${tool.name}): a cli tool needs "match"`); });
          if (!t.spec.image) e.warnings.push('spec.image: no image, the default toolbox image is used');
        } else {
          t.spec.tools.forEach((tool, i) => { if (tool.match) e.errors.push(`spec.tools[${i}] (${tool.name}): "match" is only for cli servers`); });
        }
        if (t.spec.type === 'mcp-stdio' && !t.spec.command?.length) e.errors.push('spec.command: an mcp-stdio server needs a command');
        if (t.spec.type === 'mcp-http' && !t.spec.url) e.errors.push('spec.url: an mcp-http server needs a url');
        if (t.spec.type === 'mcp-stdio' && t.spec.runsIn === 'core') e.errors.push('spec.runsIn: an mcp-stdio server runs in the task\'s worker, never in core');
        if (t.spec.type === 'mcp-http' && t.spec.runsIn === 'worker') e.errors.push('spec.runsIn: core reaches an mcp-http server; to run one in the worker, use mcp-stdio');
        if (t.spec.type === 'mcp-http' && t.spec.credential) {
          if (t.spec.url && !keepsSecrets(t.spec.url)) e.errors.push('spec.url: a credential is sent only over https, or http to a service of the own cluster (<name>.<namespace>.svc)');
          const c = credOf(t.spec.credential);
          if (c && !MCP_HEADER.includes(c.spec.type)) e.errors.push(`spec.credential: a ${c.spec.type} credential cannot be sent to an MCP server (one of ${MCP_HEADER.join(', ')})`);
        }
        if (t.spec.type === 'a2a' && !t.spec.agentCard) e.errors.push('spec.agentCard: an a2a server needs an agent card url');
        if (t.spec.type === 'a2a' && t.spec.tools.some((x) => x.name !== 'ask')) e.errors.push('spec.tools: an a2a server has one tool, "ask"');
        if (t.spec.type === 'kubernetes' && (t.spec.credential || t.spec.url || t.spec.agentCard)) e.errors.push('spec: a kubernetes server reads the own cluster with the pod\'s service account; it takes no credential or address');
        if (t.spec.cluster && t.spec.type !== 'kubernetes') e.errors.push('spec.cluster: only for a kubernetes server');
        if (t.spec.cluster && t.spec.changes) e.errors.push('spec.changes: the DOP Cluster Agent only reads; changes are for the cluster dop runs in');
        if (t.spec.type === 'gitea') {
          if (!e.workspace) e.errors.push('metadata.workspace: a gitea server uses a credential, so it must belong to a workspace');
          if (!t.spec.credential) e.errors.push('spec.credential: a gitea server needs a gitea-token credential');
          const c = t.spec.credential ? credOf(t.spec.credential) : undefined;
          if (c && c.spec.type !== 'gitea-token') e.errors.push(`spec.credential: "${t.spec.credential}" is not a gitea-token credential`);
          if (t.spec.url || t.spec.agentCard) e.errors.push('spec.url: the address of a gitea server comes from its stored connection');
        }
        if (t.spec.monitoring && t.spec.type !== 'monitoring') e.errors.push('spec.monitoring: only for a monitoring server');
        if (t.spec.type === 'monitoring' && (t.spec.credential || t.spec.url || t.spec.agentCard || t.spec.image || t.spec.command)) e.errors.push('spec: a monitoring server uses the stored monitoring connections (Connections → All sign-ins); it takes no credential, address or image');
        if (t.spec.db && !DB_TYPES.includes(t.spec.type)) e.errors.push('spec.db: only for a postgres or mysql server');
        if (DB_TYPES.includes(t.spec.type)) {
          const db = t.spec.db;
          if (!db) e.errors.push(`spec.db: a ${t.spec.type} server needs db (host and database)`);
          if (t.spec.url || t.spec.agentCard || t.spec.command || t.spec.image || t.spec.changes || t.spec.deliver || t.spec.shell || t.spec.workdir) e.errors.push(`spec: a ${t.spec.type} server is queried by core; it takes no url, command, image, changes, deliver, shell or workdir`);
          if (t.spec.runsIn === 'worker') e.errors.push(`spec.runsIn: core queries a ${t.spec.type} server itself`);
          for (const x of t.spec.tools) {
            if (!(x.name in DB_TOOLS)) e.errors.push(`spec.tools: a ${t.spec.type} server has read (R) and write (W1), not "${x.name}"`);
            else if (x.tier !== DB_TOOLS[x.name]) e.errors.push(`spec.tools: ${x.name} is tier ${DB_TOOLS[x.name]}`);
          }
          if (!t.spec.tools.some((x) => x.name === 'read')) e.errors.push('spec.tools: a database server needs read');
          if (!e.workspace) e.errors.push(`metadata.workspace: a ${t.spec.type} server uses a credential, so it must belong to a workspace`);
          if (db && !db.host) e.errors.push('spec.db.host: the address of the database server');
          if (db && !db.database) e.errors.push('spec.db.database: the database to connect to');
          if (!t.spec.credential) e.errors.push(`spec.credential: a ${t.spec.type} server needs a db-login credential`);
          const c = t.spec.credential ? credOf(t.spec.credential) : undefined;
          if (c && c.spec.type !== 'db-login') e.errors.push(`spec.credential: "${t.spec.credential}" is not a db-login credential`);
          if (db?.host && !(t.spec.egress ?? []).some((p) => p.toLowerCase() === db.host!.toLowerCase() || (p.startsWith('*.') && db.host!.toLowerCase().endsWith(p.slice(1).toLowerCase())))) e.errors.push(`spec.egress: add ${db.host}: core reaches the database only through the egress allow-list`);
          if (db?.tls === 'disable') e.warnings.push('spec.db.tls: disable sends the password and the data in clear; only on a private network');
        }
        const reads = READ_TOOLS[t.spec.type];
        if (reads) {
          const writes = WRITE_TOOLS[t.spec.type] ?? {};
          for (const x of t.spec.tools) {
            const least = writes[x.name];
            // a write is never R: it would run at once, wherever R runs without a person
            if (least) { if (TIER_RANK[x.tier] < TIER_RANK[least]) e.errors.push(`spec.tools: ${x.name} writes, so its tier is ${least} or higher, not ${x.tier}`); }
            else if (!reads.includes(x.name)) e.errors.push(`spec.tools: a ${t.spec.type} server has ${[...reads, ...Object.keys(writes)].join(', ')}, not "${x.name}"`);
            else if (x.tier !== 'R') e.errors.push(`spec.tools: ${x.name} only reads, so its tier is R`);
          }
        }
        if (t.spec.changes) {
          if (t.spec.type !== 'kubernetes') e.errors.push('spec.changes: only for a kubernetes server');
          const ns = t.spec.changes.namespaces.map((x) => x.namespace);
          const twice = ns.find((x, i) => ns.indexOf(x) !== i);
          if (twice) e.errors.push(`spec.changes.namespaces: ${twice} is listed twice`);
          const r = t.spec.changes.replicas;
          if (r && (r.min ?? 1) > (r.max ?? 10)) e.errors.push('spec.changes.replicas: min is above max');
        }
        if (t.spec.type === 'ssh') {
          if (!e.workspace) e.errors.push('metadata.workspace: an ssh server uses a credential, so it must belong to a workspace');
          if (!t.spec.ssh) e.errors.push('spec.ssh: an ssh server needs its hosts (spec.ssh.hosts)');
          if (!t.spec.credential) e.errors.push('spec.credential: an ssh server needs an ssh-key credential (or one of tool ssh kept on the laptop, heldBy link)');
          const c = t.spec.credential ? credOf(t.spec.credential) : undefined;
          if (c && c.spec.type !== 'ssh-key' && c.spec.heldBy !== 'link') e.errors.push(`spec.credential: "${t.spec.credential}" is a ${c.spec.type} credential; an ssh server signs in with an ssh-key`);
          if (t.spec.url || t.spec.agentCard || t.spec.image || t.spec.command) e.errors.push('spec: an ssh server is reached by core over SSH; it takes no url, agentCard, image or command');
          if (t.spec.tools.some((x) => x.name !== 'run')) e.errors.push('spec.tools: an ssh server has one tool, "run" (its tier is the highest a command may have here)');
          const hosts = t.spec.ssh?.hosts ?? [];
          const names = hosts.map((h) => h.name);
          hosts.forEach((h, i) => {
            if (names.indexOf(h.name) !== i) e.errors.push(`spec.ssh.hosts[${i}]: ${h.name} is listed twice`);
            if (h.proxyJump) {
              const j = hosts.find((x) => x.name === h.proxyJump);
              if (h.proxyJump === h.name) e.errors.push(`spec.ssh.hosts[${i}].proxyJump: a host cannot jump through itself`);
              else if (!j) e.errors.push(`spec.ssh.hosts[${i}].proxyJump: "${h.proxyJump}" is not a host of this server`);
              else if (j.proxyJump) e.errors.push(`spec.ssh.hosts[${i}].proxyJump: ${j.name} jumps itself; one hop only`);
            }
            if (!h.hostKeys?.length) e.warnings.push(`spec.ssh.hosts[${i}]: ${h.name} has no pinned host key yet: no command runs there until a person confirms one (Add host)`);
          });
          const r = t.spec.ssh?.rules ?? {};
          for (const tier of ['R', 'W0', 'W1', 'never'] as const) {
            (r[tier] ?? []).forEach((pat, i) => {
              for (const tok of pat.trim().split(/\s+/)) {
                const g = tok.replace(/^\[(.*)\]$/, '$1');
                if (/^<[a-z]+>$/.test(g) || g === '...' || g === '*') continue;
                try { globToRegExp(g); } catch (x) { e.errors.push(`spec.ssh.rules.${tier}[${i}]: ${(x as Error).message}`); }
              }
            });
          }
        } else if (t.spec.ssh) e.errors.push('spec.ssh: only for an ssh server');
        if (t.spec.deliver && t.spec.type !== 'a2a') e.errors.push('spec.deliver: only for an a2a server');
        if (t.spec.type === 'a2a' && (t.spec.credential || t.spec.deliver)) {
          if (!e.workspace) e.errors.push('metadata.workspace: an a2a server that gets a credential must belong to a workspace');
          if (t.spec.agentCard && !keepsSecrets(t.spec.agentCard)) e.errors.push('spec.agentCard: a credential is sent only over https, or http to a service of the own cluster (<name>.<namespace>.svc)');
        }
        if (t.spec.type === 'a2a' && t.spec.credential) {
          const c = credOf(t.spec.credential);
          if (c && c.spec.type !== 'anthropic-api') e.errors.push(`spec.credential: an a2a server gets the model key with each question, so "${t.spec.credential}" must be an anthropic-api credential; put others under deliver`);
        }
        (t.spec.deliver ?? []).forEach((d, i) => {
          need(e, 'Credential', d.credential, `spec.deliver[${i}].credential`);
          const c = credOf(d.credential);
          if (c && !DELIVERABLE.includes(c.spec.type)) e.errors.push(`spec.deliver[${i}]: a ${c.spec.type} credential cannot be copied (one of ${DELIVERABLE.join(', ')})`);
          if (c && !c.spec.source?.store) e.errors.push(`spec.deliver[${i}]: "${d.credential}" must come from a stored connection (source.store)`);
        });
        const names = t.spec.tools.map((x) => x.name);
        const dup = names.filter((n, i) => names.indexOf(n) !== i);
        if (dup.length) e.errors.push(`spec.tools: duplicate tool names ${[...new Set(dup)].join(', ')}`);
        break;
      }
      case 'Credential': {
        const c = e.resource as Credential;
        if (!e.workspace && c.spec.source) e.errors.push('metadata.workspace: a credential with a source must belong to a workspace');
        if (c.spec.source) {
          const src = c.spec.source;
          const ways = [src.keychain, src.store, src.cli, src['git-credential'], src.netrc, src.file].filter((x) => x !== undefined).length;
          if (ways !== 1) e.errors.push('spec.source: one of keychain, store, cli, git-credential, netrc or file');
          if ((src.file === undefined) !== (src.item === undefined)) e.errors.push('spec.source: file and item go together (the credentials file and the id of its item)');
          if (src.file !== undefined && !['github-token', 'git-https', 'bitbucket-token'].includes(c.spec.type)) e.errors.push(`spec.source: a ${c.spec.type} credential cannot come from a credentials file (it can for github-token, git-https, bitbucket-token)`);
          const ref = referenceSource(src);
          if ((src.host !== undefined || src.account !== undefined) && !src.cli) e.errors.push('spec.source: host and account are only for cli');
          if (ref && !REFERENCE_TYPES[ref].includes(c.spec.type)) e.errors.push(`spec.source: a ${c.spec.type} credential cannot come from ${ref === 'cli' ? `the ${src.cli} CLI` : ref} (it can for ${REFERENCE_TYPES[ref].join(', ')})`);
          if (src.cli === 'glab' && c.spec.type === 'github-token') e.errors.push('spec.source: glab signs in to GitLab: use type git-https');
          if (src.cli === 'gh' && c.spec.type === 'git-https' && !src.host) e.errors.push('spec.source.host: gh for git-https names the host (a GitHub Enterprise server)');
          if (c.spec.type === 'bitbucket-token' && ref && ref !== 'cli' && (src['git-credential'] ?? src.netrc) !== 'bitbucket.org') e.errors.push('spec.source: a bitbucket-token by reference is for bitbucket.org; another Bitbucket host is git-https');
        }
        for (const f of REQUIRED_BY_CREDENTIAL[c.spec.type]) if (c.spec[f] === undefined) e.errors.push(`spec.${String(f)}: required for type ${c.spec.type}`);
        if (CORE_ONLY.includes(c.spec.type) && c.spec.heldBy === 'worker') e.errors.push(`spec.heldBy: ${c.spec.type} is held by core only`);
        if (c.spec.type === 'gitea-token') {
          if (c.spec.source && !c.spec.source.store) e.errors.push('spec.source: a gitea-token comes from a stored connection (source.store)');
          for (const r of c.spec.repositories ?? []) if (!/^[A-Za-z0-9_.-]+\/(\*|[A-Za-z0-9_.-]+)$/.test(r)) e.errors.push(`spec.repositories: "${r}" is not owner/name or owner/*`);
          for (const r of c.spec.writeRepositories ?? []) {
            if (!/^[A-Za-z0-9_.-]+\/(\*|[A-Za-z0-9_.-]+)$/.test(r)) e.errors.push(`spec.writeRepositories: "${r}" is not owner/name or owner/*`);
            // owner/* is within the list only when the list has owner/* too
            else if (!(c.spec.repositories ?? []).some((x) => x.toLowerCase() === r.toLowerCase()) && !(!r.endsWith('/*') && listed(c.spec.repositories ?? [], r))) e.errors.push(`spec.writeRepositories: "${r}" is not in spec.repositories: a repository written in is also one read`);
          }
        } else if (c.spec.writeRepositories) {
          // a git credential by reference is read-only until a person lists the repositories git may push to
          if (!readOnlyGit(c.spec.source) || !['github-token', 'git-https', 'bitbucket-token'].includes(c.spec.type)) e.errors.push('spec.writeRepositories: only for type gitea-token, or a git credential by reference (source cli, git-credential, netrc or file)');
          for (const r of c.spec.writeRepositories) if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(r)) e.errors.push(`spec.writeRepositories: "${r}" is not owner/name (group/sub/name on GitLab)`);
        }
        if (c.spec.type === 'kubeconfig') {
          if (c.spec.cluster === 'in-cluster') {
            if (!c.spec.kubeServiceAccount) e.errors.push('spec.kubeServiceAccount: required for cluster in-cluster (<namespace>/<name>)');
            else if (c.spec.kubeServiceAccount.startsWith('kube-system/')) e.errors.push('spec.kubeServiceAccount: never a ServiceAccount of kube-system');
            if (c.spec.via) e.errors.push('spec.via: an in-cluster kubeconfig rides on no other credential');
            if (c.spec.source) e.errors.push('spec.source: an in-cluster kubeconfig has no root secret: core mints with its own service account');
            const m = /^(\d+)(s|m|h|d)$/.exec(c.spec.ttl ?? '');
            if (m && Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's'] < 600) e.errors.push('spec.ttl: Kubernetes mints tokens of 10m at least');
          } else {
            if (c.spec.cluster && !c.spec.via) e.errors.push('spec.via: required for an eks: or gke: cluster (the aws-sts or gcp-impersonation credential)');
            if (c.spec.kubeServiceAccount) e.errors.push('spec.kubeServiceAccount: only for cluster in-cluster');
          }
        } else if (c.spec.kubeServiceAccount) e.errors.push('spec.kubeServiceAccount: only for type kubeconfig');
        if (c.spec.mintTier === 'X') e.errors.push('spec.mintTier: X would make the credential unusable; remove the resource instead');
        if (c.spec.fromHostConfig && c.spec.type !== 'host-config') e.errors.push('spec.fromHostConfig: only for type host-config');
        if (c.spec.heldBy === 'link' && c.spec.type !== 'host-config') e.errors.push('spec.heldBy: link only for type host-config (a sign-in of the person\'s laptop, by name)');
        if (c.spec.type === 'host-config') {
          const h = c.spec.fromHostConfig;
          if (c.spec.source) e.errors.push('spec.source: a host-config credential keeps no secret: it names the sign-in of the person\'s machine (fromHostConfig)');
          if (h?.tool === 'aws' && !h.profile) e.errors.push('spec.fromHostConfig.profile: required for tool aws');
          if (h?.tool === 'kubectl' && !h.context) e.errors.push('spec.fromHostConfig.context: required for tool kubectl');
          if (h?.tool === 'file' && (!h.file || !h.values || !Object.keys(h.values).length)) e.errors.push('spec.fromHostConfig: tool file needs file and values');
          if (h && h.tool !== 'file' && (h.file || h.values)) e.errors.push('spec.fromHostConfig: file and values are only for tool file');
          if (h && (h.tool === 'ssh' || h.tool === 'glab') && c.spec.heldBy !== 'link') e.errors.push(`spec.fromHostConfig.tool: ${h.tool} only with heldBy link (dop link runs it on the person's laptop)`);
          if (c.spec.heldBy === 'link' && h?.tool === 'file') e.errors.push('spec.heldBy: link runs CLIs on the laptop; tool file is not one');
          if (c.spec.heldBy === 'link' && h?.tool === 'gcloud' && !h.configuration) e.errors.push('spec.fromHostConfig.configuration: required for tool gcloud with heldBy link');
          if (c.spec.linkCopy && (c.spec.heldBy !== 'link' || !h || !['aws', 'kubectl', 'ssh'].includes(h.tool))) e.errors.push('spec.linkCopy: only for heldBy link with tool aws, kubectl or ssh (the kinds a laptop can mint a short-lived copy of)');
          if (typeof c.spec.linkCopy === 'object' && c.spec.linkCopy.serviceAccount && h?.tool !== 'kubectl') e.errors.push('spec.linkCopy.serviceAccount: only for tool kubectl (a TokenRequest)');
          if (c.spec.linkCopy && h?.tool === 'ssh' && !h.host) e.errors.push('spec.linkCopy: an SSH certificate is for one Host: fromHostConfig.host');
        }
        break;
      }
      case 'Agent': {
        const a = e.resource as Agent;
        need(e, 'ModelConfig', a.spec.model, 'spec.model');
        e.errors.push(...scheduleRefs(a.spec.schedule));
        for (const type of Object.keys(READ_TOOLS)) {
          const same = (a.spec.tools ?? []).map((t) => t.server).filter((n) => (resolve(e, 'ToolServer', n)?.resource as ToolServer | undefined)?.spec.type === type);
          if (same.length > 1) e.errors.push(`spec.tools: one ${type} server per agent, not ${same.join(' and ')}`);
        }
        for (const [i, t] of (a.spec.tools ?? []).entries()) {
          const srv = need(e, 'ToolServer', t.server, `spec.tools[${i}].server`);
          if (!srv) continue;
          const tools = (srv.resource as ToolServer).spec.tools;
          for (const allow of t.allow) {
            if (!tools.some((x) => allowSelects(allow, x.name))) e.errors.push(`spec.tools[${i}].allow: "${allow}" matches no tool of ${t.server}`);
          }
          // only these repositories: inside what the server's credential lists (a scope never widens it)
          if (t.repositories?.length) {
            const sc = (srv.resource as ToolServer).spec.credential;
            const list = sc ? (resolve(e, 'Credential', sc)?.resource as Credential | undefined)?.spec.repositories : undefined;
            if (!list?.length) e.errors.push(`spec.tools[${i}].repositories: ${t.server} has no credential that lists repositories to narrow`);
            else for (const r of t.repositories) if (!list.some((a) => globMatch(a.toLowerCase(), r.toLowerCase()))) e.errors.push(`spec.tools[${i}].repositories: ${r} is not in the repositories of ${sc} (${list.join(', ')})`);
          }
        }
        for (const c of a.spec.credentials ?? []) {
          const hit = need(e, 'Credential', c, 'spec.credentials');
          if (hit && CORE_ONLY.includes((hit.resource as Credential).spec.type)) e.errors.push(`spec.credentials: "${c}" is held by core only and cannot be given to an agent`);
          const hc = hit ? (hit.resource as Credential).spec : undefined;
          if (hc?.type === 'ssh-key' && (!hc.hosts || !hc.knownHosts)) e.errors.push(`spec.credentials: "${c}" has no hosts and knownHosts: an agent's worker gets an ssh-key only with them; for commands run by core, use an ssh ToolServer`);
        }
        for (const s of a.spec.spawns ?? []) {
          const hit = need(e, 'Agent', s, 'spec.spawns');
          if (hit && (hit.resource as Agent).spec.role === 'coordinator') e.errors.push(`spec.spawns: "${s}" is a coordinator`);
        }
        if (a.spec.spawns?.length && a.spec.role !== 'coordinator') e.errors.push('spec.spawns: only a coordinator spawns agents');
        // the instructions are part of the agent: hash them together, so a prompt change is a new version
        // several lines are the instructions themselves (a template, the dashboard); one line is a file of the folder
        const dir = e.file.includes('/') ? e.file.slice(0, e.file.lastIndexOf('/') + 1) : '';
        const text = inlineInstructions(a.spec.instructions) ? a.spec.instructions : readRelative(dir + a.spec.instructions);
        if (text === undefined) e.errors.push(`spec.instructions: file "${dir + a.spec.instructions}" not found`);
        else { e.hash = sha256(canonicalJson(a) + '\n' + text); e.instructions = text; }
        break;
      }
      case 'Playbook': {
        const p = e.resource as Playbook;
        const agent = need(e, 'Agent', p.spec.agent, 'spec.agent');
        if (agent && (agent.resource as Agent).spec.role === 'coordinator') e.errors.push(`spec.agent: "${p.spec.agent}" is a coordinator, a playbook needs a task agent`);
        const ids = p.spec.steps.map((s) => s.id);
        const dup = ids.filter((n, i) => ids.indexOf(n) !== i);
        if (dup.length) e.errors.push(`spec.steps: duplicate step ids ${[...new Set(dup)].join(', ')}`);
        // a checkout or a pull request without a credential signs in with the agent's own connection of that host (SPEC §8.1)
        const inherit = (host: GitHost, field: string, repo: string | undefined, write: boolean) => {
          const a = agent?.resource as Agent | undefined;
          if (!a) return;
          const look = {
            server: (n: string) => (resolve(e, 'ToolServer', n)?.resource as ToolServer | undefined)?.spec,
            credential: (n: string) => (resolve(e, 'Credential', n)?.resource as Credential | undefined)?.spec,
          };
          const r = agentGitSignIn(p.spec.agent, a.spec, host, look);
          if ('error' in r) { e.errors.push(`${field}: ${r.error}`); return; }
          // a fixed repository outside the agent's scope: the step would block when it runs; {{input}} is checked at plan time
          const why = repo && !repo.includes('{{') ? gitScopeRefused(p.spec.agent, r.signIn, repo, write) : undefined;
          if (why) e.warnings.push(`${field}: ${why}`);
        };
        p.spec.steps.forEach((s, i) => {
          if (s.tier === 'X') e.errors.push(`spec.steps[${i}] (${s.id}): an X step can never run`);
          if (s.credential && s.credential !== 'from-environment') need(e, 'Credential', s.credential, `spec.steps[${i}].credential`);
          if (s.expects && (s.output || s.run || s.change || s.runBy === 'core')) e.errors.push(`spec.steps[${i}] (${s.id}): expects is for an agent step without an output; core writes an output, a run or a change itself`);
          if (s.change) {
            if (s.tier === 'R') e.errors.push(`spec.steps[${i}] (${s.id}): a change writes, so its tier is W0 or W1`);
            if (s.runBy === 'agent') e.errors.push(`spec.steps[${i}] (${s.id}): core makes a change itself, not an agent`);
            if (s.credential) e.errors.push(`spec.steps[${i}] (${s.id}): a change uses core's service account, not a credential`);
            if ((s.change.action === 'scale') !== (s.change.replicas !== undefined)) e.errors.push(`spec.steps[${i}] (${s.id}): replicas goes with scale, and only with it`);
            const srv = s.change.server ? resolve(e, 'ToolServer', s.change.server)?.resource as ToolServer | undefined : undefined;
            if (s.change.server && !srv) need(e, 'ToolServer', s.change.server, `spec.steps[${i}].change.server`);
            else if (srv && (srv.spec.type !== 'kubernetes' || !srv.spec.changes)) e.errors.push(`spec.steps[${i}].change.server: "${s.change.server}" is not a kubernetes server with spec.changes`);
          }
          if (s.output) {
            const o = s.output;
            const vcs = o.kind === 'pull-request' || o.kind === 'repository' || o.kind === 'branch-protection';
            if (s.tier === 'R') e.errors.push(`spec.steps[${i}] (${s.id}): an output is written, so its tier is W0 or W1`);
            if (s.change) e.errors.push(`spec.steps[${i}] (${s.id}): a step has a change or an output, not both`);
            if (s.runBy === 'core') e.errors.push(`spec.steps[${i}] (${s.id}): an agent drafts an output; core writes it`);
            if (vcs && !o.host) e.errors.push(`spec.steps[${i}].output.host: a ${o.kind} is written to github or gitea`);
            if (vcs && o.host && !o.credential) inherit(o.host, `spec.steps[${i}].output`, o.repo, true);
            if (!vcs && (o.host || o.credential || o.repo)) e.errors.push(`spec.steps[${i}].output: a ${o.kind} takes no host, credential or repo`);
            if (o.repo && !/^([A-Za-z0-9_.-]+|\{\{\s*[A-Za-z0-9_-]+\s*\}\})\/([A-Za-z0-9_.-]+|\{\{\s*[A-Za-z0-9_-]+\s*\}\})$|^\{\{\s*[A-Za-z0-9_-]+\s*\}\}$/.test(o.repo)) e.errors.push(`spec.steps[${i}].output.repo: owner/name or {{input}}`);
            const c = o.credential ? need(e, 'Credential', o.credential, `spec.steps[${i}].output.credential`)?.resource as Credential | undefined : undefined;
            const want = o.host === 'gitea' ? ['gitea-token'] : ['github-app', 'github-token'];
            if (c && o.host && !want.includes(c.spec.type)) e.errors.push(`spec.steps[${i}].output.credential: "${o.credential}" is a ${c.spec.type} credential; ${o.host} needs ${want.join(' or ')}`);
          }
          if (s.run) {
            const r = s.run;
            const at = `spec.steps[${i}].run`;
            if (s.runBy !== 'core') e.errors.push(`${at}: fixed commands are run by core: add runBy: core`);
            if (s.change || s.output) e.errors.push(`spec.steps[${i}] (${s.id}): a step has run, a change or an output, only one`);
            const srv = resolve(e, 'ToolServer', r.server)?.resource as ToolServer | undefined;
            if (!srv) need(e, 'ToolServer', r.server, `${at}.server`);
            else if (srv.spec.type !== 'cli') e.errors.push(`${at}.server: "${r.server}" is not a cli server`);
            for (const [j, c] of [...r.commands.map((c) => ['commands', c] as const), ...(r.verify ?? []).map((c) => ['verify', c] as const)].entries()) {
              // no shell: the same characters the agent's commands may not use
              if (/[;&|<>`\n]|\$[({]/.test(c[1])) e.errors.push(`${at}.${c[0]}: "${c[1].slice(0, 60)}" has shell syntax; core runs commands without a shell (entry ${j})`);
            }
            if (r.dir === '.dop' || r.planFile?.split('/')[0] === '.dop' || r.planFile?.split('/').includes('..')) e.errors.push(`${at}: not the credentials folder, no ".."`);
            if (r.plan) {
              const j = p.spec.steps.findIndex((x) => x.id === r.plan);
              if (j < 0 || j >= i) e.errors.push(`${at}.plan: "${r.plan}" is not an earlier step`);
              else if (!p.spec.steps[j]!.run?.planFile) e.errors.push(`${at}.plan: step ${r.plan} saves no planFile`);
              if (s.tier === 'R') e.errors.push(`spec.steps[${i}] (${s.id}): a step that applies a plan writes, so its tier is W0 or W1`);
            }
          }
          if (s.checkout) {
            const k = s.checkout;
            if (s.change) e.errors.push(`spec.steps[${i}] (${s.id}): a step has a change or a checkout, not both`);
            if (!/^([A-Za-z0-9_.-]+|\{\{\s*[A-Za-z0-9_-]+\s*\}\})\/([A-Za-z0-9_.-]+|\{\{\s*[A-Za-z0-9_-]+\s*\}\})$|^\{\{\s*[A-Za-z0-9_-]+\s*\}\}$/.test(k.repo)) e.errors.push(`spec.steps[${i}].checkout.repo: owner/name or {{input}}`);
            if (k.ref && k.pullRequest) e.errors.push(`spec.steps[${i}].checkout: ref or pullRequest, not both`);
            if (k.dir === '.dop') e.errors.push(`spec.steps[${i}].checkout.dir: not the credentials folder`);
            if (!k.credential) inherit(k.host, `spec.steps[${i}].checkout`, k.repo, false);
            const c = k.credential ? need(e, 'Credential', k.credential, `spec.steps[${i}].checkout.credential`)?.resource as Credential | undefined : undefined;
            const want = k.host === 'gitea' ? ['gitea-token'] : ['github-app', 'github-token'];
            if (c && !want.includes(c.spec.type)) e.errors.push(`spec.steps[${i}].checkout.credential: "${k.credential}" is a ${c.spec.type} credential; ${k.host} needs ${want.join(' or ')}`);
          }
        });
        break;
      }
      case 'Intake': {
        const i = e.resource as Intake;
        if (i.spec.type === 'github' && !i.spec.repositories) { e.errors.push('spec.repositories: a github intake lists the repositories it reads as knowledge bases'); break; }
        if (i.spec.repositories) {
          // the list: each repository is checked as its own intake below; here what is about the list itself
          if (i.spec.type !== 'gitea' && i.spec.type !== 'github') { e.errors.push('spec.repositories: only a gitea intake lists repositories'); break; }
          if (i.spec.type === 'github') {
            // GitHub is read for knowledge bases only, with a token that may read contents (docs/knowledge-repos.md)
            if (i.spec.repository) e.errors.push('spec.repository: a github intake lists its repositories in repositories');
            i.spec.repositories.forEach((r, k) => {
              const roles = r.roles ?? ['tickets'];
              if (roles.some((x) => x !== 'knowledge-base')) e.errors.push(`spec.repositories[${k}].roles: a github repository is read as a knowledge base only: roles [knowledge-base]`);
              const cn = r.credential ?? i.spec.credential;
              if (!cn) { e.errors.push(`spec.repositories[${k}]: a github repository needs a credential (github-token or github-app), on it or on the intake`); return; }
              const c = need(e, 'Credential', cn, r.credential ? `spec.repositories[${k}].credential` : 'spec.credential');
              const ct = (c?.resource as Credential | undefined)?.spec;
              if (ct && ct.type !== 'github-token' && ct.type !== 'github-app') e.errors.push(`spec.credential: "${cn}" is not a github-token or github-app credential`);
              // a GitHub App token is made for the listed repositories only: the repository must be one of them
              else if (ct?.type === 'github-app' && ct.repositories?.length && !ct.repositories.some((x) => globRepo(x, r.repository))) e.errors.push(`spec.repositories[${k}]: ${r.repository} is not in the repositories of credential ${cn}`);
            });
          }
          if (i.spec.repository) e.errors.push('spec: repository or repositories, not both');
          const seen = new Map<string, number>();
          i.spec.repositories.forEach((r, k) => {
            const low = r.repository.toLowerCase();
            if (seen.has(low)) e.errors.push(`spec.repositories[${k}]: ${r.repository} is listed twice`);
            seen.set(low, k);
            // the owner is a node of the knowledge tree (SPEC §5.20.2)
            const own = r.owner ? /^(org|service):(.+)$/.exec(r.owner) : null;
            if (own) need(e, own[1] === 'org' ? 'OrgUnit' : 'Service', own[2]!, `spec.repositories[${k}].owner`);
          });
          const names = intakeRepositories(i).filter((r) => r.roles.includes('tickets')).map((r) => r.name);
          for (const n of names) {
            if (names.filter((x) => x === n).length > 1) { e.errors.push(`spec.repositories: two repositories are read as "${n}": give them their own as`); break; }
            const other = ready.find((x) => x.kind === 'Intake' && x !== e && x.name === n && x.via !== e.name && x.workspace === e.workspace);
            if (other) e.errors.push(`spec.repositories: "${n}" is the name of ${other.via ? `a repository of Intake ${other.via}` : 'another Intake'}: give this repository another as`);
          }
          break;
        }
        const co = need(e, 'Agent', i.spec.coordinator, 'spec.coordinator');
        if (co && (co.resource as Agent).spec.role !== 'coordinator') e.errors.push(`spec.coordinator: "${i.spec.coordinator}" is not a coordinator`);
        need(e, 'ModelConfig', i.spec.classifier, 'spec.classifier');
        if (i.spec.type === 'jira' && (!i.spec.site || !i.spec.jql)) e.errors.push('spec: a jira intake needs site and jql');
        if (i.spec.type === 'linear' && !i.spec.teams?.length && !i.spec.labels?.length && !i.spec.assignee) e.errors.push('spec: a linear intake needs teams, labels or assignee: it never takes every issue');
        if (i.spec.type === 'gitea') {
          if (!i.spec.repository) e.errors.push('spec.repository: a gitea intake reads the issues of one repository, owner/name');
          if (!i.spec.labels?.length) e.errors.push('spec.labels: a gitea intake needs labels: it never takes every issue');
          if (i.spec.doneStatus && !['closed', 'open'].includes(i.spec.doneStatus.toLowerCase())) e.errors.push('spec.doneStatus: a gitea issue is open or closed');
        }
        const ic = need(e, 'Credential', i.spec.credential, 'spec.credential');
        if (ic && (ic.resource as Credential).spec.type !== INTAKE_CREDENTIAL[i.spec.type]) e.errors.push(`spec.credential: "${i.spec.credential}" is not a ${INTAKE_CREDENTIAL[i.spec.type]} credential`);
        // the credential's list holds for the intake too: it reads and writes only issues of a listed repository
        else if (ic && i.spec.type === 'gitea' && i.spec.repository && !listed((ic.resource as Credential).spec.repositories ?? [], i.spec.repository)) e.errors.push(`spec.repository: ${i.spec.repository} is not in the repositories of credential ${i.spec.credential}`);
        if (i.spec.type === 'slack' && !i.spec.channels?.length) e.errors.push('spec.channels: a slack intake needs channels');
        if (i.spec.playbooks?.length) {
          // pinned playbooks: each must exist in every workspace that takes tickets from this intake (or be shared)
          const wss = e.workspace ? [e.workspace] : ready.filter((w) => w.kind === 'Workspace' && listsIntake(w, e)).map((w) => w.name);
          for (const p of i.spec.playbooks) {
            if (!wss.length) need(e, 'Playbook', p, 'spec.playbooks');
            for (const w of wss) need(e, 'Playbook', p, 'spec.playbooks', w);
          }
        }
        if (i.spec.environment) {
          // only an environment the Policy has rules for, in every workspace that takes tickets from this intake
          const wss = ready.filter((w) => w.kind === 'Workspace' && (e.workspace ? w.name === e.workspace : listsIntake(w, e)));
          for (const w of wss) {
            const name = (w.resource as Workspace).spec.policy ?? 'default';
            const pol = resolve(e, 'Policy', name, w.name)?.resource as Policy | undefined;
            if (pol && !Object.hasOwn(pol.spec.environments, i.spec.environment)) e.errors.push(`spec.environment: "${i.spec.environment}" is not an environment of Policy ${name} (${Object.keys(pol.spec.environments).join(', ')})`);
          }
        }
        break;
      }
      case 'Source': {
        const src = e.resource as Source;
        const am = src.spec.alertmanager;
        if (src.spec.type === 'alertmanager') {
          // read by core over HTTP: from the address of its connection, or from a plain url when it needs no sign-in
          if (am?.receive) {
            // pushed by the Alertmanager: core reads nothing, so it has no address and no sign-in of its own
            if (src.spec.credential || am.url || am.pollEvery) e.errors.push('spec.alertmanager.receive: a pushed source has no credential, url or pollEvery (the Alertmanager sends its webhook with the token of this source)');
            const stale = /^(\d+)(m|h)$/.exec(am.staleAfter ?? '3h');
            if (stale && Number(stale[1]) * (stale[2] === 'h' ? 60 : 1) < 5) e.errors.push('spec.alertmanager.staleAfter: at least 5m');
          } else {
            if (!src.spec.credential === !am?.url) e.errors.push('spec: an alertmanager source has either credential (an alertmanager-auth Credential: its connection holds the address), alertmanager.url (no sign-in) or alertmanager.receive: true (the Alertmanager pushes its webhook)');
            if (am?.staleAfter) e.errors.push('spec.alertmanager.staleAfter: only with receive: true (a polled source shows a failed read instead)');
          }
          if (src.spec.clusters?.length || src.spec.endpoint || src.spec.inCluster || src.spec.machines) e.errors.push('spec: an alertmanager source is read from its address only: leave out clusters, endpoint, inCluster and machines');
          const sets: [string, Record<string, string>][] = [['spec.alertmanager.match', am?.match ?? {}], ...(am?.exclude ?? []).map((x, i): [string, Record<string, string>] => [`spec.alertmanager.exclude[${i}]`, x])];
          for (const [field, set] of sets) {
            for (const [label, re] of Object.entries(set)) { try { new RegExp(`^(?:${re})$`); } catch { e.errors.push(`${field}.${label}: not a regular expression`); } }
          }
          const every = /^(\d+)(s|m|h)$/.exec(am?.pollEvery ?? '60s');
          if (every && Number(every[1]) * { s: 1, m: 60, h: 3600 }[every[2] as 's' | 'm' | 'h'] < 15) e.errors.push('spec.alertmanager.pollEvery: at least 15s');
        } else if (src.spec.type === 'datadog') {
          const dd = src.spec.datadog;
          if (am) e.errors.push('spec.alertmanager: only for type alertmanager');
          if (dd?.receive) {
            // pushed by the Webhooks integration of Datadog: core reads nothing, so it has no sign-in of its own
            if (src.spec.credential || dd.pollEvery || dd.states || dd.monitorTags) e.errors.push('spec.datadog.receive: a pushed source has no credential, pollEvery, states or monitorTags (Datadog posts its webhook with the token of this source)');
            const stale = /^(\d+)(m|h)$/.exec(dd.staleAfter ?? '1h');
            if (stale && Number(stale[1]) * (stale[2] === 'h' ? 60 : 1) < 5) e.errors.push('spec.datadog.staleAfter: at least 5m');
          } else {
            if (!src.spec.credential) e.errors.push('spec: a datadog source has either credential (a datadog-auth Credential: its connection holds the site and the keys) or datadog.receive: true (the Webhooks integration pushes)');
            if (dd?.staleAfter) e.errors.push('spec.datadog.staleAfter: only with receive: true (a polled source shows a failed read instead)');
            if (dd?.site) e.errors.push('spec.datadog.site: only with receive: true (a polled source takes the site from its connection)');
          }
          if (src.spec.clusters?.length || src.spec.endpoint || src.spec.inCluster || src.spec.machines) e.errors.push('spec: a datadog source is read from Datadog only: leave out clusters, endpoint, inCluster and machines');
          const sets: [string, Record<string, string>][] = [['spec.datadog.match', dd?.match ?? {}], ...(dd?.exclude ?? []).map((x, i): [string, Record<string, string>] => [`spec.datadog.exclude[${i}]`, x])];
          for (const [field, set] of sets) {
            for (const [label, re] of Object.entries(set)) { try { new RegExp(`^(?:${re})$`); } catch { e.errors.push(`${field}.${label}: not a regular expression`); } }
          }
          const every = /^(\d+)(s|m|h)$/.exec(dd?.pollEvery ?? '60s');
          if (every && Number(every[1]) * { s: 1, m: 60, h: 3600 }[every[2] as 's' | 'm' | 'h'] < 30) e.errors.push('spec.datadog.pollEvery: at least 30s');
        } else {
          if (am) e.errors.push('spec.alertmanager: only for type alertmanager');
          if (!src.spec.clusters?.length && !src.spec.endpoint && !src.spec.inCluster && !src.spec.machines) e.errors.push('spec: a source is read from clusters, an endpoint, the own cluster (inCluster: true) or reports of machines (machines: true)');
        }
        if (src.spec.datadog && src.spec.type !== 'datadog') e.errors.push('spec.datadog: only for type datadog');
        if (src.spec.machines && src.spec.type !== 'skt') e.errors.push('spec.machines: only skt-agent sends reports of machines');
        // finops and ward read other clusters through the DOP Cluster Agent: there spec.clusters names joined clusters, not credentials
        const viaAgent = src.spec.type === 'finops' || src.spec.type === 'ward';
        for (const c of viaAgent ? [] : src.spec.clusters ?? []) {
          const hit = need(e, 'Credential', c, 'spec.clusters');
          if (hit && (hit.resource as Credential).spec.type !== 'kubeconfig') e.errors.push(`spec.clusters: "${c}" is not a kubeconfig credential`);
        }
        const cred = need(e, 'Credential', src.spec.credential, 'spec.credential');
        const ctype = cred ? (cred.resource as Credential).spec.type : undefined;
        if (src.spec.type === 'alertmanager') {
          if (cred && ctype !== 'alertmanager-auth') e.errors.push(`spec.credential: "${src.spec.credential}" is not an alertmanager-auth credential`);
          else if (cred && !(cred.resource as Credential).spec.source?.store) e.errors.push(`spec.credential: "${src.spec.credential}" names no stored connection (source: { store: <name> })`);
        } else if (src.spec.type === 'datadog') {
          if (cred && ctype !== 'datadog-auth') e.errors.push(`spec.credential: "${src.spec.credential}" is not a datadog-auth credential`);
          else if (cred && !(cred.resource as Credential).spec.source?.store) e.errors.push(`spec.credential: "${src.spec.credential}" names no stored connection (source: { store: <name> })`);
        } else if (ctype && CORE_ONLY.includes(ctype)) e.errors.push(`spec.credential: "${src.spec.credential}" is not a credential for reading another operator`);
        for (const t of src.spec.toolServers ?? []) need(e, 'ToolServer', t, 'spec.toolServers');
        break;
      }
    }
  }

  // the knowledge tree (SPEC §5.6): company → department → team → service
  const LEVEL = { company: 0, department: 1, team: 2 } as const;
  for (const e of ready) {
    if (e.kind === 'OrgUnit') {
      const u = (e.resource as OrgUnit).spec;
      if (u.level === 'company' && u.parent) e.errors.push('spec.parent: a company is the top of the tree, it has no parent');
      if (u.level !== 'company' && !u.parent) e.errors.push(`spec.parent: a ${u.level} sits under ${u.level === 'team' ? 'a department or a company' : 'a company'}`);
      const p = need(e, 'OrgUnit', u.parent, 'spec.parent');
      const pl = (p?.resource as OrgUnit | undefined)?.spec.level;
      // only downwards: a team under a department or a company, a department under a company; so the tree has no loop
      if (pl && LEVEL[pl] >= LEVEL[u.level]) e.errors.push(`spec.parent: "${u.parent}" is a ${pl}; a ${u.level} sits under ${u.level === 'team' ? 'a department or a company' : 'a company'}`);
      if (pl && p!.workspace !== e.workspace && p!.workspace) e.errors.push(`spec.parent: "${u.parent}" belongs to another workspace`);
    }
    if (e.kind === 'Service') {
      const v = (e.resource as Service).spec;
      need(e, 'OrgUnit', v.team, 'spec.team');
      for (const d of v.dependsOn ?? []) {
        if (d === e.name) e.errors.push('spec.dependsOn: a service does not depend on itself');
        else need(e, 'Service', d, 'spec.dependsOn');
      }
      for (const t of v.toolServers ?? []) need(e, 'ToolServer', t, 'spec.toolServers');
      const seen = new Set<string>();
      (v.repos ?? []).forEach((r, i) => {
        const at = `spec.repos[${i}]`;
        const k = `${r.host}:${r.repo.toLowerCase()}`;
        if (seen.has(k)) e.errors.push(`${at}.repo: ${r.repo} is listed twice`);
        seen.add(k);
        const c = need(e, 'Credential', r.credential, `${at}.credential`)?.resource as Credential | undefined;
        const want = { gitea: 'gitea-token', github: 'github-token', bitbucket: 'bitbucket-token' }[r.host];
        if (c && c.spec.type !== want) e.errors.push(`${at}.credential: "${r.credential}" is a ${c.spec.type} credential; core reads ${r.host} docs with a ${want}`);
        else if (c && !c.spec.source?.store) e.errors.push(`${at}.credential: "${r.credential}" names no stored connection (source: { store: <name> })`);
        else if (c && c.spec.type === 'gitea-token' && !listed(c.spec.repositories ?? [], r.repo)) e.errors.push(`${at}.repo: ${r.repo} is not in the repositories of credential ${r.credential}`);
      });
      for (const [label, re] of Object.entries(v.match?.alerts ?? {})) { try { new RegExp(`^(?:${re})$`); } catch { e.errors.push(`spec.match.alerts.${label}: not a regular expression`); } }
      if (!e.workspace && v.repos?.length) e.errors.push('metadata.workspace: a service that reads repositories uses credentials, so it must belong to a workspace');
    }
  }

  // cloud accounts (SPEC §5.18): one provider block that matches the provider, one profile each
  for (const e of ready) {
    if (e.kind !== 'CloudAccount') continue;
    const c = (e.resource as CloudAccount).spec;
    if (!e.workspace) e.errors.push('metadata.workspace: a cloud account belongs to one profile (its token says dop:<profile>:<name>)');
    if (c.provider === 'aws') {
      if (!c.aws) e.errors.push('spec.aws: required for provider aws');
      if (c.gcp) e.errors.push('spec.gcp: only for provider gcp');
      if (c.aws && c.aws.roleArn.split(':')[4] !== c.aws.accountId) e.errors.push(`spec.aws.roleArn: the role is in account ${c.aws.roleArn.split(':')[4]}, not ${c.aws.accountId}`);
    } else {
      if (!c.gcp) e.errors.push('spec.gcp: required for provider gcp');
      if (c.aws) e.errors.push('spec.aws: only for provider aws');
    }
    if (c.pollEvery) {
      const n = Number(c.pollEvery.slice(0, -1)) * (c.pollEvery.endsWith('h') ? 60 : 1);
      if (n < 5) e.errors.push('spec.pollEvery: at least 5m');
    }
    if (`dop:${e.workspace ?? ''}:${e.name}`.length > 127) e.errors.push('metadata.name: dop:<profile>:<name> must stay within 127 characters (Google subject limit)');
  }

  // scoped references must point at an existing workspace
  const workspaces = new Set(ready.filter((e) => e.kind === 'Workspace').map((e) => e.name));
  for (const e of ready) if (e.workspace && !workspaces.has(e.workspace)) e.errors.push(`metadata.workspace: workspace "${e.workspace}" is not defined`);

  // a repository's problem is the document's: it is fixed there, and a broken entry is never half-used
  for (const d of cat.derived) {
    const doc = cat.entries.find((x) => x.kind === 'Intake' && x.name === d.via && x.workspace === d.workspace);
    if (doc) for (const m of d.errors) doc.errors.push(`spec.repositories[${d.viaIndex}] (${d.name}): ${m.replace(/^spec\.repository: /, '')}`);
  }
  for (const e of ready) if (e.errors.length) e.status = 'Invalid';
  for (const d of cat.derived) {
    const doc = cat.entries.find((x) => x.kind === 'Intake' && x.name === d.via && x.workspace === d.workspace);
    if (doc?.status === 'Invalid') { d.status = 'Invalid'; if (!d.errors.length) d.errors.push(`Intake ${d.via} needs a fix`); }
  }
}

/** A GitHub App credential's repository entry (`name`, `owner/name`, a `*` glob) and an `owner/name`. */
function globRepo(pattern: string, repo: string): boolean {
  const p = pattern.toLowerCase(), r = repo.toLowerCase();
  const re = (x: string) => new RegExp(`^${x.split('*').map((y) => y.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return p.includes('/') ? re(p).test(r) : re(p).test(r.split('/')[1] ?? r);
}

/** Does a Workspace take this shared intake: by its name, or by the name of the Intake that lists its repository? */
function listsIntake(w: Entry, e: Entry): boolean {
  const l = (w.resource as Workspace).spec.intake ?? [];
  return l.includes(e.name) || (!!e.via && l.includes(e.via));
}
