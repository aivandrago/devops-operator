/**
 * Defaults (docs/settings.md): the one place where a field a person left out is filled in. The loader applies them
 * before the schema check, so the CLI, the API and the dashboard all see the same effective resource.
 *
 * Rules:
 * - A default never widens what an agent may do: a missing tier is R only for tools that only read (kubernetes,
 *   gitea), a gitea write gets its lowest tier (W0 or W1), elsewhere it is refused; a missing autonomy stays dry-run; a new Policy gets the sandbox rules.
 * - Only fields that were required before get a default. A resource that was valid before has them all, so it loads
 *   to the same object and the same hash as before; optional fields keep the defaults the code had (listed in
 *   OPTIONAL_DEFAULTS for the docs and the dashboard, not written into the resource).
 */
import type { Kind } from './kinds.js';

type Doc = Record<string, unknown>;

/** A field filled in by default: where, the value, and why that value (plain words). */
export interface Filled { path: string; value: unknown; why: string }

/** What the loader knows about the other resources when it fills references. */
export interface DefaultsContext {
  /** The default ModelConfig of a workspace (Workspace spec.model); for a shared resource, the one all workspaces agree on. */
  workspaceModel?: (workspace: string | undefined) => string | undefined;
}

/** The read-only tools core runs itself, by server type (also refs.ts). */
export const READ_ONLY_TOOLS: Record<string, string[]> = {
  kubernetes: ['list', 'get', 'describe', 'logs', 'events'],
  gitea: ['repos', 'pulls', 'pull', 'issues', 'issue', 'ci', 'ci_log', 'file', 'commits'],
  monitoring: ['query', 'range', 'logs', 'dashboards', 'annotations'],
};

/** The tools that write, by server type, with their lowest tier (also refs.ts); never part of the default tools. */
export const WRITE_TOOL_TIERS: Record<string, Record<string, 'W0' | 'W1'>> = {
  gitea: { comment: 'W0', labels: 'W0', issue_state: 'W1' },
};

/** Credential types whose secret comes from a stored connection or a keychain item (refs.ts REQUIRED_BY_CREDENTIAL). */
const NEEDS_SOURCE = new Set(['aws-sts', 'gcp-impersonation', 'github-app', 'bitbucket-token', 'atlassian-token', 'slack-bot', 'ssh-key', 'ssh-ca', 'anthropic-api', 'github-token', 'git-https', 'linear-token', 'azure-sp', 'jenkins-token', 'gitea-token', 'db-login', 'model-api']);

export const DEFAULT_MODEL = 'claude-opus-5-6';

/** The rules of examples/sandbox: plan only until autonomy is raised, W1 always with a person. */
export const SANDBOX_POLICY = {
  environments: { sandbox: { W0: 'auto', W1: 'approve' } },
  never: ['force-push to a default branch', 'delete a repository', "change the bot's own permissions"],
  budgets: { usdPerTask: 3, usdPerDay: 10 },
  wip: 1,
};

/**
 * Fields that may be left out, per kind, with their default in words. The dashboard and docs/settings.md show this;
 * jsonSchemas() drops them from `required`.
 */
