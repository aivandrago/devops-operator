/**
 * The StateStore interface (SPEC §5.7). The record in the store implements it (record-state.ts);
 * test/contract.ts is what every implementation must pass.
 */
import type { RecordHealth, RecordMetrics } from './record-profile.js';

/** The store's state in Health. */
export type StoreHealthView = RecordHealth & { auditChain: boolean };
/** The numbers of the store's page. */
export type StoreMetricsView = RecordMetrics;

export type Tier = 'R' | 'W0' | 'W1' | 'X';
export type TaskState =
  | 'New' | 'Triaged' | 'Clarifying' | 'Planned' | 'AwaitingApproval' | 'Executing' | 'Verifying' | 'Done' | 'Blocked' | 'Failed'
  // a person picks how it goes on: no playbook (not even a built-in fallback) fits; a question waited past its expiry
  | 'NeedsPlaybook' | 'Waiting';
export type StepState = 'pending' | 'awaiting-approval' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped';
export type Decision = 'approved' | 'rejected';

export interface Task {
  key: string;
  workspace: string;
  title: string;
  state: TaskState;
  playbook?: string;
  env?: string;
  tier?: Tier;
  epic?: string;
  requester?: string;
  /** Resource versions the task started with (SPEC §5.10.2). */
  pins?: Record<string, string>;
  created: number;
  updated: number;
}

/**
 * How long a task took, state by state (SPEC §5.10.18): kept beside the task as it moves, so an estimate reads
 * finished tasks without walking the audit. `ms` is the time spent in each state that was left; the current one runs
 * from `stateAt`.
 */
export interface TaskTimes {
  task: string;
  workspace: string;
  playbook?: string;
  /** The Service the task was about when its estimate was made (from the knowledge tree). */
  service?: string;
  started: number;
  state: TaskState;
  stateAt: number;
  ms: Partial<Record<TaskState, number>>;
  ended?: number;
  /** A task that was stopped ends Failed too: `stopped` tells them apart. */
  outcome?: 'Done' | 'Failed';
  stopped?: boolean;
  /** The estimate made when the task started (its playbook known), for accuracy = actual / estimate. */
  estimate?: TaskEstimateRecord;
}

/** An estimate as recorded on a task: machine time (ms, p50 and p80), people's waiting apart. */
export interface TaskEstimateRecord {
  p50: number;
  p80: number;
  /** The median time the task waited for people (approval, questions, blocks) in its samples. */
  people?: number;
  basis: string;
  n: number;
  confidence: 'low' | 'medium' | 'high';
  at: number;
  /** p50 before the bias factor: the next bias reads the history, not itself. */
  raw?: number;
}

/** A change in the own cluster that core makes itself, without a model (SPEC §5.10.11). */
export interface ClusterChange {
  action: 'rollout-restart' | 'scale' | 'rollout-undo' | 'operator-settings';
  /** The kubernetes ToolServer whose `changes` allow it. */
  server: string;
  /** operator-settings: the kind of the operator's object, in lower case (tuningpolicy, alertscope, networkscope). */
  kind: 'deployment' | 'statefulset' | 'daemonset' | 'tuningpolicy' | 'alertscope' | 'networkscope';
  namespace: string;
  name: string;
  /** scale: the new count. */
  replicas?: number;
  /** rollout-undo: the revision it goes back to, fixed when it was proposed. */
  toRevision?: number;
  /** The Policy environment of the namespace. */
  env: string;
  /** What changes, before → after, as approved. */
  diff: string[];
  /** Always wait for a person, whatever the tier (proposed in the chat). */
  ask?: boolean;
  /** It could not be planned: the step fails with this before anything is asked. */
  error?: string;
  /**
   * operator-settings: the object's API path, the object it was (uid and generation, tested when it is sent) and the
   * whole spec that replaces its spec. `namespace` is then the one whose rule applied: the operator's own for an
   * object without a namespace.
   */
  settings?: { path: string; uid: string; generation: number; spec: Record<string, unknown> };
}

/** What core writes from the agent's draft of a step (SPEC §8): the agent never writes it itself. */
export interface StepOutput {
  kind: 'comment' | 'pull-request' | 'repository' | 'branch-protection' | 'access-expiry';
  host?: 'github' | 'gitea';
  credential?: string;
  /** The credential is the agent's own connection (the step names none): whose, and through which ToolServer. */
  inherited?: { agent: string; server?: string };
  /** owner/name the step is bound to, filled in from the ticket's inputs. */
  repo?: string;
  /** It could not be planned: the step fails with this before anything is asked. */
  error?: string;
}

/** A repository core downloads into the task's worker before the step's agent runs (SPEC §8.1): core's token, never the worker's. */
export interface StepCheckout {
  host: 'github' | 'gitea';
  credential: string;
  /** The credential is the agent's own connection (the step names none): whose, and through which ToolServer. */
  inherited?: { agent: string; server?: string };
  /** owner/name, filled in from the ticket's inputs. */
  repo?: string;
  /** A branch, tag or commit; the default branch when empty. */
  ref?: string;
  /** The branch of the pull request an earlier step of this task opened. */
  pullRequest?: boolean;
  /** The folder of the work folder it goes into (repo: /work/repo). */
  dir: string;
  /** It could not be planned: the step fails with this before anything is asked. */
  error?: string;
}

/** Fixed commands core runs itself in the task's worker (`runBy: core`, SPEC §8.2); the model gets no tool for them. */
export interface StepRun {
  server: string;
  commands: string[];
  dir?: string;
  timeoutSec?: number;
  /** The file the commands write (a plan): core records its sha256 and the checkout commit. */
  planFile?: string;
  /** The earlier step whose plan this step applies: the approval binds its hash and commit. */
  plan?: string;
  verify?: string[];
  /** from-environment (nothing minted) or a Credential minted for each command and revoked after it. */
  credential?: string;
}

