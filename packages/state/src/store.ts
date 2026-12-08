/**
 * The StateStore interface (SPEC §5.7). SQLite implements it on a laptop, PostgreSQL will implement it in Kubernetes mode;
 * both must pass the same contract tests (test/contract.ts).
 */

export type Tier = 'R' | 'W0' | 'W1' | 'X';
export type TaskState =
  | 'New' | 'Triaged' | 'Clarifying' | 'Planned' | 'AwaitingApproval' | 'Executing' | 'Verifying' | 'Done' | 'Blocked' | 'Failed';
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

export interface PlanStep {
  id: string;
  do: string;
  tier: Tier;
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
export type FindingStatus = 'open' | 'dismissed' | 'ticketed';
export interface Finding {
  id: number;
  workspace: string;
  /** Stable identity, e.g. approval-wait or blocker:<hash>; a finding that persists keeps it. */
  key: string;
  kind: 'bottleneck' | 'theme' | 'source';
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
  /** A person retries a failed step: its claim opens again with a new fence. A done step never reopens. */
  reopenStep(key: string): boolean;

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

  // approvals
  approve(a: Omit<Approval, 'at'> & { fourEyes?: boolean }): Approval;
  getApproval(task: string, step: string, planVersion: number): Approval | undefined;

  // audit
  audit(e: AuditInput): AuditRow;
  auditRows(fromSeq?: number, limit?: number): AuditRow[];
  verifyAudit(): AuditVerify;
  exportAudit(): string;

  // quota (token bucket), tags, checkpoints
  takeQuota(name: string, cost: number, capacity: number, refillPerSec: number): boolean;
  tagTask(task: string, tag: string, source?: string): void;
  tagCounts(sinceMs?: number): { tag: string; tasks: number }[];
  setCheckpoint(task: string, path: string, hash: string, ttlMs?: number): void;
  getCheckpoint(task: string): { path: string; hash: string; at: number } | undefined;

  // model spend in USD, per task and per UTC day
  addSpend(task: string, usd: number): void;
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

  // flow-scan findings (SPEC §5.11.1)
  /** Add or update by key. A dismissed finding stays quiet for 30 days unless its figure doubles. */
  upsertFinding(f: FindingInput): { finding: Finding; change: 'new' | 'updated' | 'quiet' | 'reopened' };
  listFindings(filter?: { workspace?: string; status?: FindingStatus }): Finding[];
  getFinding(id: number): Finding | undefined;
  dismissFinding(id: number, by: string): Finding | undefined;
  ticketFinding(id: number, ticket: string): Finding | undefined;

  // housekeeping
  sweep(): number;
  backup(path: string): void;
  close(): void;
}

export class StateError extends Error {
  constructor(message: string, readonly code: 'not-found' | 'conflict' | 'forbidden' | 'invalid' | 'io') {
    super(message);
    this.name = 'StateError';
  }
}

export const DAY = 24 * 60 * 60 * 1000;
export const TTL = { seen: 30 * DAY, oncePost: 7 * DAY, onceStep: 90 * DAY, checkpointAfterDone: 30 * DAY } as const;
