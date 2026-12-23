/**
 * Core's HTTP API (SPEC §11): what the dashboard reads and does, and live updates over SSE.
 *
 * - Bound to 127.0.0.1 by default. Every /api call needs a person's API token (Bearer) or a session cookie made from
 *   one (POST /api/session), so a browser's EventSource works without the token in a URL.
 * - The token's name is who acts: approvals, retries and replies are recorded with it, and Policy approvers match it.
 * - A write that moves a task answers at once (202) and the task runs on in the background, one run per task at a time.
 * - Cookie writes need the X-DOP header (a cross-site form cannot set it); the cookie is HttpOnly and SameSite=Strict.
 * - Nothing secret is served: the catalogue and the connections have names and public fields only, and audit rows are redacted when written.
 */
import type { PoolView } from './placement.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import { jsonSchemas, type Catalogue, type Credential, type PermissionRule, type Policy, type Source, type ToolServer, type Workspace } from '@devops-operator/resources';
import type { Ask, Finding, FindingLink, OutboxDraft, SessionSummary, StateStore, Task, TaskState } from '@devops-operator/state';
import { Outbox, OutboxError, commentSender } from './outbox.js';
import type { CredentialProbe } from './broker.js';
import type { Operator, Outcome } from './operator.js';
import type { SlackReplier } from './slack-reply.js';
import type { Settings } from './settings.js';
import { TemplateError, Templates } from './templates.js';
import { spendByDay, usageByService, usageView } from './usage.js';
import { servicesView } from './services.js';
import type { ConnectionService } from './connection-service.js';
import { People, PERSON_NAME, type UserDirectory } from './people.js';
import { dayView, fleetView, improveView } from './views.js';
import { AuditTaskIndex, auditKinds, auditTop } from './audit-scan.js';
import { DAY_RANGES, dayRange } from './day-range.js';
import { findingTicketDraft, flowScan, playbookMinutes, TICKET_KEY } from './flowscan.js';
import { Estimates, etaText, playbookEstimate, type EtaView } from './estimates.js';
import { agentStats } from './agent-stats.js';
import { ticketTracker, type Tracker } from './tracker.js';
import { ChatError, isTaskKey, type CardViewer, type ChatService } from './chat.js';
import { AccessError, accessCard, checkRequest, requestOfCredential, type AccessCard, type AccessCredential, type AccessRequest } from './access.js';
import { checkRules, cleanupChange, cleanupSuggestions, permissionHits, PermissionError, ruleFromCard, ruleId, ruleView, STARTER_PERMISSIONS, testCommand, withRules } from './permissions.js';
import { parseArgv } from './ssh-tools.js';
import { ChatIssueError, type ChatIssues } from './chat-issue.js';
import { SSH_DEFAULT_PATHS, SSH_DEFAULT_R, SSH_DEFAULT_SUDO, SSH_DEFAULT_W0, SSH_DEFAULT_W1, SSH_NEVER } from '@devops-operator/policy';
import { fingerprintCommand, parseKeyscan } from './ssh-keys.js';
import type { SshRunner } from './ssh-tools.js';
import { fleetAddresses, fleetClusters, fleetServers, hostKey, type FleetSourceIn } from './fleet.js';
import { OPERATORS, parseMachineReport, pushed, PushRefused, type OperatorType, type SourceReader } from './operators.js';
import { parseWebhook, WEBHOOK_MAX_BYTES } from './alertmanager.js';
import { alertmanagerDashboard, amUiUrl, finopsDashboard, operatorDashboard, wardDashboard, type CostPoint, type ScorePoint } from './dashboards.js';
import { infraCost, unseen, type InfraCost } from './finops-ward.js';
import { planSettings, settingsView } from './operator-settings.js';
import { TaskRuns } from './runs.js';
import { AutoFiler, FindingFiler, findingSeverity } from './autofile.js';
import { FindingMutes, findingService, findingTicket, fixKindOf, fixTask, isMuteFor, opsTask, isWard, linkView, muteView, refreshTicketState, repoOptions, wardIgnoreTask, type MuteFor } from './finding-actions.js';
import { OPS_SOURCE } from './fit.js';
import { KnowledgeTree } from './knowledge.js';
import { findingLink, withLink } from './links.js';
import { buildInfo } from './build-info.js';
import { licenceView, readOnlyReason, type LicenceState } from './licence.js';
import { Pollers, POLLER_RANGES, type PollerRange } from './pollers.js';
import { PushError, type PollerHub } from './poller-hub.js';
import { ProfileError, PROFILE_COPY_KINDS, profileTier, type ProfileManager } from './profiles.js';
import type { KnowledgeView } from './knowledge-view.js';
import { FACT_FILTERS, FACT_GROUPS, type FactFilter, type FactGroup } from './knowledge-node.js';
import { nodeOfContext, type KnowledgeChat } from './knowledge-chat.js';
import { SuggestError, type FactSuggester } from './knowledge-suggest.js';
import type { Reviewer } from './knowledge-review.js';
import type { QuickReview } from './knowledge-quick.js';
import type { AutoApply } from './knowledge-accept.js';
import type { SecondOpinion } from './knowledge-second.js';
import type { Arbiter } from './knowledge-arbiter.js';
import { ARBITER_AGENT } from './knowledge-arbiter.js';
import type { Vacuum } from './knowledge-vacuum.js';
import type { Learner } from './knowledge-learn.js';
import { KnowledgeError, StateError } from '@devops-operator/state';
import { SoloError, soloState, type SoloApproval, type SoloState } from './solo.js';
import { twoPersonRule, type TwoPersonRule } from './two-person.js';
import { DbError, type DbService } from './db-service.js';
import { DopMcpServer, McpToolError, isMcpScope, MCP_SCOPES, READ_SCOPES, type McpActor, type McpBackend, type McpScope, type RpcMessage } from './mcp-server.js';
import { SeatError, isSeat } from './seats.js';
import { DecisionError, Decisions, type DecisionAsk } from './decisions.js';
import { AskError, askView, gapsOfNode } from './task-knowledge.js';
import { STARTER_DOC_SITES, taskKnowledge } from './doc-fetch.js';
import { DOC_SITE } from '@devops-operator/resources';
import { WorkBoard, WorkError, type WorkView } from './work.js';
import { makeRedactor } from './redact.js';
import type { HyperhandsLink } from './hyperhands.js';
import { DeviceError, DeviceLogins, type DeviceView } from './devices.js';
import { ClusterError, ClusterHub } from './cluster-hub.js';
import { operatorSummary } from './operator-summary.js';
import { dashboardUrl } from './links.js';
import { MonError, downsample, labelText, stats, type MonitoringService } from './monitoring.js';
import { sameWorkspace, workspaceAliases } from './profile-rename.js';
import { PrefError, type UiPrefs } from './prefs.js';
import { TransferError, type ProfileTransfer } from './profile-transfer.js';
import { DiscoverError, type DiscoverService } from './discover-service.js';
import { modelsInForce, type RoutedModel } from './model-router.js';
import { CloudError, cloudAccountYaml, cloudTemplates, type CloudService } from './cloud-accounts.js';
import type { OidcIssuer } from './cloud-identity.js';
import { ProdError, ProdWatch, isProdMuteFor, type ProdInputs } from './prod.js';

/** The task key of a path segment, decoded and checked; undefined for anything that is no task key. */
function taskKeyIn(seg: string): string | undefined {
  let k: string;
  try { k = decodeURIComponent(seg); } catch { return undefined; }
  return isTaskKey(k) ? k : undefined;
}

/** An outbox error as the API answers it: not found 404, a bad request 400, anything else (sent already, dry-run) 409. */
function outboxHttp(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  return new HttpError(e instanceof OutboxError ? e.status : 409, (e as Error).message);
}

// ---------------------------------------------------------------- tokens

interface TokenEntry { name: string; hash: string; roles?: string[]; created: number }

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

const TOKEN_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

/** Personal API tokens, stored hashed in a 600 file next to the workspace state. */
export class ApiTokens {
  /** Tokens of this run only (from the environment, or made at the start): in memory, never written to the file. */
  private readonly run: TokenEntry[] = [];

  constructor(private readonly path: string, private readonly now: () => number = Date.now) {}

  /** Accept a token while this process runs. Without one a random token is made and returned. */
  forThisRun(name: string, roles: string[] = [], token?: string): string {
    if (!TOKEN_NAME.test(name)) throw new Error('a token name is a person or role name: letters, digits, . _ -');
    const t = token ?? `dop_${randomBytes(32).toString('base64url')}`;
    if (!/^[\x21-\x7e]{32,512}$/.test(t)) throw new Error('the token must be 32 to 512 printable characters without spaces: anyone who guesses it can approve steps');
    this.run.push({ name, hash: hashOf(t), ...(roles.length ? { roles } : {}), created: this.now() });
    return t;
  }

  private read(): TokenEntry[] {
    return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, 'utf8')) as TokenEntry[]) : [];
  }

  private write(list: TokenEntry[]): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }

  /** A new token for a person; shown once. Adding a name again replaces its token (a rotation: the old one stops working). */
  add(name: string, roles: string[] = [], prefix = 'dop_'): string {
    if (!TOKEN_NAME.test(name)) throw new Error('a token name is a person or role name: letters, digits, . _ -');
    const token = `${prefix}${randomBytes(24).toString('base64url')}`;
    const list = this.read().filter((e) => e.name !== name);
    list.push({ name, hash: hashOf(token), ...(roles.length ? { roles } : {}), created: this.now() });
    this.write(list);
    return token;
  }

  remove(name: string): boolean {
    const list = this.read();
    const left = list.filter((e) => e.name !== name);
    if (left.length === list.length) return false;
    this.write(left);
    return true;
  }

  list(): { name: string; roles: string[]; created: number }[] {
    return this.read().map((e) => ({ name: e.name, roles: e.roles ?? [], created: e.created }));
  }

  /** The token with this hash, while it still exists: a session made with a removed or rotated token ends with it. */
  byHash(hash: string): { name: string; roles: string[] } | undefined {
    const e = [...this.run, ...this.read()].find((x) => x.hash === hash);
    return e ? { name: e.name, roles: e.roles ?? [] } : undefined;
  }

  verify(token: string): { name: string; roles: string[] } | undefined {
    const h = Buffer.from(hashOf(token), 'hex');
    const e = [...this.run, ...this.read()].find((x) => { const b = Buffer.from(x.hash, 'hex'); return b.length === h.length && timingSafeEqual(b, h); });
    return e ? { name: e.name, roles: e.roles ?? [] } : undefined;
  }
}

// ---------------------------------------------------------------- server

export interface ApiOptions {
  store: StateStore;
  operator: Operator;
  /** Shared with the loop, so the API never starts a ticket the loop is running (and the other way round). */
  runs?: TaskRuns;
  catalogue: Catalogue;
  workspace: string;
  tokens: ApiTokens;
  /** People who sign in to the dashboard with a one-time code (TOTP); tokens keep working for the API and CLI. */
  /** People who sign in with a code: the profile's People (config.db), or the older file (ApiUsers) in tests. */
  users?: UserDirectory;
  /**
   * DOP_SOLO_OWNER: the one person of this profile, who may approve their own changes while `users` lists only them
   * (solo.ts). Set where core is installed only; nothing in the dashboard or the API changes it.
   */
  soloOwner?: string;
  /**
   * DOP_TWO_PERSON: the two-person rule where the Policy does not say (two-person.ts); unset = on. Set where core is
   * installed; the Policy's approvals.twoPerson overrides it.
   */
  twoPerson?: boolean;
  /**
   * DOP_CANVAS: whether the Canvas view (SPEC §11.4) is on for people of this profile who did not choose themselves;
   * shown on /api/me as ui.canvas. Each person turns it on or off for themselves in Settings → Appearance.
   */
  canvas?: boolean;
  /** The licence (docs/licence.md): read-only while it says so; absent = no check. */
  licence?: () => LicenceState;
  /**
   * No sign-in: every request from this machine acts as this name (`serve --no-auth`). Only requests whose Host is
   * localhost answer, so a web page cannot reach it by DNS rebinding, and writes still need the X-DOP header.
   * `peers`: socket addresses that count as this machine besides loopback (in the core container: the gateway of its
   * default route, which is where the host's 127.0.0.1 port arrives from).
   */
  noAuth?: { name: string; roles: string[]; peers?: string[] };
  chat?: ChatService;
  /** Issues made from the chat (Gitea, Jira, Linear), through the outbox. */
  chatIssues?: ChatIssues;
  /** Conversations about a node of the knowledge tree and the fact actions a person confirms there (knowledge-chat.ts). */
  knowledgeChat?: KnowledgeChat;
  /** SQL changes proposed by agents (sql_query): the approval cards of the chat and the task. */
  db?: DbService;
  /** Core's way to servers over SSH: here only for `ssh-keyscan` when a person adds a host (SPEC §5.10.12). */
  sshRunner?: SshRunner;
  /** dop's egress address as servers see it: the `from=` of the authorized_keys line (DOP_EGRESS_IP). */
  sshEgress?: string;
  /** What the other operators in the own cluster report. */
  sources?: SourceReader;
  /** Tokens of machines that send skt-agent reports: each may send the report of its own machine to its own source, nothing else. */
  machineTokens?: ApiTokens;
  /**
   * Tokens of pushed Alertmanager sources (receive: true), one per source, named as the source: each may only POST the
   * webhook of its own source, nothing else. Not a sign-in: a person's token is not taken there, and these are not taken anywhere else.
   */
  sourceTokens?: ApiTokens;
  /** The trackers of this workspace: "Create ticket" files a proposal in the first that can (Jira, then Linear, then Gitea). */
  trackers?: () => Tracker[];
  /** May core write to the trackers? False in dry-run (SPEC §12): "Create ticket" then only shows what it would file. */
  trackersWrite?: () => boolean;
  /** Files findings' tickets exactly once; share it with the loop's AutoFiler (SPEC §5.11.3). */
  filer?: FindingFiler;
  /** The Policy's auto-filing rule; one is made from the options when not given. */
  autoFiler?: AutoFiler;
  replier?: SlackReplier | ((ask: Ask) => SlackReplier | undefined);
  /** The outbox (SPEC §7.2), shared with the loop and the auto-filer: Inbox → To send. Without one, the auto-filer's. */
  outbox?: Outbox;
  /** Settings → Operators (SPEC §5.11.2); its catalogue is the one in force. */
  settings?: Settings;
  /** Sources → Systems → List: the stored credentials of this profile. Values go in, never out. */
  connections?: ConnectionService;
  /** The team's own monitoring, read-only (SPEC §5.10.15): off while no monitoring connection is stored. */
  monitoring?: MonitoringService;
  /** Cloud accounts read by federation (SPEC §5.18): Settings → Cloud accounts, the cloud poller. */
  cloud?: CloudService;
  /** dop's OIDC issuer (SPEC §5.18): its discovery document and JWKS at the root address, public. One per server. */
  issuer?: OidcIssuer;
  /** Own models and routing (SPEC §5.1.1): Settings → Agents & models, the health check of a ModelProvider. */
  models?: Pick<RoutedModel, 'view' | 'check'>;
  health?: () => CredentialProbe[];
  /** Shared with the other profiles of this server. */
  sessions?: Sessions;
  /** How many tickets may run at once (shown on the desk). */
  wip?: number;
  /** Remote worker pools (placement.ts), read-only, for Fleet → Workers. */
  workerPools?: () => Promise<PoolView[]>;
  /** The code-only components and what they did today (the Pollers page); shared with the loop. */
  pollers?: Pollers;
  /** DOP_POLLERS=external: assignments for poller pods and what they push (SPEC §11.1.1). */
  pollerHub?: PollerHub;
  /** The Knowledge page (SPEC §5.6): the tree, facts, docs, the review queue, the preview. */
  knowledge?: KnowledgeView;
  /** "Suggest with AI" for the blanks of starter facts. */
  suggester?: FactSuggester;
  /** Review help (SPEC §5.6.6): drafts, possible duplicates, many at once. */
  reviewer?: Reviewer;
  /** Quick answers (SPEC §5.6.8): the review list as plain questions with prepared answers. */
  quick?: QuickReview;
  /** Accept all recommended and the standing auto-apply policy (SPEC §5.6.9). */
  autoApply?: AutoApply;
  /** The second opinion over knowledge decisions (SPEC §5.6.10). */
  second?: SecondOpinion;
  /** The knowledge arbiter: a third opinion on the second opinion's disagreements (SPEC §5.6.10). */
  arbiter?: Arbiter;
  /** The knowledge vacuum (SPEC §5.6.7). */
  vacuum?: Vacuum;
  /** The learn step (SPEC §5.6.5): learned knowledge, its review list and the backfill. */
  learner?: Learner;
  /**
   * Tokens of poller pods and the webhook receiver: each may only use `/api/internal/…`, never sign in, read a task,
   * approve or change anything. Roles `group:<g>` limit the groups a token may run; `receiver` lets it forward webhooks.
   */
  pollerTokens?: ApiTokens;
  /** The internal API is on its own port (listenInternal): the dashboard's port refuses it. */
  internalApart?: boolean;
  /** Settings → Profiles: make, archive, restore and delete profiles while core runs; shared by every profile. */
  profiles?: ProfileManager;
  /**
   * MCP tokens (SPEC §5.3 b): each acts as `mcp:<name>` with the scopes in its roles (`scope:<s>`), only on
   * POST /api/mcp; never a sign-in, never an approval. Without them /api/mcp answers 404.
   */
  mcpTokens?: ApiTokens;
  /** Sources → Systems → List → Hyperhands service (SPEC §5.14): the link of this profile, off until a person links it. */
  hyperhands?: HyperhandsLink;
  /**
   * Device sign-in (devices.ts, SPEC §11.3): `dop login` and the TUI sign in as a person, confirmed in the dashboard by
   * that person signed in with a code. Without it /api/device/… answers 404.
   */
  devices?: DeviceLogins;
  /** Other clusters through the DOP Cluster Agent (cluster-hub.ts, SPEC §5.10.16). Without it /api/clusters and /api/cluster-agent/… answer 404. */
  clusters?: ClusterHub;
  /**
   * Per-person UI preferences (prefs.ts, SPEC §11.5), shared by the profiles of one server: GET/PUT /api/me/prefs.
   * Without it those answer 404 and the dashboard keeps its choices in the browser.
   */
  prefs?: UiPrefs;
  /** Profile export and import (profile-transfer.ts, docs/profile-export.md): /api/profile/export|import… */
  transfer?: ProfileTransfer;
  /** Sources → Discover (discover-service.ts, docs/discover.md): /api/discover… */
  discover?: DiscoverService;
  /** Static files of the dashboard (path -> content), served at / . */
  ui?: (path: string) => { type: string; body: Buffer } | undefined;
  /** This server's build: a hash of the page and the code it runs. Sent on every event-stream connect; a page from another build offers a reload. */
  build?: string;
  /**
   * The production watch (prod.ts, SPEC §11.6): prod.json beside the profile's state keeps the environments people set
   * and the signals' first-seen times; without it they live in memory. `facts`: the knowledge facts read for "env: …".
   */
  prod?: { path?: string; facts?: () => { node: string; text: string }[]; everyMs?: number; graceMs?: number };
  /** How often SSE looks for new audit rows. */
  pollMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

/** Signed-in browsers, shared by the profiles of one server: one cookie, and per profile who it is there (or nobody). */
export class Sessions {
  /** `th`: the hash of the token a session was opened with; the session lives only as long as that token. */
  readonly byId = new Map<string, { who: Map<string, { name: string; roles: string[]; code?: boolean; th?: string }>; until: number }>();
  readonly misses = new Map<string, number[]>();
}

/**
 * `code`: a person signed in with a one-time code (not with a token). `device`: a terminal that person signed in
 * (dop login): it acts as the person, as the dashboard does; a self-approval from it needs a fresh code as well.
 */
interface Who { name: string; roles: string[]; via: 'bearer' | 'cookie' | 'device'; code?: boolean; device?: string }

/** a***@example.com: what another person sees of an e-mail. */
const maskEmail = (e: string) => { const [u, d] = e.split('@'); return `${(u ?? '').slice(0, 1)}***@${d ?? ''}`; };

class HttpError extends Error {
  /** `body`: more fields of the JSON answer next to `error` (a conflict with a waiting proposal carries it as `pending`). */
  constructor(readonly status: number, message: string, readonly headers: Record<string, string> = {}, readonly body: Record<string, unknown> = {}) { super(message); }
}

/** A webhook may come in bursts (one per alert group); a source takes 60 at once and one a second after that. */
const PUSH_BURST = 60;
const PUSH_PER_SEC = 1;

const ACTIVE: TaskState[] = ['New', 'Triaged', 'Clarifying', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying'];
const SESSION_MS = 12 * 3_600_000;

/** The Host header names this machine: localhost, 127.0.0.1 or [::1], with any port. */
export function localHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  return ['localhost', '127.0.0.1', '[::1]'].includes(name.toLowerCase());
}


export class ApiServer {
  private server?: http.Server;
  private readonly sessions: Sessions;
  private readonly runs: TaskRuns;
  private readonly streams = new Set<http.ServerResponse>();
  /** Files a finding's ticket once: a second click, the auto-filing rule and a crash never file a second one. */
  private readonly filer: FindingFiler;
  private readonly autoFiler: AutoFiler;
  /** Mutes of findings (SPEC §5.11.5). */
  private readonly mutes: FindingMutes;
  private readonly outbox: Outbox;
  private readonly now: () => number;
  private readonly pollers: Pollers;
  /** Decisions (SPEC §5.15): questions for this profile's people, asked through MCP, answered in the Inbox. */
  readonly decisions: Decisions;
  /** The work board "Our development" (SPEC §5.16): what the team's helpers report they work on, through MCP. */
  readonly work: WorkBoard;
  /** Ends every waiting request (a decision's long poll) when the server closes. */
  private readonly closing = new AbortController();
  /** Production health (SPEC §11.6): the bell in the top bar, GET /api/prod. */
  readonly prod: ProdWatch;

  constructor(private readonly o: ApiOptions) {
    this.now = o.now ?? Date.now;
    this.work = new WorkBoard({ store: o.store, workspace: o.workspace, now: this.now, proposal: (id) => o.settings?.proposalStatus(id) });
    this.decisions = new Decisions({ store: o.store, workspace: o.workspace, now: this.now, defaults: () => (this.twoPerson().on ? [...(this.policySpec()?.approvers?.W1 ?? []), ...(o.soloOwner ? [o.soloOwner] : [])] : []) });
    this.filer = o.filer ?? new FindingFiler(o.store);
    this.mutes = new FindingMutes({ store: o.store, workspace: o.workspace, now: this.now });
    this.autoFiler = o.autoFiler ?? new AutoFiler({
      store: o.store, workspace: o.workspace, catalogue: () => this.catalogue, trackers: () => o.trackers?.() ?? [],
      writes: () => this.writes(), filer: this.filer, now: this.now, ...(o.log ? { log: o.log } : {}), ...(o.outbox ? { outbox: o.outbox } : {}),
    });
    this.outbox = o.outbox ?? this.autoFiler.outbox;
    // without the loop (tests, a server of its own) Send still reaches the trackers
    if (!this.outbox.has('comment')) this.outbox.handle('comment', commentSender(() => o.trackers?.() ?? [], () => this.writes()));
    this.pollers = o.pollers ?? new Pollers({ store: o.store, now: this.now });
    this.sessions = o.sessions ?? new Sessions();
    this.runs = o.runs ?? new TaskRuns((k) => o.operator.run(k), { ...(o.log ? { log: o.log } : {}) });
    this.prod = new ProdWatch({ store: o.store, workspace: o.workspace, now: this.now, inputs: () => this.prodInputs(), ...(o.log ? { log: o.log } : {}),
      ...(o.prod?.path ? { path: o.prod.path } : {}), ...(o.prod?.everyMs ? { everyMs: o.prod.everyMs } : {}), ...(o.prod?.graceMs !== undefined ? { graceMs: o.prod.graceMs } : {}) });
  }

  /** The resources of one kind this profile sees: its own, and the shared ones it has none of the same name of. */
  private mine<T>(kind: string): Map<string, T> {
    const out = new Map<string, T>();
    for (const e of this.catalogue.ofKind(kind as never)) if (e.resource && !e.workspace && !out.has(e.name)) out.set(e.name, e.resource as T);
    for (const e of this.catalogue.ofKind(kind as never)) if (e.resource && e.workspace === this.o.workspace) out.set(e.name, e.resource as T);
    return out;
  }

  private poolsCache: { at: number; names: string[] } = { at: 0, names: [] };
  /** What the production watch reads: the Fleet's places, the sources, the resources that declare an environment. Nothing is asked outside. */
  private async prodInputs(): Promise<ProdInputs> {
    const store = this.o.store;
    const sources = this.fleetSources();
    const findings = store.listFindings({ workspace: this.o.workspace });
    const servers = fleetServers(sources, findings);
    const clusters = this.fleetClusterList(sources, servers) as ProdInputs['clusters'];
    if (this.o.workerPools && this.now() - this.poolsCache.at > 5 * 60_000) {
      // in the background: a slow cluster never holds the bell (the names come with the next check)
      this.poolsCache = { at: this.now(), names: this.poolsCache.names };
      this.o.workerPools().then((ps) => { this.poolsCache.names = ps.map((p) => p.name); }, () => { /* the last names stay */ });
    }
    const intakes = [...this.mine<{ spec: { type: string; environment?: string; enabled?: boolean } }>('Intake').entries()];
    const ssh = [...this.mine<{ spec: { type?: string; ssh?: { hosts?: ProdInputs['ssh'] } } }>('ToolServer').values()].filter((t) => t.spec.type === 'ssh').flatMap((t) => t.spec.ssh?.hosts ?? []);
    const services = [...this.mine<{ spec: { environments?: string[]; cluster?: string } }>('Service').entries()].map(([name, s]) => ({ name, ...(s.spec.environments ? { environments: s.spec.environments } : {}), ...(s.spec.cluster ? { cluster: s.spec.cluster } : {}) }));
    const inventories = clusters.flatMap((c) => {
      const d = this.o.clusters?.detail(c.name);
      const i = d?.inventory;
      return i && (i.clusterEnv || i.namespaceEnv) ? [{ cluster: c.name, ...(i.clusterEnv ? { clusterEnv: i.clusterEnv } : {}), ...(i.namespaceEnv ? { namespaceEnv: i.namespaceEnv } : {}) }] : [];
    });
    let facts: { node: string; text: string }[] = [];
    try { facts = this.o.prod?.facts?.() ?? []; } catch { /* no knowledge: no facts */ }
    return {
      servers, clusters, pools: this.poolsCache.names.map((name) => ({ name })),
      cloud: (this.o.cloud?.list() ?? []).map((a) => ({ name: a.name, environment: a.environment })),
      sources: [
        ...sources.map((s) => ({ name: s.name, type: s.type, kind: 'Source' as const, enabled: s.enabled, ...(s.inCluster ? { inCluster: true } : {}), ...(s.clusters ? { clusters: s.clusters } : {}),
          ...(s.state ? { ok: s.state.ok, at: s.state.at, ...(s.state.note ? { note: s.state.note } : {}), ...(s.state.stale ? { stale: s.state.stale } : {}) } : {}) })),
        ...intakes.map(([name, i]) => ({ name, type: i.spec.type, kind: 'Intake' as const, enabled: i.spec.enabled !== false, ...(i.spec.environment ? { environment: i.spec.environment } : {}) })),
      ],
      services, ssh, inventories, findings,
      findingMuted: (f) => !!this.mutes.active(f),
      tasks: store.listTasks({ workspace: this.o.workspace, states: ['Failed'] }).map((t) => ({ key: t.key, title: t.title, state: t.state, updated: t.updated, ...(t.env ? { env: t.env } : {}) })),
      facts,
      machineEvents: (source, node, since) => store.machineHistory(this.o.workspace, source, node, since).events,
      ...this.storeSignal(),
    };
  }

  /** The embedded store's state for the bell: its error, or when side-by-side reads last differed. */
  private storeSignal(): Pick<ProdInputs, 'store'> {
    const h = this.o.store.storeHealth?.();
    if (!h) return {};
    const shadow = 'shadow' in h ? h.shadow : undefined;
    const own = this.o.sources?.ownCluster;
    return { store: { ...(h.error ? { error: h.error } : {}), diffs: shadow?.diffs ?? 0, ...(shadow?.lastDiffAt ? { lastDiffAt: shadow.lastDiffAt } : {}), ...(own ? { cluster: own } : {}) } };
  }

