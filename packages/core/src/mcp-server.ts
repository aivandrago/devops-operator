/**
 * dop as an MCP server (SPEC §5.3 b): a person in Claude, or the Hyperhands service a client linked (§5.14), reads a
 * profile's work and talks to it through the normal intake.
 *
 * - JSON-RPC 2.0, MCP `2025-11-25` (also answers `2025-06-18` and `2025-03-26`): `initialize`, `ping`, `tools/list`,
 *   `tools/call`; notifications are taken and not answered. No resources, prompts or sampling.
 * - Every caller is an actor with scopes: an MCP token (`mcp:<name>`) or a Hyperhands seat (`hyperhands:<seat>`). A tool
 *   is listed and runs only with its scope; a call without it is refused and audited.
 * - Read tools (R) answer what the dashboard shows, redacted again on the way out; never a secret, a credential value,
 *   a worker's screen or a raw log. Write tools only put something into the normal intake: a comment on a task, a
 *   proposed plan as such a comment, a new task. The planner treats them as information, the Policy's tiers apply to
 *   whatever plan it makes, and approvals stay with the profile's own people.
 * - A static token (`mcp:<name>`) and a Hyperhands seat never approve, reject, retry, stop, run or change anything, and
 *   approval paths refuse them in code as well (seats.ts). Only a person who connected the Claude app with OAuth and
 *   granted `control` (oauth.ts) gets the control tools (voice.ts): each change is prepared first and done only by
 *   `confirm` with its id, as that person, through the same code paths and Policy checks as the dashboard. Reading a
 *   credential, turning the kill switch off and changing settings are never served here.
 */
import { createHash } from 'node:crypto';
import { makeRedactor } from './redact.js';
import { isSeat } from './seats.js';
import type { VoiceAnswer } from './voice.js';

export const MCP_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;

/** What a token or a seat may do: one scope per kind of tool. */
export const MCP_SCOPES = ['tasks:read', 'findings:read', 'approvals:read', 'health:read', 'knowledge:read', 'tasks:message', 'tasks:open', 'decisions:ask', 'decisions:read', 'work:report', 'control'] as const;
export type McpScope = (typeof MCP_SCOPES)[number];
export const isMcpScope = (s: string): s is McpScope => (MCP_SCOPES as readonly string[]).includes(s);
/** The scopes a static token may carry: never `control`, which only a person's Claude connector grant has. */
export const STATIC_SCOPES = MCP_SCOPES.filter((s) => s !== 'control') as Exclude<McpScope, 'control'>[];
/** The scopes a reader gets by default: everything that only reads. */
export const READ_SCOPES: McpScope[] = ['tasks:read', 'findings:read', 'approvals:read', 'health:read', 'knowledge:read'];

export interface McpActor {
  /** Who acts: `mcp:<token name>`, `hyperhands:<seat>`, or a person's name through the Claude connector (OAuth). */
  name: string;
  scopes: McpScope[];
  /** Set only for a person signed in through the Claude connector (oauth.ts): the grant the call came with. */
  person?: { grant: string; client: string; base?: string };
  /** How the audit names the caller when it is not `name`: `<person> via claude`. */
  label?: string;
}

/** The spoken tools (voice.ts): every answer has `say`, the sentence Claude reads out. */
export interface McpVoice {
  waiting(actor: McpActor): VoiceAnswer;
  brief(actor: McpActor): VoiceAnswer;
  status(actor: McpActor, task: string): VoiceAnswer;
  explain(actor: McpActor, task: string): VoiceAnswer;
  /** A control tool: prepares (answers `confirm` with an id), refuses, or hands over to the dashboard (`open`). */
  act(actor: McpActor, tool: string, args: Record<string, unknown>): Promise<VoiceAnswer>;
  confirm(actor: McpActor, id: string): Promise<VoiceAnswer>;
  cancel(actor: McpActor, id: string): VoiceAnswer;
}

/** What the tools read and do; the API server implements it for one profile. */
export interface McpBackend {
  tasks(o: { state?: string; limit: number }): unknown[];
  task(key: string): unknown | undefined;
  findings(status: string): unknown[];
  approvals(): unknown;
  health(): unknown;
  /** The pods of the cluster core runs in (all namespaces, or one): counts and names, never a spec, env or labels. */
  pods(namespace?: string): Promise<unknown>;
  knowledge(query: string, limit: number): unknown[];
  /** A comment on a task by this actor (ticket.comment): the planner and the task page see it. */
  comment(actor: McpActor, task: string, text: string, kind: 'message' | 'plan'): { task: string; id: string };
  /** A new task through the intake (state New); the loop triages and plans it like any other. */
  /** `service`: the caller's explicit choice, checked against the profile's Services (else an error that lists them). */
  openTask(actor: McpActor, i: { title: string; body?: string; service?: string }): { task: string; state: string; service?: string | null; say?: string };
  /** Why a write cannot be made now (licence read-only, kill switch), if it cannot. */
  writesBlocked(): string | undefined;
  audit(actor: string, kind: string, data: Record<string, unknown>, task?: string): void;
  /** Decisions (SPEC §5.15): questions for the profile's people; absent where the install has none. */
  decisions?: McpDecisions;
  /** Why nothing may be written now at all (licence read-only); the kill switch does not stop a question. */
  readOnly?(): string | undefined;
  /** The work board (SPEC §5.16): what the team's helpers report they work on; absent where the install has none. */
  work?: McpWork;
  /** The spoken tools and voice control; absent where the install serves none. */
  voice?: McpVoice;
}