export interface PlanStep {
  id: string;
  do: string;
  tier: Tier;
  change?: ClusterChange;
  output?: StepOutput;
  checkout?: StepCheckout;
  run?: StepRun;
  /** An agent step without an output: what it must leave behind to end done (a posted comment, an opened pull request). */
  expects?: 'comment' | 'pull-request';
}

export interface Plan {
  task: string;
  version: number;
  hash: string;
  steps: PlanStep[];
  created: number;
}

export interface StepRecord {
  task: string;
  step: string;
  planVersion: number;
  tier: Tier;
  state: StepState;
  result?: unknown;
  updated: number;
}

export interface Approval {
  task: string;
  step: string;
  planVersion: number;
  decision: Decision;
  by: string;
  at: number;
  comment?: string;
}

/** The claim a journal write is fenced by: the step's once_step key, and who holds it with which fence. */
export interface JournalClaim { key: string; owner: string; fence: number; task: string; planVersion: number; step: string }
/** A changing call as the journal keeps it: the tool, where, its tier, the hash of its arguments and their redacted text. */
export interface JournalCall {
  /** Which run of the step: the audit seq of its last retry (0: none). A person's retry starts a new attempt. */
  attempt: number;
  /** The model session that made the call (one per agent session of the step). */
  session: string;
  tool: string;
  target?: string;
  tier: string;
  argsHash: string;
  /** The arguments, redacted and cut. */
  args: string;
}
/** `intent`: written before the call and no result yet (core stopped during it, or it still runs); then `done` or `error`. */
export type JournalState = 'intent' | 'done' | 'error';
export interface JournalRow extends JournalCall {
  task: string;
  planVersion: number;
  step: string;
  /** The call's sequence number in its step (all attempts). */
  n: number;
  state: JournalState;
  intentAt: number;
  /** The result as the agent got it, redacted and cut. */
  result?: string;
  endedAt?: number;
  fence: number;
}

export interface ClaimResult {
  /** True when this caller now owns the step. */
  won: boolean;
  /** Fencing token: increases every time ownership changes hands. Pass it to completeStep(). */
  fence: number;
  owner: string;
  state: 'claimed' | 'done' | 'failed';
}

export interface AuditInput {
  task?: string;
  actor: string;
  kind: string;
  data?: unknown;
}

export interface AuditRow extends Required<Omit<AuditInput, 'task'>> {
  seq: number;
  at: number;
  task: string | null;
  prev: string;
  hash: string;
}

export interface AuditVerify {
  ok: boolean;
  rows: number;
  /** First broken row, when ok is false. */
  brokenAt?: number;
  reason?: string;
}

/** A watch (SPEC §5.12): code waits on a service so the model does not. */
export type WatchStatus = 'active' | 'fired' | 'failed' | 'timeout' | 'error' | 'cancelled';
export interface Watch {
  id: number;
  task: string;
  step?: string;
  /** Probe kind, e.g. github-checks, jira-status, http, dns. */
  kind: string;
  spec: unknown;
  status: WatchStatus;
  nextAt: number;
  deadline: number;
  attempts: number;
  /** Consecutive probe errors. */
  errors: number;
  result?: unknown;
  created: number;
  ended?: number;
}

/** A minted short-lived credential (SPEC §9.1.2). Holds what is needed to revoke it, never a secret value. */
export type LeaseStatus = 'active' | 'revoked' | 'expired' | 'revoke-failed';
export interface Lease {
  id: number;
  task: string;
  workspace: string;
  credential: string;
  type: string;
  status: LeaseStatus;
  expires: number;
  revoke?: unknown;
  created: number;
  ended?: number;
  note?: string;
}

/** A team ask heard in Slack with no ticket yet (SPEC §7.1); one per thread. */
export type AskStatus = 'open' | 'ticket' | 'replied' | 'not-ours';

/** A flow-scan finding and its proposal (SPEC §5.11.1): one per key, updated while it persists. */
export interface ChatMessage { id: number; chat: string; by: string; role: 'person' | 'agent'; at: number; text: string; data?: Record<string, unknown> }
/**
 * A conversation in a person's list. context: `task:<key>`, `finding:<id>`, `ask:<id>` or `question` (a chat made before
 * contexts is a question); unread: answers the person has not opened yet.
 */
/** Topic tags of a conversation kept in the store: found in its text, named by the model, and a person's own (SPEC §5.10.8). */
export interface ChatTags { text: string[]; model: string[]; added: string[]; removed: string[]; at: number }
/**
 * `last`: the newest message of the conversation (a question or an answer); `archivedAt`: when
 * the person archived it by hand (SPEC §5.10.8); `keptAt`: when they brought it back (Unarchive). Absent: not done.
 */
export interface ChatSummary { id: string; title: string; at: number; context: string; unread: number; last: number; archivedAt?: number; keptAt?: number }
/** resolved: an alert that stopped firing (kept, so it can be read and reopens when it fires again). */
export type FindingStatus = 'open' | 'dismissed' | 'ticketed' | 'resolved';
export interface Finding {
  id: number;
  workspace: string;
  /** Stable identity, e.g. approval-wait or blocker:<hash>; a finding that persists keeps it. */
  key: string;
  /** alert: a firing alert of an Alertmanager source, one per fingerprint. */
  kind: 'bottleneck' | 'theme' | 'source' | 'alert';
  title: string;
  /** The figure the threshold looked at (hours, a share, a count, a ratio); a dismissed finding wakes at twice it. */
  figure: number;
  data: Record<string, unknown>;
  proposal: string;
  /** People's (or waiting) hours a month, an estimate; null when unknown. */
  hours: number | null;
  first: number;
  last: number;
  /** In how many scans it was seen. */
  seen: number;
  status: FindingStatus;
  dismissedAt?: number;
  dismissedBy?: string;
  ticket?: string;
  /** The ticket's link in its tracker, when core filed it. */
  ticketUrl?: string;
  /** 'auto': filed by the Policy's auto-filing rule (SPEC §5.11.3), not by a person. */
  ticketBy?: 'auto';
  /**
   * Its ticket is being filed: taken before the tracker is asked. One left from a process that ended means the
   * tracker may or may not have the ticket: it is never filed again by itself, a person looks and records the key.
   */
  filing?: { by: string; at: number };
}
/**
 * A person muted a finding (SPEC §5.11.5): it leaves the Inbox and the proposals until `until` (null: no end), or, with
 * mode `changed`, until its fingerprint (`fp`: Ward's signature, else its severity) changes. Kept by the finding's key.
 * A quick action's mute (SPEC §5.11.6, mode `forever`) carries `fp: quick:expected` or `quick:not-needed`; a "Not needed"
 * mute of a rule on a target (or everywhere) is kept by the key `scope:<rule>@<target>` (`@*`), not a finding's.
 */