  /** GET /api/prod and its actions: what is wrong with production now; a person sets environments and mutes. */
  private async prodApi(method: string, p: string, who: Who, b: Record<string, unknown>, url: URL): Promise<unknown> {
    try {
      if (method === 'GET' && p === '/api/prod') {
        const all = this.prodFixes(await this.prod.get());
        // ?limit=N: at most N problems and N muted ones are sent (the count stays whole; `more`: how many were left out)
        const page = pageOf(url);
        const v = page ? { ...all, problems: all.problems.slice(page.from, page.from + page.limit), muted: all.muted.slice(0, page.limit),
          more: { problems: Math.max(0, all.problems.length - page.from - page.limit), muted: Math.max(0, all.muted.length - page.limit) } } : all;
        return url.searchParams.get('subjects') === '1' ? { ...v, subjects: this.prod.subjects() } : v;
      }
      if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'GET, POST' });
      this.personOnly(who); // as the finding actions: a person in the dashboard or a terminal they signed in, never a token
      if (p === '/api/prod/env') {
        const env = b.env === null || b.env === '' ? null : typeof b.env === 'string' ? b.env : undefined;
        if (env === undefined) throw new HttpError(400, 'env is a word (production, staging, dev, …) or null to go back to what dop reads');
        return await this.prod.setEnv(String(b.subject ?? ''), env, who.name, typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim() : undefined);
      }
      if (p === '/api/prod/mute') {
        const mode = b.for ?? '1h';
        if (!isProdMuteFor(mode)) throw new HttpError(400, 'for is 1h, 4h, 1d, 7d or changed');
        return { muted: await this.prod.mute(String(b.id ?? ''), typeof b.reason === 'string' ? b.reason : '', mode, who.name) };
      }
      if (p === '/api/prod/unmute') { await this.prod.unmute(String(b.id ?? ''), who.name); return { unmuted: true }; }
      throw new HttpError(404, 'not found');
    } catch (e) { throw e instanceof ProdError ? new HttpError(e.status, e.message) : e; }
  }

  /** A problem of the bell with a finding: how Fix works for it (ops or pr), and the task that works it already. */
  private prodFixes<T extends { problems: { finding?: number }[]; muted: { finding?: number }[] }>(v: T): T {
    const add = <P extends { finding?: number }>(p: P): P => {
      const f = p.finding ? this.o.store.getFinding(p.finding) : undefined;
      if (!f || f.workspace !== this.o.workspace) return p;
      const l = this.o.store.getFindingLink(this.o.workspace, f.key);
      const t = l?.task ? this.o.store.getTask(l.task) : undefined;
      return { ...p, fixKind: fixKindOf(f, this.findingSvc(f)), ...(t ? { fixTask: t.key, fixTaskState: t.state } : {}) };
    };
    return { ...v, problems: v.problems.map(add), muted: v.muted.map(add) };
  }

  /** The ticket draft of a finding, with the link to it on Fleet → Findings when the Workspace names the dashboard's address. */
  private draftOf(f: Finding): { summary: string; description: string } {
    const d = findingTicketDraft(f);
    return { ...d, description: withLink(d.description, 'Patterns', findingLink(this.catalogue, this.o.workspace, f.key)) };
  }

  /** The catalogue in force (Settings may have changed it since start). */
  private get catalogue(): Catalogue { return this.o.settings?.catalogue ?? this.o.catalogue; }
  /** The estimates of this profile (SPEC §5.10.18), with the playbooks of the catalogue in force. */
  estimates(): Estimates { return new Estimates({ store: this.o.store, workspace: this.o.workspace, prior: playbookEstimate(() => this.catalogue), now: () => this.now() }); }
  private settings(): Settings {
    if (!this.o.settings) throw new HttpError(409, 'settings are not available on this server');
    return this.o.settings;
  }

  /** Who looks at proposals, for "may I approve this one" (mayApprove). */
  private proposalViewer(who: Who) {
    return { by: who.name, roles: [who.name, ...who.roles], anyone: this.anyoneOf(who), open: !this.twoPerson().on };
  }

  /**
   * A change that hit a proposal still waiting for the same resource: 409 with that proposal (who, when, why, the diff,
   * whether this person may approve it), so the dashboard shows it to approve instead of the bare message.
   */
  private pendingConflict(e: unknown, who: Who): HttpError | undefined {
    if (!(e instanceof StateError) || e.code !== 'conflict' || typeof e.data?.pending !== 'number') return undefined;
    const v = this.proposalViewer(who);
    const pending = this.settings().proposal(e.data.pending, { open: v.open, viewer: v });
    if (!pending) return undefined;
    return new HttpError(409, `${pending.kind} ${pending.name}: this change is already waiting for approval (#${pending.id}, by ${pending.by})`, {}, { pending });
  }

  private tpl?: Templates;
  /** The template catalogue and starter packs (read at the first use). */
  private templating<T>(f: (t: Templates) => T): T {
    this.settings();
    this.tpl ??= new Templates({ settings: () => this.settings() });
    try { return f(this.tpl); } catch (e) {
      if (e instanceof TemplateError) throw new HttpError(e.status, e.message);
      throw e;
    }
  }

  private connections(): ConnectionService {
    if (!this.o.connections) throw new HttpError(409, 'connections are not available on this server');
    return this.o.connections;
  }

  /** Run a task in the background, after any run of it that is still going. */
  kick(key: string): Promise<unknown> {
    return this.runs.kick(key);
  }

  /** Wait until no background run is going (tests, shutdown). */
  async idle(): Promise<void> {
    await this.runs.idle();
  }

  private who(req: http.IncomingMessage): Who | undefined {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer dopd_')) {
      // a device session is a person's: the person must still sign in with a code here, with the roles they have now
      const s = this.o.devices?.verify(auth.slice(7).trim());
      const u = s && this.o.users?.list().find((x) => x.name === s.name);
      return s && u ? { name: u.name, roles: u.roles, via: 'device', code: true, device: s.id } : undefined;
    }
    if (auth?.startsWith('Bearer ')) {
      const w = this.o.tokens.verify(auth.slice(7).trim());
      return w ? { ...w, via: 'bearer' } : undefined;
    }
    if (this.o.noAuth) {
      if (!localHost(req.headers.host)) throw new HttpError(403, 'without sign-in the API answers only to http://localhost or http://127.0.0.1');
      // the Host header is the caller's word; the socket is not (a worker on a shared network could send any Host)
      const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.)/, '');
      if (!/^(127\.|::1$)/.test(peer) && !this.o.noAuth.peers?.includes(peer)) throw new HttpError(403, 'without sign-in the API answers only to connections from this machine');
      return { name: this.o.noAuth.name, roles: this.o.noAuth.roles, via: 'cookie' };
    }
    const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
    const s = sid ? this.sessions.byId.get(sid) : undefined;
    if (!s || s.until < this.now()) { if (sid) this.sessions.byId.delete(sid); return undefined; }
    const here = s.who.get(this.o.workspace);
    if (!here) return undefined;
    // the person or token must still exist, with the roles they have now (security review 0.1, M3)
    if (here.th) {
      const t = this.o.tokens.byHash(here.th);
      if (!t) { s.who.delete(this.o.workspace); return undefined; }
      return { name: t.name, roles: t.roles, via: 'cookie' };
    }
    if (here.code && this.o.users) {
      const u = this.o.users.list().find((x) => x.name === here.name);
      if (!u) { s.who.delete(this.o.workspace); return undefined; }
      return { name: u.name, roles: u.roles, via: 'cookie', code: true };
    }
    return { name: here.name, roles: here.roles, via: 'cookie', ...(here.code ? { code: true } : {}) };
  }

  /** Solo owner mode in this profile now (DOP_SOLO_OWNER and the people who sign in with a code). */
  solo(): SoloState {
    return soloState(this.o.soloOwner, this.o.users?.list().map((u) => u.name) ?? [], { noAuth: !!this.o.noAuth });
  }

  /** The two-person rule of this profile now: the Policy's approvals.twoPerson, else DOP_TWO_PERSON, else on. */
  twoPerson(): TwoPersonRule {
    return twoPersonRule((this.policySpec() as { approvals?: { twoPerson?: boolean } } | undefined)?.approvals?.twoPerson, this.o.twoPerson);
  }

  /**
   * May this caller approve anything, their own change too, whoever the approvers are: the two-person rule is off and
   * the caller is a person signed in to the dashboard with a code. Never a token (also not a dashboard session opened
   * with one), never a seat (mcp:, hyperhands:), never without sign-in.
   */
  private anyoneOf(who: Who): boolean {
    if (this.twoPerson().on || this.o.noAuth) return false;
    if ((who.via !== 'cookie' && who.via !== 'device') || !who.code) return false;
    return !isSeat(who.name) && !who.roles.some(isSeat);
  }

  /**
   * Signed in to the dashboard with a token while the same name signs in with a one-time code too, and the two-person
   * rule is off: a code (POST /api/session) makes this browser that person, who then approves. Tokens never approve as a person.
   */
  private stepUp(who: Who): boolean {
    if (this.twoPerson().on || this.o.noAuth || this.anyoneOf(who) || who.via !== 'cookie' || who.code) return false;
    if (isSeat(who.name) || who.roles.some(isSeat)) return false;
    return !!this.o.users?.list().some((u) => u.name === who.name);
  }

  /** Who looks at a command card (chat.ts cardApproval). */
  private cardViewer(who: Who): Omit<CardViewer, 'twoPerson'> {
    const solo = this.solo();
    return { by: who.name, roles: who.roles, anyone: this.anyoneOf(who), soloYou: solo.on && who.name === solo.owner && who.via !== 'bearer' && !!who.code && !this.o.noAuth, stepUp: this.stepUp(who) };
  }

  /** A self-approval asked for in the body ({ solo: true, confirm }), or undefined for a usual approval. */
  private soloOf(who: Who, b: Record<string, unknown>): SoloApproval | undefined {
    if (b.solo === undefined || b.solo === false) return undefined;
    if (b.solo !== true) throw new HttpError(400, 'solo is true or absent');
    let via: SoloApproval['via'] = this.o.noAuth ? 'none' : who.via === 'cookie' && who.code ? 'code' : 'token';
    if (who.via === 'device') {
      // a terminal stays signed in for days: its own approval needs the person's fresh one-time code too
      if (typeof b.totp !== 'string' || !b.totp.trim()) throw new HttpError(403, 'a self-approval from a terminal needs a fresh one-time code (totp) as well as the typed name');
      const r = this.o.users?.verify(who.name, b.totp);
      if (!r?.ok) {
        this.o.store.audit({ actor: who.name, kind: 'api.signin.refused', data: { why: r?.why ?? 'no-users', device: who.device ?? null, for: 'self-approval' } });
        throw new HttpError(403, r?.why === 'reused' ? 'this code was used already; wait for the next one' : r?.why === 'locked' ? 'too many wrong codes; wait ten minutes' : 'wrong one-time code');
      }
      via = 'code';
    }
    return { state: this.solo(), via, ...(typeof b.confirm === 'string' ? { confirm: b.confirm } : {}) };
  }

  private async body(req: http.IncomingMessage, max = 64 * 1024): Promise<Record<string, unknown>> {
    const parts: Buffer[] = [];
    let n = 0;
    if (Number(req.headers['content-length'] ?? 0) > max) throw new HttpError(413, 'body too large');
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > max) throw new HttpError(413, 'body too large');
      parts.push(c as Buffer);
    }
    if (!n) return {};
    try {
      const v = JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      return v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'the body must be a JSON object'); }
  }

  private task(key: string) {
    const t = this.o.store.getTask(key);
    if (!t || t.workspace !== this.o.workspace) throw new HttpError(404, `task ${key} not found`);
    return t;
  }

  /** One task with everything the task view shows. */
  taskView(key: string) {
    const { store } = this.o;
    const task = this.task(key);
    const plan = store.getPlan(key);
    const steps = store.getSteps(key, plan?.version);
    return {
      task, plan: plan ?? null, steps,
      eta: this.estimates().view(task),
      approvals: plan ? plan.steps.map((s) => store.getApproval(key, s.id, plan.version)).filter(Boolean) : [],
      watches: store.listWatches({ task: key }),
      spent: store.spent(key).task,
      usage: usageView(store, { from: 0, task: key }),
      outbox: store.listOutbox({ task: key }).filter((d) => d.workspace === this.o.workspace).map((d) => this.outboxView(d)),
      comments: [...new Map(store.auditOf(['ticket.comment'], { task: key }).map((r) => [(r.data as { id: string }).id, r.data])).values()],
      errors: this.o.operator.errors(key),
      // which playbooks triage was offered, and why the others were left out (the newest triage)
      offered: (store.auditOf(['triage.offered'], { task: key }).at(-1)?.data as { text?: string } | undefined)?.text ?? null,
      // which Service it is about (a person may change it) and what each model call was given (SPEC §5.6)
      service: this.o.knowledge ? this.o.knowledge.taskService(key) : null,
      context: store.auditOf(['step.context'], { task: key }).map((r) => ({ at: r.at, ...(r.data as object) })),
      audit: this.auditByTask().rows(key, 50),
      // numbers measured in the team's monitoring for this task, before and after its change (SPEC §5.10.15)
      evidence: store.auditOf(['evidence.before', 'evidence.look', 'evidence.after', 'evidence.skipped'], { task: key }).map((r) => ({ phase: r.kind.slice(9), ...(r.data as object), recordedAt: r.at })),
      // what dop asked the requester, unanswered (Clarifying), and the access it could not get: the job's chat shows both
      asked: task.state === 'Clarifying' ? this.taskAsked(key) : null,
      access: task.state === 'Done' ? [] : this.taskAccess(key),
    };
  }

  // ---------------------------------------------------------------- knowledge (SPEC §5.6)
  private kv(): KnowledgeView {
    if (!this.o.knowledge) throw new HttpError(404, 'this install keeps no knowledge');
    return this.o.knowledge;
  }
  private async knowing<T>(fn: () => T | Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { throw e instanceof KnowledgeError || e instanceof SuggestError ? new HttpError(e.status, e.message) : e; }
  }
  private vacuumOf(): Vacuum {
    if (!this.o.vacuum) throw new HttpError(404, 'the knowledge vacuum is not set up in this install');
    return this.o.vacuum;
  }
  private reviewer(): Reviewer {
    if (!this.o.reviewer) throw new HttpError(404, 'review help is not set up in this install');
    return this.o.reviewer;
  }
  private quickOf(): QuickReview {
    if (!this.o.quick) throw new HttpError(404, 'quick answers are not set up in this install');
    return this.o.quick;
  }
  private autoOf(): AutoApply {
    if (!this.o.autoApply) throw new HttpError(404, 'accept all is not set up in this install');
    return this.o.autoApply;
  }
  private arbiterOf(): Arbiter {
    if (!this.o.arbiter) throw new HttpError(404, 'the arbiter is not set up in this install');
    return this.o.arbiter;
  }
  /** The knowledge arbiter as an agent on the shelf: built in, read-only, its model and its budget an item. */
  private arbiterEntry() {
    const v = this.arbiterOf().view();
    return {
      kind: 'Agent', name: ARBITER_AGENT, workspace: null, file: '(built in)', builtin: true, errors: [] as string[],
      annotations: { 'dop.hypersurgery.dev/title': 'Knowledge arbiter' },
      spec: {
        role: 'arbiter', model: v.model, instructions: '(built in) the third opinion when the second opinion disagrees with a knowledge decision: decision, second opinion or unsure, with a reason and how sure; it never applies anything itself',
        tools: [{ server: 'knowledge', allow: ['search_facts', 'node_facts', 'evidence', 'task_refs'] }],
        limits: { budgetUsd: v.perItemUsd },
      },
    };
  }
  private secondOf(): SecondOpinion {
    if (!this.o.second) throw new HttpError(404, 'the second opinion is not set up in this install');
    return this.o.second;
  }
  private suggester(): FactSuggester {
    if (!this.o.suggester) throw new HttpError(404, 'suggestions with AI are not set up in this install');
    return this.o.suggester;
  }
  private learner(): Learner {
    if (!this.o.learner) throw new HttpError(404, 'the learn step is not set up in this install');
    return this.o.learner;
  }
  private knowledgeGet(p: string, url: URL, who?: Who): unknown {
    const k = this.kv();
    if (p === '/api/knowledge/learned' && url.searchParams.has('task')) {
      const task = url.searchParams.get('task');
      if (!task || !isTaskKey(task)) throw new HttpError(400, 'task is a task key');
      return this.learner().forTask(task);
    }
    if (p === '/api/knowledge/learned') {
      const days = Number(url.searchParams.get('days') ?? '7');
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, 'days is 1 to 90');
      return this.learner().view(days);
    }
    if (p === '/api/knowledge/learn') return this.learner().state();
    if (p === '/api/knowledge/review') return this.reviewer().view();
    if (p === '/api/knowledge/quick') return this.quickOf().view();
    if (p === '/api/knowledge/quick/recommended') return this.autoOf().view();
    if (p === '/api/knowledge/quick/second') return this.secondOf().view();
    if (p === '/api/knowledge/quick/arbiter') return this.arbiterOf().view();
    if (p === '/api/knowledge/vacuum') return this.vacuumOf().view();
    const lh = /^\/api\/knowledge\/learned\/(\d+)\/history$/.exec(p);
    if (lh) return this.learner().history(Number(lh[1]));
    const q = (n: string) => url.searchParams.get(n) || undefined;
    if (p === '/api/knowledge') return k.view();
    // knowledge gaps (SPEC §5.6.13): what tasks asked people, per node
    if (p === '/api/knowledge/gaps') return this.o.operator.gaps();
    if (p === '/api/knowledge/doc-sites') return this.docSites();
    if (p === '/api/knowledge/waiting') return { proposed: k.waiting() };
    if (p === '/api/knowledge/map') return k.map();
    if (p === '/api/knowledge/proposals') return k.proposals();
    if (p === '/api/knowledge/suggestions') return k.suggestions();
    if (p === '/api/knowledge/suggest') return this.suggester().state();
    if (p === '/api/knowledge/context') {
      const days = Number(q('days') ?? '7');
      if (![1, 7, 30].includes(days)) throw new HttpError(400, 'days is 1, 7 or 30');
      return k.breakdown(days);
    }
    if (p === '/api/knowledge/chunks') {
      const service = q('service');
      if (!service) throw new HttpError(400, 'service is needed');
      return k.chunks({ service, ...(q('repo') ? { repo: q('repo')! } : {}), ...(q('path') ? { path: q('path')! } : {}), offset: Number(q('offset') ?? '0') || 0 });
    }
    if (p === '/api/knowledge/preview') {
      const task = q('task');
      if (!task || !isTaskKey(task)) throw new HttpError(400, 'task is a task key');
      return k.preview(task);
    }
    if (p === '/api/knowledge/task-service') {
      const task = q('task');
      if (!task || !isTaskKey(task)) throw new HttpError(400, 'task is a task key');
      return k.taskService(task);
    }
    // one entity of the tree with ALL its facts (SPEC §5.6.11): /api/knowledge/node/<kind>/<name or node id>
    const nd = /^\/api\/knowledge\/node\/([a-z]+)\/(.+)$/.exec(p);
    if (nd) return this.knowledgeNode(k, nd[1]!, decodeURIComponent(nd[2]!), url, who);
    const sv = /^\/api\/knowledge\/services\/([a-z0-9-]+)$/.exec(p);
    if (sv) return k.service(sv[1]!);
    const fh = /^\/api\/knowledge\/facts\/(\d+)\/history$/.exec(p);
    if (fh) return k.history(Number(fh[1]));
    throw new HttpError(404, 'not found');
  }
  private knowledgeNode(k: KnowledgeView, kind: string, id: string, url: URL, who?: Who) {
    const q = (n: string) => url.searchParams.get(n) ?? undefined;
    const filter = q('filter') ?? 'all';
    if (!(FACT_FILTERS as readonly string[]).includes(filter)) throw new HttpError(400, `filter is one of ${FACT_FILTERS.join(', ')}`);
    const group = q('group');
    if (group && !FACT_GROUPS.some((g) => g[0] === group)) throw new HttpError(400, `group is one of ${FACT_GROUPS.map((g) => g[0]).join(', ')}`);
    const num = (n: string, d: number) => { const v = Number(q(n) ?? d); if (!Number.isInteger(v) || v < 0) throw new HttpError(400, `${n} is a whole number`); return v; };
    const v = k.node(kind, id, { below: q('below') === '1' || q('below') === 'true', ...(q('q') ? { q: q('q')!.slice(0, 200) } : {}), filter: filter as FactFilter, ...(group ? { group: group as FactGroup } : {}),
      ...(q('env') ? { env: q('env')! } : {}), offset: num('offset', 0), limit: Math.min(200, Math.max(1, num('limit', 50))) });
    // its open findings: those whose service is in its subtree, or that name it (a host, a cluster); muted ones left out
    const tree = k.tree();
    const svc = new Set(v.services);
    const name = v.entity.name.toLowerCase();
    const named = (f: Finding) => !['company', 'department', 'team'].includes(v.entity.kind) && name.length > 2 && new RegExp(`(^|[^a-z0-9-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9-])`, 'i').test(`${f.title} ${JSON.stringify(f.data ?? {})}`);
    const findings = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => !this.mutes.active(f))
      .filter((f) => { const s = findingService(tree, f).service; return (s && svc.has(s)) || named(f); }).slice(0, 30).map((f) => this.findingView(f));
    // the questions this person asked about it (their conversation about the node), for "Earlier questions about this"
    const chat = who && this.o.chat && this.o.knowledgeChat ? this.o.store.chatAbout(this.o.workspace, who.name, `node:${v.entity.id}`) : undefined;
    const earlier = chat && who ? this.o.knowledgeChat!.earlier(who.name, chat) : [];
    return { ...v, findings, counts: { ...v.counts, findings: findings.length }, chat: { on: !!(this.o.chat && this.o.knowledgeChat), id: chat ?? null, earlier }, gaps: gapsOfNode(this.o.operator.gaps(), v.entity.id) };
  }

  /** Settings → Knowledge → Allowed doc sites: the Policy's list in force, the starter list, a change that waits. */
  private docSites() {
    const tk = taskKnowledge(this.catalogue, this.o.workspace);
    const pol = this.policyEntry();
    const pending = this.o.settings && pol ? this.o.settings.proposals({ open: false }).filter((x) => x.kind === 'Policy' && x.name === pol.name) : [];
    return { sites: tk.docSites, starter: STARTER_DOC_SITES, policy: pol?.name ?? null, limits: { fetchCalls: tk.fetchCalls, fetchChars: tk.fetchChars, searchCalls: tk.searchCalls, askCalls: tk.askCalls },
      pending: pending.map((x) => ({ id: x.id, by: x.by, at: x.at, why: x.why })) };
  }
  /** A new list of doc sites is a Policy change: W1, so it waits for a second person (proposed here, never approved). */
  private proposeDocSites(by: string, b: Record<string, unknown>) {
    if (!this.o.settings) throw new HttpError(409, 'this install keeps no settings history: change the Policy file');
    const raw = Array.isArray(b.sites) ? b.sites : undefined;
    if (!raw || raw.length > 100 || raw.some((x) => typeof x !== 'string')) throw new HttpError(400, 'sites is a list of up to 100 doc sites');
    const re = new RegExp(DOC_SITE);
    const sites = [...new Set((raw as string[]).map((x) => x.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/+$/, '')).filter(Boolean))];
    const bad = sites.filter((x) => !re.test(x));
    if (bad.length) throw new HttpError(400, `not a doc site (a host, optionally with a path, e.g. cloud.google.com/docs): ${bad.slice(0, 5).join(', ')}`);
    const e = this.policyEntry();
    if (!e) throw new HttpError(409, 'this profile has no Policy in force');
    const doc = structuredClone(this.o.settings.resource('Policy', e.name, e.workspace ?? undefined).doc) as { spec: { knowledge?: { docSites?: string[] } } } | null;
    if (!doc) throw new HttpError(409, 'the Policy cannot be read');
    doc.spec.knowledge = { ...(doc.spec.knowledge ?? {}), docSites: sites };
    if (!sites.length) delete doc.spec.knowledge.docSites;
    if (!Object.keys(doc.spec.knowledge).length) delete doc.spec.knowledge;
    const why = typeof b.why === 'string' && b.why.trim() ? b.why.trim().slice(0, 300) : `allowed doc sites: ${sites.join(', ') || 'none'}`;
    try { return this.o.settings.save({ doc: doc as unknown as Record<string, unknown>, shared: !e.workspace }, by, why); } catch (err) { throw new HttpError(409, (err as Error).message); }
  }
  private async knowledgePost(p: string, b: Record<string, unknown>, by: string): Promise<unknown> {
    const k = this.kv();
    const str = (n: string) => (typeof b[n] === 'string' && (b[n] as string).trim() ? (b[n] as string).trim() : undefined);
    const ts = /^\/api\/tasks\/([^/]+)\/service$/.exec(p);
    if (ts) {
      const key = taskKeyIn(ts[1]!);
      if (!key) throw new HttpError(404, 'not found');
      return k.setTaskService(by, key, str('service') ?? null);
    }
    if (p === '/api/knowledge/doc-sites') return this.proposeDocSites(by, b);
    if (p === '/api/knowledge/facts') {
      const task = str('task');
      return k.add(by, { ...(str('node') ? { node: str('node')! } : {}), text: str('text') ?? '', ...(b.always === true ? { always: true } : {}), ...(typeof b.expires === 'number' ? { expires: b.expires } : {}), ...(task && isTaskKey(task) ? { task } : {}), ...(str('topic') ? { topic: str('topic')! } : {}) });
    }
    // Suggest with AI: a run for Fill all, one fact at a time (progress, cancel); nothing is saved or confirmed here
    if (p === '/api/knowledge/vacuum/run') return this.vacuumOf().start(by, typeof b.dry === 'boolean' ? { dry: b.dry } : {});
    if (p === '/api/knowledge/vacuum/undo') return this.vacuumOf().undo(by, { ...(str('run') ? { run: str('run')! } : {}), ...(Number.isInteger(b.combine) ? { combine: b.combine as number } : {}) });
    if (p === '/api/knowledge/quick/prepare') return this.quickOf().prepare(by);
    if (p === '/api/knowledge/quick/answer') return this.o.autoApply ? this.o.autoApply.answer(by, b) : this.quickOf().answer(by, b);
    // accept all recommended, its undo, the standing policy, the second opinion (SPEC §5.6.9, §5.6.10): a person only
    if (p === '/api/knowledge/quick/accept-all') return this.autoOf().acceptAll(by, b);
    if (p === '/api/knowledge/quick/undo') return this.autoOf().undo(by, b);
    if (p === '/api/knowledge/quick/policy') return this.autoOf().setPolicy(by, b);
    if (p === '/api/knowledge/quick/second/check') return this.secondOf().start(by, Number.isInteger(b.days) && (b.days as number) >= 1 && (b.days as number) <= 7 ? { days: b.days as number } : {});
    if (p === '/api/knowledge/quick/second/act') return this.secondOf().act(by, b);
    if (p === '/api/knowledge/quick/second/recheck') return this.secondOf().recheck(by, b);
    // the arbiter: one disagreement now, or all that wait in the background; it never applies anything itself
    if (p === '/api/knowledge/quick/arbiter/ask') return this.arbiterOf().ask(by, b);
    if (p === '/api/knowledge/quick/arbiter/run') return this.arbiterOf().start(by);
    if (p === '/api/knowledge/review/fill') return this.reviewer().fill(by, b.refs);
    if (p === '/api/knowledge/review/bulk') return this.reviewer().bulk(by, b);
    if (p === '/api/knowledge/review/group') return this.reviewer().resolve(by, b);
    const rv = /^\/api\/knowledge\/review\/([FL]\d{1,9})(\/draft)?$/.exec(p);
    if (rv) return rv[2] ? await this.reviewer().draft(by, rv[1]!) : this.reviewer().decide(by, rv[1]!, b);
    const ru = /^\/api\/knowledge\/combines\/(\d{1,9})\/undo$/.exec(p);
    if (ru) return this.reviewer().undo(by, Number(ru[1]));
    if (p === '/api/knowledge/suggest') return this.suggester().start(by, b.ids);
    const sc = /^\/api\/knowledge\/suggest\/([0-9a-f-]{36})\/cancel$/.exec(p);
    if (sc) return this.suggester().cancel(by, sc[1]!);
    const sf = /^\/api\/knowledge\/facts\/(\d+)\/suggest$/.exec(p);
    if (sf) return await this.suggester().suggest(by, Number(sf[1]), str('run'));
    // Fill all: every filled starter fact saved and confirmed by this person; the empty ones are skipped
    if (p === '/api/knowledge/facts/fill') return k.fillMany(by, b.items);
    const fa = /^\/api\/knowledge\/facts\/(\d+)$/.exec(p);
    if (fa && b.action === 'fill') return k.fill(by, Number(fa[1]), { answers: b.answers, text: b.text });
    if (fa) return k.act(by, Number(fa[1]), { ...(str('action') ? { action: str('action')! } : {}), ...(typeof b.text === 'string' ? { text: b.text } : {}), ...(str('node') ? { node: str('node')! } : {}), ...(typeof b.always === 'boolean' ? { always: b.always } : {}), ...(typeof b.expires === 'number' || b.expires === null ? { expires: b.expires as number | null } : {}), ...(str('service') ? { service: str('service')! } : {}), ...(str('task') && isTaskKey(str('task')!) ? { task: str('task')! } : {}) });
    // the learn step: a person decides on a learned node or edge; a backfill over finished work (within the budget)
    const ld = /^\/api\/knowledge\/learned\/(\d+)$/.exec(p);
    if (ld) return this.learner().decide(by, Number(ld[1]), b);
    if (p === '/api/knowledge/learn') {
      const day = Math.floor(this.now() / 86_400_000) * 86_400_000;
      const since = typeof b.since === 'number' && Number.isFinite(b.since) && b.since >= 0 ? b.since : day;
      const limit = typeof b.limit === 'number' && Number.isInteger(b.limit) ? b.limit : 20;
      if (limit < 1 || limit > 100) throw new HttpError(400, 'limit is 1 to 100');
      const kinds = Array.isArray(b.kinds) ? b.kinds.filter((x): x is 'task' | 'chat' | 'work' => x === 'task' || x === 'chat' || x === 'work') : undefined;
      return await this.learner().backfill(by, { since, limit, ...(kinds?.length ? { kinds } : {}), dry: b.dry === true, again: b.again === true });
    }
    if (p === '/api/knowledge/sync') {
      this.o.store.audit({ actor: by, kind: 'knowledge.sync', data: { service: str('service') ?? null } });
      return k.sync(str('service'));
    }
    throw new HttpError(404, 'not found');
  }

  private auditIndex?: AuditTaskIndex;
  /** Each task's audit rows by seq, kept from the tail (the task page shows the newest 50). */
  private auditByTask(): AuditTaskIndex { if (this.auditIndex?.store !== this.o.store) this.auditIndex = new AuditTaskIndex(this.o.store); return this.auditIndex; }

  /** What needs a person: steps to approve, blocked tasks with their cause, Slack asks, answers sent automatically. */
  inbox() {
    const { store } = this.o;
    const tasks = store.listTasks({ workspace: this.o.workspace });
    // only the kinds read here, and a blocked task's own rows by the task index: never the whole chain
    const last = new Map(auditKinds(store).of(['task.state']).filter((r) => r.task).map((r) => [r.task, r.at]));
    const movedAt = (key: string) => last.get(key) ?? null;
    const approvals = tasks.filter((t) => t.state === 'AwaitingApproval').map((t) => {
      const plan = store.getPlan(t.key);
      const step = plan ? store.getSteps(t.key, plan.version).find((s) => s.state === 'awaiting-approval') : undefined;
      const ps = plan?.steps.find((s) => s.id === step?.step);
      // a cluster change shows exactly what changes, before → after, in its own environment
      const change = ps?.change ? { diff: ps.change.diff, object: `${ps.change.kind} ${ps.change.namespace}/${ps.change.name}`, action: ps.change.action } : undefined;
      const fourEyes = step ? this.o.operator.approvalRule(t.key, step.step)?.fourEyes ?? false : false;
      return { task: t.key, title: t.title, step: step?.step, tier: ps?.tier, does: change ? undefined : ps?.do, env: ps?.change?.env ?? t.env, requester: t.requester, fourEyes, since: movedAt(t.key), ...(change ? { change } : {}) };
    });
    const blocked = tasks.filter((t) => t.state === 'Blocked').map((t) => {
      const mine = store.auditOf(['task.state', 'step.diagnosis', 'step.blocked', 'step.core-run.refused'], { task: t.key });
      const moved = [...mine].reverse().find((r) => r.kind === 'task.state');
      const why = String((moved?.data as { reason?: string } | undefined)?.reason ?? 'blocked');
      // a task that waits for a source is not an error: it continues when the source is on again
      const off = /^source (\S+) is off/.exec(why);
      if (off) return { task: t.key, title: t.title, since: movedAt(t.key), reason: why, source: off[1], retry: false };
      const last = [...mine].reverse().find((r) => r.kind === 'step.diagnosis');
      // the diagnosis of this block: written right before the move to Blocked, after the move before it
      const before = [...mine].reverse().find((r) => r.kind === 'task.state' && r.seq < (moved?.seq ?? 0));
      const d = last && last.seq > (before?.seq ?? 0) ? last.data as { step: string; cause: string; system: string; fix: string } : undefined;
      if (d) return { task: t.key, title: t.title, since: movedAt(t.key), step: d.step, cause: d.cause, system: d.system, fix: d.fix, retry: true };
      // a step that ended blocked or failed (its outcome, the agent's or core's): its reason, and Retry after the fix
      const ended = [...mine].reverse().find((r) => r.kind === 'step.blocked');
      const b = ended && ended.seq > (before?.seq ?? 0) ? ended.data as { step: string; outcome: string; reason: string } : undefined;
      if (b) return { task: t.key, title: t.title, since: movedAt(t.key), step: b.step, reason: why, outcome: b.outcome, retry: true };
      // a step core applies whose saved plan is gone or changed: Plan again, then a new approval
      const refused = [...mine].reverse().find((r) => r.kind === 'step.core-run.refused');
      const rp = refused && refused.seq > (before?.seq ?? 0) ? refused.data as { step: string; reason: string; replan?: string } : undefined;
      if (rp?.replan) return { task: t.key, title: t.title, since: movedAt(t.key), step: rp.step, reason: why, replan: rp.replan, retry: false };
      return { task: t.key, title: t.title, since: movedAt(t.key), reason: why, retry: false };
    });
    const weekAgo = this.now() - 7 * 86_400_000;
    // asks belong to the Slack intake: while every Slack intake is off they leave the inbox
    const cat = this.catalogue;
    const slack = cat.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Intake' && (e.resource?.spec as { type?: string }).type === 'slack');
    const slackOff = slack.length > 0 && slack.every((e) => cat.isOff(e));
    const asks = slackOff ? [] : store.listAsks({ workspace: this.o.workspace, status: 'open' });
    const answered = store.listAsks({ workspace: this.o.workspace, status: 'replied' }).filter((a) => a.reply?.auto && a.updated >= weekAgo);
    // messages waiting for a person's Send (SPEC §7.2), the oldest first
    // an issue of the chat that waits for an approver shows as its card, not as a message to send
    const issues = this.o.chatIssues?.pending() ?? [];
    const waiting = new Set(issues.map((c) => c.outbox));
    const outbox = store.listOutbox({ workspace: this.o.workspace, status: 'draft' }).filter((d) => !waiting.has(d.id)).map((d) => this.outboxView(d));
    // Ward's findings that are new or changed since a person marked them seen, by rank (SPEC §5.11.2)
    const sec = this.securityInbox();
    return { approvals, sshCommands: this.o.chat?.sshPending() ?? [], sql: this.o.db?.pending() ?? [], issues, security: sec.items, securityMore: sec.more, securityMuted: sec.muted, blocked, asks, outbox, answeredAutomatically: answered, config: this.o.settings?.proposals({ open: !this.twoPerson().on }) ?? [], profiles: (this.o.profiles?.waiting(this.o.workspace) ?? 0) + (this.o.transfer?.requests({ open: true }).length ?? 0), killed: store.isDenied([`workspace:${this.o.workspace}`]) ?? null };
  }

  /** Open Ward findings new or changed since seen: critical first, then by Ward's rank; at most 20 shown. */
  private securityInbox(): { items: unknown[]; more: number; muted: unknown[] } { return this.viewing(() => this.securityInboxIn()); }
  private securityInboxIn(): { items: unknown[]; more: number; muted: unknown[] } {
    const ward = new Set(this.fwSources('ward'));
    if (!ward.size) return { items: [], more: 0, muted: [] };
    const order = ['critical', 'high', 'medium'];
    const all = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' })
      .filter((f) => f.kind === 'source' && ward.has(String(f.data.source)) && typeof f.data.ward === 'string' && unseen(f) && !this.mutes.active(f))
      .sort((a, b) => order.indexOf(String(a.data.level)) - order.indexOf(String(b.data.level)) || Number(a.data.rank || 1e9) - Number(b.data.rank || 1e9) || a.id - b.id);
    const items = all.slice(0, 20).map((f) => ({ id: f.id, title: f.title, level: f.data.level, rank: f.data.rank ?? null, priority: f.data.priority ?? null, check: f.data.checkID, subject: f.data.subject,
      cluster: f.data.cluster ?? null, source: f.data.source, proposal: f.proposal, isNew: typeof f.data.seenAt !== 'number' && Number(f.data.changedAt) - f.first < 60_000, changedAt: f.data.changedAt, task: typeof f.data.task === 'string' ? f.data.task : null,
      canTask: (f.data.level === 'critical' || f.data.level === 'high') && typeof f.data.task !== 'string', key: f.key, severity: findingSeverity(f), ...this.cardExtras(f) }));
    return { items, more: Math.max(0, all.length - items.length), muted: this.mutedView((f) => f.kind === 'source' && ward.has(String(f.data.source)) && typeof f.data.ward === 'string') };
  }

  /** A draft as the dashboard shows it: where it goes, why Send is off now (dry-run, not connected), the task's title. */
  private outboxView(d: OutboxDraft) {
    const t = d.task ? this.o.store.getTask(d.task) : undefined;
    const { ids: _ids, link: _link, ...facts } = d.facts;
    return { ...d, facts, auto: this.outbox.isAuto(d.kind), ...(t ? { title: t.title } : {}), blocked: this.outbox.blockedWhy(d) ?? null };
  }

  /** The profiles of this server, shared by all of them: profiles join and leave while it runs (Settings → Profiles). */
  private group: { list: ApiServer[] } = { list: [this] };
  private profiles(): ApiServer[] { return [this, ...this.group.list.filter((x) => x !== this)]; }
  get workspace(): string { return this.o.workspace; }

  /** One address for several profiles: `/w/<name>/…` is that profile, anything else the first one. */
  static together(servers: ApiServer[]): ApiServer {
    const group = { list: [...servers] };
    for (const s of servers) s.group = group;
    return servers[0]!;
  }

  /** A profile made or restored while the server runs: from now on `/w/<name>/` is it. */
  join(server: ApiServer): void {
    if (this.group.list.some((x) => x.o.workspace === server.o.workspace)) throw new Error(`profile ${server.o.workspace} is served already`);
    server.group = this.group;
    this.group.list.push(server);
  }

  /** A profile archived while the server runs: `/w/<name>/` answers 404, its open live streams end. */
  async leave(name: string): Promise<void> {
    const x = this.group.list.find((s) => s.o.workspace === name);
    if (!x) return;
    this.group.list.splice(this.group.list.indexOf(x), 1);
    for (const r of x.streams) r.end();
    x.streams.clear();
    await x.idle();
  }

  /** Everyone signed in to `from` in a browser is signed in to `to` as the same person (a profile just made there). */
  grantSessions(from: string, to: string): void {
    for (const s of this.sessions.byId.values()) {
      const w = s.who.get(from);
      if (w && !s.who.has(to)) s.who.set(to, w);
    }
  }

  /** May this request open that profile: signed in there (also an archived one, by its session or its tokens file)? */
  private mayOpen(req: http.IncomingMessage, name: string): boolean {
    const x = this.profiles().find((s) => s.o.workspace === name);
    if (x) { try { return !!x.who(req); } catch { return false; } }
    if (this.o.noAuth) return true;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return !!this.o.profiles?.opens(name, auth.slice(7).trim());
    const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
    const s = sid ? this.sessions.byId.get(sid) : undefined;
    return !!s && s.until >= this.now() && s.who.has(name);
  }

  private profileAdmin(): ProfileManager {
    if (!this.o.profiles) throw new HttpError(409, 'profiles are managed only by serve');
    return this.o.profiles;
  }

  /** Settings → Profiles: what this person may see (profiles they are signed in to), with counts and what waits. */
  private profilesView(req: http.IncomingMessage, roles: string[], who?: Who) {
    const m = this.profileAdmin();
    const list = m.names().filter((n) => this.mayOpen(req, n)).map((n) => m.info(n)).filter((x): x is NonNullable<typeof x> => !!x);
    const approvers = m.approvers(this.o.workspace);
    return {
      profiles: list.map((x) => ({ ...x, need: this.profiles().find((s) => s.o.workspace === x.name)?.profile().need ?? 0 })),
      // each judged by the rules now: `anyone` grants nothing, so anyone signed in approves it, its author too
      // the two-person rule off: any person approves any of them (anyoneOf), so each shows `anyone`
      requests: m.requests(this.o.workspace).map((r) => { const t = profileTier(r); return { ...r, anyone: t.tier === 'now' || !this.twoPerson().on, because: t.why }; }),
      copyKinds: PROFILE_COPY_KINDS, approvers, mayApprove: !approvers.length || roles.some((r) => approvers.includes(r)) || !!(who && this.anyoneOf(who)),
      pollers: this.o.pollerHub ? 'external' : 'inline',
    };
  }

  private async profileAction(req: http.IncomingMessage, p: string, b: Record<string, unknown>, who: Who, roles: string[]): Promise<unknown> {
    const m = this.profileAdmin();
    const actor = { name: who.name, roles, profile: this.o.workspace };
    const may = (n: string) => this.mayOpen(req, n);
    const why = typeof b.why === 'string' ? b.why : undefined;
    try {
      if (p === '/api/profiles') {
        const input: Record<string, unknown> = { name: b.name, title: b.title };
        for (const k of ['colour', 'description', 'from'] as const) if (b[k] !== undefined && b[k] !== '' && b[k] !== null) input[k] = b[k];
        if (b.copy !== undefined) input.copy = b.copy;
        if (b.template !== undefined) input.template = b.template;
        return m.propose('create', input, actor, may, why);
      }
      if (p === '/api/profiles/plan') {
        // what a profile template would make, before anything is proposed: nothing is saved
        const input: Record<string, unknown> = { name: b.name, title: b.title, template: b.template };
        return m.planTemplate(input, actor);
      }
      const rq = /^\/api\/profiles\/requests\/(\d+)\/(approve|reject)$/.exec(p);
      if (rq) {
        const comment = typeof b.comment === 'string' && b.comment.trim() ? b.comment.trim() : undefined;
        if (rq[2] === 'approve') return await m.approve(Number(rq[1]), actor, comment, this.soloOf(who, b), this.anyoneOf(who));
        if (!comment) throw new HttpError(400, 'a rejection needs a comment');
        m.reject(Number(rq[1]), actor, comment);
        return { id: Number(rq[1]), status: 'rejected' };
      }
      const one = /^\/api\/profiles\/([a-z0-9-]+)(?:\/(archive|restore|delete))?$/.exec(p);
      if (one) {
        const name = one[1]!;
        if (!one[2]) {
          if (!may(name)) throw new HttpError(403, `you are not signed in to ${name}`);
          return m.edit(name, { title: b.title, colour: b.colour, description: b.description }, { ...actor, profile: name });
        }
        if (!may(name)) throw new HttpError(403, `you are not signed in to ${name}`);
        return m.propose(one[2] as 'archive' | 'restore' | 'delete', { name, ...(one[2] === 'delete' ? { confirm: b.confirm } : {}) }, actor, may, why);
      }
      if (p === '/api/config/transfer') {
        const kind = typeof b.kind === 'string' ? b.kind : '';
        const name = typeof b.name === 'string' ? b.name : '';
        const to = typeof b.to === 'string' ? b.to : '';
        if (!kind || !name || !to) throw new HttpError(400, 'kind, name and to');
        if (!may(to)) throw new HttpError(403, `you are not signed in to ${to}: sign in there first`);
        const shared = b.shared === true;
        if (b.mode === 'move') return m.propose('move', { kind, name, ...(shared ? { shared: true } : {}), from: this.o.workspace, to }, actor, may, why);
        if (b.mode !== undefined && b.mode !== 'copy') throw new HttpError(400, 'mode: copy or move');
        return m.copy({ kind, name, shared, to }, actor, why);
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof ProfileError) throw new HttpError(e.status, e.message);
      throw new HttpError(409, (e as Error).message);
    }
    throw new HttpError(404, 'not found');
  }

  private ticketTracker(): Tracker | undefined {
    try { return ticketTracker(this.o.trackers?.() ?? []); } catch { return undefined; }
  }
  private writes(): boolean { return this.o.trackersWrite?.() ?? true; }
  /** Filing a finding's ticket is W0: the Policy's W0 approvers (else W1); nobody listed means anyone signed in. */
  private mayFile(roles: string[]): string | undefined {
    const pol = this.policySpec();
    const list = pol?.approvers?.W0 ?? pol?.approvers?.W1 ?? [];
    return list.length && !roles.some((r) => list.includes(r)) ? `may not file tickets for findings (${list.join(', ')} may)` : undefined;
  }

  /**
   * A dop task for a critical or high Ward finding (W0: a person starts it; the Policy's W0 approvers when set). The task
   * asks for the fix as a pull request to the repository that keeps the manifest; it never changes the cluster itself,
   * and its plan's steps keep their tiers: opening the pull request waits for whoever may approve it.
   */
  private securityTask(f: Finding, by: string, roles: string[]): unknown {
    const lv = String(f.data.level);
    if (lv !== 'critical' && lv !== 'high') throw new HttpError(409, `a task is opened for a critical or high finding; this one is ${lv}`);
    if (typeof f.data.task === 'string') throw new HttpError(409, `task ${f.data.task} was opened for it already`);
    if (f.status !== 'open') throw new HttpError(409, `the finding is ${f.status}`);
    const refused = this.mayFile(roles);
    if (refused) throw new HttpError(403, `${by} ${refused.replace('file tickets for findings', 'open tasks for findings')}`);
    const { store } = this.o;
    const n = 1 + Math.max(0, ...store.listTasks({ workspace: this.o.workspace }).map((t) => Number(/^SEC-(\d+)$/.exec(t.key)?.[1] ?? 0)));
    const key = `SEC-${n}`;
    const ev = Array.isArray(f.data.evidence) ? (f.data.evidence as { path?: string; value?: string }[]).map((e) => `- ${e.path}${e.value ? `: ${e.value}` : ''}`).join('\n') : '';
    const where = f.data.cluster ? `cluster ${f.data.cluster}` : `the cluster dop runs in (${this.o.sources?.ownCluster ?? 'this-cluster'})`;
    const body = [
      `Ward Operator found a ${lv} weakness in ${where} (rank ${f.data.rank ?? '?'}, priority ${f.data.priority ?? '?'}, check ${f.data.checkID}).`,
      '', `Subject: ${f.data.subject}`, `What: ${f.data.message}`, ev ? `Evidence:\n${ev}` : '', `Fix: ${f.proposal}`, '',
      'Propose the fix as a pull request to the repository that keeps this manifest (Helm values, kustomize, plain YAML). Do not apply anything to the cluster: the change reaches it only through that repository after review. If no repository keeps it, say so and stop.',
      `Finding: #${f.id} (source ${f.data.source}).`,
    ].filter((x) => x !== '').join('\n');
    const t = this.o.operator.intake({ key, title: `Security fix: ${String(f.data.checkID)} ${String(f.data.subject)}`.slice(0, 200), body, requester: by }, `source:${String(f.data.source)}`);
    if (!t) throw new HttpError(409, `${key} was taken already; try again`);
    store.upsertFinding({ workspace: f.workspace, kind: f.kind, key: f.key, title: f.title, figure: f.figure, data: { ...f.data, task: key, seenAt: this.now() }, proposal: f.proposal, hours: f.hours });
    store.audit({ actor: by, kind: 'finding.task', task: key, data: { workspace: this.o.workspace, id: f.id, key: f.key, level: lv } });
    void this.kick(key);
    return { task: key, state: t.state };
  }

  // ---------------------------------------------------------------- finding actions (SPEC §5.11.5)
  /** What a card shows besides the finding: its mute and its ticket and task. */
  /**
   * A view over many findings (synchronous, so nothing writes meanwhile): the profile's mutes and finding links read
   * once for it, not once per finding.
   */
  private links?: Map<string, FindingLink>;
  private viewing<T>(fn: () => T): T {
    if (this.links) return fn();
    this.links = new Map(this.o.store.listFindingLinks(this.o.workspace).map((l) => [l.key, l]));
    try { return this.mutes.within(fn); } finally { this.links = undefined; }
  }

  private cardExtras(f: Finding): Record<string, unknown> {
    const m = this.mutes.active(f);
    const l = this.links ? this.links.get(f.key) : this.o.store.getFindingLink(this.o.workspace, f.key);
    return { ...(m ? { muted: muteView(m) } : {}), ...(l || f.ticket ? { link: linkView(this.o.store, l ?? { workspace: f.workspace, key: f.key, by: '', at: f.first }, f) } : {}), ...(isWard(f) ? { ward: true } : {}) };
  }

  /** A finding as the cards show it. */
  private findingView(f: Finding) {
    const metrics = this.o.monitoring?.findingLinks(f) ?? [];
    const svc = this.findingSvc(f);
    return { ...f, severity: findingSeverity(f), ...(this.filer.interrupted(f) ? { interrupted: true } : {}), ...(metrics.length ? { metrics } : {}), ...(svc.service ? { service: svc.service } : {}), fixKind: fixKindOf(f, svc), ...this.cardExtras(f) };
  }
  /** The service a finding is about, for the link to its knowledge page; the tree is built once a second at most. */
  private findingTree?: { at: number; tree: KnowledgeTree };
  private findingSvc(f: Finding): { service?: string; repos: string[] } {
    if (!this.findingTree || this.now() - this.findingTree.at > 1000) this.findingTree = { at: this.now(), tree: this.o.knowledge?.tree() ?? new KnowledgeTree(this.catalogue, this.o.workspace) };
    return findingService(this.findingTree.tree, f);
  }

  /** The open findings of one source as cards (its recommendations), and its muted ones (SPEC §5.11.5). */
  private sourceCards(name: string): { cards: unknown[]; cardsMuted: unknown[] } { return this.viewing(() => this.sourceCardsIn(name)); }
  private sourceCardsIn(name: string): { cards: unknown[]; cardsMuted: unknown[] } {
    const mine = (f: Finding) => (f.kind === 'source' || f.kind === 'alert') && f.data.source === name;
    const open = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => mine(f) && !this.mutes.active(f));
    const filed = this.o.store.listFindings({ workspace: this.o.workspace, status: 'ticketed' }).filter(mine);
    const rank = { high: 0, medium: 1, low: 2 } as const;
    return { cards: [...open, ...filed].map((f) => this.findingView(f)).sort((a, b) => rank[a.severity] - rank[b.severity] || a.id - b.id).slice(0, 100), cardsMuted: this.mutedView(mine) };
  }

  /** Muted findings (any status) and mutes whose finding is gone for now, the newest first. */
  private mutedView(filter?: (f: Finding) => boolean): unknown[] { return this.viewing(() => this.mutedViewIn(filter)); }
  private mutedViewIn(filter?: (f: Finding) => boolean): unknown[] {
    const all = new Map(this.o.store.listFindings({ workspace: this.o.workspace }).map((f) => [f.key, f]));
    const out: unknown[] = [];
    for (const m of this.mutes.list()) {
      if (m.key.startsWith('prod:')) continue; // a production problem's mute is on the bell, not a finding's
      const f = all.get(m.key);
      if (f && filter && !filter(f)) continue;
      if (!f && filter) continue;
      if (f ? !this.mutes.active(f) : m.until !== null && this.now() >= m.until) continue;
      out.push(f ? this.findingView(f) : { key: m.key, title: m.key, gone: true, muted: muteView(m) });
    }
    return out;
  }

  /** An access card (access.ts) for this workspace: its Credentials (own and shared) and stored connections. */
  private accessOf(r: AccessRequest) {
    const ws = this.o.workspace;
    const credentials: AccessCredential[] = this.catalogue.ofKind('Credential').filter((e) => e.resource && (!e.workspace || e.workspace === ws))
      .map((e) => ({ name: e.name, workspace: e.workspace ?? null, spec: (e.resource as Credential).spec }));
    let connections: { name: string; provider: string; public: Record<string, string>; test?: { ok: boolean; at: number; note: string } }[] = [];
    try { connections = this.o.connections ? this.o.connections.list() : []; } catch { connections = []; }
    return accessCard(r, { workspace: ws, credentials, connections });
  }
  private accessing<T>(f: () => T): T {
    try { return f(); } catch (e) { if (e instanceof AccessError) throw new HttpError(e.status, e.message); throw e; }
  }
  /** What a task could not reach (a Credential it could not mint, no connection): an access card each, newest first, one per Credential. */
  private taskAccess(key: string) {
    const ws = this.o.workspace;
    const seen = new Set<string>();
    const out: (AccessCard & { because: { credential: string; error: string; at: number } })[] = [];
    for (const r of this.o.store.auditOf(['cred.failed', 'cred.refused'], { task: key }).reverse()) {
      const name = (r.data as { credential?: string }).credential;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const e = this.catalogue.ofKind('Credential').find((x) => x.name === name && (!x.workspace || x.workspace === ws));
      const req = requestOfCredential(e && e.resource ? { name, workspace: e.workspace ?? null, spec: (e.resource as Credential).spec } : undefined, key);
      if (req) out.push({ ...this.accessOf(req), because: { credential: name, error: String((r.data as { error?: string }).error ?? '').slice(0, 300), at: r.at } });
    }
    return out;
  }
  /** The questions dop asked the requester and nobody answered yet (Clarifying): the newest ask. */
  private taskAsked(key: string): { questions: string[]; at: number } | null {
    const rows = this.o.store.auditOf(['question', 'ticket.comment'], { task: key });
    const last = rows.at(-1);
    if (!last || last.kind !== 'question') return null;
    const q = (last.data as { questions?: unknown }).questions;
    return Array.isArray(q) ? { questions: q.map(String).slice(0, 10), at: last.at } : null;
  }

  /** Only a person acts on a finding: the click is the person's decision. Never an API token, an MCP token, the Hyperhands service. */
  private personOnly(who: Who): void {
    const v = this.viewer(who);
    if (!v.dashboard || isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not act on findings: only a person signed in to the dashboard (or a terminal a person signed in) mutes, files or fixes; an API token or an agent cannot`);
  }

  /** Only a person changes facts from the chat (and talks to it): signed in to the dashboard or a terminal they signed in. */
  private personOnlyFacts(who: Who): void {
    const v = this.viewer(who);
    if (!v.dashboard || isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not change facts from the chat: only a person signed in confirms; an API token, an MCP token or an agent can only read`);
  }

  /** Where a finding's ticket can go: the service it is about, and the Gitea repositories an intake reads (that service's first). */
  private ticketChoices(f: Finding) {
    const tree = this.o.knowledge?.tree() ?? new KnowledgeTree(this.catalogue, this.o.workspace);
    const svc = findingService(tree, f);
    return { ...svc, options: repoOptions(this.o.trackers?.() ?? [], svc.repos) };
  }

  private pickRepo(f: Finding, repo: string | undefined) {
    const c = this.ticketChoices(f);
    // without a choice only the service's own repository: never the first one an intake reads (an alert about a server is no repository's)
    const opt = repo ? c.options.find((o) => o.repo.toLowerCase() === repo.toLowerCase()) : c.options.find((o) => o.suggested);
    if (repo && !opt) throw new HttpError(400, `${repo} is not a repository an intake reads: pick one of ${c.options.map((o) => o.repo).join(', ') || 'none'}`);
    return opt;
  }

  /** Ticket: an issue in the chosen repository with its intake's label, once per finding (SPEC §5.11.5). */
  private async ticketFor(f: Finding, who: Who, roles: string[], repo: string | undefined): Promise<Record<string, unknown>> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const have = store.getFindingLink(ws, f.key);
    if (have?.ticket) return { already: true, link: linkView(store, have, f) };
    if (f.ticket) {
      // filed before (Create ticket, the rule): that ticket is its ticket
      const l = store.setFindingLink(ws, f.key, who.name, { ticket: f.ticket, ...(f.ticketUrl ? { ticketUrl: f.ticketUrl } : {}) });
      return { already: true, link: linkView(store, l, f) };
    }
    const refused = this.mayFile(roles);
    if (refused) throw new HttpError(403, `${who.name} ${refused}`);
    const opt = this.pickRepo(f, repo);
    if (!opt) {
      const c = this.ticketChoices(f);
      if (!c.options.length) throw new HttpError(409, 'no Gitea intake can file it: connect a Gitea intake (Settings → Intakes), or file it by hand with Create ticket');
      throw new HttpError(409, c.repos.length ? `no intake watches ${c.repos.join(', ')}: pick a repository an intake reads (${c.options.map((o) => o.repo).join(', ')})`
        : `no repository is known for it (${c.why}): pick one of ${c.options.map((o) => o.repo).join(', ')}, or use Fix for an ops task`, {}, { noIntake: true, repos: c.repos, options: c.options.map((o) => o.repo) });
    }
    if (f.status !== 'open') throw new HttpError(409, `the finding is ${f.status}`);
    if (this.filer.filing(f.id)) throw new HttpError(409, 'its ticket is being filed right now');
    const draft = findingTicket(f, { by: who.name, repo: opt.repo, ...(findingLink(this.catalogue, ws, f.key) ? { link: findingLink(this.catalogue, ws, f.key)! } : {}) });
    if (!this.writes()) {
      store.audit({ actor: who.name, kind: 'finding.ticket.dry-run', data: { id: f.id, key: f.key, repo: opt.repo, labels: opt.labels, summary: draft.summary } });
      return { dryRun: true, repo: opt.repo, draft, text: `dry-run: nothing was filed. It would be filed in ${opt.repo}${opt.labels.length ? ` with the label ${opt.labels.join(', ')}` : ''}: ${draft.summary}` };
    }
    if (this.filer.interrupted(f)) throw new HttpError(409, `a filing of its ticket started ${new Date(f.filing!.at).toISOString()} and did not finish: look in ${opt.repo}, then record the key with Create ticket`);
    const t = (this.o.trackers?.() ?? []).find((x) => x.source === opt.source);
    const filer = t?.filer?.({ labels: opt.labels });
    if (!filer) throw new HttpError(409, `${opt.repo} cannot file now`);
    const r = await this.filer.file(f, { filer, source: opt.source, draft, actor: who.name, release: 'always', forIntake: true });
    if (!r.ok) {
      if (r.why === 'taken') throw new HttpError(409, r.finding.status === 'open' ? 'its ticket is being filed already' : `the finding is ${r.finding.status}`);
      throw new HttpError(502, `Gitea refused: ${r.error}`);
    }
    const l = store.setFindingLink(ws, f.key, who.name, { ticket: r.ticket, ...(r.url ? { ticketUrl: r.url } : {}), repo: opt.repo, state: 'open', stateAt: this.now() });
    return { ticket: r.ticket, link: linkView(store, l, r.finding) };
  }

  /**
   * Fix: a dop task right away (SPEC §5.11.5). A finding no repository keeps (a server, a cluster, an alert: a full disk)
   * is an ops task in dop: read-only diagnosis, then each change a person approves; never a ticket in some repository.
   * A finding of a service with a repository goes Ticket → intake: its ticket (filed first in the service's repository,
   * when an intake reads it) becomes the intake's task. `ops`: the person asked for an ops task anyway.
   */
  private async fixFor(f: Finding, who: Who, roles: string[], repo: string | undefined, ops = false): Promise<Record<string, unknown>> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const have = store.getFindingLink(ws, f.key);
    if (have?.task && store.getTask(have.task)) return { already: true, task: have.task, link: linkView(store, have, f) };
    const refused = this.mayFile(roles);
    if (refused) throw new HttpError(403, `${who.name} ${refused.replace('file tickets for findings', 'open tasks for findings')}`);
    const c = this.ticketChoices(f);
    let ticket = have?.ticket ?? f.ticket;
    if (ops || (!repo && fixKindOf(f, c) === 'ops')) return this.opsFor(f, who, ticket);
    const trackers = this.o.trackers?.() ?? [];
    const sourceOf = (repoName: string | undefined) => (repoName ? trackers.find((t) => t.repository && t.repository.toLowerCase() === repoName.toLowerCase())?.source : undefined);
    let source = ticket ? sourceOf(have?.repo ?? ticket.split('#')[0]) : undefined;
    // the ticket path: only into a repository an intake reads, the service's own unless the person picked one; with no
    // repository known (a theme, a Ward finding of no service) a task of its own below
    if (!ticket && this.writes() && f.status === 'open' && (repo || c.repos.length)) {
      if (!this.pickRepo(f, repo)) {
        const where = c.repos.join(', ');
        throw new HttpError(409, `no intake watches ${where}${c.service ? ` (the repository of ${c.service})` : ''}: connect a Gitea intake for it, file the ticket in another repository with Ticket, or start an ops task`, {}, { noIntake: true, repos: c.repos, options: c.options.map((o) => o.repo) });
      }
      const r = await this.ticketFor(f, who, roles, repo);
      const l = store.getFindingLink(ws, f.key);
      ticket = l?.ticket;
      source = sourceOf(l?.repo);
      if (!ticket) return r;
    }
    let key: string | undefined;
    if (ticket && source) {
      // the intake's own task for its ticket: the same task the intake would make, made now
      const d = findingTicket(f, { by: who.name, repo: ticket.split('#')[0]! });
      const t = this.o.operator.intake({ key: ticket, title: d.summary, body: d.description, requester: who.name }, source) ?? store.getTask(ticket);
      // undefined: filed with Create ticket or by the rule, so its intake never takes it as work: a task of its own below
      if (t) key = ticket;
    }
    if (!key) {
      key = this.nextKey('FIX');
      const d = fixTask(f);
      const body = ticket ? `${d.body}\nIts ticket: ${ticket} (filed before; its intake does not work it).` : d.body;
      const t = this.o.operator.intake({ key, title: d.title, body, requester: who.name }, f.kind === 'source' ? `source:${String(f.data.source)}` : 'finding');
      if (!t) throw new HttpError(409, `${key} was taken already; try again`);
    }
    const l = store.setFindingLink(ws, f.key, who.name, { task: key });
    store.audit({ actor: who.name, kind: 'finding.fix', task: key, data: { workspace: ws, id: f.id, key: f.key, ...(ticket ? { ticket } : {}) } });
    void this.kick(key);
    return { task: key, kind: 'pr', link: linkView(store, l, f) };
  }

  /** The next free key of a task this profile makes itself: FIX-3, OPS-1, MUTE-2. */
  private nextKey(prefix: string): string {
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    return `${prefix}-${1 + Math.max(0, ...this.o.store.listTasks({ workspace: this.o.workspace }).map((t) => Number(re.exec(t.key)?.[1] ?? 0)))}`;
  }

  /** Fix on a finding no repository keeps: an ops task (OPS-n) in dop, offered only server and cluster playbooks. */
  private opsFor(f: Finding, who: Who, ticket: string | undefined): Record<string, unknown> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const key = this.nextKey('OPS');
    const d = opsTask(f, ticket ? { ticket } : {});
    const t = this.o.operator.intake({ key, title: d.title, body: d.body, requester: who.name }, OPS_SOURCE);
    if (!t) throw new HttpError(409, `${key} was taken already; try again`);
    const l = store.setFindingLink(ws, f.key, who.name, { task: key });
    store.audit({ actor: who.name, kind: 'finding.fix', task: key, data: { workspace: ws, id: f.id, key: f.key, ops: true, ...(ticket ? { ticket } : {}) } });
    void this.kick(key);
    return { task: key, kind: 'ops', link: linkView(store, l, f) };
  }

  /** "Mute in the cluster too" (Ward): a task proposes Ward's ignore annotation as a pull request; never applied here. */
  private clusterMute(f: Finding, who: Who, roles: string[], reason: string): string {
    if (!isWard(f)) throw new HttpError(409, 'only a Ward Operator finding can be muted in the cluster');
    const { store } = this.o;
    const ws = this.o.workspace;
    const have = store.getFindingLink(ws, f.key);
    if (have?.clusterTask && store.getTask(have.clusterTask)) return have.clusterTask;
    const refused = this.mayFile(roles);
    if (refused) throw new HttpError(403, `${who.name} ${refused.replace('file tickets for findings', 'open tasks for findings')}`);
    const key = this.nextKey('MUTE');
    const d = wardIgnoreTask(f, reason, who.name);
    const t = this.o.operator.intake({ key, title: d.title, body: d.body, requester: who.name }, `source:${String(f.data.source)}`);
    if (!t) throw new HttpError(409, `${key} was taken already; try again`);
    store.setFindingLink(ws, f.key, who.name, { clusterTask: key });
    store.audit({ actor: who.name, kind: 'finding.mute.cluster', task: key, data: { workspace: ws, id: f.id, key: f.key, reason } });
    void this.kick(key);
    return key;
  }

  /** One action on one finding. */
  private async findingAct(action: string, f: Finding, who: Who, roles: string[], b: Record<string, unknown>): Promise<Record<string, unknown>> {
    const repo = typeof b.repo === 'string' && b.repo.trim() ? b.repo.trim() : undefined;
    if (action === 'mute') {
      const reason = typeof b.reason === 'string' ? b.reason.trim() : '';
      if (!reason) throw new HttpError(400, 'a mute needs a reason: why it can wait');
      if (reason.length > 200) throw new HttpError(400, 'the reason is at most 200 characters');
      const mode = b.for ?? '7d';
      if (!isMuteFor(mode)) throw new HttpError(400, 'for is 1d, 7d, 30d, changed or forever');
      // the cluster task first: a refusal there leaves the finding as it was
      const clusterTask = b.cluster === true ? this.clusterMute(f, who, roles, reason) : undefined;
      const m = this.mutes.mute(f, reason, mode as MuteFor, who.name);
      return { muted: muteView(m), ...(clusterTask ? { clusterTask } : {}) };
    }
    if (action === 'unmute') {
      if (!this.mutes.unmute(f, who.name)) throw new HttpError(409, 'it is not muted');
      return { unmuted: true };
    }
    if (action === 'ticket') return this.ticketFor(f, who, roles, repo);
    if (action === 'fix') return this.fixFor(f, who, roles, repo, b.ops === true);
    throw new HttpError(400, 'action is mute, unmute, ticket or fix');
  }

  private refreshing = false;
  /** Read the state of the findings' tickets again (at most every 5 minutes each), in the background. */
  private refreshTickets(): void {
    if (this.refreshing) return;
    const trackers = this.o.trackers?.() ?? [];
    const links = this.o.store.listFindingLinks(this.o.workspace).filter((l) => l.ticket && (!l.stateAt || this.now() - l.stateAt >= 5 * 60_000)).slice(0, 10);
    if (!links.length) return;
    this.refreshing = true;
    void (async () => {
      try {
        for (const l of links) {
          const t = trackers.find((x) => x.ticketState && x.repository && (l.repo ?? l.ticket!.split('#')[0])!.toLowerCase() === x.repository.toLowerCase());
          await refreshTicketState(this.o.store, l, t, this.now());
        }
      } finally { this.refreshing = false; }
    })();
  }

  /** The Policy entry of this workspace: its name and where it lives (the workspace's own, or shared). */
  private policyEntry(want?: string): { name: string; workspace: string | undefined; spec: Policy['spec']; active: boolean } | undefined {
    const ws = this.catalogue.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    const activeName = ws?.spec.policy ?? 'default';
    const name = want || activeName;
    const e = this.catalogue.find('Policy', name, this.o.workspace);
    const spec = (e?.resource as Policy | undefined)?.spec;
    return e && spec ? { name, workspace: e.workspace || undefined, spec, active: name === activeName } : undefined;
  }

  /** The ssh ToolServers this workspace sees, by name. */
  private sshServers(): Record<string, ToolServer['spec']> {
    const out: Record<string, ToolServer['spec']> = {};
    for (const e of this.catalogue.ofKind('ToolServer')) {
      if (e.workspace && e.workspace !== this.o.workspace) continue;
      const spec = (this.catalogue.find('ToolServer', e.name, this.o.workspace)?.resource as ToolServer | undefined)?.spec;
      if (spec?.type === 'ssh') out[e.name] = spec;
    }
    return out;
  }

  /**
   * Settings → Permissions and "Allow always…" (SPEC §5.10.17). GET lists the rules with their use; test says what
   * would happen to a command; propose and from-card make a Policy proposal (a Policy change is W1): never in force
   * before a person approves it. Anyone signed in proposes; agents and seats approve nothing anyway.
   */
  private permissionsApi(method: string, p: string, who: Who, b: Record<string, unknown>, query: URLSearchParams): unknown {
    // the rules live in a Policy: this workspace's by default, or the one the Policy page names
    const want = (method === 'GET' ? query.get('policy') : typeof b.policy === 'string' ? b.policy : null) || undefined;
    const pol = this.policyEntry(want);
    if (!pol) throw new HttpError(want ? 404 : 409, want ? `no Policy ${want}` : 'this workspace has no Policy');
    const servers = this.sshServers();
    const hosts = Object.entries(servers).flatMap(([server, s]) => (s.ssh?.hosts ?? []).map((h) => ({ server, name: h.name, user: h.user, env: h.environment ?? (h.production ? 'prod' : null), production: h.production === true })));
    const pending = () => { const x = this.settings().pendingFor('Policy', pol.name, pol.workspace); const v = this.proposalViewer(who); return x ? this.settings().proposal(x.id, { open: v.open, viewer: v }) ?? null : null; };
    if (method === 'GET' && p === '/api/permissions') {
      const hits = permissionHits(this.o.store, this.o.workspace);
      const now = this.now();
      return {
        policy: { name: pol.name, workspace: pol.workspace ?? null, active: pol.active }, twoPerson: this.twoPerson().on,
        rules: (pol.spec.permissions ?? []).map((r) => ruleView(r, hits, pol.name, now)), pending: pending(), hosts, starter: STARTER_PERMISSIONS,
        suggestions: cleanupSuggestions(pol.spec.permissions ?? [], hits, now),
      };
    }
    if (method !== 'POST') throw new HttpError(405, 'GET /api/permissions, POST /api/permissions/test | propose | from-card | cleanup');
    const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : undefined);
    if (p === '/api/permissions/test') {
      const host = str('host') ?? '';
      let argv: string[];
      try { argv = parseArgv(str('command') ?? ''); } catch (e) { return { outcome: 'denied', reason: `${(e as Error).message}: commands are argv, without a shell`, rule: null }; }
      if (!argv.length) throw new HttpError(400, 'command: what to test');
      if (!pol.active) throw new HttpError(409, `Policy ${pol.name} is not this profile's Policy: test on the Policy in force`);
      const r = testCommand({ policy: pol.spec, agent: undefined, servers, ...(str('server') ? { server: str('server')! } : {}), host, argv, twoPerson: this.twoPerson().on });
      return { outcome: r.outcome, reason: r.decision.reason, tier: r.decision.tier ?? null, rule: r.decision.permission ?? null, confirm: r.decision.confirm ?? null, fourEyes: !!r.decision.fourEyes };
    }
    const propose = (spec: Policy['spec'], why: string) => {
      const cur = this.settings().resource('Policy', pol.name, pol.workspace).doc as Record<string, unknown> | null;
      if (!cur) throw new HttpError(409, `Policy ${pol.name} cannot be read`);
      const bad = checkRules(spec.permissions ?? []);
      if (bad.length) throw new HttpError(400, bad.join('; '));
      const r = this.settings().save({ doc: { ...cur, spec }, ...(pol.workspace ? {} : { shared: true }) }, who.name, why);
      return r;
    };
    const taken = (pol.spec.permissions ?? []).map((r) => r.id);
    const stamp = (r: PermissionRule): PermissionRule => {
      if (!r || typeof r !== 'object' || typeof r.command !== 'string') throw new HttpError(400, 'a rule needs a command');
      const id = typeof r.id === 'string' && r.id ? r.id : ruleId(r.command, taken);
      taken.push(id);
      return { ...r, id, by: r.by ?? who.name, at: r.at ?? new Date(this.now()).toISOString() };
    };
    if (p === '/api/permissions/propose') {
      const add = Array.isArray(b.add) ? (b.add as PermissionRule[]).map(stamp) : [];
      const remove = Array.isArray(b.remove) ? (b.remove as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      if (!add.length && !remove.length) throw new HttpError(400, 'add (rules) or remove (rule ids)');
      for (const id of remove) if (!(pol.spec.permissions ?? []).some((r) => r.id === id)) throw new HttpError(404, `no rule ${id}`);
      const r = propose(withRules(pol.spec, { add, remove }), str('why')?.trim() || [add.length ? `permission rules: ${add.map((x) => x.id).join(', ')}` : '', remove.length ? `remove ${remove.join(', ')}` : ''].filter(Boolean).join('; '));
      return { ...r, rules: add.map((x) => x.id), removed: remove };
    }
    if (p === '/api/permissions/cleanup') {
      const picked = Array.isArray(b.ids) ? (b.ids as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      const all = cleanupSuggestions(pol.spec.permissions ?? [], permissionHits(this.o.store, this.o.workspace), this.now());
      const c = cleanupChange(all, picked);
      const add = c.add.map((x) => ({ ...x, by: who.name }));
      const r = propose(withRules(pol.spec, { add, remove: c.remove }), c.why);
      return { ...r, rules: add.map((x) => x.id), removed: c.remove };
    }
    if (p === '/api/permissions/from-card') {
      const card = this.o.chat?.cardById(str('chat') ?? '', str('id') ?? '');
      if (!card) throw new HttpError(404, 'no such command card');
      const choice = { match: str('match') as 'exact' | 'prefix', scope: str('scope') as 'host' | 'env' | 'all', run: str('run') as 'auto' | 'once', ...(b.writes === true ? { writes: true } : {}), ...(b.sameUser === false ? { sameUser: false } : {}), ...(typeof b.expiresDays === 'number' ? { expiresDays: b.expiresDays } : {}) };
      const rule = ruleFromCard(servers[card.server]?.ssh, card, choice, who.name, (pol.spec.permissions ?? []).map((r) => r.id), new Date(this.now()));
      const r = propose(withRules(pol.spec, { add: [rule] }), `Allow always: ${rule.command} (${rule.run === 'auto' ? 'runs at once' : 'asks once per task'}) from the card on ${card.host}`);
      return { ...r, rule };
    }
    throw new HttpError(404, 'not found');
  }

  private policySpec(): Policy['spec'] | undefined {
    const ws = this.catalogue.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    return (this.catalogue.find('Policy', ws?.spec.policy ?? 'default', this.o.workspace)?.resource as Policy | undefined)?.spec;
  }

  private readonly lastReport = new Map<string, number>();

  private reportRefusedAt = 0;

  /** POST /api/skt/report: skt-agent on a plain machine sends its state (SPEC §5.11.2). Nothing goes back to the machine. */
  private async machineReport(req: http.IncomingMessage, method: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST a report');
    const auth = req.headers.authorization ?? '';
    const t = auth.startsWith('Bearer ') ? this.o.machineTokens?.verify(auth.slice(7).trim()) : undefined;
    if (!t) {
      // one audit row a minute at most: unknown callers must not grow the audit (security review 0.1, M6)
      const now = this.now();
      if (now - this.reportRefusedAt >= 60_000) { this.reportRefusedAt = now; this.o.store.audit({ actor: 'api', kind: 'machine.report.refused', data: { why: 'token' } }); }
      throw new HttpError(401, 'unknown machine token');
    }
    const source = t.roles.find((r) => r.startsWith('source:'))?.slice(7) ?? '';
    const node = t.roles.find((r) => r.startsWith('node:'))?.slice(5) ?? '';
    const src = this.catalogue.operatorsOf(this.o.workspace).find((e) => e.kind === 'Source' && e.name === source);
    const spec = src?.resource?.spec as Source['spec'] | undefined;
    if (!src || spec?.type !== 'skt' || !spec.machines) throw new HttpError(404, `no skt source "${source}" that takes reports of machines`);
    if (this.catalogue.isOff(src)) throw new HttpError(409, `source ${source} is off`);
    const k = `${source}/${node}`;
    if ((this.lastReport.get(k) ?? 0) > this.now() - 20_000) throw new HttpError(429, 'one report in 20 seconds');
    this.lastReport.set(k, this.now());
    let r: ReturnType<typeof parseMachineReport>;
    try { r = parseMachineReport(await this.body(req)); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, (e as Error).message); }
    if (r.machine.node !== node) throw new HttpError(403, `this token is for ${node}, not ${r.machine.node}`);
    const { newEvents } = this.o.store.putMachineReport({ workspace: this.o.workspace, source, node, report: r.machine, improvement: r.machine.improvement, events: r.events });
    // a change on the machine shows in the Fleet at once
    if (newEvents) this.o.store.audit({ actor: `machine:${node}`, kind: 'machine.report', data: { source, node, events: newEvents } });
    return { ok: true };
  }

  /** A Source of this profile that has a dashboard here (SKT, Alert or Subnet Operator). */
  private operatorSource(source: string): { type: OperatorType; name: string; off: boolean } {
    const e = this.catalogue.operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === source);
    const type = (e?.resource?.spec as Source['spec'] | undefined)?.type;
    if (!e || !OPERATORS.some((o) => o.type === type)) throw new HttpError(404, `no operator source "${source}" with a dashboard in this profile`);
    return { type: type as OperatorType, name: source, off: this.catalogue.isOff(e) };
  }

  /** GET /api/operators/summary: every operator source of this profile in one line each (operator-summary.ts); nothing is read for it. */
  private operatorsSummary() {
    const on = new Map((this.o.settings?.list() ?? []).filter((x) => x.kind === 'Source').map((x) => [x.name, x.enabled]));
    const r = this.o.sources;
    const sources = this.catalogue.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Source').map((e) => {
      const spec = (e.resource?.spec ?? {}) as Source['spec'];
      const enabled = on.get(e.name) ?? !this.catalogue.isOff(e);
      const st = enabled ? r?.state(e.name) : undefined;
      return { source: e.name, type: String(spec.type), enabled, ...(spec.inCluster ? { inCluster: true } : {}), ...(spec.clusters?.length ? { clusters: spec.clusters } : {}),
        ...(st ? { state: st } : {}), objects: enabled ? r?.clusterObjects(e.name) ?? [] : [], remote: enabled ? r?.remoteClusters(e.name) ?? [] : [] };
    });
    const hub = this.o.clusters;
    const agents = (hub?.names() ?? []).flatMap((n) => { const d = hub!.detail(n); return d ? [{ cluster: n, connected: d.cluster.state === 'connected', ...(d.inventory ? { inventory: d.inventory } : {}), events: d.events }] : []; });
    const findings = this.o.store.listFindings({ workspace: this.o.workspace }).filter((f) => f.kind === 'source' || f.kind === 'alert');
    return { at: this.now(), own: r?.ownCluster ?? 'this-cluster', operators: operatorSummary(sources, agents, findings, r?.ownCluster ?? 'this-cluster', this.now()) };
  }

  /** The dashboard or the settings of one operator, from what core last read of it: nothing is read for the page. */
  private operatorPage(source: string, what: 'dashboard' | 'settings') {
    const am = this.alertmanagerPage(source, what);
    if (am) return am;
    const { type, name, off } = this.operatorSource(source);
    const st = this.o.sources?.state(name);
    if ((type === 'finops' || type === 'ward') && what === 'dashboard') {
      // one panel per cluster: the own one and those read through their DOP Cluster Agent
      const read = off ? [] : this.o.sources?.clusterObjects(name) ?? [];
      const missing = off ? [] : (this.o.sources?.remoteClusters(name) ?? []).filter((x) => !x.ok && x.error).map((x) => ({ cluster: x.cluster, error: x.error! }));
      const own = this.o.sources?.ownCluster ?? 'this-cluster';
      return { source: name, type, enabled: !off, read: st ? { ok: st.ok, at: st.at, objects: st.objects, findings: st.findings, ...(st.note ? { note: st.note } : {}) } : null,
        listedAt: read.length ? Math.max(...read.map((x) => x.at)) : null, ...this.sourceCards(name),
        dashboard: type === 'finops' ? finopsDashboard(read, own, missing, (c) => this.costTrend(name, c)) : wardDashboard(read, own, (c) => this.scoreTrend(name, c), missing) };
    }
    const listed = off ? undefined : this.o.sources?.objects(name);
    const machines = off ? [] : st?.machines ?? [];
    const head = { source: name, type, enabled: !off, read: st ? { ok: st.ok, at: st.at, objects: st.objects, findings: st.findings, ...(st.note ? { note: st.note } : {}) } : null, listedAt: listed?.at ?? null };
    if (what === 'settings') return { ...head, settings: settingsView(type, listed, this.o.operator.servers(), machines) };
    const since = this.now() - 24 * 3_600_000;
    const history = machines.map((m) => ({ node: m.node, ...this.o.store.machineHistory(this.o.workspace, name, m.node, since) }));
    return { ...head, ...this.sourceCards(name), dashboard: operatorDashboard(type, listed?.lists, machines, history) };
  }

  /**
   * The dashboard or the settings of an Alertmanager source: its firing and recently resolved alerts, from the findings
   * they became (nothing is read for the page), and the source's own settings. Undefined: not an Alertmanager source.
   */
  private alertmanagerPage(source: string, what: 'dashboard' | 'settings') {
    const e = this.catalogue.operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === source);
    const spec = (e?.resource?.spec ?? {}) as Source['spec'];
    if (!e || spec.type !== 'alertmanager') return undefined;
    const off = this.catalogue.isOff(e);
    const st = off ? undefined : this.o.sources?.state(source);
    const mode = pushed(spec) ? 'push' as const : 'pull' as const;
    const url = mode === 'pull' ? spec.alertmanager?.url ?? this.o.sources?.alertmanagerUrl(source) : undefined;
    const head = { source, type: 'alertmanager' as const, enabled: !off, listedAt: null,
      read: st ? { ok: st.ok, at: st.at, objects: st.objects, findings: st.findings, firing: st.firing ?? 0, ...(st.note ? { note: st.note } : {}), ...(st.pushedAt ? { pushedAt: st.pushedAt } : {}), ...(st.stale ? { stale: st.stale } : {}) } : null };
    if (what === 'settings') {
      const am = spec.alertmanager ?? {};
      return { ...head, settings: { mode, url: amUiUrl(url), ...(spec.credential ? { credential: spec.credential } : {}),
        ...(mode === 'push' ? { path: `api/sources/${source}/alertmanager`, staleAfter: am.staleAfter ?? '3h' } : { pollEvery: am.pollEvery ?? '1m' }),
        match: am.match ?? {}, exclude: am.exclude ?? [] } };
    }
    return { ...head, dashboard: alertmanagerDashboard(source, off ? [] : this.o.store.listFindings({ workspace: this.o.workspace }), { mode, ...(url ? { url } : {}), now: this.now(), task: (k) => this.o.store.getTask(k)?.workspace === this.o.workspace }) };
  }

  /** Ward's score of one cluster of a source over the last 14 days (oldest first), from the history core writes. */
  private scoreTrend(source: string, cluster: string, days = 14): ScorePoint[] {
    return this.o.store.auditOf(['source.score'], { sinceMs: this.now() - days * 86_400_000 })
      .filter((r) => { const d = r.data as { workspace?: string; source?: string; cluster?: string }; return d.workspace === this.o.workspace && d.source === source && d.cluster === cluster; })
      .map((r) => { const v = (r.data as { score?: unknown }).score; return { at: r.at, score: typeof v === 'number' ? v : null }; });
  }

  /** FinOps' monthly cost of one cluster of a source over the last 14 days (oldest first), from the history core writes. */
  private costTrend(source: string, cluster: string, days = 14): CostPoint[] {
    return this.o.store.auditOf(['source.cost'], { sinceMs: this.now() - days * 86_400_000 })
      .filter((r) => { const d = r.data as { workspace?: string; source?: string; cluster?: string }; return d.workspace === this.o.workspace && d.source === source && d.cluster === cluster; })
      .flatMap((r) => { const d = r.data as { monthly?: unknown; idle?: unknown; currency?: unknown }; return typeof d.monthly === 'number' ? [{ at: r.at, monthly: d.monthly, idle: typeof d.idle === 'number' ? d.idle : 0, currency: typeof d.currency === 'string' ? d.currency : '' }] : []; });
  }

  /** The FinOps and Ward sources that are on, by type. */
  private fwSources(type: 'finops' | 'ward'): string[] {
    return this.catalogue.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Source' && (e.resource?.spec as Source['spec'] | undefined)?.type === type && !this.catalogue.isOff(e)).map((e) => e.name);
  }

  /** GET /api/costs: the infrastructure cost FinOps Operator reports, by cluster and by Service (never model spend). */
  infra(): InfraCost {
    const r = this.o.sources;
    const own = r?.ownCluster ?? 'this-cluster';
    const read = r ? this.fwSources('finops').flatMap((source) => r.clusterObjects(source).map((x) => ({ source, cluster: x.cluster ?? own, own: !x.cluster, at: x.at, lists: x.lists }))) : [];
    const services: { name: string; cluster?: string; namespaces?: string[] }[] = [];
    const seen = new Set<string>();
    for (const e of [...this.catalogue.ofKind('Service').filter((x) => x.workspace === this.o.workspace), ...this.catalogue.ofKind('Service').filter((x) => !x.workspace)]) {
      if (!e.resource || seen.has(e.name)) continue;
      seen.add(e.name);
      const sp = e.resource.spec as { cluster?: string; namespaces?: string[] };
      services.push({ name: e.name, ...(sp.cluster ? { cluster: sp.cluster } : {}), ...(sp.namespaces ? { namespaces: sp.namespaces } : {}) });
    }
    return infraCost(read, services, own);
  }

  /** Each cluster's Ward score now and its last 14 days, and its FinOps cost, by the cluster's Fleet name ("own" for this one). */
  private clusterExtras(): Map<string, { security?: { source: string; score: number | null; counts: Record<string, number>; at: number; trend: ScorePoint[] }; cost?: { source: string; currency: string; priced: boolean; monthly: number; idle: number; unpriced: number } }> {
    const out = new Map<string, { security?: { source: string; score: number | null; counts: Record<string, number>; at: number; trend: ScorePoint[] }; cost?: { source: string; currency: string; priced: boolean; monthly: number; idle: number; unpriced: number } }>();
    const r = this.o.sources;
    if (!r) return out;
    const own = r.ownCluster;
    const at = (k: string) => { let x = out.get(k); if (!x) { x = {}; out.set(k, x); } return x; };
    for (const source of this.fwSources('ward')) {
      for (const x of wardDashboard(r.clusterObjects(source), own, (c) => this.scoreTrend(source, c)).clusters) {
        if (!x.security) continue;
        const k = x.own ? 'own' : x.cluster;
        if (at(k).security) continue;
        at(k).security = { source, score: x.security.score, counts: x.security.counts, at: x.at, trend: x.trend };
      }
    }
    for (const c of this.infra().clusters) {
      const k = c.own ? 'own' : c.cluster;
      if (!at(k).cost) at(k).cost = { source: c.source, currency: c.currency, priced: c.priced, monthly: c.monthly, idle: c.idle, unpriced: c.coverage.unpriced };
    }
    return out;
  }

  /** Fleet → Clusters: the clusters the sources name and those joined through agents, one entry a name, with security and cost. */
  private fleetClusterList(sources: FleetSourceIn[], servers: ReturnType<typeof fleetServers>): unknown[] {
    const mine = fleetClusters(sources, servers);
    const agents = this.o.clusters?.fleet() ?? [];
    // a cluster an operator source reads through its agent is the agent's cluster: its operators and scopes join that entry
    const merged = [...mine.filter((c) => !agents.some((a) => a.name === c.name)), ...agents.map((a) => {
      const m = mine.find((c) => c.name === a.name);
      return m ? { ...a, operators: m.operators, scopes: m.scopes } : a;
    })];
    const extra = this.clusterExtras();
    return merged.map((c) => { const x = extra.get(c.name); return x ? { ...c, ...x } : c; });
  }

  /** The sources of this profile as the Fleet joins them by place: their last state, nothing read for it. */
  private fleetSources(): FleetSourceIn[] {
    const on = new Map((this.o.settings?.list() ?? []).filter((x) => x.kind === 'Source').map((x) => [x.name, x.enabled]));
    return this.catalogue.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Source').map((e) => {
      const spec = (e.resource?.spec ?? {}) as Source['spec'];
      const st = this.o.sources?.state(e.name);
      return { name: e.name, type: String(spec.type), enabled: on.get(e.name) ?? !this.catalogue.isOff(e), ...(spec.inCluster ? { inCluster: true } : {}),
        ...(spec.clusters?.length ? { clusters: spec.clusters } : {}), ...(st ? { state: st } : {}) };
    });
  }

  /** GET /api/fleet/servers, /api/fleet/servers/<name> and /api/fleet/clusters: every place, with what all sources know of it. */
  private fleetPlaces(p: string, url?: URL): unknown {
    const sources = this.fleetSources();
    const servers = fleetServers(sources, this.o.store.listFindings({ workspace: this.o.workspace }));
    if (p === '/api/fleet/servers') {
      // 500 servers are megabytes: ?q= keeps the ones whose name or alias has it, ?limit=N&cursor=<next> a page of them
      // (with `total` and `next`); without either, every server as before
      const q = url?.searchParams.get('q')?.trim().toLowerCase();
      const page = url ? pageOf(url) : undefined;
      const hit = q ? servers.filter((x) => [x.name, ...x.aliases].some((n) => n.toLowerCase().includes(q))) : servers;
      const part = page ? hit.slice(page.from, page.from + page.limit) : hit;
      return { servers: part, ...(page || q ? { total: hit.length, next: page && page.from + page.limit < hit.length ? String(page.from + page.limit) : null } : {}),
        addresses: fleetAddresses(sources, this.o.store.listFindings({ workspace: this.o.workspace })) };
    }
    if (p === '/api/fleet/clusters') return { clusters: this.fleetClusterList(sources, servers) };
    let name = '';
    try { name = decodeURIComponent(p.slice('/api/fleet/servers/'.length)); } catch { /* a broken escape: not found below */ }
    const k = hostKey(name);
    const s = k ? servers.find((x) => [x.name, ...x.aliases].some((n) => hostKey(n) === k)) : undefined;
    if (!s) throw new HttpError(404, `no server ${name.slice(0, 120)} in this profile`);
    const since = this.now() - 24 * 3_600_000;
    const history = s.machine ? this.o.store.machineHistory(this.o.workspace, s.machine.source, s.machine.node, since) : null;
    return { server: s, history, clusters: fleetClusters(sources, servers).filter((c) => c.nodes.some((n) => n.server === s.name)).map((c) => ({ name: c.name, title: c.title })) };
  }

  private readonly pushBucket = new Map<string, { tokens: number; at: number }>();
  private readonly pushRefusedAt = new Map<string, number>();

  /**
   * POST /api/sources/<name>/alertmanager: the webhook of an Alertmanager (payload version 4) for a pushed source. Only the
   * token of that source is taken (Bearer), compared in constant time; no session, no person's token. The token is never
   * written anywhere: not in the audit, not in a log, not on the Pollers page.
   */
  private async alertPush(req: http.IncomingMessage, method: string, name: string, forwarded?: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST the webhook of the Alertmanager', { Allow: 'POST' });
    const auth = forwarded ?? req.headers.authorization ?? '';
    const t = /^Bearer\s+\S/i.test(auth) ? this.o.sourceTokens?.verify(auth.replace(/^Bearer\s+/i, '').trim()) : undefined;
    if (!t || t.name !== name) {
      // one audit row a minute per source at most: a stranger's tries must not fill the audit
      if ((this.pushRefusedAt.get(name) ?? 0) < this.now() - 60_000) {
        this.pushRefusedAt.set(name, this.now());
        this.o.store.audit({ actor: 'api', kind: 'source.push.refused', data: { source: name.slice(0, 63), why: auth ? 'token' : 'no token' } });
      }
      throw new HttpError(401, 'the token of this source is needed (dop source token <name>)', { 'WWW-Authenticate': 'Bearer' });
    }
    const b = this.pushBucket.get(name) ?? { tokens: PUSH_BURST, at: this.now() };
    b.tokens = Math.min(PUSH_BURST, b.tokens + ((this.now() - b.at) / 1000) * PUSH_PER_SEC);
    b.at = this.now();
    this.pushBucket.set(name, b);
    if (b.tokens < 1) throw new HttpError(429, `at most ${PUSH_BURST} webhooks at once and ${PUSH_PER_SEC} a second for one source`, { 'Retry-After': '5' });
    b.tokens -= 1;
    const sources = this.o.sources;
    if (!sources) throw new HttpError(409, 'this server reads no sources');
    let body: Record<string, unknown>;
    let hook: ReturnType<typeof parseWebhook>;
    try {
      body = await this.body(req, WEBHOOK_MAX_BYTES);
      hook = parseWebhook(body);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      const why = e instanceof HttpError && status === 400 ? 'the body is not JSON' : (e as Error).message;
      sources.pushFailed(name, status === 413 ? `a webhook larger than ${WEBHOOK_MAX_BYTES / 1024 / 1024} MiB was refused` : why);
      throw new HttpError(status, why);
    }
    try {
      return { ok: true, ...sources.receive(name, hook.alerts) };
    } catch (e) {
      if (e instanceof PushRefused) throw new HttpError(e.code === 'off' ? 409 : 404, e.message);
      throw e;
    }
  }

  /** Who a poller token is; refused (and audited at most once a minute) otherwise. */
  private pollerToken(req: http.IncomingMessage): { name: string; roles: string[] } {
    const auth = req.headers.authorization ?? '';
    const t = /^Bearer\s+\S/i.test(auth) ? this.o.pollerTokens?.verify(auth.replace(/^Bearer\s+/i, '').trim()) : undefined;
    if (!t) {
      if ((this.pushRefusedAt.get('\0pollers') ?? 0) < this.now() - 60_000) {
        this.pushRefusedAt.set('\0pollers', this.now());
        this.o.store.audit({ actor: 'api', kind: 'pollers.refused', data: { why: auth ? 'token' : 'no token' } });
      }
      throw new HttpError(401, 'a poller token is needed (dop admin api token add-poller <name>)', { 'WWW-Authenticate': 'Bearer' });
    }
    return t;
  }

  /** /api/internal/…: heartbeats and pushes of poller pods, webhooks forwarded by the receiver. Nothing else. */
  private async internal(req: http.IncomingMessage, method: string, p: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    const t = this.pollerToken(req);
    const groups = t.roles.filter((r) => r.startsWith('group:')).map((r) => r.slice(6));
    const am = /^\/api\/internal\/receiver\/sources\/([a-z0-9][a-z0-9-]{0,62})\/alertmanager$/.exec(p);
    if (am) {
      if (!t.roles.includes('receiver')) throw new HttpError(403, `token ${t.name} may not forward webhooks (add-poller --receiver)`);
      // the source's own token comes along: core checks it exactly as on the public path
      const src = req.headers['x-dop-source-authorization'];
      return this.alertPush(req, method, am[1]!, typeof src === 'string' ? src : '');
    }
    const hub = this.o.pollerHub;
    if (!hub) throw new HttpError(409, 'this core runs its pollers itself (DOP_POLLERS=inline)');
    if (!t.roles.includes('pollers')) throw new HttpError(403, `token ${t.name} runs no pollers (it is a receiver token)`);
    try {
      if (p === '/api/internal/pollers/beat') return await hub.beat(t.name, groups, await this.body(req));
      if (p === '/api/internal/pollers/push') return await hub.push(t.name, await this.body(req, 16 * 1024 * 1024));
    } catch (e) {
      if (e instanceof PushError) throw new HttpError(e.status, e.message);
      throw e;
    }
    throw new HttpError(404, 'not found');
  }

  /** The pushed Alertmanager sources in force, with their token (when it was made, never the token) and their last push. */
  private sourceTokenList() {
    const made = new Map((this.o.sourceTokens?.list() ?? []).map((x) => [x.name, x.created]));
    return this.catalogue.operatorsOf(this.o.workspace).filter((e) => e.kind === 'Source' && e.resource && pushed((e.resource as Source).spec)).map((e) => {
      const st = this.o.sources?.state(e.name);
      return { name: e.name, path: `api/sources/${e.name}/alertmanager`, token: made.has(e.name) ? { created: made.get(e.name)! } : null, enabled: !this.catalogue.isOff(e),
        pushedAt: st?.pushedAt ?? null, stale: st?.stale ?? null };
    });
  }

  /** Requests that may change something (not GET): the profile's need count is counted again after one. */
  private writeRequests = 0;
  private needMemo?: { at: number; writes: number; need: number };

  /** This profile in the switcher. */
  private profile() {
    const s = (this.catalogue.find('Workspace', this.o.workspace)?.resource as Workspace | undefined)?.spec;
    return { name: this.o.workspace, title: s?.title ?? this.o.workspace, colour: s?.colour ?? null, description: s?.description ?? null, need: this.need() };
  }

  /**
   * What needs a person in this profile, for the profile switcher: the whole Inbox counted, so it is kept for 3 s
   * (every open tab asks for it often) and counted again at once after a request that may change it.
   */
  private need(): number {
    const now = this.now();
    const m = this.needMemo;
    if (m && m.writes === this.writeRequests && now - m.at >= 0 && now - m.at < 3000) return m.need;
    const ib = this.inbox();
    const need = ib.approvals.length + ib.blocked.length + ib.asks.length + ib.outbox.length + ib.config.length + ib.profiles + this.decisions.list({ status: 'open', limit: 1000 }).length;
    this.needMemo = { at: now, writes: this.writeRequests, need };
    return need;
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse, url: URL, internal = false): Promise<unknown> {
    if ((req.method ?? 'GET') !== 'GET' && req.method !== 'HEAD') this.writeRequests++;
    const { store, operator: op } = this.o;
    const p = url.pathname;
    const method = req.method ?? 'GET';

    if (p === '/api/session' && method === 'GET') return { code: (this.o.users?.list().length ?? 0) > 0, signIn: !this.o.noAuth };
    // an invite link (#invite/<token>) shows a person their seed once: no sign-in (they have none yet); the token is the key
    if (p === '/api/invite' && method === 'POST') {
      const b = await this.body(req);
      const from = req.socket.remoteAddress ?? '?';
      const misses = (this.sessions.misses.get(from) ?? []).filter((t) => t > this.now() - 10 * 60_000);
      if (misses.length >= 20) throw new HttpError(429, 'too many tries; wait ten minutes');
      const people = this.o.users instanceof People ? this.o.users : undefined;
      const r = people && typeof b.token === 'string' ? people.redeem(b.token) : { why: 'unknown' as const };
      if ('why' in r) {
        this.sessions.misses.set(from, [...misses, this.now()]);
        this.o.store.audit({ actor: 'api', kind: 'people.invite.refused', data: { why: r.why } });
        throw new HttpError(r.why === 'expired' ? 410 : 404, r.why === 'expired' ? 'this invite link has expired: ask for a new one' : 'this invite link does not work: it was opened already, or a newer one was made');
      }
      this.o.store.audit({ actor: r.name, kind: 'people.invite.opened', data: { name: r.name } });
      return { name: r.name, uri: r.uri, secret: r.secret, workspace: this.o.workspace };
    }
    if (p === '/api/session' && method === 'POST') {
      const b = await this.body(req);
      // one address may miss twenty times in ten minutes, whatever names it tries
      const from = req.socket.remoteAddress ?? '?';
      const misses = (this.sessions.misses.get(from) ?? []).filter((t) => t > this.now() - 10 * 60_000);
      // a right token always gets in: it cannot be guessed, and behind a proxy everyone shares one address, so a
      // stranger's wrong tries must not lock the owner out
      const byToken = typeof b.token === 'string' ? this.o.tokens.verify(b.token) : undefined;
      if (!byToken && misses.length >= 20) throw new HttpError(429, 'too many tries; wait ten minutes');
      const miss = (status: number, msg: string, kind: string) => {
        this.sessions.misses.set(from, [...misses, this.now()]);
        this.o.store.audit({ actor: 'api', kind: 'api.signin.refused', data: { why: kind, ...(typeof b.name === 'string' ? { name: b.name.slice(0, 64) } : {}) } });
        return new HttpError(status, msg);
      };
      let w: { name: string; roles: string[]; code?: boolean; th?: string } | undefined;
      if (typeof b.code === 'string' || typeof b.name === 'string') {
        if (!this.o.users) throw miss(401, 'sign-in with a code is not set up; use a token', 'no-users');
        const r = this.o.users.verify(String(b.name ?? ''), String(b.code ?? ''));
        if (!r.ok) {
          if (r.why === 'locked') throw miss(429, 'too many wrong codes for this name; wait ten minutes', r.why);
          if (r.why === 'reused') throw miss(401, 'this code was used already; wait for the next one', r.why);
          throw miss(401, 'wrong name or code', r.why);
        }
        w = { name: r.name, roles: r.roles, code: true };
        this.o.store.audit({ actor: r.name, kind: 'api.signin', data: { via: 'code' } });
      } else {
        if (!byToken) throw miss(401, 'unknown token', 'token');
        w = { ...byToken, th: createHash('sha256').update(String(b.token)).digest('hex') };
        this.o.store.audit({ actor: w.name, kind: 'api.signin', data: { via: 'token' } });
      }
      // a new session id each time; profiles this browser is signed in to already stay open
      const old = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
      const had = old ? this.sessions.byId.get(old) : undefined;
      if (old) this.sessions.byId.delete(old);
      const grants = new Map(had && had.until >= this.now() ? had.who : []);
      grants.set(this.o.workspace, w);
      // a token that also signs in to other profiles opens them at once; a one-time code opens only its own
      if (byToken) for (const x of this.profiles()) {
        const there = x === this ? undefined : x.o.tokens.verify(String(b.token));
        if (there) { grants.set(x.o.workspace, { ...there, th: w.th! }); x.o.store.audit({ actor: there.name, kind: 'api.signin', data: { via: 'token' } }); }
      }
      // and archived profiles it opens, so that they can be restored from Settings → Profiles
      if (byToken && this.o.profiles) for (const n of this.o.profiles.names()) if (!grants.has(n) && this.o.profiles.opens(n, String(b.token))) grants.set(n, w);
      const sid = randomBytes(24).toString('base64url');
      this.sessions.byId.set(sid, { who: grants, until: this.now() + SESSION_MS });
      res.setHeader('Set-Cookie', `dop_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
      return { name: w.name };
    }
    if (p === '/api/session' && method === 'DELETE') {
      // sign out: this browser's session ends in every profile
      const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
      const had = sid ? this.sessions.byId.get(sid) : undefined;
      if (sid) this.sessions.byId.delete(sid);
      const name = had?.who.get(this.o.workspace)?.name;
      if (name) this.o.store.audit({ actor: name, kind: 'api.signout' });
      res.setHeader('Set-Cookie', 'dop_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return { signedOut: !!had };
    }
    if (p === '/api/skt/report') return this.machineReport(req, method);
    // poller pods and the webhook receiver (SPEC §11.1.1): a poller token only, on the internal port when there is one
    if (p.startsWith('/api/internal/')) {
      if (this.o.internalApart && !internal) throw new HttpError(404, 'not found');
      return this.internal(req, method, p);
    }
    // the webhook of a pushed Alertmanager source: its own token only, before (and instead of) any sign-in
    const am = /^\/api\/sources\/([a-z0-9][a-z0-9-]{0,62})\/alertmanager$/.exec(p);
    if (am) return this.alertPush(req, method, am[1]!);
    // MCP over Streamable HTTP: an MCP token only, before (and instead of) any sign-in
    if (p === '/api/mcp') return this.mcpHttp(req, res, method);
    // a terminal asks to sign in, polls for its session and refreshes it: before any sign-in (devices.ts)
    if (/^\/api\/device\/(start|token|refresh)$/.test(p)) return this.deviceOpen(req, method, p);
    // the DOP Cluster Agent (SPEC §5.10.16): signed calls of its own, or the one-time code of the install
    const ca = /^\/api\/cluster-agent\/v1\/(hello|poll|report|install\/([A-Za-z0-9-]{8,40}))$/.exec(p);
    if (ca) return this.clusterAgent(req, res, method, ca[1]!, ca[2]);
    const who = this.who(req);
    if (!who) throw new HttpError(401, 'an API token is needed (dop admin api token add <name>)');
    if (method !== 'GET' && who.via === 'cookie' && req.headers['x-dop'] !== '1') throw new HttpError(403, 'missing X-DOP header');
    const roles = [who.name, ...who.roles];
    // an ended licence or trial: reading, signing out and stopping things still work, nothing else changes
    const ro = method !== 'GET' && this.o.licence ? readOnlyReason(this.o.licence()) : undefined;
    if (ro && !(p === '/api/kill' || p === '/api/chat/stop' || /^\/api\/tasks\/[^/]+\/stop$/.test(p))) throw new HttpError(402, ro);

    if (p === '/api/me/prefs' || p.startsWith('/api/profile/')) return this.personal(req, method, p, url, who, roles);
    // production health (SPEC §11.6): the bell; a person sets environments and mutes
    if (p === '/api/prod' || p.startsWith('/api/prod/')) return this.prodApi(method, p, who, method === 'GET' ? {} : await this.body(req, 8192), url);
    // permission rules for server commands (permissions.ts, SPEC §5.10.17): list, test, propose
    if (p === '/api/permissions' || p.startsWith('/api/permissions/')) {
      try { return this.permissionsApi(method, p, who, method === 'GET' ? {} : await this.body(req, 64 * 1024), url.searchParams); } catch (e) {
        if (e instanceof PermissionError) throw new HttpError(e.status, e.message);
        if (e instanceof HttpError) throw e;
        throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message);
      }
    }

    // Sources → Discover (discover-service.ts, docs/discover.md): what the person's machine is signed in to, as proposals
    if (p === '/api/discover' || p.startsWith('/api/discover/')) return this.discoverApi(req, method, p, who, roles);

    if (method === 'GET') {
      if (p === '/api/me') {
        const solo = this.solo();
        const tp = this.twoPerson();
        // `you`: this person may approve their own changes now (the solo owner, signed in with a code)
        return { name: who.name, roles: who.roles, workspace: this.o.workspace, build: buildInfo(), licence: licenceView(this.o.licence?.() ?? { mode: 'off' }),
          solo: { on: solo.on, owner: solo.on ? solo.owner : null, you: solo.on && who.name === solo.owner && who.via !== 'bearer' && !!who.code && !this.o.noAuth },
          // the two-person rule (two-person.ts); `you`: it is off and this is a person, who approves anything, their own too
          // `stepUp`: signed in with a token while this name also signs in with a code: the code makes them a person here
          approvals: { twoPerson: tp.on, from: tp.from, you: this.anyoneOf(who), stepUp: this.stepUp(who) },
          // the profile's default for the Canvas view; a person's own choice is in their preferences (/api/me/prefs)
          ui: { canvas: !!this.o.canvas },
          // preferences kept on the server for this caller (/api/me/prefs): a person, and a server that keeps them
          prefs: !!this.o.prefs && this.mayPrefs(who),
          ...(who.via === 'device' ? { device: who.device } : {}) };
      }
      // only the profiles this person may open: the name of another client is not shown either
      if (p === '/api/profiles') return this.profiles().filter((x) => x === this || x.who(req)).map((x) => x.profile());
      if (p === '/api/profiles/manage') return this.profilesView(req, roles, who);
      if (p === '/api/profiles/templates') { try { return this.profileAdmin().templateList(); } catch (e) { throw e instanceof ProfileError ? new HttpError(e.status, e.message) : e; } }
      if (p === '/api/day') {
        // 24h, 7d or 30d; the ranges of before (8h, 1h, 15m) read as 24h (day-range.ts)
        const range = dayRange(url.searchParams.get('range') ?? '24h');
        if (!range) throw new HttpError(400, 'range is 24h, 7d or 30d');
        const r = DAY_RANGES[range];
        return { range, ...dayView(store, { workspace: this.o.workspace, cat: this.catalogue, rangeMs: r.ms, bucketMs: r.bucketMs, me: who.name, now: this.now() }) };
      }
      if (p === '/api/fleet') {
        const operators = this.o.settings ? this.o.settings.list().map((x) => ({ kind: x.kind, name: x.name, type: x.type, enabled: x.enabled, shared: x.shared, waiting: x.waiting, ...(x.kind === 'Source' && this.o.sources?.state(x.name) ? { read: this.o.sources.state(x.name) } : {}) })) : [];
        const pol = this.policySpec();
        return {
          ...fleetView(store, { workspace: this.o.workspace, cat: this.catalogue, operators, now: this.now() }),
          tokens: usageView(store, { from: new Date(this.now()).setUTCHours(0, 0, 0, 0) }).total.tokens,
          spend: { day: store.spent().day, budget: pol?.budgets?.usdPerDay ?? null, days: spendByDay(store, { now: this.now(), days: 14 }), ownTokens: usageView(store, { from: new Date(this.now()).setUTCHours(0, 0, 0, 0) }).own.tokens, localOnly: modelsInForce(this.catalogue, this.o.workspace).localOnly }, wip: this.o.wip ?? null, autonomy: pol?.autonomy ?? null,
        };
      }
      if (p === '/api/fleet/servers' || p === '/api/fleet/clusters' || p.startsWith('/api/fleet/servers/')) return this.fleetPlaces(p, url);
      // the Canvas's Cost layer: today's (since 00:00 UTC) or the last 30 days' model spend by service
      if (p === '/api/usage/services') {
        const days = Number(url.searchParams.get('days') ?? '1');
        if (![1, 30].includes(days)) throw new HttpError(400, 'days is 1 or 30');
        const from = days === 1 ? new Date(this.now()).setUTCHours(0, 0, 0, 0) : this.now() - 30 * 86_400_000;
        return { days, ...usageByService(store, { from }) };
      }
      // the infrastructure cost of FinOps Operator: the Spend page, the Canvas's Cost layer, Fleet
      if (p === '/api/costs') return this.infra();
      if (p === '/api/clusters') return { clusters: this.hub().clusters(), install: { base: this.publicBase(req) } };
      const cg = /^\/api\/clusters\/([a-z0-9-]{1,32})$/.exec(p);
      if (cg) { const d = this.hub().detail(cg[1]!); if (!d) throw new HttpError(404, `no cluster ${cg[1]}`); return d; }
      if (p === '/api/usage') {
        const days = Number(url.searchParams.get('days') ?? '7');
        if (![1, 7, 30].includes(days)) throw new HttpError(400, 'days is 1, 7 or 30');
        return { days, ...usageView(store, { from: this.now() - days * 86_400_000 }) };
      }
      if (p === '/api/pollers' || p.startsWith('/api/pollers/')) {
        const range = (url.searchParams.get('range') ?? '14d') as PollerRange;
        if (!POLLER_RANGES.includes(range)) throw new HttpError(400, `range is ${POLLER_RANGES.join(', ')}`);
        if (p === '/api/pollers') return this.pollers.view(range);
        let id = '';
        try { id = decodeURIComponent(p.slice('/api/pollers/'.length)); } catch { /* a broken escape: not found below */ }
        const d = id && !id.includes('/') ? this.pollers.detail(id, range) : undefined;
        if (!d) throw new HttpError(404, `no poller ${id}`);
        return d;
      }
      if (p === '/api/improve') {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (days !== 30 && days !== 90) throw new HttpError(400, 'days is 30 or 90');
        return improveView(store, { workspace: this.o.workspace, cat: this.catalogue, days, now: this.now() });
      }
      if (p === '/api/findings') {
        const status = url.searchParams.get('status') ?? 'open';
        if (!['open', 'dismissed', 'ticketed', 'resolved'].includes(status)) throw new HttpError(400, 'status is open, dismissed, ticketed or resolved');
        const t = this.ticketTracker();
        this.refreshTickets();
        const all = url.searchParams.get('muted') === 'include';
        // paging (5k findings are megabytes): ?limit=N&cursor=<next> returns N and the cursor of the rest; no limit: all, as before
        const page = pageOf(url);
        return this.viewing(() => {
        const list = store.listFindings({ workspace: this.o.workspace, status: status as 'open' }).filter((f) => all || !this.mutes.active(f));
        const part = page ? list.slice(page.from, page.from + page.limit) : list;
        return {
          // a muted finding leaves the list (SPEC §5.11.5); it is in `muted`, with who, why and until when
          findings: part.map((f) => this.findingView(f)),
          ...(page ? { total: list.length, next: page.from + page.limit < list.length ? String(page.from + page.limit) : null } : {}),
          muted: this.mutedView(), person: (() => { try { this.personOnly(who); return true; } catch { return false; } })(),
          tracker: t ? { name: t.name, fileIn: t.fileIn } : null, dryRun: !this.writes(), mayFile: this.mayFile(roles) === undefined,
          autoFile: this.autoFiler.status(),
        };
        });
      }
      const fo = /^\/api\/findings\/(\d+)\/ticket-options$/.exec(p);
      if (fo) {
        const f = store.getFinding(Number(fo[1]));
        if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
        const c = this.ticketChoices(f);
        const opt = c.options[0];
        const draft = findingTicket(f, { by: who.name, repo: opt?.repo ?? '?', ...(findingLink(this.catalogue, this.o.workspace, f.key) ? { link: findingLink(this.catalogue, this.o.workspace, f.key)! } : {}) });
        return { finding: f.id, ...(c.service ? { service: c.service } : {}), why: c.why, repos: c.options.map(({ source: _s, ...o }) => o), draft, dryRun: !this.writes(),
          mayFile: this.mayFile(roles) === undefined, link: this.cardExtras(f).link ?? null, ward: isWard(f) };
      }
      const fd = /^\/api\/findings\/(\d+)\/draft$/.exec(p);
      if (fd) {
        const f = store.getFinding(Number(fd[1]));
        if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
        const t = this.ticketTracker();
        return { ...this.draftOf(f), tracker: t ? { name: t.name, fileIn: t.fileIn } : null, dryRun: !this.writes() };
      }
      if (p === '/api/tasks') {
        const state = url.searchParams.get('state');
        // a job waiting on the requester carries dop's questions (owner 2026-12-22: "dop asked: … — answer here")
        // each task carries its estimate (SPEC §5.10.18): one read of the history for the whole list
        let etas = new Map<string, unknown>();
        const view = (t: ReturnType<typeof store.listTasks>[number]) => { const asked = t.state === 'Clarifying' ? this.taskAsked(t.key) : null; return { ...t, spent: store.spent(t.key).task, ...(asked ? { asked: asked.questions } : {}), eta: etas.get(t.key) ?? null }; };
        const tasks = store.listTasks({ workspace: this.o.workspace, ...(state ? { states: [state as TaskState] } : {}) });
        // ?limit=N&cursor=C: { tasks, total, next } (one page); without a limit the full list, as before
        const page = pageOf(url);
        if (page) { const part = tasks.slice(page.from, page.from + page.limit); etas = this.estimates().views(part); return { tasks: part.map(view), total: tasks.length, next: page.from + page.limit < tasks.length ? String(page.from + page.limit) : null }; }
        etas = this.estimates().views(tasks);
        return tasks.map(view);
      }
      // how an agent does, from the task history (plain code, $0): its runs, per recipe and per version, and its weak spots
      const ast = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/stats$/.exec(p);
      if (ast) {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (![7, 30, 90].includes(days)) throw new HttpError(400, 'days is 7, 30 or 90');
        try { return agentStats({ store, catalogue: this.catalogue, workspace: this.o.workspace, agent: ast[1]!, now: this.now(), days }); }
        catch (e) { throw new HttpError(404, (e as Error).message); }
      }
      if (p === '/api/estimates/accuracy') {
        const e = this.estimates();
        const acc = e.accuracy();
        // ?playbook=<name>: that playbook's row only (an agent's page shows its playbooks' numbers)
        const pb = (url.searchParams.get('playbook') ?? '').trim();
        if (pb) return { playbook: acc.playbooks.find((r) => r.playbook === pb) ?? { playbook: pb, runs: 0, estimated: 0, medianRatio: null, withinP80: null, p50: null }, last: 30 };
        return { ...acc, last: 30, recent: e.history().slice(0, 20).map((t) => ({ task: t.task, playbook: t.playbook ?? null, ended: t.ended, outcome: t.outcome, estimate: t.estimate ? { p50: t.estimate.p50, p80: t.estimate.p80, basis: t.estimate.basis } : null })) };
      }
      // a key in the path is encoded: owner/repo#12 comes as owner%2Frepo%2312
      const tm = /^\/api\/tasks\/([^/]+)$/.exec(p);
      const tk = tm ? taskKeyIn(tm[1]!) : undefined;
      if (tk) return this.taskView(tk);
      // worker sessions (SPEC §5.13): read-only for anyone signed in to the profile; nothing reaches a worker from here
      if (p === '/api/workers') return await this.workersView();
      if (p === '/api/sessions') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        const before = url.searchParams.get('before');
        return { sessions: this.sessionsHistory(Number.isFinite(limit) ? limit : 50, before ? Number(before) : undefined), keepDays: op.sessions.keepDays, ...(before ? {} : { since: this.sinceLastWorker() }) };
      }
      const sm = /^\/api\/tasks\/([^/]+)\/session(\/stream)?$/.exec(p);
      const sk = sm ? taskKeyIn(sm[1]!) : undefined;
      if (sk) {
        const t = this.task(sk);
        const step = url.searchParams.get('step') || undefined;
        if (sm![2]) { this.sessionStream(req, res, t.key, step); return undefined; }
        const after = Number(url.searchParams.get('after') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 5000) || 5000, 10_000);
        const events = op.sessions.events(t.key, { after: Number.isFinite(after) ? after : 0, limit, ...(step ? { step } : {}) });
        const session = op.sessions.get(t.key);
        return { task: { key: t.key, title: t.title, state: t.state }, session: session ? this.sessionView(session, t) : null, events, next: events.at(-1)?.seq ?? (Number.isFinite(after) ? after : 0), more: events.length === limit };
      }
      if (p === '/api/inbox') {
        // the open decisions this person may answer, and those answered in the last day (quiet, with the answer)
        const viewer = this.viewer(who);
        const open = this.decisions.list({ status: 'open', limit: 500 }).map((d) => this.decisions.view(d, viewer));
        const answered = this.decisions.list({ since: this.now() - 86_400_000, limit: 50 }).filter((d) => d.status !== 'open').map((d) => this.decisions.view(d, viewer));
        // the work board: what is going on now, and what ended in the last day
        const work = { active: this.work.list({ group: 'active', limit: 100 }).map((w) => this.workFor(this.work.view(w), who)),
          ended: this.work.list({ group: 'done', since: this.now() - 86_400_000, limit: 50 }).map((w) => this.work.view(w)) };
        // knowledge: one line "N quick questions", never each item
        const knowledgeQuick = this.o.quick ? this.o.quick.count() : 0;
        // and one line for what the standing policy applied in the last day (SPEC §5.6.9)
        let knowledgeAuto = null;
        try { knowledgeAuto = this.o.autoApply ? this.o.autoApply.digest() : null; } catch { /* the line is left out */ }
        const pv = this.proposalViewer(who);
        // the questions of tasks to people (Before I start, ask_person), and those answered in the last day with their facts
        const qTree = this.o.operator.knowledgeTree();
        const qs = this.o.operator.asks();
        const qv = (a: (typeof qs)[number]) => askView(a, qTree, this.o.store.getTask(a.task)?.title);
        const questions = qs.filter((a) => a.status === 'open').map(qv);
        const questionsAnswered = qs.filter((a) => a.status === 'answered' && (a.answeredAt ?? 0) > this.now() - 86_400_000).map(qv);
        const ib = this.inbox();
        // each waiting command card says whether this person may approve it here, and how (cardApproval)
        const cv = this.cardViewer(who);
        const chat = this.o.chat;
        const sshCommands = chat ? ib.sshCommands.map((c) => ({ ...c, ...chat.cardView(c, cv) })) : ib.sshCommands;
        return { ...ib, sshCommands, ...(this.o.settings ? { config: this.o.settings.proposals({ open: pv.open, viewer: pv }) } : {}), decisions: open.filter((d) => d.you), decisionsOthers: open.filter((d) => !d.you).length, decided: answered, work, knowledgeQuick, knowledgeAuto, questions, questionsAnswered };
      }
      if (p === '/api/work') {
        const group = url.searchParams.get('status') ?? 'active';
        const product = (url.searchParams.get('product') ?? '').trim();
        const q = url.searchParams.get('q') ?? '';
        const items = this.working(() => this.work.list({ group, ...(product ? { product } : {}), q, limit: 300 }));
        const all = this.work.list({ group: 'all', limit: 1000 });
        // you: waiting for a person with something left to act on; stale: waiting-owner with nothing left to decide
        const counts = { active: 0, running: 0, waiting: 0, done: 0, all: all.length, you: 0, stale: 0 };
        for (const w of all) {
          if (w.status === 'done' || w.status === 'failed') counts.done++;
          else { counts.active++; if (w.status === 'running') counts.running++; else counts.waiting++; }
          if (w.status === 'waiting-owner') { if (this.work.view(w).needsOwner === 'stale') counts.stale++; else counts.you++; }
        }
        return { items: items.map((w) => this.workFor(this.work.view(w), who)), products: this.work.products(), counts };
      }
      // the item's log (its Terminal in the job): the newest lines, or those after a seq
      const wl = /^\/api\/work\/(\d+)\/log$/.exec(p);
      if (wl) {
        const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : undefined;
        if (after !== undefined && (!Number.isInteger(after) || after < 0)) throw new HttpError(400, 'after is the seq of a line shown');
        const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined;
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new HttpError(400, 'limit is a whole number from 1');
        return this.working(() => this.work.logOf(Number(wl[1]), { ...(after !== undefined ? { after } : {}), ...(limit ? { limit } : {}) }));
      }
      const wg = /^\/api\/work\/(\d+)$/.exec(p);
      if (wg) return this.working(() => this.workFor(this.work.get(Number(wg[1])), who));
      if (p === '/api/decisions') {
        const viewer = this.viewer(who);
        const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : undefined;
        if (since !== undefined && (!Number.isInteger(since) || since < 0)) throw new HttpError(400, 'since is the cursor of an earlier answer');
        const wait = Math.max(0, Math.min(Number(url.searchParams.get('wait') ?? 0) || 0, 50));
        const status = (url.searchParams.get('status') ?? 'all') as 'all';
        const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
        const tag = (url.searchParams.get('tag') ?? '').trim();
        const look = () => {
          const all = this.deciding(() => this.decisions.list({ status, ...(since !== undefined ? { since } : {}), limit: 500 }));
          return since !== undefined && wait && !all.length ? undefined : all;
        };
        const found = (await this.decisions.until(look, wait, this.waitSignal(res))) ?? [];
        const list = found.filter((d) => (!tag || d.tags.includes(tag) || d.product === tag) && (!q || `${d.title}\n${d.question}\n${d.createdBy}\n${d.answer?.text ?? ''}`.toLowerCase().includes(q)));
        return { decisions: list.map((d) => this.decisions.view(d, viewer)), cursor: Math.max(since ?? 0, ...found.map((d) => d.updated)),
          tags: [...new Set(this.decisions.list({ status: 'all', limit: 1000 }).flatMap((d) => [...d.tags, ...(d.product ? [d.product] : [])]))].sort() };
      }
      const dg = /^\/api\/decisions\/(\d+)$/.exec(p);
      if (dg) return this.deciding(() => this.decisions.view(this.decisions.get(Number(dg[1])), this.viewer(who)));
      if (p === '/api/knowledge' || p.startsWith('/api/knowledge/')) return this.knowing(() => this.knowledgeGet(p, url, who));
      if (p === '/api/settings/operators') return { operators: this.settings().list(), me: who.name };
      if (p === '/api/settings/source-tokens') return { sources: this.sourceTokenList() };
      if (p === '/api/settings/mcp') return { served: !!this.o.mcpTokens, path: 'api/mcp', scopes: MCP_SCOPES, readScopes: READ_SCOPES, tokens: this.mcpTokenList() };
      if (p === '/api/hyperhands') return this.linking(() => this.link().view());
      // the conversation of a context (task:<key>, finding:<id>, ask:<id>): its id, or null until the first message
      // the SQL changes of a task (approval cards); one by id
      if (p === '/api/db/changes') return this.dbing((d) => ({ changes: d.list({ task: url.searchParams.get('task') ?? '' }) }));
      const dbc = /^\/api\/db\/changes\/(sql-[0-9a-f]{8})$/.exec(p);
      if (dbc) return this.dbing((d) => d.get(dbc[1]!));
      // an access card (owner 2026-12-22): what a request takes, the connection it uses and its state; read-only
      if (p === '/api/access') {
        const q = Object.fromEntries(url.searchParams.entries());
        return this.accessing(() => this.accessOf(checkRequest(q)));
      }
      if (p === '/api/chat/about') return this.chatting((c) => c.of(who.name, url.searchParams.get('context') ?? ''));
      if (p === '/api/ssh/defaults') return { R: SSH_DEFAULT_R, W0: SSH_DEFAULT_W0, W1: SSH_DEFAULT_W1, sudo: SSH_DEFAULT_SUDO, paths: SSH_DEFAULT_PATHS, never: SSH_NEVER.map((n) => ({ id: n.id, why: n.why, liftable: !!n.liftable })) };
      if (p === '/api/ssh/key') {
        const from = url.searchParams.get('from') ?? this.o.sshEgress ?? undefined;
        try { return { ...this.connections().sshPublic(url.searchParams.get('connection') ?? '', from || undefined), egress: this.o.sshEgress ?? null }; } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(422, (e as Error).message); }
      }
      // an issue from the chat: where it may go (and the default), the labels of a repository
      if (p === '/api/chat/issue/options') return this.issuing((x) => x.options(who.name, url.searchParams.get('chat') ?? ''));
      if (p === '/api/chat/issue/labels') return this.issuing(async (x) => ({ labels: await x.labels(url.searchParams.get('target') ?? '', url.searchParams.get('repo') ?? undefined) }));
      const ch = /^\/api\/chat(?:\/([0-9a-f-]{36}))?$/.exec(p);
      if (ch) return this.chatting((c) => (ch[1] ? c.get(ch[1], who.name, true, this.cardViewer(who)) : c.list(who.name, url.searchParams.get('tag') || undefined)));
      if (p === '/api/operators/catalog') {
        const have = this.settings().list().filter((x) => x.kind === 'Source');
        // a Source that is only proposed (its first version waits for approval): Connect again would only hit it
        const pv = this.proposalViewer(who);
        const proposed = this.settings().proposals({ open: pv.open, viewer: pv }).filter((x) => x.kind === 'Source' && x.isNew)
          .map((x) => ({ ...x, type: String(((this.settings().pendingFor('Source', x.name, x.workspace ?? undefined)?.doc.spec ?? {}) as { type?: unknown }).type ?? '') }));
        return { operators: await Promise.all(OPERATORS.map(async (o) => ({
          proposed: proposed.filter((x) => x.type === o.type),
          type: o.type, title: o.title, what: o.what, needs: o.needs, install: o.install, ...(o.note ? { note: o.note } : {}),
          installed: await this.o.sources?.installed(o.type) ?? null,
          connected: have.filter((x) => x.type === o.type).map((x) => ({ name: x.name, enabled: x.enabled, ...(x.pending ? { pending: x.pending.id } : {}), ...(this.o.sources?.state(x.name) ? { read: this.o.sources.state(x.name) } : {}) })),
        }))) };
      }
      if (p === '/api/operators/summary') return this.operatorsSummary();
      const od = /^\/api\/operators\/([a-z0-9-]+)\/(dashboard|settings)$/.exec(p);
      if (od) return this.operatorPage(od[1]!, od[2] as 'dashboard' | 'settings');
      if (p === '/api/connections') return { providers: this.connections().providers(), connections: this.connections().list(), intakes: this.connections().intakes(), placeholders: this.o.profiles?.info(this.o.workspace)?.placeholders ?? [] };
      if (p === '/api/models') return this.o.models?.view() ?? { ...modelsInForce(this.catalogue, this.o.workspace), providers: [] };
      if (p === '/api/monitoring') return { enabled: !!this.o.monitoring?.enabled, connections: this.o.monitoring?.connections() ?? [] };
      if (p === '/api/cloud') {
        const c = this.o.cloud;
        const iss = this.o.issuer ?? c?.issuer;
        return { issuer: iss ? iss.info() : null, why: c ? c.whyOff() : 'cloud accounts are off in this server', workspace: this.o.workspace, accounts: c ? c.list() : [] };
      }
      if (p === '/api/templates') return this.templating((t) => t.list());
      const tl = /^\/api\/templates\/([a-z0-9-]+)$/.exec(p);
      if (tl) return this.templating((t) => t.render(tl[1]!, Object.fromEntries(url.searchParams)));
      if (p === '/api/config/resources') return this.settings().resources();
      if (p === '/api/config/proposals') { const v = this.proposalViewer(who); return this.settings().proposals({ open: v.open, viewer: v }); }
      if (p === '/api/config/deleted') return this.settings().deleted();
      if (p === '/api/config/drift') return { storeMode: this.settings().storeMode, ...this.settings().drift() };
      const hm = /^\/api\/config\/history\/([A-Za-z]+)\/([a-z0-9-]+)$/.exec(p);
      if (hm) return this.settings().history(hm[1]!, hm[2]!, url.searchParams.get('workspace') || undefined);
      const sc = /^\/api\/config\/schema\/([A-Za-z]+)$/.exec(p);
      if (sc) {
        const schema = jsonSchemas()[sc[1]!];
        if (!schema) throw new HttpError(404, `unknown kind ${sc[1]}`);
        return schema;
      }
      const rm = /^\/api\/config\/resources\/([A-Za-z]+)\/([a-z0-9-]+)$/.exec(p);
      if (rm) {
        const ws = url.searchParams.get('workspace') || undefined;
        try { return this.settings().resource(rm[1]!, rm[2]!, ws, this.proposalViewer(who)); } catch (e) {
          // not there, but its first version waits for approval: the proposal instead of 404
          const p = this.settings().proposedResource(rm[1]!, rm[2]!, ws, this.proposalViewer(who));
          if (p) return p;
          throw new HttpError(404, (e as Error).message);
        }
      }
      // labels and annotations only when there are some: a store agent's mark, a title (docs/agents.md)
      if (p === '/api/catalogue') {
        const list = this.catalogue.entries.map((e) => { const m = (e.resource?.metadata ?? {}) as { labels?: Record<string, string>; annotations?: Record<string, string> }; return { kind: e.kind, name: e.name, workspace: e.workspace ?? null, file: e.file, spec: e.resource?.spec ?? null, errors: e.errors ?? [], ...(m.labels ? { labels: m.labels } : {}), ...(m.annotations ? { annotations: m.annotations } : {}) }; });
        return this.o.arbiter && !list.some((e) => e.kind === 'Agent' && e.name === ARBITER_AGENT) ? [...list, this.arbiterEntry()] : list;
      }
      if (p === '/api/credentials') return this.o.health?.() ?? [];
      // dop's own health: its build and, when it is on, the embedded store written beside SQLite (Settings → Health)
      if (p === '/api/health') return { build: buildInfo(), store: this.o.store.storeHealth?.() ?? { mode: 'off' } };
      if (p === '/api/services') {
        let last = 0;
        for (const r of this.o.store.auditOf(['model.usage'])) if (r.at > last) last = r.at;
        return servicesView({
          workspace: this.o.workspace, catalogue: this.catalogue,
          connections: this.o.connections ? this.o.connections.list() : [], intakes: this.o.connections ? this.o.connections.intakes() : [],
          health: this.o.health?.() ?? [], ...(last ? { modelLastUsed: last } : {}),
          // the last round of each intake and source poller (Settings → Pollers)
          pollers: this.pollers.view().components.filter((c) => c.last && /^(intake:[a-z]+|slack|source):/.test(c.id))
            .map((c) => ({ name: c.id.slice(c.id.lastIndexOf(':') + 1), kind: c.kind, ok: c.last!.ok, at: c.last!.at, ...(c.last!.error ? { error: c.last!.error } : {}) })),
        });
      }
      if (p === '/api/audit') {
        // last=N: the newest N rows (a terminal on a slow link shows the tail, not the whole history)
        const last = Number(url.searchParams.get('last') ?? 0);
        if (Number.isInteger(last) && last > 0) return store.auditTail(Math.min(last, 1000));
        const after = Number(url.searchParams.get('after') ?? 0);
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 200), 1000);
        return store.auditRows(after + 1, limit);
      }
      if (p === '/api/events') { this.sse(req, res); return undefined; }
      if (p === '/api/device/pending') return this.devicing(() => { this.deviceConfirmer(who); return this.devs().look(url.searchParams.get('code')); });
      // People: who signs in here (with a one-time code), their roles, last sign-in and open sessions. Read-only: a person is added,
      // given roles or removed on the server (dop admin api user add|rm), since adding one grants access. Approvers (W1) see everyone,
      // anyone else sees themselves.
      if (p === '/api/people') {
        const all = this.mayEndDevices(who, roles);
        const list = (this.o.users?.list() ?? []).filter((u) => all || u.name === who.name);
        let sess: DeviceView[] = [];
        try { if (this.o.devices && this.o.users && !this.o.noAuth) sess = this.devs().sessions(all ? undefined : who.name); } catch { sess = []; }
        const last = new Map<string, number>();
        for (const e of this.o.store.auditOf(['api.signin'], { sinceMs: 90 * 864e5 })) last.set(e.actor, Math.max(last.get(e.actor) ?? 0, e.at));
        for (const d of sess) last.set(d.name, Math.max(last.get(d.name) ?? 0, d.lastUsed));
        const manage = this.mayManagePeople(who, roles);
        return { all, me: who.name, signIn: !!this.o.users && !this.o.noAuth, manage: manage === true, ...(manage === true ? {} : { why: manage }),
          roles: this.peopleRoles(), admin: this.adminRoles(),
          people: list.map((u) => ({ name: u.name, roles: u.roles, ...(u.email ? { email: all || u.name === who.name ? u.email : maskEmail(u.email) } : {}), added: u.created,
            lastSignIn: Math.max(last.get(u.name) ?? 0, u.lastSignIn ?? 0) || null, sessions: sess.filter((d) => d.name === u.name).length, ...(u.invite ? { invite: u.invite } : {}) })) };
      }
      if (p === '/api/devices') return this.devicing(() => ({ devices: this.devs().sessions(this.mayEndDevices(who, roles) ? undefined : who.name), all: this.mayEndDevices(who, roles), me: who.name, current: who.device ?? null }));
      if (p === '/api/outbox') {
        const status = url.searchParams.get('status') ?? 'draft';
        if (!['draft', 'sending', 'sent', 'discarded', 'all'].includes(status)) throw new HttpError(400, 'status: draft, sending, sent, discarded or all');
        const task = url.searchParams.get('task') ?? undefined;
        return store.listOutbox({ workspace: this.o.workspace, ...(status !== 'all' ? { status: status as OutboxDraft['status'] } : {}), ...(task ? { task } : {}) }).map((d) => this.outboxView(d));
      }
      const ob = /^\/api\/outbox\/(\d+)$/.exec(p);
      if (ob) { try { return this.outboxView(this.outbox.get(Number(ob[1]))); } catch (e) { throw outboxHttp(e); } }
      throw new HttpError(404, 'not found');
    }

    const cd = /^\/api\/clusters\/([a-z0-9-]{1,32})$/.exec(p);
    if (cd && method === 'DELETE') {
      this.mayConnect(who, roles);
      return this.clustering(() => { this.hub().remove(cd[1]!, who.name); return { removed: cd[1] }; });
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req);
    if (p === '/api/clusters') {
      // a code to join a cluster: as with connections (anyone signed in, unless approvers.connections)
      this.mayConnect(who, roles);
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      const ns = Array.isArray(b.namespaces) ? b.namespaces.filter((x): x is string => typeof x === 'string') : typeof b.namespaces === 'string' ? b.namespaces.split(',') : [];
      return this.clustering(() => {
        const r = this.hub().add(name, who.name, ns, typeof b.url === 'string' && b.url.trim() ? b.url.trim() : undefined);
        const base = this.publicBase(req);
        return { ...r, command: ClusterHub.command(base, r.code), base };
      });
    }
    // a person reads through the agent (the same allow-list, audited as that person): Fleet's "Check", scripts, tests
    const cq = /^\/api\/clusters\/([a-z0-9-]{1,32})\/query$/.exec(p);
    if (cq) {
      const path = typeof b.path === 'string' ? b.path.trim() : '';
      if (!path) throw new HttpError(400, 'path: a Kubernetes API path, e.g. /api/v1/nodes');
      try { return await this.hub().query(cq[1]!, path, { by: who.name }); } catch (e) { throw new HttpError(422, (e as Error).message); }
    }
    const cr = /^\/api\/clusters\/([a-z0-9-]{1,32})\/rotate$/.exec(p);
    if (cr) { this.mayConnect(who, roles); return this.clustering(() => { this.hub().rotateSession(cr[1]!, who.name); return { rotating: cr[1] }; }); }
    if (p === '/api/profiles' || p.startsWith('/api/profiles/') || p === '/api/config/transfer') return this.profileAction(req, p, b, who, roles);
    const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() ? (b[k] as string).trim() : undefined);

    // device sign-in: a person signed in with a code confirms or denies a terminal; anybody ends their own devices
    const dv = /^\/api\/device\/(approve|deny|logout)$/.exec(p);
    if (dv) return this.devicing(() => {
      if (dv[1] === 'logout') {
        if (who.via !== 'device' || !who.device) throw new HttpError(400, 'only a terminal signs itself out here; the dashboard signs out with DELETE /api/session');
        return this.devs().revoke(who.device, who.name, false, 'signed out in the terminal');
      }
      this.deviceConfirmer(who);
      return this.devs().decide(b.code, who.name, dv[1] === 'approve');
    });
    // People (owner 2026-12-22): a signed-in admin adds, changes and removes people here, at once and audited; never a token or a seat
    if (p === '/api/people') {
      const people = this.peopleFor(who, roles);
      const name = str('name') ?? '';
      if (!PERSON_NAME.test(name)) throw new HttpError(400, 'name: letters, digits, . _ - (up to 63)');
      if (people.get(name)) throw new HttpError(409, `${name} is here already: change their roles, or make a new invite link`);
      const rs = this.rolesOf(b.roles);
      const email = str('email');
      try { people.add(name, rs, undefined, email); } catch (e) { throw new HttpError(400, (e as Error).message); }
      const inv = people.invite(name);
      this.o.store.audit({ actor: who.name, kind: 'people.add', data: { name, roles: rs, email: !!email } });
      return { name, roles: rs, link: `${this.publicBase(req)}/#invite/${inv.token}`, expires: inv.expires };
    }
    const pm = /^\/api\/people\/([A-Za-z0-9._-]{1,63})(?:\/(invite|remove))?$/.exec(p);
    if (pm) {
      const people = this.peopleFor(who, roles);
      const name = pm[1]!;
      const u = people.get(name);
      if (!u) throw new HttpError(404, `no person ${name}`);
      const admins = new Set(this.adminRoles());
      const isAdmin = (rs: string[]) => rs.some((r) => admins.has(r));
      const othersAdmin = people.list().some((x) => x.name !== name && isAdmin(x.roles));
      if (pm[2] === 'invite') {
        const inv = people.invite(name);
        this.o.store.audit({ actor: who.name, kind: 'people.invite', data: { name } });
        return { name, link: `${this.publicBase(req)}/#invite/${inv.token}`, expires: inv.expires };
      }
      if (pm[2] === 'remove') {
        if (isAdmin(u.roles) && !othersAdmin) throw new HttpError(409, `${name} is the last admin: give someone else an admin role first`);
        people.remove(name);
        let ended = 0;
        try { if (this.o.devices && !this.o.noAuth) ended = this.devs().revokeAll(name, who.name, 'removed in Settings → People'); } catch { /* no device sign-in here */ }
        for (const [id, sess] of this.sessions.byId) { const h = sess.who.get(this.o.workspace); if (h && h.name === name && h.code) sess.who.delete(this.o.workspace); if (!sess.who.size) this.sessions.byId.delete(id); }
        this.o.store.audit({ actor: who.name, kind: 'people.remove', data: { name, roles: u.roles, sessions: ended } });
        return { name, removed: true, sessions: ended };
      }
      const out: Record<string, unknown> = { name };
      if (b.roles !== undefined) {
        const rs = this.rolesOf(b.roles);
        if (isAdmin(u.roles) && !isAdmin(rs) && !othersAdmin) throw new HttpError(409, `${name} is the last admin: give someone else an admin role first`);
        people.setRoles(name, rs);
        this.o.store.audit({ actor: who.name, kind: 'people.role', data: { name, from: u.roles, to: rs } });
        out.roles = rs;
      }
      if (b.email !== undefined) {
        const e = typeof b.email === 'string' ? b.email.trim() : '';
        try { people.setEmail(name, e || null); } catch (err) { throw new HttpError(400, (err as Error).message); }
        this.o.store.audit({ actor: who.name, kind: 'people.email', data: { name, set: !!e } });
        out.email = !!e;
      }
      return out;
    }
    const dr = /^\/api\/devices\/([0-9a-f]{12})\/revoke$/.exec(p);
    if (dr) return this.devicing(() => this.devs().revoke(dr[1]!, who.name, this.mayEndDevices(who, roles), str('why') ?? 'revoked in Settings → Devices'));

    // a person ends a work item that waits for them: done, or not needed (with a comment); kept in its history
    const wc = /^\/api\/work\/(\d+)\/close$/.exec(p);
    if (wc) return this.working(() => this.workFor(this.work.close(who.name, Number(wc[1]), { outcome: b.outcome, comment: b.comment }), who));
    // a person answers a decision (or sets it aside as not needed); never a seat, never an API token (decisions.ts)
    const da = /^\/api\/decisions\/(\d+)\/(answer|cancel|reopen)$/.exec(p);
    if (da) {
      const v = this.viewer(who);
      if (da[2] === 'answer') return this.deciding(() => this.decisions.answer(Number(da[1]), who.name, roles, v.dashboard, { option: b.option, text: b.text, change: b.change }));
      if (da[2] === 'reopen') return this.deciding(() => this.decisions.reopen(Number(da[1]), who.name, roles, v.dashboard, b.reason));
      return this.deciding(() => this.decisions.cancel(Number(da[1]), who.name, str('reason'), (d) => this.decisions.whyNot(d, who.name, roles, v.dashboard)));
    }
    // a person approves or rejects a SQL change; core runs an approved one itself, once
    const dba = /^\/api\/db\/changes\/(sql-[0-9a-f]{8})\/(approve|reject)$/.exec(p);
    if (dba) {
      const solo = dba[2] === 'approve' ? this.soloOf(who, b) : undefined;
      return this.dbing((d) => d.decide(dba[1]!, who.name, dba[2] === 'approve' ? 'approved' : 'rejected', { roles, ...(solo ? { solo } : {}), ...(str('comment') ? { comment: str('comment')! } : {}), ...(this.anyoneOf(who) ? { anyone: true } : {}) }));
    }
    if (p === '/api/chat') {
      // a conversation about a node of the knowledge tree: a person signed in only (it may propose changes of facts)
      const ctx = str('chat') ? this.o.store.chatContext(this.o.workspace, str('chat')!) : str('context');
      if (nodeOfContext(ctx)) this.personOnlyFacts(who);
      res.statusCode = 202;
      return this.chatting((c) => c.ask(who.name, str('text') ?? '', str('chat'), str('context'), str('scope')));
    }
    // the fact actions the knowledge chat proposed: a person confirms (text edited, a reason when another confirmed it),
    // cancels or undoes them (7 days); never an API token, an MCP token or an agent
    const kf = /^\/api\/chat\/([0-9a-f-]{36})\/facts(?:\/(cancel|undo))?$/.exec(p);
    if (kf) {
      this.personOnlyFacts(who);
      const kc = this.o.knowledgeChat;
      if (!kc) throw new HttpError(404, 'the knowledge chat is not set up in this install');
      const chat = this.chatting((c) => c.get(kf[1]!, who.name, false));
      if (!nodeOfContext(chat.context)) throw new HttpError(400, 'not a conversation about the knowledge tree');
      const message = Number(b.message);
      if (!Number.isInteger(message)) throw new HttpError(400, 'message: the id of the answer with the proposal');
      return this.knowing(() => (kf[2] === 'cancel' ? kc.cancel(who.name, kf[1]!, message, b.items) : kf[2] === 'undo' ? kc.undo(who.name, kf[1]!, message, b.i) : kc.confirm(who.name, kf[1]!, chat.label, message, b.picks)));
    }
    // Propose on an access card: the Credential change as a proposal (W1: a person approves it, never this click)
    if (p === '/api/access/propose') {
      this.personOnly(who);
      const card = this.accessing(() => this.accessOf(checkRequest(b.request)));
      if (!card.proposal) throw new HttpError(409, card.blocked ?? 'nothing to propose');
      if (card.blocked) throw new HttpError(409, card.blocked);
      let r: { status: string; id: number };
      // always a proposal, whatever the tier of the change: access is granted only by Approve, never by the card itself
      try { const p = this.settings().proposeAs(card.proposal.doc as Parameters<Settings['proposeAs']>[0], [], who.name, card.proposal.why); r = { status: 'proposed', id: p.id }; } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
      this.o.store.audit({ actor: who.name, kind: 'access.proposed', data: { workspace: this.o.workspace, request: card.request, kind: 'Credential', name: card.proposal.name, ...(r.status === 'proposed' ? { proposal: r.id } : { saved: true }), ...(str('chat') ? { chat: str('chat') } : {}), ...(str('task') ? { task: str('task') } : {}) } });
      const chat = str('chat');
      if (chat && this.o.chat) {
        try { this.chatting((c) => c.get(chat, who.name, false)); this.o.chat.post(chat, r.status === 'proposed' ? `Proposed: Credential ${card.proposal.name} (#${r.id}). It is not in force: it waits for approval below.` : `Saved: Credential ${card.proposal.name}.`, { accessProposed: { id: r.status === 'proposed' ? r.id : null, name: card.proposal.name } }); } catch { /* the proposal stands; the chat line is a courtesy */ }
      }
      if (r.status === 'proposed') res.statusCode = 202;
      return { ...r, name: card.proposal.name };
    }
    // an answer to what dop asked the requester (Clarifying): written on the task as a ticket comment is, the task goes on
    const ta = /^\/api\/tasks\/([^/]+)\/answer$/.exec(p);
    const tak = ta ? taskKeyIn(ta[1]!) : undefined;
    if (tak) {
      this.personOnly(who);
      const t = this.task(tak);
      const text = (str('text') ?? '').trim();
      if (!text) throw new HttpError(400, 'text: the answer');
      if (text.length > 4000) throw new HttpError(400, 'at most 4000 characters');
      if (t.state !== 'Clarifying') throw new HttpError(409, `${tak} is ${t.state}: it asks nothing now`);
      const red = makeRedactor();
      const id = `dash-${createHash('sha256').update(`${tak}\0${text}\0${this.now()}\0${Math.random()}`).digest('hex').slice(0, 12)}`;
      this.o.store.audit({ task: tak, actor: who.name, kind: 'ticket.comment', data: { id, author: who.name, at: this.now(), text: red(text).slice(0, 4000), via: 'dashboard' } });
      void this.kick(tak);
      return { task: tak, id, note: 'written on the task; dop reads it and goes on' };
    }
    if (p === '/api/chat/stop') return this.chatting((c) => { c.stop(str('chat') ?? '', who.name); return { ok: true }; });
    // an SSH command card of a conversation (SPEC §5.10.12): { chat, id, comment?, solo?, confirm? }
    const sshCard = /^\/api\/chat\/ssh\/(approve|reject)$/.exec(p);
    if (sshCard) {
      const solo = sshCard[1] === 'approve' ? this.soloOf(who, b) : undefined;
      res.statusCode = 202;
      return this.chatting((c) => c.decideCard(str('chat') ?? '', str('id') ?? '', who.name, roles, sshCard[1] === 'approve' ? 'approved' : 'rejected', str('comment'), solo, this.anyoneOf(who), { twoPerson: this.twoPerson().on, ...(str('confirm') ? { confirm: str('confirm')! } : {}) }));
    }
    // an issue from the chat (chat-issue.ts): the model drafts it; the person creates it; an approver decides a W1 one
    if (p === '/api/chat/issue/draft') return this.issuing((x) => x.draft(who.name, str('chat') ?? '', { ...(str('instruction') ? { instruction: str('instruction')! } : {}), previous: { ...(str('title') ? { title: str('title')! } : {}), ...(str('body') ? { body: str('body')! } : {}) } }));
    if (p === '/api/chat/issue') {
      const labels = Array.isArray(b.labels) ? (b.labels as unknown[]).map(String) : [];
      return this.issuing((x) => x.create(who.name, roles, { chat: str('chat') ?? '', once: str('once') ?? '', target: str('target') ?? '', ...(str('repo') ? { repo: str('repo')! } : {}), title: typeof b.title === 'string' ? b.title : '', body: typeof b.body === 'string' ? b.body : '', labels, dop: b.dop === true, ...(str('assignee') ? { assignee: str('assignee')! } : {}) }));
    }
    const issueCard = /^\/api\/chat\/issue\/(approve|reject)$/.exec(p);
    if (issueCard) {
      const solo = issueCard[1] === 'approve' ? this.soloOf(who, b) : undefined;
      return this.issuing((x) => x.decide(str('chat') ?? '', str('id') ?? '', who.name, roles, issueCard[1] === 'approve' ? 'approved' : 'rejected', str('comment'), solo, this.anyoneOf(who)));
    }
    // a person's own topic tags of a conversation: { chat, add } / { chat, remove } / { chat, tags: [...] }; also /api/chat/<id>/tags
    const ct = /^\/api\/chat(?:\/([0-9a-f-]{36}))?\/tags$/.exec(p);
    if (ct) return this.chatting((c) => c.setTags(ct[1] ?? str('chat') ?? '', who.name, { ...(b.add !== undefined ? { add: b.add as string } : {}), ...(b.remove !== undefined ? { remove: b.remove as string } : {}), ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}) }));
    const act0 = /^\/api\/tasks\/([^/]+)\/(approve|reject|retry|replan-step|stop)$/.exec(p);
    const act = act0 && taskKeyIn(act0[1]!) ? act0 : null;
    if (act) {
      const key = taskKeyIn(act[1]!)!;
      const t = this.task(key);
      const what = act[2]!;
      if (what === 'stop') {
        const out = await op.stop(key, who.name, str('reason') ?? 'stopped from the dashboard');
        return { task: key, state: (out as Outcome).state };
      }
      if (what === 'replan-step') {
        // plan again: the saved plan of a step core applies is gone or changed; core plans anew, a new approval follows
        if (t.state !== 'Blocked') throw new HttpError(409, `${key} is ${t.state}: only a blocked task can plan again`);
        const started = op.replanStep(key, who.name, str('step'), roles);
        await Promise.race([started, new Promise((r) => setTimeout(r, 50))]).catch((e) => { throw new HttpError(409, (e as Error).message); });
        this.runs.track(key, started);
        res.statusCode = 202;
        return { task: key, accepted: 'replan-step' };
      }
      if (what === 'retry') {
        if (t.state !== 'Blocked') throw new HttpError(409, `${key} is ${t.state}: only a blocked task has a step to retry`);
        // the checks run now, the step in the background
        const started = op.retry(key, who.name, str('step'), roles);
        await Promise.race([started, new Promise((r) => setTimeout(r, 50))]).catch((e) => { throw new HttpError(409, (e as Error).message); });
        this.runs.track(key, started);
        res.statusCode = 202;
        return { task: key, accepted: 'retry' };
      }
      const plan = store.getPlan(key);
      const step = str('step') ?? (plan ? store.getSteps(key, plan.version).find((s) => s.state === 'awaiting-approval')?.step : undefined);
      if (!step) throw new HttpError(409, `${key} has no step waiting for approval`);
      if (what === 'reject' && !str('comment')) throw new HttpError(400, 'a rejection needs a comment');
      const solo = what === 'approve' ? this.soloOf(who, b) : undefined;
      try {
        op.approve(key, step, who.name, what === 'approve' ? 'approved' : 'rejected', str('comment') ?? (solo ? 'self-approved (solo owner)' : 'from the dashboard'), roles, solo, this.anyoneOf(who));
      } catch (e) { throw new HttpError(403, (e as Error).message); }
      void this.kick(key);
      res.statusCode = 202;
      return { task: key, step, decision: what === 'approve' ? 'approved' : 'rejected' };
    }

    const os = /^\/api\/operators\/([a-z0-9-]+)\/settings\/(plan|propose)$/.exec(p);
    if (os) {
      const { type, name } = this.operatorSource(os[1]!);
      const input = { kind: str('kind') ?? '', name: str('name') ?? '', namespace: str('namespace') ?? null, ...(typeof b.yaml === 'string' ? { yaml: b.yaml } : { spec: b.spec }) };
      let plan: ReturnType<typeof planSettings>;
      try { plan = planSettings({ type, listed: this.o.sources?.objects(name), servers: op.servers(), ...input }); } catch (e) { throw new HttpError(400, (e as Error).message); }
      if (os[2] === 'plan') { const { change: _c, ...shown } = plan; return shown; }
      // a proposal is a task with one W1 step; with changes off nothing is made and nothing is written
      if (!plan.allowed) { store.audit({ actor: who.name, kind: 'settings.refused', data: { source: name, kind: plan.kind, name: plan.name, reason: plan.reason, diff: plan.diff } }); throw new HttpError(409, plan.reason); }
      const r = op.proposeSettingsChange(who.name, plan, str('why'));
      void this.kick(r.key);
      res.statusCode = 202;
      return { task: r.key, title: r.title, tier: r.tier, approvers: r.approvers, fourEyes: r.fourEyes, diff: plan.diff };
    }

    if (p === '/api/findings/scan') {
      const r = flowScan(store, { workspace: this.o.workspace, now: this.now(), manualMinutes: playbookMinutes(() => this.catalogue) });
      store.audit({ actor: who.name, kind: 'flow.scan', data: { workspace: this.o.workspace, findings: r.findings.length, new: r.findings.filter((x) => x.change === 'new').length } });
      if (this.pollers.has('scan:flow')) { const n = store.listTasks({ workspace: this.o.workspace }).length; this.pollers.report('scan:flow', { ok: true, read: n, byCode: n }); }
      // the auto-filing rule runs after every scan; its trouble never fails the scan
      let autoFile: unknown;
      try { autoFile = await this.autoFiler.run(); } catch (e) { autoFile = { error: (e as Error).message }; }
      return { ...r, autoFile };
    }
    // finding actions (SPEC §5.11.5): Mute, Unmute, Ticket, Fix, for one finding or several at once; only a person
    if (p === '/api/findings/act') {
      this.personOnly(who);
      const action = String(b.action ?? '');
      const ids = Array.isArray(b.ids) ? b.ids.map(Number) : [];
      if (!ids.length || ids.length > 100 || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new HttpError(400, 'ids: 1 to 100 finding ids');
      if (!['mute', 'unmute', 'ticket', 'fix'].includes(action)) throw new HttpError(400, 'action is mute, unmute, ticket or fix');
      const results: Record<string, unknown>[] = [];
      for (const id of [...new Set(ids)]) {
        const f = store.getFinding(id);
        try {
          if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, `no finding ${id}`);
          results.push({ id, ok: true, ...(await this.findingAct(action, f, who, roles, b)) });
        } catch (e) {
          if (!(e instanceof HttpError)) throw e;
          results.push({ ...e.body, id, ok: false, status: e.status, error: e.message });
        }
      }
      // one finding: its error is the answer's (with its fields: noIntake, the repositories); several: each its own
      if (results.length === 1 && !results[0]!.ok) { const { id: _i, ok: _o, status, error, ...more } = results[0]!; throw new HttpError(status as number, String(error), {}, more); }
      return { results };
    }
    // Ward findings in the Inbox: "Seen" (one, or every unseen one of the source with all: true), and a task for a critical or high one
    const fw = /^\/api\/findings\/(\d+)\/(seen|task)$/.exec(p);
    if (fw) {
      const f = store.getFinding(Number(fw[1]));
      if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
      if (typeof f.data.ward !== 'string') throw new HttpError(409, 'only a finding of Ward Operator is marked seen or opens a security task here');
      if (fw[2] === 'seen') {
        const now = this.now();
        const all = b.all === true ? store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((x) => x.kind === 'source' && x.data.source === f.data.source && typeof x.data.ward === 'string' && unseen(x)) : [f];
        for (const x of all) store.upsertFinding({ workspace: x.workspace, kind: x.kind, key: x.key, title: x.title, figure: x.figure, data: { ...x.data, seenAt: now }, proposal: x.proposal, hours: x.hours });
        store.audit({ actor: who.name, kind: 'finding.seen', data: { workspace: this.o.workspace, source: f.data.source, ids: all.map((x) => x.id) } });
        return { seen: all.length };
      }
      return this.securityTask(f, who.name, roles);
    }
    const fa = /^\/api\/findings\/(\d+)\/(dismiss|ticket)$/.exec(p);
    if (fa) {
      const f = store.getFinding(Number(fa[1]));
      if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
      if (f.status !== 'open') throw new HttpError(409, `the finding is ${f.status}`);
      if (this.filer.filing(f.id)) throw new HttpError(409, 'its ticket is being filed right now');
      if (fa[2] === 'dismiss') {
        store.audit({ actor: who.name, kind: 'finding.dismissed', data: { id: f.id, key: f.key, figure: f.figure } });
        return store.dismissFinding(f.id, who.name);
      }
      // Create ticket (W0, SPEC §5.11): one person with the right role confirms the draft. Filed in the workspace's
      // tracker when one can, else the key of one they filed by hand. In dry-run nothing is filed: the answer says what would be.
      const refused = this.mayFile(roles);
      if (refused) throw new HttpError(403, `${who.name} ${refused}`);
      const ticket = str('ticket');
      if (!ticket) {
        if (b.confirm !== true) throw new HttpError(400, 'confirm: true files the draft (GET /api/findings/<id>/draft), or ticket: <key> records one you filed');
        const t = this.ticketTracker();
        if (!t?.create) throw new HttpError(409, 'no tracker can file it: file the draft yourself and send ticket: <key>');
        const draft = this.draftOf(f);
        if (!this.writes()) {
          store.audit({ actor: who.name, kind: 'finding.ticket.dry-run', data: { id: f.id, key: f.key, tracker: t.source, fileIn: t.fileIn, summary: draft.summary } });
          return { dryRun: true, finding: f, tracker: { name: t.name, fileIn: t.fileIn }, draft, text: `dry-run: nothing was filed. It would be filed in ${t.fileIn}: ${draft.summary}` };
        }
        // a filing a crash cut short: the tracker may have the ticket; the person looks, then records it or files again
        if (this.filer.interrupted(f)) {
          if (b.again !== true) throw new HttpError(409, `a filing of its ticket started ${new Date(f.filing!.at).toISOString()} and did not finish: look in ${t.fileIn}, then record the key with ticket: <key>, or send again: true to file it anyway`);
          store.releaseFindingTicket(f.id);
          store.audit({ actor: who.name, kind: 'finding.ticket.cleared', data: { id: f.id, key: f.key, since: f.filing!.at } });
        }
        const r = await this.filer.file(f, { filer: { fileIn: t.fileIn!, create: t.create }, source: t.source, draft, actor: who.name, release: 'always' });
        if (r.ok) return r.finding;
        if (r.why === 'taken') throw new HttpError(409, r.finding.status === 'open' ? 'its ticket is being filed already' : `the finding is ${r.finding.status}`);
        throw new HttpError(502, `the tracker refused: ${r.error}`);
      }
      if (!TICKET_KEY.test(ticket)) throw new HttpError(400, 'ticket is a key like PLAT-12 or owner/repo#12, or an https link');
      store.audit({ actor: who.name, kind: 'finding.ticket', data: { id: f.id, key: f.key, ticket, by: 'hand' } });
      return store.ticketFinding(f.id, ticket, /^https:\/\//.test(ticket) ? ticket : undefined);
    }

    // SSH keys and hosts (SPEC §5.10.12): a key pair made in dop, and the host keys of an address, both by an approver
    if (p === '/api/ssh/keygen' || p === '/api/ssh/keyscan') {
      const c = this.connections();
      try {
        if (p === '/api/ssh/keygen') {
          const from = str('from') ?? this.o.sshEgress;
          return { ...c.sshKeygen(str('name') ?? '', who.name, who.roles, from || undefined), egress: this.o.sshEgress ?? null };
        }
        c.mayChange(who.name, who.roles);
        const address = str('address') ?? '';
        const port = b.port === undefined || b.port === '' ? 22 : Number(b.port);
        if (!/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\[?[0-9A-Fa-f:.]{2,45}\]?$/.test(address)) throw new HttpError(400, 'the address is a host name or an IP address');
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, 'the port is 1 to 65535');
        if (!this.o.sshRunner) throw new HttpError(409, 'this install cannot reach servers over SSH');
        const keys = parseKeyscan(await this.o.sshRunner.keyscan(address, port, 8000));
        store.audit({ actor: who.name, kind: 'ssh.keyscan', data: { workspace: this.o.workspace, address, port, keys: keys.map((k) => k.fingerprint) } });
        if (!keys.length) throw new HttpError(502, `${address}:${port} answered with no SSH host key (is SSH running there, and may core reach it?)`);
        return { address, port, keys: keys.map((k) => ({ ...k, command: fingerprintCommand(k.type) })) };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError((e as { code?: string }).code === 'forbidden' ? 403 : 422, (e as Error).message);
      }
    }

    // the health check of a ModelProvider: does it answer and serve its models (no prompt is sent)
    const mc = /^\/api\/models\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)\/check$/.exec(p);
    if (mc) {
      if (!this.o.models) throw new HttpError(409, 'own models are not set up in this install');
      try { return await this.o.models.check(mc[1]!); } catch (e) { throw new HttpError(404, (e as Error).message); }
    }
    // a read-only query of a monitoring connection: Settings "Try a query", "Check now" on a finding (SPEC §5.10.15)
    if (p === '/api/monitoring/query') return this.monitoringQuery(b, who.name);
    // cloud accounts (SPEC §5.18): the templates of the form, Check access, Read now; reads only, $0
    if (p === '/api/cloud/templates') return this.cloudTemplates(b);
    const cl = /^\/api\/cloud\/accounts\/([a-z0-9][a-z0-9-]{0,62})\/(check|read)$/.exec(p);
    if (cl) {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not use cloud accounts: only the profile's own people and API tokens`);
      const c = this.o.cloud;
      if (!c) throw new HttpError(409, 'cloud accounts are off in this server');
      try { return cl[2] === 'check' ? await c.check(cl[1]!, who.name) : await c.read(cl[1]!); } catch (e) { throw new HttpError(e instanceof CloudError && e.status === 404 ? 404 : 502, (e as Error).message); }
    }
    const cn = /^\/api\/connections\/(save|test|delete)$/.exec(p);
    if (cn) {
      const c = this.connections();
      const name = str('name');
      if (!name) throw new HttpError(400, 'name');
      try {
        if (cn[1] === 'save') {
          if (!str('provider') || !b.fields || typeof b.fields !== 'object' || Array.isArray(b.fields)) throw new HttpError(400, 'provider and fields');
          return c.save({ name, provider: str('provider')!, fields: b.fields as Record<string, unknown> }, who.name, who.roles);
        }
        if (cn[1] === 'test') return await c.test(name, who.name, who.roles);
        c.remove(name, who.name, who.roles);
        return { name, deleted: true };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError((e as { code?: string }).code === 'forbidden' ? 403 : 422, (e as Error).message);
      }
    }

    const mt = /^\/api\/settings\/mcp\/([A-Za-z0-9][A-Za-z0-9._-]{0,62})$/.exec(p);
    if (mt) return this.mcpTokenAction(who, roles, mt[1]!, b);
    // the Hyperhands service (SPEC §5.14): link with a one-time code and the consent, change what it sees, revoke
    const hh = /^\/api\/hyperhands\/(link|scopes|revoke|message)$/.exec(p);
    if (hh) {
      const link = this.link();
      // writing to the team is for anyone signed in; linking, scopes and disconnecting as with connections
      if (hh[1] === 'message') return this.linking(() => link.say(who.name, typeof b.text === 'string' ? b.text : '', str('replyTo')));
      this.mayConnect(who, roles);
      const list = (k: string) => (Array.isArray(b[k]) ? (b[k] as unknown[]).map(String) : undefined);
      if (hh[1] === 'link') {
        if (b.consent !== true) throw new HttpError(400, 'consent: true, after the person read what the service will see');
        return this.linking(() => link.link(who.name, { code: str('code') ?? '', ...(str('url') ? { url: str('url')! } : {}), scopes: list('scopes') ?? [], accepts: list('accepts') ?? [] }));
      }
      if (hh[1] === 'scopes') {
        const scopes = list('scopes');
        if (!scopes) throw new HttpError(400, 'scopes: what the service may see');
        const accepts = list('accepts');
        return this.linking(() => link.setScopes(who.name, { scopes, ...(accepts ? { accepts } : {}) }));
      }
      return this.linking(() => link.revoke(who.name, str('why')));
    }
    const stk = /^\/api\/settings\/source-tokens\/([a-z0-9-]+)$/.exec(p);
    if (stk) {
      // as with connections: anyone signed in, unless the Policy lists approvers.connections
      const allowed = (this.policySpec()?.approvers as { connections?: string[] } | undefined)?.connections ?? [];
      if (allowed.length && ![who.name, ...roles].some((r) => allowed.includes(r))) throw new HttpError(403, `${who.name} may not change source tokens (${allowed.join(', ')} may)`);
      if (!this.o.sourceTokens) throw new HttpError(409, 'source tokens are not available on this server');
      const name = stk[1]!;
      const action = str('action');
      if (action === 'revoke') {
        if (!this.o.sourceTokens.remove(name)) throw new HttpError(404, `source ${name} has no token`);
        store.audit({ actor: who.name, kind: 'source.token', data: { source: name, change: 'revoked' } });
        return { name, token: null };
      }
      if (action !== 'rotate') throw new HttpError(400, 'action: rotate or revoke');
      if (!this.sourceTokenList().some((x) => x.name === name)) throw new HttpError(404, `no alertmanager source "${name}" with receive: true in force`);
      const had = this.o.sourceTokens.list().some((x) => x.name === name);
      const token = this.o.sourceTokens.add(name, [`source:${name}`], 'dopam_');
      store.audit({ actor: who.name, kind: 'source.token', data: { source: name, change: had ? 'rotated' : 'made' } });
      // shown once: only its hash is kept
      return { name, token, path: `api/sources/${name}/alertmanager` };
    }
    const sw = /^\/api\/settings\/operators\/(Source|Intake)\/([a-z0-9-]+)$/.exec(p);
    if (sw) {
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on: true or false');
      try { return this.settings().set(sw[1] as 'Source' | 'Intake', sw[2]!, b.on, who.name, str('why')); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(409, (e as Error).message); }
    }
    if (p === '/api/templates/plan' || p === '/api/templates/apply') {
      const req = {
        ...(str('template') ? { template: str('template')! } : {}), ...(str('pack') ? { pack: str('pack')! } : {}),
        inputs: b.inputs && typeof b.inputs === 'object' && !Array.isArray(b.inputs) ? b.inputs as Record<string, unknown> : {},
        withNeeds: b.withNeeds !== false,
      };
      if (p === '/api/templates/plan') return this.templating((t) => t.plan(req));
      const r = this.templating((t) => t.apply(req, who.name, str('why')));
      if (r.results.some((x) => x.status === 'proposed' || x.status === 'waiting')) res.statusCode = 202;
      return r;
    }
    if (p === '/api/templates/knowledge/plan' || p === '/api/templates/knowledge/apply') {
      const id = str('id');
      if (!id) throw new HttpError(400, 'id: the knowledge template');
      const inputs = b.inputs && typeof b.inputs === 'object' && !Array.isArray(b.inputs) ? b.inputs as Record<string, unknown> : {};
      if (p.endsWith('/plan')) return this.templating((t) => t.knowledgePlan(id, inputs));
      const k = this.kv();
      const r = this.templating((t) => t.knowledgeApply(id, inputs, who.name, (f) => k.draft(who.name, f, id), str('why')));
      if (r.results.some((x) => x.status === 'proposed' || x.status === 'waiting')) res.statusCode = 202;
      return r;
    }
    if (p === '/api/config/delete') {
      if (!str('kind') || !str('name')) throw new HttpError(400, 'kind and name');
      try { return this.settings().remove(str('kind')!, str('name')!, str('workspace'), who.name, str('why')); } catch (e) { throw new HttpError(422, (e as Error).message); }
    }
    if (p === '/api/config/check' || p === '/api/config/save' || p === '/api/config/revert') {
      const shared = b.shared === true ? { shared: true } : {};
      const input = typeof b.yaml === 'string' ? { yaml: b.yaml, ...shared } : b.doc && typeof b.doc === 'object' ? { doc: b.doc as Record<string, unknown>, ...shared } : undefined;
      try {
        if (p === '/api/config/check') {
          if (!input) throw new HttpError(400, 'yaml or doc');
          return this.settings().check(input);
        }
        if (p === '/api/config/save') {
          if (!input) throw new HttpError(400, 'yaml or doc');
          const r = this.settings().save(input, who.name, str('why'));
          if (r.status === 'proposed') res.statusCode = 202;
          return r;
        }
        const version = Number(b.version);
        if (!str('kind') || !str('name') || !Number.isInteger(version)) throw new HttpError(400, 'kind, name and version');
        return this.settings().revert(str('kind')!, str('name')!, str('workspace'), version, who.name, str('why'));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message);
      }
    }

    const pr = /^\/api\/settings\/proposals\/(\d+)\/(approve|reject)$/.exec(p);
    if (pr) {
      try {
        if (pr[2] === 'approve') return this.settings().approve(Number(pr[1]), who.name, roles, str('comment'), this.soloOf(who, b), this.anyoneOf(who));
        if (!str('comment')) throw new HttpError(400, 'a rejection needs a comment');
        this.settings().reject(Number(pr[1]), who.name, str('comment'));
        return { id: Number(pr[1]), status: 'rejected' };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(e instanceof SoloError || (e as { code?: string }).code === 'forbidden' || /may not/.test((e as Error).message) ? 403 : 409, (e as Error).message);
      }
    }

    // the outbox: a person sends a draft (their edit of it is the final text), writes it again, goes back, keeps an edit, discards it
    const oa = /^\/api\/outbox\/(\d+)\/(send|regenerate|restore|edit|discard)$/.exec(p);
    if (oa) {
      const id = Number(oa[1]);
      try {
        const d = oa[2] === 'send' ? await this.outbox.send(id, who.name, typeof b.text === 'string' ? b.text : undefined)
          : oa[2] === 'regenerate' ? await this.outbox.regenerate(id, who.name, str('instruction'))
            : oa[2] === 'restore' ? this.outbox.restore(id, who.name, Number(b.version))
              : oa[2] === 'edit' ? this.outbox.edit(id, who.name, typeof b.text === 'string' ? b.text : '')
                : this.outbox.discard(id, who.name);
        return this.outboxView(d);
      } catch (e) { throw outboxHttp(e); }
    }

    // the questions of tasks (SPEC §5.6.13): a person answers; each answer is saved as a fact unless unticked
    const qa = /^\/api\/questions\/(\d+)\/(answer|undo)$/.exec(p);
    if (qa) {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not answer: questions of a task are answered by the profile's own people`);
      try {
        const id = Number(qa[1]);
        const a = qa[2] === 'answer' ? await op.answer(id, who.name, { answers: b.answers, save: b.save }) : op.undoAnswerFact(id, Number(b.fact), who.name);
        void this.kick(a.task);
        return askView(a, op.knowledgeTree(), store.getTask(a.task)?.title);
      } catch (e) { if (e instanceof AskError) throw new HttpError(e.status, e.message); throw e; }
    }
    const ask = /^\/api\/asks\/(\d+)\/(send|regenerate|not-ours|review)$/.exec(p);
    if (ask) {
      const id = Number(ask[1]);
      const a = store.getAsk(id);
      if (!a || a.workspace !== this.o.workspace) throw new HttpError(404, `ask ${id} not found`);
      if (ask[2] === 'not-ours') {
        if (!store.closeAsk(id, 'not-ours')) throw new HttpError(409, `ask ${id} is ${a.status}`);
        store.audit({ actor: who.name, kind: 'ask.not-ours', data: { ask: id } });
        return store.getAsk(id);
      }
      const replier = typeof this.o.replier === 'function' ? this.o.replier(a) : this.o.replier;
      if (!replier) throw new HttpError(409, 'Slack is not connected');
      try {
        if (ask[2] === 'send') return await replier.send(id, who.name, str('text'));
        if (ask[2] === 'regenerate') return await replier.draft(a, true);
        const verdict = str('verdict');
        if (verdict !== 'good' && verdict !== 'corrected' && verdict !== 'deleted') throw new HttpError(400, 'verdict: good, corrected or deleted');
        return await replier.review(id, who.name, verdict, str('text'));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, (e as Error).message);
      }
    }

    // quick answers, accept all, the auto-apply policy and the second opinion's cards: a person in the dashboard answers
    // (and starts the wording or a check, which spend); never a seat or an API token
    if (p.startsWith('/api/knowledge/quick/')) {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not answer review questions: a person of the profile answers them, never an MCP token or the Hyperhands service`);
      if (!this.o.noAuth && !this.viewer(who).dashboard) throw new HttpError(403, 'review questions are answered in the dashboard by a person signed in there, not with an API token');
    }
    // Ask a person (the Context's gap card): the same ask as ask_person's, to the service's owners; a person only, no model
    if (p === '/api/knowledge/ask') {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not ask people: a person of the profile asks, never an MCP token or an agent`);
      if (!this.o.noAuth && !this.viewer(who).dashboard) throw new HttpError(403, 'a person signed in to the dashboard asks, not an API token');
      const task = typeof b.task === 'string' && b.task.trim() ? b.task.trim() : undefined;
      if (task && !isTaskKey(task)) throw new HttpError(400, 'task: a task key');
      const service = typeof b.service === 'string' && b.service.trim() ? b.service.trim() : undefined;
      try {
        const a = op.askPeople(who.name, { ...(task ? { task } : {}), ...(service ? { service } : {}), question: b.question, to: b.to });
        return askView(a, op.knowledgeTree(), a.task ? store.getTask(a.task)?.title : undefined);
      } catch (e) { if (e instanceof AskError) throw new HttpError(e.status, e.message); throw e; }
    }
    if (p.startsWith('/api/knowledge/') || /^\/api\/tasks\/[^/]+\/service$/.test(p)) return this.knowing(() => this.knowledgePost(p, b, who.name));
    if (p === '/api/kill') {
      const key = `workspace:${this.o.workspace}`;
      if (b.on === true) {
        const reason = str('reason');
        if (!reason) throw new HttpError(400, 'the kill switch needs a reason');
        store.addDeny(key, `${reason} (${who.name})`);
        store.audit({ actor: who.name, kind: 'kill.on', data: { workspace: this.o.workspace, reason } });
        // running steps stop now; new commands and mints are refused by the deny list
        for (const t of store.listTasks({ workspace: this.o.workspace, states: ['Executing', 'Verifying'] })) await op.stop(t.key, who.name, `kill switch: ${reason}`);
        // and what a waiting task still holds (minted for an earlier step): nothing stays valid until it expires
        const revoked = await op.revokeAll(who.name, `kill switch: ${reason}`);
        if (revoked) store.audit({ actor: who.name, kind: 'kill.revoked', data: { workspace: this.o.workspace, leases: revoked } });
      } else if (b.on === false) {
        // anyone may stop everything; starting again is for the people who approve changes (security review 0.1, M2)
        const ap = this.policySpec()?.approvers?.W1 ?? [];
        if (ap.length && !roles.some((r) => ap.includes(r))) throw new HttpError(403, `only W1 approvers (${ap.join(', ')}) turn the kill switch off`);
        store.removeDeny(key);
        store.audit({ actor: who.name, kind: 'kill.off', data: { workspace: this.o.workspace } });
      } else throw new HttpError(400, 'on: true or false');
      return { killed: store.isDenied([key]) ?? null };
    }
    throw new HttpError(404, 'not found');
  }

  // ---------------------------------------------------------------- decisions (SPEC §5.15)
  /** Who looks at decisions: a person in the dashboard (a session) answers; an API token (a script) only reads. */
  private viewer(who: Who): { by: string; roles: string[]; dashboard: boolean } {
    // a terminal a person signed in (dop login) is that person, as the dashboard is
    return { by: who.name, roles: [who.name, ...who.roles], dashboard: who.via === 'cookie' || who.via === 'device' };
  }

  // ---------------------------------------------------------------- the DOP Cluster Agent (cluster-hub.ts, SPEC §5.10.16)
  private hub(): ClusterHub {
    if (!this.o.clusters) throw new HttpError(404, 'other clusters are not set up on this server (DOP_CLUSTER_AGENTS=off)');
    return this.o.clusters;
  }

  private clustering<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof ClusterError ? new HttpError(e.status, e.message) : e; }
  }

  /** This profile's public address: the Workspace's dashboardUrl, else the address the request came to; always /w/<profile>. */
  private publicBase(req: http.IncomingMessage): string {
    const set = dashboardUrl(this.catalogue, this.o.workspace);
    if (set) return `${set}/w/${this.o.workspace}`;
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0]!.trim();
    const fwd = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim();
    const proto = fwd === 'http' || fwd === 'https' ? fwd : localHost(host) ? 'http' : 'https';
    return `${proto}://${host}/w/${this.o.workspace}`;
  }

  private async clusterAgent(req: http.IncomingMessage, res: http.ServerResponse, method: string, call: string, code?: string): Promise<unknown> {
    const hub = this.hub();
    if (code !== undefined) {
      if (method !== 'GET') throw new HttpError(405, 'GET the manifest', { Allow: 'GET' });
      const manifest = this.clustering(() => hub.install(code, req.socket.remoteAddress ?? '?', this.publicBase(req)));
      res.writeHead(200, { 'Content-Type': 'application/yaml; charset=utf-8' });
      res.end(manifest);
      return undefined;
    }
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    const max = 8 * 1024 * 1024;
    if (Number(req.headers['content-length'] ?? 0) > max) throw new HttpError(413, 'body too large');
    const parts: Buffer[] = [];
    let n = 0;
    for await (const c of req) { n += (c as Buffer).length; if (n > max) throw new HttpError(413, 'body too large'); parts.push(c as Buffer); }
    const raw = Buffer.concat(parts);
    let b: Record<string, unknown> = {};
    try { if (n) { const v = JSON.parse(raw.toString('utf8')) as unknown; if (v && typeof v === 'object' && !Array.isArray(v)) b = v as Record<string, unknown>; else throw new Error('not an object'); } } catch { throw new HttpError(400, 'the body must be a JSON object'); }
    const kind = call as 'hello' | 'poll' | 'report';
    const c = this.clustering(() => hub.verify(kind, req.headers, raw));
    if (kind === 'hello') return this.clustering(() => hub.hello(c, b));
    if (kind === 'report') return this.clustering(() => hub.report(c, b));
    const ac = new AbortController();
    const stop = () => ac.abort();
    req.on('close', stop);
    this.closing.signal.addEventListener('abort', stop);
    try { return await hub.poll(c, ac.signal); } catch (e) { throw e instanceof ClusterError ? new HttpError(e.status, e.message) : e; } finally { req.off('close', stop); this.closing.signal.removeEventListener('abort', stop); }
  }

  // ---------------------------------------------------------------- discover (docs/discover.md)
  private async discoverApi(req: http.IncomingMessage, method: string, p: string, who: Who, roles: string[]): Promise<unknown> {
    const d = this.o.discover;
    if (!d) throw new HttpError(404, 'discover is not set up on this server: start dop on your machine with `dop local up --discover` (docs/discover.md)');
    if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not use discover: only the profile's own people`);
    const wrap = async <T>(f: () => Promise<T>): Promise<T> => {
      try { return await f(); } catch (e) {
        if (e instanceof DiscoverError) throw new HttpError(e.status, e.message);
        if (e instanceof HttpError) throw e;
        if (e instanceof SeatError) throw new HttpError(403, e.message);
        throw new HttpError(409, (e as Error).message);
      }
    };
    if (method === 'GET') {
      if (p === '/api/discover') return wrap(() => d.view());
      if (p === '/api/discover/memory') return wrap(() => d.memoryPreview(who.name));
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req, 1024 * 1024);
    if (p === '/api/discover/seen') return wrap(() => d.markSeen(who.name));
    if (p === '/api/discover/propose') return wrap(() => d.propose(who.name, roles, b.picks, typeof b.why === 'string' && b.why.trim() ? b.why.trim().slice(0, 300) : undefined));
    if (p === '/api/discover/memory/import') return wrap(() => d.memoryImport(who.name, roles, b.items));
    throw new HttpError(404, 'not found');
  }

  // ---------------------------------------------------------------- a person's own: preferences, profile export and import
  private mayPrefs(who: Who): boolean { try { this.person(who, 'keep preferences'); return true; } catch { return false; } }

  /** A person of this profile: signed in to the dashboard (with a code, or without sign-in on localhost) or a terminal; never a token or a seat. */
  private person(who: Who, what: string): void {
    if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not ${what}: only the profile's own people`);
    if (who.via === 'bearer') throw new HttpError(403, `an API token may not ${what}: a person signed in to the dashboard or with dop login does`);
    if (who.via === 'cookie' && !who.code && !this.o.noAuth) throw new HttpError(403, `a dashboard session opened with a token may not ${what}: sign in with your name and one-time code`);
  }

  /**
   * A fresh one-time code of this person, typed now (an encrypted export with secrets): a session that is hours old,
   * or a terminal signed in weeks ago, is not enough on its own. A wrong code counts like a wrong sign-in.
   */
  private freshCode(who: Who, code: unknown, what: string): void {
    if (this.o.noAuth || !this.o.users) throw new HttpError(403, `${what} needs a person who signs in with a one-time code; this server has no such sign-in`);
    if (typeof code !== 'string' || !code.trim()) throw new HttpError(403, `${what} needs a fresh one-time code (totp), typed now`);
    const r = this.o.users.verify(who.name, code.trim());
    if (!r.ok) {
      this.o.store.audit({ actor: who.name, kind: 'api.signin.refused', data: { why: r.why, for: what, ...(who.device ? { device: who.device } : {}) } });
      throw new HttpError(403, r.why === 'reused' ? 'this code was used already; wait for the next one' : r.why === 'locked' ? 'too many wrong codes; wait ten minutes' : 'wrong one-time code');
    }
  }

  private decryptTries = new Map<string, number[]>();

  private async personal(req: http.IncomingMessage, method: string, p: string, url: URL, who: Who, roles: string[]): Promise<unknown> {
    if (p === '/api/me/prefs') {
      this.person(who, 'keep preferences');
      if (!this.o.prefs) throw new HttpError(404, 'preferences are kept in the browser on this server');
      try {
        if (method === 'GET') return this.o.prefs.get(who.name, this.o.workspace);
        if (method !== 'PUT') throw new HttpError(405, 'GET or PUT', { Allow: 'GET, PUT' });
        const b = await this.body(req);
        return this.o.prefs.put(who.name, this.o.workspace, { global: b.global, profile: b.profile }, b.migrate === true);
      } catch (e) { throw e instanceof PrefError ? new HttpError(e.status, e.message) : e; }
    }
    const t = this.o.transfer;
    if (!t) throw new HttpError(404, 'profile export and import are not set up on this server');
    const why = (e: unknown): Error => {
      if (e instanceof TransferError) return new HttpError(e.status, e.message);
      if (e instanceof HttpError) return e;
      if ((e as { code?: string }).code === 'forbidden' || e instanceof SeatError) return new HttpError(403, (e as Error).message);
      return new HttpError(409, (e as Error).message);
    };
    const tr = <T>(f: () => T): T => { try { return f(); } catch (e) { throw why(e); } };
    // the passphrase work (scrypt) runs off the main thread: other requests go on meanwhile
    const tra = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { throw why(e); } };
    if (method === 'GET') {
      if (p === '/api/profile/export') {
        this.person(who, 'export the profile');
        return tr(() => ({ name: this.o.workspace, ...t.exportYaml({ by: who.name, facts: url.searchParams.get('facts') === '1' }) }));
      }
      if (p === '/api/profile/imports') { this.person(who, 'see imports'); return t.requests(); }
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req, 12 * 1024 * 1024);
    if (p === '/api/profile/export/encrypted') {
      this.person(who, 'export the profile with its secrets');
      // a fresh code even from the dashboard: the file opens every credential of the profile
      this.freshCode(who, b.totp, 'an export with secrets');
      const r = await tra(() => t.exportEncrypted({ by: who.name, facts: b.facts === true, via: who.via === 'device' ? `device ${who.device}` : 'dashboard',
        ...(typeof b.passphrase === 'string' ? { passphrase: b.passphrase } : {}), ...(typeof b.recipient === 'string' ? { recipient: b.recipient } : {}) }));
      return { name: this.o.workspace, file: r.file.toString('base64'), bytes: r.file.length, sha256: r.sha256 };
    }
    if (p === '/api/profile/import/plan' || p === '/api/profile/import') {
      this.person(who, 'import into the profile');
      if (typeof b.file === 'string' && (b.passphrase || b.identity)) {
        // a passphrase is slow to try (scrypt), and ten tries in ten minutes are all one person gets
        const now = this.now();
        const tries = (this.decryptTries.get(who.name) ?? []).filter((x) => x > now - 10 * 60_000);
        if (tries.length >= 10) throw new HttpError(429, 'too many tries to open encrypted files; wait ten minutes');
        this.decryptTries.set(who.name, [...tries, now]);
      }
      const { bundle, encrypted } = await tra(() => t.read(b));
      if (p === '/api/profile/import/plan') return tr(() => t.plan(bundle, encrypted));
      return tr(() => t.propose(bundle, encrypted, who.name, roles, typeof b.why === 'string' ? b.why : undefined));
    }
    const ir = /^\/api\/profile\/imports\/(\d+)\/(approve|reject)$/.exec(p);
    if (ir) {
      this.person(who, 'decide an import');
      const id = Number(ir[1]);
      const comment = typeof b.comment === 'string' && b.comment.trim() ? b.comment.trim().slice(0, 500) : undefined;
      if (ir[2] === 'reject') return tr(() => t.reject(id, who.name, comment));
      let solo: SoloApproval | undefined;
      try { solo = this.soloOf(who, b); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(403, (e as Error).message); }
      return tr(() => t.approve(id, who.name, roles, { ...(comment ? { comment } : {}), ...(solo ? { solo } : {}), anyone: this.anyoneOf(who) }));
    }
    throw new HttpError(404, 'not found');
  }

  // ---------------------------------------------------------------- device sign-in (devices.ts, SPEC §11.3)
  private devs(): DeviceLogins {
    if (!this.o.devices || !this.o.users || this.o.noAuth) throw new HttpError(404, 'device sign-in is not set up on this server (it needs people who sign in with a code)');
    return this.o.devices;
  }

  private devicing<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof DeviceError ? new HttpError(e.status, e.message) : e; }
  }

  /** Only a person in the dashboard, signed in with their code, confirms a terminal: never a token or another terminal. */
  private deviceConfirmer(who: Who): void {
    if (who.via !== 'cookie' || !who.code) throw new HttpError(403, 'only a person signed in to the dashboard with a one-time code confirms a device (not a token, not another terminal)');
  }

  /** W1 approvers end anybody's device (a lost laptop); everybody else their own. */
  /** The roles that may manage people: the Policy's W1 approvers. */
  private adminRoles(): string[] { return this.policySpec()?.approvers?.W1 ?? []; }

  /** Every role this profile names (approvers of each tier, permission rules), for the People page's choices. */
  private peopleRoles(): string[] {
    const sp = this.policySpec() as { approvers?: Record<string, string[] | undefined> } | undefined;
    const set = new Set<string>();
    for (const v of Object.values(sp?.approvers ?? {})) for (const r of v ?? []) set.add(r);
    for (const u of this.o.users?.list() ?? []) for (const r of u.roles) if (!isSeat(r)) set.add(r);
    return [...set].sort();
  }

  /**
   * May this caller add, change or remove people? A person signed in with a code (dashboard or a terminal they signed
   * in) who holds a W1 approver role. Never a token, an MCP token, an agent or a Hyperhands seat. true, or why not.
   */
  private mayManagePeople(who: Who, roles: string[]): true | string {
    if (this.o.noAuth || !(this.o.users instanceof People)) return 'this server has no sign-in with a code';
    if ((who.via !== 'cookie' && who.via !== 'device') || !who.code || isSeat(who.name) || roles.some(isSeat)) return 'only a person signed in with a one-time code manages people; a token, an MCP token or an agent cannot';
    const ad = this.adminRoles();
    if (!ad.length) return 'the Policy names no W1 approvers, so nobody manages people here';
    if (!roles.some((r) => ad.includes(r))) return `only ${ad.join(' or ')} manages people`;
    return true;
  }

  private peopleFor(who: Who, roles: string[]): People {
    const m = this.mayManagePeople(who, roles);
    if (m !== true) throw new HttpError(403, m);
    return this.o.users as People;
  }

  private rolesOf(x: unknown): string[] {
    const list = Array.isArray(x) ? x : typeof x === 'string' ? x.split(',') : [];
    const rs = [...new Set(list.filter((r): r is string => typeof r === 'string').map((r) => r.trim()).filter(Boolean))];
    if (rs.length > 10 || rs.some((r) => !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(r) || isSeat(r))) throw new HttpError(400, 'roles: up to 10 names of letters, digits, . _ -');
    return rs;
  }

  private mayEndDevices(who: Who, roles: string[]): boolean {
    if (who.via === 'bearer') return false;
    const ap = this.policySpec()?.approvers?.W1 ?? [];
    return ap.length > 0 && roles.some((r) => ap.includes(r));
  }

  private deviceTries = new Map<string, number[]>();
  /** start, token (poll) and refresh: no sign-in, a limit per address and one for everybody. */
  private async deviceOpen(req: http.IncomingMessage, method: string, p: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST');
    const d = this.devs();
    const b = await this.body(req, 4096);
    // the address as the proxy passed it on: shown to the person who confirms, and a limit per address
    const from = String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim() || (req.socket.remoteAddress ?? '?');
    const now = this.now();
    const tries = (this.deviceTries.get(from) ?? []).filter((t) => t > now - 60_000);
    // the address is the client's word behind a proxy: a limit for everybody as well
    const all = (this.deviceTries.get('*') ?? []).filter((t) => t > now - 60_000);
    if (tries.length >= 60 || all.length >= 1200) throw new HttpError(429, 'too many requests from this address; wait a minute');
    if (this.deviceTries.size > 10_000) this.deviceTries.clear();
    this.deviceTries.set(from, [...tries, now]);
    this.deviceTries.set('*', [...all, now]);
    return this.devicing(() => {
      if (p.endsWith('/start')) return d.start(b.device, from);
      if (p.endsWith('/refresh')) {
        const r = d.refresh(b.refresh, from);
        // the person may have been removed since: no new pair then
        if (!this.o.users!.list().some((u) => u.name === r.name)) { d.revokeAll(r.name, 'api', 'the person no longer signs in here'); throw new HttpError(401, 'the person of this session no longer signs in here'); }
        return r;
      }
      const r = d.poll(b.deviceCode, from);
      if (r.status === 'ok' && !this.o.users!.list().some((u) => u.name === r.name)) { d.revokeAll(r.name, 'api', 'the person no longer signs in here'); throw new HttpError(401, 'the person who confirmed no longer signs in here'); }
      return r;
    });
  }

  private deciding<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof DecisionError ? new HttpError(e.status, e.message) : e; }
  }

  /** Aborted when the caller goes away or the server closes: a long poll then ends at once. */
  private waitSignal(res: http.ServerResponse): AbortSignal {
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    return AbortSignal.any([gone.signal, this.closing.signal]);
  }

  /**
   * A waiting-owner item as this person acts on it where it is shown: the decision it links (with its options), the
   * proposals it names that still wait (Approve, Reject), the steps of the tasks it names that wait for approval.
   */
  private workFor(v: WorkView, who: Who): WorkView & { act?: { decision?: unknown; proposals: unknown[]; approvals: unknown[] } } {
    if (v.status !== 'waiting-owner' || !v.refs) return v;
    const viewer = this.viewer(who);
    const d = v.refs.decision?.pending ? this.o.store.getDecision(v.refs.decision.id) : undefined;
    const pv = this.proposalViewer(who);
    const proposals = this.o.settings ? v.refs.proposals.filter((x) => x.pending).map((x) => this.o.settings!.proposal(x.id, { open: pv.open, viewer: pv })).filter(Boolean) : [];
    const { store } = this.o;
    const approvals = v.refs.tasks.filter((t) => t.state === 'AwaitingApproval').map((t) => {
      const plan = store.getPlan(t.key);
      const step = plan ? store.getSteps(t.key, plan.version).find((x) => x.state === 'awaiting-approval') : undefined;
      const ps = plan?.steps.find((x) => x.id === step?.step);
      return step ? { task: t.key, title: t.title, step: step.step, ...(ps?.tier ? { tier: ps.tier } : {}), ...(ps?.do ? { does: ps.do } : {}) } : undefined;
    }).filter(Boolean);
    return { ...v, act: { ...(d ? { decision: this.decisions.view(d, viewer) } : {}), proposals, approvals } };
  }

  private working<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof WorkError ? new HttpError(e.status, e.message) : e; }
  }

  /** The work tools of MCP (SPEC §5.16), for this profile. */
  private mcpWork(): NonNullable<McpBackend['work']> {
    const w = this.work;
    const wrap = <T>(f: () => T): T => {
      try { return f(); } catch (e) { if (e instanceof WorkError) throw new McpToolError(e.message); throw e; }
    };
    const quota = (actor: McpActor) => { if (!this.o.store.takeQuota(`mcp-work:${actor.name}`, 1, 600, 600 / 3600)) throw new McpToolError('at most 600 work reports an hour for one caller'); };
    return {
      start: (actor, a) => wrap(() => {
        quota(actor);
        const r = w.start(actor.name, a);
        return { item: r.item, created: r.created, note: r.created ? 'on the board "Our development" in the Inbox; report with work_update, end with work_done' : 'started before with this key: the same item' };
      }),
      update: (actor, ref, a) => wrap(() => { quota(actor); return w.update(actor.name, ref, a); }),
      done: (actor, ref, a) => wrap(() => { quota(actor); return w.done(actor.name, ref, a); }),
      // the log has its own budget: a shipper sends a batch every few seconds while an agent works
      log: (actor, ref, lines) => wrap(() => {
        if (!this.o.store.takeQuota(`mcp-worklog:${actor.name}`, 1, 2400, 2400 / 3600)) throw new McpToolError('at most 2,400 log calls an hour for one caller: send more lines a call');
        return w.log(actor.name, ref, lines);
      }),
      messages: (actor, ref, since) => wrap(() => w.messages(actor.name, ref, since)),
      list: (actor, f) => wrap(() => ({ items: w.list({ group: f.status, ...(f.product ? { product: f.product } : {}), ...(f.mine ? { createdBy: actor.name } : {}), limit: f.limit }).map((x) => w.view(x)) })),
    };
  }

  /** The decision tools of MCP, for this profile. */
  private mcpDecisions(): NonNullable<McpBackend['decisions']> {
    const d = this.decisions;
    const wrap = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof DecisionError) throw new McpToolError(e.message); throw e; } };
    return {
      ask: (actor, a) => wrap(() => {
        if (!this.o.store.takeQuota(`mcp-decision:${actor.name}`, 1, 20, 20 / 3600)) throw new McpToolError('at most 20 questions an hour for one caller');
        const opt = Array.isArray(a.options) ? a.options : a.options === undefined ? undefined : 'bad';
        if (opt === 'bad') throw new McpToolError('options is a list');
        const ask: DecisionAsk = {
          title: a.title as string, question: a.question as string, context: a.context as string, options: opt as DecisionAsk['options'],
          allowText: a.allow_text as boolean, urgency: a.urgency as DecisionAsk['urgency'], answerers: a.answerers as string[], due: a.due as string,
          tags: a.tags as string[], product: a.product as string, key: a.key as string,
        };
        for (const k of Object.keys(ask) as (keyof DecisionAsk)[]) if (ask[k] === undefined) delete ask[k];
        const r = d.ask(actor.name, ask);
        return { decision: r.decision, created: r.created, note: r.created ? 'in the Inbox of the people who may answer; wait with get_decision wait_seconds' : 'asked before with this key: the same decision' };
      }),
      list: async (actor, f, signal) => {
        const look = () => {
          const all = wrap(() => d.list({ status: f.status as 'all', ...(f.since !== undefined ? { since: f.since } : {}), ...(f.mine ? { createdBy: actor.name } : {}), limit: f.limit }));
          return f.since !== undefined && f.wait && !all.length ? undefined : all;
        };
        const found = (await d.until(look, f.wait, this.anySignal(signal))) ?? [];
        return { decisions: found.map((x) => d.view(x)), cursor: Math.max(f.since ?? 0, ...found.map((x) => x.updated)) };
      },
      get: async (_actor, id, wait, signal, after) => {
        const first = wrap(() => d.get(id));
        const ready = (n: typeof first) => (after !== undefined ? n.revision > after : n.status !== 'open');
        const x = ready(first) || !wait ? first : (await d.until(() => { const n = d.get(id); return ready(n) ? n : undefined; }, wait, this.anySignal(signal))) ?? d.get(id);
        return d.view(x);
      },
      cancel: (actor, id, reason) => wrap(() => d.cancel(id, actor.name, reason, (x) => (x.createdBy === actor.name ? undefined : `${actor.name} may cancel only its own decisions (this one was asked by ${x.createdBy})`))),
    };
  }

  private anySignal(s?: AbortSignal): AbortSignal { return s ? AbortSignal.any([s, this.closing.signal]) : this.closing.signal; }

  // ---------------------------------------------------------------- MCP (SPEC §5.3 b) and the Hyperhands link (§5.14)
  private mcp?: DopMcpServer;
  private readonly mcpRedact = makeRedactor();
  private mcpRefusedAt = 0;

  /** The MCP server of this profile: /api/mcp and the Hyperhands link answer through it, with the caller's scopes. */
  mcpServer(): DopMcpServer {
    this.mcp ??= new DopMcpServer(this.mcpBackend(), { version: buildInfo().version, now: this.now });
    return this.mcp;
  }

  /** POST /api/mcp: one JSON-RPC message, answered as JSON (Streamable HTTP without an event stream or a session). */
  private async mcpHttp(req: http.IncomingMessage, res: http.ServerResponse, method: string): Promise<unknown> {
    if (!this.o.mcpTokens) throw new HttpError(404, 'MCP is not served by this install');
    // a web page must not reach it through the person's browser (DNS rebinding): an Origin, when sent, is this address
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let same = false;
      try { same = new URL(origin).host === req.headers.host; } catch { /* not a URL: refused */ }
      if (!same) throw new HttpError(403, 'MCP answers no request from another origin');
    }
    if (method !== 'POST') throw new HttpError(405, 'POST one JSON-RPC message; this server opens no event stream and keeps no session', { Allow: 'POST' });
    const auth = req.headers.authorization ?? '';
    const t = /^Bearer\s+\S/i.test(auth) ? this.o.mcpTokens.verify(auth.replace(/^Bearer\s+/i, '').trim()) : undefined;
    if (!t) {
      // one audit row a minute at most: a stranger's tries must not fill the audit
      if (this.mcpRefusedAt < this.now() - 60_000) { this.mcpRefusedAt = this.now(); this.o.store.audit({ actor: 'api', kind: 'mcp.refused', data: { why: auth ? 'token' : 'no token' } }); }
      throw new HttpError(401, 'an MCP token is needed (Settings → Access → Tokens for dop → MCP, or dop admin api token add-mcp <name>)', { 'WWW-Authenticate': 'Bearer' });
    }
    const version = req.headers['mcp-protocol-version'];
    if (typeof version === 'string' && !['2025-11-25', '2025-06-18', '2025-03-26'].includes(version)) throw new HttpError(400, `MCP protocol ${version.slice(0, 20)} is not spoken here (2025-11-25, 2025-06-18, 2025-03-26)`);
    if (!this.o.store.takeQuota(`mcp:${t.name}`, 1, 120, 2)) throw new HttpError(429, 'at most 120 MCP calls at once and 2 a second for one token', { 'Retry-After': '5' });
    const msg = await this.body(req, 256 * 1024);
    const actor: McpActor = { name: `mcp:${t.name}`, scopes: t.roles.filter((r) => r.startsWith('scope:')).map((r) => r.slice(6)).filter(isMcpScope) };
    const out = await this.mcpServer().handle(msg as RpcMessage, actor, this.waitSignal(res));
    if (!out) { res.writeHead(202); res.end(); return undefined; }
    return out;
  }

  /** What the MCP tools read and do, for this profile only. */
  mcpBackend(): McpBackend {
    const { store } = this.o;
    const ws = this.o.workspace;
    const red = (s: string) => this.mcpRedact(s);
    const mine = (key: string) => { const t = store.getTask(key); return t && t.workspace === ws ? t : undefined; };
    return {
      tasks: ({ state, limit }) => { let etaOf: Map<string, EtaView | null> | undefined; return store.listTasks({ workspace: ws, ...(state ? { states: [state as TaskState] } : {}) })
        .sort((a, b) => b.updated - a.updated).slice(0, limit)
        .map((t, _i, page) => { const v = (etaOf ??= this.estimates().views(page)).get(t.key); return { key: t.key, title: t.title, state: t.state, ...(t.playbook ? { playbook: t.playbook } : {}), ...(t.env ? { env: t.env } : {}), ...(t.requester ? { requester: t.requester } : {}), created: t.created, updated: t.updated,
          ...(v ? { eta: etaText(v), etaMinutes: { p50: Math.round(v.p50 / 60_000), p80: Math.round(v.p80 / 60_000), ...(v.remaining ? { left: Math.round(v.remaining.p50 / 60_000) } : {}), basis: v.basisText, confidence: v.confidence } } : {}) }; }) },
      task: (key) => {
        if (!mine(key)) return undefined;
        const v = this.taskView(key);
        const blocked = v.task.state === 'Blocked' ? this.inbox().blocked.find((b) => b.task === key) : undefined;
        return {
          task: { key: v.task.key, title: v.task.title, state: v.task.state, playbook: v.task.playbook ?? null, env: v.task.env ?? null, requester: v.task.requester ?? null, created: v.task.created, updated: v.task.updated, eta: etaText(v.eta) },
          plan: v.plan ? { version: v.plan.version, steps: v.plan.steps.map((s) => ({ id: s.id, do: s.do, tier: s.tier, ...(s.change ? { change: `${s.change.action} ${s.change.kind} ${s.change.namespace}/${s.change.name}` } : {}) })) } : null,
          steps: v.steps.map((s) => ({ step: s.step, state: s.state, tier: s.tier, updated: s.updated })),
          approvals: (v.approvals as { step: string; decision: string; by: string; at: number; comment?: string }[]).map((a) => ({ step: a.step, decision: a.decision, by: a.by, at: a.at, ...(a.comment ? { comment: a.comment } : {}) })),
          comments: (v.comments as { author?: string; text?: string; at?: number }[]).slice(-30).map((c) => ({ author: c.author ?? null, at: c.at ?? null, text: String(c.text ?? '').slice(0, 4000) })),
          ...(blocked ? { blocked: { reason: 'reason' in blocked ? blocked.reason : null, ...('cause' in blocked ? { cause: blocked.cause, fix: blocked.fix } : {}) } } : {}),
          spentUsd: v.spent,
        };
      },
      findings: (status) => store.listFindings({ workspace: ws, status: status as 'open' }).map((f) => ({
        id: f.id, key: f.key, kind: f.kind, title: f.title, severity: findingSeverity(f), proposal: f.proposal, hours: f.hours, first: f.first, last: f.last, seen: f.seen, status: f.status, ...(f.ticket ? { ticket: f.ticket } : {}),
      })),
      approvals: () => {
        const ib = this.inbox();
        return {
          steps: ib.approvals.map((a) => ({ task: a.task, title: a.title, step: a.step ?? null, tier: a.tier ?? null, does: a.does ?? null, env: a.env ?? null, requester: a.requester ?? null, fourEyes: a.fourEyes, since: a.since, ...(a.change ? { change: `${a.change.action} ${a.change.object}` } : {}) })),
          waiting: { decisions: this.decisions.list({ status: 'open', limit: 1000 }).length, settings: ib.config.length, sql: ib.sql.length, commands: ib.sshCommands.length, issues: ib.issues.length, messages: ib.outbox.length, profiles: ib.profiles },
          note: 'Approvals are made by this profile\'s own people in the dashboard; nothing approves through MCP.',
        };
      },
      health: () => {
        const tasks = store.listTasks({ workspace: ws });
        const byState: Record<string, number> = {};
        for (const t of tasks) byState[t.state] = (byState[t.state] ?? 0) + 1;
        const comps = this.pollers.view().components;
        const lic = this.o.licence?.() ?? { mode: 'off' as const };
        return {
          workspace: ws, build: buildInfo(), dryRun: !this.writes(), killSwitch: !!store.isDenied([`workspace:${ws}`]), licence: licenceView(lic).mode, readOnly: readOnlyReason(lic) ?? null,
          tasks: byState, waitingApprovals: byState.AwaitingApproval ?? 0,
          pollers: { on: comps.filter((c) => c.on).length, failing: comps.filter((c) => c.on && c.last && !c.last.ok).map((c) => c.name) },
          credentials: (this.o.health?.() ?? []).map((c) => ({ credential: c.credential, ok: c.ok, checked: c.checked, at: c.at, ...(c.ok ? {} : { error: red(String(c.error ?? '')).slice(0, 200) }) })),
          at: this.now(),
        };
      },
      knowledge: (query, limit) => this.o.knowledge ? this.o.knowledge.search(query, limit) : [],
      comment: (actor, key, text, kind) => {
        const t = mine(key);
        if (!t) throw new Error(`no task ${key} in this profile`);
        if (t.state === 'Done' || t.state === 'Failed') throw new Error(`${key} is ${t.state}: open a new task instead`);
        if (!store.takeQuota(`mcp-write:${actor.name}`, 1, 30, 30 / 3600)) throw new Error('at most 30 messages and new tasks an hour for one caller');
        const id = `${actor.name}-${createHash('sha256').update(`${key}\0${text}\0${this.now()}\0${Math.random()}`).digest('hex').slice(0, 12)}`;
        store.audit({ task: key, actor: actor.name, kind: 'ticket.comment', data: { id, author: actor.name, at: this.now(), text: red(text).slice(0, 4000), via: actor.name.split(':')[0], ...(kind === 'plan' ? { proposal: 'plan' } : {}) } });
        // a question dop asked waits for this answer: the task goes on
        if (t.state === 'Clarifying') void this.kick(key);
        return { task: key, id, note: kind === 'plan' ? 'written on the task; the planner considers it, the tiers decide what waits for approval' : 'written on the task' };
      },
      openTask: (actor, i) => {
        if (!store.takeQuota(`mcp-write:${actor.name}`, 1, 30, 30 / 3600)) throw new Error('at most 30 messages and new tasks an hour for one caller');
        const prefix = actor.name.startsWith('hyperhands:') ? 'HH' : 'MCP';
        const re = new RegExp(`^${prefix}-(\\d+)$`);
        const n = 1 + Math.max(0, ...store.listTasks({ workspace: ws }).map((t) => Number(re.exec(t.key)?.[1] ?? 0)));
        const key = `${prefix}-${n}`;
        const t = this.o.operator.intake({ key, title: i.title, ...(i.body ? { body: i.body } : {}), requester: actor.name }, actor.name);
        if (!t) throw new Error(`${key} was taken already; try again`);
        void this.kick(key);
        return { task: key, state: t.state };
      },
      writesBlocked: () => {
        const ro = this.o.licence ? readOnlyReason(this.o.licence()) : undefined;
        if (ro) return ro;
        return store.isDenied([`workspace:${ws}`]) ? 'the kill switch is on' : undefined;
      },
      audit: (actor, kind, data, task) => { store.audit({ actor, kind, data, ...(task ? { task } : {}) }); },
      decisions: this.mcpDecisions(),
      work: this.mcpWork(),
      readOnly: () => (this.o.licence ? readOnlyReason(this.o.licence()) : undefined),
    };
  }

  /** The form of Settings → Cloud accounts: the resource as YAML and the templates to run in the cloud. Nothing is saved. */
  private cloudTemplates(b: Record<string, unknown>): unknown {
    const iss = this.o.issuer ?? this.o.cloud?.issuer;
    const name = typeof b.name === 'string' ? b.name : '';
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) throw new HttpError(400, 'name: lower case letters, digits and dashes');
    const doc = { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'CloudAccount', metadata: { name, workspace: this.o.workspace }, spec: b.spec };
    const c = this.settings().check({ doc: doc as Record<string, unknown> });
    if (!c.ok) throw new HttpError(422, c.errors.join('; '));
    const spec = (c.doc as { spec: import('@devops-operator/resources').CloudAccount['spec'] }).spec;
    const yaml = cloudAccountYaml({ workspace: this.o.workspace, name, spec });
    // without an issuer the templates still show the shape, with a placeholder address
    return { yaml, tier: c.tier, why: c.why, issuer: iss?.issuer ?? null, ...cloudTemplates({ issuer: iss?.issuer ?? 'https://dop.example.com', workspace: this.o.workspace, name, spec }) };
  }

  private async monitoringQuery(b: Record<string, unknown>, by: string): Promise<unknown> {
    const m = this.o.monitoring;
    if (!m || !m.enabled) throw new HttpError(409, 'no monitoring connection here: add one in Sources → Systems → List');
    const v = (k: string) => (typeof b[k] === 'string' ? (b[k] as string).trim() : '');
    const ctx = { by, ...(v('task') ? { task: v('task') } : {}) };
    const conn = v('connection') || undefined;
    try {
      if (v('kind') === 'logs') { const r = await m.logs({ connection: conn, query: v('query'), since: v('since') || undefined, limit: v('limit') || undefined }, ctx); return { kind: 'logs', connection: r.connection, query: r.query, lines: r.lines.slice(0, 100), more: r.more, text: m.logsText(r) }; }
      if (v('kind') === 'range') {
        const r = await m.range({ connection: conn, query: v('query'), start: v('start') || undefined, step: v('step') || undefined }, ctx);
        return { kind: 'range', connection: r.connection, query: r.query, start: r.start, end: r.end, step: r.step, series: r.result.series.slice(0, 10).map((x) => ({ labels: labelText(x.labels), ...stats(x.points), points: downsample(x.points.filter((q) => Number.isFinite(q[1])), 60) })), count: r.result.series.length, text: m.rangeText(r) };
      }
      const r = await m.instant({ connection: conn, query: v('query') }, ctx);
      return { kind: 'instant', connection: r.connection, query: r.query, time: r.time, series: r.result.series.slice(0, 20).map((x) => ({ labels: labelText(x.labels), value: x.points[0]?.[1] ?? null })), count: r.result.series.length, text: m.instantText(r) };
    } catch (e) {
      if (e instanceof MonError) throw new HttpError(422, makeRedactor()(e.message));
      throw e;
    }
  }

  /** Who may make MCP tokens and link the Hyperhands service: as with connections (anyone signed in, unless approvers.connections). */
  private mayConnect(who: Who, roles: string[]): void {
    const allowed = (this.policySpec()?.approvers as { connections?: string[] } | undefined)?.connections ?? [];
    if (allowed.length && ![who.name, ...roles].some((r) => allowed.includes(r))) throw new HttpError(403, `${who.name} may not change connections (${allowed.join(', ')} may)`);
  }

  private mcpTokenList() {
    return (this.o.mcpTokens?.list() ?? []).map((t) => ({ name: t.name, scopes: t.roles.filter((r) => r.startsWith('scope:')).map((r) => r.slice(6)), created: t.created }));
  }

  /** Settings → Access → Tokens for dop → MCP: make (shown once) or revoke a token with its scopes. */
  private mcpTokenAction(who: Who, roles: string[], name: string, b: Record<string, unknown>) {
    this.mayConnect(who, roles);
    const t = this.o.mcpTokens;
    if (!t) throw new HttpError(404, 'MCP is not served by this install');
    if (b.action === 'revoke') {
      if (!t.remove(name)) throw new HttpError(404, `no MCP token ${name}`);
      this.o.store.audit({ actor: who.name, kind: 'mcp.token', data: { name, change: 'revoked' } });
      return { name, token: null };
    }
    if (b.action !== 'make') throw new HttpError(400, 'action: make or revoke');
    const asked = Array.isArray(b.scopes) ? (b.scopes as unknown[]).map(String) : READ_SCOPES;
    const bad = asked.filter((x) => !isMcpScope(x));
    if (bad.length) throw new HttpError(400, `unknown scope ${bad.join(', ')} (${MCP_SCOPES.join(', ')})`);
    if (!asked.length) throw new HttpError(400, 'at least one scope');
    const scopes = [...new Set(asked)] as McpScope[];
    const had = t.list().some((x) => x.name === name);
    let token: string;
    try { token = t.add(name, scopes.map((x) => `scope:${x}`), 'dopmcp_'); } catch (e) { throw new HttpError(400, (e as Error).message); }
    this.o.store.audit({ actor: who.name, kind: 'mcp.token', data: { name, change: had ? 'rotated' : 'made', scopes } });
    return { name, token, scopes, path: 'api/mcp' };
  }

  private link(): HyperhandsLink {
    if (!this.o.hyperhands) throw new HttpError(404, 'the Hyperhands service link is not available in this install');
    return this.o.hyperhands;
  }

  private async linking<T>(f: () => T | Promise<T>): Promise<T> {
    try { return await f(); } catch (e) {
      if (e instanceof HttpError) throw e;
      const status = (e as { status?: number }).status;
      throw new HttpError(typeof status === 'number' ? status : 409, (e as Error).message);
    }
  }

  /** Audit rows as they are written. The event id is the row's seq; a reconnect resumes after Last-Event-ID. */
  private dbing<T>(f: (d: DbService) => T): T {
    if (!this.o.db) throw new HttpError(404, 'database tools are not set up in this install');
    try { return f(this.o.db); } catch (e) { throw e instanceof DbError ? new HttpError(e.status, e.message) : e; }
  }

  private async issuing<T>(f: (x: ChatIssues) => T | Promise<T>): Promise<T> {
    if (!this.o.chatIssues) throw new HttpError(404, 'issues from the chat are not set up in this install');
    try { return await f(this.o.chatIssues); } catch (e) { throw e instanceof ChatIssueError || e instanceof ChatError ? new HttpError(e.status, e.message) : e; }
  }

  private chatting<T>(f: (c: ChatService) => T): T {
    if (!this.o.chat) throw new HttpError(404, 'the chat is not set up in this install');
    try { return f(this.o.chat); } catch (e) { throw e instanceof ChatError ? new HttpError(e.status, e.message) : e; }
  }

  /** A session as the dashboard shows it: running only while its task is active and it has not ended. */
  private sessionView(x: SessionSummary, t?: Task) {
    const task = t ?? this.o.store.getTask(x.task);
    const running = !x.ended && !!task && ACTIVE.includes(task.state);
    return { ...x, title: task?.title ?? '', state: task?.state ?? null, running, ...(x.ended || running ? {} : { outcome: task ? `${task.state}` : 'gone' }) };
  }

  /** Fleet → Workers: the workers running now, each with its screen. */
  private async workersView() {
    const running = this.o.operator.sessions.running().map((x) => this.sessionView(x)).filter((x) => x.running && x.workspace === this.o.workspace);
    const pools = this.o.workerPools ? await this.o.workerPools().catch(() => []) : [];
    return { workers: running, wip: this.o.wip ?? null, keepDays: this.o.operator.sessions.keepDays, now: this.now(), pools };
  }

  /**
   * Fleet → Worker history, its first line: when a worker last ran, and the tasks since then that never got one. A
   * task that ends before its worker starts (stopped while it asked, answered without a plan) leaves no session, so
   * the history alone looks stuck: these say why. Ended ones with the reason of their last move (newest 20), the
   * others only counted (they wait for an answer, an approval or a slot).
   */
  private sinceLastWorker() {
    const { store, workspace } = this.o;
    const newest = store.listSessions({ workspace, limit: 1 })[0];
    const lastRun = newest ? Math.max(newest.started, newest.ended ?? newest.updated) : null;
    const fresh = store.listTasks({ workspace }).filter((t) => (lastRun === null || t.created > lastRun) && !store.getSession(t.key));
    const done = fresh.filter((t) => t.state === 'Done' || t.state === 'Failed').sort((a, b) => b.updated - a.updated);
    const ended = done.slice(0, 20).map((t) => {
      const moved = [...store.auditOf(['task.state'], { task: t.key })].reverse()[0];
      const reason = (moved?.data as { reason?: string } | undefined)?.reason;
      return { key: t.key, title: t.title, state: t.state, at: t.updated, ...(reason ? { reason: String(reason) } : {}) };
    });
    return { lastRun, ended, endedCount: done.length, waiting: fresh.length - done.length };
  }

  private sessionsHistory(limit: number, before?: number) {
    const all = this.o.store.listSessions({ workspace: this.o.workspace, limit: Math.max(1, Math.min(limit, 500)), ...(before !== undefined && Number.isFinite(before) ? { before } : {}) });
    return all.map((x) => this.sessionView(x)).filter((x) => !x.running);
  }

  /**
   * A task's session as it is written: SSE, event id = the event's seq; a reconnect resumes after Last-Event-ID (or
   * ?after=). An `end` event says the session ended; the stream stays open (a retry opens it again).
   */
  private sessionStream(req: http.IncomingMessage, res: http.ServerResponse, task: string, step?: string): void {
    const q = new URL(req.url ?? '/', 'http://x').searchParams;
    let cursor = Number(req.headers['last-event-id'] ?? q.get('after') ?? 0);
    if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;
    // tail=N on the first connect: only the newest N lines of the session, then everything new
    const tail = Number(q.get('tail') ?? 0);
    if (!req.headers['last-event-id'] && !q.has('after') && Number.isInteger(tail) && tail > 0) {
      const all = this.o.store.sessionEvents(task, { limit: 1_000_000, ...(step ? { step } : {}) });
      cursor = all.length > tail ? all[all.length - tail - 1]!.seq : 0;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 2000\n: session ${task}\n\n`);
    this.streams.add(res);
    let ended: number | undefined = -1;
    const tick = () => {
      for (;;) {
        const rows = this.o.store.sessionEvents(task, { after: cursor, limit: 500, ...(step ? { step } : {}) });
        for (const r of rows) {
          cursor = r.seq;
          res.write(`id: ${r.seq}\nevent: line\ndata: ${JSON.stringify(r)}\n\n`);
        }
        if (rows.length < 500) break;
      }
      const x = this.o.store.getSession(task);
      if (x && x.ended !== ended) {
        ended = x.ended;
        res.write(`event: session\ndata: ${JSON.stringify(this.sessionView(x))}\n\n`);
      }
    };
    const t = setInterval(tick, this.o.pollMs ?? 500);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    tick();
    const end = () => { clearInterval(t); clearInterval(ping); this.streams.delete(res); };
    req.on('close', end);
    res.on('error', end);
  }

  private sse(req: http.IncomingMessage, res: http.ServerResponse): void {
    let cursor = Number(req.headers['last-event-id'] ?? new URL(req.url ?? '/', 'http://x').searchParams.get('after') ?? NaN);
    if (!Number.isFinite(cursor)) cursor = auditTop(this.o.store);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 2000\n: devops-operator ${this.o.workspace}\n\n`);
    if (this.o.build) res.write(`event: hello\ndata: ${JSON.stringify({ build: this.o.build })}\n\n`);
    this.streams.add(res);
    // worker screens: only that a session got new lines (task and seq), no id, so the audit cursor stays as it is;
    // an open screen reads them (GET …/session?after=) — one stream for the page, whatever it shows
    let screens = this.o.store.lastSessionSeq();
    let logs = this.o.store.lastWorkLogSeq();
    const tick = () => {
      const rows = this.o.store.auditRows(cursor + 1, 200);
      for (const r of rows) {
        cursor = r.seq;
        if (r.task) { const t = this.o.store.getTask(r.task); if (t && t.workspace !== this.o.workspace) continue; }
        res.write(`id: ${r.seq}\nevent: audit\ndata: ${JSON.stringify(r)}\n\n`);
      }
      for (const x of this.o.store.sessionHeads(screens)) {
        if (x.seq > screens) screens = x.seq;
        const t = this.o.store.getTask(x.task);
        if (t && t.workspace !== this.o.workspace) continue;
        res.write(`event: screen\ndata: ${JSON.stringify(x)}\n\n`);
      }
      // a work item's log got lines: the item, the last seq and its newest line (stored redacted), for the open
      // Terminal and the Jobs list; no id, the audit cursor stays as it is
      for (const x of this.o.store.workLogHeads(logs)) {
        if (x.seq > logs) logs = x.seq;
        const w = this.o.store.getWork(x.item);
        if (!w || w.workspace !== this.o.workspace) continue;
        const l = this.o.store.workLogTail(x.item);
        res.write(`event: worklog\ndata: ${JSON.stringify({ item: x.item, seq: x.seq, ...(l ? { last: { at: l.at, stream: l.stream, text: l.text.split('\n')[0]!.slice(0, 240) } } : {}) })}\n\n`);
      }
    };
    const t = setInterval(tick, this.o.pollMs ?? 500);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    tick();
    const end = () => { clearInterval(t); clearInterval(ping); this.streams.delete(res); };
    req.on('close', end);
    res.on('error', end);
  }

  /** Every request: an exception thrown while answering is a 500 for that request, never the end of core. */
  private handle(req: http.IncomingMessage, res: http.ServerResponse, internal = false): void {
    try { this.dispatch(req, res, internal); } catch (e) {
      try {
        if (!res.headersSent) { res.writeHead(e instanceof URIError ? 400 : 500, { 'Content-Type': 'text/plain' }); res.end(e instanceof URIError ? 'bad request\n' : 'internal error\n'); }
        else res.destroy();
      } catch { /* the socket is gone */ }
      if (!(e instanceof URIError)) console.error(`request ${req.method} ${(req.url ?? '').slice(0, 200)} failed: ${(e as Error).message}`);
    }
  }

  private dispatch(req: http.IncomingMessage, res: http.ServerResponse, internal = false): void {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const url = new URL(req.url ?? '/', 'http://localhost');
    // dop's OIDC issuer (SPEC §5.18): public, at the root only, the same for every profile; public keys only
    if (!internal && (url.pathname === '/.well-known/openid-configuration' || url.pathname === '/.well-known/jwks.json')) {
      const iss = this.group.list.find((x) => x.o.issuer)?.o.issuer ?? this.o.issuer;
      if (!iss || req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(iss ? 405 : 404, { 'Content-Type': 'text/plain' }); res.end(iss ? 'GET only\n' : 'not found\n'); return; }
      const body = JSON.stringify(url.pathname.endsWith('jwks.json') ? iss.jwks() : iss.discovery());
      // clouds cache the keys; an hour keeps a rotation (next.pem published a day ahead) safe
      res.writeHead(200, { 'Content-Type': url.pathname.endsWith('jwks.json') ? 'application/jwk-set+json' : 'application/json', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*' });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }
    const m = /^\/w\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname);
    if (m) {
      const x = this.group.list.find((s) => s.o.workspace === m[1]) ?? this.group.list.find((s) => workspaceAliases(s.o.workspace).includes(m[1]!));
      if (!x) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
      // a former name of the profile (SPEC §9.1.7): pages move to its name; the API answers as it is, for pollers,
      // machines and scripts that still use the old address
      if (x.o.workspace !== m[1] && !(m[2] ?? '').startsWith('/api/')) {
        res.writeHead(301, { Location: `/w/${x.o.workspace}${m[2] ?? '/'}${url.search}` }); res.end(); return;
      }
      if (!m[2]) { res.writeHead(302, { Location: `/w/${m[1]}/` }); res.end(); return; }
      url.pathname = m[2];
      x.answer(req, res, url, internal);
      return;
    }
    // the root address is the first profile that runs (this one, unless it was archived)
    const first = this.group.list.includes(this) ? this : this.group.list[0];
    if (!first) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
    first.answer(req, res, url, internal);
  }

  private answer(req: http.IncomingMessage, res: http.ServerResponse, url: URL, internal = false): void {
    // the internal port answers only the internal API: no dashboard, no sign-in there
    if (internal && !url.pathname.startsWith('/api/internal/')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('User-agent: *\nDisallow: /\n'); return; }
      const f = this.o.ui?.(url.pathname === '/' ? '/index.html' : url.pathname);
      if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
      res.writeHead(200, {
        'Content-Type': f.type, 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(this.o.build && f.type.startsWith('text/html') ? Buffer.from(f.body.toString('utf8').replace('%DOP_BUILD%', this.o.build)) : f.body);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    this.route(req, res, url, internal).then((v) => {
      if (req.method === 'GET' && res.headersSent && String(res.getHeader('content-type') ?? '').startsWith('text/event-stream')) return;
      if (res.writableEnded) return;
      const body = JSON.stringify(v ?? null);
      res.writeHead(res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, { 'Content-Type': 'application/json' });
      res.end(body);
    }, (e: unknown) => {
      const status = e instanceof HttpError ? e.status : e instanceof SeatError ? 403 : 500;
      if (status === 500) this.o.log?.(`api ${req.method} ${url.pathname}: ${(e as Error).message}`);
      if (res.headersSent) { res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json', ...(e instanceof HttpError ? e.headers : {}) });
      res.end(JSON.stringify({ ...(e instanceof HttpError ? e.body : {}), error: status === 500 ? 'internal error' : (e as Error).message }));
    });
  }

  /**
   * The internal API on its own address (`serve --internal-listen`): only `/api/internal/…`, for poller pods and the
   * webhook receiver. Keep it inside the cluster or the compose network; the dashboard's port then refuses those paths.
   */
  async listenInternal(port: number, host = '127.0.0.1'): Promise<net.AddressInfo> {
    const server = http.createServer((req, res) => this.handle(req, res, true));
    this.internalServer = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
    return server.address() as net.AddressInfo;
  }
  private internalServer?: http.Server;

  async listen(port: number, host = '127.0.0.1'): Promise<net.AddressInfo> {
    const server = http.createServer((req, res) => this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
    return server.address() as net.AddressInfo;
  }

  async close(): Promise<void> {
    this.closing.abort();
    for (const x of this.profiles()) x.closing.abort();
    for (const x of this.profiles()) { for (const r of x.streams) r.end(); x.streams.clear(); }
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    await new Promise<void>((r) => (this.internalServer ? this.internalServer.close(() => r()) : r()));
    for (const x of this.profiles()) await x.idle();
  }
}

/**
 * `?limit=N&cursor=C` of a list endpoint: N from 1 to 1000, C the `next` of the page before (an offset as text).
 * Undefined without a limit: the endpoint answers in full, as it always did.
 */
export function pageOf(url: URL): { from: number; limit: number } | undefined {
  const l = url.searchParams.get('limit');
  if (l === null) return undefined;
  const limit = Number(l), from = Number(url.searchParams.get('cursor') ?? '0');
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new HttpError(400, 'limit is a whole number from 1 to 1000');
  if (!Number.isInteger(from) || from < 0) throw new HttpError(400, 'cursor is the "next" of the page before');
  return { from, limit };
}