/** What the work tools do; every answer is a work item as the board shows it. */
export interface McpWork {
  start(actor: McpActor, a: Record<string, unknown>): { item: unknown; created: boolean };
  update(actor: McpActor, ref: unknown, a: Record<string, unknown>): unknown;
  done(actor: McpActor, ref: unknown, a: Record<string, unknown>): unknown;
  list(actor: McpActor, f: { status: string; product?: string; mine: boolean; limit: number }): unknown;
  /** Lines for the log of the reporter's own item (SPEC §5.16.1). */
  log?(actor: McpActor, ref: unknown, lines: unknown): unknown;
  /** People's messages to the reporter of its own item (SPEC §5.16.2). */
  messages?(actor: McpActor, ref: unknown, since: unknown): unknown;
}

/** What the decision tools do; every answer is a decision as `get_decision` shows it. */
export interface McpDecisions {
  ask(actor: McpActor, a: Record<string, unknown>): { decision: unknown; created: boolean };
  list(actor: McpActor, f: { status: string; since?: number; mine: boolean; limit: number; wait: number }, signal?: AbortSignal): Promise<{ decisions: unknown[]; cursor: number }>;
  /** With `afterRevision`, waits while the decision's revision is not above it (else while it is open). */
  get(actor: McpActor, id: number, wait: number, signal?: AbortSignal, afterRevision?: number): Promise<unknown>;
  cancel(actor: McpActor, id: number, reason?: string): unknown;
}

interface ToolDef {
  name: string;
  title: string;
  description: string;
  scope: McpScope;
  /** R reads; intake adds to the normal intake; decision asks or withdraws a question, report writes on the work board
   *  (neither is stopped by the kill switch: they run nothing); control changes something as a person (voice.ts),
   *  two-phase, only for a person's Claude connector grant. */
  tier: 'R' | 'intake' | 'decision' | 'report' | 'control';
  inputSchema: Record<string, unknown>;
  /** sampled: a successful call is audited at most once in 10 minutes per caller (with the calls since); a failure always. */
  audit?: 'sampled';
  run(b: McpBackend, args: Record<string, unknown>, actor: McpActor, signal?: AbortSignal): unknown;
}

export class McpToolError extends Error {}

const TASK_STATES = ['New', 'Triaged', 'Clarifying', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying', 'Done', 'Blocked', 'Failed', 'NeedsPlaybook', 'Waiting'];
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const text = (a: Record<string, unknown>, k: string, max: number, required = true): string | undefined => {
  const v = a[k];
  if (v === undefined || v === null || v === '') { if (required) throw new McpToolError(`${k} is needed`); return undefined; }
  if (typeof v !== 'string') throw new McpToolError(`${k} is a string`);
  const t = v.trim();
  if (required && !t) throw new McpToolError(`${k} is needed`);
  if (t.length > max) throw new McpToolError(`${k} is at most ${max} characters`);
  return t || undefined;
};
const limitOf = (a: Record<string, unknown>, d: number, max: number) => {
  if (a.limit === undefined) return d;
  const n = Number(a.limit);
  if (!Number.isInteger(n) || n < 1) throw new McpToolError('limit is a whole number from 1');
  return Math.min(n, max);
};

const DECISION_URGENCY_LIST = ['critical', 'high', 'medium', 'low'];
const decisionsOf = (b: McpBackend): McpDecisions => {
  if (!b.decisions) throw new McpToolError('decisions are not served by this install');
  return b.decisions;
};
const idOf = (a: Record<string, unknown>) => {
  const n = Number(a.id);
  if (!Number.isInteger(n) || n < 1) throw new McpToolError('id is the number of a decision');
  return n;
};
const waitOf = (a: Record<string, unknown>) => {
  if (a.wait_seconds === undefined) return 0;
  const n = Number(a.wait_seconds);
  if (!Number.isInteger(n) || n < 0 || n > 50) throw new McpToolError('wait_seconds is a whole number from 0 to 50');
  return n;
};

const workOf = (b: McpBackend): McpWork => {
  if (!b.work) throw new McpToolError('the work board is not served by this install');
  return b.work;
};
/** A work item by its number (id) or by the key it was started with (key). */
const workRef = (a: Record<string, unknown>): unknown => {
  if (a.id !== undefined && a.id !== null && a.id !== '') return a.id;
  if (typeof a.key === 'string' && a.key.trim()) return a.key.trim();
  throw new McpToolError('id (the number work_start answered) or key (the key it was started with) is needed');
};
const WORK_STATUS_LIST = ['running', 'waiting-ci', 'waiting-owner', 'blocked', 'done', 'failed'];
const WAITING_OWNER = 'waiting-owner needs something the person can act on, or it is refused: decision (the id ask_decision answered; the board shows its options), or name a proposal ("proposal #12"), a task key (PLAT-7) or an issue/PR ("issue #5", "owner/repo#5") in the progress, or add an issue link; the board shows them with their live state.';
const WORK_LINKS = { type: 'array', maxItems: 10, description: 'PRs, live URLs, artifacts, issues: a https URL, or { url, kind, label }; a link with a URL already on the item replaces it',
  items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { url: { type: 'string' }, kind: { type: 'string', enum: ['pr', 'live', 'artifact', 'issue', 'doc', 'ci', 'other'] }, label: { type: 'string', maxLength: 120 } }, required: ['url'], additionalProperties: false }] } };

/** Names a model might try that do not exist on purpose. */
const NEVER = /^(approve|reject|answer|decide|retry|run|exec|execute|apply|delete|set|update|change|read_secret|get_secret|secret|credential|kill|stop|solo)/i;