export interface FindingMute {
  workspace: string; key: string; reason: string; by: string; at: number;
  until: number | null;
  mode: '1h' | '4h' | '1d' | '7d' | '30d' | 'changed' | 'forever';
  fp?: string;
}
/** The ticket and the task a finding got from a person's Ticket or Fix (SPEC §5.11.5): one each, by the finding's key. */
export interface FindingLink {
  workspace: string; key: string; by: string; at: number;
  ticket?: string; ticketUrl?: string;
  /** `owner/name` the ticket was filed in. */
  repo?: string;
  /** The dop task working it (Fix), or the one the intake made from the ticket. */
  task?: string;
  /** The ticket's state as last read from its tracker. */
  state?: 'open' | 'pr' | 'merged' | 'closed';
  stateAt?: number;
  /** "Mute in the cluster too": the task that proposes Ward's ignore annotation as a pull request. */
  clusterTask?: string;
}
export type FindingInput = Pick<Finding, 'workspace' | 'key' | 'kind' | 'title' | 'figure' | 'data' | 'proposal' | 'hours'>;
export interface Ask {
  id: number;
  workspace: string;
  channel: string;
  /** Thread root ts: asks repeated in one thread stay one item. */
  thread: string;
  ts: string;
  user: string;
  /** Group handles mentioned, e.g. sre; empty for a DM, a bot mention or a classifier match. */
  groups: string[];
  text: string;
  link?: string;
  status: AskStatus;
  /** Messages in the thread that asked. */
  messages: number;
  ticket?: string;
  created: number;
  updated: number;
  /** The drafted reply (reply mode suggest or auto). */
  draft?: AskDraft;
  /** The reply posted to the thread, by a person in one click or by the bot in auto mode. */
  reply?: AskReply;
}

export interface AskDraft {
  text: string;
  /** What the operator recommends: answer in the thread, make a ticket (prefilled), or not the team's. */
  recommend: 'reply' | 'ticket' | 'not-ours';
  /** 0..1, from the model. */
  confidence: number;
  /** The answer only informs (no change, no promise of work): the only kind auto mode may post. */
  informational: boolean;
  ticket?: { title: string; body: string };
  /** What the draft drew on: thread, task keys of similar closed tasks, runbooks. */
  sources: string[];
  at: number;
  /** The draft was made again (Regenerate) this many times. */
  regenerated?: number;
}

export interface AskReply {
  ts: string;
  text: string;
  /** slack user id of the person who sent it, or 'bot' for auto mode */
  by: string;
  auto: boolean;
  at: number;
  /** Auto replies in the inbox: a person confirmed it, corrected the text, or deleted the message. */
  review?: { by: string; verdict: 'good' | 'corrected' | 'deleted'; at: number };
}

/**
 * The outbox (SPEC §7.2): every message core would write outside (a ticket comment, a Slack post, a new ticket) is a
 * draft first. A person sends it (or edits, writes it again, discards it); only the kinds a workspace lets go out alone
 * are sent without one. `once` is the message's key: a draft is made once, and sent at most once.
 */
export type OutboxStatus = 'draft' | 'sending' | 'sent' | 'discarded';
/** What the message is, for people and for `spec.outbox.auto`. */
export type OutboxKind = 'question' | 'approval' | 'status-note' | 'root-cause' | 'summary' | 'new-ticket' | 'reply';
/** One text of a draft: written by the model, by the plain template (no model), or by a person. */
export interface OutboxVersion { text: string; by: string; source: 'model' | 'template' | 'person'; at: number; /** What the person asked the model for, e.g. "shorter". */ instruction?: string }
export interface OutboxWhere {
  /** How it is sent: a comment on a ticket, a reply in the task's Slack thread, a new ticket, an issue a person makes from the chat. */
  via: 'comment' | 'slack-thread' | 'file-ticket' | 'chat-issue';
  /** The intake source (`jira:platform-jira`) for comments and new tickets. */
  source?: string;
  /** The ticket or thread, for people: "PLAT-12", "the task's Slack thread", "Jira project PLAT". */
  label: string;
  url?: string;
}
export interface OutboxDraft {
  id: number;
  workspace: string;
  once: string;
  /** jira, linear, gitea, github, slack. */
  target: string;
  where: OutboxWhere;
  kind: OutboxKind;
  task?: string;
  finding?: number;
  /** The structured content the text is written from (no secrets: it comes from the audit, already redacted). */
  facts: Record<string, unknown>;
  /** The text as it stands: the newest version, or a person's edit. */
  text: string;
  /** Language of the text: ru, en. */
  lang: string;
  /** Every text it had, oldest first; the last one is the current `text`. */
  versions: OutboxVersion[];
  /** Who wrote the current text. */
  source: OutboxVersion['source'];
  status: OutboxStatus;
  /** The agent (or part of core) it comes from. */
  author: string;
  created: number;
  updated: number;
  sentAt?: number;
  /** A person, or `auto` for a kind the workspace lets go out alone. */
  sentBy?: string;
  sentText?: string;
  discardedBy?: string;
  /** The last send that failed. */
  error?: string;
}
export type OutboxInput = Pick<OutboxDraft, 'workspace' | 'once' | 'target' | 'where' | 'kind' | 'facts' | 'text' | 'lang' | 'source' | 'author'> & Partial<Pick<OutboxDraft, 'task' | 'finding'>>;