export const DEFAULTED: Record<Kind, { path: string; default: string }[]> = {
  Workspace: [
    { path: 'spec.title', default: 'the name' },
    { path: 'spec.keychainPrefix', default: 'devops-operator/<name>/' },
    { path: 'spec.policy', default: 'default' },
  ],
  ModelConfig: [
    { path: 'spec.model', default: DEFAULT_MODEL },
    { path: 'spec.route', default: 'subscription' },
  ],
  ModelProvider: [],
  ToolServer: [
    { path: 'spec.tools', default: 'kubernetes and gitea: all their read tools at tier R; ssh: run up to W1; other types must list their tools' },
    { path: 'spec.tools[].tier', default: 'R for the read tools of kubernetes and gitea; other tools must say their tier' },
  ],
  Credential: [
    { path: 'spec.source', default: '{ store: <name> }: the stored connection of the same name' },
  ],
  Agent: [
    { path: 'spec.role', default: 'task' },
    { path: 'spec.model', default: "the workspace's default model (Workspace spec.model)" },
  ],
  Playbook: [
    { path: 'spec.title', default: 'the name' },
    { path: 'spec.agent', default: 'task-default' },
    { path: 'spec.steps[].tier', default: 'R (a step that changes or writes something must say W0 or W1)' },
  ],
  Policy: [
    { path: 'spec.environments', default: 'the sandbox rules: environment sandbox (W0 auto, W1 approve), with the sandbox never list, budgets 3/10 USD and wip 1 when those are left out too' },
  ],
  Intake: [
    { path: 'spec.coordinator', default: 'coordinator' },
  ],
  Source: [],
  OrgUnit: [
    { path: 'spec.title', default: 'the name' },
  ],
  Service: [
    { path: 'spec.title', default: 'the name' },
    { path: 'spec.repos[].docsPath', default: 'docs/: the Markdown files of the docs folder' },
  ],
  CloudAccount: [],
};

/** Optional fields whose default lives in the code that reads them (not written into the resource). */
export const OPTIONAL_DEFAULTS: Record<Kind, { path: string; default: string }[]> = {
  Workspace: [{ path: 'spec.themes', default: 'a built-in list' }, { path: 'spec.dashboardUrl', default: 'none: tickets and comments core writes carry no link back' }],
  ModelConfig: [{ path: 'spec.thinking', default: 'adaptive where the model supports it' }, { path: 'spec.fallback', default: 'none: when the model does not answer, the call fails' }],
  ModelProvider: [{ path: 'spec.location', default: 'local: it runs in your network' }, { path: 'spec.models[].tools', default: 'false: only jobs without tools' }, { path: 'spec.models[].contextTokens', default: '8192' }, { path: 'spec.models[].usdPerMInput', default: '0' }, { path: 'spec.gpuUsdPerHour', default: '0' }, { path: 'spec.timeout', default: '120s' }],
  ToolServer: [{ path: 'spec.image', default: 'dop-toolbox (cli servers)' }, { path: 'spec.shell', default: 'false' }],
  Credential: [{ path: 'spec.heldBy', default: 'core for tokens only core uses; the worker otherwise' }, { path: 'spec.mintTier', default: 'none: minting needs no approval' }],
  Agent: [{ path: 'spec.limits.maxTurns', default: '20 (chat)' }, { path: 'spec.limits.budgetUsd', default: 'none (a chat reply has its own cap: the Policy\'s chat.usdPerReply)' }, { path: 'spec.tools', default: 'none: the agent has no tools' }],
  Playbook: [{ path: 'spec.manualMinutes', default: 'unknown: Improve counts no hours for it' }, { path: 'spec.estimateMinutes', default: 'none: the estimate comes from its runs (all tasks until it has 3)' }, { path: 'spec.steps[].runBy', default: 'agent' }, { path: 'spec.steps[].run.timeout', default: "the worker's command timeout (10m)" }, { path: 'spec.steps[].run.dir', default: "the ToolServer's workdir" }],
  Policy: [{ path: 'spec.autonomy', default: 'dry-run: plans only, nothing is written' }, { path: 'spec.approvers', default: 'no list: any signed-in person may approve' }, { path: 'spec.approvals.twoPerson', default: 'DOP_TWO_PERSON of serve, else true: a second person approves W1' }, { path: 'spec.approvals.taskGrantHours', default: '4: a task allowance ("Allow all for this task") holds 4 hours at most, and ends with the task' }, { path: 'spec.approvals.toolGrants', default: 'direct while the two-person rule is off: a tool switch applies at once for a person who may approve it' }, { path: 'spec.questions', default: 'remind after 1h, 8h and 24h; nobody else is asked; pause the task (Waiting) after 72h' }, { path: 'spec.chat.usdPerReply', default: '2: the most one chat reply may cost' }, { path: 'spec.chat.suggestAnswers', default: 'true: dop drafts answers on question cards by itself (each person may switch it off for themselves)' }, { path: 'spec.chat.shipping', default: 'pull request, CI and tests, merge, then the release pipeline builds and deploys' }, { path: 'spec.wholeHome.confirm', default: 'false: with --whole-home nothing waits, the Inbox and Health show what agents get' }],
  Intake: [{ path: 'spec.environment', default: 'none: a ticket that names no environment gets the strictest rule' }, { path: 'spec.pollEvery', default: 'every round of the daemon (serve --every)' }, { path: 'spec.enabled', default: 'true' }, { path: 'spec.reply', default: 'suggest (slack)' }, { path: 'spec.autoConfidence', default: '0.85' }, { path: 'spec.issueType', default: 'Task (jira)' }],
  Source: [{ path: 'spec.enabled', default: 'true' }],
  OrgUnit: [{ path: 'spec.parent', default: 'none: a company is the top of the tree' }],
  Service: [{ path: 'spec.docs.every', default: '1h' }, { path: 'spec.docs.maxFiles', default: '300 per repository' }, { path: 'spec.docs.maxFileKb', default: '256' },
    { path: 'spec.repos[].sync', default: 'true' }, { path: 'spec.toolServers', default: "none listed: a step gets all its agent's tools" }],
  CloudAccount: [{ path: 'spec.mode', default: 'read-only' }, { path: 'spec.pollEvery', default: '15m' }, { path: 'spec.enabled', default: 'true' },
    { path: 'spec.aws.regions', default: 'the region' }, { path: 'spec.aws.sessionSeconds', default: '900' }, { path: 'spec.aws.costExplorer', default: 'false' }, { path: 'spec.gcp.tokenSeconds', default: '900' }],
};