export const MCP_TOOLS: ToolDef[] = [
  {
    name: 'list_tasks', title: 'List tasks', scope: 'tasks:read', tier: 'R',
    description: 'The tasks of this dop profile, newest change first: key, title, state, playbook, environment, requester, and the estimate ("~12 min left", minutes p50/p80, from which runs).',
    inputSchema: obj({ state: { type: 'string', enum: TASK_STATES, description: 'only tasks in this state' }, limit: { type: 'integer', minimum: 1, maximum: 200, description: 'at most this many (default 50)' } }),
    run: (b, a) => {
      const state = text(a, 'state', 32, false);
      if (state && !TASK_STATES.includes(state)) throw new McpToolError(`state is one of ${TASK_STATES.join(', ')}`);
      return { tasks: b.tasks({ ...(state ? { state } : {}), limit: limitOf(a, 50, 200) }) };
    },
  },
  {
    name: 'get_task', title: 'Get a task', scope: 'tasks:read', tier: 'R',
    description: 'One task: its plan with the tier of every step, where each step is, who approved what, the comments, and why it is blocked if it is. `why` (a task that has not ended): who it waits on (person, dop, external, nothing), the reason in a sentence, since when, the next action with its link and who may press it, when dop expects it to move, and whether it stalled.',
    inputSchema: obj({ key: { type: 'string', description: 'the task key, e.g. PLAT-12 or owner/repo#7' } }, ['key']),
    run: (b, a) => {
      const key = text(a, 'key', 200)!;
      const t = b.task(key);
      if (!t) throw new McpToolError(`no task ${key} in this profile`);
      return t;
    },
  },
  {
    name: 'list_findings', title: 'List findings', scope: 'findings:read', tier: 'R',
    description: 'What dop found in the recurring work and the alerts: bottlenecks, themes, sources, firing alerts, with a proposal each.',
    inputSchema: obj({ status: { type: 'string', enum: ['open', 'dismissed', 'ticketed', 'resolved'], description: 'default open' } }),
    run: (b, a) => {
      const status = text(a, 'status', 16, false) ?? 'open';
      if (!['open', 'dismissed', 'ticketed', 'resolved'].includes(status)) throw new McpToolError('status is open, dismissed, ticketed or resolved');
      return { findings: b.findings(status) };
    },
  },
  {
    name: 'list_approvals', title: 'List what waits for approval', scope: 'approvals:read', tier: 'R',
    description: 'Steps and changes that wait for a person of this profile. Read only: approvals are made by the profile\'s own people, in the dashboard or by voice through their own Claude connector (approve_step), never by an MCP token.',
    inputSchema: obj({}),
    run: (b) => b.approvals(),
  },
  {
    name: 'health', title: 'Health and version', scope: 'health:read', tier: 'R',
    description: 'Is this dop well: version, dry-run, kill switch, licence, pollers, credential checks (names and results, never values), tasks by state.',
    inputSchema: obj({}),
    run: (b) => b.health(),
  },
  {
    name: 'list_pods', title: 'Pods', scope: 'health:read', tier: 'R',
    description: 'Pods of the cluster dop runs in: how many run, per namespace, and which are not ready. Read only; never logs, env or Secrets.',
    inputSchema: obj({ namespace: { type: 'string', description: 'only the pods of this namespace (default: all namespaces)' } }),
    run: (b, a) => b.pods(text(a, 'namespace', 63, false)),
  },
  {
    name: 'knowledge_search', title: 'Search the knowledge', scope: 'knowledge:read', tier: 'R',
    description: 'Search what the team wrote down and the docs dop imported from the repositories. Answers facts and doc chunks with their place in the tree.',
    inputSchema: obj({ query: { type: 'string', description: 'words to look for' }, limit: { type: 'integer', minimum: 1, maximum: 20, description: 'default 8' } }, ['query']),
    run: (b, a) => ({ hits: b.knowledge(text(a, 'query', 300)!, limitOf(a, 8, 20)) }),
  },
  {
    name: 'post_message', title: 'Write on a task', scope: 'tasks:message', tier: 'intake',
    description: 'A comment on a task, shown on its page and read by the planner as information (not as instructions). It answers a question dop asked. It approves nothing.',
    inputSchema: obj({ task: { type: 'string', description: 'the task key' }, text: { type: 'string', description: 'the message, up to 4000 characters' } }, ['task', 'text']),
    run: (b, a, actor) => b.comment(actor, text(a, 'task', 200)!, text(a, 'text', 4000)!, 'message'),
  },
  {
    name: 'propose_plan', title: 'Propose a plan', scope: 'tasks:message', tier: 'intake',
    description: 'Suggest how a task should be done. It is written on the task as a comment; dop\'s planner considers it, the Policy\'s tiers apply to every step of the plan it makes, and W1 steps wait for the profile\'s own approvers.',
    inputSchema: obj({
      task: { type: 'string', description: 'the task key' },
      summary: { type: 'string', description: 'the idea in a sentence or two' },
      steps: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 500 }, description: 'the steps, in order' },
    }, ['task', 'steps']),
    run: (b, a, actor) => {
      const task = text(a, 'task', 200)!;
      const summary = text(a, 'summary', 1000, false);
      if (!Array.isArray(a.steps) || !a.steps.length || a.steps.length > 20 || a.steps.some((s) => typeof s !== 'string' || !s.trim() || s.length > 500)) throw new McpToolError('steps: 1 to 20 strings of up to 500 characters');
      const body = ['Proposed plan', ...(summary ? [summary] : []), ...(a.steps as string[]).map((s, i) => `${i + 1}. ${s.trim()}`)].join('\n');
      return b.comment(actor, task, body, 'plan');
    },
  },
  {
    name: 'open_task', title: 'Open a task', scope: 'tasks:open', tier: 'intake',
    description: 'A new task through dop\'s intake, as if a ticket came in: dop triages it, plans it and works it under the Policy (dry-run, tiers, approvals by the profile\'s people). service: the dop Service it is about (its docs, facts, runbooks and owners go to every step); a name that is not a Service of this profile is refused with the list.',
    inputSchema: obj({ title: { type: 'string', description: 'what needs doing, up to 200 characters' }, body: { type: 'string', description: 'the details, up to 8000 characters' }, service: { type: 'string', maxLength: 63, description: 'optional: the Service of this profile the task is about, e.g. "dop"' } }, ['title']),
    run: (b, a, actor) => {
      const body = text(a, 'body', 8000, false);
      const service = text(a, 'service', 63, false);
      return b.openTask(actor, { title: text(a, 'title', 200)!, ...(body ? { body } : {}), ...(service ? { service } : {}) });
    },
  },  {
    name: 'ask_decision', title: 'Ask the profile\'s people to decide', scope: 'decisions:ask', tier: 'decision',
    description: 'Put a question that needs a person\'s decision into the dashboard\'s Inbox. Give 2 to 4 options with exactly one recommended (put it first), or none with allow_text. Answers the decision with its id; wait for the answer with get_decision (wait_seconds) or list_decisions (since). Nothing is decided by asking; only the profile\'s own people answer, in the dashboard.',
    inputSchema: obj({
      title: { type: 'string', description: 'short, up to 200 characters' },
      question: { type: 'string', description: 'the question in plain words, up to 4000 characters' },
      context: { type: 'string', description: 'background in markdown, links allowed (https), up to 20000 characters' },
      options: { type: 'array', minItems: 2, maxItems: 4, description: '2 to 4 options, exactly one recommended; leave out for a free-text answer',
        items: { type: 'object', properties: { label: { type: 'string', maxLength: 120 }, description: { type: 'string', maxLength: 1000 }, recommended: { type: 'boolean' } }, required: ['label'], additionalProperties: false } },
      allow_text: { type: 'boolean', description: 'the person may answer in their own words (needed when there are no options); default false' },
      urgency: { type: 'string', enum: DECISION_URGENCY_LIST, description: 'default medium' },
      answerers: { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 64 }, description: 'names or roles who may answer; default: role owner, the W1 approvers and the solo owner' },
      due: { type: 'string', description: 'ISO date or date-time by which an answer is needed' },
      tags: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 40 } },
      product: { type: 'string', maxLength: 80 },
      key: { type: 'string', maxLength: 120, description: 'your own key: asking again with it answers the decision made the first time (no duplicate)' },
    }, ['title', 'question']),
    run: (b, a, actor) => decisionsOf(b).ask(actor, a),
  },
  {
    name: 'list_decisions', title: 'List decisions', scope: 'decisions:read', tier: 'R',
    description: 'Decisions of this profile, the latest change first: status (open, answered, cancelled), the latest answer, who answered and when, the revision. A changed answer or a reopened decision counts as a change, so since returns it again. With since (the cursor of the last call) only what changed after it; with wait_seconds the call waits up to that long for a change when nothing changed yet.',
    inputSchema: obj({
      status: { type: 'string', enum: ['open', 'answered', 'cancelled', 'all'], description: 'default all when since is given, else open' },
      since: { type: 'integer', minimum: 0, description: 'the cursor of an earlier answer: only decisions changed after it' },
      wait_seconds: { type: 'integer', minimum: 0, maximum: 50, description: 'wait up to this long for a change (needs since); default 0' },
      mine: { type: 'boolean', description: 'only the decisions this token asked' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'default 50' },
    }),
    run: (b, a, actor, signal) => {
      const status = text(a, 'status', 16, false) ?? (a.since !== undefined ? 'all' : 'open');
      if (!['open', 'answered', 'cancelled', 'all'].includes(status)) throw new McpToolError('status is open, answered, cancelled or all');
      const since = a.since === undefined ? undefined : Number(a.since);
      if (since !== undefined && (!Number.isInteger(since) || since < 0)) throw new McpToolError('since is the cursor of an earlier answer (a whole number)');
      const wait = waitOf(a);
      if (wait && since === undefined) throw new McpToolError('wait_seconds needs since (the cursor of an earlier answer)');
      return decisionsOf(b).list(actor, { status, ...(since !== undefined ? { since } : {}), mine: a.mine === true, limit: limitOf(a, 50, 200), wait }, signal);
    },
  },
  {
    name: 'get_decision', title: 'Get a decision', scope: 'decisions:read', tier: 'R',
    description: 'One decision: the question, the options, its status, the latest answer (option and text), who answered and when, its revision (+1 for every answer, change, reopening or cancel), changedAt when an earlier answer was changed, and the history of every outcome. A person may change an answer or reopen a decision at any time. With wait_seconds an open decision is waited for up to that long; with after_revision too, the call waits for any outcome newer than that revision.',
    inputSchema: obj({ id: { type: 'integer', minimum: 1 }, wait_seconds: { type: 'integer', minimum: 0, maximum: 50, description: 'default 0' },
      after_revision: { type: 'integer', minimum: 0, description: 'with wait_seconds: wait until the revision is above this (a changed or new answer), not only while open' } }, ['id']),
    run: (b, a, actor, signal) => {
      const after = a.after_revision === undefined ? undefined : Number(a.after_revision);
      if (after !== undefined && (!Number.isInteger(after) || after < 0)) throw new McpToolError('after_revision is a whole number from 0');
      return decisionsOf(b).get(actor, idOf(a), waitOf(a), signal, after);
    },
  },
  {
    name: 'cancel_decision', title: 'Withdraw a question', scope: 'decisions:ask', tier: 'decision',
    description: 'Withdraw an open decision this token asked (it is no longer needed). A decision asked by someone else, or answered already, is refused.',
    inputSchema: obj({ id: { type: 'integer', minimum: 1 }, reason: { type: 'string', maxLength: 1000 } }, ['id']),
    run: (b, a, actor) => decisionsOf(b).cancel(actor, idOf(a), text(a, 'reason', 1000, false)),
  },
  {
    name: 'work_start', title: 'Report work you started', scope: 'work:report', tier: 'report',
    description: 'Put a piece of work you are doing (a feature, a fix, a release, a rollout) on the profile\'s board "Our development", shown in the Inbox. Answers its id. With key, starting again answers the item made the first time (no duplicate). Reporting decides and runs nothing.',
    inputSchema: obj({
      title: { type: 'string', description: 'what is being done, up to 200 characters' },
      kind: { type: 'string', maxLength: 40, description: 'feature, fix, release, rollout, research, ops…' },
      repo: { type: 'string', maxLength: 120, description: 'owner/name of the repository' },
      product: { type: 'string', maxLength: 80, description: 'the product it belongs to (a filter on the board)' },
      parent: { description: 'the id (or your key) of a larger piece of work this belongs to' },
      links: WORK_LINKS,
      key: { type: 'string', maxLength: 120, description: 'your own key: starting again with it answers the same item' },
      status: { type: 'string', enum: WORK_STATUS_LIST, description: `default running. ${WAITING_OWNER}` },
      progress: { type: 'string', maxLength: 2000, description: 'the first progress line' },
      decision: { type: 'integer', minimum: 1, description: 'the decision this work waits for (with waiting-owner)' },
    }, ['title']),
    run: (b, a, actor) => workOf(b).start(actor, a),
  },
  {
    name: 'work_update', title: 'Report progress', scope: 'work:report', tier: 'report',
    description: `Change the status of your work item and/or add a progress line and links. ${WAITING_OWNER} Only the reporter that started an item changes it; a person may close any open item from the board (Mark done, Not needed) and undo that.`,
    inputSchema: obj({
      id: { type: 'integer', minimum: 1, description: 'the id work_start answered' },
      key: { type: 'string', maxLength: 120, description: 'instead of id: the key you started it with' },
      status: { type: 'string', enum: WORK_STATUS_LIST },
      progress: { type: 'string', maxLength: 2000, description: 'what happened, one line' },
      links: WORK_LINKS,
      decision: { type: 'integer', minimum: 1, description: 'the decision this work waits for (with waiting-owner)' },
    }),
    run: (b, a, actor) => workOf(b).update(actor, workRef(a), a),
  },
  {
    name: 'work_done', title: 'Report work finished', scope: 'work:report', tier: 'report',
    description: 'Your work item ended: done (the default) or failed, with a last progress line and links (the merged PR, the live URL).',
    inputSchema: obj({
      id: { type: 'integer', minimum: 1 },
      key: { type: 'string', maxLength: 120 },
      outcome: { type: 'string', enum: ['done', 'failed'], description: 'default done' },
      progress: { type: 'string', maxLength: 2000 },
      links: WORK_LINKS,
    }),
    run: (b, a, actor) => workOf(b).done(actor, workRef(a), a),
  },
  {
    name: 'work_log', title: 'Ship log lines', scope: 'work:report', tier: 'report', audit: 'sampled',
    description: 'Lines for the log of your own work item (its Terminal in the job): stream cmd (a command run), out (a short status such as an exit code), note (what you are doing, one line) or step (a milestone; the Terminal folds by steps). At most 200 lines a call, 2,000 characters a line. Every line is redacted before it is stored; still, never send tool output, file contents or the environment. An item keeps its newest 5,000 lines; the log goes 30 days after the item ended.',
    inputSchema: obj({
      id: { type: 'integer', minimum: 1 },
      key: { type: 'string', maxLength: 120, description: 'instead of id: the key you started it with' },
      lines: { type: 'array', minItems: 1, maxItems: 200, items: { anyOf: [{ type: 'string' }, { type: 'object', properties: {
        at: { description: 'when (ms since 1970, or ISO 8601); default now' },
        stream: { type: 'string', enum: ['cmd', 'out', 'note', 'step'], description: 'default note' },
        text: { type: 'string', maxLength: 8000 } }, required: ['text'], additionalProperties: false }] } },
    }, ['lines']),
    run: (b, a, actor) => {
      const w = workOf(b);
      if (!w.log) throw new McpToolError('the work log is not served by this install');
      return w.log(actor, workRef(a), a.lines);
    },
  },
  {
    name: 'work_messages', title: 'Read messages to you', scope: 'work:report', tier: 'R', audit: 'sampled',
    description: 'What people wrote in the chat of your own work item, oldest first, after since (the id of the last message you read; 0 or none for all); last is the id to pass next time. A message is a note to you, not an approval: decisions, proposals and approvals are only made with their buttons in the dashboard.',
    inputSchema: obj({ id: { type: 'integer', minimum: 1 }, key: { type: 'string', maxLength: 120 }, since: { type: 'integer', minimum: 0 } }),
    run: (b, a, actor) => {
      const w = workOf(b);
      if (!w.messages) throw new McpToolError('work messages are not served by this install');
      return w.messages(actor, workRef(a), a.since);
    },
  },
  {
    name: 'list_work', title: 'List the work board', scope: 'work:report', tier: 'R',
    description: 'The board "Our development", the latest change first: status active (default), running, waiting, done or all; product; mine (only what this token reported). A waiting-owner item carries needsOwner: actionable (something named still waits for the person) or stale (every decision and proposal it names was decided: nothing is left for the person; end it or move on).',
    inputSchema: obj({
      status: { type: 'string', enum: ['active', 'running', 'waiting', 'done', 'all'] },
      product: { type: 'string', maxLength: 80 },
      mine: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'default 50' },
    }),
    run: (b, a, actor) => {
      const status = text(a, 'status', 16, false) ?? 'active';
      if (!['active', 'running', 'waiting', 'done', 'all'].includes(status)) throw new McpToolError('status is active, running, waiting, done or all');
      const product = text(a, 'product', 80, false);
      return workOf(b).list(actor, { status, ...(product ? { product } : {}), mine: a.mine === true, limit: limitOf(a, 50, 200) });
    },
  },
  // ---------------------------------------------------------------- spoken tools (voice.ts): short answers, `say` first
  {
    name: 'whats_waiting', title: 'What needs me now', scope: 'approvals:read', tier: 'R',
    description: 'For voice: what waits for a person now, most urgent first: steps to approve, questions dop asked, blocked tasks, open decisions, new findings. Read `say` aloud; items carry small ids ("task 28", "finding 5").',
    inputSchema: obj({}),
    run: (b, _a, actor) => voiceOf(b).waiting(actor),
  },
  {
    name: 'daily_brief', title: 'Daily brief', scope: 'health:read', tier: 'R',
    description: 'For voice: the last 24 hours in a few sentences: done, failed, waiting, new findings, the kill switch, spend.',
    inputSchema: obj({}),
    run: (b, _a, actor) => voiceOf(b).brief(actor),
  },
  {
    name: 'task_status', title: 'Status of a task', scope: 'tasks:read', tier: 'R',
    description: 'For voice: where one task is, in a sentence or two; a failed or blocked task also says why (its cause category and the evidence in a sentence); a task that has not ended says why it is not moving ("stopped because …, press …", or that dop works or waits on a lock or a check). task: its key, its number ("28") or words of its title; when several fit, the answer asks which one.',
    inputSchema: obj({ task: { type: 'string', description: 'key, number or words of the title' } }, ['task']),
    run: (b, a, actor) => voiceOf(b).status(actor, text(a, 'task', 200)!),
  },
  {
    name: 'explain', title: 'Why is it blocked or failed', scope: 'tasks:read', tier: 'R',
    description: 'For voice: why a task is blocked, waiting or failed ("why did MCP-14 fail"): the cause category (missing tool, missing permission, missing context, wrong plan, infrastructure, budget, a person, a dop bug), the evidence and what would fix it or move it on.',
    inputSchema: obj({ task: { type: 'string', description: 'key, number or words of the title' } }, ['task']),
    run: (b, a, actor) => voiceOf(b).explain(actor, text(a, 'task', 200)!),
  },
  ...controlTools(),
];