/**
 * A worker session (SPEC §5.13): what a task's worker and its agent did, in order, for the screen in the dashboard.
 * One per task; it opens with the first step that runs and ends with the task (it reopens when the task runs again).
 * Every text is redacted by core before it gets here.
 */
export type SessionKind =
  /** the worker (container or pod) started */
  | 'worker'
  /** a step began or ended (data.phase: start | end) */
  | 'step'
  /** the model's visible text */
  | 'text'
  /** a tool call of the agent: text = the tool name, data.input = its redacted arguments */
  | 'tool'
  /** what the tool answered (data.error when it failed) */
  | 'result'
  /** a call the policy refused */
  | 'denied'
  /** a command in the worker: text = the command line, data: by, dir, phase */
  | 'cmd'
  /** a chunk of a command's output (ref = its cmd, stream = stdout | stderr) */
  | 'out'
  /** a command ended (ref = its cmd): data.code, timedOut, ms */
  | 'exit'
  | 'checkout' | 'file' | 'pr' | 'note';
export interface SessionEventInput {
  task: string;
  workspace: string;
  kind: SessionKind;
  text: string;
  step?: string;
  stream?: 'stdout' | 'stderr';
  /** The cmd event an out or exit event belongs to. */
  ref?: number;
  data?: Record<string, unknown>;
}
export interface SessionEvent extends Omit<SessionEventInput, 'workspace'> {
  seq: number;
  at: number;
  /** An output chunk whose text was dropped to keep the session under its size limit. */
  trimmed?: number;
}
export interface SessionSummary {
  task: string;
  workspace: string;
  started: number;
  updated: number;
  /** Unset while the session runs (or waits). */
  ended?: number;
  /** The task's state when it ended, with the reason. */
  outcome?: string;
  /** The worker's container or pod name. */
  worker?: string;
  /** The steps in the order they started. */
  steps: string[];
  /** The step that started last, its agent and model. */
  step?: string;
  agent?: string;
  model?: string;
  events: number;
  bytes: number;
  /** Bytes of output dropped to stay under the limit. */
  trimmed: number;
  commands: number;
  /** Commands that ended with an exit code other than 0 (or timed out). */
  failed: number;
}

/** A question for the profile's people (SPEC §5.15): asked by an MCP token, answered in the dashboard. */
export type DecisionStatus = 'open' | 'answered' | 'cancelled';
export type DecisionUrgency = 'critical' | 'high' | 'medium' | 'low';
export interface DecisionOption { id: string; label: string; description?: string; recommended?: boolean }
/** One outcome of a decision, kept for its history: an answer, a change of it, a reopening, a cancel. */
export interface DecisionEvent {
  /** The decision's revision this event made (1 = the first outcome). */
  revision: number;
  action: 'answered' | 'cancelled' | 'reopened';
  by: string;
  at: number;
  option?: string;
  text?: string;
  reason?: string;
}
export interface DecisionRecord {
  id: number;
  workspace: string;
  title: string;
  question: string;
  /** Markdown with links; shown as text, never as HTML. */
  context?: string;
  options: DecisionOption[];
  allowText: boolean;
  urgency: DecisionUrgency;
  /** Names or roles that may answer; empty: the profile's defaults (SPEC §5.15). */
  answerers: string[];
  /** As the audit shows the asker: `mcp:<token name>`. */
  createdBy: string;
  created: number;
  updated: number;
  due?: number;
  tags: string[];
  product?: string;
  status: DecisionStatus;
  answer?: { option?: string; text?: string };
  answeredBy?: string;
  answeredAt?: number;
  cancelledBy?: string;
  cancelledAt?: number;
  cancelReason?: string;
  /** How many outcomes it had: 0 while never answered, +1 for every answer, change, reopening or cancel. */
  revision: number;
  /** When an earlier outcome was changed (a new answer, reopened, cancel undone); unset until then. */
  changedAt?: number;
  /** Every outcome, oldest first. */
  history: DecisionEvent[];
}
export type DecisionInput = Pick<DecisionRecord, 'workspace' | 'title' | 'question' | 'options' | 'allowText' | 'urgency' | 'answerers' | 'createdBy' | 'tags'>
  & Partial<Pick<DecisionRecord, 'context' | 'due' | 'product'>> & { /** The asker's own key: asking again with it gives the decision made before. */ once?: string };