const obj = (v: unknown): v is Doc => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * Fill the defaults of one document in place and say what was filled. Unknown kinds and documents that are not
 * mappings are left alone: the schema check reports them.
 */
export function applyDefaults(doc: Doc, ctx: DefaultsContext = {}): Filled[] {
  const filled: Filled[] = [];
  const meta = obj(doc.metadata) ? doc.metadata : undefined;
  const name = typeof meta?.name === 'string' ? meta.name : undefined;
  const ws = typeof meta?.workspace === 'string' ? meta.workspace : undefined;
  if (!obj(doc.spec)) {
    // a kind whose every spec field may be left out: an empty spec is allowed
    if (doc.spec === undefined && (doc.kind === 'Policy' || doc.kind === 'Workspace' || doc.kind === 'ModelConfig')) doc.spec = {};
    else return filled;
  }
  const s = doc.spec as Doc;
  const set = (key: string, value: unknown, why: string, path = `spec.${key}`) => {
    if (s[key] !== undefined) return;
    s[key] = value;
    filled.push({ path, value, why });
  };
  switch (doc.kind) {
    case 'Workspace':
      if (name) {
        set('title', name, 'the name');
        set('keychainPrefix', `devops-operator/${name}/`, 'derived from the name');
      }
      set('policy', 'default', 'the Policy called default');
      break;
    case 'ModelConfig':
      set('model', DEFAULT_MODEL, 'the default model');
      set('route', 'subscription', 'the Claude subscription: no API key is spent');
      break;
    case 'ToolServer': {
      const reads = typeof s.type === 'string' ? READ_ONLY_TOOLS[s.type] : undefined;
      if (reads) set('tools', reads.map((n) => ({ name: n, tier: 'R' })), `all read tools of a ${String(s.type)} server`);
      if (s.type === 'ssh') set('tools', [{ name: 'run', tier: 'W1' }], 'one tool, run, up to W1: each command takes its tier from spec.ssh.rules');
      if (reads && Array.isArray(s.tools)) {
        const writes = typeof s.type === 'string' ? WRITE_TOOL_TIERS[s.type] ?? {} : {};
        s.tools.forEach((t, i) => {
          if (obj(t) && t.tier === undefined && typeof t.name === 'string' && reads.includes(t.name)) {
            t.tier = 'R';
            filled.push({ path: `spec.tools[${i}].tier`, value: 'R', why: `${t.name} only reads` });
          } else if (obj(t) && t.tier === undefined && typeof t.name === 'string' && writes[t.name]) {
            t.tier = writes[t.name];
            filled.push({ path: `spec.tools[${i}].tier`, value: writes[t.name], why: `${t.name} writes: its lowest tier` });
          }
        });
      }
      if (s.type === 'postgres' || s.type === 'mysql') {
        set('tools', [{ name: 'read', tier: 'R' }], 'a database server reads; add write (W1) for approved changes');
        if (Array.isArray(s.tools)) {
          s.tools.forEach((t, i) => {
            const tier = obj(t) && t.tier === undefined ? (t.name === 'read' ? 'R' : t.name === 'write' ? 'W1' : undefined) : undefined;
            if (tier && obj(t)) { t.tier = tier; filled.push({ path: `spec.tools[${i}].tier`, value: tier, why: tier === 'R' ? 'read only reads' : 'a write is approved by a person' }); }
          });
        }
      }
      break;
    }
    case 'Credential':
      if (name && typeof s.type === 'string' && NEEDS_SOURCE.has(s.type)) set('source', { store: name }, 'the stored connection of the same name');
      break;
    case 'Agent': {
      set('role', 'task', 'a task agent: does the steps of one ticket');
      const m = ctx.workspaceModel?.(ws);
      if (m) set('model', m, "the workspace's default model");
      break;
    }
    case 'Playbook':
      if (name) set('title', name, 'the name');
      set('agent', 'task-default', 'the default task agent');
      if (Array.isArray(s.steps)) {
        s.steps.forEach((st, i) => {
          if (obj(st) && st.tier === undefined) {
            st.tier = 'R';
            filled.push({ path: `spec.steps[${i}].tier`, value: 'R', why: 'a step reads unless it says otherwise' });
          }
        });
      }
      break;
    case 'Policy':
      if (s.environments === undefined) {
        set('environments', structuredClone(SANDBOX_POLICY.environments), 'the sandbox rules');
        set('never', [...SANDBOX_POLICY.never], 'the sandbox never list');
        set('budgets', { ...SANDBOX_POLICY.budgets }, 'the sandbox budgets');
        set('wip', SANDBOX_POLICY.wip, 'one task at a time');
      }
      break;
    case 'Intake':
      set('coordinator', 'coordinator', 'the agent called coordinator');
      break;
    case 'OrgUnit':
      if (name) set('title', name, 'the name');
      break;
    case 'Service':
      if (name) set('title', name, 'the name');
      if (Array.isArray(s.repos)) {
        s.repos.forEach((r, i) => {
          if (obj(r) && r.docsPath === undefined) {
            r.docsPath = 'docs/';
            filled.push({ path: `spec.repos[${i}].docsPath`, value: 'docs/', why: 'the docs folder of the repository' });
          }
        });
      }
      break;
  }
  return filled;
}

/** A copy of a JSON Schema of one kind with the defaulted fields no longer required (for editors and the dashboard). */
export function relaxRequired(kind: Kind, schema: Doc): Doc {
  const out = structuredClone(schema);
  for (const d of DEFAULTED[kind]) {
    const parts = d.path.split('.');
    let node: Doc | undefined = out;
    for (const p of parts.slice(0, -1)) {
      const arr = p.endsWith('[]');
      const key = arr ? p.slice(0, -2) : p;
      node = (node?.properties as Doc | undefined)?.[key] as Doc | undefined;
      if (arr) node = node?.items as Doc | undefined;
    }
    const last = parts[parts.length - 1]!.replace(/\[\]$/, '');
    if (node && Array.isArray(node.required)) {
      node.required = (node.required as string[]).filter((r) => r !== last);
      const prop = (node.properties as Doc | undefined)?.[last] as Doc | undefined;
      if (prop) prop.description = `${prop.description ? `${String(prop.description)}; ` : ''}default: ${d.default}`;
    }
  }
  // spec itself may be left out where every field has a default
  if (kind === 'Policy' || kind === 'Workspace' || kind === 'ModelConfig') out.required = (out.required as string[]).filter((r) => r !== 'spec');
  return out;
}