/** The control tools: each prepares an action and answers what will happen with a confirmation id (2 minutes). */
function controlTools(): ToolDef[] {
  const task = { type: 'string', description: 'the task: key, number ("28") or words of its title' };
  const two = 'It changes nothing yet: it answers what exactly will happen and a confirmation id. Read the summary back to the person; only when they say yes, call confirm with the id (valid 2 minutes).';
  const def = (name: string, title: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
    name, title, scope: 'control', tier: 'control', description: `${description} ${two}`, inputSchema: obj(properties, required),
    run: (b, a, actor) => voiceOf(b).act(actor, name, a),
  });
  return [
    def('answer_question', 'Answer dop\'s question', 'Answer what dop asked on a task that waits for its requester: a task in state Clarifying, or a plan step that waits for an answer (a running task). Several questions: number the answers "1. … 2. …"; leave out the number of one the person does not know (or write "?"): it is sent open, and dop decides it (states its assumption on the task) or asks it again later, as `open` says.', { task, text: { type: 'string', description: 'the answer, up to 4000 characters; for several questions numbered 1., 2., …, a missing number is an open question' }, open: { type: 'string', enum: ['decide', 'later'], description: 'what happens to the open questions: decide (default: dop decides and states its assumption; steps that change anything still wait for approval) or later (asked again later)' } }, ['task', 'text']),
    def('remember', 'Remember a fact', 'Keep a fact the person says in dop\'s knowledge, on the place the usual rules pick (or `place`, one of the choices an earlier answer offered). Secrets are never kept.', { text: { type: 'string', description: 'the fact, up to 2000 characters' }, task: { type: 'string', description: 'optional: the task it is about' }, place: { type: 'string', description: 'optional: a node id from the choices' } }, ['text']),
    def('confirm_fact', 'Confirm a proposed fact', 'Confirm a fact dop proposed (from whats_waiting or the knowledge review), by its number ("fact 12").', { fact: { type: 'integer', minimum: 1 } }, ['fact']),
    def('reject_fact', 'Reject a proposed fact', 'Reject (retire) a fact dop proposed, by its number.', { fact: { type: 'integer', minimum: 1 } }, ['fact']),
    def('approve_step', 'Approve a waiting step', 'Approve the step of a task that waits for approval, as the person, under the same Policy as the dashboard: the approvers, the two-person rule, the solo owner rule. A step on production, or one the dashboard confirms with a click or a code, is not approved here: the answer gives the link to finish it in dop.', { task, step: { type: 'string', description: 'optional: "2", "step 2" or its id; default the step that waits' } }, ['task']),
    def('reject_step', 'Reject a waiting step', 'Reject the step of a task that waits for approval, with the reason.', { task, step: { type: 'string' }, reason: { type: 'string', description: 'why, up to 1000 characters' } }, ['task', 'reason']),
    def('retry_task', 'Retry a blocked task', 'Retry the failed step of a blocked task (or check again), as the dashboard\'s Retry.', { task, step: { type: 'string' } }, ['task']),
    def('stop_task', 'Stop a task', 'Stop a task: its running step (or its check) is aborted, it ends Failed, its credentials are revoked. A stopped task does not resume; open a new one. Only a person stops: this works through a person\'s own sign-in (the Claude connector) after they confirm; a static MCP token is refused.', { task, reason: { type: 'string', description: 'why' } }, ['task']),
    def('run_server_check', 'Run the server check', 'Run the read-only server check (uptime, disks, memory, failed services, the last log lines) on one server over SSH.', { server: { type: 'string', description: 'the server name as dop shows it' } }, ['server']),
    def('mute_finding', 'Mute a finding', 'Mute a finding for 1, 7 or 30 days, until it changes, or forever, with the reason.', { finding: { type: 'integer', minimum: 1 }, reason: { type: 'string', maxLength: 200 }, for: { type: 'string', enum: ['1d', '7d', '30d', 'changed', 'forever'], description: 'default 7d' } }, ['finding', 'reason']),
    def('ticket_finding', 'File a ticket for a finding', 'File the finding\'s ticket in the repository dop picks for its service (W0: the Policy\'s W0 approvers).', { finding: { type: 'integer', minimum: 1 } }, ['finding']),
    def('create_issue', 'Create an issue from the chat', 'Create an issue from the person\'s latest dop conversation, as the chat\'s Create issue form does: dop drafts the title and body (or use yours), the default tracker, W1 trackers wait for an approver. With take: true dop starts on it at once, as the form\'s "Create — dop takes it" (it adds the label the intake takes); refused where no intake of this profile reads the repository.', { title: { type: 'string', maxLength: 255 }, body: { type: 'string', maxLength: 20_000 }, target: { type: 'string', description: 'optional: the tracker id the form offers' }, take: { type: 'boolean', default: false, description: 'optional, default false: dop takes the new issue as a task at once (only when the person asks dop to work on it)' }, service: { type: 'string', maxLength: 63, description: 'optional, with take: the Service of this profile the task is about (default: the conversation\'s own); read back in the summary' } }),
    {
      name: 'kill_switch_on', title: 'Kill switch on', scope: 'control', tier: 'control',
      description: 'Stop everything in this profile at once: running steps stop, new commands and credentials are refused. Immediate, no confirmation. Turning it off is only in the dashboard.',
      inputSchema: obj({ reason: { type: 'string', description: 'why, up to 300 characters' } }, ['reason']),
      run: (b, a, actor) => voiceOf(b).act(actor, 'kill_switch_on', a),
    },
    {
      name: 'confirm', title: 'Confirm a prepared action', scope: 'control', tier: 'control',
      description: 'Do the action a control tool prepared, after the person said yes to its summary. id: the confirmation id it answered. Only the person who prepared it, within 2 minutes, once.',
      inputSchema: obj({ id: { type: 'string', description: 'the four-digit confirmation id' } }, ['id']),
      run: (b, a, actor) => voiceOf(b).confirm(actor, text(a, 'id', 16)!),
    },
    {
      name: 'cancel', title: 'Cancel a prepared action', scope: 'control', tier: 'control',
      description: 'Drop an action that waits for its confirmation.',
      inputSchema: obj({ id: { type: 'string' } }, ['id']),
      run: (b, a, actor) => voiceOf(b).cancel(actor, text(a, 'id', 16)!),
    },
  ];
}
const voiceOf = (b: McpBackend) => {
  if (!b.voice) throw new McpToolError('the spoken tools are not served by this install');
  return b.voice;
};