/** The work board (SPEC §5.16): what the team's own helpers work on, reported through MCP (`work:report`). */
export const WORK_STATUS = ['running', 'waiting-ci', 'waiting-owner', 'blocked', 'done', 'failed'] as const;
export type WorkStatus = (typeof WORK_STATUS)[number];
/** The statuses that end a piece of work (its duration stops). */
export const WORK_FINISHED: readonly WorkStatus[] = ['done', 'failed'];
export const WORK_LINK_KINDS = ['pr', 'live', 'artifact', 'issue', 'doc', 'ci', 'other'] as const;
export type WorkLinkKind = (typeof WORK_LINK_KINDS)[number];
export interface WorkLink { kind: WorkLinkKind; url: string; label?: string }
export interface WorkItem {
  id: number;
  workspace: string;
  title: string;
  /** feature, fix, release, research, ops… (free word). */
  kind?: string;
  repo?: string;
  product?: string;
  parent?: number;
  links: WorkLink[];
  status: WorkStatus;
  /** The latest progress line. */
  progress?: string;
  /** The decision (SPEC §5.15) the work waits for, when it waits for a person. */
  decision?: number;
  /** As the audit shows the reporter: `mcp:<token name>`. */
  createdBy: string;
  /** The reporter's own key (idempotent start). */
  key?: string;
  created: number;
  updated: number;
  /** When it ended (done or failed). */
  finished?: number;
}
export interface WorkEvent { id: number; at: number; by: string; status?: WorkStatus; progress?: string; links?: WorkLink[] }
export type WorkInput = Pick<WorkItem, 'workspace' | 'title' | 'links' | 'status' | 'createdBy'> & Partial<Pick<WorkItem, 'kind' | 'repo' | 'product' | 'parent' | 'progress' | 'decision' | 'key'>>;
export interface WorkChange { by: string; status?: WorkStatus; progress?: string; links?: WorkLink[]; title?: string; /** null: no longer waits for a decision. */ decision?: number | null }
/** The log of a work item (SPEC §5.16.1): what its reporter ships, line by line. */
export const WORK_LOG_STREAMS = ['cmd', 'out', 'note', 'step'] as const;
export type WorkLogStream = (typeof WORK_LOG_STREAMS)[number];
export interface WorkLogInput { at: number; stream: WorkLogStream; text: string }
/** A person's message to the reporter of a work item (SPEC §5.16.2): a note, never an approval. */
export interface WorkMessage { id: number; item: number; at: number; by: string; text: string }
/** A cluster of the DOP Cluster Agent (SPEC §5.10.16): its record as core keeps it (JSON: public keys, hashes of codes, times). */
export interface ClusterRow { workspace: string; id: string; name: string; created: number; record: string; updated: number }
export interface WorkLogLine extends WorkLogInput { /** Grows across all items: the cursor of the event stream and of `after`. */ seq: number }
/** Links of an item and new ones: a link with the same URL is replaced (its label or kind may change), new ones are added; at most 30. */
export function mergeLinks(old: WorkLink[], add: WorkLink[]): WorkLink[] {
  const out = old.slice();
  for (const l of add) { const i = out.findIndex((x) => x.url === l.url); if (i >= 0) out[i] = l; else out.push(l); }
  return out.slice(-30);
}

export interface StateStore {
  // dedup (SPEC §5.7.1: seen, once_post)
  markSeen(source: string, id: string, ttlMs?: number): boolean;
  hasSeen(source: string, id: string): boolean;
  markPosted(key: string, ttlMs?: number): boolean;

  // exactly-once execution of W0/W1 steps
  claimStep(key: string, owner: string, leaseMs: number): ClaimResult;
  renewStep(key: string, owner: string, fence: number, leaseMs: number): boolean;
  completeStep(key: string, owner: string, fence: number, ok: boolean, result?: unknown): boolean;
  getClaim(key: string): (ClaimResult & { leaseUntil: number; result?: unknown }) | undefined;
  /**
   * Give a lease back before it runs out (a task's driver lease when the run ends): the row goes, so the next claim
   * wins at once. Only its owner with its fence can; a lease taken over meanwhile stays. A done or failed step stays.
   */
  releaseStep(key: string, owner: string, fence: number): boolean;
  /** A person retries a failed step: its claim opens again with a new fence. A done step never reopens. */
  reopenStep(key: string): boolean;
  /**
   * A person asks core to plan again (the saved plan is gone or changed): the plan step's claim opens again, also when
   * it is done. Only for a step that writes a plan and changes nothing; the operator checks that.
   */
  reopenPlanStep(key: string): boolean;

  // the step journal (SPEC §5.7.5): every changing tool call of an agent step, its intent before and its result after
  /**
   * The intent of a call, before it runs: the row's sequence number in its step. Fenced by the step's claim: undefined
   * (nothing written) when `claim.owner` and `claim.fence` no longer hold the step's once_step row.
   */
  journalIntent(claim: JournalClaim, call: JournalCall): number | undefined;
  /** The result of the call `n` of the step, after it ran; fenced like journalIntent (false: nothing written). */
  journalResult(claim: JournalClaim, n: number, outcome: { ok: boolean; result: string }): boolean;
  /** The journal of one step of one plan version, oldest call first. */
  journalOf(task: string, planVersion: number, step: string): JournalRow[];

  // deny list checked before every tool call
  addDeny(key: string, reason: string): void;
  removeDeny(key: string): void;
  isDenied(keys: string[]): { key: string; reason: string } | undefined;

  // tasks, plans, steps
  upsertTask(t: Omit<Task, 'created' | 'updated'> & Partial<Pick<Task, 'created'>>): Task;
  getTask(key: string): Task | undefined;
  listTasks(filter?: { workspace?: string; states?: TaskState[] }): Task[];
  setTaskState(key: string, state: TaskState): Task;
  addPlan(task: string, steps: PlanStep[]): Plan;
  getPlan(task: string, version?: number): Plan | undefined;
  setStep(rec: Omit<StepRecord, 'updated'>): StepRecord;
  getSteps(task: string, planVersion?: number): StepRecord[];

  // time per state (estimates)
  /** The task moved: the time in `from` is added up, `to` starts now (Done or Failed end it). */
  taskTimeMove(key: string, from: TaskState, to: TaskState, o?: { stopped?: boolean }): void;
  /** The estimate made for the task (and the Service it was about), kept for accuracy. */
  setTaskEstimate(key: string, est: TaskEstimateRecord, service?: string): void;
  getTaskTimes(key: string): TaskTimes | undefined;
  /** Times of the profile's tasks: `ended` only finished ones, newest end first; `limit` at most this many. */
  taskTimes(o: { workspace: string; ended?: boolean; playbook?: string; limit?: number }): TaskTimes[];

  // approvals
  /** `self`: the requester approves their own four-eyes step (solo owner mode, checked by the caller). */
  approve(a: Omit<Approval, 'at'> & { fourEyes?: boolean; self?: boolean }): Approval;
  getApproval(task: string, step: string, planVersion: number): Approval | undefined;
  /** The approval no longer counts (its plan was made again): the step must be approved anew. The audit keeps the old one. */
  withdrawApproval(task: string, step: string, planVersion: number): boolean;

