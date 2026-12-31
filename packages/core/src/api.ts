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
import { createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { canonicalJson, profileFile } from '@devops-operator/state';
import { basename } from 'node:path';
import http from 'node:http';
import type net from 'node:net';
import { jsonSchemas, type Agent, type Catalogue, type Credential, type Intake, type ModelConfig, type ModelProvider, type PermissionRule, type Policy, type Source, type ToolServer, type Workspace } from '@devops-operator/resources';
import type { Ask, AuditRow, Finding, FindingLink, OutboxDraft, OutboxWhere, SessionSummary, StateStore, Task, TaskState } from '@devops-operator/state';
import { Outbox, OutboxError, commentSender, writerFacts } from './outbox.js';
import { APP_PROVIDERS, APP_TITLES, SigninError, callbackPath, signinServiceOf, type PersonSignins, type SigninService } from './person-signins.js';
import { credentialHistory, type CredentialProbe } from './broker.js';
import { BUDGET_SPENT, MESSAGE_MAX, PauseError, type Operator, type Outcome } from './operator.js';
import type { QuestionWait } from './question-reminders.js';
import type { SlackReplier } from './slack-reply.js';
import type { ProposalViewer, SaveResult, Settings } from './settings.js';
import { TemplateError, Templates } from './templates.js';
import { correctSpend, spendByDay, usageView } from './usage.js';
import { servicesView } from './services.js';
import { agentToolRows, builtinServers, builtinSpec, levelOf, presetOf, swappedBy, withLevel, type AgentToolRow } from './agent-tools.js';
import { agentChangeSet, ChangeError, type AgentChange } from './agent-page.js';
import { SYSTEMS, connectionCards, planBundle, removalPlan, signInHow, systemOf, systemsView, type BundleContext, type BundleRequest, type ConnectionCard, type ReadState, type SystemsView } from './connect-system.js';
import { connectionChangers, type ClaudeStatus, type ConnectionService } from './connection-service.js';
import { People, PERSON_NAME, type UserDirectory } from './people.js';
import { dayView, fleetView, improveView } from './views.js';
import { type AuditTaskIndex, auditKinds, auditTasks, auditTop } from './audit-scan.js';
import { DAY_RANGES, dayRange } from './day-range.js';
import { findingTicketDraft, flowScan, playbookMinutes, TICKET_KEY } from './flowscan.js';
import { Estimates, etaText, playbookEstimate, type EtaView } from './estimates.js';
import { agentStats } from './agent-stats.js';
import { ticketTracker, type Tracker } from './tracker.js';
import { ChatError, isTaskKey, type CardViewer, type ChatService } from './chat.js';
import { activeAllowance, AllowanceError, allowanceView, endAllowance } from './task-allowance.js';
import { AccessError, accessCard, checkRequest, requestOfCredential, type AccessCard, type AccessCredential, type AccessRequest } from './access.js';
import { checkRules, cleanupChange, cleanupSuggestions, permissionHits, PermissionError, ruleFromCard, ruleId, ruleView, STARTER_PERMISSIONS, testCommand, withRules } from './permissions.js';
import { parseArgv } from './ssh-tools.js';
import { ChatIssueError, unreadReason, type ChatIssues } from './chat-issue.js';
import { ChatDirectError, type ChatDirect } from './chat-direct.js';
import { ChatAccessError, type ChatAccess, type AccessScope } from './chat-access.js';
import { ChatAnswersError, type AnswerCard, type ChatAnswers } from './chat-answers.js';
import { ChatBudgetError, type ChatBudget } from './chat-budget.js';
import { RAISE_MAX_USD, raiseTaskBudget, TaskBudgetError } from './task-budget.js';
import { composeAnswers, isOpenAnswer, joinAnswers, OPEN_TEXT, openChoiceOf, partialAnswers, questionsNow, sameQuestion, splitAnswers, type OpenChoice, type TaskQuestions } from './task-questions.js';
import { SSH_DEFAULT_PATHS, SSH_DEFAULT_R, SSH_DEFAULT_SUDO, SSH_DEFAULT_W0, SSH_DEFAULT_W1, SSH_NEVER } from '@devops-operator/policy';
import { fingerprintCommand, parseKeyscan } from './ssh-keys.js';
import { CHECK_EVERY_MS, CheckError, checkPlan, lastCheck, runServerCheck } from './server-check.js';
import type { SshRunner } from './ssh-tools.js';
import { fleetAddresses, fleetClusters, fleetServers, hostKey, type FleetSourceIn } from './fleet.js';
import { OPERATORS, parseMachineReport, pushed, pushPath, PushRefused, type OperatorType, type SourceReader } from './operators.js';
import { parseDatadogWebhook } from './datadog.js';
import type { TicketMedia } from './ticket-media.js';
import { timelinePage, TIMELINE_PAGE } from './task-timeline.js';
import { parseWebhook, WEBHOOK_MAX_BYTES } from './alertmanager.js';
import { alertmanagerDashboard, amUiUrl, finopsDashboard, operatorDashboard, wardDashboard, type CostPoint, type ScorePoint } from './dashboards.js';
import { infraCost, unseen, type InfraCost } from './finops-ward.js';
import { planSettings, settingsView } from './operator-settings.js';
import { TaskRuns } from './runs.js';
import { Sessions, type Grant } from './browser-sessions.js';
import { AutoFiler, FindingFiler, findingSeverity, isAutoDraftMoot } from './autofile.js';
import { findingGroups, inboxRank } from './finding-groups.js';
import { FindingMutes, findingService, findingTicket, fixKindOf, fixTask, isMuteFor, opsTask, isWard, linkView, muteView, refreshTicketState, repoOptions, wardIgnoreTask, type MuteFor } from './finding-actions.js';
import { OPS_SOURCE } from './fit.js';
import { KnowledgeTree } from './knowledge.js';
import { repositoriesView } from './repositories.js';
import { findingLink, withLink } from './links.js';
import { buildInfo } from './build-info.js';
import { licenceView, readOnlyReason, type LicenceState } from './licence.js';
import { Pollers, POLLER_RANGES, RunRefused, type PollerRange } from './pollers.js';
import { PushError, type PollerHub } from './poller-hub.js';
import { ReceiverSeen } from './receiver.js';
import { componentsHealth } from './components.js';
import { ProfileError, PROFILE_COPY_KINDS, profileTier, type ProfileManager } from './profiles.js';
import type { KnowledgeView } from './knowledge-view.js';
import { IMPORT_BODY_BYTES, IMPORT_FILE_BYTES, KnowledgeTransferError } from './knowledge-transfer.js';
import { PART_KINDS, type PartKind } from './knowledge-doc-import.js';
import { FACT_FILTERS, FACT_GROUPS, type FactFilter, type FactGroup } from './knowledge-node.js';
import { nodeOfContext, type KnowledgeChat } from './knowledge-chat.js';
import { factOfMessage, pickNode, RememberError, type ChatMemory, type RememberCard } from './knowledge-remember.js';
import { AnswerKnowledgeError, type AnswerKnowledge } from './knowledge-answers.js';
import { BranchError, type BranchConfirm } from './knowledge-branch.js';
import { SourceError, type KnowledgeSources } from './knowledge-sources.js';
import { KbError, personReadsInternal, type KbSync } from './knowledge-repos.js';
import type { Recheck } from './knowledge-recheck.js';
import type { Claims } from './knowledge-claim.js';
import type { AfterTask } from './knowledge-after.js';
import { SuggestError, type FactSuggester } from './knowledge-suggest.js';
import { FindingSuggester, findingScope, fixHint, isQuickAction, isScopeKey, parseScope, quickMark, quickOf, scopeKey, scopeText, QUICK_TEXT, type QuickAction } from './finding-quick.js';
import { askedOf, AskSuggestError, type AskDraft, type AskSuggestCardState, type AskSuggester } from './ask-suggest.js';
import type { Reviewer } from './knowledge-review.js';
import type { QuickReview } from './knowledge-quick.js';
import type { AutoApply } from './knowledge-accept.js';
import type { ReviewDesk } from './knowledge-desk.js';
import { WorkerError, type KnowledgeWorker } from './knowledge-worker.js';
import type { SecondOpinion } from './knowledge-second.js';
import type { Arbiter } from './knowledge-arbiter.js';
import { ARBITER_AGENT } from './knowledge-arbiter.js';
import type { Vacuum } from './knowledge-vacuum.js';
import type { Learner } from './knowledge-learn.js';
import { CATEGORY_LABEL, FailureAnalyzer, failureLine, type TaskFailure } from './failures.js';
import { needsPerson, stallMinutesOf, taskWhy, whySay, WhyNotices, type TaskWhy, type WhyNotifySettings } from './task-why.js';
import { AutoFixer, AutofixError, WEEK_DAYS, failureNeeds, fixLine, type AutofixConfig } from './autofix.js';
import { TaskCloseError, TaskCloser, bulkKeys, closedOf, closedTasks } from './task-close.js';
import { isProdEnv, needOrderView, sortNeeds } from './needs-order.js';
import { KnowledgeError, StateError, storeAway } from '@devops-operator/state';
import { SoloError, checkSolo, soloState, type SoloApproval, type SoloState } from './solo.js';
import { twoPersonRule, type TwoPersonRule } from './two-person.js';
import { DbError, type DbService } from './db-service.js';
import { DopMcpServer, McpToolError, isMcpScope, STATIC_SCOPES, READ_SCOPES, type McpActor, type McpBackend, type McpScope, type McpVoice, type RpcMessage } from './mcp-server.js';
import { levelScopes, type OAuthStore } from './oauth.js';
import { OAuthHttp } from './oauth-http.js';
import { Confirmations, ConfirmError, matchStep, matchTask, spokenAgo, spokenList, spokenTask, type VoiceAnswer } from './voice.js';
import { SeatError, isSeat, refuseSeat } from './seats.js';
import { ClaudeNotConnectedError } from './model.js';
import { DecisionError, Decisions, type DecisionAsk } from './decisions.js';
import { ASK_KINDS, AskError, askView, asksOfRows, gapsOfNode, getAsk } from './task-knowledge.js';
import { STARTER_DOC_SITES, taskKnowledge } from './doc-fetch.js';
import { DOC_SITE, repoInList } from '@devops-operator/resources';
import { WorkBoard, WorkError, type WorkView } from './work.js';
import { makeRedactor } from './redact.js';
import type { HyperhandsLink } from './hyperhands.js';
import { DeviceError, DeviceLogins, type DeviceView } from './devices.js';
import { ClusterError, ClusterHub } from './cluster-hub.js';
import { LinkError, type LinkHub } from './link-hub.js';
import { LinkMove, LinkMoveError } from './link-move.js';
import { operatorSummary } from './operator-summary.js';
import { dashboardUrl } from './links.js';
import { MonError, downsample, labelText, stats, type MonitoringService } from './monitoring.js';
import { sameWorkspace, workspaceAliases } from './profile-rename.js';
import { PrefError, type UiPrefs } from './prefs.js';
import { TransferError, type ProfileTransfer } from './profile-transfer.js';
import { SecondApprovals, SecondError, type SecondRequest } from './second-approval.js';
import { DiscoverError, type DiscoverService } from './discover-service.js';
import { CliCredsError, type CliCredsService } from './cli-creds-service.js';
import { CredsFileLockedError, type CredsFileService } from './creds-file-service.js';
import { LocalFoldersError } from './local-mounts.js';
import type { NativeRuntime } from './native-runtime.js';
import { WholeHomeError } from './whole-home.js';
import { modelsInForce, type RoutedModel } from './model-router.js';
import { CloudError, cloudAccountYaml, cloudTemplates, type CloudService } from './cloud-accounts.js';
import type { OidcIssuer } from './cloud-identity.js';
import { ProdError, ProdWatch, isProdMuteFor, type ProdInputs } from './prod.js';
import { OnCall, OnCallError, type OnSignal, type PageChannel, type RoundWatch } from './oncall.js';
import { HOLIDAY_CALENDARS } from './holidays.js';
import { scheduleProblems } from './schedule.js';
import { taskLink as taskLinkOf } from './links.js';
import { inCluster } from './k8s.js';
import { chatTextsByTask, searchQuery, searchTasks } from './search.js';

/** The task key of a path segment, decoded and checked; undefined for anything that is no task key. */
function taskKeyIn(seg: string): string | undefined {
  let k: string;
  try { k = decodeURIComponent(seg); } catch { return undefined; }
  return isTaskKey(k) ? k : undefined;
}

/** An outbox error as the API answers it: not found 404, a bad request 400, anything else (sent already, dry-run) 409. */
function outboxHttp(e: unknown): HttpError {
  if (e instanceof HttpError) return e;
  // a person's own sign-in failed: the card offers Reconnect and "send as dop instead?"
  return new HttpError(e instanceof OutboxError ? e.status : 409, (e as Error).message, {}, e instanceof OutboxError && e.signin ? { signin: e.signin } : {});
}

/** A failed send of the person's own sign-in, as the card tells it (the draft keeps the error until the next send). */
const SIGNIN_FAILED = /^(Your (Jira|Slack) sign-in|Jira refused the comment from your account|Slack did not let your account|connect your (Jira|Slack) in My sign-ins)/;

// ---------------------------------------------------------------- tokens

interface TokenEntry { name: string; hash: string; roles?: string[]; created: number; /** The seal of name, hash, roles and time (TokenSeal). */ mac?: string }

/**
 * The seal of a token file (owner 2026-12-31): each entry's name, hash, roles and time bound by an HMAC under a key
 * derived from the install's master key, so a role written into the store by hand is refused (fails closed). The mark
 * that the file was sealed is kept outside the file (the profile's config meta): an entry without a seal after that is
 * not a token. The first start with the key seals the entries already there. Additive: an older dop reads the file as
 * before and ignores the seals (a rollback); a token it adds meanwhile has none and is refused after the roll forward.
 */
export interface TokenSeal {
  /** The install's master key (the credential store's), or undefined when this process has none. */
  key(): Buffer | undefined;
  /** Has this file been sealed? */
  sealed(): boolean;
  markSealed(): void;
  /**
   * May this process seal the file (serve, which holds the key the tokens are checked with)? false for a command
   * (`dop admin api token add|ls`): it may run with another key, or none, and must never mark the file sealed.
   */
  writer?: boolean;
  /**
   * API tokens only (owner 2026-12-31): a token's name never counts as a role where its role is asked for, so a token
   * made before with no roles, whose name was its role, gets its name as an explicit, sealed role once (`done`/`mark`:
   * the mark of that step, outside the file). A token edited by hand gets nothing: only entries whose seal holds.
   */
  nameRoles?: { done(): boolean; mark(): void };
}

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

const TOKEN_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/i;

/** Personal API tokens, stored hashed in a 600 file next to the workspace state. */
export class ApiTokens {
  /** Tokens of this run only (from the environment, or made at the start): in memory, never written to the file. */
  private readonly run: TokenEntry[] = [];

  constructor(private readonly path: string, private readonly now: () => number = Date.now, private readonly seal?: TokenSeal) {}

  private macKey(): Buffer | undefined {
    let k: Buffer | undefined;
    try { k = this.seal?.key(); } catch { return undefined; }
    if (!k || k.length !== 32) return undefined;
    return Buffer.from(hkdfSync('sha256', k, Buffer.alloc(0), `devops-operator/api-tokens/v1/${basename(this.path)}`, 32));
  }

  private macOf(key: Buffer, e: TokenEntry): string {
    return createHmac('sha256', key).update(canonicalJson({ name: e.name, hash: e.hash, roles: e.roles ?? [], created: e.created })).digest('base64url');
  }

  private sealOk(key: Buffer, e: TokenEntry): boolean {
    const want = Buffer.from(this.macOf(key, e));
    const got = Buffer.from(e.mac ?? '');
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /**
   * The first start with the key: every entry of the file sealed as it is now, and the file marked sealed. Nothing when
   * there is no seal, no key, or it is sealed already. Returns how many entries were sealed.
   */
  sealAll(): number {
    const key = this.macKey();
    if (!this.seal || this.seal.writer === false || !key || this.seal.sealed()) return 0;
    const list = this.read().map((e) => ({ ...e, mac: this.macOf(key, e) }));
    // a process that only reads the profile (a command while serve runs) cannot seal: the writer does at its start
    try { if (list.length) this.write(list); this.seal.markSealed(); } catch { return 0; }
    this.nameRolesOnce();
    return list.length;
  }

  /**
   * Once, after the seal (see TokenSeal.nameRoles): each sealed token with no roles gets its name as its role, sealed
   * again. Returns the names it changed; nothing for a command, without the key, or when done before.
   */
  nameRolesOnce(): string[] {
    const n = this.seal?.nameRoles;
    const key = this.macKey();
    if (!this.seal || !n || this.seal.writer === false || !key || !this.seal.sealed() || n.done()) return [];
    const changed: string[] = [];
    const list = this.read().map((e) => {
      if ((e.roles ?? []).length || !this.sealOk(key, e)) return e;
      changed.push(e.name);
      const x: TokenEntry = { ...e, roles: [e.name] };
      return { ...x, mac: this.macOf(key, x) };
    });
    try { if (changed.length) this.write(list); n.mark(); } catch { return []; }
    return changed;
  }

  /** The entries that count: all of them before the file is sealed; after, only those whose seal holds. */
  private trusted(): TokenEntry[] {
    if (!this.seal) return this.read();
    if (!this.seal.sealed()) { this.sealAll(); if (!this.seal.sealed()) return this.read(); }
    const key = this.macKey();
    if (!key) return [];
    // read after the seal: the first look seals the file first
    return this.read().filter((e) => this.sealOk(key, e));
  }

  /** Accept a token while this process runs. Without one a random token is made and returned. */
  forThisRun(name: string, roles: string[] = [], token?: string): string {
    if (!TOKEN_NAME.test(name)) throw new Error('a token name is a person or role name: letters, digits, . _ -');
    const t = token ?? `dop_${randomBytes(32).toString('base64url')}`;
    if (!/^[\x21-\x7e]{32,512}$/.test(t)) throw new Error('the token must be 32 to 512 printable characters without spaces: anyone who guesses it can approve steps');
    this.run.push({ name, hash: hashOf(t), ...(roles.length ? { roles } : {}), created: this.now() });
    return t;
  }

  // on disk, or in the profile's record in the record mode (profile-files.ts)
  private read(): TokenEntry[] {
    const t = profileFile(this.path).read();
    return t === undefined ? [] : (JSON.parse(t) as TokenEntry[]);
  }

  private write(list: TokenEntry[]): void {
    profileFile(this.path).write(JSON.stringify(list, null, 2));
  }

  /** A new token for a person; shown once. Adding a name again replaces its token (a rotation: the old one stops working). */
  add(name: string, roles: string[] = [], prefix = 'dop_'): string {
    if (!TOKEN_NAME.test(name)) throw new Error('a token name is a person or role name: letters, digits, . _ -');
    const token = `${prefix}${randomBytes(24).toString('base64url')}`;
    // the entries there keep their own seals (a broken one is not made good by writing the file again). Only a file
    // marked sealed gets a sealed entry: before, it is added as it is and serve seals the file at its next start with
    // its own key (a command run with another key, or none, never marks it)
    const list = this.read().filter((e) => e.name !== name);
    const e: TokenEntry = { name, hash: hashOf(token), ...(roles.length ? { roles } : {}), created: this.now() };
    const sealed = !!this.seal?.sealed();
    const key = sealed ? this.macKey() : undefined;
    if (sealed && !key) throw new Error('the key of the credential store is missing: a new token cannot be sealed (give --store-key or DOP_STORE_KEY_FILE)');
    list.push(key ? { ...e, mac: this.macOf(key, e) } : e);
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

  /** Every entry of the file; `unsealed`: its seal does not hold, so it is not a token (changed outside dop). */
  list(): { name: string; roles: string[]; created: number; unsealed?: true }[] {
    const ok = new Set(this.trusted());
    return this.read().map((e) => ({ name: e.name, roles: e.roles ?? [], created: e.created, ...(this.seal && ![...ok].some((x) => x.hash === e.hash && x.name === e.name) ? { unsealed: true as const } : {}) }));
  }

  /** The names and roles of every token taken now: those kept and those of this run only (forThisRun), never a hash. */
  roles(): { name: string; roles: string[] }[] {
    return [...this.run, ...this.trusted()].map((e) => ({ name: e.name, roles: e.roles ?? [] }));
  }

  /** The token with this hash, while it still exists: a session made with a removed or rotated token ends with it. */
  byHash(hash: string): { name: string; roles: string[] } | undefined {
    const e = [...this.run, ...this.trusted()].find((x) => x.hash === hash);
    return e ? { name: e.name, roles: e.roles ?? [] } : undefined;
  }

  verify(token: string): { name: string; roles: string[] } | undefined {
    const h = Buffer.from(hashOf(token), 'hex');
    const e = [...this.run, ...this.trusted()].find((x) => { const b = Buffer.from(x.hash, 'hex'); return b.length === h.length && timingSafeEqual(b, h); });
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
  /** People who sign in with a code: the profile's People (its store), or the older file (ApiUsers) in tests. */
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
  /** The licence (docs/licence.md): read-only while it says so; absent = no check. */
  licence?: () => LicenceState;
  /**
   * Is a newer dop out (/api/release, the dashboard's quiet "dop X is out" line): asked by the server at most once a
   * day, never when air-gapped (DOP_AIR_GAPPED=1) or switched off (DOP_UPDATE_CHECK=off). Absent: the line never shows.
   */
  release?: () => Promise<unknown>;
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
  /** The chat creates when the person asks (chat-direct.ts): the switch, Undo, and Create on its cards. */
  chatDirect?: ChatDirect;
  /** Rights from the chat (chat-access.ts): the person's switch, and Approve / Reject on its cards. */
  chatAccess?: ChatAccess;
  /** Answers from the chat (chat-answers.ts): Send / Discard on its cards, the task page's answer box filled with a draft. */
  chatAnswers?: ChatAnswers;
  /** Budgets from the chat (chat-budget.ts): the person's Apply on a budget card. */
  chatBudget?: ChatBudget;
  /** Conversations about a node of the knowledge tree and the fact actions a person confirms there (knowledge-chat.ts). */
  knowledgeChat?: KnowledgeChat;
  /** Sources of a node (knowledge-sources.ts): links, repository files, uploads read for facts. */
  knowSources?: KnowledgeSources;
  /** Knowledge bases in git (docs/knowledge-repos.md): their sync, cards and Needs a place. */
  kb?: KbSync;
  /** Recheck instead of asking (knowledge-recheck.ts): read-only looks before a question about a fact. */
  recheck?: Recheck;
  /** Claims (knowledge-claim.ts): the grounds of facts, checked by code. */
  claims?: Claims;
  /** Knowledge after a task (knowledge-after.ts): the facts a task used or touched, checked once it changed something. */
  afterTask?: AfterTask;
  /** Confirm all on a node of the tree (knowledge-branch.ts): one preview, one confirm, Undo. */
  branch?: BranchConfirm;
  /** Knowledge from answers (knowledge-answers.ts): durable facts from a person's answers to dop's questions on a task. */
  answerKnowledge?: AnswerKnowledge;
  /** "remember: …" in any chat (knowledge-remember.ts): the Remember button, Undo, Move and the place an ask card picks. */
  memory?: ChatMemory;
  /** SQL changes proposed by agents (sql_query): the approval cards of the chat and the task. */
  db?: DbService;
  /** Core's way to servers over SSH: here only for `ssh-keyscan` when a person adds a host (SPEC §5.10.12). */
  sshRunner?: SshRunner;
  /** The private key of an ssh credential for one command (Run check on a server); default: the stored connection. */
  sshKey?: (credential: string, usedFor: string) => string | Promise<string>;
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
  /** The loop's side of a tracker webhook (POST /api/sources/<intake>/jira): the ticket is read whole now. */
  ticketHooks?: { webhook(source: string, key: string): { sync: boolean; why?: string } };
  /** The kept files of tasks (Jira attachments, files of the Slack thread), for the task page. */
  media?: TicketMedia;
  /** May core write to the trackers? False in dry-run (SPEC §12): "Create ticket" then only shows what it would file. */
  trackersWrite?: () => boolean;
  /** Files findings' tickets exactly once; share it with the loop's AutoFiler (SPEC §5.11.3). */
  filer?: FindingFiler;
  /** The Policy's auto-filing rule; one is made from the options when not given. */
  autoFiler?: AutoFiler;
  replier?: SlackReplier | ((ask: Ask) => SlackReplier | undefined);
  /** The tasks' Slack threads while a Slack bot is connected (slack-service.ts): the task page's Reply box writes to them. */
  slackThreads?: () => { covers(task: string): boolean; blocked(task: string): string | undefined } | undefined;
  /**
   * My sign-ins (person-signins.ts): each person's own Jira and Slack sign-in, so what they send from dop goes out under
   * their name. Person-only: never an API token, MCP or an agent.
   */
  signins?: PersonSignins;
  /** The outbox (SPEC §7.2), shared with the loop and the auto-filer: Inbox → To send. Without one, the auto-filer's. */
  outbox?: Outbox;
  /** Settings → Operators (SPEC §5.11.2); its catalogue is the one in force. */
  settings?: Settings;
  /** Connections → All sign-ins: the stored credentials of this profile. Values go in, never out. */
  connections?: ConnectionService;
  /** The team's own monitoring, read-only (SPEC §5.10.15): off while no monitoring connection is stored. */
  monitoring?: MonitoringService;
  /** Cloud accounts read by federation (SPEC §5.18): Settings → Cloud accounts, the cloud poller. */
  cloud?: CloudService;
  /** dop's OIDC issuer (SPEC §5.18): its discovery document and JWKS at the root address, public. One per server. */
  issuer?: OidcIssuer;
  /** Own models and routing (SPEC §5.1.1): Settings → Agents & models, the health check of a ModelProvider. */
  models?: Pick<RoutedModel, 'view' | 'check'>;
  /** This profile's Claude sign-in state (ConnectionService.claudeStatus); only when the model is Claude. */
  claudeStatus?: () => ClaudeStatus;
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
  /** "Suggest answers" on what dop asked the requester (a task in Clarifying, ask-suggest.ts). */
  askSuggester?: AskSuggester;
  /** Suggest on a finding's quick actions (finding-quick.ts): by the state and the knowledge, else the small model, capped. */
  findingSuggester?: FindingSuggester;
  /** Review help (SPEC §5.6.6): drafts, possible duplicates, many at once. */
  reviewer?: Reviewer;
  /** Quick answers (SPEC §5.6.8): the review list as plain questions with prepared answers. */
  quick?: QuickReview;
  /** Accept all recommended and the standing auto-apply policy (SPEC §5.6.9). */
  autoApply?: AutoApply;
  /** Knowledge → To review as one list (knowledge-desk.ts): the one number, the groups, the week. */
  desk?: ReviewDesk;
  /** The knowledge worker (SPEC §5.22.8): scores, Check all, its switch and its internal API in external mode. */
  knowledgeWorker?: KnowledgeWorker;
  /** The second opinion over knowledge decisions (SPEC §5.6.10). */
  second?: SecondOpinion;
  /** The knowledge arbiter: a third opinion on the second opinion's disagreements (SPEC §5.6.10). */
  arbiter?: Arbiter;
  /** The knowledge vacuum (SPEC §5.6.7). */
  vacuum?: Vacuum;
  /** The learn step (SPEC §5.6.5): learned knowledge, its review list and the backfill. */
  learner?: Learner;
  /** Why tasks failed (SPEC §5.10.21): the analyzer with the model; without it the API classifies by the rules only. */
  failures?: FailureAnalyzer;
  /** Fixing failures by itself (SPEC §5.10.22): the one the loop runs (with the model), else one over the same store. */
  autofix?: AutoFixer;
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
  /**
   * OAuth for the MCP server (oauth.ts, oauth-http.ts): the Claude app connects as a custom connector and a person
   * allows it; one store for all profiles. Without it only MCP tokens work.
   */
  oauth?: OAuthStore;
  /** The issuer of the OAuth server and root of the MCP addresses (DOP_OAUTH_ISSUER); else the address a request came to. */
  oauthIssuer?: string;
  /** Connections → All sign-ins → Hyperhands service (SPEC §5.14): the link of this profile, off until a person links it. */
  hyperhands?: HyperhandsLink;
  /**
   * Device sign-in (devices.ts, SPEC §11.3): `dop login` and the TUI sign in as a person, confirmed in the dashboard by
   * that person signed in with a code. Without it /api/device/… answers 404.
   */
  devices?: DeviceLogins;
  /** Other clusters through the DOP Cluster Agent (cluster-hub.ts, SPEC §5.10.16). Without it /api/clusters and /api/cluster-agent/… answer 404. */
  clusters?: ClusterHub;
  /**
   * dop link (link-hub.ts, SPEC §9.1.9): a person's laptop runs their tasks' commands with credentials that stay on it.
   * /api/link/v1/… (a terminal signed in as the person, the calls signed with the link's key) and GET /api/me/link.
   * Without it those answer 404.
   */
  links?: LinkHub;
  /**
   * Per-person UI preferences (prefs.ts, SPEC §11.5), shared by the profiles of one server: GET/PUT /api/me/prefs.
   * Without it those answer 404 and the dashboard keeps its choices in the browser.
   */
  prefs?: UiPrefs;
  /** Profile export and import (profile-transfer.ts, docs/profile-export.md): /api/profile/export|import… */
  transfer?: ProfileTransfer;
  /**
   * Where the requests that wait for a second person are kept (second-approval.ts: an export with secrets, a new invite
   * for a person who signs in already): the profile's `second-approvals.json`. Without it they are kept in memory.
   */
  secondPath?: string;
  /** Sources → Discover (discover-service.ts, docs/discover.md): /api/discover… */
  discover?: DiscoverService;
  /** Credentials from the person's own CLIs, with consent (cli-creds-service.ts, docs/cli-credentials.md): /api/cli-creds… */
  cliCreds?: CliCredsService;
  /** The encrypted credentials file (creds-file-service.ts, dop local up --creds-file): /api/creds-file… */
  credsFile?: CredsFileService;
  /** A native dop (native-runtime.ts, dop local up --native): /api/local-folders, /api/whole-home… */
  native?: NativeRuntime;
  /** Static files of the dashboard (path -> content), served at / ; `immutable`: a content-hashed name, never changes (the browser keeps it). */
  ui?: (path: string) => { type: string; body: Buffer; immutable?: boolean } | undefined;
  /** This server's build: a hash of the page and the code it runs. Sent on every event-stream connect; a page from another build offers a reload. */
  build?: string;
  /**
   * The production watch (prod.ts, SPEC §11.6): prod.json beside the profile's state keeps the environments people set
   * and the signals' first-seen times; without it they live in memory. `facts`: the knowledge facts read for "env: …".
   */
  prod?: { path?: string; facts?: () => { node: string; text: string }[]; everyMs?: number; graceMs?: number };
  /**
   * On call (oncall.ts, SPEC §5.21): how a page leaves the dashboard (Slack, e-mail, Telegram) and which of those this
   * install can send through. Without it a page is on the bell only.
   */
  page?: { send: (channel: Exclude<PageChannel, 'bell'>, to: string, text: string) => Promise<{ ok: boolean; note?: string }>; channels: () => Partial<Record<Exclude<PageChannel, 'bell'>, boolean>> };
  /** How often SSE looks for new audit rows. */
  pollMs?: number;
  /** How often /api/events says `alive` (15 s); tests make it short. */
  aliveMs?: number;
  now?: () => number;
  log?: (s: string) => void;
}

export { Sessions };

/**
 * `code`: a person signed in with a one-time code (not with a token). `device`: a terminal that person signed in
 * (dop login): it acts as the person, as the dashboard does; a self-approval from it needs a fresh code as well.
 */
interface Who { name: string; roles: string[]; via: 'bearer' | 'cookie' | 'device' | 'oauth'; code?: boolean; device?: string }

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

/** The Host header names this machine: localhost, 127.0.0.1 or [::1], with any port. */
export function localHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]!;
  return ['localhost', '127.0.0.1', '[::1]'].includes(name.toLowerCase());
}


/** "chose code-change (agent developer) because …": the triage's choice in one line, for MCP get_task and task_status. */
function choseLine(t: { playbook: string | null; agent: string | null; why: string | null; by: string }): string {
  const what = `chose ${t.playbook}${t.agent ? ` (agent ${t.agent})` : ''}`;
  if (!t.why) return `${what}; no reason was recorded`;
  return t.by === 'person' ? `${what}: ${t.why.replace(/[.\s]+$/, '')}` : `${what} because ${(/^[A-Z][a-z]/.test(t.why) ? t.why.charAt(0).toLowerCase() + t.why.slice(1) : t.why).replace(/[.\s]+$/, '')}`;
}

export type OpenAsk = ReturnType<typeof asksOfRows>[number];
/** What ApiServer.whyOf may get read already, for a list of tasks (whyShared): each part left out is read per task. */
/** The audit kinds that say why a task is blocked (the Inbox's Blocked rows). */
const BLOCKED_KINDS = new Set(['task.state', 'step.diagnosis', 'step.blocked', 'step.core-run.refused']);
export type WhyShared = { waits?: QuestionWait[]; asks?: Map<string, OpenAsk[]>; creds?: Map<string, AuditRow[]>; failures?: () => Map<string, TaskFailure>; fixes?: () => Map<string, unknown> };

/** The answer of task-why.ts for MCP: plain fields, the link of the next action, and the sentence to say. */
function mcpWhy(w: TaskWhy, now: number, link: (hash: string) => string, red: (s: string) => string) {
  const a = (x: TaskWhy['also'][number]) => ({ label: x.label, who: x.whoText, link: link(x.href.replace(/^#/, '')), ...(x.api ? { api: `${x.api.method} ${x.api.path}` } : {}) });
  return { waitingOn: w.waitingOn, code: w.code, reason: red(w.reason), since: w.since, headline: red(w.headline), nextAction: w.nextAction ? a(w.nextAction) : null, also: w.also.map(a),
    eta: w.eta, stalled: w.stalled ? { ...w.stalled, last: red(w.stalled.last) } : null, say: red(whySay(w, now, link)) };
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
  /** Suggest on the quick actions of findings (SPEC §5.11.6). */
  private readonly quickSuggest: FindingSuggester;
  private readonly outbox: Outbox;
  private readonly now: () => number;
  private readonly pollers: Pollers;
  /** Decisions (SPEC §5.15): questions for this profile's people, asked through MCP, answered in the Inbox. */
  readonly decisions: Decisions;
  /** Requests that wait for a second person (second-approval.ts). */
  readonly second: SecondApprovals;
  /** The work board "Our development" (SPEC §5.16): what the team's helpers report they work on, through MCP. */
  readonly work: WorkBoard;
  /** Ends every waiting request (a decision's long poll) when the server closes. */
  private readonly closing = new AbortController();
  /** Production health (SPEC §11.6): the bell in the top bar, GET /api/prod. */
  readonly prod: ProdWatch;
  /** On call (SPEC §5.21): the agents with a schedule, their rounds, incidents, pages and night reports. */
  readonly oncall: OnCall;
  /** The notice once a task waits on a person or stalls (task-why.ts): an audit row, and Slack when the Policy says. */
  readonly whyNotices: WhyNotices;

  constructor(private readonly o: ApiOptions) {
    this.now = o.now ?? Date.now;
    this.work = new WorkBoard({ store: o.store, workspace: o.workspace, now: this.now, proposal: (id) => o.settings?.proposalStatus(id) });
    this.second = new SecondApprovals({ workspace: o.workspace, store: o.store, now: this.now, ...(o.secondPath ? { path: o.secondPath } : {}) });
    this.decisions = new Decisions({ store: o.store, workspace: o.workspace, now: this.now, defaults: () => (this.twoPerson().on ? [...(this.policySpec()?.approvers?.W1 ?? []), ...(o.soloOwner ? [o.soloOwner] : [])] : []) });
    this.filer = o.filer ?? new FindingFiler(o.store);
    this.mutes = new FindingMutes({ store: o.store, workspace: o.workspace, now: this.now });
    this.quickSuggest = o.findingSuggester ?? new FindingSuggester({ store: o.store, workspace: o.workspace, now: this.now, search: (t, l) => o.knowledge?.search(t, l) ?? [] });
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
    this.whyNotices = new WhyNotices({
      store: o.store, now: this.now, ...(o.log ? { log: o.log } : {}),
      settings: () => { const pol = this.policySpec() as (Policy['spec'] & { stalls?: { notify?: WhyNotifySettings } }) | undefined; return { ...(pol?.stalls?.notify ? { notify: pol.stalls.notify } : {}), ...(pol?.hours?.tz ? { tz: pol.hours.tz } : {}) }; },
      ...(o.page ? { send: (channel: 'slack', to: string, text: string) => o.page!.send(channel, to, text), canSend: () => !!o.page!.channels().slack } : {}),
      link: (hash) => { const m = /^(?:task|inbox\/(?:tasks|jobs))\/(.+)$/.exec(hash); return m ? taskLinkOf(this.catalogue, o.workspace, decodeURIComponent(m[1]!)) : undefined; },
    });
    this.oncall = new OnCall({
      store: o.store, workspace: o.workspace, now: this.now,
      agents: () => this.scheduledAgents(),
      signals: (w) => this.oncallSignals(w),
      incident: (agent, sig) => this.oncallIncident(agent, sig),
      people: () => (o.users?.list() ?? []).map((u) => ({ name: u.name, roles: u.roles, ...(u.email ? { email: u.email } : {}) })),
      ...(o.page ? { send: o.page.send, channels: o.page.channels } : {}),
      nightActions: () => ({ policy: this.policyName(), actions: this.policySpec()?.nightActions ?? [] }),
      kick: (k) => { void this.kick(k); },
      link: (hash) => (hash.startsWith('task/') ? taskLinkOf(this.catalogue, o.workspace, decodeURIComponent(hash.slice(5))) : undefined),
      ...(o.log ? { log: o.log } : {}),
    });
  }

  // ---------------------------------------------------------------- on call (oncall.ts, SPEC §5.21)
  private policyName(): string {
    const ws = this.catalogue.find('Workspace', this.o.workspace)?.resource as Workspace | undefined;
    return ws?.spec.policy ?? 'default';
  }
  /** The agents of this profile with a schedule, with their titles. */
  private scheduledAgents() {
    return [...this.mine<Agent>('Agent').entries()].filter(([, a]) => a.spec.schedule).map(([name, a]) => ({ name, title: a.metadata.annotations?.['dop.hypersurgery.dev/title'] ?? name, schedule: a.spec.schedule! }));
  }
  /**
   * What a round sees (code only): the production bell's signals (alerts, probes, silent agents, failing sources,
   * Ward, SKT, the store's backups, failed production tasks) by their severity; staging, warnings, other failed
   * tasks and certificate alerts elsewhere as lower ones for the morning.
   */
  private async oncallSignals(watch: RoundWatch[]): Promise<OnSignal[]> {
    const out = new Map<string, OnSignal>();
    const CERT = /cert|tls|ssl/i;
    const want = new Set(watch);
    const add = (x: OnSignal) => { if (want.has(x.watch) && !out.has(x.id)) out.set(x.id, x); };
    try {
      const v = await this.prod.get();
      for (const p of v.problems) {
        const w: RoundWatch = p.kind === 'store' ? 'backups' : p.kind === 'task' ? 'failures' : p.kind === 'alert' ? (CERT.test(p.title) && /expir/i.test(p.title) ? 'certs' : 'alerts') : 'health';
        const sev = p.env !== 'production' ? 'low' : p.severity === 'critical' ? 'critical' : p.severity === 'high' ? 'high' : 'low';
        add({ id: `prod:${p.id}`, severity: sev, title: p.title, watch: w, ...(p.where ? { where: p.where } : {}), ...(p.link ? { link: p.link } : {}), ...(p.finding ? { finding: p.finding } : {}), ...(p.task ? { task: p.task } : {}) });
      }
    } catch (e) { this.o.log?.(`on call: the production watch: ${(e as Error).message}`); }
    const { store } = this.o;
    const day = this.now() - 86_400_000;
    // failed tasks of the last day that are not production problems (those are above): for the morning
    for (const t of store.listTasks({ workspace: this.o.workspace, states: ['Failed'] })) if (t.updated >= day && ![...out.values()].some((x) => x.task === t.key)) add({ id: `task:${t.key}`, severity: 'low', title: `${t.key} failed: ${t.title}`, watch: 'failures', task: t.key, link: `#task/${encodeURIComponent(t.key)}` });
    // certificates that expire (an alert anywhere), not a production problem already
    for (const f of store.listFindings({ workspace: this.o.workspace, status: 'open' })) {
      if (f.kind !== 'alert' || !(CERT.test(f.title) && /expir/i.test(f.title)) || this.mutes.active(f) || [...out.values()].some((x) => x.finding === f.id)) continue;
      add({ id: `finding:${f.id}`, severity: 'low', title: f.title, watch: 'certs', finding: f.id, link: `#inbox/findings` });
    }
    return [...out.values()];
  }
  /** The incident task of a signal: the task it is about, the one its finding has, or a new read-first ops task. */
  private oncallIncident(agent: string, sig: OnSignal): { task: string; joined: boolean } | undefined {
    const { store } = this.o;
    const ws = this.o.workspace;
    if (sig.task && store.getTask(sig.task)) return { task: sig.task, joined: true };
    const who: Who = { name: 'dop-oncall', roles: [], via: 'bearer' };
    if (sig.finding) {
      const f = store.getFinding(sig.finding);
      if (f && f.workspace === ws) {
        const l = store.getFindingLink(ws, f.key);
        if (l?.task && store.getTask(l.task)) return { task: l.task, joined: true };
        const r = this.opsFor(f, who, l?.ticket ?? f.ticket);
        return { task: String(r.task), joined: false };
      }
    }
    const key = this.nextKey('OPS');
    const body = [`The on-call round of ${agent} saw this (${sig.watch}, ${sig.severity}): ${sig.title}${sig.where ? `, on ${sig.where}` : ''}.`, sig.link ? `Where to look: ${sig.link}` : '',
      'Read first: find out what is wrong and propose the fix as one exact step with its risk. Nothing is changed without a person (W1), at night too.'].filter(Boolean).join('\n');
    const t = this.o.operator.intake({ key, title: sig.title.slice(0, 200), body, requester: 'dop-oncall' }, OPS_SOURCE);
    if (!t) return undefined;
    store.audit({ actor: 'dop-oncall', kind: 'oncall.task', task: key, data: { workspace: ws, agent, signal: sig.id } });
    void this.kick(key);
    return { task: key, joined: false };
  }

  /** The on-call API: the status, an agent's schedule (read and save), a test page, acknowledging, the night actions. */
  private async oncallApi(req: http.IncomingMessage, res: http.ServerResponse, method: string, p: string, who: Who): Promise<unknown> {
    const oc = this.oncall;
    try {
      if (method === 'GET' && p === '/api/oncall') {
        // who the escalation editor suggests: names only, from the People of the profile, seen as the People page sees
        // them (GET /api/people: an approver sees everyone, anyone else themselves)
        const all = this.mayEndDevices(who, [who.name, ...who.roles]);
        const people = (this.o.users?.list() ?? []).filter((u) => all || u.name === who.name).map((u) => ({ name: u.name }));
        return { agents: oc.status(), pages: oc.pages(), reports: oc.reports(), people, calendars: HOLIDAY_CALENDARS, channels: { bell: true, ...(this.o.page?.channels() ?? {}) } };
      }
      const sm = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/schedule(\/test)?$/.exec(p);
      if (sm) {
        const name = sm[1]!;
        const entry = this.catalogue.find('Agent', name, this.o.workspace);
        if (!entry?.resource) throw new HttpError(404, `no agent ${name} in this profile`);
        const a = entry.resource as Agent;
        if (method === 'GET' && !sm[2]) {
          const people = (this.o.users?.list() ?? []).map((u) => ({ name: u.name, roles: u.roles }));
          const pend = this.o.settings?.pendingFor('Agent', name, entry.workspace || undefined);
          const na = this.policySpec()?.nightActions ?? [];
          return {
            agent: name, schedule: a.spec.schedule ?? null, status: oc.status().find((x) => x.agent === name) ?? null, report: oc.report(name) ?? null,
            pages: oc.pages({ agent: name, all: true }).slice(0, 20), problems: a.spec.schedule ? scheduleProblems(a.spec.schedule, this.o.users ? people : undefined) : [],
            people, calendars: HOLIDAY_CALENDARS, channels: { bell: true, ...(this.o.page?.channels() ?? {}) },
            nightActions: na.filter((x) => !x.agent || x.agent === name), policy: this.policyName(), ...(pend ? { pending: { id: pend.id } } : {}),
          };
        }
        if (method !== 'POST') throw new HttpError(405, 'GET or POST', { Allow: 'GET, POST' });
        if (sm[2]) { this.personOnly(who); return await oc.test(name, who.name); }
        const b = await this.body(req, 64 * 1024);
        const cur = this.settings().resource('Agent', name, entry.workspace || undefined);
        if (!cur.doc) throw new HttpError(409, `Agent ${name} does not read: open it in YAML`);
        const doc = structuredClone(cur.doc) as { spec: Record<string, unknown> };
        if (b.schedule === null) delete doc.spec.schedule;
        else if (b.schedule && typeof b.schedule === 'object' && !Array.isArray(b.schedule)) doc.spec.schedule = b.schedule;
        else throw new HttpError(400, 'schedule: the schedule, or null to take it away');
        const why = typeof b.why === 'string' && b.why.trim() ? b.why.trim() : b.schedule === null ? `schedule of ${name} taken away` : `schedule of ${name} changed`;
        try { const r = this.settings().save({ doc: doc as unknown as Record<string, unknown>, ...(entry.workspace ? {} : { shared: true }) }, who.name, why); if (r.status === 'proposed') res.statusCode = 202; return r; } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
      }
      const ack = /^\/api\/oncall\/pages\/(pg-[0-9a-f]{8})\/ack$/.exec(p);
      if (ack && method === 'POST') { this.personOnly(who); return oc.ack(ack[1]!, who.name); }
      if (p === '/api/policy/night-actions' && method === 'POST') {
        // the list lives in the Policy: adding to it or taking from it is a Policy change, so it is proposed and waits
        // for approval (a second person under the two-person rule), like every Policy change (editor.ts)
        this.personOnly(who);
        const b = await this.body(req, 32 * 1024);
        const pol = this.policyName();
        const pe = this.catalogue.find('Policy', pol, this.o.workspace);
        if (!pe?.resource) throw new HttpError(409, `Policy ${pol} is not in force: fix it first`);
        const pws = pe.workspace || undefined;
        const cur = this.settings().resource('Policy', pol, pws);
        if (!cur.doc) throw new HttpError(409, `Policy ${pol} does not read: open it in YAML`);
        const doc = structuredClone(cur.doc) as { spec: { nightActions?: Record<string, unknown>[] } };
        const list = doc.spec.nightActions ?? [];
        let why: string;
        if (typeof b.remove === 'string') {
          if (!list.some((x) => x.id === b.remove)) throw new HttpError(404, `no night action ${b.remove}`);
          doc.spec.nightActions = list.filter((x) => x.id !== b.remove);
          why = `night action ${b.remove} taken away`;
        } else if (b.add && typeof b.add === 'object') {
          const n = b.add as Record<string, unknown>;
          if (list.some((x) => x.id === n.id)) throw new HttpError(409, `a night action ${String(n.id)} is there already`);
          doc.spec.nightActions = [...list, n];
          why = `night action ${String(n.id)} added: ${String(n.why ?? '')}`.slice(0, 300);
        } else throw new HttpError(400, 'add: a night action, or remove: its id');
        if (!doc.spec.nightActions.length) delete doc.spec.nightActions;
        let r: ReturnType<Settings['save']>;
        try { r = this.settings().save({ doc: doc as unknown as Record<string, unknown>, ...(pws ? {} : { shared: true }) }, who.name, typeof b.why === 'string' && b.why.trim() ? b.why.trim() : why); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
        if (r.status === 'proposed') res.statusCode = 202;
        this.o.store.audit({ actor: who.name, kind: 'oncall.night-actions.changed', data: { workspace: this.o.workspace, policy: pol, status: r.status, ...(r.status === 'proposed' ? { id: r.id } : {}), why } });
        return r;
      }
      throw new HttpError(404, 'not found');
    } catch (e) { throw e instanceof OnCallError ? new HttpError(e.status, e.message) : e; }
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
      questions: this.questionWaits().filter((w) => w.reminders > 0 && !w.paused).map((w) => ({ task: w.task, title: w.title, at: w.at, reminders: w.reminders, ...(w.env ? { env: w.env } : {}) })),
      facts,
      machineEvents: (source, node, since) => store.machineHistory(this.o.workspace, source, node, since).events,
      ...this.storeSignal(),
    };
  }

  private placement?: { at: number; busy?: boolean };
  /**
   * Cluster mode (DOP_STORE_CLUSTER_PODS=<namespace>/<label selector>): on how many Kubernetes nodes the store cluster's
   * pods run, read at most once a minute in the background (the next Health shows it), with core's own read rights.
   */
  private notePlacement(): void {
    const spec = process.env.DOP_STORE_CLUSTER_PODS;
    const set = this.o.store.setStorePlacement?.bind(this.o.store);
    if (!spec || !set) return;
    const now = Date.now();
    if (this.placement && (this.placement.busy || now - this.placement.at < 60_000)) return;
    this.placement = { at: now, busy: true };
    const i = spec.indexOf('/');
    const ns = i > 0 ? spec.slice(0, i) : '';
    const sel = i > 0 ? spec.slice(i + 1) : '';
    const done = (v: { pods: number; ready: number; nodes: number; error?: string }) => { set(v); this.placement = { at: Date.now() }; };
    if (!/^[a-z0-9-]{1,63}$/.test(ns) || !sel) { done({ pods: 0, ready: 0, nodes: 0, error: 'DOP_STORE_CLUSTER_PODS: <namespace>/<label selector>' }); return; }
    const kube = inCluster();
    if (!kube) { done({ pods: 0, ready: 0, nodes: 0, error: 'core does not run in a Kubernetes cluster' }); return; }
    kube.get(`/api/v1/namespaces/${ns}/pods?labelSelector=${encodeURIComponent(sel)}`).then((r) => {
      if (r.status !== 200) { done({ pods: 0, ready: 0, nodes: 0, error: `the pods cannot be read (HTTP ${r.status})` }); return; }
      const items = ((r.body as { items?: { spec?: { nodeName?: string }; status?: { conditions?: { type: string; status: string }[] } }[] })?.items ?? []);
      const nodes = new Set(items.map((x) => x.spec?.nodeName).filter(Boolean));
      done({ pods: items.length, ready: items.filter((x) => x.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')).length, nodes: nodes.size });
    }, (e: Error) => done({ pods: 0, ready: 0, nodes: 0, error: `the pods cannot be read (${e.message.slice(0, 100)})` }));
  }

  /** The store's state for the bell: its error, or a backup that is late. */
  private storeSignal(): Pick<ProdInputs, 'store'> {
    const h = this.o.store.storeHealth?.();
    if (!h) return {};
    const own = this.o.sources?.ownCluster;
    // the record mode on the store cluster: its newest backup past Health's gate (late after 26 h, bad after 50 h or none)
    const rec = h;
    // (the embedded store: core's own daily backups; started without any on purpose is that person's choice, no bell)
    const late = rec.backup && (rec.backend === 'kurwa' || !rec.backup.accepted) && (!rec.backup.ok || rec.backup.accepted || rec.backup.stale);
    const stale = late && rec.backup
      ? { why: rec.backup.why || 'the store cluster reports no recent backup', level: rec.backup.ok && !rec.backup.accepted ? 'late' as const : 'bad' as const, ...(rec.backup.lastOkAt ? { lastOkAt: rec.backup.lastOkAt } : {}), ...(rec.backend === 'kurwa' ? {} : { embedded: true }) } : undefined;
    return { store: { ...(h.error ? { error: h.error } : {}), ...(own ? { cluster: own } : {}), ...(stale ? { backup: stale } : {}) } };
  }

  /** GET /api/prod and its actions: what is wrong with production now; a person sets environments and mutes. */
  private async prodApi(method: string, p: string, who: Who, b: Record<string, unknown>, url: URL): Promise<unknown> {
    try {
      if (method === 'GET' && p === '/api/prod') {
        const all = { ...this.prodFixes(await this.prod.get()), pages: this.oncall.pages() };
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

  /** The ticket draft of a finding, with the link to it on Inbox → Findings when the Workspace names the dashboard's address. */
  private draftOf(f: Finding): { summary: string; description: string } {
    const d = findingTicketDraft(f);
    return { ...d, description: withLink(d.description, 'Patterns', findingLink(this.catalogue, this.o.workspace, f.key)) };
  }

  /** The catalogue in force (Settings may have changed it since start). */
  private get catalogue(): Catalogue { return this.o.settings?.catalogue ?? this.o.catalogue; }
  /** The estimates of this profile (SPEC §5.10.18), with the playbooks of the catalogue in force. */
  /** Why a task failed (SPEC §5.10.21): the one the loop runs, else a rules-only one over the same store. */
  /**
   * The daily brief's weekly line (owner 2026-12-28): on the day `spec.context.autofix.weekly` names (Monday by
   * default; off: never), last week's failures, how many dop fixed (the re-run ended Done) and the top cause.
   */
  weeklyFailures(): { failed: number; fixed: number; top: string | null; label: string | null; link: string; say: string } | null {
    const day = this.autofix().settings().weekly;
    if (!day || day === 'off' || WEEK_DAYS[new Date(this.now()).getUTCDay()] !== day) return null;
    // the tasks that failed or blocked in the last 7 days, those dop fixed since included (Why tasks fail's 7 days)
    const week = this.now() - 7 * 86_400_000;
    const items = this.autofix().list(7).items.filter((i) => (i.failure?.updated ?? i.fix?.at ?? 0) >= week);
    const n = new Map<keyof typeof CATEGORY_LABEL, number>();
    for (const i of items) { const c = i.failure?.category ?? i.fix?.category; if (c) n.set(c, (n.get(c) ?? 0) + 1); }
    const top = [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const label = top ? CATEGORY_LABEL[top] : null;
    const fixed = this.autofix().log(7).helped;
    const say = `Last week: ${items.length} failure${items.length === 1 ? '' : 's'}, ${fixed} fixed by dop${label ? `, top cause: ${label}` : ''} → Why tasks fail.`;
    return { failed: items.length, fixed, top, label, link: '#tasks/failures?days=7', say };
  }
  failures(): FailureAnalyzer { return this.o.failures ?? new FailureAnalyzer({ store: this.o.store, workspace: this.o.workspace, catalogue: () => this.catalogue, now: () => this.now() }); }
  /** Fixing failures (SPEC §5.10.22): the loop's, else one without a model over the same store and operator. */
  autofix(): AutoFixer {
    return this.o.autofix ?? new AutoFixer({ store: this.o.store, workspace: this.o.workspace, catalogue: () => this.catalogue, failures: this.failures(), ops: this.o.operator,
      ...(this.o.settings ? { config: this.o.settings as unknown as AutofixConfig } : {}), track: (k, p) => this.runs.track(k, p), now: () => this.now() });
  }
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

  /**
   * This profile's Claude state (ConnectionService.claudeStatus), for Inbox → Needs you ("Connect Claude") and the
   * banners: only when Claude cannot sign in, unless `always`. Each profile connects its own Claude (owner 2026-12-31).
   */
  private claudeNeed(always = false): { claude?: ClaudeStatus } {
    if (!this.o.claudeStatus) return {};
    try {
      const c = this.o.claudeStatus();
      return always || c.state !== 'connected' ? { claude: c } : {};
    } catch { return {}; }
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
    const s = sid ? this.sessions.get(sid) : undefined;
    if (!s || s.until < this.now()) { if (sid && s) this.sessions.drop(sid); return undefined; }
    // a code grant moves its end on with each use (30 days, 90 at most); a token grant ends after 12 hours
    const here = this.sessions.use(s, this.o.workspace, this.now());
    if (!here) return undefined;
    // the person or token must still exist, with the roles they have now (security review 0.1, M3)
    if (here.th) {
      const t = this.o.tokens.byHash(here.th);
      if (!t) { this.sessions.forget(s, this.o.workspace); return undefined; }
      return { name: t.name, roles: t.roles, via: 'cookie' };
    }
    if (here.code && this.o.users) {
      const u = this.o.users.list().find((x) => x.name === here.name);
      if (!u) { this.sessions.forget(s, this.o.workspace); return undefined; }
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
    const soloYou = solo.on && who.name === solo.owner && who.via !== 'bearer' && !!who.code && !this.o.noAuth;
    // the dashboard (a browser): a production host is confirmed by the button that names it; a terminal types it
    const click = !this.o.noAuth && who.via === 'cookie';
    return { by: who.name, roles: who.roles, anyone: this.anyoneOf(who), soloYou, ...(soloYou && who.via === 'cookie' ? { soloClick: true } : {}), ...(click ? { click: true } : {}), stepUp: this.stepUp(who) };
  }

  /**
   * May this caller confirm a production host with the button that names it ({ click: true }) instead of typing it:
   * a person signed in to the dashboard with a code (owner 2026-12-25). Never a token, a token's browser, a seat or a
   * terminal (those type the name; a terminal's own approval also gives a fresh code).
   */
  private clicks(who: Who): boolean {
    return !this.o.noAuth && who.via === 'cookie' && !!who.code && !isSeat(who.name) && !who.roles.some(isSeat);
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
    // the dashboard, signed in with the code: the button "Approve my own change" is the confirmation, nothing typed
    const dashboard = !this.o.noAuth && who.via === 'cookie' && !!who.code;
    return { state: this.solo(), via, ...(typeof b.confirm === 'string' ? { confirm: b.confirm } : {}), ...(dashboard ? { dashboard: true } : {}) };
  }

  private async body(req: http.IncomingMessage, max = 64 * 1024): Promise<Record<string, unknown>> {
    return this.json(await this.raw(req, max));
  }
  /** The bytes of a request body (a signed webhook is checked over exactly these). */
  private async raw(req: http.IncomingMessage, max: number): Promise<Buffer> {
    const parts: Buffer[] = [];
    let n = 0;
    if (Number(req.headers['content-length'] ?? 0) > max) throw new HttpError(413, 'body too large');
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > max) throw new HttpError(413, 'body too large');
      parts.push(c as Buffer);
    }
    return Buffer.concat(parts);
  }
  private json(raw: Buffer): Record<string, unknown> {
    if (!raw.length) return {};
    try {
      const v = JSON.parse(raw.toString('utf8')) as unknown;
      if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
      return v as Record<string, unknown>;
    } catch { throw new HttpError(400, 'the body must be a JSON object'); }
  }

  private task(key: string) {
    const t = this.o.store.getTask(key);
    if (!t || t.workspace !== this.o.workspace) throw new HttpError(404, `task ${key} not found`);
    return t;
  }

  /**
   * The ticket as the task page shows it: each comment's newest version (Markdown when the whole ticket was read, else
   * the text), without the ones deleted in the tracker; the description in Markdown and the files, once read.
   */
  private ticketOfTask(key: string) {
    const { store } = this.o;
    const rows = store.auditOf(['ticket.comment', 'ticket.comment.full', 'ticket.comment.deleted', 'ticket.full'], { task: key });
    const comments = new Map<string, Record<string, unknown>>();
    const rich = new Map<string, { version?: string; markdown?: string }>();
    const deleted = new Set<string>();
    let ticket: Record<string, unknown> | null = null;
    for (const r of rows) {
      const d = r.data as Record<string, unknown> & { id?: string; version?: string; markdown?: string };
      if (r.kind === 'ticket.full') { ticket = d; continue; }
      if (r.kind === 'ticket.comment.deleted') { if (d.id) deleted.add(d.id); continue; }
      if (r.kind === 'ticket.comment.full') { if (d.id) rich.set(d.id, d); continue; }
      if (d.id) { comments.set(d.id, d); deleted.delete(d.id); }
    }
    const list = [...comments.values()].filter((c) => !deleted.has(String(c.id))).map((c) => {
      const m = rich.get(String(c.id));
      // the Markdown of the same version only: an edit read by a poll shows its new text until the ticket is read again
      return m?.markdown !== undefined && (m.version === c.version || c.version === undefined) ? { ...c, markdown: m.markdown } : c;
    });
    const files = this.o.media ? this.o.media.list(key) : [];
    return { comments: list, ticket: ticket ? { ...ticket, attachments: files } : files.length ? { attachments: files } : null };
  }

  /**
   * One page of the task's timeline (SPEC §5.6.23): from the rows the task page reads already (the task's audit rows
   * through the per-task index, its plan, steps and outbox), so it costs no read of its own on a store cluster.
   */
  timelineOf(key: string, q: URLSearchParams) {
    const { store } = this.o;
    const task = this.task(key);
    const plan = store.getPlan(key);
    const list = (n: string) => (q.get(n) ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
    const before = q.get('before') ?? '';
    return timelinePage({
      task, rows: this.auditByTask().rows(key, Infinity), plan: plan ?? null, steps: plan ? store.getSteps(key, plan.version) : [],
      outbox: store.listOutbox({ task: key }).filter((d) => d.workspace === this.o.workspace),
    }, { order: q.get('order') === 'desc' ? 'desc' : 'asc', ...(/^[as][\w.-]{1,80}$/.test(before) ? { before } : {}), limit: Number(q.get('limit') ?? TIMELINE_PAGE) || TIMELINE_PAGE, sources: list('source'), kinds: list('kind') });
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
      // the task budget in force (task-budget.ts): the Policy's per task, what a person added, and "raise by $N"
      budget: { ...this.o.operator.taskBudget(key), raiseUsd: this.raiseUsd() },
      usage: usageView(store, { from: 0, task: key }),
      outbox: store.listOutbox({ task: key }).filter((d) => d.workspace === this.o.workspace).map((d) => this.outboxView(d)),
      // the Reply box: where a person's own message can go (the task's ticket, its Slack thread)
      reply: this.replyTargets(key).map(({ id, label, target, blocked }) => ({ id, label, target, blocked: blocked ?? null })),
      ...this.ticketOfTask(key),
      // what dop chose for the questions a person left to it (SPEC §5.6.20): "dop assumed" on the task page
      assumptions: store.auditOf(['task.assumption'], { task: key }).map((r) => { const d = r.data as { questions?: string[]; assumptions?: string[] }; return { at: r.at, questions: d.questions ?? [], assumptions: d.assumptions ?? [] }; }),
      errors: this.o.operator.errors(key),
      // why it failed or blocked (SPEC §5.10.21): category, evidence, the fix and where it is made
      failure: this.failures().of(key) ?? null,
      // what dop did or proposes about it (SPEC §5.10.22): the newest fix of the task
      autofix: this.autofix().fixOf(key) ?? null,
      // a person closed it (obsolete, done another way, a duplicate, won't do): out of the lists, under Closed; Undo
      closed: closedOf(store, key) ?? null,
      // which playbooks triage was offered, and why the others were left out (the newest triage)
      offered: (store.auditOf(['triage.offered'], { task: key }).at(-1)?.data as { text?: string } | undefined)?.text ?? null,
      // the built-in fallback triage took (SPEC §7.3), and for a task that needs a playbook the choices of its card
      fallback: (store.auditOf(['triage.fallback', 'triage.picked'], { task: key }).at(-1)?.data as object | undefined) ?? null,
      playbookChoice: task.state === 'NeedsPlaybook' || (task.state === 'Blocked' && !store.getPlan(key)) ? this.playbookChoice(key) : null,
      // why this playbook (and so this agent) was chosen, and which others were offered or left out (owner 2026-12-29)
      triage: this.triageView(key),
      // how long its question waits, the reminders sent, who else was asked, when it pauses (SPEC §7.4)
      questionWait: this.questionWaits().find((w) => w.task === key) ?? null,
      // "Allow all for this task" in force: W1 on which hosts, until when (the header shows it with End)
      allowance: (() => { const a = activeAllowance(store, this.o.workspace, `task:${key}`); return a ? allowanceView(a) : null; })(),
      // a person paused it (SPEC §5.13): who, when, at which step, and whether the step already waits for Resume
      paused: (() => { try { return this.o.operator.pauseState(key) ?? null; } catch { return null; } })(),
      // what people wrote to the agent that it has not read yet
      messages: (() => { try { return this.o.operator.pendingMessages(key).length; } catch { return 0; } })(),
      // which Service it is about (a person may change it) and what each model call was given (SPEC §5.6)
      service: this.o.knowledge ? this.o.knowledge.taskService(key) : null,
      context: store.auditOf(['step.context'], { task: key }).map((r) => ({ at: r.at, ...(r.data as object) })),
      audit: this.auditByTask().rows(key, 50),
      // numbers measured in the team's monitoring for this task, before and after its change (SPEC §5.10.15)
      evidence: store.auditOf(['evidence.before', 'evidence.look', 'evidence.after', 'evidence.skipped'], { task: key }).map((r) => ({ phase: r.kind.slice(9), ...(r.data as object), recordedAt: r.at })),
      // what dop asked the requester, unanswered (Clarifying), and the access it could not get: the job's chat shows both
      asked: task.state === 'Clarifying' || task.state === 'Waiting' ? this.taskAsked(key) : null,
      // the open questions of its steps (an ask a plan step waits for, Before I start, Ask a person): answered on the task page too
      questions: ['Done', 'Failed'].includes(task.state) ? [] : ((open) => (open.length ? ((tree) => open.map((a) => askView(a, tree, task.title)))(this.o.operator.knowledgeTree()) : []))(this.o.operator.asks({ task: key }).filter((a) => a.status === 'open')),
      // what the person's answers on this task saved as knowledge (7 days): "Saved as knowledge: 2 facts · Undo"
      answerFacts: this.o.answerKnowledge ? this.o.answerKnowledge.list({ task: key }).filter((r) => r.kind === 'clarify') : [],
      access: task.state === 'Done' ? [] : this.taskAccess(key),
      // why it is not moving (task-why.ts, owner 2026-12-29): the banner at the top of the task page
      why: this.whyOf(key),
    };
  }

  /**
   * Why a task is not moving (task-why.ts): who it waits on, the cause in a sentence, since when, the button that moves
   * it on and who may press it; a working task with no progress for the Policy's `spec.stalls.after` is stalled. Null
   * for a task that ended (or one this install cannot read).
   */
  whyOf(key: string, shared: WhyShared = {}): TaskWhy | null {
    const { store, operator: op } = this.o;
    const t = store.getTask(key);
    if (!t || t.workspace !== this.o.workspace || t.state === 'Done' || t.state === 'Failed') return null;
    try {
      const now = this.now();
      const plan = store.getPlan(key);
      const steps = plan ? store.getSteps(key, plan.version) : [];
      // the task's rows from the index (kept in memory, the missing ones in one read): the newest 80 for the answer, all
      // of them when the failure is classified again or the move to Blocked is looked up (no auditOf per task)
      let all: AuditRow[] | undefined;
      const allRows = () => (all ??= this.auditByTask().rows(key, Infinity));
      const rows = this.auditByTask().rows(key, 80);
      const pol = this.policySpec() as (Policy['spec'] & { stalls?: { after?: string } }) | undefined;
      const waiting = steps.find((s) => s.state === 'awaiting-approval');
      const rule = waiting ? op.approvalRule(key, waiting.step) : undefined;
      const blockedEarly = t.state === 'NeedsPlaybook' || (t.state === 'Blocked' && !plan);
      // the step another core holds: its claim is open, not ours, and still leased
      const open = plan?.steps.find((s) => !['done', 'skipped'].includes(steps.find((r) => r.step === s.id)?.state ?? 'pending'));
      const cl = open ? store.getClaim(`${key}#${plan!.version}#${open.id}`) : undefined;
      const session = op.sessions.get(key);
      let remaining: number | null = null;
      if (['New', 'Triaged', 'Planned', 'Executing', 'Verifying'].includes(t.state)) { try { remaining = this.estimates().view(t)?.remaining?.p50 ?? null; } catch { /* no estimate */ } }
      const f = t.state === 'Blocked' ? this.failures().of(key, shared.failures?.(), allRows) ?? null : null;
      // the shared map has every fix (a task without one is not in it): no read of them again per task
      const fx = t.state === 'Blocked' ? ((shared.fixes ? shared.fixes().get(key) : this.autofix().fixOf(key)) as ReturnType<AutoFixer['fixOf']>) ?? null : null;
      const waits = shared.waits ?? this.questionWaits();
      const killed = store.isDenied([`workspace:${this.o.workspace}`]);
      return taskWhy({
        task: t, now, plan: plan ? { version: plan.version, steps: plan.steps.map((s) => ({ id: s.id, tier: s.tier, do: s.do })) } : null,
        steps: steps.map((s) => ({ step: s.step, state: s.state, result: s.result, updated: s.updated })),
        rows: rows.map((r) => ({ seq: r.seq, at: r.at, actor: r.actor, kind: r.kind, data: r.data })),
        failure: f, fix: fx, question: waits.find((w) => w.task === key) ?? null,
        asks: (shared.asks ? shared.asks.get(key) ?? [] : op.asks({ task: key })).filter((a) => a.status === 'open').map((a) => ({ id: a.id, ...(a.step ? { step: a.step } : {}), ...(a.to ? { to: a.to } : {}), at: a.at, questions: a.questions.map((q) => ({ text: q.text })) })),
        access: this.taskAccess(key, shared.creds ? shared.creds.get(key) ?? [] : undefined).map((c) => ({ credential: c.because.credential, error: c.because.error, at: c.because.at })),
        drafts: store.listOutbox({ task: key, status: 'draft' }).filter((d) => d.workspace === this.o.workspace).map((d) => ({ id: d.id, kind: d.kind })),
        watches: store.listWatches({ task: key, status: 'active' }).map((w) => ({ id: w.id, ...(w.step ? { step: w.step } : {}), kind: w.kind, status: w.status, nextAt: w.nextAt, deadline: w.deadline,
          what: String((rows.filter((r) => r.kind === 'watch.added' && (r.data as { id?: number }).id === w.id).at(-1)?.data as { what?: string } | undefined)?.what ?? '') || undefined })),
        approval: waiting && rule ? { step: waiting.step, tier: waiting.tier, approvers: rule.approvers, fourEyes: rule.fourEyes } : null,
        playbookChoice: blockedEarly ? { reason: this.playbookChoice(key, allRows).reason } : null,
        killed: killed ? { reason: killed.reason } : null,
        run: { running: this.runs.has(key), size: this.runs.size, wip: this.runs.wip },
        claim: cl && cl.state === 'claimed' && cl.leaseUntil > now && !this.runs.has(key) ? { step: open!.id, owner: cl.owner, leaseUntil: cl.leaseUntil } : null,
        session: session ? { updated: session.updated, ...(session.step ? { step: session.step } : {}), ...(session.ended ? { ended: session.ended } : {}) } : null,
        remainingMs: remaining, stallMinutes: stallMinutesOf(pol?.stalls?.after),
        ...(pol?.budgets ? { budgets: pol.budgets } : {}),
        ...(pol?.budgets?.usdPerTask !== undefined ? { raiseUsd: this.raiseUsd() } : {}),
      });
    } catch (e) {
      this.o.log?.(`why ${key}: ${(e as Error).message}`);
      return null;
    }
  }

  /** One pass of the notices (task-why.ts): a task that began to wait on a person, or stalled, is noticed once. */
  async whyTick(): Promise<{ noticed: string[]; sent: string[]; held: string[] }> { return this.whyNotices.tick(this.whyAll().values()); }

  /** The notices every minute while the profile runs. */
  startWhy(signal: AbortSignal, everyMs = 60_000): void {
    // the task index of the audit, read ahead in small steps: the Inbox's first open does not read the whole chain
    void this.auditByTask().warm(signal).catch((e) => this.o.log?.(`audit index: ${(e as Error).message}`));
    const t = setInterval(() => { void this.whyTick().catch((e) => this.o.log?.(`why notices: ${(e as Error).message}`)); }, everyMs);
    t.unref?.();
    signal.addEventListener('abort', () => clearInterval(t), { once: true });
  }

  /** The answer for every task that has not ended, by key (what every task reads, read once: whyShared). */
  whyAll(shared: WhyShared = this.whyShared()): Map<string, TaskWhy> {
    const out = new Map<string, TaskWhy>();
    for (const t of this.o.store.listTasks({ workspace: this.o.workspace })) {
      if (t.state === 'Done' || t.state === 'Failed') continue;
      const w = this.whyOf(t.key, shared);
      if (w) out.set(t.key, w);
    }
    return out;
  }

  /**
   * What whyOf reads for every task, read once for a list of them: the question waits, the open asks and the failed
   * sign-ins by task (from the kind cache of the audit: the rows written since the last call, not one index read per
   * task), and, once a Blocked task needs them, the recorded failures and the auto-fixes. A part that cannot be read is
   * left out: whyOf then reads it per task.
   */
  private whyShared(): WhyShared {
    const store = this.o.store;
    const out: WhyShared = { waits: this.questionWaits() };
    try {
      const asks = new Map<string, OpenAsk[]>();
      for (const a of asksOfRows(auditKinds(store).of(ASK_KINDS))) { const l = asks.get(a.task); if (l) l.push(a); else asks.set(a.task, [a]); }
      out.asks = asks;
    } catch { /* per task */ }
    try {
      const creds = new Map<string, AuditRow[]>();
      for (const r of auditKinds(store).of(['cred.failed', 'cred.refused'])) { if (!r.task) continue; const l = creds.get(r.task); if (l) l.push(r); else creds.set(r.task, [r]); }
      out.creds = creds;
    } catch { /* per task */ }
    // read only when a Blocked task asks for them (most lists have none)
    let failures: Map<string, TaskFailure> | undefined, fixes: Map<string, unknown> | undefined;
    out.failures = () => (failures ??= this.failures().stored());
    out.fixes = () => (fixes ??= this.autofix().fixes());
    return out;
  }

  /** Every question dop asked that waits (SPEC §7.4); empty when it cannot be read. */
  private questionWaits(): QuestionWait[] {
    try { return this.o.operator.questionReminders().waits(); } catch { return []; }
  }

  /**
   * Why the task has its playbook (and so its agent), from the newest triage: the coordinator's one sentence, or who
   * picked it; the others that were offered (each with its agent; the built-in fallbacks marked), the ones core left out
   * before the model was asked (with why), the fallback core took, and whether a person may change it now (no change
   * step started). Null when the task was never triaged and has no playbook.
   */
  triageView(key: string): {
    playbook: string | null; agent: string | null; title: string | null; why: string | null; by: 'coordinator' | 'person' | 'core';
    offered: { name: string; agent: string | null; title: string | null; builtin?: true }[]; leftOut: { name: string; why: string }[];
    fallback?: { playbook: string; why: string }; pinned?: string;
    change: { playbooks: { name: string; title: string; agent: string; builtin: boolean }[] } | null;
  } | null {
    const { store, operator: op } = this.o;
    const t = this.task(key);
    const offer = store.auditOf(['triage.offered'], { task: key }).at(-1);
    const tri = store.auditOf(['triage'], { task: key }).at(-1);
    const picked = store.auditOf(['triage.picked'], { task: key }).at(-1);
    if (!t.playbook && !offer) return null;
    const od = (offer?.data ?? {}) as { offered?: string[]; leftOut?: { playbook: string; why: string }[]; fallbacks?: string[]; pinned?: string };
    const td = (tri?.data ?? {}) as { why?: string };
    const fb = store.auditOf(['triage.fallback'], { task: key }).at(-1);
    const fbd = fb && (!picked || fb.seq > picked.seq) ? fb.data as { playbook?: string; why?: string } : undefined;
    const byPerson = !!picked && (!tri || picked.seq > tri.seq);
    const pdata = (picked?.data ?? {}) as { why?: string; followUpOf?: string };
    const why = byPerson ? (pdata.why ?? `picked by ${picked!.actor}${pdata.followUpOf ? ` (a read-first follow-up of ${pdata.followUpOf})` : ''}`)
      : (td.why ?? fbd?.why ?? null);
    const info = (n: string) => op.playbookInfo(n);
    const pb = t.playbook ?? null;
    const own = pb ? info(pb) : undefined;
    const fallbacks = od.fallbacks ?? [];
    const ch = op.playbookChange(key);
    return {
      playbook: pb, agent: own?.agent ?? null, title: own?.title ?? null, why: why ? String(why).slice(0, 300) : null,
      by: byPerson ? 'person' : fbd && !td.why ? 'core' : 'coordinator',
      offered: [...(od.offered ?? []), ...fallbacks.filter((n) => !(od.offered ?? []).includes(n))].map((n) => { const i = info(n); return { name: n, agent: i?.agent ?? null, title: i?.title ?? null, ...(fallbacks.includes(n) ? { builtin: true as const } : {}) }; }),
      leftOut: (od.leftOut ?? []).map((x) => ({ name: x.playbook, why: x.why })),
      ...(fbd?.playbook ? { fallback: { playbook: fbd.playbook, why: String(fbd.why ?? '') } } : {}),
      ...(od.pinned ? { pinned: od.pinned } : {}),
      change: ch.can && t.state !== 'NeedsPlaybook' ? { playbooks: op.pickablePlaybooks().filter((p) => p.name !== pb).map((p) => ({ name: p.name, title: p.title, agent: p.agent, builtin: p.builtin })) } : null,
    };
  }

  /** The card of a task that needs a playbook (SPEC §7.3): why, what a person may pick, and the three ways on. */
  private playbookChoice(key: string, rows?: () => readonly AuditRow[]): { reason: string; playbooks: ReturnType<Operator['pickablePlaybooks']>; investigate: boolean; draft: string } {
    const moved = rows ? rows().findLast((r) => r.kind === 'task.state') : this.o.store.auditOf(['task.state'], { task: key }).at(-1);
    const playbooks = this.o.operator.pickablePlaybooks();
    return { reason: String((moved?.data as { reason?: string } | undefined)?.reason ?? 'no playbook fits'), playbooks, investigate: playbooks.some((p) => p.name === 'investigate'), draft: '#config/new/Playbook' };
  }

  // ---------------------------------------------------------------- knowledge (SPEC §5.6)
  private kv(): KnowledgeView {
    if (!this.o.knowledge) throw new HttpError(404, 'this install keeps no knowledge');
    return this.o.knowledge;
  }
  private async knowing<T>(fn: () => T | Promise<T>): Promise<T> {
    try { return await fn(); } catch (e) { throw e instanceof KnowledgeError || e instanceof SuggestError || e instanceof SeatError || e instanceof KbError ? new HttpError(e.status, e.message) : e; }
  }
  private vacuumOf(): Vacuum {
    if (!this.o.vacuum) throw new HttpError(404, 'the knowledge vacuum is not set up in this install');
    return this.o.vacuum;
  }
  private reviewer(): Reviewer {
    if (!this.o.reviewer) throw new HttpError(404, 'review help is not set up in this install');
    return this.o.reviewer;
  }
  private deskOf(): ReviewDesk {
    if (!this.o.desk) throw new HttpError(404, 'the review list is not set up in this install');
    return this.o.desk;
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
  private afterOf(): AfterTask {
    if (!this.o.afterTask) throw new HttpError(404, 'the knowledge re-check after a task is not set up in this install');
    return this.o.afterTask;
  }
  private learner(): Learner {
    if (!this.o.learner) throw new HttpError(404, 'the learn step is not set up in this install');
    return this.o.learner;
  }
  /** May this person read the knowledge-base files labelled internal (Policy knowledge.internal.readers, default the admins)? */
  private readsInternal(who?: Who): boolean { return !!who && personReadsInternal(this.catalogue, this.o.workspace, who); }
  private kbOf(): KbSync {
    if (!this.o.kb) throw new HttpError(404, 'knowledge bases are not set up in this install');
    return this.o.kb;
  }

  private knowledgeGet(p: string, url: URL, who?: Who): unknown {
    const k = this.kv();
    // knowledge bases in git (docs/knowledge-repos.md): each one's card, and the files that wait for a place
    if (p === '/api/knowledge/kb') {
      const internal = this.readsInternal(who);
      return { sources: this.kbOf().cards({ internal }), queue: this.kbOf().queue({ internal }), internal };
    }
    if (p === '/api/knowledge/kb/files') {
      const source = url.searchParams.get('source') ?? '';
      if (!source) throw new HttpError(400, 'source is needed');
      return this.kbOf().files(source, { internal: this.readsInternal(who) });
    }
    if (p === '/api/knowledge/kb/file') {
      const source = url.searchParams.get('source') ?? '', path = url.searchParams.get('path') ?? '';
      if (!source || !path) throw new HttpError(400, 'source and path are needed');
      return this.kbOf().file(source, path, { internal: this.readsInternal(who) });
    }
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
    // knowledge after a task (SPEC §5.6.21): To review's cards (14 days), or every check of one task
    if (p === '/api/knowledge/after') {
      const task = url.searchParams.get('task');
      if (task !== null) { if (!isTaskKey(task)) throw new HttpError(400, 'task is a task key'); return this.afterOf().forTask(task); }
      const days = Number(url.searchParams.get('days') ?? '14');
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, 'days is 1 to 90');
      return this.afterOf().list({ days });
    }
    if (p === '/api/knowledge/review') return this.reviewer().view();
    // To review as one list (owner 2026-12-29): every waiting item once, by where it came from; ?task=: one task's
    if (p === '/api/knowledge/desk') {
      const task = url.searchParams.get('task');
      if (task !== null) { if (!isTaskKey(task)) throw new HttpError(400, 'task is a task key'); return this.deskOf().forTask(task); }
      // the badge of the side menu reads only the number (every page asks for it: the whole list is 70-350 KB)
      if (url.searchParams.get('count') === '1') return { total: this.deskOf().view().total };
      // auto-discard (SPEC §5.22.8): what dop dropped by itself this week with Bring back, and the disagreements it settled
      const pol = this.o.autoApply?.policy();
      return { ...this.deskOf().view(), accepted: this.deskOf().accepted(7), discarded: this.o.autoApply?.discarded() ?? [], resolved: this.o.knowledgeWorker?.resolved() ?? [], discard: pol ? { on: pol.discard, below: pol.discardBelow } : null };
    }
    if (p === '/api/knowledge/review/stats') {
      const days = Number(url.searchParams.get('days') ?? '7');
      const tz = Number(url.searchParams.get('tz') ?? '0');
      if (!Number.isInteger(days) || days < 1 || days > 31) throw new HttpError(400, 'days is 1 to 31');
      if (!Number.isInteger(tz) || tz < -900 || tz > 900) throw new HttpError(400, 'tz is minutes from UTC (the browser\'s getTimezoneOffset)');
      return this.deskOf().stats({ days, tzOffset: tz });
    }
    // the knowledge worker (SPEC §5.22.8): where it runs, its heartbeat, the queue, the day against its cap
    if (p === '/api/knowledge/worker') { if (!this.o.knowledgeWorker) throw new HttpError(404, 'the knowledge worker is not set up in this install'); return { ...this.o.knowledgeWorker.status(), settings: this.o.knowledgeWorker.settings() }; }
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
    // the sources of a node (SPEC §5.6.18): what is read, when, what it gave; which repositories and sites may be named
    if (p === '/api/knowledge/sources') {
      if (!this.o.knowSources) throw new HttpError(404, 'sources are not set up in this install');
      const node = q('node');
      return { sources: this.o.knowSources.list(node), repos: this.o.knowSources.repos().map((r) => ({ repo: r.repo, service: r.service })), sites: this.docSites().sites ?? [] };
    }
    // Confirm all on a node (SPEC §5.6.16): what it would confirm, each with its stamp; read-only
    if (p === '/api/knowledge/branch') {
      if (!this.o.branch) throw new HttpError(404, 'confirm all on a node is not set up in this install');
      try { return { ...this.o.branch.preview(q('node') ?? '', q('below') === '1'), batches: this.o.branch.batches().slice(0, 10) }; } catch (e) { if (e instanceof BranchError) throw new HttpError(e.status, e.message); throw e; }
    }
    // claims (SPEC §5.6.22): the facts in doubt, and the facts held true on a day
    if (p === '/api/knowledge/doubts') { const t = k.tree(); return { facts: (this.o.claims?.doubts() ?? []).slice(0, 500).map((f) => ({ id: f.id, node: f.node, where: t.labelOf(f.node), text: f.text, status: f.status, ...f.source.claim!.doubt! })) }; }
    if (p === '/api/knowledge/as-of') return k.asOf(q('day') ?? '', (q('q') ?? '').slice(0, 300));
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
      return k.chunks({ service, ...(q('repo') ? { repo: q('repo')! } : {}), ...(q('path') ? { path: q('path')! } : {}), offset: Number(q('offset') ?? '0') || 0, ...(this.readsInternal(who) ? { internal: true } : {}) });
    }
    if (p === '/api/knowledge/preview') {
      const task = q('task');
      if (!task || !isTaskKey(task)) throw new HttpError(400, 'task is a task key');
      return k.preview(task, { internal: this.readsInternal(who) });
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
    // a node's archive: what it takes with it (?node=), and the archives not restored yet
    if (p === '/api/knowledge/nodes/archive') { const node = url.searchParams.get('node') ?? ''; if (!node) throw new HttpError(400, 'node'); return k.nodeArchiver().plan(node); }
    if (p === '/api/knowledge/nodes/archived') return k.nodeArchiver().archived();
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
    // "not checked for a while" (SPEC §5.6.21): neither changed nor found still true by a check for staleDays
    const fresh = this.o.afterTask ? { verified: this.o.afterTask.verifiedAt(), staleMs: this.o.afterTask.staleMs() } : {};
    const v = k.node(kind, id, { below: q('below') === '1' || q('below') === 'true', ...(q('q') ? { q: q('q')!.slice(0, 200) } : {}), filter: filter as FactFilter, ...(group ? { group: group as FactGroup } : {}),
      ...(q('env') ? { env: q('env')! } : {}), offset: num('offset', 0), limit: Math.min(200, Math.max(1, num('limit', 50))), ...fresh });
    // the recheck's stamp on each fact (SPEC §5.6.19): "checked <date>, by <what>"; a fact found the same is fresh again
    if (this.o.recheck) {
      const stamps = this.o.recheck.stamps();
      for (const f of v.facts.items as { id: number; stale?: boolean; checked?: unknown }[]) {
        const c = stamps.get(f.id);
        if (!c) continue;
        f.checked = { at: c.at, verdict: c.verdict, by: c.by, ...(c.correction ? { correction: c.correction } : {}) };
        if (c.verdict === 'same' && !this.o.afterTask) f.stale = false;
      }
    }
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
    // the Service or OrgUnit resource it is made of (⋯ → Settings of this node…): this profile's, else the shared one
    const ck = v.entity.kind === 'service' ? 'Service' : ['company', 'department', 'team'].includes(v.entity.kind) ? 'OrgUnit' : null;
    const cn = v.entity.id.replace(/^(service|org):/, '');
    const ce = ck ? this.catalogue.entries.find((e) => e.kind === ck && e.name === cn && e.workspace === this.o.workspace && e.resource) ?? this.catalogue.entries.find((e) => e.kind === ck && e.name === cn && !e.workspace && e.resource) : undefined;
    const config = ce ? { kind: ck!, name: cn, shared: !ce.workspace } : null;
    return { ...v, config, findings, counts: { ...v.counts, findings: findings.length }, chat: { on: !!(this.o.chat && this.o.knowledgeChat), id: chat ?? null, earlier }, gaps: gapsOfNode(this.o.operator.gaps(), v.entity.id) };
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
    // any change: the list (and the Inbox's view of it) is read again
    this.o.desk?.drop();
    const str = (n: string) => (typeof b[n] === 'string' && (b[n] as string).trim() ? (b[n] as string).trim() : undefined);
    if (p === '/api/knowledge/doc-sites') return this.proposeDocSites(by, b);
    if (p === '/api/knowledge/facts') {
      const task = str('task');
      return k.add(by, { ...(str('node') ? { node: str('node')! } : {}), text: str('text') ?? '', ...(b.always === true ? { always: true } : {}), ...(typeof b.expires === 'number' ? { expires: b.expires } : {}), ...(task && isTaskKey(task) ? { task } : {}), ...(str('topic') ? { topic: str('topic')! } : {}), said: b.said, from: b.from, to: b.to, basis: b.basis });
    }
    // Suggest with AI: a run for Fill all, one fact at a time (progress, cancel); nothing is saved or confirmed here
    if (p === '/api/knowledge/vacuum/run') return this.vacuumOf().start(by, typeof b.dry === 'boolean' ? { dry: b.dry } : {});
    if (p === '/api/knowledge/vacuum/undo') return this.vacuumOf().undo(by, { ...(str('run') ? { run: str('run')! } : {}), ...(Number.isInteger(b.combine) ? { combine: b.combine as number } : {}) });
    // Check now (SPEC §5.6.19): read-only looks at what dop would ask about, before a person is asked
    if (p === '/api/knowledge/quick/recheck') { if (!this.o.recheck) throw new HttpError(404, 'recheck is not set up in this install'); return await this.o.recheck.run(by, Array.isArray(b.facts) ? { facts: (b.facts as unknown[]).map(Number).filter(Number.isInteger).slice(0, 30) } : {}); }
    // knowledge after a task (SPEC §5.6.21): Check now, Accept all, Undo; a person only (checked inside)
    if (p === '/api/knowledge/after/check') {
      const task = str('task');
      if (!task || !isTaskKey(task)) throw new HttpError(400, 'task is a task key');
      if (isSeat(by)) throw new HttpError(403, `${by} may not start a knowledge check: a person of the profile does`);
      return this.afterOf().view(await this.afterOf().run(task, { trigger: 'person', by }));
    }
    const af = /^\/api\/knowledge\/after\/(\d+)\/(accept|undo)$/.exec(p);
    if (af) return af[2] === 'accept' ? this.afterOf().accept(by, Number(af[1])) : this.afterOf().undo(by, Number(af[1]));
    if (p === '/api/knowledge/quick/prepare') return this.quickOf().prepare(by);
    // a second opinion's correction (S:<batch>/<n>) is answered here too: one API for every item of the list
    if (p === '/api/knowledge/quick/answer' && typeof b.id === 'string' && b.id.startsWith('S:')) {
      const ans = String(b.answer ?? '');
      return this.secondOf().act(by, { decision: b.id.slice(2), action: ans === 'keep' ? 'keep' : 'correct', ...(ans && ans !== 'keep' ? { answer: ans } : {}) });
    }
    if (p === '/api/knowledge/quick/answer') return this.o.autoApply ? this.o.autoApply.answer(by, b) : this.quickOf().answer(by, b);
    if (p === '/api/knowledge/quick/undo-auto') return this.deskOf().undoAccepted(by, b);
    // Confirm all from an import, on this page, matching the filter (owner 2026-12-31): one request, Undo per batch; a person only (the guard above)
    if (p === '/api/knowledge/quick/confirm-all') return this.deskOf().confirmAll(by, b);
    // what dop added by itself, seen and fine (Undo per item: undo); a person only (the guard above)
    if (p === '/api/knowledge/quick/seen') return this.deskOf().markSeen(by, b);
    // Check all N (SPEC §5.22.8): the looks again for every waiting fact; what passes is added as this person's answer
    if (p === '/api/knowledge/quick/check-all') {
      const w = this.o.knowledgeWorker;
      if (!w) throw new HttpError(404, 'the knowledge worker is not set up in this install');
      const r = await w.checkAll(by, this.autoOf().policy().scoreMin);
      const batch = r.passed.length ? this.autoOf().addChecked(by, r.passed) : undefined;
      this.o.desk?.drop();
      const added = batch?.decisions.length ?? 0;
      return { checked: r.checked, added, batch: batch?.id ?? null, left: this.deskOf().view().total, errors: r.errors };
    }
    // auto-discard: Bring back one discarded draft; undo a disagreement dop settled (a person only, as above)
    if (p === '/api/knowledge/quick/restore') { const r = this.autoOf().restore(by, b.decision); this.o.desk?.drop(); return r; }
    if (p === '/api/knowledge/quick/unresolve') {
      const w = this.o.knowledgeWorker;
      if (!w) throw new HttpError(404, 'the knowledge worker is not set up in this install');
      const r = w.unresolve(by, b.decision, (batch) => { this.autoOf().undo(by, { batch }); });
      this.o.desk?.drop();
      return r;
    }
    // the worker's stop switch: a person only
    if (p === '/api/knowledge/quick/worker') { if (!this.o.knowledgeWorker) throw new HttpError(404, 'the knowledge worker is not set up in this install'); return this.o.knowledgeWorker.setOn(by, b.on); }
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
    // Archive (retire a confirmed fact, reject a proposed one): its id comes back for Undo; restore puts it back as it was
    if (fa && (b.action === 'retire' || b.action === 'reject')) { const r = k.archiveFact(by, Number(fa[1]), b.action as 'retire' | 'reject'); return { ...r.fact, archive: r.archive }; }
    if (fa && b.action === 'restore') { const r = k.restoreFact(by, Number(fa[1]), Number.isInteger(b.archive) ? b.archive as number : undefined); return { ...r.fact, archive: r.archive, restored: true }; }
    if (fa) return k.act(by, Number(fa[1]), { ...(str('day') ? { day: str('day')! } : {}), ...(str('action') ? { action: str('action')! } : {}), ...(typeof b.text === 'string' ? { text: b.text } : {}), ...(str('node') ? { node: str('node')! } : {}), ...(typeof b.always === 'boolean' ? { always: b.always } : {}), ...(typeof b.expires === 'number' || b.expires === null ? { expires: b.expires as number | null } : {}), ...(str('service') ? { service: str('service')! } : {}), ...(str('task') && isTaskKey(str('task')!) ? { task: str('task')! } : {}) });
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

  /** Each task's audit rows by seq, kept from the tail (the task page shows the newest 50). */
  private auditByTask(): AuditTaskIndex { return auditTasks(this.o.store); }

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
      // the task's rows from the index (kept in memory once read): no read of the store per blocked task
      const mine = this.auditByTask().rows(t.key, Infinity).filter((r) => BLOCKED_KINDS.has(r.kind));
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
      // the budget cut it between two steps: Retry goes on from the next step once the budget allows it again; while it
      // is still spent, `budget.stops` says why and the card links to Spend (CHAT-1 had no button at all)
      if (BUDGET_SPENT.test(why)) {
        const plan = store.getPlan(t.key);
        const recs = plan ? store.getSteps(t.key, plan.version) : [];
        const next = plan?.steps.find((s) => !['done', 'skipped'].includes(recs.find((r) => r.step === s.id)?.state ?? 'pending'));
        // `stops`: why the budget still stops it now (null: Retry goes on); beside it the task budget as the task page has it
        const stops = this.o.operator.taskBudgetSpent(t.key) ?? null;
        return { task: t.key, title: t.title, since: movedAt(t.key), ...(next ? { step: next.id } : {}), reason: why, budget: { ...this.o.operator.taskBudget(t.key), raiseUsd: this.raiseUsd(), stops, href: '#settings/finance/spend' }, retry: true };
      }
      return { task: t.key, title: t.title, since: movedAt(t.key), reason: why, retry: false };
    });
    // tasks that need a playbook (SPEC §7.3): a person picks how they go on; also a task Blocked before it had a plan
    // (the old "no playbook fits", a refused playbook): it is listed here with the choice, not under Blocked
    const choosing = (t: (typeof tasks)[number]) => t.state === 'NeedsPlaybook' || (t.state === 'Blocked' && !store.getPlan(t.key) && !blocked.find((b) => b.task === t.key && ('source' in b || 'step' in b && b.step)));
    const needsPlaybook = tasks.filter(choosing).map((t) => ({ task: t.key, title: t.title, since: movedAt(t.key), state: t.state, ...this.playbookChoice(t.key, () => this.auditByTask().rows(t.key, Infinity)) }));
    // dop's questions that wait for a person, with their age, reminders and pause (SPEC §7.4): Clarifying and Waiting tasks
    // (a step's ask is in `questions` of /api/inbox already, with its own age)
    const waitingQuestions = this.questionWaits().filter((w) => w.kind === 'clarify');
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
    // a ticket the auto-filing rule drafted for a finding no longer open waits out of sight (it comes back if the finding opens again)
    const outbox = store.listOutbox({ workspace: this.o.workspace, status: 'draft' }).filter((d) => !waiting.has(d.id) && !isAutoDraftMoot(d, (id) => store.getFinding(id))).map((d) => this.outboxView(d));
    // Ward's findings that are new or changed since a person marked them seen, by rank (SPEC §5.11.2)
    const sec = this.securityInbox();
    return { approvals, sshCommands: this.o.chat?.sshPending() ?? [], sql: this.o.db?.pending() ?? [], issues, security: sec.items, securityMore: sec.more, securityMuted: sec.muted, blocked, needsPlaybook, waitingQuestions, asks, outbox, answeredAutomatically: answered, config: this.o.settings?.proposals({ open: !this.twoPerson().on }) ?? [], profiles: (this.o.profiles?.waiting(this.o.workspace) ?? 0) + (this.o.transfer?.requests({ open: true }).length ?? 0) + this.second.list({ open: true, kind: 'export-secrets' }).length, killed: store.isDenied([`workspace:${this.o.workspace}`]) ?? null };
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
    const facts = writerFacts(d.facts);
    // which sign-in of a person this place can send as (Jira comments, Slack threads), and whether the last send of one failed
    return { ...d, facts, auto: this.outbox.isAuto(d.kind), ...(t ? { title: t.title } : {}), blocked: this.outbox.blockedWhy(d) ?? null,
      signin: this.o.signins ? signinServiceOf(d) ?? null : null, signinFailed: !!d.error && SIGNIN_FAILED.test(d.error) };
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
    let n = 0;
    for (const s of this.sessions.byId.values()) {
      const w = s.who.get(from);
      if (w && !s.who.has(to)) { s.who.set(to, { ...w }); n++; }
    }
    if (n) this.sessions.changed();
  }

  /** May this request open that profile: signed in there (also an archived one, by its session or its tokens file)? */
  private mayOpen(req: http.IncomingMessage, name: string): boolean {
    const x = this.profiles().find((s) => s.o.workspace === name);
    if (x) { try { return !!x.who(req); } catch { return false; } }
    if (this.o.noAuth) return true;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) return !!this.o.profiles?.opens(name, auth.slice(7).trim());
    const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
    const s = sid ? this.sessions.get(sid) : undefined;
    return !!s && this.sessions.alive(s, s.who.get(name), this.now());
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
    return { ...(m ? { muted: { ...muteView(m), ...(quickOf(m) ? { quick: quickOf(m) } : {}), ...(m.key !== f.key ? { rule: m.key, ruleText: scopeText(m.key, findingScope(f).label) } : {}) } } : {}), ...(l || f.ticket ? { link: linkView(this.o.store, l ?? { workspace: f.workspace, key: f.key, by: '', at: f.first }, f) } : {}), ...(isWard(f) ? { ward: true } : {}) };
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
    // the open findings each rule mute holds, read once (only when there is one)
    const held = new Map<string, Finding[]>();
    if (this.mutes.list().some((m) => isScopeKey(m.key))) {
      for (const f of all.values()) {
        if (f.status !== 'open') continue;
        const k = this.mutes.active(f)?.key;
        if (k && isScopeKey(k)) held.set(k, [...(held.get(k) ?? []), f]);
      }
    }
    for (const m of this.mutes.list()) {
      if (m.key.startsWith('prod:')) continue; // a production problem's mute is on the bell, not a finding's
      if (isScopeKey(m.key)) {
        // a "Not needed" mute of a rule (SPEC §5.11.6): one row, with how many findings it holds now
        if (m.until !== null && this.now() >= m.until) continue;
        const hs = held.get(m.key) ?? [];
        if (filter && !hs.some(filter)) continue;
        const label = hs[0] ? findingScope(hs[0]).label : undefined;
        out.push({ key: m.key, title: scopeText(m.key, label), rule: true, scope: parseScope(m.key), held: hs.length, muted: { ...muteView(m), ...(quickOf(m) ? { quick: quickOf(m) } : {}) } });
        continue;
      }
      const f = all.get(m.key);
      if (f && filter && !filter(f)) continue;
      if (!f && filter) continue;
      if (f ? !this.mutes.active(f) : m.until !== null && this.now() >= m.until) continue;
      out.push(f ? this.findingView(f) : { key: m.key, title: m.key, gone: true, muted: { ...muteView(m), ...(quickOf(m) ? { quick: quickOf(m) } : {}) } });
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
  private taskAccess(key: string, rows?: readonly AuditRow[]) {
    const ws = this.o.workspace;
    const seen = new Set<string>();
    const out: (AccessCard & { because: { credential: string; error: string; at: number } })[] = [];
    for (const r of [...(rows ?? this.o.store.auditOf(['cred.failed', 'cred.refused'], { task: key }))].reverse()) {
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
  private taskAsked(key: string): { questions: string[]; at: number } | null { return askedOf(this.o.store, key); }

  /**
   * "Suggest answers" on the card of dop's questions: shown only to a person who may answer (signed in to the dashboard,
   * not a token or a seat) when the profile has a model; `on` false with `why` when it cannot run now (budget, kill switch).
   */
  private askSuggestState(who: Who): { show: boolean; on: boolean; auto: boolean; why: string | null; autoWhy: string | null; model: string | null; usd: number } | null {
    const sg = this.o.askSuggester;
    if (!sg) return null;
    const s = sg.cardState(who.name);
    let person = true;
    try { this.personOnly(who); } catch { person = false; }
    return { show: person && s.show, on: person && s.on, auto: person && s.auto, why: s.why, autoWhy: s.autoWhy, model: s.model, usd: s.usd };
  }

  /**
   * Suggested answers on the question card of a step's ask (ask-suggest.ts suggestAsk): whether the card shows them,
   * drafts by itself for this person, and the draft made already (cached: a redraw costs nothing). A person only.
   */
  private askCardSuggest<T extends { id: number; kind: string; status: string }>(who: Who, a: T): T & { suggest?: AskSuggestCardState; suggestion?: AskDraft } {
    const sg = this.o.askSuggester;
    if (!sg || a.status !== 'open' || a.kind === 'person') return a;
    let person = true;
    try { this.personOnly(who); } catch { person = false; }
    if (!person) return a;
    const st = sg.cardState(who.name);
    if (!st.show) return a;
    const c = sg.cached(a.id);
    return { ...a, suggest: st, ...(c ? { suggestion: c } : {}) };
  }

  /** An answered ask with what its answer saved as knowledge (an agent's question: the facts lifted to the service). */
  private askWithKnowledge<T extends { id: number; task: string; kind: string; status: string }>(a: T): T & { knowledge?: unknown } {
    if (!this.o.answerKnowledge || a.kind !== 'step' || a.status !== 'answered') return a;
    const r = this.o.answerKnowledge.list({ task: a.task }).find((x) => x.kind === 'ask' && x.ref === String(a.id));
    return r ? { ...a, knowledge: r } : a;
  }

  /**
   * Who may ask a poller to run now (SPEC §11.1.2): a person signed in (the dashboard, a terminal they signed in), any
   * of them, approver or not: it only reads sooner what dop reads anyway. An API or MCP token, an agent or a seat only
   * when the Policy says so (spec.pollers.tokensRunNow: true).
   */
  private mayRunPoller(who: Who): void {
    const v = this.viewer(who);
    const seat = isSeat(who.name) || who.roles.some(isSeat);
    if (v.dashboard && !seat) return;
    const pol = this.policySpec() as { pollers?: { tokensRunNow?: boolean } } | undefined;
    if (pol?.pollers?.tokensRunNow === true) return;
    throw new HttpError(403, `${who.name} may not run a poller now: a person signed in does; an API token, an MCP token or an agent only when the Policy says so (spec.pollers.tokensRunNow: true)`);
  }

  /** Only a person acts on a finding: the click is the person's decision. Never an API token, an MCP token, the Hyperhands service. */
  private personOnly(who: Who): void {
    const v = this.viewer(who);
    if (!v.dashboard || isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not act on findings: only a person signed in to the dashboard (or a terminal a person signed in) mutes, files or fixes; an API token or an agent cannot`);
  }

  /**
   * Only a person stops a task, steps in or pauses it: signed in to the dashboard, a terminal they signed in, or their
   * own Claude connector (OAuth after their code). An API token, an MCP token (`mcp:`), Hyperhands or an agent gets 403.
   */
  private personStops(who: Who, what = 'stop a task'): void {
    const v = this.viewer(who);
    if (!v.dashboard || isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not ${what}: only a person signed in to the dashboard (or a terminal or Claude connector a person signed in) does; an API token, an MCP token or an agent cannot`);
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
      if (!c.options.length) throw new HttpError(409, 'no Gitea intake can file it: connect a Gitea intake (Connections → Gitea → Reads), or file it by hand with Create ticket');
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

  // ---------------------------------------------------------------- quick actions (SPEC §5.11.6)
  /**
   * Not current, Expected, Not needed on one finding or several (only a person). Each answer has what its Undo takes back:
   * `undo.ids` (findings resolved now) and `undo.keys` (mutes made now; one a rule mute already held is not taken back).
   */
  private findingsQuick(action: QuickAction, list: Finding[], who: Who, b: Record<string, unknown>): Record<string, unknown> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const reason = typeof b.reason === 'string' ? b.reason.replace(/\s+/g, ' ').trim() : '';
    if (reason.length > 200) throw new HttpError(400, 'the reason is at most 200 characters');
    if (action === 'expected' && !reason) throw new HttpError(400, 'Expected needs a short reason: why this is how it should be');
    const everywhere = b.scope === 'everywhere';
    if (b.scope !== undefined && b.scope !== 'target' && b.scope !== 'everywhere') throw new HttpError(400, 'scope is target or everywhere');
    const now = this.now();
    const results: Record<string, unknown>[] = [];
    const undoIds: number[] = [];
    const undoKeys = new Set<string>();
    for (const f of list) {
      if (action === 'not-current') {
        if (f.status !== 'open') { results.push({ id: f.id, ok: false, status: 409, error: `it is ${f.status}, not open` }); continue; }
        const quick = { action: 'not-current', by: who.name, at: now, ...(reason ? { reason } : {}), state: f.data.state ?? null, resolvedAt: f.data.resolvedAt ?? null };
        const r = store.resolveFinding(f.id, { ...f.data, state: 'resolved', resolvedAt: new Date(now).toISOString(), quick });
        if (!r || r.status !== 'resolved') { results.push({ id: f.id, ok: false, status: 409, error: 'it could not be resolved' }); continue; }
        undoIds.push(f.id);
        results.push({ id: f.id, ok: true });
        continue;
      }
      if (action === 'expected') {
        const had = store.getMute(ws, f.key);
        const m = store.muteFinding({ workspace: ws, key: f.key, reason, by: who.name, at: now, until: null, mode: 'forever', fp: quickMark('expected') });
        if (!had) undoKeys.add(m.key);
        results.push({ id: f.id, ok: true, key: m.key });
        continue;
      }
      const s = findingScope(f);
      const key = everywhere ? scopeKey(s.rule) : scopeKey(s.rule, s.target);
      if (!store.getMute(ws, key)) {
        store.muteFinding({ workspace: ws, key, reason: reason || 'Not needed', by: who.name, at: now, until: null, mode: 'forever', fp: quickMark('not-needed') });
        undoKeys.add(key);
      }
      results.push({ id: f.id, ok: true, key, rule: scopeText(key, s.label) });
    }
    const ok = results.filter((x) => x.ok).map((x) => x.id as number);
    if (ok.length) {
      store.audit({ actor: who.name, kind: `finding.${action}`, data: { workspace: ws, ids: ok, ...(reason ? { reason } : {}), ...(action === 'not-needed' ? { scope: everywhere ? 'everywhere' : 'target', keys: [...new Set(results.filter((x) => x.ok).map((x) => x.key as string))] } : {}), ...(ok.length > 1 ? { bulk: true } : {}) } });
    }
    // "Not needed" of a probe: where the real fix is (the first one; a bulk of one rule shares it)
    const hint = action === 'not-needed' && list[0] ? fixHint(list[0], (t, l) => this.o.knowledge?.search(t, l) ?? []) : undefined;
    return { action, text: QUICK_TEXT[action], results, undo: { ids: undoIds, keys: [...undoKeys] }, ...(hint ? { hint } : {}) };
  }

  /** Undo of a quick action, and Unmute of a rule mute in Muted: reopen what it resolved, end the mutes it made. */
  private findingsQuickUndo(who: Who, b: Record<string, unknown>): Record<string, unknown> {
    const { store } = this.o;
    const ws = this.o.workspace;
    const ids = Array.isArray(b.ids) ? b.ids.map(Number) : [];
    const keys = Array.isArray(b.keys) ? b.keys.filter((k): k is string => typeof k === 'string') : [];
    if (!ids.length && !keys.length) throw new HttpError(400, 'ids or keys: what to take back');
    if (ids.length > 1000 || keys.length > 1000 || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new HttpError(400, 'at most 1000 ids and keys');
    let reopened = 0, unmuted = 0;
    for (const id of ids) {
      const f = store.getFinding(id);
      if (!f || f.workspace !== ws || f.status !== 'resolved') continue;
      const q = f.data.quick as { action?: string; state?: unknown; resolvedAt?: unknown } | undefined;
      if (!q || q.action !== 'not-current') continue; // only what a person resolved here; a source's own resolve stays
      const { quick: _q, ...rest } = f.data as Record<string, unknown>;
      const data: Record<string, unknown> = { ...rest };
      if (q.state === null || q.state === undefined) delete data.state; else data.state = q.state;
      if (q.resolvedAt === null || q.resolvedAt === undefined) delete data.resolvedAt; else data.resolvedAt = q.resolvedAt;
      if (store.reopenFinding(id, data)) reopened++;
    }
    for (const key of keys) {
      if (key.startsWith('prod:')) continue;
      const m = store.getMute(ws, key);
      if (!m || !store.unmuteFinding(ws, key)) continue;
      unmuted++;
      store.audit({ actor: who.name, kind: 'finding.unmuted', data: { workspace: ws, key, why: b.undo === true ? 'Undo' : 'a person unmuted it', mutedBy: m.by, reason: m.reason, ...(quickOf(m) ? { quick: quickOf(m) } : {}) } });
    }
    store.audit({ actor: who.name, kind: 'finding.quick.undone', data: { workspace: ws, reopened, unmuted, ...(b.undo === true ? { undo: true } : {}) } });
    return { reopened, unmuted };
  }

  /** What the quick actions of a finding would do: its rule and target, how many each scope holds, where the real fix is. */
  private findingQuickView(f: Finding): Record<string, unknown> {
    const s = findingScope(f);
    const open = this.o.store.listFindings({ workspace: this.o.workspace, status: 'open' });
    const same = open.filter((x) => findingScope(x).rule === s.rule);
    const hint = fixHint(f, (t, l) => this.o.knowledge?.search(t, l) ?? []);
    return {
      id: f.id, key: f.key, rule: s.rule, label: s.label, target: s.target,
      scopes: { target: { key: scopeKey(s.rule, s.target), text: scopeText(scopeKey(s.rule, s.target), s.label), open: same.filter((x) => findingScope(x).target === s.target).length },
        everywhere: { key: scopeKey(s.rule), text: scopeText(scopeKey(s.rule), s.label), open: same.length } },
      ...(hint ? { hint } : {}), model: this.quickSuggest.modelState(),
    };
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
      if (card.gitea) throw new HttpError(400, 'a Gitea write has no "Allow always": its tier is on the ToolServer');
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

  /**
   * GET|POST /api/fleet/servers/<name>/check (server-check.ts): a host's read-only check over the SSH dop has. The name
   * is a Fleet server (its aliases count) or an ssh host by name or address. GET: whether it can run now and why not,
   * the commands, the last check. POST: runs it, a person only (an API token or an agent gets 403), once a minute a host.
   */
  private async serverCheckApi(method: string, raw: string, who: Who): Promise<unknown> {
    let name = '';
    try { name = decodeURIComponent(raw).trim(); } catch { throw new HttpError(400, 'a broken server name'); }
    if (!name || name.length > 253) throw new HttpError(400, 'a server name');
    const k = hostKey(name);
    const fs = fleetServers(this.fleetSources(), this.o.store.listFindings({ workspace: this.o.workspace })).find((x) => [x.name, ...x.aliases].some((n) => hostKey(n) === k));
    const servers = this.sshServers();
    const plan = checkPlan({ policy: this.policySpec(), servers, names: fs ? [fs.name, ...fs.aliases] : [name], isDenied: (keys) => this.o.store.isDenied(keys), workspace: this.o.workspace });
    const runner = this.o.sshRunner;
    const { decisions, ...view } = plan;
    const ready = runner ? view : { ...view, can: false, reason: 'no-ssh' as const, why: 'no SSH access to this server: this install cannot reach servers over SSH' };
    let person = true;
    try { this.personOnly(who); } catch { person = false; }
    const last = plan.server && plan.host ? lastCheck(this.o.store, this.o.workspace, plan.server, plan.host, this.now()) ?? null : null;
    const next = last ? Math.max(0, last.at + CHECK_EVERY_MS - this.now()) : 0;
    if (method === 'GET') return { ...ready, person, ...(person ? {} : { personWhy: 'a person signed in to the dashboard runs a check; an API token or an agent cannot' }), last, wait: next };
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    if (!person) throw new HttpError(403, `${who.name} may not run a check: only a person signed in to the dashboard (or a terminal a person signed in) does; an API token or an agent cannot`);
    if (!ready.can || !runner) throw new HttpError(409, ready.why ?? 'no check on this server');
    const key = this.o.sshKey ?? ((credential: string, usedFor: string) => this.connections().forAgent(credential, usedFor).value);
    try {
      return { check: await runServerCheck({ servers, runner, key, redact: this.checkRedact, store: this.o.store, workspace: this.o.workspace, actor: who.name, now: this.now }, plan) };
    } catch (e) { throw e instanceof CheckError ? new HttpError(e.status, e.message) : e; }
  }
  private readonly checkRedact = makeRedactor();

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
   * POST /api/sources/<name>/alertmanager: the webhook of an Alertmanager (payload version 4) for a pushed source; and
   * POST /api/sources/<name>/datadog: a notification of Datadog's Webhooks integration (docs/datadog.md). Only the
   * token of that source is taken (Bearer, a custom header in Datadog), compared in constant time; no session, no
   * person's token. The token is never written anywhere: not in the audit, not in a log, not on the Pollers page.
   */
  private async alertPush(req: http.IncomingMessage, method: string, name: string, forwarded?: string, type: 'alertmanager' | 'datadog' = 'alertmanager'): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, type === 'datadog' ? 'POST the webhook of Datadog' : 'POST the webhook of the Alertmanager', { Allow: 'POST' });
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
    let hook: { alerts: ReturnType<typeof parseWebhook>['alerts'] };
    try {
      if (type === 'datadog') {
        const site = (this.catalogue.operatorsOf(this.o.workspace).find((x) => x.kind === 'Source' && x.name === name)?.resource as Source | undefined)?.spec.datadog?.site;
        hook = parseDatadogWebhook(await this.body(req, WEBHOOK_MAX_BYTES), site);
      } else hook = parseWebhook(await this.body(req, WEBHOOK_MAX_BYTES));
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      const why = e instanceof HttpError && status === 400 ? 'the body is not JSON' : (e as Error).message;
      sources.pushFailed(name, status === 413 ? `a webhook larger than ${WEBHOOK_MAX_BYTES / 1024 / 1024} MiB was refused` : why);
      throw new HttpError(status, why);
    }
    try {
      return { ok: true, ...sources.receive(name, hook.alerts, type) };
    } catch (e) {
      if (e instanceof PushRefused) throw new HttpError(e.code === 'off' ? 409 : 404, e.message);
      throw e;
    }
  }

  /**
   * POST /api/sources/<intake>/jira: a webhook of Jira (docs/jira.md) for a Jira intake with spec.webhookSecret. Taken
   * only signed with that secret: Jira's X-Hub-Signature (sha256=<hex>, HMAC-SHA256 of the body), or the secret itself
   * as a Bearer token (a Jira Automation rule's web request). Only a doorbell: of the body dop takes the event and the
   * issue key; it then reads the ticket itself with its own token. A ticket that is no open task of this intake is left
   * alone. At most one audit row a minute per intake.
   */
  private async jiraHook(req: http.IncomingMessage, method: string, name: string, fwd?: { auth: string; sig: string }): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST the webhook of Jira', { Allow: 'POST' });
    const bk = this.pushBucket.get(`\0jira:${name}`) ?? { tokens: PUSH_BURST, at: this.now() };
    bk.tokens = Math.min(PUSH_BURST, bk.tokens + ((this.now() - bk.at) / 1000) * PUSH_PER_SEC);
    bk.at = this.now();
    this.pushBucket.set(`\0jira:${name}`, bk);
    if (bk.tokens < 1) throw new HttpError(429, 'too many webhooks for this intake', { 'Retry-After': '5' });
    bk.tokens -= 1;
    const e = this.catalogue.operatorsOf(this.o.workspace).find((x) => x.kind === 'Intake' && x.name === name && (x.resource?.spec as { type?: string } | undefined)?.type === 'jira');
    if (!e?.resource) throw new HttpError(404, 'not found');
    const secretName = (e.resource.spec as { webhookSecret?: string }).webhookSecret;
    if (!secretName) throw new HttpError(409, `intake ${name} takes no webhook: name a stored Webhook secret connection in its spec.webhookSecret`);
    let secret: string;
    try { secret = this.connections().webhookSecret(secretName); } catch { throw new HttpError(409, 'the webhook secret of this intake is not stored yet'); }
    const raw = await this.raw(req, WEBHOOK_MAX_BYTES);
    const sent = (fwd ? fwd.sig : String(req.headers['x-hub-signature'] ?? req.headers['x-hub-signature-256'] ?? '')).trim().replace(/^sha256=/i, '');
    const auth = fwd ? fwd.auth : String(req.headers.authorization ?? '');
    const want = createHmac('sha256', secret).update(raw).digest();
    const got = /^[0-9a-f]{64}$/i.test(sent) ? Buffer.from(sent, 'hex') : Buffer.alloc(0);
    const signed = got.length === want.length && timingSafeEqual(got, want);
    const bearer = /^Bearer\s+\S/i.test(auth) ? createHash('sha256').update(auth.replace(/^Bearer\s+/i, '').trim()).digest() : undefined;
    const byToken = !!bearer && timingSafeEqual(bearer, createHash('sha256').update(secret).digest());
    if (!signed && !byToken) {
      if ((this.pushRefusedAt.get(`\0jirasig:${name}`) ?? 0) < this.now() - 60_000) {
        this.pushRefusedAt.set(`\0jirasig:${name}`, this.now());
        this.o.store.audit({ actor: 'webhook', kind: 'intake.webhook.refused', data: { workspace: this.o.workspace, intake: name, why: sent || auth ? 'the signature does not match' : 'not signed' } });
      }
      throw new HttpError(401, 'the signature of this webhook does not match the webhook secret of this source (the intake)');
    }
    const b = this.json(raw);
    const event = String(b.webhookEvent ?? '').slice(0, 60);
    const key = String((b.issue as { key?: unknown } | undefined)?.key ?? '');
    const EVENTS = ['comment_created', 'comment_updated', 'comment_deleted', 'jira:issue_updated', 'issue_updated'];
    const out = !EVENTS.includes(event) ? { sync: false, why: `a ${event || 'webhook'} event: dop reads a ticket on comment_created, comment_updated, comment_deleted and issue_updated` }
      : !/^[A-Z][A-Z0-9_]*-\d+$/.test(key) ? { sync: false, why: 'no issue key in the webhook' }
      : this.o.ticketHooks ? this.o.ticketHooks.webhook(`jira:${name}`, key) : { sync: false, why: 'this server runs no loop' };
    if ((this.pushRefusedAt.get(`\0jirahook:${name}`) ?? 0) < this.now() - 60_000) {
      this.pushRefusedAt.set(`\0jirahook:${name}`, this.now());
      this.o.store.audit({ actor: 'webhook', kind: 'intake.webhook', data: { workspace: this.o.workspace, intake: name, event, ...(key ? { key } : {}), ...out } });
    }
    return { ok: true, event, ...(key ? { key } : {}), ...out };
  }

  /**
   * POST /api/hooks/knowledge/<name>: the push webhook of a knowledge base (Gitea or GitHub). Only a doorbell: nothing
   * of the body is taken but the branch, the commit and the repository's name to compare; dop reads the repository
   * itself with its own read-only token, at most once every KB_NUDGE_MS. No sign-in: an unknown name or a payload of
   * another repository is 404, a burst is 429; at most one audit row a minute per knowledge base.
   */
  private async kbHook(req: http.IncomingMessage, method: string, name: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST the push webhook of the repository', { Allow: 'POST' });
    const kb = this.o.kb;
    const src = kb?.sources().find((s) => s.name === name);
    if (!kb || !src) throw new HttpError(404, 'not found');
    const bk = this.pushBucket.get(`\0kb:${name}`) ?? { tokens: PUSH_BURST, at: this.now() };
    bk.tokens = Math.min(PUSH_BURST, bk.tokens + ((this.now() - bk.at) / 1000) * PUSH_PER_SEC);
    bk.at = this.now();
    this.pushBucket.set(`\0kb:${name}`, bk);
    if (bk.tokens < 1) throw new HttpError(429, 'too many webhooks for this repository', { 'Retry-After': '5' });
    bk.tokens -= 1;
    const event = String(req.headers['x-gitea-event'] ?? req.headers['x-github-event'] ?? req.headers['x-gogs-event'] ?? 'push');
    const raw = await this.raw(req, WEBHOOK_MAX_BYTES);
    // a knowledge base with a webhook secret takes only a signed webhook: GitHub's X-Hub-Signature-256 (sha256=<hex>)
    // or Gitea's X-Gitea-Signature (<hex>), HMAC-SHA256 of the body, compared in constant time
    if (src.webhookSecret) {
      let secret: string;
      try { secret = this.connections().webhookSecret(src.webhookSecret); } catch (e) { kb.hookRefused(name, (e as Error).message); throw new HttpError(409, 'the webhook secret of this knowledge base is not stored yet'); }
      const want = createHmac('sha256', secret).update(raw).digest();
      const sent = String(req.headers['x-hub-signature-256'] ?? req.headers['x-gitea-signature'] ?? req.headers['x-gogs-signature'] ?? '').trim().replace(/^sha256=/i, '');
      const got = /^[0-9a-f]{64}$/i.test(sent) ? Buffer.from(sent, 'hex') : Buffer.alloc(0);
      if (got.length !== want.length || !timingSafeEqual(got, want)) {
        const why = sent ? 'a webhook whose signature does not match the webhook secret was refused' : 'an unsigned webhook was refused: this knowledge base has a webhook secret';
        kb.hookRefused(name, why);
        if ((this.pushRefusedAt.get(`\0kbsig:${name}`) ?? 0) < this.now() - 60_000) {
          this.pushRefusedAt.set(`\0kbsig:${name}`, this.now());
          this.o.store.audit({ actor: 'webhook', kind: 'knowledge.kb.hook', data: { workspace: this.o.workspace, source: name, event: event.slice(0, 40), refused: why } });
        }
        throw new HttpError(401, 'the signature of this webhook does not match');
      }
    }
    const b = this.json(raw);
    const full = String((b.repository as { full_name?: unknown } | undefined)?.full_name ?? '');
    if (full && full.toLowerCase() !== src.repository.toLowerCase()) throw new HttpError(404, 'not found');
    const out = event === 'ping' ? { queued: false, why: 'ping: the webhook reaches dop' }
      : event !== 'push' ? { queued: false, why: `a ${event.slice(0, 40)} event: only a push makes dop look` }
      : kb.nudge(name, { hook: true, ...(typeof b.ref === 'string' ? { ref: b.ref } : {}), ...(typeof b.after === 'string' && /^[0-9a-f]{7,64}$/i.test(b.after) ? { commit: b.after } : {}) });
    if ((this.pushRefusedAt.get(`\0kbhook:${name}`) ?? 0) < this.now() - 60_000) {
      this.pushRefusedAt.set(`\0kbhook:${name}`, this.now());
      this.o.store.audit({ actor: 'webhook', kind: 'knowledge.kb.hook', data: { workspace: this.o.workspace, source: name, event: event.slice(0, 40), ...out } });
    }
    return { ok: true, ...out };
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

  /** The receivers that said hello (their heartbeats), for Health. */
  private readonly receiversSeen = new ReceiverSeen({ now: () => this.now() });

  /** Each registered component (components.ts) as Health shows it. */
  private componentsHealth(store: { mode?: string }) {
    let clusters: { state: string }[] | undefined;
    try { clusters = this.o.clusters?.clusters().map((c) => ({ state: c.state })); } catch { clusters = []; }
    const running = this.o.operator.sessions.running().filter((x) => x.workspace === this.o.workspace).length;
    return componentsHealth({
      ...(this.o.pollerHub ? { pollers: this.o.pollerHub } : {}),
      sharedPollerToken: !!this.o.pollerTokens?.roles().some((t) => t.roles.includes('pollers') && !t.roles.some((r) => r.startsWith('group:'))),
      receivers: this.receiversSeen,
      workers: { running, on: this.o.operator.hasWorkers, remote: !!this.o.workerPools },
      ...(clusters ? { clusters } : {}),
      store,
      ...(this.o.knowledgeWorker ? { knowledge: this.o.knowledgeWorker.status() } : {}),
    });
  }

  /** /api/internal/…: heartbeats and pushes of poller pods, webhooks forwarded by the receiver. Nothing else. */
  private async internal(req: http.IncomingMessage, method: string, p: string): Promise<unknown> {
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    const t = this.pollerToken(req);
    const groups = t.roles.filter((r) => r.startsWith('group:')).map((r) => r.slice(6));
    const am = /^\/api\/internal\/receiver\/sources\/([a-z0-9][a-z0-9-]{0,62})\/(alertmanager|datadog)$/.exec(p);
    if (am) {
      if (!t.roles.includes('receiver')) throw new HttpError(403, `token ${t.name} may not forward webhooks (add-poller --receiver)`);
      // the source's own token comes along: core checks it exactly as on the public path
      const src = req.headers['x-dop-source-authorization'];
      return this.alertPush(req, method, am[1]!, typeof src === 'string' ? src : '', am[2] as 'alertmanager' | 'datadog');
    }
    // the knowledge worker's own process: its token has the role knowledge and nothing else
    if (p === '/api/internal/knowledge/beat' || p === '/api/internal/knowledge/push') {
      if (!t.roles.includes('knowledge')) throw new HttpError(403, `token ${t.name} is not a knowledge worker's (add-poller <name> --knowledge)`);
      const kw = this.o.knowledgeWorker;
      if (!kw) throw new HttpError(409, 'this core has no knowledge worker');
      try {
        return p.endsWith('/beat') ? kw.beat(t.name, await this.body(req)) : kw.push(t.name, await this.body(req, 1024 * 1024));
      } catch (e) {
        if (e instanceof WorkerError) throw new HttpError(e.status, e.message);
        if (e instanceof KnowledgeError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    if (t.roles.includes('knowledge') && !t.roles.includes('pollers')) throw new HttpError(403, `token ${t.name} is a knowledge worker's: it runs no pollers`);
    // the receiver's heartbeat (SPEC §5.22.3): Health shows each replica, live or silent
    if (p === '/api/internal/receiver/beat') {
      if (!t.roles.includes('receiver')) throw new HttpError(403, `token ${t.name} may not forward webhooks (add-poller --receiver)`);
      const b = await this.body(req);
      try { return this.receiversSeen.beat(t.name, b); } catch (e) { throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
    }
    const jh = /^\/api\/internal\/receiver\/sources\/([a-z0-9][a-z0-9-]{0,62})\/jira$/.exec(p);
    if (jh) {
      if (!t.roles.includes('receiver')) throw new HttpError(403, `token ${t.name} may not forward webhooks (add-poller --receiver)`);
      const h = (n: string) => { const v = req.headers[n]; return typeof v === 'string' ? v : ''; };
      return this.jiraHook(req, method, jh[1]!, { auth: h('x-dop-source-authorization'), sig: h('x-dop-source-signature') });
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
      return { name: e.name, path: pushPath(e.name, (e.resource as Source).spec), token: made.has(e.name) ? { created: made.get(e.name)! } : null, enabled: !this.catalogue.isOff(e),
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
      let w: Grant | undefined;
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
      const had = old ? this.sessions.drop(old) : undefined;
      const now = this.now();
      const grants = this.sessions.live(had, now);
      // with a code: 30 days from the last use (DOP_CODE_SESSION_DAYS), 90 at most; with a token: 12 hours
      w = this.sessions.grant(w, now);
      grants.set(this.o.workspace, w);
      // a token that also signs in to other profiles opens them at once; a one-time code opens only its own
      if (byToken) for (const x of this.profiles()) {
        const there = x === this ? undefined : x.o.tokens.verify(String(b.token));
        // a browser signed in there with a person's code stays that person (a token never replaces a code sign-in)
        if (there && grants.get(x.o.workspace)?.code) continue;
        if (there) { grants.set(x.o.workspace, this.sessions.grant({ ...there, th: w.th! }, now)); x.o.store.audit({ actor: there.name, kind: 'api.signin', data: { via: 'token' } }); }
      }
      // and archived profiles it opens, so that they can be restored from Settings → Profiles
      if (byToken && this.o.profiles) for (const n of this.o.profiles.names()) if (!grants.has(n) && this.o.profiles.opens(n, String(b.token))) grants.set(n, w);
      const sid = randomBytes(24).toString('base64url');
      const sess = { who: grants, until: 0 };
      this.sessions.put(sid, sess, now);
      res.setHeader('Set-Cookie', `dop_session=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${this.sessions.maxAge(sess, now)}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
      return { name: w.name };
    }
    if (p === '/api/session' && method === 'DELETE') {
      // sign out: this browser's session ends in every profile
      const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
      const had = sid ? this.sessions.drop(sid) : undefined;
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
    const am = /^\/api\/sources\/([a-z0-9][a-z0-9-]{0,62})\/(alertmanager|datadog)$/.exec(p);
    if (am) return this.alertPush(req, method, am[1]!, undefined, am[2] as 'alertmanager' | 'datadog');
    // the webhook of a Jira intake (docs/jira.md): signed with the intake's webhook secret, before (and instead of) any sign-in
    const jh = /^\/api\/sources\/([a-z0-9][a-z0-9-]{0,62})\/jira$/.exec(p);
    if (jh) return this.jiraHook(req, method, jh[1]!);
    // the push webhook of a knowledge base (docs/knowledge-repos.md): a doorbell, before (and instead of) any sign-in
    const kh = /^\/api\/hooks\/knowledge\/([a-z0-9][a-z0-9-]{0,62})$/.exec(p);
    if (kh) return this.kbHook(req, method, kh[1]!);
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
    // dop link (SPEC §9.1.9): the person's own terminal only; it changes no setting, so an ended licence does not stop it
    const lk = /^\/api\/link\/v1\/(hello|poll|report|bye)$/.exec(p);
    if (lk) return this.linkApi(req, res, method, lk[1] as 'hello' | 'poll' | 'report' | 'bye', who);
    if (p === '/api/me/link') {
      if (method !== 'GET') throw new HttpError(405, 'GET', { Allow: 'GET' });
      if (!this.o.links) return { off: true, link: null };
      const L = this.o.links;
      const movable = this.personSession(who) && this.o.settings ? this.linkMove().movable(who.name) : [];
      return { off: false, me: who.name, link: L.view(who.name) ?? null, movable, delegation: !!L.delegationAllowed(), delegations: L.delegations(who.name), delegatedToMe: L.delegatedToMe(who.name) };
    }
    // an ended licence or trial: reading, signing out and stopping things still work, nothing else changes
    const ro = method !== 'GET' && this.o.licence ? readOnlyReason(this.o.licence()) : undefined;
    if (ro && !(p === '/api/kill' || p === '/api/knowledge/export' || p === '/api/chat/stop' || /^\/api\/tasks\/[^/]+\/stop$/.test(p))) throw new HttpError(402, ro);

    // My laptop: Move to my laptop changes a Credential, a delegation a grant: not with an ended licence
    if (p.startsWith('/api/me/link/')) return this.linkMine(req, method, p, who, roles);
    if (p === '/api/me/prefs' || p.startsWith('/api/profile/')) return this.personal(req, method, p, url, who, roles);
    if (p === '/api/me/signins' || p.startsWith('/api/me/signins/')) return this.signinsApi(req, method, p, who, roles);
    // knowledge export and import (knowledge-transfer.ts, docs/knowledge-export.md): a person of the profile only
    if (/^\/api\/knowledge\/(export|import|imports)(\/|$)/.test(p)) return this.knowledgeTransferApi(req, method, p, who);
    // production health (SPEC §11.6): the bell; a person sets environments and mutes
    if (p === '/api/prod' || p.startsWith('/api/prod/')) return this.prodApi(method, p, who, method === 'GET' ? {} : await this.body(req, 8192), url);
    // on call (oncall.ts, SPEC §5.21): schedules, pages and their acknowledgement, the night actions of the Policy
    if (p === '/api/oncall' || p.startsWith('/api/oncall/') || /^\/api\/agents\/[^/]+\/schedule(\/test)?$/.test(p) || p === '/api/policy/night-actions') return this.oncallApi(req, res, method, p, who);
    // permission rules for server commands (permissions.ts, SPEC §5.10.17): list, test, propose
    if (p === '/api/permissions' || p.startsWith('/api/permissions/')) {
      try { return this.permissionsApi(method, p, who, method === 'GET' ? {} : await this.body(req, 64 * 1024), url.searchParams); } catch (e) {
        if (e instanceof PermissionError) throw new HttpError(e.status, e.message);
        if (e instanceof HttpError) throw e;
        throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message);
      }
    }

    // "Run check" on a server (server-check.ts): GET says whether it can run and gives the last one; POST runs it (a person only)
    const sc = /^\/api\/fleet\/servers\/([^/]+)\/check$/.exec(p);
    if (sc) return this.serverCheckApi(method, sc[1]!, who);

    // Sources → Discover (discover-service.ts, docs/discover.md): what the person's machine is signed in to, as proposals
    if (p === '/api/discover' || p.startsWith('/api/discover/')) return this.discoverApi(req, method, p, who, roles);
    // the sign-ins of the person's own CLIs (cli-creds-service.ts): found at start, connected only by a person, by reference
    if (p === '/api/cli-creds' || p.startsWith('/api/cli-creds/')) return this.cliCredsApi(req, method, p, who, roles);
    // the encrypted credentials file, and a native dop's local folders and whole-home consent (docs/cli-credentials.md, docs/laptop.md)
    if (p === '/api/creds-file' || p.startsWith('/api/creds-file/') || p === '/api/local-folders' || p === '/api/whole-home' || p.startsWith('/api/whole-home/')) return this.nativeApi(req, method, p, who, roles);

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
          // preferences kept on the server for this caller (/api/me/prefs): a person, and a server that keeps them
          prefs: !!this.o.prefs && this.mayPrefs(who),
          // the banner of a locked credentials file, and a native dop's sandbox line (names only)
          ...(this.o.credsFile && !isSeat(who.name) ? { credsFile: (() => { const v = this.o.credsFile!.view(); return { name: v.name, locked: v.locked, count: v.count, ...(v.problem ? { problem: v.problem } : {}) }; })() } : {}),
          ...(this.o.native ? { native: { sandbox: this.o.native.sandbox.on, ...(this.o.native.sandbox.why ? { why: this.o.native.sandbox.why } : {}), wholeHome: !!this.o.native.wholeHome, ...(this.o.native.wholeHome?.gate() ? { waiting: this.o.native.wholeHome.gate() } : {}) } } : {}),
          ...(who.via === 'device' ? { device: who.device } : {}) };
      }
      // a newer release of dop, for the quiet line of the dashboard; any signed-in caller (nothing secret in it)
      if (p === '/api/release') return this.o.release ? await this.o.release() : { off: 'off' };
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
      // the infrastructure cost of FinOps Operator: the Spend page, Fleet
      if (p === '/api/costs') return this.infra();
      if (p === '/api/clusters') return { clusters: this.hub().clusters(), install: { base: this.publicBase(req) } };
      const cg = /^\/api\/clusters\/([a-z0-9-]{1,32})$/.exec(p);
      if (cg) { const d = this.hub().detail(cg[1]!); if (!d) throw new HttpError(404, `no cluster ${cg[1]}`); return d; }
      if (p === '/api/usage') {
        const days = Number(url.searchParams.get('days') ?? '7');
        if (![1, 7, 30].includes(days)) throw new HttpError(400, 'days is 1, 7 or 30');
        // today: what the day's budget (Settings → Spend & budget) is counted against
        return { days, today: { usd: store.spent().day }, ...usageView(store, { from: this.now() - days * 86_400_000 }) };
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
      // findings by problem (one row per rule, never per host): Inbox → Findings and the Inbox block. ?hosts=N|all
      // (default 5: the top hosts of each; all: every host and the finding ids), ?order=inbox&limit=N (the Inbox's rows)
      if (p === '/api/findings/groups') {
        const hp = url.searchParams.get('hosts') ?? '5';
        if (hp !== 'all' && !/^\d{1,4}$/.test(hp)) throw new HttpError(400, 'hosts is a number or all');
        const limit = url.searchParams.get('limit');
        if (limit !== null && !/^\d{1,4}$/.test(limit)) throw new HttpError(400, 'limit is a number');
        await this.prod.get().catch(() => undefined);
        const env = new Map(this.prod.subjects().map((x) => [x.key, x.env]));
        return this.viewing(() => {
          const list = store.listFindings({ workspace: this.o.workspace, status: 'open' }).filter((f) => !this.mutes.active(f));
          const g = findingGroups(list, { now: this.now(), hosts: hp === 'all' ? 'all' : Number(hp), envOf: (h, c) => env.get(`server:${h}`) ?? env.get(`cluster:${c}`),
            typeOf: (s) => (this.catalogue.find('Source', s, this.o.workspace)?.resource?.spec as { type?: string } | undefined)?.type });
          const problems = g.rules.length;
          if (url.searchParams.get('order') === 'inbox') g.rules.sort(inboxRank);
          return { ...g, problems, rules: limit === null ? g.rules : g.rules.slice(0, Number(limit)) };
        });
      }
      // the counts of the sub-tabs of Inbox → Findings (owner 2026-12-30): what each list of GET /api/findings would hold,
      // muted ones left out, without sending 2,000 findings to count them
      if (p === '/api/findings/counts') {
        return this.viewing(() => {
          const n = (status: 'open' | 'ticketed' | 'resolved') => store.listFindings({ workspace: this.o.workspace, status }).filter((f) => !this.mutes.active(f)).length;
          return { open: n('open'), ticketed: n('ticketed'), resolved: n('resolved'), muted: this.mutedView().length };
        });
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
      const fq = /^\/api\/findings\/(\d+)\/quick$/.exec(p);
      if (fq) {
        const f = store.getFinding(Number(fq[1]));
        if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, 'no such finding');
        return this.findingQuickView(f);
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
        // a job waiting on the requester carries dop's questions (owner 2026-12-22)
        // each task carries its estimate (SPEC §5.10.18): one read of the history for the whole list
        let etas = new Map<string, unknown>();
        // why each task that has not ended is not moving (task-why.ts): the status line of its Inbox row
        let whyShared: WhyShared | undefined;
        // ?view=list: what the lists show (the Inbox, Jobs, the TUI), without the versions each task pinned (`pins`, most of
        // the answer: 490 KB of 77 tasks on a live profile); the task's page reads them. Without it: the full form, as before
        const vw = url.searchParams.get('view') ?? 'full';
        if (vw !== 'list' && vw !== 'full') throw new HttpError(400, 'view is list or full');
        const strip = vw === 'list' ? ({ pins: _p, ...rest }: ReturnType<typeof store.listTasks>[number]) => rest : (t: ReturnType<typeof store.listTasks>[number]) => t;
        // the closed ones (task-close.ts) say so: the lists and counts leave them out, the Closed filter shows them;
        // the failed and blocked ones carry their themes (the bulk "all of this theme")
        const closed = closedTasks(store, this.o.workspace);
        const themes = new Map<string, string[]>();
        for (const r of store.taskTags()) { const x = themes.get(r.task); if (x) { if (!x.includes(r.tag)) x.push(r.tag); } else themes.set(r.task, [r.tag]); }
        const marks = (t: ReturnType<typeof store.listTasks>[number]) => { const c = closed.get(t.key); const th = t.state === 'Failed' || t.state === 'Blocked' ? themes.get(t.key) : undefined; return { ...(c ? { closed: c } : {}), ...(th ? { themes: th } : {}) }; };
        const view = (t: ReturnType<typeof store.listTasks>[number]) => { const asked = t.state === 'Clarifying' || t.state === 'Waiting' ? this.taskAsked(t.key) : null; const why = t.state === 'Done' || t.state === 'Failed' ? null : this.whyOf(t.key, whyShared ??= this.whyShared()); return { ...strip(t), spent: store.spent(t.key).task, ...(asked ? { asked: asked.questions } : {}), eta: etas.get(t.key) ?? null, ...(why ? { why } : {}), ...marks(t) }; };
        let tasks = store.listTasks({ workspace: this.o.workspace, ...(state ? { states: [state as TaskState] } : {}) });
        // ?q=words or a key (the Inbox's search): only the matching tasks of this profile, each with where it matched;
        // the viewer's own chats are searched, never another person's
        const sq = searchQuery(url.searchParams.get('q'));
        let hits: Map<string, unknown> | null = null;
        if (sq) {
          hits = searchTasks(store, tasks, sq, sq.key?.full !== undefined ? new Map() : chatTextsByTask(store, this.o.workspace, who.name));
          tasks = tasks.filter((t) => hits!.has(t.key));
        }
        const viewQ = (t: ReturnType<typeof store.listTasks>[number]) => ({ ...view(t), ...(hits ? { match: hits.get(t.key) } : {}) });
        // ?limit=N&cursor=C: { tasks, total, next } (one page); without a limit the full list, as before
        const page = pageOf(url);
        if (page) { const part = tasks.slice(page.from, page.from + page.limit); etas = this.estimates().views(part); return { tasks: part.map(viewQ), total: tasks.length, next: page.from + page.limit < tasks.length ? String(page.from + page.limit) : null }; }
        etas = this.estimates().views(tasks);
        return tasks.map(viewQ);
      }
      // an agent's tools as switches (agent-tools.ts): every ToolServer of the profile and the built-in ones, with their level
      const atl = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/tools$/.exec(p);
      if (atl) return { agent: atl[1], rows: this.agentToolRowsFor(atl[1]!, who), ...this.toolGrantsView(who) };
      // Connect a system (connect-system.ts): the systems with the sign-ins, readers and agents of this profile; the
      // cards of what is connected already
      if (p === '/api/connect') return this.connectView(who);
      if (p === '/api/connect/cards') return { cards: this.connectCards() };
      // Connections (owner 2026-12-28): one card per system, and the probes of a credential (its Checks tab)
      if (p === '/api/connect/systems') return this.connectSystems(who);
      if (p === '/api/connect/checks') {
        const names = (url.searchParams.get('credential') ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
        return { checks: Object.fromEntries(names.map((n) => [n, credentialHistory(this.o.store, this.o.workspace, n)])) };
      }
      // how an agent does, from the task history (plain code, $0): its runs, per recipe and per version, and its weak spots
      const ast = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/stats$/.exec(p);
      if (ast) {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (![7, 30, 90].includes(days)) throw new HttpError(400, 'days is 7, 30 or 90');
        try { return agentStats({ store, catalogue: this.catalogue, workspace: this.o.workspace, agent: ast[1]!, now: this.now(), days }); }
        catch (e) { throw new HttpError(404, (e as Error).message); }
      }
      // why tasks failed, per playbook and per agent (SPEC §5.10.21): counts per category and the most common fixes
      // Why tasks fail (SPEC §5.10.22): every failed or blocked task with its fix, the open ones counted; and the
      // autofix log (what dop ran again by itself, its cost, whether the re-run ended Done)
      if (p === '/api/failures/log') {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (![7, 30, 90].includes(days)) throw new HttpError(400, 'days is 7, 30 or 90');
        return this.autofix().log(days);
      }
      if (p === '/api/failures/inbox') {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (![7, 30, 90].includes(days)) throw new HttpError(400, 'days is 7, 30 or 90');
        return this.autofix().list(days);
      }
      if (p === '/api/failures') {
        const days = Number(url.searchParams.get('days') ?? '30');
        if (![7, 30, 90].includes(days)) throw new HttpError(400, 'days is 7, 30 or 90');
        // ?playbook=<recipe> or ?agent=<name>: that recipe's or agent's failures only, with their reasons (the Failures page)
        const scope: { playbook?: string; agent?: string } = {};
        for (const k of ['playbook', 'agent'] as const) {
          const v = (url.searchParams.get(k) ?? '').trim();
          if (!v) continue;
          if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(v) && !(k === 'playbook' && v === '(no playbook)')) throw new HttpError(400, `${k} is a resource name`);
          scope[k] = v === '(no playbook)' ? '' : v;
        }
        return this.failures().summary(days, scope);
      }
      if (p === '/api/estimates/accuracy') {
        const e = this.estimates();
        const acc = e.accuracy();
        // ?playbook=<name>: that playbook's row only (an agent's page shows its playbooks' numbers)
        const pb = (url.searchParams.get('playbook') ?? '').trim();
        if (pb) return { playbook: acc.playbooks.find((r) => r.playbook === pb) ?? { playbook: pb, runs: 0, estimated: 0, medianRatio: null, withinP80: null, p50: null, ended: 0, failed: 0 }, last: 30 };
        return { ...acc, last: 30, recent: e.history().slice(0, 20).map((t) => ({ task: t.task, playbook: t.playbook ?? null, ended: t.ended, outcome: t.outcome, estimate: t.estimate ? { p50: t.estimate.p50, p80: t.estimate.p80, basis: t.estimate.basis } : null })) };
      }
      // a key in the path is encoded: owner/repo#12 comes as owner%2Frepo%2312
      const tm = /^\/api\/tasks\/([^/]+)$/.exec(p);
      const tk = tm ? taskKeyIn(tm[1]!) : undefined;
      if (tk) {
        const v = this.taskView(tk);
        // the person's newest answer draft of the chat for this task (chat-answers.ts): the answer box is filled with it
        const draft = this.o.chatAnswers?.latest(who.name, tk) ?? null;
        const w = { ...v, questions: v.questions.map((a) => this.askCardSuggest(who, a)), answerDraft: draft ? { chat: draft.chat, ...draft.card } : null };
        // the draft made for dop's questions already (cached: the card shows it without a request), for a person only
        const sg = v.asked ? this.askSuggestState(who) : null;
        const cached = sg?.show ? this.o.askSuggester?.cachedClarify(tk) : null;
        return v.asked ? { ...w, asked: { ...v.asked, suggest: sg, ...(cached ? { suggestion: cached } : {}) } } : w;
      }
      // the task's one timeline (task-timeline.ts): ?order=asc|desc&limit=&before=<id>&source=a,b&kind=a,b
      const tlm = /^\/api\/tasks\/([^/]+)\/timeline$/.exec(p);
      const tlk = tlm ? taskKeyIn(tlm[1]!) : undefined;
      if (tlk) return this.timelineOf(tlk, url.searchParams);
      // a kept file of the task (its ticket's, its Slack thread's): a picture inline, anything else only as a download
      // (never a page of this site)
      const fa = /^\/api\/tasks\/([^/]+)\/attachments\/(\d{1,20}|F[A-Z0-9]{6,24})$/.exec(p);
      const fk = fa ? taskKeyIn(fa[1]!) : undefined;
      if (fk) {
        this.task(fk);
        const f = this.o.media?.read(fk, fa![2]!);
        if (!f) throw new HttpError(404, 'this file is not kept here: open it where it was posted (the ticket, Slack)');
        const fname = f.row.name.replace(/[^\w.() -]/g, '_').slice(0, 120) || 'attachment';
        res.writeHead(200, {
          'Content-Type': f.inline ? f.row.mime.toLowerCase() : 'application/octet-stream', 'Content-Length': String(f.body.length),
          'Content-Disposition': `${f.inline ? 'inline' : 'attachment'}; filename="${fname}"`, 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, max-age=3600',
        });
        res.end(f.body);
        return undefined;
      }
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
        // the knowledge rows of Needs you (owner 2026-12-29): the first questions with one-click answers, the recommended
        // ones (Accept all recommended) and the auto mode's switch; a seat or an API token sees none of the buttons work
        let knowledgeNeeds = null;
        try { knowledgeNeeds = this.o.autoApply ? this.o.autoApply.needsView() : null; } catch { /* the rows are left out */ }
        // the same items on the cards of their tasks (owner 2026-12-29, "E"): per task, and the rest in one line
        let knowledgeDesk = null;
        try { knowledgeDesk = this.o.desk ? this.o.desk.inbox() : null; } catch { /* the rows are left out */ }
        const pv = this.proposalViewer(who);
        // the questions of tasks to people (Before I start, ask_person), and those answered in the last day with their facts
        const qTree = this.o.operator.knowledgeTree();
        const qs = this.o.operator.asks();
        const qv = (a: (typeof qs)[number]) => this.askWithKnowledge(askView(a, qTree, this.o.store.getTask(a.task)?.title));
        const questions = qs.filter((a) => a.status === 'open').map(qv).map((a) => this.askCardSuggest(who, a));
        const questionsAnswered = qs.filter((a) => a.status === 'answered' && (a.answeredAt ?? 0) > this.now() - 86_400_000).map(qv);
        const ib = this.inbox();
        // each waiting command card says whether this person may approve it here, and how (cardApproval)
        const cv = this.cardViewer(who);
        const chat = this.o.chat;
        const sshCommands = chat ? ib.sshCommands.map((c) => ({ ...c, ...chat.cardView(c, cv, c.chat) })) : ib.sshCommands;
        // the sign-ins found on this person's machine, as cards (docs/cli-credentials.md): only a person connects them
        let cliCreds: unknown[] = [];
        try { cliCreds = this.o.cliCreds && !isSeat(who.name) && !who.roles.some(isSeat) ? this.o.cliCreds.inbox({ canConnect: this.directPerson(who) }) : []; } catch { /* left out */ }
        // the credentials file (locked: enter the password; an item that stopped working: export again) and --whole-home's consent
        let credsFile: unknown[] = [];
        try { if (!isSeat(who.name) && !who.roles.some(isSeat)) credsFile = [...(this.o.credsFile?.inbox({ canUnlock: this.directPerson(who), ctx: this.credsCtx() }) ?? []), ...(this.o.native?.wholeHome?.inbox(this.directPerson(who)) ?? [])]; } catch { /* left out */ }
        // failures (SPEC §5.10.22, owner 2026-12-28): the ones that wait for a person are rows of Needs you; what dop
        // fixed by itself folds under them; the whole list is Inbox → Jobs → Why tasks fail
        let failures: unknown[] = [], failuresFixed: unknown[] = [];
        try {
          const fn = failureNeeds(this.autofix().list(30).items, new Set(ib.needsPlaybook.map((c) => c.task)));
          failures = fn.needs; failuresFixed = fn.fixed;
        } catch { /* left out */ }
        // why a task is not moving (task-why.ts, owner 2026-12-29): a task that waits on a person for something no other row
        // lists (it stalled, a sign-in failed, a step sleeps on an answer, the kill switch): one row per task, never twice
        let whyNeeds: { task: string; title: string; why: TaskWhy }[] = [];
        try {
          const listed = new Set<string>([...ib.approvals.map((a) => a.task), ...ib.blocked.map((x) => x.task), ...ib.needsPlaybook.map((c) => c.task), ...ib.waitingQuestions.map((w) => w.task),
            ...questions.map((q) => q.task), ...ib.outbox.map((d) => d.task ?? ''), ...(failures as { task?: string }[]).map((x) => x.task ?? '')]);
          whyNeeds = [...this.whyAll().values()].filter((w) => needsPerson(w) && !listed.has(w.task)).map((w) => ({ task: w.task, title: store.getTask(w.task)?.title ?? w.task, why: w }));
        } catch { /* left out */ }
        return { ...ib, failures, failuresFixed, whyNeeds, cliCreds, credsFile, sshCommands, ...(this.o.settings ? { config: this.o.settings.proposals({ open: pv.open, viewer: pv }) } : {}), decisions: open.filter((d) => d.you), decisionsOthers: open.filter((d) => !d.you).length, decided: answered, work, knowledgeQuick, knowledgeAuto, knowledgeNeeds, knowledgeDesk, questions, questionsAnswered, needOrder: needOrderView(), ...this.claudeNeed() };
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
      if (p === '/api/settings/mcp') return { served: !!this.o.mcpTokens, path: 'api/mcp', scopes: STATIC_SCOPES, readScopes: READ_SCOPES, tokens: this.mcpTokenList(), oauth: !!this.oauthStore(), connectors: this.oauthStore()?.list(this.o.workspace) ?? [] };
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
      // an issue from the chat: where it may go (and the default), the labels of a repository and who can be assigned there
      // the chat creates when you ask (chat-direct.ts): this person's switch and what the profile allows
      if (p === '/api/chat/direct') return this.directing((d) => ({ ...d.state(who.name), you: this.directPerson(who) }));
      // the person's switch "Suggest answers in question cards" and the Policy's lock (ask-suggest.ts)
      if (p === '/api/questions/suggest/setting') { if (!this.o.askSuggester) throw new HttpError(404, 'Suggest answers is not set up in this install'); return { ...this.o.askSuggester.setting(who.name), card: this.o.askSuggester.cardState(who.name), you: ((): boolean => { try { this.personOnly(who); return true; } catch { return false; } })() }; }
      // rights from the chat (chat-access.ts): this person's switch and what the profile allows
      if (p === '/api/chat/access') return this.chatAccessing((x) => ({ ...x.state(who.name), you: this.directPerson(who) }));
      if (p === '/api/chat/issue/options') return this.issuing((x) => x.options(who.name, url.searchParams.get('chat') ?? ''));
      if (p === '/api/chat/issue/labels') return this.issuing(async (x) => ({ labels: await x.labels(url.searchParams.get('target') ?? '', url.searchParams.get('repo') ?? undefined) }));
      if (p === '/api/chat/issue/assignees') return this.issuing(async (x) => ({ assignees: await x.assignees(url.searchParams.get('target') ?? '', url.searchParams.get('repo') ?? undefined) }));
      const ch = /^\/api\/chat(?:\/([0-9a-f-]{36}))?$/.exec(p);
      // ?archived=1: the conversations out of the list (archived by hand, or a finished task's after spec.chat.keepDoneDays)
      if (ch) return this.chatting((c) => (ch[1] ? c.get(ch[1], who.name, true, this.cardViewer(who)) : c.list(who.name, url.searchParams.get('tag') || undefined, { archived: url.searchParams.get('archived') === '1' })));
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
      if (p === '/api/models') return { ...(this.o.models?.view() ?? { ...modelsInForce(this.catalogue, this.o.workspace), providers: [] }), ...this.claudeNeed(true) };
      // whether this profile's model can sign in to Claude: the banners of Knowledge import and the Chat
      if (p === '/api/claude') return this.claudeNeed(true).claude ?? { state: 'unknown' };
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
      // Connections → Repositories (SPEC §5.20.5): every repository, its roles, owner, access and last read
      if (p === '/api/repositories') {
        let polls: { id: string; last: { at: number; ok: boolean; error: string | null } | null }[] = [];
        try { polls = this.pollers.view('24h').components; } catch { /* no pollers in this install */ }
        return repositoriesView({ catalogue: this.catalogue, workspace: this.o.workspace, tree: this.o.knowledge?.tree() ?? new KnowledgeTree(this.catalogue, this.o.workspace), docs: this.o.knowledge?.repoStates() ?? [], polls });
      }
      // the repositories a gitea-token, github-token or github-app Credential can see, to pick from (names only)
      if (p === '/api/repositories/available') {
        const cred = url.searchParams.get('credential') ?? '';
        if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(cred)) throw new HttpError(400, 'credential is the name of a gitea-token, github-token or github-app Credential');
        const cs = this.connections();
        cs.mayChange(who.name, who.roles, this.callerKind(who));
        const type = cs.credentialType(cred);
        try { return type === 'github-token' || type === 'github-app' ? await cs.githubAvailable(cred) : { host: 'gitea', ...await cs.giteaAvailable(cred) }; } catch (e) { throw new HttpError(409, (e as Error).message); }
      }
      // what the load migrated in memory (resources merge-gitea.ts): the documents as written are not changed
      if (p === '/api/config/migrations') { const m = this.catalogue.migrations; const ws = this.o.workspace; return { merged: m.merged.filter((x) => x.workspace === ws), skipped: m.skipped.filter((x) => x.workspace === ws) }; }
      if (p === '/api/config/proposals') { const v = this.proposalViewer(who); return this.settings().proposals({ open: v.open, viewer: v }); }
      if (p === '/api/config/deleted') {
        // a Service or OrgUnit deleted as an archived knowledge node: its Restore brings its facts back too
        const arch = (() => { try { return this.o.knowledge ? this.o.knowledge.nodeArchiver().archived() : []; } catch { return []; } })();
        return this.settings().deleted().map((x) => { const a = !x.workspace || x.workspace === this.o.workspace ? arch.find((y) => y.config && y.config.kind === x.kind && y.config.name === x.name) : undefined; return a ? { ...x, knowledge: { archive: a.archive, node: a.node, facts: a.facts } } : x; });
      }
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
          // asked in this profile but kept shared (a Workspace always is, a shared Policy or model): the shared one, as
          // the catalogue resolves a name (the profile's own first, then the shared); its workspace: null says so
          if (ws) {
            try { return this.settings().resource(rm[1]!, rm[2]!, undefined, this.proposalViewer(who)); } catch { /* the first error says what is missing */ }
            const sp = this.settings().proposedResource(rm[1]!, rm[2]!, undefined, this.proposalViewer(who));
            if (sp) return sp;
          }
          throw new HttpError(404, (e as Error).message);
        }
      }
      // labels and annotations only when there are some: a store agent's mark, a title (docs/agents.md)
      if (p === '/api/catalogue') {
        const list = this.catalogue.entries.map((e) => { const m = (e.resource?.metadata ?? {}) as { labels?: Record<string, string>; annotations?: Record<string, string> }; return { kind: e.kind, name: e.name, workspace: e.workspace ?? null, file: e.file, spec: e.resource?.spec ?? null, errors: e.errors ?? [], ...(m.labels ? { labels: m.labels } : {}), ...(m.annotations ? { annotations: m.annotations } : {}) }; });
        return this.o.arbiter && !list.some((e) => e.kind === 'Agent' && e.name === ARBITER_AGENT) ? [...list, this.arbiterEntry()] : list;
      }
      if (p === '/api/credentials') return this.o.health?.() ?? [];
      // dop's own health: its build and its store (Settings → Health)
      if (p === '/api/health') {
        this.notePlacement();
        const n = this.o.native;
        const storeHealth = this.o.store.storeHealth?.() ?? { mode: 'off' };
        return { build: buildInfo(), store: storeHealth,
          // the components and their heartbeats (SPEC §5.22.7, Health), and the kill switch over them
          components: this.componentsHealth(storeHealth as { mode?: string }),
          killSwitch: this.o.store.isDenied([`workspace:${this.o.workspace}`]) ?? null,
          ...(this.o.knowledgeWorker ? { knowledgeWorker: this.o.knowledgeWorker.status() } : {}),
          // on call (SPEC §5.21): each agent with a schedule, on duty now or not
          oncall: this.oncall.status().map((x) => ({ agent: x.agent, title: x.title, on: x.duty.on, line: x.line })),
          // a native dop: whether sandbox agents can run (a container engine of this user), and what the whole home gives
          // agents (names only, never to a seat), its last change, and the opt-in gate
          ...(n ? { native: { sandbox: n.sandbox, ...(n.wholeHome ? { wholeHome: (({ waiting, confirm, ...rest }) => (isSeat(who.name) || who.roles.some(isSeat) ? { waiting, confirm } : { waiting, confirm, ...rest }))(n.wholeHome.health()) } : {}) } } : {}),
          ...(this.o.credsFile ? { credsFile: { locked: this.o.credsFile.isLocked(), name: this.o.credsFile.name } } : {}) };
      }
      // the store's page (Operators → its card): what Health shows of it, and the cluster whole; as Health,
      // any signed-in caller of this profile (a person or a token); nothing secret in it (no record, no key).
      if (p === '/api/store/metrics') {
        const range = url.searchParams.get('range') ?? '24h';
        if (range !== '24h' && range !== '7d') throw new HttpError(400, 'range is 24h or 7d');
        this.notePlacement();
        return { build: buildInfo(), workspace: this.o.workspace, store: this.o.store.storeMetrics?.(range, { series: url.searchParams.get('series') !== '0' }) ?? { mode: 'off' } };
      }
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
        const si = this.o.signins;
        // dop link (SPEC §9.1.9): per person the line, the count of credentials only (their names: the person's own page)
        const links = new Map((this.o.links?.list() ?? []).map((l) => [l.person, l]));
        return { all, me: who.name, signIn: !!this.o.users && !this.o.noAuth, manage: manage === true, ...(manage === true ? {} : { why: manage }), links: !!this.o.links,
          ...(manage === true ? { requests: this.second.list({ open: true, kind: 'reinvite' }) } : {}),
          roles: this.peopleRoles(), admin: this.adminRoles(),
          people: list.map((u) => ({ name: u.name, roles: u.roles, ...(u.email ? { email: all || u.name === who.name ? u.email : maskEmail(u.email) } : {}), added: u.created,
            lastSignIn: Math.max(last.get(u.name) ?? 0, u.lastSignIn ?? 0) || null, sessions: sess.filter((d) => d.name === u.name).length, ...(u.invite ? { invite: u.invite } : {}), ...((u as { rolesUnsealed?: boolean }).rolesUnsealed ? { rolesUnsealed: true } : {}),
            // their own Jira and Slack sign-ins, by name only (an admin may revoke them)
            ...(si && (all || u.name === who.name) ? { signins: si.connected(u.name) } : {}),
            ...(links.get(u.name) ? { link: (({ person: _p, ...l }) => l)(links.get(u.name)!) } : {}) })) };
      }
      if (p === '/api/devices') return this.devicing(() => ({ devices: this.devs().sessions(this.mayEndDevices(who, roles) ? undefined : who.name), all: this.mayEndDevices(who, roles), me: who.name, current: who.device ?? null,
        // browsers this person signed in to with the code: how many, and how long one stays signed in
        browsers: { mine: this.sessions.count(this.o.workspace, who.name, this.now()), days: Math.round(this.sessions.codeMs / 864e5), capDays: Math.round(this.sessions.capMs / 864e5) } }));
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
      // a code to join a cluster: as with connections (approvers.connections, else W1)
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
    // End a person's dop link: an admin (one who manages people), or the person themself; audited (link.ended)
    const pl = /^\/api\/people\/([A-Za-z0-9._-]{1,63})\/link\/end$/.exec(p);
    if (pl) {
      const name = pl[1]!;
      if (!this.o.links) throw new HttpError(404, 'this dop has no links');
      if (name !== who.name) this.peopleFor(who, roles);
      else if (who.via === 'bearer') throw new HttpError(403, 'a person ends their own link signed in, not with a token');
      const ended = this.o.links.end(name, who.name);
      if (!ended) throw new HttpError(409, `${name} has no dop link up`);
      return { name, ended: true };
    }
    // a new invite for a person who signs in already waits for a second admin (two-person rule on): approve or reject
    const rq = /^\/api\/people-requests\/(\d+)\/(approve|reject)$/.exec(p);
    if (rq) {
      this.peopleFor(who, roles);
      const r = this.second.get(Number(rq[1]));
      if (!r || r.kind !== 'reinvite') throw new HttpError(404, `no invite request #${rq[1]}`);
      const comment = str('comment')?.slice(0, 500);
      if (rq[2] === 'reject') return this.secondDo(() => this.second.decide(r.id, who.name, 'rejected', comment ? { comment } : {}));
      const own = r.by === who.name;
      let solo: SoloApproval | undefined;
      try { solo = this.soloOf(who, b); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(403, (e as Error).message); }
      if (solo) { try { checkSolo(solo, who.name, own, this.o.workspace); } catch (e) { throw new HttpError(403, (e as Error).message); } }
      return this.secondDo(() => this.second.decide(r.id, who.name, 'approved', { self: own && !!solo, ...(comment ? { comment } : {}), ...(solo ? { how: 'solo owner' } : {}) }));
    }
    // an admin revokes a person's own sign-in (a lost laptop, a person leaving): deleted here and revoked at the provider,
    // the token used for that call only and never shown
    const rsi = /^\/api\/people\/([A-Za-z0-9._-]{1,63})\/signins\/(jira|slack)\/revoke$/.exec(p);
    if (rsi) {
      this.peopleFor(who, roles);
      const si = this.o.signins;
      if (!si) throw new HttpError(404, 'My sign-ins are not set up on this server');
      const r = await si.remove(rsi[1]!, rsi[2] as SigninService, who.name);
      if (!r.removed) throw new HttpError(404, `${rsi[1]} has no ${rsi[2] === 'jira' ? 'Jira' : 'Slack'} sign-in here`);
      this.o.store.audit({ actor: who.name, kind: 'people.signin.revoked', data: { name: rsi[1], service: rsi[2], revoked: r.revoked } });
      return { name: rsi[1], service: rsi[2], ...r };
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
        // a person who signs in already (owner 2026-12-31): a new seed lets whoever opens the link sign in as them, so
        // with the two-person rule on a second admin approves first; then every session and device of theirs ends, and
        // they are told (the audit, a Needs you item at their next sign-in, a mail when this install sends mail)
        // active: they signed in, or their seed was shown to them (an invite taken, or added on the server)
        const active = !!u.lastSignIn || u.invite === undefined;
        if (active && this.twoPerson().on && !this.second.take('reinvite', name, who.name, {})) {
          const { request } = this.second.ask('reinvite', name, who.name, {});
          // the solo owner, with the explicit confirmation, approves their own
          let solo: SoloApproval | undefined;
          try { solo = this.soloOf(who, b); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(403, (e as Error).message); }
          if (solo) { try { checkSolo(solo, who.name, true, this.o.workspace); } catch (e) { throw new HttpError(403, (e as Error).message); } }
          if (solo) this.secondDo(() => this.second.decide(request.id, who.name, 'approved', { self: true, how: 'solo owner' }));
          if (!solo || !this.second.take('reinvite', name, who.name, {})) {
            return { name, waiting: true, request: request.id,
              note: `${name} signs in here already: a new invite link waits for a second admin (${this.adminRoles().join(', ') || 'W1'}) to approve request #${request.id} in Settings → Access → People` };
          }
        }
        const inv = people.invite(name);
        let ended = 0;
        if (active) {
          try { if (this.o.devices && !this.o.noAuth) ended = this.devs().revokeAll(name, who.name, 'a new invite link was made in Settings → Access → People'); } catch { /* no device sign-in here */ }
          ended += this.sessions.endPerson(this.o.workspace, name);
          await this.reinviteNotice(name, who.name, u.email);
        }
        this.o.store.audit({ actor: who.name, kind: 'people.invite', data: { name, ...(active ? { active: true, sessions: ended } : {}) } });
        return { name, link: `${this.publicBase(req)}/#invite/${inv.token}`, expires: inv.expires, ...(active ? { sessions: ended } : {}) };
      }
      if (pm[2] === 'remove') {
        if (isAdmin(u.roles) && !othersAdmin) throw new HttpError(409, `${name} is the last admin: give someone else an admin role first`);
        people.remove(name);
        let ended = 0;
        try { if (this.o.devices && !this.o.noAuth) ended = this.devs().revokeAll(name, who.name, 'removed in Settings → Access → People'); } catch { /* no device sign-in here */ }
        this.sessions.endPerson(this.o.workspace, name);
        // their own Jira and Slack sign-ins go with them (owner 2026-12-31): deleted, and revoked where the provider can
        let signins: { service: string; revoked: boolean; note: string }[] = [];
        try { signins = await this.o.signins?.removeAll(name, who.name) ?? []; } catch (e) { this.o.log?.(`people: the sign-ins of ${name}: ${(e as Error).message}`); }
        this.o.links?.end(name, who.name);
        this.o.store.audit({ actor: who.name, kind: 'people.remove', data: { name, roles: u.roles, sessions: ended, ...(signins.length ? { signins: signins.map((x) => ({ service: x.service, revoked: x.revoked })) } : {}) } });
        return { name, removed: true, sessions: ended, ...(signins.length ? { signins } : {}) };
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
    // a person ends their code sign-in in every other browser of this profile at once (this one stays)
    if (p === '/api/session/others' && method === 'POST') {
      if (who.via !== 'cookie' || !who.code || this.o.noAuth) throw new HttpError(403, 'only a person signed in to the dashboard with a code ends their other browsers');
      const sid = /(?:^|;\s*)dop_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? '')?.[1];
      const ended = this.sessions.endPerson(this.o.workspace, who.name, sid ? this.sessions.get(sid) : undefined);
      this.o.store.audit({ actor: who.name, kind: 'api.signout', data: { others: ended } });
      return { ended };
    }
    const dr = /^\/api\/devices\/([0-9a-f]{12})\/revoke$/.exec(p);
    if (dr) return this.devicing(() => this.devs().revoke(dr[1]!, who.name, this.mayEndDevices(who, roles), str('why') ?? 'revoked in Settings → Access → Devices & sessions'));

    // a person ends an open work item from the board: done, or not needed (with a reason); kept in its history; Undo
    // (reopen) puts it back as it was. Only a person signed in (the dashboard or a terminal they signed in): an API
    // token, an MCP token, an agent never; agents end their own items with work_done (MCP) as before.
    const wc = /^\/api\/work\/(\d+)\/(close|reopen)$/.exec(p);
    if (wc) {
      if (isSeat(who.name) || who.roles.some(isSeat) || (who.via !== 'cookie' && who.via !== 'device')) throw new HttpError(403, `${who.name} may not ${wc[2]} a work item: a person signed in to the dashboard does; an API token, an MCP token or an agent ends only its own items (work_done)`);
      if (wc[2] === 'reopen') return this.working(() => this.workFor(this.work.reopen(who.name, Number(wc[1])), who));
      return this.working(() => this.workFor(this.work.close(who.name, Number(wc[1]), { outcome: b.outcome, comment: b.comment }), who));
    }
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
      // "remember: …" keeps a fact only for a person signed in; a token's words are answered, never stored
      let person = true;
      try { this.personOnlyFacts(who); } catch { person = false; }
      // only a person signed in with a code (or their terminal) asks the chat to create directly (chat-direct.ts)
      return this.chatting((c) => c.ask(who.name, str('text') ?? '', str('chat'), str('context'), str('scope'), { person, direct: this.directPerson(who), roles }));
    }
    // "Remember" on a person's own message, and Undo, Move and the place of an ask card (SPEC §5.6.14): a person only
    const rm = /^\/api\/chat\/([0-9a-f-]{36})\/remember(?:\/(undo|move|choose))?$/.exec(p);
    if (rm) {
      this.personOnlyFacts(who);
      const mem = this.o.memory;
      if (!mem) throw new HttpError(404, 'remembering in the chat is not set up in this install');
      const chat = this.chatting((c) => c.get(rm[1]!, who.name, false));
      const msg = chat.messages.find((m) => m.id === Number(b.message));
      if (!msg) throw new HttpError(404, 'message: the id of a message of this conversation');
      const card = (msg.data as { remembered?: RememberCard } | undefined)?.remembered;
      try {
        if (!rm[2]) {
          if (msg.role !== 'person' || msg.by !== who.name) throw new HttpError(400, 'Remember takes one of your own messages');
          const r = mem.remember(who.name, factOfMessage(msg.text), chat.context, 'action', { chat: chat.id, of: msg.id });
          const m = this.o.chat!.post(chat.id, r.text, { remembered: r.card });
          return { message: m.id, ...r.card };
        }
        if (!card) throw new HttpError(400, 'that message keeps no fact');
        if (rm[2] === 'choose') {
          if (card.state !== 'ask') throw new HttpError(409, 'that card asks nothing');
          if (this.o.store.auditOf(['knowledge.remember']).some((r) => { const d = r.data as { chat?: string; ask?: number }; return d.chat === chat.id && d.ask === msg.id; })) throw new HttpError(409, 'a place was chosen already');
          const r = mem.remember(who.name, card.text, chat.context, card.via, { chat: chat.id, node: str('node') ?? '', ask: msg.id, ...(card.of ? { of: card.of } : {}) });
          const m = this.o.chat!.post(chat.id, r.text, { remembered: r.card });
          return { message: m.id, ...r.card };
        }
        if (!card.fact || card.state !== 'saved') throw new HttpError(409, 'that card keeps no fact of its own');
        const f = rm[2] === 'undo' ? mem.undo(who.name, card.fact, chat.id) : mem.move(who.name, card.fact, str('node') ?? '', chat.id);
        return { fact: f.id, status: f.status, node: f.node };
      } catch (e) { if (e instanceof RememberError) throw new HttpError(e.status, e.message); throw e; }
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
    // Suggest answers (ask-suggest.ts): the small model proposes answers to dop's questions with their sources; a person
    // only, never a token or a seat; nothing is sent: the person edits the draft and sends it with the answer below
    const tsg = /^\/api\/tasks\/([^/]+)\/answer\/suggest$/.exec(p);
    const tsk = tsg ? taskKeyIn(tsg[1]!) : undefined;
    if (tsk) {
      this.personOnly(who);
      if (!this.o.askSuggester) throw new HttpError(404, 'Suggest answers is not set up in this install');
      this.task(tsk);
      try { return await this.o.askSuggester.suggest(who.name, tsk, { auto: b.auto === true }); } catch (e) { if (e instanceof AskSuggestError) throw new HttpError(e.status, e.message); throw e; }
    }
    // the Reply box: a person's own message to the task's ticket or Slack thread, as a draft the person then sends
    const trp = /^\/api\/tasks\/([^/]+)\/reply$/.exec(p);
    const trk = trp ? taskKeyIn(trp[1]!) : undefined;
    if (trk) return this.replyDraft(who, trk, str('target') ?? '', typeof b.text === 'string' ? b.text : '');
    // an answer to what dop asked the requester (Clarifying): written on the task as a ticket comment is, the task goes on
    const ta = /^\/api\/tasks\/([^/]+)\/answer$/.exec(p);
    const tak = ta ? taskKeyIn(ta[1]!) : undefined;
    if (tak) {
      // one field per question (the "dop asked" card): the open ones are sent too, as the person chose (dop decides them,
      // or asks them again later); never refused for being open
      const r = Array.isArray(b.answers)
        ? await this.answerQuestions(who, tak, { answers: b.answers.map((x) => (typeof x === 'string' ? x : '')), open: this.openOf(b.open), suggestion: b.suggestion }, 'dashboard', typeof b.asked === 'number' ? { kind: 'clarify', asked: b.asked } : undefined)
        : this.answerTask(who, tak, str('text') ?? '', b.suggestion);
      // the box was filled with a draft of the chat: its card says sent (from the task page)
      if (str('draft')) this.o.chatAnswers?.sentElsewhere(who.name, tak, str('draft')!);
      return r;
    }
    if (p === '/api/chat/stop') return this.chatting((c) => { c.stop(str('chat') ?? '', who.name); return { ok: true }; });
    // Continue (+$N) under a reply that reached its cost limit: a person signed in, the conversation's own (chat.ts)
    if (p === '/api/chat/continue') {
      this.directOnly(who);
      res.statusCode = 202;
      return this.chatting((c) => c.continueReply(str('chat') ?? '', who.name, Number(b.message)));
    }
    // budgets from the chat (chat-budget.ts): only a person signed in with a code (or their terminal) applies a card; all
    // tasks: the Policy change is proposed and approved as this person may, else it waits in the Inbox; one task: a raise
    if (p === '/api/chat/budget/apply') {
      this.directOnly(who);
      const solo = this.solo();
      const self = solo.on && solo.owner === who.name ? this.soloOf(who, { solo: true, ...(typeof b.totp === 'string' ? { totp: b.totp } : {}) }) : undefined;
      const anyone = this.anyoneOf(who);
      return this.budgeting((x) => x.apply(who.name, roles, str('chat') ?? '', str('id') ?? '', (id) => {
        this.settings().approve(id, who.name, roles, 'approved on the budget card in the chat', anyone ? undefined : self, anyone);
      }));
    }
    if (p === '/api/chat/budget/reject') { this.directOnly(who); return this.budgeting((x) => x.reject(who.name, roles, str('chat') ?? '', str('id') ?? '', str('comment'))); }
    // an SSH command card of a conversation (SPEC §5.10.12): { chat, id, comment?, solo?, confirm? }
    const sshCard = /^\/api\/chat\/ssh\/(approve|reject)$/.exec(p);
    if (sshCard) {
      const solo = sshCard[1] === 'approve' ? this.soloOf(who, b) : undefined;
      res.statusCode = 202;
      return this.chatting((c) => c.decideCard(str('chat') ?? '', str('id') ?? '', who.name, roles, sshCard[1] === 'approve' ? 'approved' : 'rejected', str('comment'), solo, this.anyoneOf(who), { twoPerson: this.twoPerson().on, ...(str('confirm') ? { confirm: str('confirm')! } : {}), ...(b.click === true && this.clicks(who) ? { click: true } : {}), ...(sshCard[1] === 'approve' && b.allowance === true ? { allowance: true } : {}) }));
    }
    // End on a task allowance (task-allowance.ts): ends it at once; ending is always safe, so anyone signed in may
    if (p === '/api/chat/allowance/end') {
      try { return { ended: allowanceView(endAllowance(this.o.store, this.o.workspace, str('id') ?? '', who.name)) }; } catch (e) { throw e instanceof AllowanceError ? new HttpError(e.status, e.message) : e; }
    }
    // the chat creates when you ask (chat-direct.ts): your own switch, Undo of a direct create, Create on its card
    if (p === '/api/chat/direct/setting') {
      this.directOnly(who);
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on is true or false');
      return this.directing((d) => d.set(who.name, b.on as boolean));
    }
    // rights from the chat (chat-access.ts): a person signed in with a code (or their terminal) applies a card; the click
    // proposes the change and approves it as this person may (their own as the solo owner, or anyone while the
    // two-person rule is off); else the proposal waits for a second person in the Inbox. Tokens, MCP, agents: never.
    if (p === '/api/chat/access/setting') {
      this.directOnly(who);
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on is true or false');
      return this.chatAccessing((x) => x.set(who.name, b.on as boolean));
    }
    if (p === '/api/chat/access/approve') {
      this.directOnly(who);
      const scope = (str('scope') ?? 'time') as AccessScope;
      const solo = this.solo();
      // the solo owner's own: the dashboard button is the confirmation; a terminal sends a fresh one-time code
      const self = solo.on && solo.owner === who.name ? this.soloOf(who, { solo: true, ...(typeof b.totp === 'string' ? { totp: b.totp } : {}) }) : undefined;
      const anyone = this.anyoneOf(who);
      return this.chatAccessing((x) => x.approve(who.name, roles, str('chat') ?? '', str('id') ?? '', scope, (id) => {
        this.settings().approve(id, who.name, roles, `approved on the access card in the chat`, anyone ? undefined : self, anyone);
      }));
    }
    if (p === '/api/chat/access/reject') { this.directOnly(who); return this.chatAccessing((x) => x.reject(who.name, roles, str('chat') ?? '', str('id') ?? '', str('comment'))); }
    // answers from the chat (chat-answers.ts): only a person signed in with a code (or their terminal) sends a draft, through
    // the one answer path (answerQuestions); tokens, MCP, agents and seats never do
    if (p === '/api/chat/answer/send') {
      this.directOnly(who);
      return this.answering((x) => x.send(who.name, roles, str('chat') ?? '', str('id') ?? '', Array.isArray(b.answers) ? b.answers : undefined, async (card, answers) => {
        await this.answerQuestions(who, card.task, { answers, open: this.openOf(b.open) }, 'chat', card);
      }));
    }
    if (p === '/api/chat/answer/discard') { this.directOnly(who); return this.answering((x) => x.discard(who.name, roles, str('chat') ?? '', str('id') ?? '')); }
    if (p === '/api/chat/direct/undo') { this.directOnly(who); return this.directing((d) => d.undo(who.name, str('chat') ?? '', str('id') ?? '')); }
    if (p === '/api/chat/direct/confirm') {
      this.directOnly(who);
      const r = await this.directing((d) => d.confirm(who.name, roles, str('chat') ?? '', Number(b.message)));
      if (r.kind === 'task') void this.kick(r.key);
      return r;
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
    // Archive / Unarchive a conversation (SPEC §5.10.8): the person's own, signed in with a code; a token, MCP or an agent gets 403
    const chArch = /^\/api\/chat\/([0-9a-f-]{36})\/(archive|unarchive)$/.exec(p);
    if (chArch) { this.directOnly(who); return this.chatting((c) => (chArch[2] === 'archive' ? c.archive(chArch[1]!, who.name) : c.unarchive(chArch[1]!, who.name))); }
    // a person's own topic tags of a conversation: { chat, add } / { chat, remove } / { chat, tags: [...] }; also /api/chat/<id>/tags
    const ct = /^\/api\/chat(?:\/([0-9a-f-]{36}))?\/tags$/.exec(p);
    if (ct) return this.chatting((c) => c.setTags(ct[1] ?? str('chat') ?? '', who.name, { ...(b.add !== undefined ? { add: b.add as string } : {}), ...(b.remove !== undefined ? { remove: b.remove as string } : {}), ...(b.tags !== undefined ? { tags: b.tags as string[] } : {}) }));
    // a new task through the API ({ title, body?, service? }), as `dop task new` and MCP open_task: API-<n>, dop triages
    // and plans it under the Policy; `service` is the only way a caller names its service (checked against the Services)
    if (p === '/api/tasks') {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not open tasks here`);
      if (store.isDenied([`workspace:${this.o.workspace}`])) throw new HttpError(409, 'nothing is opened: the kill switch is on');
      const title = (str('title') ?? '').replace(/\s+/g, ' ');
      if (!title || title.length > 200) throw new HttpError(400, 'title: what needs doing, 1 to 200 characters');
      const body = typeof b.body === 'string' ? b.body.trim() : undefined;
      if (body !== undefined && body.length > 8000) throw new HttpError(400, 'body: at most 8000 characters');
      if (b.service !== undefined && b.service !== null && typeof b.service !== 'string') throw new HttpError(400, 'service: a service name');
      const service = str('service');
      if (service) await this.knowing(() => this.kv().checkService(service));
      if (!store.takeQuota(`api-open:${who.name}`, 1, 30, 30 / 3600)) throw new HttpError(429, 'at most 30 new tasks an hour for one caller');
      const red = makeRedactor();
      const re = /^API-(\d+)$/;
      const key = `API-${1 + Math.max(0, ...store.listTasks({ workspace: this.o.workspace }).map((t) => Number(re.exec(t.key)?.[1] ?? 0)))}`;
      const t = op.intake({ key, title: red(title), ...(body ? { body: red(body) } : {}), requester: who.name }, 'api');
      if (!t) throw new HttpError(409, `${key} was taken already; try again`);
      if (service) this.kv().setTaskService(who.name, key, service, { via: 'api' });
      void this.kick(key);
      res.statusCode = 201;
      return { task: key, state: t.state, service: service ?? null };
    }
    // Close a failed or blocked task (task-close.ts, owner 2026-12-30): a reason (obsolete, done another way, a duplicate of
    // another task, won't do); one or many (bulk, each its own audit row); Undo. A person only: never a token, MCP or an agent
    const clm = /^\/api\/tasks\/([^/]+)\/close(\/undo)?$/.exec(p);
    const clk = clm ? taskKeyIn(clm[1]!) : undefined;
    if (p === '/api/tasks/close' || p === '/api/tasks/close/undo' || (clm && clk && clk !== 'close')) {
      this.personOnly(who);
      const closer = new TaskCloser({ store, workspace: this.o.workspace, stop: (k, by, why) => op.stop(k, by, why) });
      const input = { reason: str('reason') ?? '', ...(str('duplicateOf') ? { duplicateOf: str('duplicateOf')! } : {}), ...(str('comment') ? { comment: str('comment')! } : {}) };
      try {
        if (p === '/api/tasks/close') return { results: await closer.closeMany(bulkKeys(b.tasks), who.name, input) };
        if (p === '/api/tasks/close/undo') return { results: closer.undoMany(bulkKeys(b.tasks), who.name) };
        if (clm![2]) { closer.undo(clk!, who.name); return { task: clk, closed: null }; }
        return { task: clk, closed: await closer.close(clk!, who.name, input), state: this.task(clk!).state };
      } catch (e) {
        if (e instanceof TaskCloseError) throw new HttpError(e.status, e.message);
        throw e;
      }
    }
    // Dismiss the fixes of several failures at once (Why tasks fail, the Tasks list): each as Dismiss on its card, one
    // audit row each; a proposed change of one is rejected as on its card. A person only
    if (p === '/api/failures/dismiss') {
      this.personOnly(who);
      let keys: string[];
      try { keys = bulkKeys(b.tasks); } catch (e) { throw new HttpError(400, (e as Error).message); }
      const af = this.autofix();
      const results = keys.map((key) => {
        try {
          this.task(key);
          const fx = af.fixOf(key);
          if (fx?.status === 'proposed' && fx.proposal && this.o.settings?.proposalStatus(fx.proposal) === 'proposed') this.settings().reject(fx.proposal, who.name, str('comment') ?? 'dismissed in dop');
          af.dismiss(key, who.name, str('comment'));
          return { task: key, ok: true };
        } catch (e) { return { task: key, ok: false, error: (e as Error).message }; }
      });
      return { results };
    }
    // a fix card (SPEC §5.10.22; Needs you, Why tasks fail, the task page): a person approves a fix (its proposal, then the task runs again), dismisses it,
    // re-runs a failure with its prepared fix, or proposes a drafted change. Agents, tokens and MCP never do.
    const fxm = /^\/api\/failures\/(.+)\/fix$/.exec(p);
    if (fxm) {
      this.personOnly(who);
      const key = taskKeyIn(fxm[1]!);
      if (!key) throw new HttpError(400, 'not a task key');
      this.task(key);
      const af = this.autofix();
      const action = str('action');
      try {
        if (action === 'approve') {
          const fx = af.fixOf(key);
          if (!fx || fx.status !== 'proposed' || !fx.proposal) throw new HttpError(409, `no fix of ${key} waits for approval`);
          this.settings().approve(fx.proposal, who.name, roles, str('comment'), this.soloOf(who, b), this.anyoneOf(who));
          try { this.o.chatAccess?.tick(); } catch { /* the next tick tries again */ }
          return await af.approved(key, who.name, roles);
        }
        if (action === 'dismiss') {
          const fx = af.fixOf(key);
          if (fx?.status === 'proposed' && fx.proposal && this.o.settings?.proposalStatus(fx.proposal) === 'proposed') this.settings().reject(fx.proposal, who.name, str('comment') ?? 'dismissed in dop');
          return af.dismiss(key, who.name, str('comment'));
        }
        if (action === 'rerun') { const r = await af.rerunNow(key, who.name, roles); res.statusCode = 202; return r; }
        if (action === 'propose') { const r = af.propose(key, who.name); res.statusCode = 202; return r; }
        throw new HttpError(400, 'action is approve, dismiss, rerun or propose');
      } catch (e) {
        if (e instanceof HttpError) throw e;
        if (e instanceof AutofixError) throw new HttpError(e.status, e.message);
        throw new HttpError(e instanceof SoloError || /may not/.test((e as Error).message) ? 403 : 409, (e as Error).message);
      }
    }
    // a task that needs a playbook (SPEC §7.3): a person picks one ({ playbook }, default the fallback core would take),
    // or investigates read-only; a task that ended gets a new read-first follow-up task instead (the old one stays)
    const pk0 = /^\/api\/tasks\/([^/]+)\/(playbook|investigate)$/.exec(p);
    const pk = pk0 && taskKeyIn(pk0[1]!) ? pk0 : null;
    if (pk) {
      this.personOnly(who);
      const key = taskKeyIn(pk[1]!)!;
      const t = this.task(key);
      const fresh = t.state === 'NeedsPlaybook' || (t.state === 'Blocked' && !store.getPlan(key));
      // another playbook for a task whose plan started no change yet (blocked, waiting for an approval): the task page
      const change = pk[2] === 'playbook' && !fresh ? op.playbookChange(key) : undefined;
      if (pk[2] === 'investigate' && !fresh) {
        let f: ReturnType<Operator['investigateAgain']>;
        try { f = op.investigateAgain(key, who.name); } catch (e) { throw new HttpError(409, (e as Error).message); }
        this.runs.track(f.task, f.started);
        res.statusCode = 202;
        return { task: key, followUp: f.task, playbook: f.playbook };
      }
      if (!fresh && !change?.can) throw new HttpError(409, change && !change.can ? change.why : `${key} is ${t.state}: only a task that needs a playbook (or blocked before its plan) takes one`);
      const want = pk[2] === 'investigate' ? (op.pickablePlaybooks().some((x) => x.name === 'investigate') ? 'investigate' : undefined) : str('playbook');
      const started = op.usePlaybook(key, who.name, want);
      await Promise.race([started, new Promise((r) => setTimeout(r, 50))]).catch((e) => { throw new HttpError(409, (e as Error).message); });
      this.runs.track(key, started);
      res.statusCode = 202;
      return { task: key, accepted: pk[2], playbook: this.task(key).playbook ?? want ?? null };
    }
    // "Raise this task's budget by $N" (task-budget.ts): one task only, a person signed in with a code (or their terminal),
    // never a token, MCP or an agent; audited; Retry of a task its budget blocked then goes on
    const tb0 = /^\/api\/tasks\/([^/]+)\/budget$/.exec(p);
    const tbk = tb0 ? taskKeyIn(tb0[1]!) : undefined;
    if (tbk) {
      this.directOnly(who);
      const t = this.task(tbk);
      if (t.state === 'Done' || t.state === 'Failed') throw new HttpError(409, `${tbk} is ${t.state}: nothing to raise`);
      if (this.o.store.isDenied([`workspace:${this.o.workspace}`])) throw new HttpError(409, 'nothing changes: the kill switch is on');
      const usdPerTask = op.taskBudget(tbk).usdPerTask;
      if (usdPerTask === undefined) throw new HttpError(409, 'the Policy sets no budget per task: there is nothing to raise for one task');
      try {
        const r = raiseTaskBudget(this.o.store, { task: tbk, usd: Number(b.usd), by: who.name, usdPerTask, ...(str('why') ? { why: str('why')! } : {}), via: str('via') === 'inbox' ? 'inbox' : 'task page' });
        const reason = String((this.o.store.auditOf(['task.state'], { task: tbk }).at(-1)?.data as { reason?: string } | undefined)?.reason ?? '');
        return { task: tbk, before: r.before ?? null, after: r.after ?? null, extra: r.extra, retry: t.state === 'Blocked' && /^task budget of \$[\d.]+ is spent$/.test(reason) && !op.taskBudgetSpent(tbk) };
      } catch (e) { throw e instanceof TaskBudgetError ? new HttpError(e.status, e.message) : e; }
    }
    // Pause and Resume (SPEC §5.13): a person only, as approve; cooperative, the step waits on a watch of kind pause
    const pz0 = /^\/api\/tasks\/([^/]+)\/(pause|resume)$/.exec(p);
    const pzKey = pz0 ? taskKeyIn(pz0[1]!) : undefined;
    if (pzKey) {
      const what = pz0![2]!;
      this.personStops(who, `${what} a task`);
      try { refuseSeat(who.name, `${what} a task`, roles); } catch (e) { throw new HttpError(403, (e as Error).message); }
      this.task(pzKey);
      try {
        if (what === 'pause') { const r = op.pause(pzKey, who.name); return { task: pzKey, paused: true, step: r.step, at: r.at }; }
        const r = await op.resume(pzKey, who.name);
        void this.kick(pzKey);
        res.statusCode = 202;
        return { task: pzKey, paused: false, step: r.step, woke: r.woke };
      } catch (e) { throw e instanceof PauseError ? new HttpError(409, e.message) : e; }
    }
    // a person writes to the agent of a running task (SPEC §5.13): read between two of its turns, shown on the screen
    const msg0 = /^\/api\/tasks\/([^/]+)\/message$/.exec(p);
    const msgKey = msg0 ? taskKeyIn(msg0[1]!) : undefined;
    if (msgKey) {
      this.personStops(who, 'write to a running step');
      try { refuseSeat(who.name, 'write to a running step', roles); } catch (e) { throw new HttpError(403, (e as Error).message); }
      const t = this.task(msgKey);
      if (!['Executing', 'Verifying', 'Waiting'].includes(t.state)) throw new HttpError(409, `${msgKey} is ${t.state}: write to the agent while a step runs or waits (Executing, Verifying, Waiting); use Reply for the ticket`);
      const text = typeof b.text === 'string' ? b.text.trim() : '';
      if (!text) throw new HttpError(400, 'text is needed');
      if (text.length > MESSAGE_MAX) throw new HttpError(400, `a message to the agent is at most ${MESSAGE_MAX} characters`);
      let m: ReturnType<Operator['postMessage']>;
      try { m = op.postMessage(msgKey, who.name, text); } catch (e) { throw new HttpError(409, (e as Error).message); }
      // a task that waits for an answer goes on with it, as with an answer
      if (t.state === 'Waiting') void this.kick(msgKey);
      res.statusCode = 202;
      return { task: msgKey, message: m.id, step: m.step, at: m.at, state: t.state };
    }
    const act0 = /^\/api\/tasks\/([^/]+)\/(approve|reject|retry|replan-step|stop)$/.exec(p);
    const act = act0 && taskKeyIn(act0[1]!) ? act0 : null;
    if (act) {
      const key = taskKeyIn(act[1]!)!;
      const t = this.task(key);
      const what = act[2]!;
      if (what === 'stop') {
        // a person stops (SPEC §5.13.3): the dashboard, a terminal they signed in, their Claude connector; never a token or an agent
        this.personStops(who);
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

    // Run now of a poller (SPEC §11.1.2): a person, or a token when the Policy lets tokens; never under the kill switch
    const prun = /^\/api\/pollers\/([^/]+)\/run$/.exec(p);
    if (prun) {
      let id = '';
      try { id = decodeURIComponent(prun[1]!); } catch { /* a broken escape: not found below */ }
      this.mayRunPoller(who);
      if (store.isDenied([`workspace:${this.o.workspace}`])) throw new HttpError(409, 'no poller is run now: the kill switch is on (Inbox: turn it off first)');
      try {
        const r = this.pollers.run(id, who.name);
        res.statusCode = 202;
        return r;
      } catch (e) {
        if (!(e instanceof RunRefused)) throw e;
        throw new HttpError(e.status, e.message, e.retryAfterS ? { 'Retry-After': String(e.retryAfterS) } : undefined);
      }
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
    // quick actions (SPEC §5.11.6): Not current, Expected, Not needed, their Undo, Suggest; only a person
    if (p === '/api/findings/quick' || p === '/api/findings/quick/undo' || p === '/api/findings/suggest') {
      this.personOnly(who);
      if (p === '/api/findings/quick/undo') return this.findingsQuickUndo(who, b);
      const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(Number))] : [];
      if (!ids.length || ids.length > 1000 || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new HttpError(400, 'ids: 1 to 1000 finding ids');
      const list = ids.map((id) => store.getFinding(id)).filter((f): f is Finding => !!f && f.workspace === this.o.workspace);
      if (!list.length) throw new HttpError(404, 'no such finding');
      if (p === '/api/findings/suggest') {
        if (list.length > 100) throw new HttpError(400, 'Suggest takes at most 100 findings at once');
        return await this.quickSuggest.suggest(who.name, list);
      }
      const action = b.action;
      if (!isQuickAction(action)) throw new HttpError(400, 'action is not-current, expected or not-needed');
      return this.findingsQuick(action, list, who, b);
    }
    // finding actions (SPEC §5.11.5): Mute, Unmute, Ticket, Fix, for one finding or several at once; only a person
    if (p === '/api/findings/act') {
      this.personOnly(who);
      const action = String(b.action ?? '');
      const ids = Array.isArray(b.ids) ? b.ids.map(Number) : [];
      if (!ids.length || ids.length > 100 || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new HttpError(400, 'ids: 1 to 100 finding ids');
      if (!['mute', 'unmute', 'ticket', 'fix', 'seen', 'unseen'].includes(action)) throw new HttpError(400, 'action is mute, unmute, ticket, fix, seen or unseen');
      const results: Record<string, unknown>[] = [];
      const seenNow = this.now();
      for (const id of [...new Set(ids)]) {
        const f = store.getFinding(id);
        try {
          if (!f || f.workspace !== this.o.workspace) throw new HttpError(404, `no finding ${id}`);
          // several Ward findings marked seen at once (Select all, owner 2026-12-29), and its Undo: unseen again
          if (action === 'seen' || action === 'unseen') {
            if (typeof f.data.ward !== 'string') throw new HttpError(409, 'only a finding of Ward Operator is marked seen');
            const { seenAt: _old, ...rest } = f.data as Record<string, unknown>;
            store.upsertFinding({ workspace: f.workspace, kind: f.kind, key: f.key, title: f.title, figure: f.figure, data: action === 'seen' ? { ...rest, seenAt: seenNow } : rest, proposal: f.proposal, hours: f.hours });
            store.audit({ actor: who.name, kind: action === 'seen' ? 'finding.seen' : 'finding.unseen', data: { workspace: this.o.workspace, source: f.data.source, ids: [f.id], bulk: true } });
            results.push({ id, ok: true });
            continue;
          }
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
          return { ...c.sshKeygen(str('name') ?? '', who.name, who.roles, from || undefined, this.callerKind(who)), egress: this.o.sshEgress ?? null };
        }
        c.mayChange(who.name, who.roles, this.callerKind(who));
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

    // book again the calls of a model the SDK booked under list price (usage.ts correctSpend): append only, once per call
    if (p === '/api/usage/correct') {
      if (isSeat(who.name) || who.roles.some(isSeat) || who.via === 'oauth') throw new HttpError(403, `${who.name} may not correct spend: only the profile's own people and API tokens`);
      const model = typeof b.model === 'string' ? b.model.trim() : '';
      if (!/^[A-Za-z0-9.:@\[\]-]{1,100}$/.test(model)) throw new HttpError(400, 'model is a model id, e.g. claude-opus-5-6');
      const before = typeof b.before === 'number' ? b.before : typeof b.before === 'string' ? Date.parse(b.before) : NaN;
      if (!Number.isFinite(before) || before > this.now()) throw new HttpError(400, 'before is a time in the past (ISO or epoch ms): only calls written before it are looked at');
      if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') throw new HttpError(400, 'dryRun is true or false');
      const reason = typeof b.reason === 'string' && b.reason.trim() ? b.reason.trim().slice(0, 300) : `calls of ${model} booked under list price before the cost guard`;
      return correctSpend(store, { model, before, now: this.now(), reason, actor: who.name, dryRun: b.dryRun !== false });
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
          return c.save({ name, provider: str('provider')!, fields: b.fields as Record<string, unknown> }, who.name, who.roles, this.callerKind(who));
        }
        if (cn[1] === 'test') return await c.test(name, who.name, who.roles, this.callerKind(who));
        c.remove(name, who.name, who.roles, this.callerKind(who));
        return { name, deleted: true };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError((e as { code?: string }).code === 'forbidden' ? 403 : 422, (e as Error).message);
      }
    }

    // a Claude connector of a person (OAuth): revoked by them, or by whoever may change connections
    const mcon = /^\/api\/settings\/mcp-connectors\/([0-9a-f]{12})$/.exec(p);
    if (mcon) {
      const store = this.oauthStore();
      if (!store) throw new HttpError(404, 'the Claude connector is not served by this install');
      const g = store.list(this.o.workspace).find((x) => x.id === mcon[1]);
      if (!g) throw new HttpError(404, 'no such connector');
      if (g.person !== who.name) this.mayConnect(who, roles);
      if (b.action !== 'revoke') throw new HttpError(400, 'action is revoke');
      store.revoke({ grant: g.id, profile: this.o.workspace }, who.name);
      return { revoked: g.id };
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
      // as with connections: approvers.connections, else W1; a token needs the role itself
      this.mayConnect(who, roles, 'change source tokens');
      if (!this.o.sourceTokens) throw new HttpError(409, 'source tokens are not available on this server');
      const name = stk[1]!;
      const action = str('action');
      if (action === 'revoke') {
        if (!this.o.sourceTokens.remove(name)) throw new HttpError(404, `source ${name} has no token`);
        store.audit({ actor: who.name, kind: 'source.token', data: { source: name, change: 'revoked' } });
        return { name, token: null };
      }
      if (action !== 'rotate') throw new HttpError(400, 'action: rotate or revoke');
      const pushedSrc = this.sourceTokenList().find((x) => x.name === name);
      if (!pushedSrc) throw new HttpError(404, `no alertmanager or datadog source "${name}" with receive: true in force`);
      const had = this.o.sourceTokens.list().some((x) => x.name === name);
      const token = this.o.sourceTokens.add(name, [`source:${name}`], 'dopam_');
      store.audit({ actor: who.name, kind: 'source.token', data: { source: name, change: had ? 'rotated' : 'made' } });
      // shown once: only its hash is kept
      return { name, token, path: pushedSrc.path };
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
    // a switch of an agent's Tools (agent-tools.ts), or Apply on its card in the chat (only the conversation's person,
    // signed in with a code): the Agent change through the normal config save, more access is a proposal
    // Connect a system: one save of the Credential, the reader, the ToolServer and the agents' grants (dry: only what it
    // would make); a part that needs approval makes the whole bundle one proposal
    if (p === '/api/connect') {
      const r = await this.connectSave(who, roles, b);
      if ((r as { status?: string }).status === 'proposed') res.statusCode = 202;
      return r;
    }
    if (p === '/api/connect/remove') return this.connectRemove(who, b);
    const ats = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/tools$/.exec(p);
    if (ats) {
      const chat = str('chat');
      if (chat) { this.directOnly(who); this.chatting((c) => c.get(chat, who.name, false)); }
      // a switch of the dashboard or a terminal applies at once for a person who may approve it (toolGrantsMode); a
      // chat card's Apply, a token, MCP or an agent keep the proposal path
      const num = (k: string) => (b[k] === undefined ? undefined : Number.isInteger(Number(b[k])) && Number(b[k]) >= (k === 'restore' ? 0 : 1) ? Number(b[k]) : (() => { throw new HttpError(400, `${k}: a version or proposal number`); })());
      const r = this.setAgentTool(who, ats[1]!, str('server') ?? '', str('level') ?? '', Array.isArray(b.repositories) ? (b.repositories as unknown[]).map(String) : b.repositories === null ? null : undefined, str('why'),
        { direct: !chat && this.toolDirect(who), ...(num('restore') !== undefined ? { restore: num('restore') } : {}), ...(num('replaces') !== undefined ? { replaces: num('replaces') } : {}) });
      if (chat && this.o.chat) {
        const what = `${r.server} (${r.level === 'off' ? 'off' : r.level === 'read' ? 'read' : 'read + write'}) for ${ats[1]}`;
        try { this.o.chat.post(chat, r.status === 'proposed' ? `Proposed: ${what} (#${r.id}). It is not in force: it waits for approval in the Inbox.` : `Saved: ${what}, in force now.`, { agentToolsDone: { agent: ats[1], server: r.server, level: r.level, status: r.status, ...(r.id ? { id: r.id } : {}), ...(str('card') ? { card: str('card') } : {}) } }); } catch { /* the save stands; the chat line is a courtesy */ }
      }
      if (r.status === 'proposed') res.statusCode = 202;
      return r;
    }
    // the one Agent page (agent-page.ts): its model, connections, scopes and jobs as one change set; dry: what it would do
    const asv = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/save$/.exec(p);
    if (asv) {
      const r = this.saveAgentPage(who, asv[1]!, b);
      if ((r as { status?: string }).status === 'proposed') res.statusCode = 202;
      return r;
    }
    // a repository a step needs, added to the agent's connection (SPEC §8.1): one change set, more access is a proposal
    const arp = /^\/api\/agents\/([a-z0-9][a-z0-9-]{0,62})\/repos$/.exec(p);
    if (arp) {
      const r = this.addAgentRepo(who, arp[1]!, str('via') ?? '', str('repo') ?? '', b.write === true, str('why'));
      if (r.status === 'proposed') res.statusCode = 202;
      return r;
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
        if (pr[2] === 'approve') {
          const r = this.settings().approve(Number(pr[1]), who.name, roles, str('comment'), this.soloOf(who, b), this.anyoneOf(who));
          // an access card of the chat waiting for this proposal: in force now, and the chat goes on (chat-access.ts)
          try { this.o.chatAccess?.tick(); } catch { /* the next tick tries again */ }
          return r;
        }
        if (!str('comment')) throw new HttpError(400, 'a rejection needs a comment');
        this.settings().reject(Number(pr[1]), who.name, str('comment'));
        return { id: Number(pr[1]), status: 'rejected' };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(e instanceof SoloError || (e as { code?: string }).code === 'forbidden' || /may not/.test((e as Error).message) ? 403 : 409, (e as Error).message);
      }
    }

    // the outbox: a person sends a draft (their edit of it is the final text), writes it again, goes back, keeps an edit, discards it
    const oa = /^\/api\/outbox\/(\d+)\/(send|regenerate|restore|edit|discard|reopen)$/.exec(p);
    if (oa) {
      const id = Number(oa[1]);
      // a person's reply goes out by a person's click, never by a token or an agent
      if (oa[2] === 'send') { const d = store.getOutbox(id); if (d?.kind === 'reply' && d.workspace === this.o.workspace) this.replyPerson(who); }
      try {
        // the person's own sign-in only on a person's own click (never a token, MCP or an agent); `as: dop` sends as dop
        const d = oa[2] === 'send' ? await this.outbox.send(id, who.name, typeof b.text === 'string' ? b.text : undefined, { personal: this.personSession(who), ...(b.as === 'dop' || b.as === 'me' ? { as: b.as } : {}) })
          : oa[2] === 'regenerate' ? await this.outbox.regenerate(id, who.name, str('instruction'))
            : oa[2] === 'restore' ? this.outbox.restore(id, who.name, Number(b.version))
              : oa[2] === 'edit' ? this.outbox.edit(id, who.name, typeof b.text === 'string' ? b.text : '')
                : oa[2] === 'reopen' ? this.outbox.reopen(id, who.name)
                  : this.outbox.discard(id, who.name);
        return this.outboxView(d);
      } catch (e) { throw outboxHttp(e); }
    }

    // suggested answers on a question card (ask-suggest.ts): drafted when the card shows (auto: the cached draft, or one
    // draft) or on its button; a person only, never a token or a seat; nothing is sent: the person sends with Send answers
    const qsg = /^\/api\/questions\/(\d+)\/suggest$/.exec(p);
    if (qsg) {
      this.personOnly(who);
      if (!this.o.askSuggester) throw new HttpError(404, 'Suggest answers is not set up in this install');
      try { return await this.o.askSuggester.suggestAsk(who.name, Number(qsg[1]), { auto: b.auto === true }); } catch (e) { if (e instanceof AskSuggestError) throw new HttpError(e.status, e.message); throw e; }
    }
    if (p === '/api/questions/suggest/setting') {
      this.personOnly(who);
      if (!this.o.askSuggester) throw new HttpError(404, 'Suggest answers is not set up in this install');
      if (typeof b.on !== 'boolean') throw new HttpError(400, 'on is true or false');
      try { return this.o.askSuggester.set(who.name, b.on); } catch (e) { if (e instanceof AskSuggestError) throw new HttpError(e.status, e.message); throw e; }
    }
    // the questions of tasks (SPEC §5.6.13): a person answers; each answer is saved as a fact unless unticked
    const qa = /^\/api\/questions\/(\d+)\/(answer|undo)$/.exec(p);
    if (qa) {
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not answer: questions of a task are answered by the profile's own people`);
      // answers are a person's: signed in to the dashboard or a terminal they signed in, never an API token or an agent
      if (qa[2] === 'answer' && !this.viewer(who).dashboard) throw new HttpError(403, `${who.name} may not answer: only a person signed in to the dashboard (or a terminal they signed in) sends answers; an API token or an agent cannot`);
      try {
        const id = Number(qa[1]);
        // an agent's question (ask_person): the answer is kept on the task, and dop lifts its durable facts to the service
        const lift = !!this.o.answerKnowledge && qa[2] === 'answer' && getAsk(store, id)?.kind === 'step';
        const a = qa[2] === 'answer' ? await this.answerAskAs(who.name, id, { answers: b.answers, save: b.save }) : op.undoAnswerFact(id, Number(b.fact), who.name);
        if (qa[2] === 'answer' && str('draft')) this.o.chatAnswers?.sentElsewhere(who.name, a.task, str('draft')!);
        if (qa[2] === 'answer' && b.suggestion !== undefined) this.o.askSuggester?.usedAsk(who.name, id, b.suggestion, (b.answers && typeof b.answers === 'object' ? b.answers : {}) as Record<string, unknown>);
        if (qa[2] !== 'answer') void this.kick(a.task);
        return this.askWithKnowledge(askView(a, op.knowledgeTree(), store.getTask(a.task)?.title));
      } catch (e) { if (e instanceof AskError) throw new HttpError(e.status, e.message); throw e; }
    }
    // Undo of what one answer saved as knowledge: its facts are archived; the person who answered only
    const fau = /^\/api\/knowledge\/from-answer\/(\d+)\/undo$/.exec(p);
    if (fau) {
      this.personOnlyFacts(who);
      if (!this.o.answerKnowledge) throw new HttpError(404, 'knowledge from answers is not set up in this install');
      try { return this.o.answerKnowledge.undo(who.name, Number(fau[1])); } catch (e) { if (e instanceof AnswerKnowledgeError) throw new HttpError(e.status, e.message); throw e; }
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

    // Add a source, read it again, remove it, retire or keep what it no longer says (SPEC §5.6.18): a person only
    const src = /^\/api\/knowledge\/sources(?:\/(S[a-z0-9]{4,24})\/(read|remove|gone))?$/.exec(p);
    if (src) {
      this.personOnlyFacts(who);
      const so = this.o.knowSources;
      if (!so) throw new HttpError(404, 'sources are not set up in this install');
      try {
        if (!src[1]) { const r = await so.add(who.name, b); void r.read.catch(() => undefined); return r.source; }
        if (src[2] === 'read') return await so.read(who.name, src[1]);
        if (src[2] === 'remove') return so.remove(who.name, src[1]);
        return so.gone(who.name, src[1], b);
      } catch (e) { if (e instanceof SourceError || e instanceof KnowledgeError) throw new HttpError(e.status, e.message); throw e; }
    }
    // archive, reject, edit or restore a fact, and archive or restore a node: a person of the profile only, as the review
    // questions are answered; an API token, an MCP token, a seat or an agent gets 403 (dop's own parts change facts in
    // process, never through this route)
    const fm = /^\/api\/knowledge\/facts\/\d+$/.test(p) && ['retire', 'reject', 'edit', 'restore'].includes(String(b.action));
    if (fm || p === '/api/knowledge/nodes/archive' || p === '/api/knowledge/nodes/restore') {
      const what = fm ? `${b.action === 'retire' ? 'archive' : String(b.action)} facts` : 'archive or restore nodes of the knowledge tree';
      if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not ${what}: a person of the profile does, never an MCP token, an agent or the Hyperhands service`);
      if (!this.o.noAuth && !this.viewer(who).dashboard) throw new HttpError(403, `${who.name} may not ${what}: a person signed in to the dashboard does, not an API token`);
    }
    if (p === '/api/knowledge/nodes/archive' || p === '/api/knowledge/nodes/restore') {
      const na = this.kv().nodeArchiver(this.o.settings ? () => this.settings() : undefined);
      try {
        if (p.endsWith('/restore')) { if (!Number.isInteger(b.archive)) throw new HttpError(400, 'archive: the number of the archive'); return na.restore(who.name, b.archive as number); }
        if (!str('node')) throw new HttpError(400, 'node: the id of the node (service:billing, org:platform)');
        return na.archive(who.name, str('node')!, str('why'));
      } catch (e) { if (e instanceof KnowledgeError) throw new HttpError(e.status, e.message); if (e instanceof HttpError) throw e; throw new HttpError(422, (e as Error).message); }
    }
    // Confirm all on a node and its Undo (SPEC §5.6.16): a person in the dashboard only, as Accept all
    const brc = /^\/api\/knowledge\/branch\/(confirm|undo)$/.exec(p);
    if (brc) {
      this.personOnlyFacts(who);
      if (!this.o.branch) throw new HttpError(404, 'confirm all on a node is not set up in this install');
      try { return brc[1] === 'confirm' ? this.o.branch.confirm(who.name, b) : this.o.branch.undo(who.name, str('batch') ?? ''); } catch (e) { if (e instanceof BranchError || e instanceof KnowledgeError) throw new HttpError(e.status, e.message); throw e; }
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
    // the service of a task (the task page's picker, or dop's suggestion with one click): a person only, as answering;
    // an API token, MCP or an agent sets it only with the explicit field when it creates the task, never from text
    const tsv = /^\/api\/tasks\/([^/]+)\/service$/.exec(p);
    if (tsv) {
      const key = taskKeyIn(tsv[1]!);
      if (!key) throw new HttpError(404, 'not found');
      if (isSeat(who.name) || who.roles.some(isSeat) || (!this.o.noAuth && !this.viewer(who).dashboard) || who.via === 'oauth') throw new HttpError(403, `${who.name} may not change the service of a task: a person signed in to the dashboard does (an API token or MCP gives it only when it creates the task)`);
      this.task(key);
      const service = b.service === null || b.service === undefined || b.service === '' ? null : typeof b.service === 'string' ? b.service.trim() : undefined;
      if (service === undefined) throw new HttpError(400, 'service: a service name, or null for none');
      const k = this.kv();
      const sug = b.suggestion === true ? (await this.knowing(() => k.taskService(key))).suggestion : undefined;
      if (b.suggestion === true && (!sug || sug.service !== service)) throw new HttpError(409, 'dop suggests something else for this task now: look again');
      const r = await this.knowing(() => k.setTaskService(who.name, key, service, { via: sug ? 'suggestion' : 'dashboard' }));
      const ran = store.auditOf(['step.context'], { task: key }).length > 0;
      return { ...r, task: key, note: ran ? 'steps that ran keep what they were given; the next steps get this service\'s knowledge' : 'the steps get this service\'s knowledge' };
    }
    // knowledge bases in git: read one now; a person places a file that waits (docs/knowledge-repos.md)
    if (p === '/api/knowledge/kb/read') {
      const kb = this.kbOf();
      const run = this.knowing(() => kb.readNow(who.name, String(b.source ?? '')));
      // a large knowledge base is read in the background: its card says when it is done
      const quick = await Promise.race([run, new Promise<undefined>((r) => { setTimeout(() => r(undefined), 20_000).unref?.(); })]);
      if (!quick) { run.catch(() => undefined); return { running: true, source: String(b.source ?? '') }; }
      // counts only: the paths are on the card, as this person may see them
      return { source: String(b.source ?? ''), ok: quick.ok, ...(quick.commit ? { commit: quick.commit } : {}), read: quick.read, files: quick.files, chunks: quick.chunks, removed: quick.removed,
        renamed: quick.renamed.length, flagged: quick.flagged.length, links: { resolved: quick.linksResolved, open: quick.linksOpen }, errors: quick.errors.length };
    }
    if (p === '/api/knowledge/kb/place') return this.knowing(() => this.kbOf().place(who.name, b, { internal: this.readsInternal(who) }));
    if (p.startsWith('/api/knowledge/')) return this.knowing(() => this.knowledgePost(p, b, who.name));
    if (p === '/api/kill') {
      const key = `workspace:${this.o.workspace}`;
      if (b.on === true) {
        const reason = str('reason');
        if (!reason) throw new HttpError(400, 'the kill switch needs a reason');
        await this.killOn(who.name, reason);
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

  /** The kill switch on: the dashboard's button and the voice tool kill_switch_on, the same steps. */
  private async killOn(by: string, reason: string, data: Record<string, unknown> = {}): Promise<void> {
    const { store, operator: op } = this.o;
    const key = `workspace:${this.o.workspace}`;
    store.addDeny(key, `${reason} (${by})`);
    store.audit({ actor: by, kind: 'kill.on', data: { workspace: this.o.workspace, reason, ...data } });
    // running steps stop now; new commands and mints are refused by the deny list
    for (const t of store.listTasks({ workspace: this.o.workspace, states: ['Executing', 'Verifying'] })) await op.stop(t.key, by, `kill switch: ${reason}`);
    // and what a waiting task still holds (minted for an earlier step): nothing stays valid until it expires
    const revoked = await op.revokeAll(by, `kill switch: ${reason}`);
    if (revoked) store.audit({ actor: by, kind: 'kill.revoked', data: { workspace: this.o.workspace, leases: revoked } });
  }

  private linkMover?: LinkMove;
  private linkMove(): LinkMove {
    return this.linkMover ??= new LinkMove({ store: this.o.store, workspace: this.o.workspace, settings: () => this.settings(), ...(this.o.connections ? { connections: this.o.connections } : {}), links: this.o.links! });
  }

  /**
   * My sign-ins → My laptop (dop link, SPEC §9.1.9), the person's own and signed in (never a token, MCP or agent):
   * POST /api/me/link/move {credential, confirm} moves a personal stored sign-in to their link; POST
   * /api/me/link/delegations {credential, to, hours, why?} lets colleagues' tasks use one for a while (policy on);
   * POST /api/me/link/delegations/<id>/revoke ends one (its owner, or an admin who manages people).
   */
  private async linkMine(req: http.IncomingMessage, method: string, p: string, who: Who, roles: string[]): Promise<unknown> {
    if (!this.o.links) throw new HttpError(404, 'this dop has no links');
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    if (!this.personSession(who)) throw new HttpError(403, `${who.name} may not change dop link settings: only the person, signed in`);
    const b = await this.body(req);
    const wrap = <T>(f: () => T): T => {
      try { return f(); } catch (e) { if (e instanceof LinkError || e instanceof LinkMoveError) throw new HttpError(e.status, e.message); throw e; }
    };
    if (p === '/api/me/link/move') {
      return wrap(() => this.linkMove().move(who.name, typeof b.credential === 'string' ? b.credential : '', typeof b.confirm === 'string' ? b.confirm : ''));
    }
    if (p === '/api/me/link/delegations') {
      const dir = this.o.users as Partial<Pick<People, 'get'>> | undefined;
      const known = typeof dir?.get === 'function' ? (n: string) => !!dir.get!(n) : undefined;
      return wrap(() => this.o.links!.delegate(who.name, { credential: typeof b.credential === 'string' ? b.credential : '', to: Array.isArray(b.to) ? b.to.map(String) : typeof b.to === 'string' ? b.to.split(',') : [], hours: Number(b.hours), ...(typeof b.why === 'string' ? { why: b.why } : {}) }, known));
    }
    const rv = /^\/api\/me\/link\/delegations\/(ld_[A-Za-z0-9_-]{1,40})\/revoke$/.exec(p);
    if (rv) {
      const admin = this.mayManagePeople(who, roles) === true;
      const done = wrap(() => this.o.links!.revoke(rv[1]!, who.name, admin));
      if (!done) throw new HttpError(409, 'no open delegation with that id');
      return { id: rv[1], revoked: true };
    }
    throw new HttpError(404, 'no such call');
  }

  /** A person's own session (the dashboard, or a terminal they signed in): never an API token, MCP, a seat or an agent. */
  private personSession(who: Who): boolean {
    if (isSeat(who.name) || who.roles.some(isSeat) || who.via === 'oauth' || who.via === 'bearer') return false;
    return !!this.o.noAuth || this.viewer(who).dashboard;
  }

  /**
   * My sign-ins (person-signins.ts): GET lists this person's own; POST …/<service>/start gives the provider's consent
   * address; POST …/<service>/remove revokes and deletes. A person only: 403 for tokens, MCP and agents.
   */
  private async signinsApi(req: http.IncomingMessage, method: string, p: string, who: Who, roles: string[]): Promise<unknown> {
    if (!this.personSession(who)) throw new HttpError(403, `${who.name} may not use My sign-ins: a person signed in to the dashboard connects their own Jira and Slack, never an API token, MCP or an agent`);
    const si = this.o.signins;
    if (!si) throw new HttpError(404, 'My sign-ins are not on in this server');
    const base = this.oauthIssuer(req);
    let canSetUp = false;
    try { this.o.connections?.mayChange(who.name, who.roles, this.callerKind(who)); canSetUp = !!this.o.connections; } catch { canSetUp = false; }
    if (p === '/api/me/signins') {
      if (method !== 'GET') throw new HttpError(405, 'GET', { Allow: 'GET' });
      return { signins: si.list(who.name), callbacks: { jira: `${base}${callbackPath('jira')}`, slack: `${base}${callbackPath('slack')}` }, apps: { jira: { provider: APP_PROVIDERS.jira, title: APP_TITLES.jira }, slack: { provider: APP_PROVIDERS.slack, title: APP_TITLES.slack } }, canSetUp };
    }
    const m = /^\/api\/me\/signins\/(jira|slack)\/(start|remove)$/.exec(p);
    if (!m) throw new HttpError(404, 'not found');
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    const service = m[1] as SigninService;
    try {
      if (m[2] === 'start') return si.start(who.name, service, `${base}${callbackPath(service)}`);
      return await si.remove(who.name, service);
    } catch (e) {
      if (e instanceof SigninError) throw new HttpError(409, e.message);
      throw e;
    }
  }

  /**
   * The provider sends the person's browser back here (`/signin-callback/<service>`, no sign-in: the cookie is
   * SameSite=Strict and does not come along on a redirect from another site). The one-time state says whose it is; the
   * page then opens My sign-ins with what came of it.
   */
  private signinCallback(res: http.ServerResponse, url: URL): void {
    const service = url.pathname.endsWith('/slack') ? 'slack' : 'jira';
    const state = url.searchParams.get('state') ?? '';
    const x = this.group.list.find((s) => s.o.signins?.owns(state));
    const go = (ws: string, q: Record<string, string>) => { res.writeHead(302, { Location: `/w/${ws}/#connections/mine?${new URLSearchParams(q)}` }); res.end(); };
    if (!x?.o.signins) { go(this.o.workspace, { signin: service, error: 'this sign-in link is unknown or older than ten minutes: start Connect again' }); return; }
    const si = x.o.signins;
    si.callback(service, state, url.searchParams.get('code') ?? undefined, url.searchParams.get('error') ?? undefined)
      .then(() => go(x.o.workspace, { signin: service, connected: '1' }), (e: unknown) => go(x.o.workspace, { signin: service, error: (e as Error).message.slice(0, 200) }))
      .catch(() => { if (!res.headersSent) { res.writeHead(500); res.end(); } });
  }

  /** Only a person signed in to the dashboard (or a terminal they signed in) writes and sends a reply. */
  private replyPerson(who: Who): void {
    if (isSeat(who.name) || who.roles.some(isSeat) || who.via === 'oauth' || (!this.o.noAuth && !this.viewer(who).dashboard)) {
      throw new HttpError(403, `${who.name} may not reply on a task: a person signed in to the dashboard writes and sends it, never an API token, MCP or an agent`);
    }
  }

  /** Where a reply on the task can go: a comment on its ticket (Jira, Gitea, Linear), its Slack thread. */
  private replyTargets(key: string): { id: 'ticket' | 'slack'; label: string; target: string; where: OutboxWhere; blocked?: string }[] {
    const { store } = this.o;
    const out: { id: 'ticket' | 'slack'; label: string; target: string; where: OutboxWhere; blocked?: string }[] = [];
    const origin = store.auditOf(['ticket'], { task: key }).at(-1)?.actor;
    const tracker = origin ? (this.o.trackers?.() ?? []).find((x) => x.source === origin) : undefined;
    if (tracker) {
      const where: OutboxWhere = { via: 'comment', source: tracker.source, label: key };
      const blocked = this.outbox.blockedWhy({ where } as OutboxDraft);
      out.push({ id: 'ticket', label: `${tracker.name} comment on ${key}`, target: tracker.name.toLowerCase(), where, ...(blocked ? { blocked } : {}) });
    }
    const slack = this.o.slackThreads?.();
    if (slack?.covers(key) && this.outbox.has('slack-thread')) {
      const blocked = slack.blocked(key);
      out.push({ id: 'slack', label: `the Slack thread of ${key}`, target: 'slack', where: { via: 'slack-thread', label: `the Slack thread of ${key}` }, ...(blocked ? { blocked } : {}) });
    }
    return out;
  }

  /** The Reply box: the person's text as a draft to the chosen place, theirs to send (it never goes out by itself). */
  private async replyDraft(who: Who, key: string, target: string, raw: string) {
    this.replyPerson(who);
    const t = this.task(key);
    const text = raw.trim();
    if (!text) throw new HttpError(400, 'text: the reply');
    if (text.length > 4000) throw new HttpError(400, 'at most 4000 characters');
    const to = this.replyTargets(key).find((x) => x.id === target);
    if (!to) throw new HttpError(400, `target: ${this.replyTargets(key).map((x) => x.id).join(' or ') || 'this task has no ticket and no Slack thread to reply to'}`);
    const body = makeRedactor()(text);
    // the same text from the same person to the same place within ten minutes is one draft (a double click, a retry)
    const h = createHash('sha256').update(`${who.name}\0${to.id}\0${body}\0${Math.floor(this.now() / 600_000)}`).digest('hex').slice(0, 16);
    const once = `${to.id === 'slack' ? 'slack:' : ''}${key}:reply:${h}`;
    try {
      const { draft } = await this.outbox.queue({ workspace: this.o.workspace, once, target: to.target, where: to.where, kind: 'reply', task: key, facts: { ...(t.title ? { ticket: t.title } : {}) }, author: who.name, text: body });
      return this.outboxView(draft);
    } catch (e) { throw outboxHttp(e); }
  }

  /** An answer to what dop asked the requester (Clarifying), as the dashboard's form and the voice tool give it. */
  private answerTask(who: Who, key: string, raw: string, suggestion?: unknown, via = 'dashboard', open?: { choice: OpenChoice; questions: string[]; known: string }): { task: string; id: string; note: string } {
    this.personOnly(who);
    const t = this.task(key);
    const text = raw.trim();
    if (!text) throw new HttpError(400, 'text: the answer');
    if (text.length > 4000) throw new HttpError(400, 'at most 4000 characters');
    // Waiting: the question went unanswered past its expiry and the task paused (SPEC §7.4); the answer resumes it
    if (t.state !== 'Clarifying' && t.state !== 'Waiting') throw new HttpError(409, `${key} is ${t.state}: it asks nothing now`);
    const red = makeRedactor();
    const asked = askedOf(this.o.store, key);
    const id = `dash-${createHash('sha256').update(`${key}\0${text}\0${this.now()}\0${Math.random()}`).digest('hex').slice(0, 12)}`;
    this.o.store.audit({ task: key, actor: who.name, kind: 'ticket.comment', data: { id, author: who.name, at: this.now(), text: red(text).slice(0, 4000), via } });
    // questions sent open (SPEC §5.6.20): the triage reads what the person chose for them (operator.ts openAnswers)
    if (open?.questions.length) this.o.store.audit({ task: key, actor: who.name, kind: 'answer.open', data: { comment: id, asked: asked?.at ?? null, open: open.choice, questions: open.questions.map((q) => red(q).slice(0, 500)), via } });
    // the answer came from Suggest answers: unchanged or edited (for learning what helps; never the text)
    this.o.askSuggester?.used(who.name, key, suggestion, text);
    // durable facts from the answer (knowledge-answers.ts): read in the background, saved as the person's on the service;
    // only what the person wrote, never the line of an open one
    const known = open ? open.known : text;
    if (known.trim()) void this.o.answerKnowledge?.read(who.name, { task: key, kind: 'clarify', ref: id, questions: asked?.questions ?? [], answers: [red(known)] });
    void this.kick(key);
    const n = open?.questions.length ?? 0;
    return { task: key, id, note: n ? `written on the task; dop reads it and goes on (${n} open: ${open!.choice === 'decide' ? 'dop decides and states its assumption on the task' : 'asked again later'})` : 'written on the task; dop reads it and goes on' };
  }

  /**
   * A person answers an ask of a task's step (or Before I start, Ask a person): facts saved, the waiting step woken. An
   * agent's question (ask_person): the answer is kept on the task, and dop lifts its durable facts to the service.
   */
  private async answerAskAs(by: string, id: number, body: { answers?: unknown; save?: unknown }) {
    const op = this.o.operator;
    const lift = !!this.o.answerKnowledge && getAsk(this.o.store, id)?.kind === 'step';
    const a = await op.answer(id, by, { answers: body.answers, save: body.save, ...(lift ? { scratch: true } : {}) });
    const given = (a.answers ?? []).filter((x) => !isOpenAnswer(x.text));
    if (lift && a.status === 'answered' && given.length) void this.o.answerKnowledge!.read(by, { task: a.task, kind: 'ask', ref: String(a.id), questions: given.map((x) => a.questions.find((q) => q.id === x.q)?.text ?? x.q), answers: given.map((x) => x.text) });
    void this.kick(a.task);
    return a;
  }

  /**
   * The one answer path for whatever dop asks a person on a task now (SPEC §5.6.20, task-questions.ts): a Clarifying
   * task gets the answer as a ticket comment, a waiting step its ask answered. The task page, the chat's answer card
   * and MCP answer_question come here. `expect`: the question the answer was made for; another one now is a 409.
   */
  async answerQuestions(who: Who, key: string, given: { text?: string; answers?: string[]; open?: OpenChoice; suggestion?: unknown }, via: string, expect?: Pick<AnswerCard, 'kind' | 'ask'> & { asked?: number }): Promise<{ task: string; kind: TaskQuestions['kind']; step?: string; note: string; open: number }> {
    this.personOnly(who);
    const t = this.task(key);
    const q = questionsNow(this.o.store, this.o.workspace, t.key);
    if (!q) throw new HttpError(409, `${t.key} is ${t.state}: it asks nothing now`);
    if (expect && !sameQuestion(q, { kind: expect.kind, ...(expect.ask ? { ask: expect.ask } : {}), at: expect.asked ?? q.at })) throw new HttpError(409, `${t.key} asks something else now: draft the answer again`);
    const n = q.questions.length;
    // one answer per question (a list, or a text numbered 1. … 3. … with gaps): the empty ones are open. A text that is
    // not numbered that way answers the questions together, as before (nothing is open then)
    const listed = given.answers ?? (given.text !== undefined ? partialAnswers(given.text, n) ?? undefined : undefined);
    if (listed && listed.length > n) throw new HttpError(400, `${listed.length} answers for ${n} question(s): one per question, in their order`);
    const choice = given.open ?? 'decide';
    const answers = listed ? Array.from({ length: n }, (_, i) => (isOpenAnswer(listed[i]) ? '' : String(listed[i]).trim())) : splitAnswers(given.text ?? '', n);
    if (listed && !answers.some(Boolean) && choice === 'later') throw new HttpError(400, 'nothing to send: write an answer, or let dop decide the open ones');
    if (q.kind === 'clarify') {
      if (!listed) {
        const r = this.answerTask(who, t.key, given.text ?? joinAnswers(answers), given.suggestion, via);
        return { task: t.key, kind: q.kind, note: r.note, open: 0 };
      }
      const c = composeAnswers(q.questions.map((x) => x.text), answers, choice);
      const known = n === 1 ? answers[0]! : answers.map((x, i) => (x ? `${i + 1}. ${x}` : '')).filter(Boolean).join('\n');
      const r = this.answerTask(who, t.key, c.text, given.suggestion, via, { choice, questions: c.open, known });
      return { task: t.key, kind: q.kind, note: r.note, open: c.open.length };
    }
    // a step's ask: the open ones get the line of the choice as their answer (never saved as a fact), so the step's
    // agent decides them and says so in its result, or asks them again when it needs them
    const byId: Record<string, string> = {};
    const save: Record<string, boolean> = {};
    let open = 0;
    q.questions.forEach((x, i) => {
      if (answers[i]) byId[x.id] = answers[i]!;
      else if (listed) { byId[x.id] = OPEN_TEXT[choice]; save[x.id] = false; open++; }
    });
    try { await this.answerAskAs(who.name, q.ask!, { answers: byId, save }); } catch (e) { if (e instanceof AskError) throw new HttpError(e.status, e.message); throw e; }
    return { task: t.key, kind: q.kind, ...(q.step ? { step: q.step } : {}), note: `answered; ${q.step ? `step ${q.step}` : 'the task'} goes on${open ? ` (${open} open: ${choice === 'decide' ? 'dop decides and says what it assumed' : 'asked again later'})` : ''}`, open };
  }

  /** What happens to the open questions of an answer: `decide` (the default) or `later`; anything else is a 400. */
  private openOf(v: unknown): OpenChoice {
    try { return openChoiceOf(v); } catch (e) { throw new HttpError(400, (e as Error).message); }
  }

  // ---------------------------------------------------------------- decisions (SPEC §5.15)
  /** Who looks at decisions: a person in the dashboard (a session) answers; an API token (a script) only reads. */
  private viewer(who: Who): { by: string; roles: string[]; dashboard: boolean } {
    // a terminal a person signed in (dop login) is that person, as the dashboard is
    // and the Claude connector of a person (OAuth, after their code): it only reaches the voice tools (voice.ts)
    return { by: who.name, roles: [who.name, ...who.roles], dashboard: who.via === 'cookie' || who.via === 'device' || who.via === 'oauth' };
  }

  // ---------------------------------------------------------------- the DOP Cluster Agent (cluster-hub.ts, SPEC §5.10.16)
  private hub(): ClusterHub {
    if (!this.o.clusters) throw new HttpError(404, 'other clusters are not set up on this server (DOP_CLUSTER_AGENTS=off)');
    return this.o.clusters;
  }

  private clustering<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof ClusterError ? new HttpError(e.status, e.message, {}, e.code ? { code: e.code } : {}) : e; }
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

  // ---------------------------------------------------------------- dop link (link-hub.ts, SPEC §9.1.9)
  private async linkApi(req: http.IncomingMessage, res: http.ServerResponse, method: string, call: 'hello' | 'poll' | 'report' | 'bye', who: Who): Promise<unknown> {
    const hub = this.o.links;
    if (!hub) throw new HttpError(404, 'dop link is not on in this dop');
    if (method !== 'POST') throw new HttpError(405, 'POST', { Allow: 'POST' });
    // a person's own terminal (dop login): never an API token, an MCP token, a seat or the dashboard
    if (who.via !== 'device' || !who.device) throw new HttpError(403, 'dop link runs in a terminal signed in as you (dop login): not with an API or MCP token, not from the dashboard');
    if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} is a seat: a link belongs to a person`);
    const raw = await this.raw(req, call === 'report' ? 1024 * 1024 : 256 * 1024);
    const b = raw.length ? this.json(raw) : {};
    const me = { person: who.name, session: who.device };
    const wrap = <T>(f: () => T): T => { try { return f(); } catch (e) { if (e instanceof LinkError) throw new HttpError(e.status, e.message, {}, { code: e.code }); throw e; } };
    if (call === 'hello') {
      const device = this.o.devices?.sessions(who.name).find((x) => x.id === who.device)?.device ?? 'terminal';
      return wrap(() => hub.hello({ ...me, device }, b));
    }
    const l = wrap(() => hub.verify(call, me, req.headers, raw));
    if (call === 'report') return wrap(() => hub.report(l, b));
    if (call === 'bye') return wrap(() => hub.bye(l, b));
    // the long poll: a connection that closes before the answer is the laptop gone (Ctrl+C, the terminal closed)
    const ac = new AbortController();
    const gone = () => { if (!res.writableFinished) ac.abort(); };
    res.on('close', gone);
    // dop stops: not the laptop gone; the registry stays as it was, so the next dop shows the link reconnecting
    const stop = () => hub.close();
    this.closing.signal.addEventListener('abort', stop);
    try { return await hub.poll(l, ac.signal); } finally { res.off('close', gone); this.closing.signal.removeEventListener('abort', stop); }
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
      if (p === '/api/discover') return wrap(() => d.view(who.name));
      if (p === '/api/discover/memory') return wrap(() => d.memoryPreview(who.name));
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req, p === '/api/discover/upload' ? 4 * 1024 * 1024 : 1024 * 1024);
    // a scan sent from the person's own machine (dop discover --send, or its JSON dropped on the page): names only
    if (p === '/api/discover/upload') return wrap(async () => d.upload(who.name, roles, b));
    if (p === '/api/discover/forget') return wrap(async () => d.forget(who.name));
    if (p === '/api/discover/seen') return wrap(() => d.markSeen(who.name));
    if (p === '/api/discover/propose') return wrap(() => d.propose(who.name, roles, b.picks, typeof b.why === 'string' && b.why.trim() ? b.why.trim().slice(0, 300) : undefined));
    if (p === '/api/discover/memory/import') return wrap(() => d.memoryImport(who.name, roles, b.items));
    throw new HttpError(404, 'not found');
  }

  /**
   * /api/cli-creds (docs/cli-credentials.md): GET the findings, their cards and decisions; GET /states where each
   * credential's value comes from; GET /reach?credential= what a git credential reaches (read-only calls). Every
   * change (connect, not now, never, undo, a copy, write per repository, scan again) is a person signed in with a code
   * only: never an API token, MCP or an agent (directOnly).
   */
  private async cliCredsApi(req: http.IncomingMessage, method: string, p: string, who: Who, roles: string[]): Promise<unknown> {
    const c = this.o.cliCreds;
    if (!c) throw new HttpError(404, 'credentials from local CLIs are not in this install');
    if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not see the sign-ins of a person's machine: only the profile's own people`);
    const wrap = async <T>(f: () => T | Promise<T>): Promise<T> => {
      try { return await f(); } catch (e) {
        if (e instanceof CliCredsError) throw new HttpError(e.status, e.message);
        if (e instanceof HttpError) throw e;
        if (e instanceof SeatError) throw new HttpError(403, e.message);
        throw new HttpError(409, (e as Error).message);
      }
    };
    const url = new URL(req.url ?? '/', 'http://x');
    if (method === 'GET') {
      if (p === '/api/cli-creds') return wrap(async () => { await c.fresh(url.searchParams.get('fresh') === '1'); return c.view({ canConnect: this.directPerson(who) }); });
      if (p === '/api/cli-creds/states') return wrap(() => c.states());
      if (p === '/api/cli-creds/reach') {
        const name = url.searchParams.get('credential') ?? '';
        this.directOnly(who);
        return wrap(() => c.reach(who.name, name, url.searchParams.get('fresh') === '1'));
      }
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    this.directOnly(who);
    const b = await this.body(req, 512 * 1024);
    const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '');
    if (p === '/api/cli-creds/scan') return wrap(async () => { await c.scan(true, who.name); return c.view({ canConnect: true }); });
    if (p === '/api/cli-creds/connect') return wrap(() => c.connect(who.name, roles, b.ids, b.copy));
    if (p === '/api/cli-creds/dismiss') return wrap(() => c.dismiss(who.name, roles, b.ids, b.how));
    if (p === '/api/cli-creds/undo') return wrap(() => c.undo(who.name, roles, b.ids));
    if (p === '/api/cli-creds/copy') return wrap(() => c.copy(who.name, roles, str('credential')));
    if (p === '/api/cli-creds/write') return wrap(() => c.setWrite(who.name, roles, str('credential'), b.repos));
    // dop connect, in the person's own terminal: "Store a copy in dop" (the values they read there, as themselves)
    if (p === '/api/cli-creds/upload') return wrap(() => c.upload(who.name, roles, b.items, b.values));
    if (p === '/api/cli-creds/verify') return wrap(async () => ({ stale: await c.verify(true) }));
    throw new HttpError(404, 'not found');
  }

  private credsCtx() { return { workspace: this.o.workspace, settings: () => this.o.settings!, store: this.o.store }; }

  /** Is the password of the credentials file coming over loopback or TLS? A plain-HTTP address of the network is refused. */
  private safeTransport(req: http.IncomingMessage): boolean {
    if ((req.socket as { encrypted?: boolean }).encrypted) return true;
    if (String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim() === 'https') return true;
    const host = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  }

  /**
   * /api/creds-file (the encrypted credentials file), /api/local-folders and /api/whole-home (a native dop). GET: any
   * caller of the profile but a seat (names only). Unlock, the idle setting, a folder's read-write tick and the
   * whole-home confirmation (opt-in) and its Got it: a person signed in with a one-time code only (never an API token, MCP or an agent);
   * Lock now: anyone signed in (locking is always safe).
   */
  private async nativeApi(req: http.IncomingMessage, method: string, p: string, who: Who, roles: string[]): Promise<unknown> {
    if (isSeat(who.name) || who.roles.some(isSeat)) throw new HttpError(403, `${who.name} may not see this: only the profile's own people`);
    const wrap = async <T>(f: () => T | Promise<T>): Promise<T> => {
      try { return await f(); } catch (e) {
        if (e instanceof CredsFileLockedError) throw new HttpError(e.status, e.message, e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {});
        if (e instanceof LocalFoldersError || e instanceof WholeHomeError) throw new HttpError(e.status, e.message);
        if (e instanceof SeatError) throw new HttpError(403, e.message);
        throw e;
      }
    };
    if (p.startsWith('/api/creds-file')) {
      const c = this.o.credsFile;
      if (!c) throw new HttpError(404, 'no credentials file in this install (dop local up --creds-file <file>)');
      if (method === 'GET' && p === '/api/creds-file') return c.view(this.credsCtx());
      if (method !== 'POST') throw new HttpError(405, 'GET or POST');
      if (p === '/api/creds-file/lock') return c.lock(who.name, 'Lock now', this.credsCtx());
      this.directOnly(who);
      const b = await this.body(req, 8 * 1024);
      if (p === '/api/creds-file/unlock') {
        if (!this.safeTransport(req)) throw new HttpError(403, 'the password of the credentials file is only taken over https or on this machine (127.0.0.1): put dop behind TLS');
        return wrap(() => c.unlock(who.name, roles, b.password, this.credsCtx()));
      }
      if (p === '/api/creds-file/settings') return wrap(() => c.setIdle(who.name, roles, b.idleMinutes, this.credsCtx()));
      throw new HttpError(404, 'not found');
    }
    const n = this.o.native;
    if (!n) throw new HttpError(404, 'this dop is not native (dop local up --native)');
    if (p === '/api/local-folders') {
      if (method === 'GET') return n.folders.view();
      if (method !== 'POST') throw new HttpError(405, 'GET or POST');
      this.directOnly(who);
      const b = await this.body(req, 8 * 1024);
      return wrap(() => n.folders.setRw(who.name, b.path, b.rw, (kind, data) => this.o.store.audit({ actor: who.name, kind, data: { workspace: this.o.workspace, ...data } })));
    }
    const g = n.wholeHome;
    if (!g) throw new HttpError(404, 'the whole home is not on (dop local up --native --whole-home)');
    if (method === 'GET' && p === '/api/whole-home') return g.view();
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    this.directOnly(who);
    const b = await this.body(req, 8 * 1024);
    if (p === '/api/whole-home/scan') return wrap(async () => { await g.refresh(); return g.view(); });
    if (p === '/api/whole-home/confirm') return wrap(() => g.confirm(who.name, roles, b.typed, b.hash, this.o.store, this.o.workspace));
    if (p === '/api/whole-home/seen') return wrap(() => g.seen(who.name, roles, b.hash, this.o.store, this.o.workspace));
    throw new HttpError(404, 'not found');
  }

  // ---------------------------------------------------------------- a person's own: preferences, profile export and import
  private mayPrefs(who: Who): boolean { try { this.person(who, 'keep preferences'); return true; } catch { return false; } }

  /** A person of this profile: signed in to the dashboard (with a code, or without sign-in on localhost) or a terminal; never a token or a seat. */
  /**
   * An API token, or a dashboard session opened with one: changing connections needs one of the approver roles on the
   * token itself (connection-service.ts). A person signed in with a code, or their terminal, is not a token.
   */
  private callerKind(who: Who): { token?: boolean } {
    if (this.o.noAuth) return {};
    return who.via === 'bearer' || who.via === 'oauth' || (who.via === 'cookie' && !who.code) ? { token: true } : {};
  }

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

  /**
   * Knowledge export and import: like profile export, a person of the profile (dashboard with a code, or a terminal
   * signed in as them), never an API token, an MCP token or a seat. The file has no secret (the guard masks them), so
   * no fresh code is asked; opening an encrypted upload counts against the same ten tries in ten minutes.
   */
  private async knowledgeTransferApi(req: http.IncomingMessage, method: string, p: string, who: Who): Promise<unknown> {
    const kt = this.kv().transfer();
    const tr = async <T>(f: () => T | Promise<T>): Promise<T> => {
      try { return await f(); } catch (e) {
        if (e instanceof KnowledgeTransferError || e instanceof KnowledgeError) throw new HttpError(e.status as 400, e.message);
        // the document import's own refusals (the model cannot read now, a map to no node) carry their status
        const st = (e as { status?: unknown }).status;
        if (!(e instanceof ClaudeNotConnectedError) && e instanceof Error && (st === 400 || st === 409)) throw new HttpError(st, e.message);
        throw e;
      }
    };
    if (method === 'GET') {
      if (p !== '/api/knowledge/imports') throw new HttpError(404, 'not found');
      this.person(who, 'see knowledge imports');
      // maxBytes: the largest file an import takes, said on the page before the upload
      return { imports: kt.list(), maxBytes: IMPORT_FILE_BYTES };
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    // an import carries the file (base64): up to IMPORT_FILE_BYTES, read as it comes and cut off past the limit
    const importing = p === '/api/knowledge/import/plan' || p === '/api/knowledge/import';
    let b: Record<string, unknown>;
    try { b = await this.body(req, importing ? IMPORT_BODY_BYTES : 12 * 1024 * 1024); } catch (e) {
      if (e instanceof HttpError && e.status === 413 && importing) throw new HttpError(413, `the upload is larger than an import takes: files up to ${IMPORT_FILE_BYTES / 1024 / 1024} MB`, undefined, { maxBytes: IMPORT_FILE_BYTES });
      throw e;
    }
    const str = (k: string) => (typeof b[k] === 'string' && (b[k] as string).trim() ? (b[k] as string).trim() : undefined);
    if (p === '/api/knowledge/export') {
      this.person(who, 'export knowledge');
      const r = await tr(() => kt.exportFile({ by: who.name, ...(str('node') ? { node: str('node')! } : {}), history: b.history === true, ...(b.format === 'md' || b.format === 'json' ? { format: b.format } : b.format !== undefined ? { format: String(b.format) as 'json' } : {}),
        ...(typeof b.passphrase === 'string' && b.passphrase ? { passphrase: b.passphrase } : {}), ...(str('recipient') ? { recipient: str('recipient')! } : {}), ...(b.layout === 'files' ? { layout: 'files' as const } : {}),
        via: who.via === 'device' ? `device ${who.device}` : 'dashboard' }));
      const { file, ...rest } = r;
      return { ...rest, file: file.toString('base64') };
    }
    const undo = /^\/api\/knowledge\/imports\/(I\d{1,9})\/undo$/.exec(p);
    if (undo) { this.person(who, 'undo a knowledge import'); return tr(() => kt.undo(undo[1]!, who.name)); }
    if (p === '/api/knowledge/import/plan' || p === '/api/knowledge/import') {
      this.person(who, 'import knowledge');
      if (typeof b.file === 'string' && (b.passphrase || b.identity)) {
        const now = this.now();
        const tries = (this.decryptTries.get(who.name) ?? []).filter((x) => x > now - 10 * 60_000);
        if (tries.length >= 10) throw new HttpError(429, 'too many tries to open encrypted files; wait ten minutes');
        this.decryptTries.set(who.name, [...tries, now]);
      }
      const map = b.map && typeof b.map === 'object' && !Array.isArray(b.map) ? Object.fromEntries(Object.entries(b.map as Record<string, unknown>).filter(([, v]) => typeof v === 'string').slice(0, 2000)) as Record<string, string> : undefined;
      const include = Array.isArray(b.include) ? b.include.filter((x): x is string => typeof x === 'string').slice(0, 20_000) : undefined;
      const o = { keepStatus: b.keepStatus === true, ...(map ? { map } : {}), ...(include ? { include } : {}) };
      const read = await tr(() => kt.readAny(b));
      if (read.kind === 'documents') {
        // a person's own Markdown or text (knowledge-doc-import.ts): folders as nodes or one node, read by the model on asking
        const parts = b.parts && typeof b.parts === 'object' && !Array.isArray(b.parts) ? Object.fromEntries(Object.entries(b.parts as Record<string, unknown>).slice(0, 500).filter(([, v]) => v && typeof v === 'object').map(([k, v]) => {
          const e = v as Record<string, unknown>;
          return [k.slice(0, 200), { ...(typeof e.title === 'string' ? { title: e.title.slice(0, 200) } : {}), ...(typeof e.kind === 'string' && PART_KINDS.includes(e.kind as PartKind) ? { kind: e.kind as PartKind } : {}),
            ...(typeof e.parent === 'string' && e.parent ? { parent: e.parent } : {}), ...(typeof e.to === 'string' && e.to ? { to: e.to } : {}), ...(e.skip === true ? { skip: true } : {}) }];
        })) : undefined;
        const d = { layout: b.layout === 'one' ? 'one' as const : 'folders' as const, ...(str('root') ? { root: str('root')! } : {}), ...(map ? { map } : {}), ...(include ? { include } : {}), extract: b.extract === true,
          find: b.find !== false, ...(parts ? { parts } : {}) };
        if (p === '/api/knowledge/import/plan') return tr(() => kt.planDocs(read, d));
        return tr(async () => { const r = await kt.applyDocs(read, who.name, { ...d, mode: b.mode === 'facts' ? 'facts' : 'documents' }); return { batch: r.batch, counts: r.plan.counts, failed: r.failed }; });
      }
      if (p === '/api/knowledge/import/plan') return tr(() => kt.plan(read, who.name, o));
      return tr(() => { const r = kt.apply(read, who.name, o); return { batch: r.batch, counts: r.plan.counts, failed: r.failed }; });
    }
    throw new HttpError(404, 'not found');
  }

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
      if (p === '/api/profile/exports') { this.person(who, 'see export requests'); return { requests: this.second.list({ kind: 'export-secrets' }), approvers: this.connectionApprovers() }; }
      throw new HttpError(404, 'not found');
    }
    if (method !== 'POST') throw new HttpError(405, 'GET or POST');
    const b = await this.body(req, 12 * 1024 * 1024);
    if (p === '/api/profile/export/encrypted') {
      // the file opens every credential of the profile (owner 2026-12-31): the connections approver role, a fresh code
      // even from the dashboard, and a second person's approval of the request; every export raises a Needs you item
      this.person(who, 'export the profile with its secrets');
      this.mayExportSecrets(who, roles);
      const target = { ...(typeof b.passphrase === 'string' ? { passphrase: b.passphrase } : {}), ...(typeof b.recipient === 'string' ? { recipient: b.recipient.trim() } : {}) };
      tr(() => t.checkTarget(target));
      this.freshCode(who, b.totp, 'an export with secrets');
      // what the second person approves: where the file is encrypted to (an age key by its public part), and the facts
      const detail = { to: target.recipient ? 'age' : 'passphrase', ...(target.recipient ? { recipient: target.recipient } : {}), facts: b.facts === true };
      const ws = this.o.workspace;
      let ok = this.second.take('export-secrets', ws, who.name, detail);
      if (!ok) {
        const { request } = this.second.ask('export-secrets', ws, who.name, detail);
        let solo: SoloApproval | undefined;
        try { solo = this.soloOf(who, b); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(403, (e as Error).message); }
        if (solo) { try { checkSolo(solo, who.name, true, ws); } catch (e) { throw new HttpError(403, (e as Error).message); } }
        // the solo owner (with the explicit confirmation) and, with the two-person rule off, the person themselves
        if (solo || this.anyoneOf(who)) {
          this.secondDo(() => this.second.decide(request.id, who.name, 'approved', { self: true, how: solo ? 'solo owner' : 'two-person rule off' }));
          ok = this.second.take('export-secrets', ws, who.name, detail);
        }
        if (!ok) {
          const ap = this.connectionApprovers();
          return { name: ws, waiting: true, request: request.id, approvers: ap,
            note: `export request #${request.id} waits for a second person${ap.length ? ` (${ap.join(', ')})` : ''}: they approve it in Settings → Profiles; then export again within an hour, to the same target` };
        }
      }
      const used = ok;
      const r = await tra(() => t.exportEncrypted({ by: who.name, facts: detail.facts, via: who.via === 'device' ? `device ${who.device}` : 'dashboard', ...target, request: used.id, ...(used.decidedBy ? { approvedBy: used.decidedBy } : {}) }));
      this.exportAlert(who.name, used, r.connections, r.sha256);
      return { name: ws, file: r.file.toString('base64'), bytes: r.file.length, sha256: r.sha256, request: used.id };
    }
    const er = /^\/api\/profile\/exports\/(\d+)\/(approve|reject)$/.exec(p);
    if (er) {
      this.person(who, 'decide an export with secrets');
      const r = this.second.get(Number(er[1]));
      if (!r || r.kind !== 'export-secrets') throw new HttpError(404, `no export request #${er[1]}`);
      const comment = typeof b.comment === 'string' && b.comment.trim() ? b.comment.trim().slice(0, 500) : undefined;
      if (er[2] === 'reject') {
        // the asker withdraws their own; anyone else who may approve it rejects it
        if (r.by !== who.name) this.mayExportSecrets(who, roles, 'reject an export with secrets');
        return this.secondDo(() => this.second.decide(r.id, who.name, 'rejected', comment ? { comment } : {}));
      }
      this.mayExportSecrets(who, roles, 'approve an export with secrets');
      const own = r.by === who.name;
      let solo: SoloApproval | undefined;
      try { solo = this.soloOf(who, b); } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(403, (e as Error).message); }
      if (solo) { try { checkSolo(solo, who.name, own, this.o.workspace); } catch (e) { throw new HttpError(403, (e as Error).message); } }
      return this.secondDo(() => this.second.decide(r.id, who.name, 'approved', { self: own && (!!solo || this.anyoneOf(who)), ...(comment ? { comment } : {}), ...(solo ? { how: 'solo owner' } : own && this.anyoneOf(who) ? { how: 'two-person rule off' } : {}) }));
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

  /**
   * Who may change connections and export them with their secrets: the Policy's `approvers.connections`, else its W1
   * approvers (owner 2026-12-31); empty when the Policy names neither (then any person of the profile).
   */
  private connectionApprovers(): string[] {
    const ap = this.policySpec()?.approvers as { connections?: string[]; W1?: string[] } | undefined;
    return ap?.connections ?? ap?.W1 ?? [];
  }

  /** Throws unless this person holds the connections approver role (connectionApprovers). */
  private mayExportSecrets(who: Who, roles: string[], what = 'export the profile with its secrets'): void {
    const ap = this.connectionApprovers();
    if (ap.length && !roles.some((r) => ap.includes(r))) throw new HttpError(403, `${who.name} may not ${what}: only ${ap.join(' or ')} (the connections approvers) may`);
  }

  private secondDo<T>(f: () => T): T {
    try { return f(); } catch (e) { throw e instanceof SecondError ? new HttpError(e.status, e.message) : e; }
  }

  /**
   * Every export with secrets raises a Needs you item for the profile's connections approvers (owner 2026-12-31): who,
   * when, who approved it, which connections; one click says it was expected, the other starts the review.
   */
  private exportAlert(by: string, r: SecondRequest, connections: string[], sha256: string): void {
    const ap = this.connectionApprovers();
    try {
      this.decisions.ask('core', {
        key: `export-secrets-${r.id}`, title: `${by} exported the profile ${this.o.workspace} WITH its secrets`, urgency: 'high', tags: ['security'],
        question: `An encrypted export with every secret of this profile was made by ${by}${r.decidedBy && r.decidedBy !== by ? `, approved by ${r.decidedBy}` : r.self ? ' (approved by themselves)' : ''}. Was it expected?`,
        context: [`- Request #${r.id}, encrypted for ${r.detail.to === 'age' ? `the age key ${String(r.detail.recipient ?? '')}` : 'a passphrase'}`,
          `- Connections in the file: ${connections.length ? connections.join(', ') : 'none'}`, `- sha256 of the file: ${sha256}`,
          '- If not expected: rotate those credentials at their services and look at the audit (profile.exported).'].join('\n'),
        options: [{ label: 'Expected', description: 'I know about this export', recommended: true }, { label: 'Not expected', description: 'Treat it as an incident: rotate the credentials in the file' }],
        ...(ap.length ? { answerers: ap } : {}),
      });
    } catch (e) { this.o.log?.(`export alert: ${(e as Error).message}`); }
  }

  /**
   * A person who signs in already was given a new invite link: they hear of it (owner 2026-12-31) through a Needs you
   * item at their next sign-in and a mail when this install sends mail; the audit row is the caller's.
   */
  private async reinviteNotice(name: string, by: string, email?: string): Promise<void> {
    const when = new Date(this.now()).toISOString().replace('T', ' ').slice(0, 16);
    try {
      this.decisions.ask('core', {
        key: `reinvite-${name}-${this.now()}`, title: `A new invite link was made for you by ${by}`, urgency: 'high', tags: ['security'], answerers: [name],
        question: `${by} made a new invite link for your account ${name} (${when} UTC). Your sessions and signed-in terminals were ended, and your old authenticator entry no longer works. Did you ask for it?`,
        options: [{ label: 'I asked for it', recommended: true }, { label: 'I did not ask for it', description: 'Tell another admin at once: someone may have signed in as you' }],
      });
    } catch (e) { this.o.log?.(`people: the notice to ${name}: ${(e as Error).message}`); }
    if (email && this.o.page?.channels().email) {
      try { await this.o.page.send('email', email, `[dop] A new invite link was made for your account ${name} in ${this.o.workspace} by ${by} (${when} UTC). Your sessions were ended. If you did not ask for it, tell another admin now.`); } catch (e) { this.o.log?.(`people: the mail to ${name}: ${(e as Error).message}`); }
    }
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
    if (!this.o.mcpTokens && !this.oauthStore()) throw new HttpError(404, 'MCP is not served by this install');
    // a web page must not reach it through the person's browser (DNS rebinding): an Origin, when sent, is this address;
    // the Claude apps call from Anthropic's servers and send none
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let same = false;
      try { same = new URL(origin).host === req.headers.host; } catch { /* not a URL: refused */ }
      if (!same) throw new HttpError(403, 'MCP answers no request from another origin');
    }
    if (method !== 'POST') throw new HttpError(405, 'POST one JSON-RPC message; this server opens no event stream and keeps no session', { Allow: 'POST' });
    const auth = req.headers.authorization ?? '';
    const bearer = /^Bearer\s+\S/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
    let actor: McpActor | undefined;
    let quotaKey = '';
    const oauth = this.oauthStore();
    if (bearer.startsWith('dopoa_') && oauth) {
      // a person's Claude connector: bound to this profile and to the person, with the roles they have now
      const g = oauth.verify(bearer);
      const person = g && g.profile === this.o.workspace ? this.o.users?.list().find((u) => u.name === g.person) : undefined;
      if (g && g.profile === this.o.workspace && !person) { oauth.dropPerson(g.profile, g.person); this.o.store.audit({ actor: g.person, kind: 'mcp.oauth.revoked', data: { grant: g.id, why: 'the person is no longer in this profile', via: 'claude' } }); }
      if (g && person && !this.o.noAuth) {
        actor = { name: person.name, scopes: levelScopes(g.level), person: { grant: g.id, client: g.clientName, base: this.publicBase(req) }, label: `${person.name} via claude` };
        quotaKey = `mcp-oauth:${g.id}`;
      }
    } else if (bearer && this.o.mcpTokens) {
      const t = this.o.mcpTokens.verify(bearer);
      // control is never a static token's, whatever its file says
      if (t) { actor = { name: `mcp:${t.name}`, scopes: t.roles.filter((r) => r.startsWith('scope:')).map((r) => r.slice(6)).filter(isMcpScope).filter((x) => x !== 'control') }; quotaKey = `mcp:${t.name}`; }
    }
    if (!actor) {
      // one audit row a minute at most: a stranger's tries must not fill the audit
      if (this.mcpRefusedAt < this.now() - 60_000) { this.mcpRefusedAt = this.now(); this.o.store.audit({ actor: 'api', kind: 'mcp.refused', data: { why: auth ? 'token' : 'no token' } }); }
      // the Claude apps start their sign-in from this: where the metadata of this address is (RFC 9728)
      const meta = oauth ? { 'WWW-Authenticate': `Bearer resource_metadata="${this.oauthIssuer(req)}/.well-known/oauth-protected-resource${this.mcpPath(req)}"${bearer ? ', error="invalid_token"' : ''}` } : { 'WWW-Authenticate': 'Bearer' };
      throw new HttpError(401, `an MCP token is needed (Settings → Access → Tokens for dop → MCP, or dop admin api token add-mcp <name>)${oauth ? ', or connect the Claude app (docs/mcp.md)' : ''}`, meta);
    }
    const version = req.headers['mcp-protocol-version'];
    if (typeof version === 'string' && !['2025-11-25', '2025-06-18', '2025-03-26'].includes(version)) throw new HttpError(400, `MCP protocol ${version.slice(0, 20)} is not spoken here (2025-11-25, 2025-06-18, 2025-03-26)`);
    if (!this.o.store.takeQuota(quotaKey, 1, 120, 2)) throw new HttpError(429, 'at most 120 MCP calls at once and 2 a second for one token', { 'Retry-After': '5' });
    const msg = await this.body(req, 256 * 1024);
    const out = await this.mcpServer().handle(msg as RpcMessage, actor, this.waitSignal(res));
    if (!out) { res.writeHead(202); res.end(); return undefined; }
    return out;
  }

  /** The OAuth store, shared by every profile of this server. */
  private oauthStore(): OAuthStore | undefined { return this.o.oauth ?? this.group.list.find((x) => x.o.oauth)?.o.oauth; }

  /** The issuer: DOP_OAUTH_ISSUER, else the address the request came to (no path). */
  private oauthIssuer(req: http.IncomingMessage): string {
    const set = this.o.oauthIssuer ?? this.group.list.find((x) => x.o.oauthIssuer)?.o.oauthIssuer;
    if (set) return set.replace(/\/+$/, '');
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost').split(',')[0]!.trim();
    const fwd = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]!.trim();
    const proto = fwd === 'http' || fwd === 'https' ? fwd : localHost(host) ? 'http' : 'https';
    return `${proto}://${host}`;
  }

  /** The MCP path the request used: /api/mcp, or /w/<profile>/api/mcp. */
  private mcpPath(req: http.IncomingMessage): string {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    return /^\/w\/[a-z0-9-]+\/api\/mcp$/.test(p) ? p : '/api/mcp';
  }

  private oauthHttpOf?: OAuthHttp;
  /** The OAuth server's pages and endpoints (oauth-http.ts), for every profile of this server. */
  private oauthHttp(store: OAuthStore): OAuthHttp {
    const group = this.group;
    store.auditTo ??= (actor, kind, data, profile) => { group.list.find((x) => x.o.workspace === profile)?.o.store.audit({ actor, kind, data }); };
    return this.oauthHttpOf ??= new OAuthHttp({
      store, now: this.now,
      issuer: (req) => this.oauthIssuer(req),
      quota: (key, burst, rate) => this.o.store.takeQuota(key, 1, burst, rate),
      profiles: () => group.list.map((x) => ({
        name: x.o.workspace, aliases: workspaceAliases(x.o.workspace),
        ...(x.o.users && !x.o.noAuth ? { signIn: (name: string, code: string) => { const r = x.o.users!.verify(name, code); return r.ok ? { ok: true as const, name: r.name } : { ok: false as const, why: r.why }; } } : {}),
        audit: (actor: string, kind: string, data: Record<string, unknown>) => x.o.store.audit({ actor, kind, data }),
      })),
    });
  }

  // ---------------------------------------------------------------- voice control (voice.ts, docs/mcp.md)
  /** Actions prepared by a person's voice tool, waiting for `confirm` (2 minutes, in memory). */
  private readonly confirmations = new Confirmations(() => this.now());

  /** The person behind a Claude connector call, as the dashboard would see them signed in with their code. */
  private voiceWho(actor: McpActor): Who {
    if (!actor.person || isSeat(actor.name)) throw new McpToolError('only a person signed in through the Claude connector controls dop by voice');
    const u = this.o.users?.list().find((x) => x.name === actor.name);
    if (!u) throw new McpToolError(`${actor.name} is not a person of this profile any more`);
    return { name: u.name, roles: u.roles, via: 'oauth', code: true };
  }

  /** A task by what the person said; a clear question back when none or several fit. */
  private voiceTask(said: string) {
    const tasks = this.o.store.listTasks({ workspace: this.o.workspace });
    const m = matchTask(tasks, said);
    if ('one' in m) return m.one;
    if ('many' in m) throw new McpToolError(`Which one: ${spokenList(m.many.map((t) => `${spokenTask(t.key)}, ${t.title}`), 4)}?`);
    throw new McpToolError(`I find no task "${said.slice(0, 80)}" in this profile.`);
  }

  /** May this person approve or reject this step by voice, and how: as the dashboard decides, never more. */
  private voiceStep(who: Who, key: string, said: string | undefined, decision: 'approved' | 'rejected') {
    const { store, operator: op } = this.o;
    const t = this.task(key);
    const sp = spokenTask(key);
    if (t.state !== 'AwaitingApproval') throw new McpToolError(`${sp} is ${t.state}: nothing of it waits for approval.`);
    const plan = store.getPlan(key);
    if (!plan) throw new McpToolError(`${sp} has no plan.`);
    const recs = store.getSteps(key, plan.version);
    const ps = said ? matchStep(plan.steps, said) : plan.steps.find((s) => s.id === recs.find((r) => r.state === 'awaiting-approval')?.step);
    if (!ps) throw new McpToolError(said ? `${sp} has no step "${said.slice(0, 40)}".` : `${sp} has no step waiting.`);
    const rec = recs.find((r) => r.step === ps.id);
    if (rec?.state !== 'awaiting-approval') throw new McpToolError(`Step ${ps.id} of ${sp} is ${rec?.state ?? 'not started'}, not waiting for approval.`);
    const env = ps.change?.env ?? t.env;
    const rule = op.approvalRule(key, ps.id) ?? { approvers: [], fourEyes: false };
    const own = t.requester === who.name;
    const solo = this.solo();
    const soloOk = decision === 'approved' && own && solo.on && solo.owner === who.name;
    // the two-person rule off: any person approves (as anyoneOf does), but never their own change by voice
    const anyone = !own && !this.twoPerson().on && !this.o.noAuth;
    const roles = [who.name, ...who.roles];
    let refuse: string | undefined;
    let link: string | undefined;
    if (decision === 'approved' && /^prod/i.test(env ?? '')) link = `Step ${ps.id} of ${sp} changes production (${env}): production is approved in dop, not by voice. It waits in Needs you.`;
    else if (decision === 'approved' && own && ps.tier === 'W1' && !soloOk) refuse = `This is your own change. A W1 step needs a second person; only the solo owner approves their own change${solo.on ? '' : `, and solo owner mode is off here (${solo.why})`}. Ask another approver.`;
    else if (decision === 'approved' && own && rule.fourEyes && !soloOk) refuse = `Step ${ps.id} needs four eyes: someone other than the requester approves it.`;
    else if (!anyone && rule.approvers.length && !roles.some((r) => rule.approvers.includes(r))) refuse = `You are not an approver for ${ps.tier} here (${rule.approvers.join(', ')}).`;
    return { t, ps, env, own, anyone, refuse, link, roles, solo: soloOk ? { state: solo, via: 'code' as const, confirm: ps.id } : undefined };
  }

  /** The spoken tools and voice control for a person through the Claude connector. */
  private mcpVoice(): McpVoice {
    const { store, operator: op } = this.o;
    const ws = this.o.workspace;
    const now = () => this.now();
    const linkOf = (actor: McpActor, hash: string) => `${actor.person?.base ?? `/w/${ws}`}/#${hash}`;
    const taskLink = (actor: McpActor, key: string) => linkOf(actor, `task/${encodeURIComponent(key)}`);
    const audit = (actor: McpActor, tool: string, phase: string, data: Record<string, unknown> = {}, task?: string) =>
      store.audit({ actor: actor.name, kind: 'mcp.control', ...(task ? { task } : {}), data: { tool, phase, via: 'claude', grant: actor.person?.grant ?? null, ...data } });
    const quota = (actor: McpActor) => {
      if (!store.takeQuota(`mcp-control:${actor.person?.grant ?? actor.name}`, 1, 60, 60 / 3600)) throw new McpToolError('At most 60 control calls an hour through one connector; wait a little, or use dop.');
    };
    // a refusal of the dashboard's code path is said as it is
    const plain = async <T>(f: () => T | Promise<T>): Promise<T> => {
      try { return await f(); } catch (e) {
        if (e instanceof McpToolError) throw e;
        const msg = (e as Error).message;
        throw new McpToolError(/[.!?]$/.test(msg) ? msg : `${msg}.`);
      }
    };
    const prepare = (actor: McpActor, who: Who, tool: string, summary: string, run: () => Promise<VoiceAnswer> | VoiceAnswer, task?: string, data: Record<string, unknown> = {}): VoiceAnswer => {
      const p = this.confirmations.prepare({ person: who.name, grant: actor.person!.grant, tool, summary, run });
      audit(actor, tool, 'prepared', { confirm: p.id, summary: summary.slice(0, 300), ...data }, task);
      return { say: `${summary} Shall I? Say yes to confirm ${p.id}.`, confirm: p.id, expiresInSeconds: 120, summary };
    };
    const handoff = (actor: McpActor, tool: string, why: string, link: string, task?: string): VoiceAnswer => {
      audit(actor, tool, 'link', { why: why.slice(0, 300) }, task);
      return { say: `${why} Open dop to finish: ${link}`, open: link };
    };
    const blockedWhy = (b: ReturnType<ApiServer['inbox']>['blocked'][number] | undefined) => (b && 'cause' in b && b.cause ? String(b.cause) : String(b?.reason ?? 'no reason recorded'));

    const waiting = (actor: McpActor): VoiceAnswer => {
      const ib = this.inbox();
      const items: { kind: string; ref: string; say: string; link?: string }[] = [];
      if (ib.killed) items.push({ kind: 'kill', ref: 'kill switch', say: `the kill switch is on (${ib.killed.reason})` });
      // on call (SPEC §5.21): a page nobody acknowledged comes first; then what the watch left for a person
      for (const pg of this.oncall.pages().filter((x) => x.severity !== 'test' && !x.notice)) items.push({ kind: 'page', ref: pg.id, say: `${pg.severity} page from ${pg.agent}, not acknowledged: ${pg.title}${pg.task ? ` (${spokenTask(pg.task)})` : ''}`, link: linkOf(actor, pg.task ? `task/${encodeURIComponent(pg.task)}` : 'inbox') });
      for (const r of this.oncall.reports().filter((x) => x.waiting.length && x.to >= now() - 86_400_000)) items.push({ kind: 'night-report', ref: `night report ${r.agent}`, say: `the night report of ${r.title}: ${r.waiting.map((w) => `${spokenTask(w.task)} ${w.state === 'AwaitingApproval' ? 'waits for approval' : `is ${w.state}`}`).join(', ')}` });
      for (const a of ib.approvals) items.push({ kind: 'approval', ref: a.task, say: `${spokenTask(a.task)} waits for approval of step ${a.step ?? '?'}${a.tier ? ` (${a.tier})` : ''}${a.env ? ` in ${a.env}` : ''}: ${a.title}`, link: taskLink(actor, a.task) });
      // what dop asks a person: a Clarifying task, or a plan step that waits for its requester's answer
      for (const t of store.listTasks({ workspace: ws, states: ['Clarifying', 'Executing'] })) {
        const q = questionsNow(store, ws, t.key);
        if (!q && t.state !== 'Clarifying') continue;
        items.push({ kind: 'question', ref: t.key, say: `${spokenTask(t.key)}${q?.step ? `, step ${q.step},` : ''} asks${q ? `: ${q.questions[0]!.text}` : ' you something'}`, link: taskLink(actor, t.key) });
      }
      const other = ib.sshCommands.length + ib.sql.length + ib.issues.length + ib.config.length + ib.outbox.length + ib.profiles;
      if (other) items.push({ kind: 'other', ref: 'needs you', say: `${other} more item${other === 1 ? '' : 's'} (commands, SQL, settings, messages) wait in dop`, link: linkOf(actor, 'inbox/needs') });
      for (const b of ib.blocked) items.push({ kind: 'blocked', ref: b.task, say: `${spokenTask(b.task)} is blocked: ${blockedWhy(b)}`, link: taskLink(actor, b.task) });
      const u = this.o.users?.list().find((x) => x.name === actor.name);
      const viewer = this.viewer({ name: actor.name, roles: u?.roles ?? [], via: actor.person ? 'oauth' : 'bearer' });
      for (const d of this.decisions.list({ status: 'open', limit: 50 }).map((x) => this.decisions.view(x, viewer) as { id: number; title: string; you?: boolean }).filter((x) => x.you)) {
        items.push({ kind: 'decision', ref: `decision ${d.id}`, say: `decision ${d.id} waits for your answer: ${d.title}`, link: linkOf(actor, 'inbox/decisions') });
      }
      if (this.o.knowledge) for (const f of this.o.knowledge.proposals().slice(0, 3)) items.push({ kind: 'fact', ref: `fact ${f.id}`, say: `fact ${f.id} waits for confirmation: ${String(f.text).slice(0, 120)}`, link: linkOf(actor, 'knowledge') });
      // failures (SPEC §5.10.22): the open ones and the fixes that wait for approval (Needs you; the list: Why tasks fail)
      const fl = this.autofix().list(30);
      // the blocked ones are said above: here the failed ones and the fixes that wait for approval
      const said = fl.items.filter((x) => x.open && (x.state === 'Failed' || x.fix?.status === 'proposed'));
      const first = said[0];
      if (first) {
        const what = (first.fix ? fixLine(first.fix) : first.failure?.title ?? '').replace(/[.\s]+$/, '');
        items.push({ kind: 'failures', ref: 'failures', say: `${said.length} failure${said.length === 1 ? '' : 's'} to look at${fl.proposals ? `, ${fl.proposals} fix${fl.proposals === 1 ? '' : 'es'} wait${fl.proposals === 1 ? 's' : ''} for approval` : ''}; first: ${spokenTask(first.task)}: ${what}`, link: linkOf(actor, 'tasks/failures') });
      }
      const fresh = store.listFindings({ workspace: ws, status: 'open' }).filter((f) => f.first >= now() - 86_400_000 && !this.mutes.active(f));
      if (fresh.length) items.push({ kind: 'findings', ref: 'findings', say: `${fresh.length} new finding${fresh.length === 1 ? '' : 's'} today, first: finding ${fresh[0]!.id}, ${fresh[0]!.title}`, link: linkOf(actor, 'inbox/findings') });
      // the order of Needs you (needs-order.ts): the kill switch and pages stay first, then Approve, Answer, the rest, knowledge
      const VOICE_SEC: Record<string, string> = { approval: 'approvals', other: 'config', question: 'questions', decision: 'decisions', fact: 'knowledge' };
      const pinned = items.filter((x) => x.kind === 'kill' || x.kind === 'page' || x.kind === 'night-report');
      const prodTask = new Set(ib.approvals.filter((a) => isProdEnv(a.env)).map((a) => a.task));
      items.splice(0, items.length, ...pinned, ...sortNeeds(items.filter((x) => !pinned.includes(x)).map((x) => ({ ...x, sec: VOICE_SEC[x.kind] ?? x.kind, prod: x.kind === 'approval' && prodTask.has(x.ref) }))).map(({ sec: _s, prod: _p, ...x }) => x));
      const n = items.length;
      if (!n) return { say: 'Nothing needs you now.', items };
      const head = `${n} thing${n === 1 ? ' needs' : 's need'} you.`;
      const rest = items.slice(1, 3).map((x) => x.say);
      return { say: `${head} First: ${items[0]!.say}.${rest.length ? ` Then: ${rest.join('; ')}${n > 3 ? `; and ${n - 3} more` : ''}.` : ''}`, items: items.slice(0, 20) };
    };

    const brief = (): VoiceAnswer => {
      const day = now() - 86_400_000;
      const tasks = store.listTasks({ workspace: ws });
      const done = tasks.filter((t) => t.state === 'Done' && t.updated >= day).length;
      const failed = tasks.filter((t) => t.state === 'Failed' && t.updated >= day).length;
      const waitingN = tasks.filter((t) => t.state === 'AwaitingApproval' || t.state === 'Clarifying').length;
      const blocked = tasks.filter((t) => t.state === 'Blocked').length;
      const running = tasks.filter((t) => ['Executing', 'Verifying', 'Planned', 'Triaged', 'New'].includes(t.state)).length;
      const fresh = store.listFindings({ workspace: ws, status: 'open' }).filter((f) => f.first >= day).length;
      const killed = store.isDenied([`workspace:${ws}`]);
      const usd = store.spent().day;
      const fl = this.autofix().list(30);
      const fixedN = fl.items.filter((x) => x.resolved && x.fix?.status === 'applied' && x.fix.actor === 'dop-autofix').length;
      const weekly = this.weeklyFailures();
      let kb: ReturnType<AfterTask['digest']> = null;
      try { kb = this.o.afterTask ? this.o.afterTask.digest() : null; } catch { /* the line is left out */ }
      const kbLine = kb && (kb.outdated || kb.new || kb.verified) ? `After ${kb.runs} task${kb.runs === 1 ? '' : 's'} dop re-checked the knowledge: ${[kb.outdated ? `${kb.outdated} outdated` : '', kb.new ? `${kb.new} new` : '', kb.verified ? `${kb.verified} verified` : ''].filter(Boolean).join(', ')}${kb.waiting ? `; ${kb.waiting} wait${kb.waiting === 1 ? 's' : ''} in Knowledge → To review` : ''}.` : '';
      const say = [`In the last 24 hours ${done} task${done === 1 ? '' : 's'} finished and ${failed} failed; ${waitingN} wait for a person, ${blocked} ${blocked === 1 ? 'is' : 'are'} blocked and ${running} ${running === 1 ? 'is' : 'are'} in progress.`,
        fresh ? `${fresh} new finding${fresh === 1 ? '' : 's'}.` : 'No new findings.',
        killed ? `The kill switch is on (${killed.reason}).` : '',
        kbLine,
        fl.open ? `${fl.open} failure${fl.open === 1 ? '' : 's'} open${fl.proposals ? `, ${fl.proposals} fix${fl.proposals === 1 ? '' : 'es'} to approve in Needs you` : ''}${fixedN ? `; dop fixed ${fixedN} by itself this week` : ''}.` : '',
        weekly ? weekly.say : '',
        `Model spend today: $${usd.toFixed(2)}.`].filter(Boolean).join(' ');
      // the night report (SPEC §5.21.4): the last watch of each on-call agent that ended within the day, or runs now
      const nights = this.oncall.reports().filter((r) => r.running || r.to >= now() - 86_400_000);
      const nightSay = nights.map((r) => `Night report: ${r.say}`).join(' ');
      return { say: [say, nightSay].filter(Boolean).join(' '), nightReport: nights.map((r) => ({ agent: r.agent, title: r.title, from: r.from, to: r.to, running: r.running, rounds: r.rounds, incidents: r.incidents.length, pages: r.pages.length, actions: r.actions.length, notes: r.notes.length, waiting: r.waiting, say: r.say })), done, failed, waiting: waitingN, blocked, running, newFindings: fresh, killSwitch: !!killed, spentUsdToday: usd, failuresOpen: fl.open, fixProposals: fl.proposals, ...(weekly ? { weeklyFailures: weekly } : {}), ...(kb ? { knowledgeAfter: kb } : {}) };
    };

    const status = (actor: McpActor, said: string): VoiceAnswer => {
      const t = this.voiceTask(said);
      const v = this.taskView(t.key);
      const sp = `${spokenTask(t.key)}, ${t.title},`;
      const eta = etaText(v.eta);
      let say: string;
      if (t.state === 'AwaitingApproval') {
        const a = this.inbox().approvals.find((x) => x.task === t.key);
        say = `${sp} waits for approval of step ${a?.step ?? '?'}${a?.tier ? ` (${a.tier})` : ''}.`;
      } else if (t.state === 'Clarifying') {
        const q = this.taskAsked(t.key)?.questions ?? [];
        say = `${sp} waits for an answer${q.length ? `: ${q[0]}` : ''}.`;
      } else if (t.state === 'Blocked') {
        say = `${sp} is blocked: ${blockedWhy(this.inbox().blocked.find((x) => x.task === t.key))}.`;
      } else if (t.state === 'Executing' && questionsNow(store, ws, t.key)?.kind === 'ask') {
        const q = questionsNow(store, ws, t.key)!;
        say = `${sp} waits for an answer${q.step ? ` in step ${q.step}` : ''}: ${q.questions[0]!.text}${q.questions.length > 1 ? ` (and ${q.questions.length - 1} more)` : ''}.`;
      } else if (t.state === 'Executing' || t.state === 'Verifying') {
        const run = (v.steps as { step: string; state: string }[]).find((s) => s.state === 'running');
        say = `${sp} is ${t.state === 'Verifying' ? 'being checked' : 'running'}${run ? `, step ${run.step}` : ''}${eta ? `; ${eta}` : ''}.`;
      } else if (t.state === 'Done' || t.state === 'Failed') {
        const f = t.state === 'Failed' ? this.failures().of(t.key) : undefined;
        say = `${sp} ${t.state === 'Done' ? 'finished' : 'failed'} ${spokenAgo(t.updated, now())} ago.${f ? ` Why: ${failureLine(f)}` : ''}`;
        if (f) return { say, task: t.key, state: t.state, failure: { category: f.category, label: CATEGORY_LABEL[f.category], code: f.code, why: f.why, fix: f.fix.text, by: f.by } };
      } else say = `${sp} is ${t.state}${eta ? `; ${eta}` : ''}.`;
      // why it is not moving (task-why.ts): "stopped because …, press …" with the link, for every task that has not ended;
      // an approval, dop's question and a step's ask are said in full above already (voice stays short)
      if (v.why && !['approval', 'question', 'ask'].includes(v.why.code)) say = `${say} ${this.mcpRedact(whySay(v.why, now(), (hash) => linkOf(actor, hash)))}`;
      const bf = t.state === 'Blocked' ? this.failures().of(t.key) : undefined;
      // "dop chose X because …": only when the triage said why (an older task has no reason recorded)
      const tv = v.triage;
      const chose = tv?.playbook && tv.why ? this.mcpRedact(choseLine(tv)) : undefined;
      if (chose) say = `${say} dop ${chose}.`;
      return { say, task: t.key, state: t.state, ...(v.why ? { why: mcpWhy(v.why, now(), (hash) => linkOf(actor, hash), (x) => this.mcpRedact(x)) } : {}), ...(chose ? { chose } : {}), ...(bf ? { failure: { category: bf.category, label: CATEGORY_LABEL[bf.category], code: bf.code, why: bf.why, fix: bf.fix.text, by: bf.by } } : {}) };
    };

    const explain = (actor: McpActor, said: string): VoiceAnswer => {
      const t = this.voiceTask(said);
      const sp = spokenTask(t.key);
      if (t.state === 'Failed') {
        const f = this.failures().of(t.key);
        if (!f) return { say: `${sp} failed; dop found no cause in its record.`, task: t.key };
        const link = taskLink(actor, t.key);
        return { say: `${sp} failed. ${failureLine(f)} To fix: ${f.fix.text}`, task: t.key, open: link, failure: { category: f.category, label: CATEGORY_LABEL[f.category], code: f.code, why: f.why, fix: f.fix.text, where: f.fix.where, by: f.by, evidence: f.evidence } };
      }
      if (t.state === 'Blocked') {
        const b = this.inbox().blocked.find((x) => x.task === t.key);
        if (b && 'source' in b && b.source) return { say: `${sp} waits for the source ${b.source}, which is off; it goes on when the source is on again.`, task: t.key };
        if (b && 'replan' in b && b.replan) { const link = taskLink(actor, t.key); return { say: `${sp} must plan again before it can go on, with a new approval; that is done in dop: ${link}`, open: link, task: t.key }; }
        const bf = this.failures().of(t.key);
        const fix = b && 'fix' in b && b.fix ? ` To fix: ${b.fix}.` : bf ? ` To fix: ${bf.fix.text}` : '';
        return { say: `${sp} is blocked${bf ? ` (${CATEGORY_LABEL[bf.category]})` : ''}: ${blockedWhy(b)}.${fix}${b?.retry ? ` When it is fixed, say retry ${sp}.` : ''}`, task: t.key, ...(bf ? { failure: { category: bf.category, label: CATEGORY_LABEL[bf.category], code: bf.code, why: bf.why, fix: bf.fix.text, by: bf.by } } : {}) };
      }
      if (t.state === 'AwaitingApproval') {
        let who: Who | undefined;
        try { who = this.voiceWho(actor); } catch { /* a token: only the rule */ }
        const a = this.inbox().approvals.find((x) => x.task === t.key);
        const rule = a?.step ? op.approvalRule(t.key, a.step) : undefined;
        const by = rule?.approvers.length ? rule.approvers.join(', ') : 'anyone signed in';
        let you = '';
        if (who && a?.step) {
          const c = this.voiceStep(who, t.key, a.step, 'approved');
          you = c.link ? ' It is production: approve it in dop.' : c.refuse ? ` ${c.refuse}` : ' You may approve it: say approve.';
        }
        return { say: `${sp} waits for approval of step ${a?.step ?? '?'} (${a?.tier ?? '?'}) by ${by}${rule?.fourEyes ? ', not by its requester' : ''}.${you}`, task: t.key };
      }
      if (t.state === 'Clarifying') {
        const q = this.taskAsked(t.key)?.questions ?? [];
        return { say: `${sp} waits for an answer from its requester: ${q.join(' ') || 'dop asked a question'}. Say answer ${sp} with your answer.`, task: t.key };
      }
      const wq = questionsNow(store, ws, t.key);
      if (wq) return { say: `${sp}${wq.step ? `, step ${wq.step},` : ''} waits for an answer from its requester: ${wq.questions.map((x) => x.text).join(' ')} Say answer ${sp} with your answer.`, task: t.key };
      return { say: `${sp} is not blocked: it is ${t.state}.`, task: t.key };
    };

    const act = async (actor: McpActor, tool: string, a: Record<string, unknown>): Promise<VoiceAnswer> => {
      const who = this.voiceWho(actor);
      quota(actor);
      const str = (k: string, max: number, need = false) => {
        const v = typeof a[k] === 'string' ? (a[k] as string).trim() : a[k] === undefined || a[k] === null ? '' : String(a[k]).trim();
        if (need && !v) throw new McpToolError(`${k} is needed`);
        if (v.length > max) throw new McpToolError(`${k} is at most ${max} characters`);
        return v;
      };
      const ro = this.o.licence ? readOnlyReason(this.o.licence()) : undefined;
      if (ro && !['kill_switch_on', 'stop_task'].includes(tool)) throw new McpToolError(`Refused now: ${ro}`);
      const roles = [who.name, ...who.roles];
      switch (tool) {
        case 'kill_switch_on': {
          const reason = str('reason', 300, true);
          const had = store.isDenied([`workspace:${ws}`]);
          if (had) return { say: `The kill switch is on already (${had.reason}).`, killSwitch: true };
          await this.killOn(who.name, `${reason} (via claude)`, { via: 'claude' });
          audit(actor, tool, 'done', { reason });
          return { say: `The kill switch is on: running steps stopped and nothing new runs. Turning it off is done in dop: ${linkOf(actor, 'inbox')}`, killSwitch: true };
        }
        case 'answer_question': {
          // the one answer path (answerQuestions): a Clarifying task, or a plan step that waits for its requester's answer
          const t = this.voiceTask(str('task', 200, true));
          const text = str('text', 4000, true);
          let choice: OpenChoice;
          try { choice = openChoiceOf(a.open); } catch (e) { throw new McpToolError((e as Error).message); }
          const q = questionsNow(store, ws, t.key);
          if (!q) throw new McpToolError(`${spokenTask(t.key)} is ${t.state}: it asks nothing now.`);
          const asked = q.questions.map((x, i) => `${q.questions.length > 1 ? `${i + 1}. ` : ''}${x.text.slice(0, 160)}`).join(' ');
          const where = q.step ? `step ${q.step} of ${spokenTask(t.key)}, ${t.title}, which waits for ${q.questions.length > 1 ? `${q.questions.length} answers` : 'an answer'}` : `${spokenTask(t.key)}, ${t.title}`;
          // numbered with gaps: the missing ones are open (dop decides them, or asks them again later)
          const parts = partialAnswers(text, q.questions.length);
          const open = parts ? parts.map((x, i) => (x ? 0 : i + 1)).filter(Boolean) : [];
          if (parts && open.length === parts.length && choice === 'later') throw new McpToolError('Nothing to send: give at least one answer, or let dop decide the open ones (open: decide).');
          const openSaid = open.length ? ` ${open.length === 1 ? `Question ${open[0]} is` : `Questions ${open.join(', ')} are`} left open: ${choice === 'decide' ? 'dop decides and states its assumption on the task' : 'dop asks again later'}.` : '';
          // the draft dop made on the question card already (cached, never a model call here): shown, never sent
          const sgd = q.kind === 'ask' && q.ask ? this.o.askSuggester?.cached(q.ask) : q.kind === 'clarify' ? this.o.askSuggester?.cachedClarify(t.key) : null;
          const sgSaid = sgd && sgd.answers.some((x) => x.status === 'proposed') ? ` dop suggested: "${sgd.answers.map((x, i) => `${i + 1}. ${x.status === 'proposed' ? x.answer.slice(0, 120) : '(open)'}`).join(' ').slice(0, 400)}".` : '';
          return prepare(actor, who, tool, `Answer ${where}${asked ? `; it asked "${asked.slice(0, 400)}"` : ''}; with: "${text.slice(0, 300)}".${openSaid}${sgSaid}`,
            () => plain(async () => {
              const r = await this.answerQuestions(who, t.key, { text, open: choice }, 'claude', { kind: q.kind, ...(q.ask ? { ask: q.ask } : {}), asked: q.at });
              return { say: `Answered ${r.step ? `step ${r.step} of ` : ''}${spokenTask(t.key)}; dop goes on.${r.open ? ` ${r.open} left open: ${choice === 'decide' ? 'dop decides and says what it assumed' : 'asked again later'}.` : ''}`, task: t.key, ...(r.step ? { step: r.step } : {}), ...(r.open ? { open: r.open, choice } : {}) };
            }), t.key);
        }
        case 'remember': {
          const mem = this.o.memory;
          if (!mem) throw new McpToolError('Remembering is not set up in this install.');
          const text = str('text', 2000, true);
          if (/\[REDACTED/.test(text) || makeRedactor()(text) !== text) throw new McpToolError('Not remembered: it looks like it holds a secret, and facts never hold secrets.');
          const taskSaid = str('task', 200);
          const task = taskSaid ? this.voiceTask(taskSaid) : undefined;
          const ctx = task ? `task:${task.key}` : '';
          const tree = mem.tree();
          const place = str('place', 300);
          let node = place || undefined;
          let where = '';
          if (node) { if (!tree.has(node)) throw new McpToolError(`${node} is not a place in this profile's knowledge.`); where = tree.labelOf(node); }
          else {
            const p = pickNode(tree, text, mem.contextOf(ctx));
            if (!p.node) return { say: `Where should I keep it? ${p.why}. Options: ${p.choices.slice(0, 5).map((c, i) => `${i + 1}, ${c.where}`).join('; ')}. Say it again with the place.`, choices: p.choices.slice(0, 10) };
            node = p.node; where = p.choices.find((c) => c.node === node)?.where ?? tree.labelOf(node);
          }
          const n = node;
          return prepare(actor, who, tool, `Remember on ${where}: "${text.slice(0, 300)}".`, () => plain(() => {
            const r = mem.remember(who.name, text, ctx, 'action', { node: n, person: true });
            return { say: r.text, state: r.card.state, ...(r.card.fact ? { fact: r.card.fact } : {}) };
          }), task?.key);
        }
        case 'confirm_fact': case 'reject_fact': {
          const kv = this.o.knowledge;
          if (!kv) throw new McpToolError('This install keeps no knowledge.');
          const id = Number(a.fact);
          const f = kv.proposals().find((x) => x.id === id);
          if (!f) throw new McpToolError(`Fact ${String(a.fact)} is not waiting for confirmation.`);
          const yes = tool === 'confirm_fact';
          return prepare(actor, who, tool, `${yes ? 'Confirm' : 'Reject'} fact ${id} on ${f.where}: "${String(f.text).slice(0, 300)}".`,
            () => plain(() => { kv.act(who.name, id, { action: yes ? 'confirm' : 'reject' }); return { say: `Fact ${id} ${yes ? 'confirmed' : 'rejected'}.`, fact: id }; }));
        }
        case 'approve_step': case 'reject_step': {
          const t = this.voiceTask(str('task', 200, true));
          const decision = tool === 'approve_step' ? 'approved' as const : 'rejected' as const;
          const reason = decision === 'rejected' ? str('reason', 1000, true) : '';
          const said = str('step', 64) || undefined;
          const c = this.voiceStep(who, t.key, said, decision);
          if (c.link) return handoff(actor, tool, c.link, taskLink(actor, t.key), t.key);
          if (c.refuse) { audit(actor, tool, 'refused', { why: c.refuse }, t.key); throw new McpToolError(c.refuse); }
          const does = c.ps.change ? `${c.ps.change.action} ${c.ps.change.kind} ${c.ps.change.namespace}/${c.ps.change.name}` : c.ps.do;
          const summary = decision === 'approved'
            ? `Approve step ${c.ps.id} (${c.ps.tier}${does ? `: ${String(does).slice(0, 160)}` : ''}) of ${spokenTask(t.key)}, ${t.title}${c.env ? `, in ${c.env}` : ''}${c.solo ? ', your own change as the solo owner' : ''}.`
            : `Reject step ${c.ps.id} of ${spokenTask(t.key)}, ${t.title}, because: ${reason.slice(0, 200)}.`;
          const step = c.ps.id;
          return prepare(actor, who, tool, summary, () => plain(() => {
            // checked again now: two minutes may have changed the task or the person's roles
            const again = this.voiceStep(this.voiceWho(actor), t.key, step, decision);
            if (again.link) return handoff(actor, tool, again.link, taskLink(actor, t.key), t.key);
            if (again.refuse) throw new McpToolError(again.refuse);
            const comment = decision === 'rejected' ? `${reason} (${who.name} via claude)` : `${who.name} via claude (voice)${again.solo ? ', self-approved (solo owner)' : ''}`;
            op.approve(t.key, step, who.name, decision, comment, again.roles, again.solo, again.anyone);
            void this.kick(t.key);
            return { say: decision === 'approved' ? `Approved step ${step} of ${spokenTask(t.key)}; dop goes on.` : `Rejected step ${step} of ${spokenTask(t.key)}.`, task: t.key, step, decision };
          }), t.key);
        }
        case 'retry_task': {
          const t = this.voiceTask(str('task', 200, true));
          if (t.state !== 'Blocked') throw new McpToolError(`${spokenTask(t.key)} is ${t.state}: only a blocked task is retried.`);
          const b = this.inbox().blocked.find((x) => x.task === t.key);
          if (b && 'replan' in b && b.replan) return handoff(actor, tool, `${spokenTask(t.key)} must plan again, and that needs a new approval in dop.`, taskLink(actor, t.key), t.key);
          if (b && 'source' in b && b.source) throw new McpToolError(`${spokenTask(t.key)} waits for the source ${b.source}; it goes on by itself when the source is on.`);
          const step = str('step', 64) || undefined;
          return prepare(actor, who, tool, `Retry ${spokenTask(t.key)}, ${t.title}${step ? `, step ${step}` : ''}, which was blocked by: ${blockedWhy(b)}.`, () => plain(async () => {
            const started = op.retry(t.key, who.name, step, roles);
            await Promise.race([started, new Promise((r) => setTimeout(r, 50))]);
            this.runs.track(t.key, started);
            return { say: `Retrying ${spokenTask(t.key)}.`, task: t.key };
          }), t.key);
        }
        case 'stop_task': {
          const t = this.voiceTask(str('task', 200, true));
          if (t.state === 'Done' || t.state === 'Failed') throw new McpToolError(`${spokenTask(t.key)} ended already (${t.state}).`);
          const reason = str('reason', 500) || 'stopped by voice';
          return prepare(actor, who, tool, `Stop ${spokenTask(t.key)}, ${t.title}: its running step is aborted and it ends Failed. It does not resume.`, () => plain(async () => {
            const out = await op.stop(t.key, who.name, `${reason} (${who.name} via claude)`);
            return { say: `Stopped ${spokenTask(t.key)}.`, task: t.key, state: out.state };
          }), t.key);
        }
        case 'run_server_check': {
          const name = str('server', 253, true);
          const v = await plain(() => this.serverCheckApi('GET', encodeURIComponent(name), who)) as { can?: boolean; why?: string; server?: string; host?: string };
          if (!v.can) throw new McpToolError(`No check on ${name}: ${v.why ?? 'it cannot run now'}.`);
          return prepare(actor, who, tool, `Run the read-only check on ${v.server ?? name}${v.host ? ` (${v.host})` : ''} over SSH: uptime, disks, memory and the last log lines.`, () => plain(async () => {
            const r = await this.serverCheckApi('POST', encodeURIComponent(name), who) as { check: { server: string; uptime: { up: string | null } | null; disks: { mount: string; pct: number | null }[]; memory: { totalMb: number; availableMb: number | null } | null; notes: string[] } };
            const c = r.check;
            const disk = [...c.disks].sort((x, y) => (y.pct ?? 0) - (x.pct ?? 0))[0];
            const mem = c.memory && c.memory.availableMb !== null && c.memory.totalMb ? Math.round(100 - (c.memory.availableMb / c.memory.totalMb) * 100) : null;
            return { say: [`Checked ${c.server}.`, c.uptime?.up ? `Up ${c.uptime.up}.` : '', disk ? `Fullest disk: ${disk.mount} at ${disk.pct ?? '?'}%.` : '', mem !== null ? `Memory ${mem}% used.` : '', c.notes.length ? `${c.notes.length} note${c.notes.length === 1 ? '' : 's'} in dop.` : ''].filter(Boolean).join(' '), check: c };
          }));
        }
        case 'mute_finding': case 'ticket_finding': {
          const id = Number(a.finding);
          const f = Number.isInteger(id) ? store.getFinding(id) : undefined;
          if (!f || f.workspace !== ws) throw new McpToolError(`There is no finding ${String(a.finding)}.`);
          if (f.status !== 'open') throw new McpToolError(`Finding ${id} is ${f.status}, not open.`);
          if (tool === 'mute_finding') {
            const reason = str('reason', 200, true);
            const mode = str('for', 10) || '7d';
            if (!['1d', '7d', '30d', 'changed', 'forever'].includes(mode)) throw new McpToolError('for is 1d, 7d, 30d, changed or forever');
            const span = mode === 'changed' ? 'until it changes' : mode === 'forever' ? 'for good' : `for ${mode.replace('d', '')} day${mode === '1d' ? '' : 's'}`;
            return prepare(actor, who, tool, `Mute finding ${id}, ${f.title}, ${span}, because: ${reason}.`, () => plain(async () => {
              await this.findingAct('mute', f, who, roles, { reason, for: mode });
              return { say: `Muted finding ${id} ${span}.`, finding: id };
            }));
          }
          const no = this.mayFile(roles);
          if (no) throw new McpToolError(`You ${no}.`);
          const opt = this.ticketChoices(f).options[0];
          if (!opt) throw new McpToolError(`No repository takes a ticket for finding ${id}; file it in dop.`);
          return prepare(actor, who, tool, `File a ticket for finding ${id}, ${f.title}, in ${opt.repo}.`, () => plain(async () => {
            const r = await this.findingAct('ticket', f, who, roles, { repo: opt.repo }) as { ticket?: string; key?: string };
            return { say: `Filed ${r.ticket ?? r.key ?? 'the ticket'} for finding ${id}.`, finding: id, ...r };
          }));
        }
        case 'create_issue': {
          const chat = this.o.chat, issues = this.o.chatIssues;
          if (!chat || !issues) throw new McpToolError('Issues from the chat are not set up in this install.');
          const last = [...chat.list(who.name).chats].sort((x, y) => y.at - x.at)[0];
          if (!last) throw new McpToolError('You have no conversation in dop to file an issue from; start one in dop first.');
          const opts = await plain(() => issues.options(who.name, last.id));
          if (opts.blocked) throw new McpToolError(`Nothing is filed now: ${opts.blocked}.`);
          const target = opts.targets.find((x) => x.id === (str('target', 120) || opts.default));
          if (!target || target.pattern) throw new McpToolError(`Pick a tracker: ${spokenList(opts.targets.filter((x) => !x.pattern).map((x) => `${x.id} (${x.label})`), 5) || 'none is set up'}.`);
          // take: dop starts on it at once, as the dashboard's "Create — dop takes it" (the label its intake takes)
          const take = a.take === undefined || a.take === null || a.take === false || a.take === 'false' ? false : a.take === true || a.take === 'true' ? true : undefined;
          if (take === undefined) throw new McpToolError('take is true or false.');
          const unread = take ? unreadReason(target) : undefined;
          if (unread) throw new McpToolError(`${unread} Create it without take, or in a repository an intake of this profile reads.`);
          // the service of the task dop takes: the caller's explicit field (checked), else the conversation's own page
          const asked = str('service', 63) || undefined;
          if (asked && !take) throw new McpToolError('service goes with take: true (it is the service of the task dop takes).');
          const kv = this.o.knowledge;
          if (asked) { if (!kv) throw new McpToolError('this install keeps no knowledge: leave service out'); try { kv.checkService(asked); } catch (e) { throw new McpToolError((e as Error).message); } }
          const svc = take && kv ? asked ?? kv.serviceOfContext(last.context)?.service : undefined;
          let title = str('title', 255), body = str('body', 20_000), once: string = randomUUID();
          if (!title) { const d = await plain(() => issues.draft(who.name, last.id)); title = d.title; body = body || d.body; once = d.once; }
          const takes = take ? `, and dop takes it now (label “${target.dopLabel}”, intake ${target.intake}${svc ? `, service ${svc}` : ''})` : '';
          return prepare(actor, who, tool, `Create an issue in ${target.label} from your conversation "${last.title.slice(0, 80)}": "${title.slice(0, 200)}"${takes}.${opts.tier === 'W1' ? ` It then waits for an approver (W1)${take ? '; dop takes it once it is filed' : ''}.` : ''}`, () => plain(async () => {
            const r = await issues.create(who.name, roles, { chat: last.id, once, target: target.id, title, body, labels: [], dop: take });
            if (r.state === 'created' && svc && kv) kv.setTaskService(who.name, r.key, svc, { via: asked ? 'mcp' : 'chat', preset: true, ...(asked ? {} : { why: `from the conversation, created by ${who.name}` }) });
            return r.state === 'created'
              ? { say: `Created ${r.key}${take ? '; dop takes it now' : ''}${svc ? `, service ${svc}` : ''}.`, ...r, take, ...(svc ? { service: svc } : {}) }
              : { say: `The issue waits for an approver in dop${take ? '; dop takes it once it is filed' : ''}.`, state: 'waiting', take, open: linkOf(actor, 'inbox/needs') };
          }), undefined, { take, target: target.id, ...(take ? { label: target.dopLabel, intake: target.intake } : {}), ...(svc ? { service: svc } : {}) });
        }
        default: throw new McpToolError(`unknown control tool ${tool}`);
      }
    };

    return {
      waiting, brief: () => brief(), status, explain, act,
      confirm: async (actor, id) => {
        const who = this.voiceWho(actor);
        let p;
        try { p = this.confirmations.take(id, who.name, actor.person!.grant); } catch (e) {
          audit(actor, 'confirm', 'refused', { why: (e as Error).message.slice(0, 200) });
          throw new McpToolError((e as Error).message);
        }
        quota(actor);
        try {
          const out = await p.run();
          audit(actor, p.tool, 'done', { confirm: p.id });
          return out;
        } catch (e) {
          audit(actor, p.tool, 'failed', { confirm: p.id, why: (e as Error).message.slice(0, 300) });
          throw new McpToolError((e as Error).message);
        }
      },
      cancel: (actor, id) => {
        const who = this.voiceWho(actor);
        const ok = this.confirmations.cancel(id, who.name);
        if (ok) audit(actor, 'cancel', 'cancelled', { confirm: id });
        return { say: ok ? 'Cancelled; nothing was done.' : 'There was nothing waiting with that id.' };
      },
    };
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
          // why this playbook (and agent): one line, and what else was offered or left out
          ...(v.triage?.playbook ? { chose: red(choseLine(v.triage)), triage: { playbook: v.triage.playbook, agent: v.triage.agent, why: v.triage.why ? red(v.triage.why) : null, offered: v.triage.offered.map((o) => o.name), leftOut: v.triage.leftOut.map((x) => ({ name: x.name, why: red(x.why) })), ...(v.triage.fallback ? { fallback: v.triage.fallback.playbook } : {}) } } : {}),
          spentUsd: v.spent,
          // why it is not moving (task-why.ts): who it waits on, the cause, since when, what to press and who may
          ...(v.why ? { why: mcpWhy(v.why, this.now(), (hash) => (/^(task|inbox\/(tasks|jobs))\//.test(hash) ? taskLinkOf(this.catalogue, ws, key) ?? `#${hash}` : `#${hash}`), red) } : {}),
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
          note: 'Approvals are made by this profile\'s own people: in the dashboard, or by voice through their own Claude connector (approve_step, then confirm); nothing approves through an MCP token.',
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
      pods: async (namespace) => {
        if (namespace !== undefined && !/^[a-z0-9-]{1,63}$/.test(namespace)) throw new McpToolError('namespace is a Kubernetes namespace name: a-z, 0-9 and -, at most 63 characters');
        const kube = inCluster();
        if (!kube) throw new McpToolError('core does not run in a Kubernetes cluster, so there are no pods to list');
        type Container = { restartCount?: number; state?: { waiting?: { reason?: string }; terminated?: { reason?: string } } };
        type Pod = { metadata?: { name?: string; namespace?: string }; status?: { phase?: string; reason?: string; conditions?: { type: string; status: string; reason?: string }[]; initContainerStatuses?: Container[]; containerStatuses?: Container[] } };
        const path = namespace ? `/api/v1/namespaces/${namespace}/pods` : '/api/v1/pods';
        const byNs = new Map<string, { running: number; total: number }>();
        // only the fields named here leave: a pod's spec, env, annotations, images and labels never do
        const notReady: { namespace: string; name: string; phase: string; reason: string | null; restarts: number }[] = [];
        let total = 0, running = 0, finished = 0, unready = 0, next = '';
        for (let page = 0; page < 20 && (page === 0 || next); page++) {
          const r = await kube.get(`${path}?limit=500${next ? `&continue=${encodeURIComponent(next)}` : ''}`)
            .catch((e: Error) => { throw new McpToolError(`the pods cannot be read (${e.message.slice(0, 100)})`); });
          if (r.status === 403) throw new McpToolError('dop may not list pods: apply the read rights with dop operators access cluster');
          if (r.status !== 200) throw new McpToolError(`the pods cannot be read (HTTP ${r.status})`);
          const body = r.body as { metadata?: { continue?: string }; items?: Pod[] } | undefined;
          const items = body?.items;
          if (!Array.isArray(items)) throw new McpToolError('the pods cannot be read (the answer is not a list of pods)');
          for (const { metadata, status } of items) {
            const phase = status?.phase ?? 'Unknown';
            if (phase === 'Succeeded') { finished++; continue; }
            const ns = metadata?.namespace ?? namespace ?? '';
            const n = byNs.get(ns) ?? { running: 0, total: 0 };
            byNs.set(ns, n);
            total++; n.total++;
            if (phase === 'Running') { running++; n.running++; }
            const ready = status?.conditions?.find((c) => c.type === 'Ready');
            if (ready?.status === 'True') continue;
            unready++;
            if (notReady.length >= 20) continue;
            const init = status?.initContainerStatuses ?? [], main = status?.containerStatuses ?? [];
            // an init container that completed, and the containers that wait for one, do not say why
            const why = [...init.filter((c) => c.state?.terminated?.reason !== 'Completed'), ...main]
              .map((c) => c.state?.waiting?.reason ?? c.state?.terminated?.reason).find((x) => x && x !== 'PodInitializing');
            notReady.push({
              namespace: ns, name: metadata?.name ?? '', phase,
              reason: why ?? status?.reason ?? ready?.reason ?? status?.conditions?.find((c) => c.status !== 'True' && c.reason)?.reason ?? null,
              restarts: [...init, ...main].reduce((s, c) => s + (c.restartCount ?? 0), 0),
            });
          }
          next = body?.metadata?.continue ?? '';
        }
        const inNs = [...byNs.values()].filter((n) => n.running).length;
        const where = namespace ? ` in ${namespace}` : running ? ` in ${inNs} ${inNs === 1 ? 'namespace' : 'namespaces'}` : '';
        return {
          say: `${running || 'No'} ${running === 1 ? 'pod runs' : 'pods run'}${where}${unready ? `, ${unready} ${unready === 1 ? 'is' : 'are'} not ready` : running ? ', all are ready' : ''}${next ? '; the numbers are partial, there are more pods than dop reads at once' : ''}`,
          total, running, finished, namespaces: [...byNs].map(([name, n]) => ({ name, running: n.running, total: n.total })), notReady,
        };
      },
      knowledge: (query, limit) => this.o.knowledge ? this.o.knowledge.search(query, limit) : [],
      comment: (actor, key, text, kind) => {
        const t = mine(key);
        if (!t) throw new Error(`no task ${key} in this profile`);
        if (t.state === 'Done' || t.state === 'Failed') throw new Error(`${key} is ${t.state}: open a new task instead`);
        if (!store.takeQuota(`mcp-write:${actor.name}`, 1, 30, 30 / 3600)) throw new Error('at most 30 messages and new tasks an hour for one caller');
        const id = `${actor.name}-${createHash('sha256').update(`${key}\0${text}\0${this.now()}\0${Math.random()}`).digest('hex').slice(0, 12)}`;
        store.audit({ task: key, actor: actor.name, kind: 'ticket.comment', data: { id, author: actor.name, at: this.now(), text: red(text).slice(0, 4000), via: actor.person ? 'claude' : actor.name.split(':')[0], ...(kind === 'plan' ? { proposal: 'plan' } : {}) } });
        // a question dop asked waits for this answer: the task goes on
        if (t.state === 'Clarifying' || t.state === 'Waiting') void this.kick(key);
        return { task: key, id, note: kind === 'plan' ? 'written on the task; the planner considers it, the tiers decide what waits for approval' : 'written on the task' };
      },
      openTask: (actor, i) => {
        // the caller's explicit service, checked before anything is opened; never read from the ticket's text
        const kv = i.service ? this.o.knowledge : undefined;
        if (i.service && !kv) throw new Error('this install keeps no knowledge: open it without service');
        if (i.service) { try { kv!.checkService(i.service); } catch (e) { throw new Error((e as Error).message); } }
        if (!store.takeQuota(`mcp-write:${actor.name}`, 1, 30, 30 / 3600)) throw new Error('at most 30 messages and new tasks an hour for one caller');
        const prefix = actor.name.startsWith('hyperhands:') ? 'HH' : 'MCP';
        const re = new RegExp(`^${prefix}-(\\d+)$`);
        const n = 1 + Math.max(0, ...store.listTasks({ workspace: ws }).map((t) => Number(re.exec(t.key)?.[1] ?? 0)));
        const key = `${prefix}-${n}`;
        const t = this.o.operator.intake({ key, title: i.title, ...(i.body ? { body: i.body } : {}), requester: actor.name }, actor.name);
        if (!t) throw new Error(`${key} was taken already; try again`);
        if (i.service) kv!.setTaskService(actor.name, key, i.service, { via: 'mcp' });
        void this.kick(key);
        return { task: key, state: t.state, ...(i.service ? { service: i.service, say: `Opened ${key} for the service ${i.service}.` } : {}) };
      },
      writesBlocked: () => {
        const ro = this.o.licence ? readOnlyReason(this.o.licence()) : undefined;
        if (ro) return ro;
        return store.isDenied([`workspace:${ws}`]) ? 'the kill switch is on' : undefined;
      },
      audit: (actor, kind, data, task) => { store.audit({ actor, kind, data, ...(task ? { task } : {}) }); },
      decisions: this.mcpDecisions(),
      work: this.mcpWork(),
      voice: this.mcpVoice(),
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
    if (!m || !m.enabled) throw new HttpError(409, 'no monitoring connection here: add one in Connections → All sign-ins');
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
  /**
   * Who may join clusters, link the team service, make MCP and source tokens, disconnect someone's Claude connector
   * (owner 2026-12-31, as connections since #580): the Policy's approvers.connections, else its W1 approvers; anyone
   * only when it names neither. A token (or a dashboard session opened with one, or an OAuth client) needs the role on
   * itself: its name never counts, and with nobody named only people may.
   */
  private mayConnect(who: Who, roles: string[], what = 'change connections'): void {
    if (this.o.noAuth) return;
    const allowed = connectionChangers(this.catalogue, this.o.workspace);
    if (this.callerKind(who).token) {
      if (!allowed.length || !who.roles.some((r) => allowed.includes(r))) throw new HttpError(403, `the API token ${who.name} may not ${what}: ${allowed.length ? `it needs the role ${allowed.join(' or ')}` : 'the Policy names no connections or W1 approvers, so only people may'}`);
      return;
    }
    if (allowed.length && ![who.name, ...roles].some((r) => allowed.includes(r))) throw new HttpError(403, `${who.name} may not ${what} (${allowed.join(', ')} may)`);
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
    // control is never a static token's: only a person's Claude connector grant carries it (oauth.ts)
    const bad = asked.filter((x) => !isMcpScope(x) || x === 'control');
    if (bad.length) throw new HttpError(400, `unknown scope ${bad.join(', ')} (${STATIC_SCOPES.join(', ')}; control only through the Claude connector)`);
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

  /** The inputs of an agent's Tools rows (agent-tools.ts): its servers, credentials and their state, repositories, proposals. */
  private toolInputs(agent: string): { entry: NonNullable<ReturnType<Catalogue['find']>>; input: Parameters<typeof agentToolRows>[0] } {
    const entry = this.catalogue.find('Agent', agent, this.o.workspace);
    if (!entry || !entry.resource) throw new HttpError(404, `no agent ${agent} in this profile`);
    const servers = new Map([...this.mine<ToolServer>('ToolServer')].map(([n, t]) => [n, t.spec]));
    const creds = new Map([...this.mine<Credential>('Credential')].map(([n, c]) => [n, c.spec]));
    let items: { kind: string; name: string; state: string; reason: string }[] = [];
    try {
      items = servicesView({ workspace: this.o.workspace, catalogue: this.catalogue, connections: this.o.connections ? this.o.connections.list() : [], intakes: this.o.connections ? this.o.connections.intakes() : [], health: this.o.health?.() ?? [] }).services.flatMap((x) => x.items);
    } catch { /* no state: the rows say nothing about sign-ins being ok */ }
    let repos: { repo: string; host: string }[] = [];
    try { repos = repositoriesView({ catalogue: this.catalogue, workspace: this.o.workspace, tree: this.o.knowledge?.tree() ?? new KnowledgeTree(this.catalogue, this.o.workspace) }).repos.map((r) => ({ repo: r.repo, host: r.host })); } catch { /* none */ }
    const pend = this.o.settings?.pendingFor('Agent', agent, entry.workspace || undefined);
    const pendingServers = new Map<string, number>();
    for (const b of builtinServers()) { const x = this.o.settings?.pendingFor('ToolServer', b.name, this.o.workspace); if (x) pendingServers.set(b.name, x.id); }
    return {
      entry,
      input: {
        agent: (entry.resource as Agent).spec, servers, creds, repos, pendingServers,
        credState: (n) => { const i = items.find((x) => x.kind === 'Credential' && x.name === n); return i ? { state: i.state, reason: i.reason } : undefined; },
        ...(pend ? { pending: { id: pend.id, tools: ((pend.doc as { spec?: Agent['spec'] }).spec ?? {}).tools } } : {}),
      },
    };
  }

  private agentToolRows(agent: string): AgentToolRow[] { return agentToolRows(this.toolInputs(agent).input); }

  /** The rows as this viewer sees them: may they approve a waiting proposal here, and does it still fit. */
  private agentToolRowsFor(agent: string, who: Who): AgentToolRow[] {
    const rows = this.agentToolRows(agent);
    const viewer = { ...this.proposalViewer(who), roles: [who.name, ...who.roles] };
    const servers = this.toolInputs(agent).input.servers;
    for (const r of rows) {
      if (!r.pending || !this.o.settings || r.builtin) continue;
      const base = this.o.settings.proposalBase(r.pending.id) as { spec?: Agent['spec'] } | undefined;
      const spec = servers.get(r.server);
      const from = base && spec ? levelOf((base.spec?.tools ?? []).find((t) => t.server === r.server)?.allow, spec) : undefined;
      r.pending = { ...r.pending, mayApprove: this.o.settings.mayApproveId(r.pending.id, viewer), stale: this.o.settings.isStale(r.pending.id), ...(from && from !== r.level ? { from } : {}) };
    }
    return rows;
  }

  /** How this viewer's tool switches are saved: at once (direct) or as a proposal, and why. */
  private toolGrantsView(who: Who): { toolGrants: { mode: 'direct' | 'propose'; you: boolean; why: string } } {
    const mode = this.toolGrantsMode();
    const you = mode === 'direct' && this.anyoneOf(who);
    const why = this.twoPerson().on ? 'the two-person rule is on: giving more waits for a second person'
      : mode === 'propose' ? 'the Policy keeps tool grants as proposals (approvals.toolGrants: propose)'
        : you ? 'you may approve it yourself: a switch applies at once' : 'only a person signed in with a one-time code applies a switch at once; this sign-in proposes';
    return { toolGrants: { mode, you, why } };
  }

  // ---------------------------------------------------------------- Connect a system (connect-system.ts)
  private credStates(): (n: string) => { state: string; reason: string } | undefined {
    let items: { kind: string; name: string; state: string; reason: string }[] = [];
    try {
      items = servicesView({ workspace: this.o.workspace, catalogue: this.catalogue, connections: this.o.connections ? this.o.connections.list() : [], intakes: this.o.connections ? this.o.connections.intakes() : [], health: this.o.health?.() ?? [] }).services.flatMap((x) => x.items);
    } catch { /* no state */ }
    return (n) => { const i = items.find((x) => x.kind === 'Credential' && x.name === n); return i ? { state: i.state, reason: i.reason } : undefined; };
  }

  private connectCtx(): BundleContext {
    const spec = <T extends { spec: unknown }>(kind: string) => new Map([...this.mine<T>(kind)].map(([n, r]) => [n, r.spec as T['spec']]));
    const agents = new Map<string, { spec: Agent['spec'] } & Record<string, unknown>>();
    for (const [n] of this.mine<Agent>('Agent')) {
      const e = this.catalogue.find('Agent', n, this.o.workspace);
      const cur = e ? this.settings().resource('Agent', n, e.workspace || undefined) : undefined;
      if (cur?.doc) agents.set(n, structuredClone(cur.doc) as { spec: Agent['spec'] } & Record<string, unknown>);
    }
    return {
      workspace: this.o.workspace, templates: this.templating((t) => t.catalogue),
      creds: spec<Credential>('Credential'), servers: spec<ToolServer>('ToolServer'), intakes: spec<Intake>('Intake'), sources: spec<Source>('Source'), agents,
      exists: (kind, name) => this.settings().has(kind, name),
    };
  }

  private connectCards(): ConnectionCard[] {
    const ctx = this.connectCtx();
    const agents = new Map([...ctx.agents].map(([n, d]) => [n, d.spec]));
    const refs = (c: string) => [...this.mine<{ spec: Record<string, unknown> }>('Playbook')].filter(([, r]) => JSON.stringify(r.spec).includes(`"${c}"`)).map(([n]) => `Playbook ${n}`);
    return connectionCards({ creds: ctx.creds, servers: ctx.servers, intakes: ctx.intakes, sources: ctx.sources, agents, credState: this.credStates(), refs });
  }

  /** Connections: one card per system, the sign-ins only models use (Models) and the ones nothing uses. */
  private connectSystems(who: Who): SystemsView {
    const ctx = this.connectCtx();
    const agents = new Map([...ctx.agents].map(([n, d]) => [n, d.spec]));
    const refs = (c: string) => [...this.mine<{ spec: Record<string, unknown> }>('Playbook')].filter(([, r]) => JSON.stringify(r.spec).includes(`"${c}"`)).map(([n]) => `Playbook ${n}`);
    let found: { via: string; state?: string; exists?: boolean }[] = [];
    if (this.o.cliCreds && !isSeat(who.name)) { try { found = (this.o.cliCreds.view({ canConnect: this.directPerson(who) }) as { items: typeof found }).items; } catch { /* none */ } }
    const connections = this.o.connections ? this.o.connections.list().map((c) => ({ name: c.name, provider: c.provider, title: c.title, usedBy: c.usedBy, ...(typeof c.public?.route === 'string' ? { route: c.public.route } : {}) })) : [];
    // how each reader does: a Source by its last read or push, an Intake by whether its sign-in is there
    let intakes: { name: string; connected: boolean; note: string }[] = [];
    try { intakes = this.o.connections?.intakes() ?? []; } catch { /* no state */ }
    const readState = (kind: 'Intake' | 'Source', name: string): ReadState | undefined => {
      if (kind === 'Source') {
        const st = this.o.sources?.state(name);
        return st ? { state: st.ok ? 'ok' : 'failing', at: st.at, ...(st.note ? { reason: st.note } : {}), ...(st.pushedAt ? { pushedAt: st.pushedAt } : {}) } : undefined;
      }
      const it = intakes.find((x) => x.name === name);
      return it ? { state: it.connected ? 'ok' : 'unset', reason: it.note } : undefined;
    };
    const modelConfigs = new Map([...this.mine<ModelConfig>('ModelConfig')].map(([n, r]) => [n, { model: r.spec.model, route: r.spec.route, ...(r.spec.credential ? { credential: r.spec.credential } : {}) }]));
    const modelProviders = new Map([...this.mine<ModelProvider>('ModelProvider')].map(([n, r]) => [n, r.spec.credential ? { credential: r.spec.credential } : {}]));
    const v = systemsView({ creds: ctx.creds, servers: ctx.servers, intakes: ctx.intakes, sources: ctx.sources, agents, credState: this.credStates(), refs, connections, found, readState, modelConfigs, modelProviders, now: this.now() });
    // each tool server: how many read and write tools it has (Read + write off says why), and a waiting proposal of
    // an agent for it, with whether this viewer may approve it here
    const viewer = { ...this.proposalViewer(who), roles: [who.name, ...who.roles] };
    const pend = new Map<string, { id: number; tools: Agent['spec']['tools'] }>();
    for (const [n, d] of ctx.agents) {
      const x = this.o.settings?.pendingFor('Agent', n, (d.metadata as { workspace?: string } | undefined)?.workspace || undefined);
      if (x) pend.set(n, { id: x.id, tools: ((x.doc as { spec?: Agent['spec'] }).spec ?? {}).tools });
    }
    const tg = this.toolGrantsView(who).toolGrants;
    for (const g of v.systems) {
      g.toolGrants = tg;
      for (const t of g.tools) {
        const spec = ctx.servers.get(t.server);
        if (!spec) continue;
        const p = presetOf(spec);
        t.reads = p.read.length; t.writes = p.write.length; t.type = spec.type;
        if (!p.write.length) { const w = g.tools.filter((x) => x.server !== t.server && ctx.servers.get(x.server) && presetOf(ctx.servers.get(x.server)!).write.length).map((x) => x.server); if (w.length) t.writeIn = w; }
        for (const [n, pd] of pend) {
          const cur = t.agents.find((a) => a.name === n);
          const lv = levelOf((pd.tools ?? []).find((x) => x.server === t.server)?.allow, spec);
          if (lv === (cur?.level ?? 'off')) continue;
          const pending = { id: pd.id, level: lv, mayApprove: this.o.settings!.mayApproveId(pd.id, viewer), stale: this.o.settings!.isStale(pd.id) };
          if (cur) cur.pending = pending; else t.agents.push({ name: n, level: 'off', pending });
        }
      }
    }
    return v;
  }

  private async connectView(who: Who) {
    const ctx = this.connectCtx();
    const st = this.credStates();
    let found: { id: string; via: string; title: string; credentialName?: string; state: string; exists?: boolean; cannot?: string }[] = [];
    let helper = false;
    if (this.o.cliCreds && !isSeat(who.name)) {
      try { const v = this.o.cliCreds.view({ canConnect: this.directPerson(who) }) as { helper: boolean; items: typeof found }; helper = v.helper; found = v.items; } catch { /* none */ }
    }
    const conns = this.o.connections ? this.o.connections.list() : [];
    const tc = ctx.templates;
    const asks = (id: string | undefined, names: string[] = []) => {
      const t = id ? tc.templates.find((x) => x.id === id) : undefined;
      return t ? t.inputs.filter((i) => names.includes(i.name)) : [];
    };
    return {
      canConnect: this.directPerson(who), helper,
      agents: [...ctx.agents].map(([n, d]) => ({ name: n, title: String((d.metadata as { title?: string } | undefined)?.title ?? (d.spec as { title?: string }).title ?? n), role: d.spec.role })),
      systems: SYSTEMS.map((sys) => ({
        id: sys.id, title: sys.title, line: sys.line, provider: sys.provider ?? null, noSignIn: !!sys.noSignIn,
        credentials: [...ctx.creds].filter(([, c]) => systemOf(c)?.id === sys.id).map(([n, c]) => ({ name: n, type: c.type, how: signInHow(c), store: typeof c.source?.store === 'string' ? c.source.store : null, ...(st(n) ?? { state: 'unknown', reason: 'not checked yet' }) })),
        found: found.filter((x) => (sys.via ?? []).includes(x.via)).map((x) => ({ id: x.id, title: x.title, credential: x.credentialName ?? null, state: x.state, exists: !!x.exists, ...(x.cannot ? { cannot: x.cannot } : {}) })),
        canStore: !!sys.credential,
        connections: sys.provider ? conns.filter((c) => c.provider === sys.provider || (sys.id === 'github' && c.provider === 'github-app')).map((c) => c.name) : [],
        credentialAsks: asks(sys.credential?.template, sys.credential?.asks),
        reads: sys.reads ? { what: sys.reads.what, kind: sys.reads.kind, asks: asks(sys.reads.template, sys.reads.asks) } : null,
        tools: sys.tools ? { asks: asks(sys.tools.template, sys.tools.asks) } : null,
      })),
    };
  }

  private async connectSave(who: Who, roles: string[], b: Record<string, unknown>) {
    const dry = b.dry === true;
    const req: BundleRequest = {
      system: String(b.system ?? ''),
      ...(typeof b.credential === 'string' && b.credential ? { credential: b.credential } : {}),
      ...(b.newCredential && typeof b.newCredential === 'object' ? { newCredential: b.newCredential as BundleRequest['newCredential'] } : {}),
      reads: b.reads && typeof b.reads === 'object' ? b.reads as BundleRequest['reads'] : null,
      tools: b.tools && typeof b.tools === 'object' ? { ...(b.tools as NonNullable<BundleRequest['tools']>), agents: Array.isArray((b.tools as { agents?: unknown }).agents) ? ((b.tools as { agents: unknown[] }).agents).map(String) : [] } : null,
    };
    const cli = typeof b.cli === 'string' ? b.cli : '';
    let ctx = this.connectCtx();
    let connected: { credential: string; status: string; proposal?: number } | undefined;
    if (cli) {
      if (!this.o.cliCreds) throw new HttpError(404, 'credentials from local CLIs are not in this install');
      const v = this.o.cliCreds.view({ canConnect: this.directPerson(who) }) as { items: { id: string; credentialName?: string; credentialType?: string; state: string; exists?: boolean }[] };
      const x = v.items.find((i) => i.id === cli);
      if (!x || !x.credentialName) throw new HttpError(404, `no sign-in ${cli} found on this machine`);
      if (x.state === 'connected' && x.exists) req.credential = x.credentialName;
      else if (dry) { req.credential = x.credentialName; ctx = { ...ctx, creds: new Map(ctx.creds).set(x.credentialName, { type: (x.credentialType ?? 'github-token') as Credential['spec']['type'], source: { cli: cli.split(':')[0] } } as unknown as Credential['spec']) }; }
      else {
        this.directOnly(who);
        let r: Awaited<ReturnType<NonNullable<ApiOptions['cliCreds']>['connect']>>;
        try { r = await this.o.cliCreds.connect(who.name, roles, [cli]); } catch (e) { throw new HttpError(409, (e as Error).message); }
        if (r.failed.length) throw new HttpError(409, r.failed[0]!);
        connected = r.connected[0];
        if (!connected) throw new HttpError(409, 'nothing was connected');
        if (connected.status === 'proposed') return { status: 'proposed', id: connected.proposal, items: [{ kind: 'Credential', name: connected.credential, status: 'proposed' }], note: 'the sign-in waits for approval: connect the rest once it is approved' };
        req.credential = connected.credential;
        ctx = this.connectCtx();
      }
    }
    let plan;
    try { plan = planBundle(req, ctx); } catch (e) { throw new HttpError(400, (e as Error).message); }
    if (Object.keys(plan.problems).length) throw new HttpError(422, Object.values(plan.problems).join('; '), {}, { problems: plan.problems });
    const parts = plan.parts.map((x) => ({ kind: x.kind, name: x.name, isNew: x.isNew, what: x.what }));
    const why = (typeof b.why === 'string' && b.why.trim()) || `connect ${plan.system.title}${plan.credential ? ` (${plan.credential})` : ''}`;
    if (dry) {
      if (!plan.parts.length) return { dry: true, parts, credential: plan.credential, server: plan.server ?? null, reads: plan.reads ?? null, approval: false };
      const docs = plan.parts.map((x) => x.doc);
      const checks = docs.map((d, i) => this.settings().check({ doc: d }, docs.filter((_, j) => j !== i)));
      const w1 = checks.filter((c) => c.ok && !c.unchanged && c.tier === 'W1');
      // only the agents' tool grants need approval, and this person's switches apply at once: no proposal either
      const direct = w1.length > 0 && w1.every((c) => c.kind === 'Agent') && this.toolDirect(who);
      return { dry: true, credential: plan.credential, server: plan.server ?? null, reads: plan.reads ?? null, approval: w1.length > 0 && !direct, ...(direct ? { direct: true } : {}),
        parts: parts.map((x, i) => ({ ...x, tier: checks[i]!.tier, unchanged: checks[i]!.unchanged, errors: [...checks[i]!.errors, ...checks[i]!.breaks] })) };
    }
    if (!plan.parts.length) return { status: connected ? 'running' : 'unchanged', credential: plan.credential, items: connected ? [{ kind: 'Credential', name: connected.credential, status: 'saved' }] : [] };
    try {
      const r = this.settings().saveBundle(plan.parts.map((x) => x.doc), who.name, why, this.toolDirect(who) ? { ...this.proposalViewer(who), roles } : undefined);
      return { ...r, credential: plan.credential, server: plan.server ?? null, reads: plan.reads ?? null, items: [...(connected ? [{ kind: 'Credential', name: connected.credential, status: 'saved', isNew: true, tier: 'now', changes: [] }] : []), ...r.items] };
    } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
  }

  /** Remove a connection: all of it or the parts named; a Credential something else still names is kept. */
  private connectRemove(who: Who, b: Record<string, unknown>) {
    const cred = typeof b.credential === 'string' ? b.credential : null;
    const card = this.connectCards().find((c) => c.credential === cred && (cred || c.tools.some((t) => t.server === b.server)));
    if (!card) throw new HttpError(404, cred ? `no connection of ${cred}` : 'no such connection');
    const parts = b.parts === 'all' ? 'all' : Array.isArray(b.parts) ? (b.parts as { kind?: unknown; name?: unknown }[]).map((x) => ({ kind: String(x.kind), name: String(x.name) })) : [];
    if (parts !== 'all' && !parts.length) throw new HttpError(400, 'parts: "all" or the parts to remove');
    const plan = removalPlan(card, parts);
    const why = (typeof b.why === 'string' && b.why.trim()) || `removed from the connection${cred ? ` ${cred}` : ''}`;
    const done: { kind: string; name: string; status: string }[] = [];
    const ctx = this.connectCtx();
    for (const a of [...new Set(plan.grants.map((g) => g.agent))]) {
      const doc = ctx.agents.get(a);
      if (!doc) continue;
      for (const g of plan.grants.filter((x) => x.agent === a)) { const sp = ctx.servers.get(g.server); if (sp) withLevel(doc, g.server, 'off', sp, ctx.creds, ctx.servers); }
      if (cred && plan.remove.some((r) => r.kind === 'Credential') && (doc.spec.credentials ?? []).includes(cred)) { doc.spec.credentials = doc.spec.credentials!.filter((c) => c !== cred); if (!doc.spec.credentials.length) delete doc.spec.credentials; }
      try { const r = this.settings().save({ doc }, who.name, why); done.push({ kind: 'Agent', name: a, status: r.status === 'proposed' ? 'proposed' : 'saved' }); } catch (e) { throw new HttpError(422, `Agent ${a}: ${(e as Error).message}`); }
    }
    for (const r of plan.remove) {
      const e = this.catalogue.find(r.kind as 'Credential', r.name, this.o.workspace);
      try { this.settings().remove(r.kind, r.name, e?.workspace || undefined, who.name, why); done.push({ ...r, status: 'removed' }); } catch (x) {
        if (r.kind === 'Credential') { done.push({ ...r, status: 'kept' }); return { done, keep: `kept: ${(x as Error).message}` }; }
        throw new HttpError(422, `${r.kind} ${r.name}: ${(x as Error).message}`);
      }
    }
    return { done, ...(plan.keep ? { keep: plan.keep } : {}) };
  }

  /**
   * One switch: the server at off, read or write (its scope with it). A built-in server the profile lacks is added
   * first (a proposal when it gives more: then the agent waits for it). Everything through Settings' save.
   */
  /**
   * How an agent's tool switch that gives more is saved (owner 2026-12-29): `direct` applies
   * it at once when the person clicking may approve it themselves, `propose` keeps it a proposal. The Policy's
   * `approvals.toolGrants` (default direct); with the two-person rule on, always propose.
   */
  toolGrantsMode(): 'direct' | 'propose' {
    if (this.twoPerson().on) return 'propose';
    return (this.policySpec() as { approvals?: { toolGrants?: 'direct' | 'propose' } } | undefined)?.approvals?.toolGrants === 'propose' ? 'propose' : 'direct';
  }

  /**
   * Does a tool switch of this caller apply at once: the mode is direct and the caller is a person signed in with a
   * code who may approve any change (anyoneOf: never a token, a token's browser, MCP, an agent or a seat). Whether they
   * may approve this exact change is still asked of the approval rules when it is saved (Settings.saveDirect).
   */
  private toolDirect(who: Who): boolean {
    return this.toolGrantsMode() === 'direct' && this.anyoneOf(who);
  }

  /**
   * One tool switch of an agent. `opts.direct`: the caller's switch may apply at once (toolDirect); `opts.restore`: Undo,
   * the server's grant as it was in version N of the Agent; `opts.replaces`: Approve here, for proposal #id of this
   * agent (approved when it still fits, else withdrawn and its grant of this server applied in its place).
   */
  private setAgentTool(who: Who, agent: string, server: string, level: string, repositories: string[] | null | undefined, why?: string, opts: { direct?: boolean; restore?: number; replaces?: number } = {}): { status: string; id?: number; version?: number; server: string; level: string; step?: 'server'; direct?: boolean; before?: number; was?: string; replaced?: string } {
    const roles = [who.name, ...who.roles];
    if (opts.restore === undefined && opts.replaces === undefined && !['off', 'read', 'write'].includes(level)) throw new HttpError(400, 'level is off, read or write');
    if (!server) throw new HttpError(400, 'server: the ToolServer');
    let { entry, input } = this.toolInputs(agent);
    const viewer = { ...this.proposalViewer(who), roles };
    if (opts.replaces !== undefined) {
      const id = opts.replaces;
      if (!input.pending || input.pending.id !== id) throw new HttpError(409, `#${id} is not a waiting proposal of ${agent}`);
      if (!this.settings().mayApproveId(id, viewer)) throw new HttpError(403, `${who.name} may not approve #${id}`);
      const pg = (input.pending.tools ?? []).find((t) => t.server === server);
      if (!this.settings().isStale(id)) {
        try {
          const r = this.settings().approve(id, who.name, roles, 'approved from the Tools switch', undefined, this.anyoneOf(who));
          return { status: r.status, version: (r as { version?: number }).version, server, level: input.servers.get(server) ? levelOf(pg?.allow, input.servers.get(server)!) : 'custom' };
        } catch (e) { throw new HttpError(e instanceof SoloError || (e as { code?: string }).code === 'forbidden' || /may not/.test((e as Error).message) ? 403 : 409, (e as Error).message); }
      }
      // the agent changed since #id was proposed (a switch in the meantime): Approve would refuse it. A person who
      // applies switches directly takes its grant of this server instead, and #id is withdrawn
      if (!opts.direct) throw new HttpError(409, `${agent} changed since #${id} was proposed: withdraw it and switch again`);
      this.settings().reject(id, who.name, `replaced: ${server} applied directly from the Tools switch`);
      ({ entry, input } = this.toolInputs(agent));
      const spec = input.servers.get(server);
      if (!spec) throw new HttpError(404, `no ToolServer ${server} in this profile`);
      return this.grantAs(who, viewer, agent, entry, input, server, spec, pg ? { allow: pg.allow, ...(pg.repositories ? { repositories: pg.repositories } : {}) } : null, why, true, `#${id} applied directly`);
    }
    if (opts.restore !== undefined) {
      // Undo: the server's grant as it was in that version (or none), the rest of the agent as it is now
      const old = this.settings().versionOf('Agent', agent, entry.workspace || undefined, opts.restore) as { spec?: Agent['spec'] } | undefined;
      if (!old) throw new HttpError(404, `Agent ${agent} has no version ${opts.restore}`);
      const spec = input.servers.get(server);
      if (!spec) throw new HttpError(404, `no ToolServer ${server} in this profile`);
      if (input.pending) throw new HttpError(409, `proposal #${input.pending.id} of ${agent} waits for approval: approve or reject it first`);
      // the agent's tools and credentials as they were (a switch may have swapped two servers of one kind)
      const cur = this.settings().resource('Agent', agent, entry.workspace || undefined);
      if (!cur.doc) throw new HttpError(409, `Agent ${agent} does not read: open it in YAML`);
      const doc = structuredClone(cur.doc) as { spec: Agent['spec'] };
      const was = levelOf((input.agent.tools ?? []).find((t) => t.server === server)?.allow, spec);
      const before = this.settings().currentVersion('Agent', agent, entry.workspace || undefined) ?? 0;
      for (const k of ['tools', 'credentials'] as const) { const v = old.spec?.[k]; if (v && v.length) (doc.spec as Record<string, unknown>)[k] = structuredClone(v); else delete doc.spec[k]; }
      const r = this.saveAgent(who, viewer, doc as unknown as Record<string, unknown>, why?.trim() || `undo: ${server} for ${agent} as in v${opts.restore}`, !!opts.direct);
      const level = levelOf((old.spec?.tools ?? []).find((t) => t.server === server)?.allow, spec);
      return { status: r.status, ...(r.status === 'proposed' ? { id: r.id } : { version: (r as { version?: number }).version }), server, level, ...(r.direct ? { direct: true } : {}), ...(before !== undefined ? { before } : {}), was };
    }
    if (input.pending && level !== 'off') throw new HttpError(409, `proposal #${input.pending.id} of ${agent} waits for approval: approve or reject it first`);
    let spec = input.servers.get(server);
    const servers = new Map(input.servers);
    const save = (doc: Record<string, unknown>, reason: string) => {
      try { return this.settings().save({ doc }, who.name, reason); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
    };
    if (!spec) {
      const b = level === 'off' ? undefined : builtinSpec(server, input);
      if (!b) throw new HttpError(404, `no ToolServer ${server} in this profile`);
      // a new server gives nobody anything (its grant is the step below): the normal save, never the direct path
      const r = save({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'ToolServer', metadata: { name: server, workspace: this.o.workspace }, spec: b }, `added for ${agent} from the Tools switch`);
      if (r.status === 'proposed') return { status: 'proposed', id: r.id, server, level, step: 'server' };
      spec = b;
      servers.set(server, b);
    }
    const cur = this.settings().resource('Agent', agent, entry.workspace || undefined);
    if (!cur.doc) throw new HttpError(409, `Agent ${agent} does not read: open it in YAML`);
    const was = levelOf((input.agent.tools ?? []).find((t) => t.server === server)?.allow, spec);
    const before = this.settings().currentVersion('Agent', agent, entry.workspace || undefined) ?? 0;
    const replaced = level === 'off' ? undefined : swappedBy(input.agent, server, spec, servers);
    const doc = structuredClone(cur.doc) as { spec: Agent['spec'] };
    try { withLevel(doc, server, level as 'off' | 'read' | 'write', spec, input.creds, servers, repositories); } catch (e) { throw new HttpError(422, (e as Error).message); }
    const words = level === 'off' ? `${server} taken away from ${agent}` : `${server} at ${level === 'read' ? 'read' : 'read + write'} for ${agent}${repositories?.length ? ` (only ${repositories.join(', ')})` : ''}${replaced ? ` in place of ${replaced}` : ''}`;
    const r = this.saveAgent(who, viewer, doc as unknown as Record<string, unknown>, why?.trim() || words, !!opts.direct);
    return { status: r.status, ...(r.status === 'proposed' ? { id: r.id } : { version: (r as { version?: number }).version }), server, level, ...(r.direct ? { direct: true } : {}), ...(before !== undefined ? { before } : {}), was, ...(replaced ? { replaced } : {}) };
  }

  /** Save an Agent change of a tool switch: directly (saveDirect) when the caller's switches apply at once, else the normal save. */
  private saveAgent(who: Who, viewer: ProposalViewer, doc: Record<string, unknown>, reason: string, direct: boolean): SaveResult & { direct?: boolean } {
    try { return direct ? this.settings().saveDirect({ doc }, viewer, reason) : this.settings().save({ doc }, who.name, reason); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
  }

  /** The agent with one server's grant set as given (null: none), its credential held or not with it (Undo, Approve here). */
  private grantAs(who: Who, viewer: ProposalViewer, agent: string, entry: { workspace?: string }, input: ReturnType<ApiServer['toolInputs']>['input'], server: string, spec: ToolServer['spec'], g: { allow: string[]; repositories?: string[] } | null, why: string | undefined, direct: boolean, words: string, held?: boolean) {
    const cur = this.settings().resource('Agent', agent, entry.workspace || undefined);
    if (!cur.doc) throw new HttpError(409, `Agent ${agent} does not read: open it in YAML`);
    const doc = structuredClone(cur.doc) as { spec: Agent['spec'] };
    const was = levelOf((input.agent.tools ?? []).find((t) => t.server === server)?.allow, spec);
    const before = this.settings().currentVersion('Agent', agent, entry.workspace || undefined) ?? 0;
    const s = doc.spec;
    const other = g ? swappedBy(s, server, spec, input.servers) : undefined;
    const tools = (s.tools ?? []).filter((t) => t.server !== other);
    const at = tools.findIndex((t) => t.server === server);
    if (g) { const grant = { server, allow: g.allow, ...(g.repositories?.length ? { repositories: g.repositories } : {}) }; if (at >= 0) tools[at] = grant; else tools.push(grant); } else if (at >= 0) tools.splice(at, 1);
    if (tools.length) s.tools = tools; else delete s.tools;
    const c = spec.credential;
    if (c && (spec.type === 'cli' || spec.type === 'mcp-stdio') && input.creds.has(c)) {
      const keep = held ?? !!g;
      const set = new Set(s.credentials ?? []);
      if (keep) set.add(c); else if (!tools.some((t) => t.server !== server && input.servers.get(t.server)?.credential === c)) set.delete(c);
      if (set.size) s.credentials = [...set]; else delete s.credentials;
    }
    const r = this.saveAgent(who, viewer, doc as unknown as Record<string, unknown>, why?.trim() || words, direct);
    const level = g ? levelOf(g.allow, spec) : 'off';
    return { status: r.status, ...(r.status === 'proposed' ? { id: r.id } : { version: (r as { version?: number }).version }), server, level, ...(r.direct ? { direct: true } : {}), ...(before !== undefined ? { before } : {}), was };
  }

  /**
   * One Save of the Agent page: the change set over the agent, its playbooks and its connections' credentials
   * (agent-page.ts), through saveBundle. `dry`: each part checked as if the others were in force, nothing saved.
   */
  private saveAgentPage(who: Who, agent: string, b: Record<string, unknown>): unknown {
    const entry = this.catalogue.find('Agent', agent, this.o.workspace);
    if (!entry?.resource) throw new HttpError(404, `no agent ${agent} in this profile`);
    const cur = this.settings().resource('Agent', agent, entry.workspace || undefined);
    if (!cur.doc) throw new HttpError(409, `Agent ${agent} does not read: open it in YAML`);
    const arr = <T>(k: string): T[] | undefined => (b[k] === undefined ? undefined : Array.isArray(b[k]) ? (b[k] as T[]) : (() => { throw new HttpError(400, `${k}: a list`); })());
    const change: AgentChange = {
      ...(b.model === null || typeof b.model === 'string' ? { model: b.model as string | null } : {}),
      ...(arr('tools') ? { tools: arr<NonNullable<AgentChange['tools']>[number]>('tools')!.map((t) => { if (!['off', 'read', 'w0', 'write'].includes(String(t?.level))) throw new HttpError(400, 'tools[].level: off, read, w0 or write'); return { server: String(t.server), level: t.level, ...(Array.isArray(t.repositories) || t.repositories === null ? { repositories: t.repositories } : {}) }; }) } : {}),
      ...(arr('scopes') ? { scopes: arr<NonNullable<AgentChange['scopes']>[number]>('scopes')!.map((x) => ({ credential: String(x.credential), ...(Array.isArray(x.repositories) ? { repositories: x.repositories.map(String) } : {}), ...(Array.isArray(x.writeRepositories) ? { writeRepositories: x.writeRepositories.map(String) } : {}) })) } : {}),
      ...(arr('playbooks') ? { playbooks: arr<Record<string, unknown>>('playbooks')! } : {}),
    };
    const { input } = this.toolInputs(agent);
    const servers = new Map(input.servers);
    const creds = new Map([...this.mine<Credential>('Credential')].map(([n, c]) => [n, c.spec]));
    // dop's own servers that are not in the profile yet: switched on here, they are added in the same change set
    const added: Record<string, unknown>[] = [];
    for (const t of change.tools ?? []) {
      if (t.level === 'off' || servers.has(t.server)) continue;
      const b = builtinSpec(t.server, input);
      if (!b) continue;
      servers.set(t.server, b);
      added.push({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'ToolServer', metadata: { name: t.server, workspace: this.o.workspace }, spec: b });
    }
    let docs: Record<string, unknown>[];
    try {
      docs = agentChangeSet({
        agent, agentDoc: structuredClone(cur.doc) as Record<string, unknown> & { spec: Agent['spec'] }, servers, creds, workspace: this.o.workspace,
        models: new Set([...this.mine<ModelConfig>('ModelConfig')].map(([n]) => n)),
        credDoc: (n) => { const e = this.catalogue.find('Credential', n, this.o.workspace); return e ? this.settings().resource('Credential', n, e.workspace || undefined).doc as (Record<string, unknown> & { spec: Credential['spec'] }) | undefined : undefined; },
        playbookAgent: (n) => (this.catalogue.find('Playbook', n, this.o.workspace)?.resource as { spec: { agent: string } } | undefined)?.spec.agent,
      }, change);
      docs = [...added, ...docs];
    } catch (e) { throw e instanceof ChangeError ? new HttpError(422, e.message) : e instanceof Error && !(e instanceof HttpError) ? new HttpError(422, e.message) : e; }
    const why = typeof b.why === 'string' && b.why.trim() ? b.why.trim() : `changed on the page of agent ${agent}`;
    if (b.dry === true) {
      const checks = docs.map((d, i) => this.settings().check({ doc: d }, docs.filter((_, j) => j !== i)));
      const w1 = checks.filter((c) => c.ok && !c.unchanged && c.tier === 'W1');
      // only the agent's tool grants need approval and this person's switches apply at once: saved, no proposal
      const direct = w1.length > 0 && w1.every((c) => c.kind === 'Agent') && this.toolDirect(who);
      return { dry: true, items: checks.map((c) => ({ kind: c.kind, name: c.name, ok: c.ok, unchanged: c.unchanged, isNew: c.isNew, tier: c.tier, why: c.why, changes: c.changes, errors: [...c.errors, ...c.breaks.map((x) => `breaks ${x}`)], warnings: c.warnings })), approval: w1.length > 0 && !direct, ...(direct ? { direct: true } : {}) };
    }
    try { return this.settings().saveBundle(docs, who.name, why, this.toolDirect(who) ? { ...this.proposalViewer(who), roles: [who.name, ...who.roles] } : undefined); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
  }

  /**
   * Add a repository to what an agent may read (or write in) through one of its connections: `via` is the granted
   * ToolServer or the credential. The credential's repositories (and writeRepositories for a write) take it, and a
   * grant that narrows the server to some repositories takes it too. One change set through saveBundle: the
   * credential's lists save like any credential change; a widened grant is one proposal (or direct for an approver).
   */
  private addAgentRepo(who: Who, agent: string, via: string, repo: string, write: boolean, why?: string): ReturnType<Settings['saveBundle']> {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new HttpError(400, 'repo: owner/name');
    if (!via) throw new HttpError(400, 'via: the ToolServer or the credential');
    const entry = this.catalogue.find('Agent', agent, this.o.workspace);
    if (!entry?.resource) throw new HttpError(404, `no agent ${agent} in this profile`);
    const a = (entry.resource as Agent).spec;
    const grant = (a.tools ?? []).find((t) => t.server === via);
    const credName = grant ? (this.catalogue.find('ToolServer', via, this.o.workspace)?.resource as ToolServer | undefined)?.spec.credential : (a.credentials ?? []).includes(via) ? via : undefined;
    if (!credName) throw new HttpError(404, `${via} is not a connection of agent ${agent} with a sign-in`);
    const docs: Record<string, unknown>[] = [];
    const cur = this.settings().resource('Credential', credName, this.catalogue.find('Credential', credName, this.o.workspace)?.workspace || undefined);
    if (!cur.doc) throw new HttpError(409, `Credential ${credName} does not read: open it in YAML`);
    const cd = structuredClone(cur.doc) as { spec: Credential['spec'] };
    let changed = false;
    if (cd.spec.repositories?.length && !repoInList(cd.spec.repositories, repo)) { cd.spec.repositories = [...cd.spec.repositories, repo]; changed = true; }
    if (write && (cd.spec.type === 'gitea-token' || cd.spec.writeRepositories) && !repoInList(cd.spec.writeRepositories ?? [], repo)) { cd.spec.writeRepositories = [...(cd.spec.writeRepositories ?? []), repo]; changed = true; }
    if (changed) docs.push(cd as unknown as Record<string, unknown>);
    if (grant?.repositories?.length && !repoInList(grant.repositories, repo)) {
      const ad = this.settings().resource('Agent', agent, entry.workspace || undefined);
      if (!ad.doc) throw new HttpError(409, `Agent ${agent} does not read: open it in YAML`);
      const doc = structuredClone(ad.doc) as { spec: Agent['spec'] };
      doc.spec.tools = (doc.spec.tools ?? []).map((t) => (t.server === via ? { ...t, repositories: [...(t.repositories ?? []), repo] } : t));
      docs.push(doc as unknown as Record<string, unknown>);
    }
    if (!docs.length) throw new HttpError(409, `${repo} is already in what agent ${agent} may ${write ? 'write in' : 'read'} through ${via}`);
    try { return this.settings().saveBundle(docs, who.name, why?.trim() || `${repo} added to ${via} for agent ${agent}${write ? ' (write)' : ''}`, this.toolDirect(who) ? { ...this.proposalViewer(who), roles: [who.name, ...who.roles] } : undefined); } catch (e) { throw this.pendingConflict(e, who) ?? new HttpError(422, (e as Error).message); }
  }

  /**
   * A person who may ask the chat to create directly: signed in to the dashboard with a one-time code, or a terminal a
   * person signed in. Never an API token (nor a dashboard opened with one), MCP, the Claude connector or a seat.
   */
  private directPerson(who: Who): boolean {
    if (this.o.noAuth || isSeat(who.name) || who.roles.some(isSeat)) return false;
    return (who.via === 'cookie' && !!who.code) || who.via === 'device';
  }

  private directOnly(who: Who): void {
    if (!this.directPerson(who)) throw new HttpError(403, `${who.name} may not do this: only a person signed in with a one-time code (the dashboard or their terminal); an API token, MCP or an agent cannot`);
  }

  private async directing<T>(f: (d: ChatDirect) => T | Promise<T>): Promise<T> {
    if (!this.o.chatDirect) throw new HttpError(404, 'the chat does not create directly in this install');
    try { return await f(this.o.chatDirect); } catch (e) { throw e instanceof ChatDirectError || e instanceof ChatIssueError ? new HttpError(e.status, e.message) : e; }
  }

  private async budgeting<T>(f: (x: ChatBudget) => T | Promise<T>): Promise<T> {
    if (!this.o.chatBudget) throw new HttpError(404, 'the chat does not draft budgets in this install');
    try { return await f(this.o.chatBudget); } catch (e) { if (e instanceof HttpError) throw e; throw e instanceof ChatBudgetError ? new HttpError(e.status, e.message) : e; }
  }

  /** "Raise this task's budget by $N": N is one more task budget (the Policy's per task), at most RAISE_MAX_USD. */
  private raiseUsd(): number {
    // the Policy's per task only (whyOf asks for every task of a list): no read of any task's raises
    const per = this.o.operator.usdPerTask();
    return Math.max(0.5, Math.min(RAISE_MAX_USD, per ?? 2));
  }

  private async answering<T>(f: (x: ChatAnswers) => T | Promise<T>): Promise<T> {
    if (!this.o.chatAnswers) throw new HttpError(404, 'the chat does not draft answers in this install');
    try { return await f(this.o.chatAnswers); } catch (e) { if (e instanceof HttpError) throw e; throw e instanceof ChatAnswersError ? new HttpError(e.status, e.message) : e; }
  }

  private async chatAccessing<T>(f: (x: ChatAccess) => T | Promise<T>): Promise<T> {
    if (!this.o.chatAccess) throw new HttpError(404, 'the chat does not ask for rights in this install');
    try { return await f(this.o.chatAccess); } catch (e) { if (e instanceof HttpError) throw e; throw e instanceof ChatAccessError ? new HttpError(e.status, e.message) : e; }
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
    const end = () => { clearInterval(t); clearInterval(ping); this.streams.delete(res); };
    const safe = this.streamTick(`session stream ${task}`, tick, res, end);
    const t = setInterval(safe, this.o.pollMs ?? 500);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    safe();
    req.on('close', end);
    res.on('error', end);
  }

  /**
   * A stream's tick that never throws out of its timer (an exception there would end core): the store away for now
   * (the cluster busy or electing) skips turns, waiting longer each time (1 s up to 30 s), and the stream stays open
   * and goes on where it was; any other failure ends that stream (the page opens it again), never the process.
   */
  private streamTick(what: string, tick: () => void, res: http.ServerResponse, end: () => void): () => void {
    let wait = 0, until = 0;
    return () => {
      if (Date.now() < until) return;
      try { tick(); wait = 0; } catch (e) {
        if (storeAway(e)) {
          if (!wait) console.error(`${what}: the store is away, the stream waits (${String((e as Error).message).split('\n')[0]!.slice(0, 200)})`);
          wait = Math.min(Math.max(wait * 2, 1000), 30_000);
          until = Date.now() + wait;
          return;
        }
        console.error(`${what} ended: ${String((e as Error)?.message ?? e).split('\n')[0]!.slice(0, 200)}`);
        end();
        try { res.end(); } catch { /* the socket is gone */ }
      }
    };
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
    const end = () => { clearInterval(t); clearInterval(ping); this.streams.delete(res); };
    const safe = this.streamTick('event stream', tick, res, end);
    const t = setInterval(safe, this.o.pollMs ?? 500);
    // a heartbeat the page can read (a comment line is not one): no word for 45 s and the page opens the stream again,
    // as a proxy may drop a quiet connection without closing it
    const ping = setInterval(() => res.write(`event: alive\ndata: {"seq":${cursor}}\n\n`), this.o.aliveMs ?? 15_000);
    safe();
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
    // OAuth for the MCP server (oauth.ts): metadata, registration, sign-in and consent, tokens; the root address only
    const oauth = internal ? undefined : this.oauthStore();
    if (oauth && (url.pathname.startsWith('/.well-known/oauth-') || url.pathname.startsWith('/oauth/'))) {
      this.oauthHttp(oauth).answer(req, res, url).catch((e: unknown) => {
        this.o.log?.(`oauth ${req.method} ${url.pathname}: ${(e as Error).message}`);
        if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"server_error"}'); } else res.end();
      });
      return;
    }
    // a Claude connector's token on the root MCP address: the profile it was granted for answers
    if (oauth && url.pathname === '/api/mcp' && /^Bearer\s+dopoa_/i.test(req.headers.authorization ?? '')) {
      const g = oauth.verify(String(req.headers.authorization).replace(/^Bearer\s+/i, '').trim());
      const x = g ? this.group.list.find((s) => s.o.workspace === g.profile) : undefined;
      if (x) { x.answer(req, res, url, internal); return; }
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
    // My sign-ins: the provider sends the browser back here (Jira, Slack), GET only
    if (/^\/signin-callback\/(jira|slack)$/.test(url.pathname)) {
      if (req.method !== 'GET') { res.writeHead(405, { 'Content-Type': 'text/plain', Allow: 'GET' }); res.end('GET only\n'); return; }
      res.setHeader('Cache-Control', 'no-store');
      this.signinCallback(res, url);
      return;
    }
    if (!url.pathname.startsWith('/api/')) {
      if (url.pathname === '/robots.txt') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('User-agent: *\nDisallow: /\n'); return; }
      const f = this.o.ui?.(url.pathname === '/' ? '/index.html' : url.pathname);
      if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found\n'); return; }
      const body = this.o.build && f.type.startsWith('text/html') ? Buffer.from(f.body.toString('utf8').replace('%DOP_BUILD%', this.o.build)) : f.body;
      // no-cache: the browser asks every time, and the same file is a 304 without its body; a content-hashed name
      // (a part of the page, its style sheet) never changes, so the browser keeps it and does not ask again
      const tag = `"${createHash('sha1').update(body).digest('base64url')}"`;
      const head = {
        'Cache-Control': f.immutable ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: tag, 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
      };
      if (String(req.headers['if-none-match'] ?? '').split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) { res.writeHead(304, head); res.end(); return; }
      res.writeHead(200, { 'Content-Type': f.type, ...head });
      res.end(body);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const t0 = performance.now();
    this.route(req, res, url, internal).then((v) => {
      if (req.method === 'GET' && res.headersSent && String(res.getHeader('content-type') ?? '').startsWith('text/event-stream')) return;
      if (res.writableEnded) return;
      const body = JSON.stringify(v ?? null);
      // how long core took to answer (the browser's network panel shows it beside the time on the wire)
      res.setHeader('Server-Timing', `app;dur=${(performance.now() - t0).toFixed(1)}`);
      res.writeHead(res.statusCode && res.statusCode !== 200 ? res.statusCode : 200, { 'Content-Type': 'application/json' });
      res.end(body);
    }, (e: unknown) => {
      // Claude without a sign-in in this profile is never an "internal error": the answer says so, with where to connect it
      const claude = e instanceof ClaudeNotConnectedError ? e : undefined;
      const status = e instanceof HttpError ? e.status : e instanceof SeatError ? 403 : claude ? 409 : 500;
      if (status === 500) this.o.log?.(`api ${req.method} ${url.pathname}: ${(e as Error).message}`);
      if (res.headersSent) { res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json', ...(e instanceof HttpError ? e.headers : {}) });
      res.end(JSON.stringify({ ...(e instanceof HttpError ? e.body : {}), ...(claude ? { code: claude.code, reason: claude.reason, link: claude.link } : {}), error: status === 500 ? 'internal error' : (e as Error).message }));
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