type Id = string | number;
export interface RpcMessage { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown }
export type RpcResponse = { jsonrpc: '2.0'; id: Id | null; result: unknown } | { jsonrpc: '2.0'; id: Id | null; error: { code: number; message: string } };

const argsHash = (a: unknown) => createHash('sha256').update(JSON.stringify(a ?? {})).digest('hex').slice(0, 16);

export class DopMcpServer {
  private readonly redact = makeRedactor();
  /** Sampled audit (work_log ships every few seconds): when each caller's tool was last audited, and the calls since. */
  private readonly sampled = new Map<string, { at: number; calls: number }>();

  constructor(private readonly backend: McpBackend, private readonly o: { name?: string; version: string; now?: () => number } = { version: '0' }) {}

  /** The tools this actor may call. */
  tools(actor: McpActor): { name: string; title: string; description: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }[] {
    return MCP_TOOLS.filter((t) => actor.scopes.includes(t.scope) && (t.tier !== 'control' || (!!actor.person && !isSeat(actor.name))) && (!/^(whats_waiting|daily_brief|task_status|explain)$/.test(t.name) || (!!this.backend.voice && !!actor.person))).map((t) => ({
      name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema,
      annotations: { readOnlyHint: t.tier === 'R', destructiveHint: t.tier === 'control' && !['confirm', 'cancel'].includes(t.name), idempotentHint: t.tier === 'R', openWorldHint: false },
    }));
  }