  // audit
  audit(e: AuditInput): AuditRow;
  auditRows(fromSeq?: number, limit?: number): AuditRow[];
  /**
   * The rows with these seqs, oldest first, in one read (a seq the chain does not have is left out): the rows of one
   * task, scattered over the chain, without a read per row. Optional: a store without it is read row by row.
   */
  auditAt?(seqs: readonly number[]): AuditRow[];
  /** The newest n rows, oldest first. */
  auditTail(n: number): AuditRow[];
  /** The store, for Health. */
  storeHealth?(): StoreHealthView | undefined;
  /** The store's numbers and, unless `series` is false, their history per hour (GET /api/store/metrics); undefined for a store that has none. */
  storeMetrics?(range?: '24h' | '7d', o?: { series?: boolean }): StoreMetricsView | undefined;
  /** Cluster mode: where the store cluster's pods run (core reads it from Kubernetes, DOP_STORE_CLUSTER_PODS). */
  setStorePlacement?(p: { pods: number; ready: number; nodes: number; error?: string }): void;
  /** When the newest audit row (other than a sign-in) was written: the profile's last activity. */
  lastActivity(): number | undefined;
  verifyAudit(): AuditVerify;
  exportAudit(): string;

  // quota (token bucket), tags, checkpoints
  takeQuota(name: string, cost: number, capacity: number, refillPerSec: number): boolean;
  tagTask(task: string, tag: string, source?: string): void;
  tagCounts(sinceMs?: number): { tag: string; tasks: number }[];
  /** Every tag given at or after `from` (epoch ms), oldest first. */
  taskTags(from?: number): { task: string; tag: string; source: string; at: number }[];
  /** The theme tags of one task, oldest first. */
  tagsOfTask(task: string): string[];
  setCheckpoint(task: string, path: string, hash: string, ttlMs?: number): void;
  getCheckpoint(task: string): { path: string; hash: string; at: number } | undefined;

  /** Audit rows of these kinds only, oldest first. */
  auditOf(kinds: string[], o?: { sinceMs?: number; task?: string }): AuditRow[];

  // model spend in USD, per task and per UTC day
  /** Adds to the task's spend of today, or of `day` (YYYY-MM-DD, UTC): a correction of a day gone by. */
  addSpend(task: string, usd: number, day?: string): void;
  spent(task?: string): { task: number; day: number };

  // watches
  addWatch(w: { task: string; step?: string; kind: string; spec: unknown; deadline: number; nextAt?: number }): Watch;
  getWatch(id: number): Watch | undefined;
  listWatches(filter?: { task?: string; status?: WatchStatus }): Watch[];
  dueWatches(limit?: number): Watch[];
  updateWatch(id: number, patch: { status?: WatchStatus; nextAt?: number; result?: unknown; attempt?: boolean; error?: boolean }): Watch | undefined;

  // credential leases
  addLease(l: { task: string; workspace: string; credential: string; type: string; expires: number; revoke?: unknown }): Lease;
  listLeases(filter?: { task?: string; workspace?: string; status?: LeaseStatus }): Lease[];
  endLease(id: number, status: Exclude<LeaseStatus, 'active'>, note?: string): Lease | undefined;

  // Slack asks
  addAsk(a: { workspace: string; channel: string; thread: string; ts: string; user: string; groups: string[]; text: string; link?: string }): { ask: Ask; created: boolean };
  listAsks(filter?: { workspace?: string; status?: AskStatus }): Ask[];
  closeAsk(id: number, status: Exclude<AskStatus, 'open'>, ticket?: string): Ask | undefined;
  getAsk(id: number): Ask | undefined;
  setAskDraft(id: number, draft: AskDraft): Ask | undefined;
  setAskReply(id: number, reply: AskReply): Ask | undefined;

  // the outbox (SPEC §7.2)
  /** Make the draft of a once key, or give the one made before (whatever its status): a key is drafted once. */
  addOutbox(d: OutboxInput): { draft: OutboxDraft; created: boolean };
  getOutbox(id: number): OutboxDraft | undefined;
  outboxByOnce(once: string): OutboxDraft | undefined;
  listOutbox(filter?: { workspace?: string; status?: OutboxStatus; task?: string }): OutboxDraft[];
  /**
   * Change the text (and its history: the new text is the last version) of a draft, and its facts when given (a question
   * asked again updates its open draft); undefined when it is no draft any more.
   */
  setOutboxText(id: number, t: Pick<OutboxDraft, 'text' | 'source' | 'versions'> & Partial<Pick<OutboxDraft, 'lang' | 'facts'>>): OutboxDraft | undefined;
  /** Take a draft for sending: true for exactly one caller. A send a crash cut short is taken again after `staleMs`. */
  claimOutbox(id: number, staleMs?: number): boolean;
  /** The end of a send: sent, back to draft with the error, or discarded (only a draft). */
  settleOutbox(id: number, r: { status: 'sent'; by: string; text: string } | { status: 'draft'; error: string } | { status: 'discarded'; by: string }): OutboxDraft | undefined;
  /** A discarded draft is a draft again (Undo of Cancel); undefined when it was not discarded. */
  reopenOutbox(id: number): OutboxDraft | undefined;