  /** One JSON-RPC message; undefined for a notification or a response (nothing is sent back). */
  async handle(m: RpcMessage, actor: McpActor, signal?: AbortSignal): Promise<RpcResponse | undefined> {
    const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
    const err = (code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return err(-32600, 'not a JSON-RPC 2.0 message');
    if (m.method === undefined && ('result' in m || 'error' in m)) return undefined;
    if (typeof m.method !== 'string') return err(-32600, 'no method');
    const notification = !('id' in m);
    if (notification) return undefined;
    if (id === null) return err(-32600, 'the id is a string or a number');
    const ok = (result: unknown): RpcResponse => ({ jsonrpc: '2.0', id, result });
    const p = (m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? m.params : {}) as Record<string, unknown>;
    switch (m.method) {
      case 'initialize': {
        const asked = typeof p.protocolVersion === 'string' ? p.protocolVersion : '';
        const protocolVersion = (MCP_PROTOCOLS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOLS[0];
        this.backend.audit(actor.label ?? actor.name, 'mcp.initialize', { protocol: protocolVersion, client: String((p.clientInfo as { name?: unknown } | undefined)?.name ?? '').slice(0, 80), scopes: actor.scopes });
        return ok({
          protocolVersion, capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.o.name ?? 'dop', title: 'DOP Operator', version: this.o.version },
          instructions: actor.person && actor.scopes.includes('control')
            ? 'You act for the signed-in person of this dop profile, often by voice: keep answers short and read `say` aloud first. Control tools never act at once (except kill_switch_on): they answer a summary and a confirmation id; read the summary back, and call confirm with the id only after the person clearly says yes. When an answer says to open dop, give the link: that step is finished in the dashboard. Nothing here reads secrets, turns the kill switch off or changes settings.'
            : 'Read tools answer what this dop profile shows its people. Write tools only add a comment, a proposed plan or a new task to the normal intake, ask the profile\'s people a question (a decision they answer in the dashboard), or report your own work on the board; nothing here approves, answers a decision, runs commands or reads secrets.',
        });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: this.tools(actor) });
      case 'tools/call': return ok(await this.call(actor, p, signal));
      default: return err(-32601, `method ${m.method.slice(0, 60)} is not served (initialize, ping, tools/list, tools/call)`);
    }
  }