  // flow-scan findings (SPEC §5.11.1)
  /** Add or update by key. A dismissed finding stays quiet for 30 days unless its figure doubles. */
  upsertFinding(f: FindingInput): { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' };
  listFindings(filter?: { workspace?: string; status?: FindingStatus }): Finding[];
  addChatMessage(m: { workspace: string; chat: string; by: string; role: 'person' | 'agent'; text: string; data?: Record<string, unknown> }): ChatMessage;
  chatMessages(workspace: string, chat: string): ChatMessage[];
  /** A person's chats, the newest first; the title is the first question. */
  listChats(workspace: string, by: string): ChatSummary[];
  /** Record what a new conversation is about; a conversation keeps its first context. */
  setChatContext(workspace: string, chat: string, by: string, context: string): void;
  chatContext(workspace: string, chat: string): string | undefined;
  /**
   * A free question becomes the conversation of a context (an issue made from it became a task). Only a question moves,
   * and only when the person has no conversation about that context yet; false otherwise.
   */
  moveChat(workspace: string, chat: string, by: string, context: string): boolean;
  /** The one conversation of a person about a context (not for 'question': there may be many). */
  chatAbout(workspace: string, by: string, context: string): string | undefined;
  /** The person has read the conversation up to this message id. */
  markChatSeen(workspace: string, chat: string, upTo: number): void;
  /**
   * The person archives their conversation by hand (`at`), or brings it back (null: kept from now on, the automatic rule
   * leaves it shown until it is archived again). Kept on its `chat_about` row (made, as a question, for a chat from
   * before contexts, with what was read so far); the chat and its messages stay.
   */
  setChatArchived(workspace: string, chat: string, by: string, at: number | null): void;
  /** What setChatArchived left on a conversation. */
  chatArchive(workspace: string, chat: string): { archivedAt?: number; keptAt?: number };
  /** The topic tags kept for a conversation; undefined: none kept (only its context's). */
  chatTags(workspace: string, chat: string): ChatTags | undefined;
  /** Sets some of them; the rest stay. */
  setChatTags(workspace: string, chat: string, t: Partial<Omit<ChatTags, 'at'>>): void;
  /** Drop an open (or resolved) finding whose cause is gone; a dismissed or ticketed one stays. */
  closeFinding(id: number): void;
  /** Its cause stopped (an alert resolved): an open finding becomes resolved, a dismissed or ticketed one keeps its status; the data is replaced. An upsert reopens it. */
  resolveFinding(id: number, data: Record<string, unknown>): Finding | undefined;
  /** A resolved finding is open again, with this data (Undo of a person's "Not current"); undefined when it was not resolved. */
  reopenFinding(id: number, data: Record<string, unknown>): Finding | undefined;
  getFinding(id: number): Finding | undefined;
  dismissFinding(id: number, by: string): Finding | undefined;
  /** `by: 'auto'` marks a ticket the auto-filing rule filed. Clears `filing`. */
  ticketFinding(id: number, ticket: string, url?: string, by?: 'auto'): Finding | undefined;
  /** Take an open finding for filing its ticket; false when it is not open or taken already (exactly once, SPEC §5.11.3). */
  claimFindingTicket(id: number, owner: string): boolean;
  /** Give it back after the tracker refused (nothing was filed). Without owner: a person clears one left by a crash. */
  releaseFindingTicket(id: number, owner?: string): boolean;

  // finding actions (SPEC §5.11.5): mutes and the ticket and task of a finding, by its key
  muteFinding(m: FindingMute): FindingMute;
  unmuteFinding(workspace: string, key: string): boolean;
  getMute(workspace: string, key: string): FindingMute | undefined;
  listMutes(workspace: string): FindingMute[];
  /** Sets some fields; the rest stay. The first writer and time stay too. */
  setFindingLink(workspace: string, key: string, by: string, patch: Partial<Omit<FindingLink, 'workspace' | 'key' | 'by' | 'at'>>): FindingLink;
  getFindingLink(workspace: string, key: string): FindingLink | undefined;
  listFindingLinks(workspace: string): FindingLink[];

  // skt-agent on plain machines (SPEC §5.11.2)
  putMachineReport(r: { workspace: string; source: string; node: string; report: Record<string, unknown>; improvement: number; events: { at: number; reason: string; message: string }[] }): { newEvents: number };
  listMachines(workspace: string, source: string): { node: string; at: number; report: Record<string, unknown> }[];
  machineHistory(workspace: string, source: string, node: string, since: number): { events: { at: number; reason: string; message: string }[]; gauge: { at: number; improvement: number }[] };
  forgetMachine(workspace: string, source: string, node: string): void;

  // code-only components (pollers): what they read and decided per UTC day, and their last run
  /** One run of a component, added to the counters of its day (`count: false` adds items without counting a run). */
  addPollerRun(r: PollerRunInput): void;
  /** Every component that ever ran: its counters of this UTC day (zeros when it did not run today) and its last run. */
  pollerStats(day: string): PollerStats[];
  /** Counters per component and hour (kept 7 days) or UTC day (kept 90 days) since `from`; only buckets with a run. */
  pollerSeries(o: { from: number; step: 'hour' | 'day'; component?: string }): PollerBucket[];
  /** The last runs of a component, newest first (at most 50 are kept). */
  pollerRuns(component: string, limit?: number): PollerRunRow[];

  // worker sessions (SPEC §5.13): the screen of a task's worker
  /**
   * Add an event to the task's session (made on the first event; a step start or a worker start reopens an ended one). When the session's text
   * passes `maxBytes`, the oldest output chunks lose their text (trimmed); commands, exit codes and the rest stay.
   */
  appendSession(e: SessionEventInput, o?: { maxBytes?: number }): SessionEvent;
  /** The session ended with the task (Done, Failed, Blocked). */
  endSession(task: string, outcome: string): void;
  getSession(task: string): SessionSummary | undefined;
  /** Sessions of a workspace, the newest first: running (not ended) ones, or ended ones (history). */
  listSessions(filter: { workspace: string; running?: boolean; limit?: number; before?: number }): SessionSummary[];
  /** The newest event seq of each task whose session got events after `after` (the dashboard's one stream tells the screen). */
  sessionHeads(after: number): { task: string; seq: number }[];
  /** The newest session event seq of all, 0 when none. */
  lastSessionSeq(): number;
  /** Events after a seq, oldest first; only those of a step when given. */
  sessionEvents(task: string, o?: { after?: number; limit?: number; step?: string }): SessionEvent[];
  /**
   * Drop sessions (and their events) that ended before `before`, and open ones not written since `staleBefore` (left
   * by a task that never ended). Returns how many.
   */
  sweepSessions(before: number, staleBefore?: number): number;

  // decisions (SPEC §5.15)
  /** A new open decision; with `once`, the one made before under that key (whatever its status). */
  addDecision(d: DecisionInput): { decision: DecisionRecord; created: boolean };
  getDecision(id: number): DecisionRecord | undefined;
  /** Newest change first; `since`: only those changed after it (ms). */
  listDecisions(filter: { workspace: string; status?: DecisionStatus; since?: number; createdBy?: string; limit?: number }): DecisionRecord[];
  /**
   * Answers an open decision, or (`change`) gives an answered one a new answer; the earlier answer stays in the
   * history. Undefined when it is not in that status any more.
   */
  answerDecision(id: number, a: { by: string; option?: string; text?: string }, o?: { change?: boolean }): DecisionRecord | undefined;
  /** Cancels an open decision; undefined when it is not open. */
  cancelDecision(id: number, c: { by: string; reason?: string }): DecisionRecord | undefined;
  /** An answered or cancelled decision is open again; undefined when it is open already. */
  reopenDecision(id: number, r: { by: string; reason: string }): DecisionRecord | undefined;

  // the work board (SPEC §5.16)
  /** A new work item; with `key`, the one this reporter made before under that key. Its first history row is written too. */
  addWork(d: WorkInput): { item: WorkItem; created: boolean };
  getWork(id: number): WorkItem | undefined;
  findWork(workspace: string, createdBy: string, key: string): WorkItem | undefined;
  /** Changes an item and writes a history row; undefined when there is no such item. */
  updateWork(id: number, u: WorkChange): WorkItem | undefined;
  /** Newest change first. */
  listWork(filter: { workspace: string; statuses?: WorkStatus[]; product?: string; since?: number; createdBy?: string; limit?: number }): WorkItem[];
  /** The changes of an item, oldest first (the newest `limit`). */
  workHistory(id: number, limit?: number): WorkEvent[];
  /** Appends lines to an item's log; the oldest go once it holds more than `cap` lines or bytes. */
  appendWorkLog(item: number, lines: WorkLogInput[], cap: { lines: number; bytes: number }): { added: number; last: number; dropped: number };
  /** The newest `limit` lines (default 5000), or those after a seq, oldest first; first/last/total of what is kept. */
  workLog(item: number, o?: { after?: number; limit?: number }): { lines: WorkLogLine[]; first: number; last: number; total: number };
  workLogTail(item: number): WorkLogLine | undefined;
  /** Items whose log got lines after a seq (the event stream). */
  workLogHeads(after: number): { item: number; seq: number }[];
  lastWorkLogSeq(): number;
  /** A person's message to the item's reporter; also a row of the item's history. */
  addWorkMessage(item: number, by: string, text: string): WorkMessage;
  /** Messages of an item after an id, oldest first. */
  workMessages(item: number, since?: number, limit?: number): WorkMessage[];

  // other clusters through the DOP Cluster Agent (SPEC §5.10.16): the registered clusters and their last picture
  /** The clusters of a workspace, removed ones too, oldest first. */
  listClusters(workspace: string): ClusterRow[];
  /** Write one cluster's record (by its id); with `audit`, that audit row in the same transaction. */
  putCluster(workspace: string, c: Omit<ClusterRow, 'workspace' | 'updated'>, audit?: AuditInput): void;
  /** The last picture (inventory and events, JSON) of a cluster by name. */
  getClusterPicture(workspace: string, name: string): string | undefined;
  putClusterPicture(workspace: string, name: string, picture: string): void;
  /**
   * The clusters and pictures of the files from before (clusters.json, clusters/<name>.json) in one transaction with
   * its audit row, only when the workspace has no cluster yet. `reader`: this process may not write (a reader, or a
   * writer without its lease now): nothing was done. `had`: the store has clusters already, nothing was written.
   */
  importClusters(workspace: string, clusters: Omit<ClusterRow, 'workspace' | 'updated'>[], pictures: { name: string; picture: string }[], audit: AuditInput): 'imported' | 'had' | 'reader';

  // housekeeping
  sweep(): number;
  close(): void;
}

export interface PollerRunInput {
  component: string;
  ok: boolean;
  /** Redacted before it gets here: it is shown in the dashboard. */
  error?: string;
  read?: number;
  byCode?: number;
  byModel?: number;
  at?: number;
  /** False: add the items to the day without counting a run (a push source reporting between two looks). */
  count?: boolean;
  /** How long the run took. */
  ms?: number;
}

export interface PollerBucket {
  component: string;
  /** Start of the hour, or of the UTC day, in ms. */
  at: number;
  runs: number;
  errors: number;
  read: number;
  byCode: number;
  byModel: number;
}

export interface PollerRunRow {
  at: number;
  ms?: number;
  ok: boolean;
  error?: string;
  read: number;
  byCode: number;
  byModel: number;
  /** False: items pushed between two looks (a watch that ended, Slack messages), not a run of its own. */
  run: boolean;
}

export interface PollerStats {
  component: string;
  today: { runs: number; errors: number; read: number; byCode: number; byModel: number };
  last: { at: number; ok: boolean; read: number; error?: string };
}

export class StateError extends Error {
  /** `data`: what the caller may show instead of the message (a conflict with a waiting proposal: { pending: id }). */
  constructor(message: string, readonly code: 'not-found' | 'conflict' | 'forbidden' | 'invalid' | 'io', readonly data?: Record<string, unknown>) {
    super(message);
    this.name = 'StateError';
  }
}

export const DAY = 24 * 60 * 60 * 1000;
export const TTL = { seen: 30 * DAY, oncePost: 7 * DAY, onceStep: 90 * DAY, stepJournal: 90 * DAY, checkpointAfterDone: 30 * DAY } as const;