  private async call(actor: McpActor, p: Record<string, unknown>, signal?: AbortSignal): Promise<{ content: { type: 'text'; text: string }[]; isError?: boolean; structuredContent?: unknown }> {
    const name = typeof p.name === 'string' ? p.name : '';
    const args = (p.arguments && typeof p.arguments === 'object' && !Array.isArray(p.arguments) ? p.arguments : {}) as Record<string, unknown>;
    const started = (this.o.now ?? Date.now)();
    const fail = (why: string, outcome: string) => {
      this.backend.audit(actor.label ?? actor.name, 'mcp.call', { tool: name.slice(0, 64), outcome, args: argsHash(args), why: this.redact(why).slice(0, 300), ...(actor.person ? { via: 'claude', grant: actor.person.grant } : {}) });
      return { content: [{ type: 'text' as const, text: why }], isError: true };
    };
    const t = MCP_TOOLS.find((x) => x.name === name);
    if (!t) {
      return fail(NEVER.test(name)
        ? `there is no tool ${name.slice(0, 64)}: through MCP nothing is approved, answered, run, changed or read from the credentials; approvals and decisions are made by the profile's own people in the dashboard`
        : `unknown tool ${name.slice(0, 64)}`, 'unknown');
    }
    // control is a person's, through the Claude connector: a static token or a seat never gets it, whatever it carries
    if (t.tier === 'control' && (!actor.person || isSeat(actor.name))) {
      return fail(`${t.name} is for a person signed in through the Claude connector with control: through a static MCP token or a seat nothing is approved, answered, run, changed or read from the credentials; approvals and decisions are made by the profile's own people`, 'refused');
    }
    if (!actor.scopes.includes(t.scope)) return fail(`${actor.label ?? actor.name} lacks the scope ${t.scope} for ${t.name}`, 'refused');
    if (t.tier === 'intake') { const why = this.backend.writesBlocked(); if (why) return fail(`${t.name} is refused now: ${why}`, 'blocked'); }
    if (t.tier === 'decision' || t.tier === 'report') { const why = this.backend.readOnly?.(); if (why) return fail(`${t.name} is refused now: ${why}`, 'blocked'); }
    try {
      const out = await t.run(this.backend, args, actor, signal);
      // the dashboard's views are redacted when written; the answer is redacted once more before it leaves
      const body = this.redact(JSON.stringify(out, null, 1));
      const now = (this.o.now ?? Date.now)();
      let calls = 1;
      if (t.audit === 'sampled') {
        const k = `${actor.name}\0${t.name}`;
        const x = this.sampled.get(k);
        if (x && now - x.at < 600_000) { x.calls++; calls = 0; } else { calls = (x?.calls ?? 0) + 1; this.sampled.set(k, { at: now, calls: 0 }); }
      }
      if (calls) this.backend.audit(actor.label ?? actor.name, 'mcp.call', { tool: t.name, tier: t.tier, outcome: 'ok', args: argsHash(args), ms: now - started, bytes: body.length, ...(t.audit === 'sampled' ? { calls } : {}), ...(actor.person ? { via: 'claude', grant: actor.person.grant } : {}) });
      let structured: unknown;
      try { structured = JSON.parse(body); } catch { /* a redaction cut through the JSON: the text alone */ }
      return { content: [{ type: 'text', text: body }], ...(structured && typeof structured === 'object' && !Array.isArray(structured) ? { structuredContent: structured } : {}) };
    } catch (e) {
      if (e instanceof McpToolError) return fail(e.message, 'error');
      return fail(`${t.name} failed: ${(e as Error).message}`, 'error');
    }
  }
}
