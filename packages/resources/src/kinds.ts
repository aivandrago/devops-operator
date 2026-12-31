/**
 * The resource kinds of devops-operator (SPEC §5.10.1). One TypeBox definition gives both the TypeScript type and the JSON Schema.
 * Objects are closed (`additionalProperties: false`) so that a typo in a YAML file is an error, not a silently ignored key.
 */
import { Type, type Static, type TSchema } from '@sinclair/typebox';

/** The apiVersion dop writes (export, the editor, new resources). */
export const API_VERSION = 'dop.hypersurgery.dev/v1alpha1';
/** apiVersions dop still reads, as API_VERSION: the name before the rename to dop (docs/cli.md). Kept until v1. */
export const LEGACY_API_VERSIONS: readonly string[] = ['devops-operator/v1alpha1'];

/** A document with an old apiVersion, given the current one (a copy; anything else is returned as it is). */
export function withCurrentApiVersion<T extends Record<string, unknown>>(doc: T): T {
  return typeof doc.apiVersion === 'string' && LEGACY_API_VERSIONS.includes(doc.apiVersion) ? { ...doc, apiVersion: API_VERSION } : doc;
}

const closed = { additionalProperties: false } as const;
const Name = Type.String({ pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', description: 'lower case letters, digits and dashes' });
const Duration = Type.String({ pattern: '^[0-9]+(s|m|h|d)$', description: 'a duration such as 30s, 15m, 1h, 7d' });
export const TierSchema = Type.Union([Type.Literal('R'), Type.Literal('W0'), Type.Literal('W1'), Type.Literal('X')]);
export type Tier = Static<typeof TierSchema>;
const Strings = Type.Array(Type.String({ minLength: 1 }));
/** Where a root secret is: an item of the OS keychain, or a connection stored encrypted in this profile's config.db. Exactly one. */
const SOURCE_HOST = '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?$';
const CLI_SOURCE_NAMES = ['gh', 'glab'] as const;
const SecretRef = Type.Object(
  {
    keychain: Type.Optional(Type.String({ minLength: 1, description: 'item name under the workspace keychainPrefix' })),
    store: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'connection name (Connections → All sign-ins)' })),
    // a reference to a sign-in of the person's own machine (docs/cli-credentials.md): dop keeps no copy, the host helper
    // asks the CLI (or git, or ~/.netrc) for the value at use time, so a token rotated there is the one used here
    cli: Type.Optional(Type.Union(CLI_SOURCE_NAMES.map((t) => Type.Literal(t)), { description: 'the CLI whose sign-in this is, asked at use time: gh (gh auth token) or glab (glab config get token)' })),
    host: Type.Optional(Type.String({ pattern: SOURCE_HOST, description: 'cli: the host it is signed in to (gh: github.com by default, glab: gitlab.com by default)' })),
    account: Type.Optional(Type.String({ pattern: '^[^\\s]{1,254}$', description: 'cli: the account, when the CLI has several for the host' })),
    'git-credential': Type.Optional(Type.String({ pattern: SOURCE_HOST, description: 'git\'s own credential helper for this https host (git credential fill), asked at use time' })),
    netrc: Type.Optional(Type.String({ pattern: SOURCE_HOST, description: 'the machine of ~/.netrc with this name, read at use time' })),
    // an item of an encrypted credentials file (docs/cli-credentials.md, dop connect --export): the file is mounted
    // read-only into core and unlocked with its password in the dashboard; the value lives in memory only
    file: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$', description: 'the name of an encrypted credentials file (dop connect --export) that core reads, unlocked with its password' })),
    item: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,63}$', description: 'file: the id of the item in that file (kept by dop connect --export --update)' })),
  },
  closed,
);
/** The CLIs a Credential's source may name (source.cli). */
export const CLI_SOURCES = CLI_SOURCE_NAMES;
export type SourceRef = Static<typeof SecretRef>;
/** A source that names a sign-in of the person's machine instead of a stored value: which kind, or none. */
export function referenceSource(s: SourceRef | undefined): 'cli' | 'git-credential' | 'netrc' | undefined {
  if (!s) return undefined;
  return s.cli ? 'cli' : s['git-credential'] ? 'git-credential' : s.netrc ? 'netrc' : undefined;
}
/** A source that names an item of an encrypted credentials file (`{ file, item }`): its value is in memory once unlocked. */
export function fileSource(s: SourceRef | undefined): { file: string; item: string } | undefined {
  return s?.file && s.item ? { file: s.file, item: s.item } : undefined;
}
/** A git credential that is read-only in git until a person lists the repositories to push to: by reference, or from a credentials file. */
export function readOnlyGit(s: SourceRef | undefined): boolean { return !!referenceSource(s) || !!s?.file; }

const Metadata = Type.Object(
  {
    name: Name,
    workspace: Type.Optional(Name),
    labels: Type.Optional(Type.Record(Type.String(), Type.String())),
    annotations: Type.Optional(Type.Record(Type.String(), Type.String())),
  },
  closed,
);

function kind<K extends string, S extends TSchema>(k: K, spec: S) {
  return Type.Object(
    { apiVersion: Type.Union([Type.Literal(API_VERSION), ...LEGACY_API_VERSIONS.map((v) => Type.Literal(v))]), kind: Type.Literal(k), metadata: Metadata, spec },
    { ...closed, $id: `${k}` },
  );
}

// ---------------------------------------------------------------- the outbox (SPEC §7.2)
export const OUTBOX_KINDS = ['question', 'approval', 'status-note', 'root-cause', 'summary', 'new-ticket'] as const;
export const OutboxSettingsSchema = Type.Object(
  {
    auto: Type.Optional(Type.Array(Type.Union(OUTBOX_KINDS.map((k) => Type.Literal(k))), {
      uniqueItems: true,
      description: 'the kinds of message that go out without a person pressing Send (each is audited); default none: every message waits in Inbox → To send',
    })),
    notifyApprovals: Type.Optional(Type.Union([Type.Literal(false), Type.Literal('draft'), Type.Literal('auto')], {
      description: 'a comment on the ticket when a step waits for approval: false (default: the dashboard shows approvals), draft (a person sends it) or auto',
    })),
    issueTier: Type.Optional(Type.Union([Type.Literal('W0'), Type.Literal('W1')], {
      description: 'an issue a person creates from the chat: W0 (default) their click on Create files it; W1 it is an approval card, an approver of W1 other than them files it',
    })),
    style: Type.Optional(Type.Object(
      {
        tone: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: 'how the messages sound, in a few words; default "friendly and calm"' })),
        formality: Type.Optional(Type.Union([Type.Literal('casual'), Type.Literal('neutral'), Type.Literal('formal')], { description: 'default neutral' })),
        signature: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'a last line under every message, e.g. "The platform team"; default none' })),
      },
      { ...closed, description: 'how the model writes the messages' },
    )),
  },
  { ...closed, description: 'messages core writes outside: tracker comments, Slack posts, new tickets (SPEC §7.2)' },
);
export type OutboxSettings = Static<typeof OutboxSettingsSchema>;

// ---------------------------------------------------------------- the chat creates when asked (SPEC §5.10.14)
export const ChatSettingsSchema = Type.Object(
  {
    directCreate: Type.Optional(Type.Object(
      {
        on: Type.Optional(Type.Boolean({ description: 'false: the chat never creates directly in this profile, whatever a person switches (cards only). Unset: on for a solo owner profile, off for a team (each person may switch it for themselves)' })),
        targets: Type.Optional(Type.Array(Type.String({ pattern: '^(\\*|dop:task|dop:chat|gitea:[A-Za-z0-9_.-]+/(\\*|[A-Za-z0-9_.-]+)|tracker:[A-Za-z0-9_.:-]+)$' }), {
          uniqueItems: true, maxItems: 100,
          description: 'where the chat may create without a card: gitea:owner/name, gitea:owner/*, tracker:<intake source>, dop:task, dop:chat, or * (every place this profile can file in). Unset: * for a solo owner profile, none for a team',
        })),
        limit: Type.Optional(Type.Integer({ minimum: 0, maximum: 50, description: 'direct creates per conversation, then cards again; default 5' })),
      },
      { ...closed, description: 'the chat creates an issue, a dop task or a new chat at once when the signed-in person explicitly asks for it in their latest message (W0, with Undo); otherwise a card' },
    )),
    access: Type.Optional(Type.Object(
      {
        on: Type.Optional(Type.Boolean({ description: 'false: the chat never asks for rights in this profile, whatever a person switches. Unset: on for a solo owner profile, off for a team (each person may switch it for themselves)' })),
        maxHours: Type.Optional(Type.Integer({ minimum: 1, maximum: 72, description: 'the longest a right asked for in the chat holds before it is taken back by itself; default 72 (a card asks for 8 hours unless it says otherwise)' })),
      },
      { ...closed, description: 'the chat drafts the minimal right it misses (sudo for one command, a folder, a read rule) as a card; only the person\'s click applies it, through the normal W1 approval, and it is taken back when it expires (SPEC §5.10.18)' },
    )),
    suggestAnswers: Type.Optional(Type.Boolean({ description: 'false: dop does not draft answers by itself on the question cards of tasks in this profile (each person\'s switch "Suggest answers in question cards" is then off); the Suggest answers button stays. Default true' })),
    usdPerReply: Type.Optional(Type.Number({ minimum: 0.05, maximum: 50, description: 'the most one chat reply may cost, in USD; default 2. A reply that reaches it stops with a Continue (+the same amount) button for the person' })),
    shipping: Type.Optional(Type.String({ minLength: 1, maxLength: 1000, description: 'how code ships in this deployment, told to the chat in its own words; default: pull request, CI and tests, merge, then the release pipeline builds and deploys (never build or test on production hosts)' })),
  },
  { ...closed, description: 'the Inbox chat' },
);
export type ChatSettings = Static<typeof ChatSettingsSchema>;

// ---------------------------------------------------------------- context of a step (SPEC §5.6)
export const ContextSettingsSchema = Type.Object(
  {
    knowledgeTokens: Type.Optional(Type.Integer({ minimum: 0, maximum: 50_000, description: 'how many tokens of facts and documentation one step gets, about 4 characters a token; default 2000. 0: none, the agent can still search' })),
    skillTokens: Type.Optional(Type.Integer({ minimum: 0, maximum: 20_000, description: 'how many tokens of the team\'s skills (.dop/skills/ of its knowledge repository) one step gets; default 1500. 0: none (SPEC §5.20.4)' })),
    learning: Type.Optional(Type.Object(
      {
        enabled: Type.Optional(Type.Boolean({ description: 'learn from finished work (tasks, chats with tool use, the work board); default true' })),
        usdPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: 'what the learn step may spend in a day, in USD; default 0.5. 0: it stops' })),
        usdPerItem: Type.Optional(Type.Number({ minimum: 0.001, maximum: 1, description: 'the most one learn call may cost, in USD; default 0.1' })),
        minConfidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1, description: 'learned items at or above this confidence go in at once when nothing contradicts them; the rest wait for review. Default 0.8' })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'the model id of the learn step; default claude-opus-5-6' })),
      },
      { ...closed, description: 'the learn step after finished work (SPEC §5.6.5)' },
    )),
    failures: Type.Optional(Type.Object(
      {
        enabled: Type.Optional(Type.Boolean({ description: 'name the cause of every failed or blocked task from its record (rules, no model); default true' })),
        explain: Type.Optional(Type.Boolean({ description: 'when the rules are not sure, one short model call writes the why and the fix; default true' })),
        usdPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 10, description: 'what those model calls may spend in a day, in USD; default 0.05. 0: rules only' })),
        usdPerItem: Type.Optional(Type.Number({ minimum: 0.001, maximum: 0.1, description: 'the most one call may cost, in USD; default 0.05' })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'the model id of the explanation; default claude-opus-5-6' })),
      },
      { ...closed, description: 'why a task failed (SPEC §5.10.21)' },
    )),
    autofix: Type.Optional(Type.Object(
      {
        on: Type.Optional(Type.Boolean({ description: 'prepare a fix for every new failure and apply the safe ones (re-plan with the right base ref, one retry after an infrastructure error); default true' })),
        retry: Type.Optional(Type.Boolean({ description: 'run a failed task again by itself when the fix is safe (R/W0, no new rights), once per task and cause; false: drafts and proposals only. Default true' })),
        usdPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: 'what its model calls may spend in a day, in USD; default 3. 0: rules only' })),
        usdPerFix: Type.Optional(Type.Number({ minimum: 0.001, maximum: 1, description: 'the most one model call may cost, in USD; default 0.15' })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'the model id; default claude-opus-5-6' })),
        weekly: Type.Optional(Type.Union((['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'off'] as const).map((d) => Type.Literal(d)), { description: 'the day the daily brief says last week\'s failures, what dop fixed and the top cause; default monday. off: never' })),
      },
      { ...closed, description: 'fixing failures by itself (SPEC §5.10.22)' },
    )),
    recheck: Type.Optional(Type.Object(
      {
        on: Type.Optional(Type.Boolean({ description: 'after a task that changed something (and when its pull request is merged) check the facts it used and the facts about what it touched; default true' })),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'the model id of the check; default claude-opus-5-6' })),
        usdPerCheck: Type.Optional(Type.Number({ minimum: 0.001, maximum: 1, description: 'the most one check may cost (both calls), in USD; default 0.35' })),
        usdPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: 'what the checks may spend in a day, in USD; default 1. 0: they stop' })),
        staleDays: Type.Optional(Type.Integer({ minimum: 7, maximum: 3650, description: 'a fact neither changed nor found still true for this many days is marked "not checked for a while"; default 90' })),
      },
      { ...closed, description: 'knowledge after a task (SPEC §5.6.21): what the auto-apply policy does with its proposals is the policy\'s (SPEC §5.6.9)' },
    )),
    vacuum: Type.Optional(Type.Object(
      {
        enabled: Type.Optional(Type.Boolean({ description: 'tidy the knowledge by itself (duplicates, stale learned facts, orphan learned links); default true' })),
        dryRun: Type.Optional(Type.Boolean({ description: 'only report what it would do, change nothing; default true until a person turns it off' })),
        at: Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'when the nightly run starts, UTC HH:MM; default 03:00' })),
        quiet: Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'a UTC window it never runs in, HH:MM-HH:MM (a maintenance window); default none' })),
        newLearned: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000, description: 'run early when this many items were learned since the last run; default 25' })),
        dupRatio: Type.Optional(Type.Number({ minimum: 0.01, maximum: 1, description: 'run early when this share of the facts is in possible duplicates; default 0.1' })),
        autoMerge: Type.Optional(Type.Number({ minimum: 0.5, maximum: 1, description: 'the model confidence from which a near duplicate is merged alone; default 0.9' })),
        staleDays: Type.Optional(Type.Integer({ minimum: 7, maximum: 3650, description: 'a learned fact not read for this many days and said better by a newer one is archived; default 60' })),
        usdPerDay: Type.Optional(Type.Number({ minimum: 0, maximum: 100, description: 'what the vacuum may spend on the model in a day, in USD; default 0.1. 0: only the passes without a model' })),
      },
      { ...closed, description: 'the knowledge vacuum (SPEC §5.6.7)' },
    )),
  },
  { ...closed, description: 'what goes into the prompt of a step (SPEC §5.6.2); a Policy value wins over the Workspace one' },
);
export type ContextSettings = Static<typeof ContextSettingsSchema>;

// ---------------------------------------------------------------- which model does what (SPEC §5.1.1)
/** A model: a Claude model id (claude-…), or `<ModelProvider name>/<model name>` of an own model. */
export const MODEL_REF = '^(claude-[A-Za-z0-9.-]+|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?/[A-Za-z0-9._:/@-]{1,200})$';
const ModelRef = Type.String({ pattern: MODEL_REF, description: 'claude-… or <provider>/<model>' });
/** The uses a route can be set for: the stages of a task, the chat, and the small jobs without tools. */
export const MODEL_USES = ['triage', 'plan', 'execute', 'verify', 'report', 'chat', 'learn', 'wording', 'review', 'suggest', 'outbox', 'slack-sort', 'slack-reply', 'issue', 'second-opinion'] as const;
const RouteKey = Type.String({
  pattern: `^(\\*|${MODEL_USES.join('|')}|agent:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?|playbook:[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)$`,
  description: 'a use (triage, plan, execute, verify, report, chat, learn, wording, review, suggest, outbox, slack-sort, slack-reply, issue, second-opinion), agent:<name>, playbook:<name>, or * for everything else',
});
export const ModelsSettingsSchema = Type.Object(
  {
    localOnly: Type.Optional(Type.Boolean({ description: 'true: no prompt ever leaves for a model outside your network (Claude, or a ModelProvider with location external); calls with no local model are refused, and task egress refuses the hosts of hosted model APIs. Default false' })),
    routes: Type.Optional(Type.Record(RouteKey, Type.Array(ModelRef, { minItems: 1, maxItems: 5, uniqueItems: true }), {
      additionalProperties: false,
      description: 'which model does what, in fallback order: the first that answers is used. playbook:<name> wins over agent:<name>, which wins over the use, which wins over *. Without a route the model the caller names is used, then the fallback of its ModelConfig',
    })),
  },
  { ...closed, description: 'own models and routing (SPEC §5.1.1); a Policy value wins over the Workspace one, and localOnly is on when either says so' },
);
export type ModelsSettings = Static<typeof ModelsSettingsSchema>;

// ---------------------------------------------------------------- Workspace
export const WorkspaceSchema = kind(
  'Workspace',
  Type.Object(
    {
      title: Type.String(),
      colour: Type.Optional(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' })),
      description: Type.Optional(Type.String({ maxLength: 300, description: 'what this profile is for, in a sentence (Settings → Profiles)' })),
      keychainPrefix: Type.String({ pattern: '^devops-operator/[a-z0-9-]+/$' }),
      aliases: Type.Optional(Type.Array(Name, {
        maxItems: 10, uniqueItems: true,
        description: 'former names of this profile (SPEC §9.1.7): their addresses, poller --ws and resources still reach it, and core moves the data of a former name to this one at start',
      })),
      intake: Type.Optional(Type.Array(Name)),
      model: Type.Optional(Name),
      policy: Name,
      egress: Type.Optional(Strings),
      state: Type.Optional(Type.Object({ dir: Type.String() }, closed)),
      hours: Type.Optional(Type.Object({ tz: Type.String(), days: Type.Optional(Strings) }, closed)),
      dashboardUrl: Type.Optional(Type.String({ pattern: '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$', maxLength: 300, description: 'the public https address of the dashboard; when set, tickets and comments core writes end with a link to the finding on Improve or to the task' })),
      themes: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9 :/._-]{0,47}$' }), {
        minItems: 1, maxItems: 100, uniqueItems: true,
        description: 'the theme vocabulary of recurring work (SPEC §5.11): triage tags every ticket with 1 to 3 of these, lower case; without it a default list',
      })),
      outbox: Type.Optional(OutboxSettingsSchema),
      context: Type.Optional(ContextSettingsSchema),
      models: Type.Optional(ModelsSettingsSchema),
      sessions: Type.Optional(Type.Object(
        { keepDays: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650, description: 'how many days the screens of finished worker sessions are kept; default 30' })) },
        { ...closed, description: 'worker sessions: the screen of each task\'s worker in the dashboard (SPEC §5.13)' },
      )),
      chat: Type.Optional(Type.Object(
        { keepDoneDays: Type.Optional(Type.Integer({ minimum: 0, maximum: 3650, description: 'how many days a conversation about a finished task (Done, Failed or stopped, or gone) stays in the Inbox list after its last activity, once it has nothing unread, waiting or running; 0: it leaves at once. Default 3. It is only out of the list: Show older and the search find it' })) },
        { ...closed, description: 'the chat\'s list of conversations in the Inbox (SPEC §5.10.8)' },
      )),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- ModelConfig
export const ModelConfigSchema = kind(
  'ModelConfig',
  Type.Object(
    {
      model: Type.String({ pattern: MODEL_REF, description: 'a Claude model (claude-…), or <provider>/<model> of a ModelProvider' }),
      route: Type.Union([Type.Literal('subscription'), Type.Literal('api'), Type.Literal('bedrock'), Type.Literal('vertex')], { description: 'how Claude is paid for; not used by an own model' }),
      fallback: Type.Optional(Type.Array(ModelRef, { maxItems: 4, uniqueItems: true, description: 'models tried in this order when this one does not answer (down, over quota, refused by localOnly)' })),
      thinking: Type.Optional(Type.Union([Type.Literal('adaptive'), Type.Literal('off')])),
      effort: Type.Optional(Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high'), Type.Literal('max')])),
      apiKeyRef: Type.Optional(Type.Object({ env: Type.String() }, closed)),
      credential: Type.Optional(Name),
      budget: Type.Optional(Type.Object({ usdPerDay: Type.Optional(Type.Number({ minimum: 0 })), usdPerTask: Type.Optional(Type.Number({ minimum: 0 })) }, closed)),
      use: Type.Optional(Strings),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- ModelProvider (SPEC §5.1.1)
export const ModelProviderSchema = kind(
  'ModelProvider',
  Type.Object(
    {
      type: Type.Union([Type.Literal('openai'), Type.Literal('ollama')], { description: 'openai: an OpenAI-compatible chat completions API (vLLM, llama.cpp server, LM Studio, TGI, LiteLLM, Ollama /v1, OpenAI-compatible gateways); ollama: Ollama\'s own /api/chat' }),
      url: Type.String({ pattern: '^https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$', maxLength: 300, description: 'openai: the base the API is under, usually ending in /v1 (…/chat/completions is added); ollama: the server, e.g. http://ollama:11434' }),
      credential: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'a model-api Credential with the API key or bearer token; none for a server without sign-in' })),
      location: Type.Optional(Type.Union([Type.Literal('local'), Type.Literal('external')], { description: 'local (default): it runs in your network, prompts stay there; external: a hosted service, refused under localOnly' })),
      models: Type.Array(Type.Object({
        name: Type.String({ pattern: '^[A-Za-z0-9._:/@-]{1,200}$', description: 'the model name the server knows, e.g. qwen2.5:7b-instruct or Qwen/Qwen2.5-32B-Instruct' }),
        tools: Type.Optional(Type.Boolean({ description: 'it calls tools reliably (function calling); default false: only for jobs without tools (learn, wording, review, summaries, triage, plan, report)' })),
        contextTokens: Type.Optional(Type.Integer({ minimum: 512, maximum: 10_000_000, description: 'its context window; longer prompts are cut from the middle. Default 8192' })),
        usdPerMInput: Type.Optional(Type.Number({ minimum: 0, maximum: 1000, description: 'USD per million input tokens; default 0 (self-hosted)' })),
        usdPerMOutput: Type.Optional(Type.Number({ minimum: 0, maximum: 1000, description: 'USD per million output tokens; default 0' })),
      }, closed), { minItems: 1, maxItems: 50 }),
      gpuUsdPerHour: Type.Optional(Type.Number({ minimum: 0, maximum: 1000, description: 'what the machine costs an hour; each call counts its share by the time it took. Default 0' })),
      timeout: Type.Optional(Duration),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- ToolServer
export const ToolSchema = Type.Object(
  {
    name: Type.String({ minLength: 1, description: 'tool name; for MCP servers a glob over the server tool names' }),
    match: Type.Optional(Type.String({ description: 'for cli servers: command patterns, alternatives separated by " | "' })),
    tier: TierSchema,
    env: Type.Optional(Type.String()),
  },
  closed,
);
const Namespace = Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' });
/** kubernetes: where core may make changes as approved plan steps (restart, scale, roll back; SPEC §5.10.11). */
export const ChangesSchema = Type.Object(
  {
    namespaces: Type.Array(Type.Object({
      namespace: Namespace,
      environment: Type.String({ minLength: 1, description: 'the Policy environment whose rule applies to changes here' }),
      production: Type.Optional(Type.Boolean({ description: 'false: restart and scale are W0 here; default true (W1, a second person)' })),
      objects: Type.Optional(Type.Array(Type.String({ pattern: '^(deployment|statefulset|daemonset)/[-a-z0-9.*?]+$' }), { minItems: 1, description: 'only these, as kind/name with * and ?; default every deployment, statefulset and daemonset of the namespace' })),
    }, closed), { minItems: 1 }),
    replicas: Type.Optional(Type.Object({ min: Type.Optional(Type.Integer({ minimum: 0 })), max: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000 })) }, closed)),
    timeout: Type.Optional(Duration),
  },
  closed,
);
export type Changes = Static<typeof ChangesSchema>;
/** postgres, mysql: where the database is and how core reaches it (SPEC §5.10.13). */
export const DatabaseSchema = Type.Object(
  {
    host: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\\[[0-9A-Fa-f:.]+\\]$', description: 'postgres, mysql: the host name or address of the server' })),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: 'default 5432 (postgres), 3306 (mysql)' })),
    database: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_][A-Za-z0-9_$.-]{0,62}$', description: 'postgres, mysql: the database name' })),
    tls: Type.Optional(Type.Union([Type.Literal('verify-full'), Type.Literal('verify-ca'), Type.Literal('require'), Type.Literal('disable')], { description: 'default verify-full: TLS with the certificate and its name checked; disable only for a database on the same private network' })),
    environment: Type.Optional(Type.String({ minLength: 1, description: 'the Policy environment whose approvers and four-eyes rule apply to its writes' })),
    production: Type.Optional(Type.Boolean({ description: 'default true: writes need a second person (or the solo owner), DROP DATABASE and DROP SCHEMA … CASCADE are refused' })),
    visible: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z0-9_$.-]{1,64}$' }), { maxItems: 100, description: 'columns shown although their name looks like a secret or personal data (email, phone, token…); others are masked' })),
    maxRows: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: 'the most rows a read returns to the agent; default 200' })),
    timeout: Type.Optional(Duration),
  },
  closed,
);
export type Database = Static<typeof DatabaseSchema>;
/** ssh: one host core may run commands on (SPEC §5.10.12). Its pinned host keys are public data, kept in the resource. */
export const SshHostSchema = Type.Object(
  {
    name: Name,
    address: Type.String({ pattern: '^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$|^\\[?[0-9A-Fa-f:.]{2,45}\\]?$', description: 'a host name or an IP address, e.g. web-1.example.com or 192.0.2.10' }),
    user: Type.String({ pattern: '^[a-z_][a-z0-9_-]{0,31}$', description: 'the account dop signs in as' }),
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535, description: 'default 22' })),
    proxyJump: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'another host of this server (by name) to jump through' })),
    environment: Type.Optional(Type.String({ minLength: 1, description: 'the Policy environment whose rule applies; default prod when production, else the strictest rule' })),
    production: Type.Optional(Type.Boolean({ description: 'true: W0 becomes W1 and W1 needs a second person (four eyes)' })),
    tags: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,39}$' }), { maxItems: 20, uniqueItems: true })),
    hostKeys: Type.Optional(Type.Array(Type.String({ pattern: '^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa|sk-ssh-ed25519@openssh\\.com) [A-Za-z0-9+/]+={0,2}$' }), {
      minItems: 1, maxItems: 8, uniqueItems: true,
      description: 'the pinned host keys ("ssh-ed25519 AAAA…"), confirmed by a person against the server; without them no command runs. A different key stops every command to the host',
    })),
  },
  closed,
);
/** ssh: what a command may do, as argv patterns per tier (docs/settings.md, "SSH hosts"). */
export const SshRulesSchema = Type.Object(
  {
    R: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 300, description: 'read-only commands: they run at once' })),
    W0: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 300, description: 'small changes: as the Policy says for W0 (W1 on a production host)' })),
    W1: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 300, description: 'changes a person approves; also anything that matches no list' })),
    never: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 300, description: 'refused whatever the tier (a subsequence match on argv)' })),
  },
  closed,
);
export const SshSpecSchema = Type.Object(
  {
    hosts: Type.Array(SshHostSchema, { minItems: 1, maxItems: 200 }),
    rules: Type.Optional(SshRulesSchema),
    defaults: Type.Optional(Type.Boolean({ description: 'false: only the rules listed here, without the built-in R, W0 and W1 lists (the built-in never rules stay)' })),
    lift: Type.Optional(Type.Array(Type.Literal('power'), { uniqueItems: true, description: 'built-in never rules that become ordinary W1 commands here: power (reboot, shutdown)' })),
    sudo: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { maxItems: 100, description: 'the commands that may run under sudo -n, as patterns; default a built-in list' })),
    paths: Type.Optional(Type.Array(Type.String({ pattern: '^/[A-Za-z0-9._/-]*$' }), { maxItems: 50, description: 'where <path> in a rule may point; default /var/log, /etc, /proc, /srv, /opt, /tmp, /home, /var/lib, /var/www, /run' })),
    timeout: Type.Optional(Duration),
    maxCommands: Type.Optional(Type.Integer({ minimum: 1, maximum: 1000, description: 'commands per task or conversation; default 50' })),
    maxOutput: Type.Optional(Type.Integer({ minimum: 1024, maximum: 1_048_576, description: 'bytes of output kept per stream; default 65536' })),
  },
  { ...closed, description: 'ssh: hosts and command rules (SPEC §5.10.12)' },
);
export type SshSpec = Static<typeof SshSpecSchema>;
export type SshHost = Static<typeof SshHostSchema>;
export const ToolServerSchema = kind(
  'ToolServer',
  Type.Object(
    {
      type: Type.Union([Type.Literal('cli'), Type.Literal('mcp-stdio'), Type.Literal('mcp-http'), Type.Literal('a2a'), Type.Literal('kubernetes'), Type.Literal('gitea'), Type.Literal('ssh'), Type.Literal('postgres'), Type.Literal('mysql'), Type.Literal('monitoring')], { description: 'kubernetes: read the cluster devops-operator itself runs in, or with `cluster` another one through its DOP Cluster Agent; gitea: read repositories, pull requests, issues and CI of a Gitea server; ssh: commands on servers, run by core over SSH; postgres, mysql: a database core queries for the agent (sql_query), reads at once, writes after approval; monitoring: PromQL, LogQL and Grafana reads of the stored monitoring connections, core queries, read-only' }),
      image: Type.Optional(Type.String()),
      command: Type.Optional(Strings),
      url: Type.Optional(Type.String({ pattern: '^https?://' })),
      agentCard: Type.Optional(Type.String({ pattern: '^https?://' })),
      credential: Type.Optional(Name),
      deliver: Type.Optional(Type.Array(Type.Object({
        credential: Name,
        namespace: Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' }),
        secret: Type.String({ pattern: '^[a-z0-9]([-.a-z0-9]{0,251}[a-z0-9])?$' }),
        key: Type.String({ pattern: '^[-._a-zA-Z0-9]{1,253}$' }),
      }, closed), { minItems: 1, description: 'a2a: stored credentials copied into Kubernetes Secrets the other agent reads; needs approval' })),
      changes: Type.Optional(ChangesSchema),
      cluster: Type.Optional(Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,30}[a-z0-9])?$', description: 'kubernetes: read this cluster through its DOP Cluster Agent (Fleet → Clusters → Add a cluster) instead of the cluster dop runs in' })),
      db: Type.Optional(DatabaseSchema),
      ssh: Type.Optional(SshSpecSchema),
      monitoring: Type.Optional(Type.Object({ connections: Type.Optional(Type.Array(Name, { minItems: 1, uniqueItems: true, description: 'the stored monitoring connections (Connections → All sign-ins) its tools may use; default all of this profile' })) }, { ...closed, description: 'monitoring: which connections (SPEC §5.10.15)' })),
      runsIn: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('worker')])),
      egress: Type.Optional(Strings),
      shell: Type.Optional(Type.Boolean({ description: 'allow shell operators in commands (off by default)' })),
      workdir: Type.Optional(Type.String({ pattern: '^(?!\\.dop(/|$))(?!.*(^|/)\\.\\.(/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}$', description: 'cli in a worker: the folder of the work folder its commands run in when the agent gives none, e.g. repo (a step checkout)' })),
      tools: Type.Array(ToolSchema, { minItems: 1 }),
      deny: Type.Optional(Strings),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Credential
export const CredentialTypes = [
  'aws-sts', 'gcp-impersonation', 'github-app', 'bitbucket-token', 'atlassian-token', 'slack-bot', 'ssh-key', 'ssh-ca', 'kubeconfig', 'anthropic-api',
  'github-token', 'git-https', 'linear-token', 'azure-sp', 'jenkins-token', 'gitea-token', 'alertmanager-auth', 'db-login', 'monitoring-auth', 'model-api',
  'host-config', 'datadog-auth',
] as const;
/** The CLIs whose own sign-in a host-config Credential uses (docs/discover.md). */
export const HOST_CONFIG_TOOLS = ['aws', 'gcloud', 'gh', 'kubectl', 'file', 'glab', 'ssh'] as const;
/**
 * host-config: a reference to a sign-in the person already has on their own machine (docs/discover.md). dop keeps no
 * value: at use time the host helper runs the CLI's own helper (aws configure export-credentials, gcloud auth
 * print-access-token, gh auth token, kubectl config view --minify --flatten) against the person's read-only config, or
 * reads one key of a file; the result lives in memory for the one step and is redacted everywhere.
 */
export const HostConfigRefSchema = Type.Object(
  {
    tool: Type.Union(HOST_CONFIG_TOOLS.map((t) => Type.Literal(t)), { description: 'aws, gcloud, gh, kubectl, or file (one key of a config file, e.g. an env value in ~/.claude.json); glab and ssh only with heldBy link (a Host of ~/.ssh/config)' }),
    profile: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.@+=,-]{1,128}$', description: 'aws: the profile of ~/.aws/config' })),
    account: Type.Optional(Type.String({ pattern: '^[^\\s]{1,254}$', description: 'gcloud: the account (default: the active one); gh: the user' })),
    configuration: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9_-]{0,62}$', description: 'gcloud: the named configuration' })),
    host: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$', description: 'gh: the host, default github.com; glab: default gitlab.com; ssh: the Host of ~/.ssh/config' })),
    context: Type.Optional(Type.String({ minLength: 1, maxLength: 253, description: 'kubectl: the context of ~/.kube/config' })),
    file: Type.Optional(Type.String({ pattern: '^(~/|/)[^\\0]{1,500}$', description: 'file: the file, ~/ for the home folder' })),
    values: Type.Optional(Type.Record(Type.String({ pattern: '^[A-Z_][A-Z0-9_]{0,127}$' }), Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { minItems: 1, maxItems: 12 }), { description: 'file: env name -> the JSON path of its value in the file, e.g. {JIRA_API_TOKEN: [mcpServers, jira, env, JIRA_API_TOKEN]}' })),
    readOnly: Type.Optional(Type.Boolean({ description: 'true (the default): meant for reads; the tiers of the tools still decide, and an admin-looking profile is proposed with mintTier W1' })),
  },
  { ...closed, description: 'host-config: the CLI sign-in of the person\'s own machine, by reference (docs/discover.md)' },
);
export type HostConfigRef = Static<typeof HostConfigRefSchema>;
export const CredentialSchema = kind(
  'Credential',
  Type.Object(
    {
      type: Type.Union(CredentialTypes.map((t) => Type.Literal(t))),
      source: Type.Optional(SecretRef),
      ttl: Type.Optional(Duration),
      mintTier: Type.Optional(TierSchema),
      heldBy: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('worker'), Type.Literal('link')], { description: 'link (host-config only): the credential stays on the laptop of the task\'s person; its commands run there through their dop link (docs/link.md), refused while it is offline' })),
      linkCopy: Type.Optional(Type.Union([Type.Boolean(), Type.Object({ serviceAccount: Type.Optional(Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?/[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$', description: 'kubectl, a context whose user is no exec plugin: a TokenRequest of 15 minutes for this <namespace>/<name>' })) }, { additionalProperties: false })], { description: 'heldBy link, tool aws, kubectl or ssh: instead of running each command on the laptop, the laptop mints a short-lived copy (AWS STS 15 min, a kube exec-plugin token, an SSH certificate of the person\'s CA) for ONE step of a worker; never kept, never a long-lived secret (docs/link.md)' })),
      roleArn: Type.Optional(Type.String({ pattern: '^arn:aws[a-z-]*:iam::[0-9]{12}:role/.+' })),
      region: Type.Optional(Type.String()),
      serviceAccount: Type.Optional(Type.String({ pattern: '^[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$' })),
      appId: Type.Optional(Type.Integer({ minimum: 1 })),
      installationId: Type.Optional(Type.Integer({ minimum: 1, description: 'github-app: the installation to mint for; optional when the App has one installation' })),
      sessionPolicy: Type.Optional(Type.String({ description: 'aws-sts: an IAM policy document (JSON) that narrows the session below the role' })),
      repositories: Type.Optional(Strings),
      writeRepositories: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'gitea-token: the repositories (owner/name or owner/*, within repositories) whose issues and pull requests the gitea tools comment, close, reopen and label; a git credential by reference (source cli, git-credential or netrc): the repositories git may push to; none when left out (read-only)' })),
      hosts: Type.Optional(Type.Array(Type.Object({ host: Type.String(), user: Type.String(), proxyJump: Type.Optional(Type.String()) }, closed), { minItems: 1 })),
      knownHosts: Type.Optional(Type.String()),
      lifetime: Type.Optional(Type.Union([Type.Literal('task'), Duration])),
      cluster: Type.Optional(Type.String({ pattern: '^(eks:[A-Za-z0-9][A-Za-z0-9_-]{0,99}|gke:[a-z][a-z0-9-]{4,29}/[a-z0-9-]+/[a-z0-9-]+|in-cluster)$', description: 'kubeconfig: eks:<name>, gke:<project>/<location>/<name>, or in-cluster (the cluster core runs in)' })),
      kubeServiceAccount: Type.Optional(Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?/[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$', description: 'kubeconfig in-cluster: <namespace>/<name> of the ServiceAccount whose short token the worker gets' })),
      via: Type.Optional(Type.String({ description: 'kubeconfig: the aws-sts or gcp-impersonation credential the cluster token is made from' })),
      fromHostConfig: Type.Optional(HostConfigRefSchema),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Agent
/** The days of a watch window, Monday first (agent schedules, SPEC §5.21). */
export const WEEK_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
/** Where a page goes (SPEC §5.21.3): the dashboard's bell always; Slack, e-mail and Telegram where they are set up. */
export const PAGE_CHANNELS = ['bell', 'slack', 'email', 'telegram'] as const;
/** What an on-call round looks at (SPEC §5.21.2). */
export const ROUND_WATCHES = ['alerts', 'health', 'failures', 'backups', 'certs'] as const;
const ClockTime = Type.String({ pattern: '^(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)$', description: 'local time HH:MM (24:00 is the end of the day)' });
export const ScheduleWindowSchema = Type.Object(
  {
    days: Type.Array(Type.Union(WEEK_DAYS.map((d) => Type.Literal(d))), { minItems: 1, uniqueItems: true, description: 'the days the window starts on' }),
    from: ClockTime,
    // the end: at or before `from` it ends the next day (19:00 to 09:00 is a night); 00:00 to 24:00 is the whole day
    to: ClockTime,
  },
  closed,
);
export const AgentScheduleSchema = Type.Object(
  {
    timezone: Type.String({ pattern: '^(UTC|[A-Za-z]+(/[A-Za-z0-9_+-]+){1,2})$', description: 'the IANA time zone the windows are in, e.g. Europe/Amsterdam' }),
    watch: Type.Array(ScheduleWindowSchema, { maxItems: 28, description: 'weekly windows the agent is on duty in, local time' }),
    holidays: Type.Optional(Type.Object(
      {
        calendars: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Z]{2}$' }), { maxItems: 10, uniqueItems: true, description: 'public holidays of these countries (ISO codes, e.g. NL, RU), from the table bundled with dop: no network' })),
        dates: Type.Optional(Type.Array(Type.String({ pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}(\\.\\.[0-9]{4}-[0-9]{2}-[0-9]{2})?$' }), { maxItems: 200, description: 'days of your own: YYYY-MM-DD or a range YYYY-MM-DD..YYYY-MM-DD' })),
        allDay: Type.Optional(Type.Boolean({ description: 'true (the default): on duty the whole holiday; false: a holiday is watched like a Sunday' })),
      },
      closed,
    )),
    escalate: Type.Optional(Type.Array(Type.Object(
      {
        person: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$', description: 'a person of the profile (People)' })),
        role: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{0,62}$', description: 'or everyone with this role' })),
        channels: Type.Array(Type.Union(PAGE_CHANNELS.map((c) => Type.Literal(c))), { minItems: 1, uniqueItems: true }),
        slack: Type.Optional(Type.String({ pattern: '^[#@]?[A-Za-z0-9._-]{1,80}$', description: 'slack: the channel or user id the page is posted to (#oncall, U012ABC)' })),
        telegram: Type.Optional(Type.String({ pattern: '^-?[0-9]{1,20}$', description: 'telegram: the chat id' })),
      },
      closed,
    ), { maxItems: 10, description: 'who is paged, in this order: the next one when the one before does not acknowledge' })),
    round: Type.Optional(Type.Object(
      {
        every: Type.Optional(Duration),
        watch: Type.Optional(Type.Array(Type.Union(ROUND_WATCHES.map((w) => Type.Literal(w))), { minItems: 1, uniqueItems: true })),
      },
      { ...closed, description: 'the read-only round during the watch: how often (default 15m) and what it looks at (default all)' },
    )),
    paging: Type.Optional(Type.Object(
      {
        repeat: Type.Optional(Duration),
        tries: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: 'pages to one person before the next one is paged too (default 3)' })),
        highAfter: Type.Optional(Duration),
      },
      { ...closed, description: 'critical pages at once and again every `repeat` (default 10m) until acknowledged; high pages when not resolved after `highAfter` (default 30m); lower goes into the morning report' },
    )),
  },
  { ...closed, description: 'when the agent is on duty (SPEC §5.21): weekly windows, holidays, who it pages. Any agent may have one' },
);
export type AgentSchedule = Static<typeof AgentScheduleSchema>;

export const AgentSchema = kind(
  'Agent',
  Type.Object(
    {
      role: Type.Union([Type.Literal('coordinator'), Type.Literal('task'), Type.Literal('specialist'), Type.Literal('chat'), Type.Literal('arbiter')]),
      model: Name,
      instructions: Type.String({ minLength: 1, description: 'a file of the resource folder with the instructions (prompts/task.md), or the instructions themselves when they take several lines' }),
      tools: Type.Optional(Type.Array(Type.Object({
        server: Name,
        allow: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
        repositories: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z0-9_.-]{1,100}(/[A-Za-z0-9_.-]{1,100})?$' }), { minItems: 1, maxItems: 100, uniqueItems: true, description: 'only these repositories (owner/name, or a name as a GitHub App credential lists them), inside what the server\'s credential lists: core narrows the gitea tools and the GitHub App token of the worker to them. Default: every repository the credential allows' })),
      }, closed))),
      credentials: Type.Optional(Type.Array(Name)),
      spawns: Type.Optional(Type.Array(Name)),
      memory: Type.Optional(Type.Object({ read: Type.Optional(Strings), propose: Type.Optional(Strings), review: Type.Optional(Type.Boolean()) }, closed)),
      limits: Type.Optional(
        Type.Object(
          {
            maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
            budgetUsd: Type.Optional(Type.Number({ minimum: 0 })),
            wallClock: Type.Optional(Duration),
            wip: Type.Optional(Type.Integer({ minimum: 1 })),
          },
          closed,
        ),
      ),
      a2a: Type.Optional(Type.Object({ expose: Type.Boolean(), skills: Type.Optional(Strings) }, closed)),
      schedule: Type.Optional(AgentScheduleSchema),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Playbook
/** Code hosts and trackers a playbook can be bound to (triage offers it only for tickets of a fitting intake). */
export const PROVIDERS = ['github', 'gitea', 'gitlab', 'bitbucket', 'jira', 'linear'] as const;
/** One thing a playbook needs to know before it starts (SPEC §5.6.13): a built-in one by name, or one of its own. */
export const NEED_ON = ['service', 'team', 'company', 'task'] as const;
const PlaybookNeed = Type.Object(
  {
    name: Name,
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 60, description: 'a short noun the saved fact starts with, e.g. Deploy method' })),
    question: Type.Optional(Type.String({ minLength: 5, maxLength: 300, description: 'the question a person is asked when the knowledge does not say' })),
    search: Type.Optional(Type.String({ minLength: 2, maxLength: 200, description: 'words a fact that answers it holds, e.g. "deploy pipeline argo helm"' })),
    on: Type.Optional(Type.Union(NEED_ON.map((x) => Type.Literal(x)), { description: 'where the answer is saved as a fact: the task\'s service (default), its team, the company or the task only' })),
    input: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_-]{1,40}$', description: 'a ticket input that answers it when triage found it, e.g. repo' })),
  },
  closed,
);
export type Provider = (typeof PROVIDERS)[number];
export const PlaybookSchema = kind(
  'Playbook',
  Type.Object(
    {
      title: Type.String(),
      match: Type.Optional(Type.Object({ jql: Type.Optional(Type.String()), labels: Type.Optional(Strings), hints: Type.Optional(Strings) }, closed)),
      providers: Type.Optional(Type.Array(Type.Union(PROVIDERS.map((p) => Type.Literal(p))), {
        uniqueItems: true,
        description: 'the code hosts and trackers this playbook works with; triage offers it only for tickets from a fitting intake (a Gitea ticket is not offered a GitHub-only playbook). [] = provider-neutral, offered for every ticket. Without it, core derives them from the agent\'s ToolServers and Credentials and the steps\' hosts',
      })),
      agent: Name,
      inputs: Type.Optional(
        Type.Array(Type.Object({ name: Type.String(), required: Type.Optional(Type.Boolean()), oneOf: Type.Optional(Strings), about: Type.Optional(Type.String({ maxLength: 300 })) }, closed)),
      ),
      steps: Type.Array(
        Type.Object(
          {
            id: Name,
            do: Type.String({ minLength: 1 }),
            tier: TierSchema,
            runBy: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('agent')])),
            credential: Type.Optional(Type.String()),
            expects: Type.Optional(Type.Union([Type.Literal('comment'), Type.Literal('pull-request')], {
              description: 'what an agent step without an output must leave behind to end done: a comment it posted with its own tools, or a pull request it opened (its URL). Missing: the step ends blocked',
            })),
            change: Type.Optional(Type.Object(
              {
                action: Type.Union([Type.Literal('rollout-restart'), Type.Literal('scale'), Type.Literal('rollout-undo')]),
                kind: Type.String({ minLength: 1, description: 'deployment, statefulset or daemonset; may be {{input}}' }),
                namespace: Type.String({ minLength: 1, description: 'may be {{input}}' }),
                name: Type.String({ minLength: 1, description: 'may be {{input}}' }),
                replicas: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.String({ minLength: 1 })], { description: 'scale: a number or {{input}}' })),
                server: Type.Optional(Name),
              },
              { ...closed, description: 'a change in the own cluster that core makes itself (SPEC §5.10.11); the model only plans around it' },
            )),
            output: Type.Optional(Type.Object(
              {
                kind: Type.Union([Type.Literal('comment'), Type.Literal('pull-request'), Type.Literal('repository'), Type.Literal('branch-protection'), Type.Literal('access-expiry')], { description: 'what core writes from the draft the agent makes in this step' }),
                host: Type.Optional(Type.Union([Type.Literal('github'), Type.Literal('gitea')], { description: 'pull-request, repository, branch-protection: where core writes it' })),
                credential: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'pull-request, repository, branch-protection: the sign-in core writes with; left out: the agent\'s own connection for the host, and the repository must be in what the agent may write in there' })),
                repo: Type.Optional(Type.String({ minLength: 1, description: 'owner/name the step is bound to; may be {{input}}. Without it, any repository of the credential' })),
              },
              { ...closed, description: 'core writes the step\'s result itself (a ticket comment, a pull request, a repository, branch protection, an access expiry); the agent only drafts it. In dry-run the draft is shown and nothing is written (SPEC §8)' },
            )),
            checkout: Type.Optional(Type.Object(
              {
                host: Type.Union([Type.Literal('github'), Type.Literal('gitea')]),
                credential: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the sign-in core downloads with; left out: the agent\'s own connection for this host (the one credential of it the agent holds), and the repository must be in what the agent may read there' })),
                repo: Type.String({ minLength: 1, description: 'owner/name; may be {{input}}' }),
                ref: Type.Optional(Type.String({ minLength: 1, description: 'a branch, tag or commit; may be {{input}}; the default branch when left out or when the ticket does not say' })),
                pullRequest: Type.Optional(Type.Boolean({ description: 'the branch of the pull request an earlier step of this task opened (an apply after review)' })),
                dir: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$', description: 'the folder of the work folder it goes into; repo when left out (/work/repo)' })),
              },
              { ...closed, description: 'core downloads the repository at the ref with the credential\'s token and puts its files into the task\'s worker before the agent runs; the token never enters the worker. Also in dry-run (it only reads) (SPEC §8.1)' },
            )),
            run: Type.Optional(Type.Object(
              {
                server: Type.String({ pattern: Name.pattern!, description: 'a cli ToolServer: its egress and its workdir; its deny list and allow list are for the agent and do not apply' }),
                commands: Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 10, description: 'fixed commands core runs one after the other in the task\'s worker, without a shell; the first that fails ends the step' }),
                dir: Type.Optional(Type.String({ pattern: '^(?!.*(^|/)\\.\\.?(/|$))[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$', description: 'the folder of the work folder the commands run in, e.g. repo/infra; the server\'s workdir when left out' })),
                timeout: Type.Optional(Type.String({ pattern: '^[0-9]+(s|m|h)$', description: 'per command, e.g. 30m; the worker\'s command timeout when left out (10m)' })),
                planFile: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$', description: 'a file of the work folder the commands write (a terraform plan): core records its sha256 and the checkout commit after the step' })),
                plan: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the earlier step whose planFile this step applies: the approval binds that hash and commit; core refuses to run when either differs' })),
                verify: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { maxItems: 5, description: 'commands core runs after the commands; each must exit 0 (terraform plan -detailed-exitcode: no changes)' })),
              },
              { ...closed, description: 'runBy core: core itself runs these fixed commands in the task\'s worker with the step\'s credential; the model gets no tool for them. Dry-run shows them and runs nothing that writes (SPEC §8.2)' },
            )),
          },
          closed,
        ),
        { minItems: 1 },
      ),
      verify: Type.Optional(Strings),
      rollback: Type.Optional(Type.String()),
      needs: Type.Optional(Type.Array(Type.Union([
        Type.String({ pattern: Name.pattern!, description: 'a built-in need: owner, deploy-method, change-window, rollback-method, on-call, access, repo, env, tests' }),
        PlaybookNeed,
      ]), { maxItems: 12, description: 'what the task must know before its first step (SPEC §5.6.13): core looks for each in the knowledge (and the ticket\'s inputs); what it cannot find becomes one "Before I start" question for a person' })),
      preflight: Type.Optional(Type.Union([Type.Literal('wait'), Type.Literal('read-only')], {
        description: 'while "Before I start" waits for its answers: wait (the default: no step starts) or read-only (steps of tier R without an output run; the first other step waits)',
      })),
      /** How long a person takes to do this by hand, for Improve's people's hours a month. */
      manualMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_080 })),
      /** How long dop takes to run it (machine time, minutes): the estimate until the playbook has runs of its own (SPEC §5.10.18). */
      estimateMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_080, description: 'how long dop takes to run it, in minutes, without the time it waits for people: the estimate until the playbook has 3 runs of its own' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Policy
/** What a finding of Improve is (SPEC §5.11): the flow scan's, or a Source's (all of them, or those of one operator type). */
export const SourceTypes = ['skt', 'subnet', 'alert', 'vpa', 'cost', 'alertmanager', 'finops', 'ward', 'datadog'] as const;
export const FINDING_KINDS = ['bottleneck', 'theme', 'source', ...SourceTypes.map((t) => `source:${t}` as const)] as const;
export const SEVERITIES = ['low', 'medium', 'high'] as const;
/** Improve's findings become tickets by a rule (SPEC §5.11.3). In the Policy, so turning it on is W1: a second person approves. */
export const AutoFileSchema = Type.Object(
  {
    tracker: Type.String({ pattern: Name.pattern!, description: 'the Intake (jira, linear or gitea) of this workspace that files the tickets' }),
    kinds: Type.Array(Type.Union(FINDING_KINDS.map((k) => Type.Literal(k))), {
      minItems: 1, uniqueItems: true,
      description: 'which findings: bottleneck and theme (the flow scan), source (every operator read), or source:skt, source:subnet, source:alert, ... (one operator type)',
    }),
    minSeverity: Type.Optional(Type.Union(SEVERITIES.map((x) => Type.Literal(x)), { description: 'only findings at least this severe; default medium' })),
    perDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'at most this many tickets a day (UTC); the rest wait for the next day. Default 5' })),
    labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 50 }), { maxItems: 10, uniqueItems: true, description: 'added to each ticket: Jira labels, Gitea labels by name (they must exist). Never one the intake reads by' })),
    project: Type.Optional(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]*$', description: "jira: the project key, linear: the team key; default the Intake's project" })),
    issueType: Type.Optional(Type.String({ minLength: 1, description: "jira: the issue type; default the Intake's issueType, else Task" })),
    route: Type.Optional(Type.Union([Type.Literal('fixed'), Type.Literal('owner')], { description: 'fixed (the default): every ticket goes to the tracker; owner: to the Tickets repository of the nearest owner of the finding\'s service up the knowledge tree, the tracker when there is none (SPEC §5.20.3)' })),
    rules: Type.Optional(Type.Array(Type.Object({
      kinds: Type.Optional(Type.Array(Type.Union(FINDING_KINDS.map((k) => Type.Literal(k))), { minItems: 1, uniqueItems: true, description: 'findings of one of these kinds' })),
      words: Type.Optional(Type.Array(Type.String({ minLength: 2, maxLength: 60 }), { minItems: 1, maxItems: 10, description: 'all of these words (case ignored) in the title, subject, check or source' })),
      to: Type.String({ pattern: Name.pattern!, description: 'the intake (a repository\'s name) the ticket goes to' }),
    }, closed), { maxItems: 20, description: 'checked before the tree, in order; the first that matches wins' })),
  },
  closed,
);
export type AutoFile = Static<typeof AutoFileSchema>;
/** A doc site of the allow-list: a host and an optional path prefix, e.g. kubernetes.io or cloud.google.com/docs. */
export const DOC_SITE = '^(?=.{4,200}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+(/[A-Za-z0-9._~-]+)*$';
/** What a task's agent may look up beyond its prompt (SPEC §5.6.13): the knowledge, people, the allowed doc sites. In the Policy: a change is W1. */
export const TaskKnowledgeSchema = Type.Object(
  {
    docSites: Type.Optional(Type.Array(Type.String({ pattern: DOC_SITE }), {
      maxItems: 100, uniqueItems: true,
      description: 'the sites fetch_doc may read for a task\'s agent, through core (the worker never reaches them): a host (and every page on it) or a host with a path prefix, e.g. kubernetes.io, cloud.google.com/docs. Empty or unset: fetch_doc is not offered',
    })),
    searchCalls: Type.Optional(Type.Integer({ minimum: 0, maximum: 200, description: 'search_knowledge calls one task may make; default 30' })),
    fetchCalls: Type.Optional(Type.Integer({ minimum: 0, maximum: 100, description: 'fetch_doc calls one task may make; default 10' })),
    fetchChars: Type.Optional(Type.Integer({ minimum: 1000, maximum: 100_000, description: 'the longest text fetch_doc returns, in characters; default 20000' })),
    askCalls: Type.Optional(Type.Integer({ minimum: 0, maximum: 10, description: 'questions to people (ask_person) one task may send while it runs; default 3. 0: never' })),
    repoEvery: Type.Optional(Type.String({ pattern: '^[0-9]+(m|h)$', description: 'how often a knowledge-base repository (role knowledge-base) is looked at when no push webhook came: one look at its branch head; default 15m, at least 1m (docs/knowledge-repos.md)' })),
    internal: Type.Optional(Type.Object({
      readers: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 100, uniqueItems: true, description: 'the people (names or roles) who read the files of a knowledge base labelled internal; default the admins. MCP tokens and the Hyperhands service never do' })),
      agents: Type.Optional(Type.Array(Name, { maxItems: 100, uniqueItems: true, description: 'the Agents whose tasks are given (and may search and read) internal files; default none' })),
    }, { ...closed, description: 'who reads what a knowledge base labels internal (docs/knowledge-repos.md). In the Policy, so widening it waits for approval' })),
  },
  { ...closed, description: 'what a task\'s agent may look up while it works (SPEC §5.6.13)' },
);
const EnvRule = Type.Object(
  {
    W0: Type.Union([Type.Literal('auto'), Type.Literal('approve')]),
    W1: Type.Literal('approve', { description: 'W1 always needs a person' }),
    fourEyes: Type.Optional(Type.Boolean()),
  },
  closed,
);
/**
 * A permission rule (SPEC §5.10.17): always allow, always ask or never, for a server command, like Claude Code's
 * /permissions. In the Policy, so adding, changing or removing one is W1: a person approves the proposal.
 */
export const PermissionRuleSchema = Type.Object(
  {
    id: Name,
    effect: Type.Union([Type.Literal('allow'), Type.Literal('ask'), Type.Literal('deny')], { description: 'allow: runs (at once or once per task, see run); ask: a person approves each time; deny: never' }),
    command: Type.String({ minLength: 1, maxLength: 300, description: 'exact: the command; prefix: the first words, e.g. "du -xh *"; pattern: words, *, (a|b), [optional], ..., <path> <mount> <unit> <name> <n> <since>' }),
    match: Type.Optional(Type.Union([Type.Literal('exact'), Type.Literal('prefix'), Type.Literal('pattern')], { description: 'default: prefix when the command ends with " *" and has no other wildcard, else pattern' })),
    hosts: Type.Optional(Type.Array(Name, { minItems: 1, maxItems: 100, uniqueItems: true, description: 'only these hosts (by name)' })),
    env: Type.Optional(Type.String({ minLength: 1, maxLength: 63, description: 'only the hosts of this environment' })),
    user: Type.Optional(Type.String({ pattern: '^[a-z_][a-z0-9_-]{0,31}$', description: 'only when dop signs in as this account' })),
    run: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('once')], { description: 'allow: auto runs a read-only command at once; once (the default) asks a person once per task or conversation' })),
    writes: Type.Optional(Type.Boolean({ description: 'allow + auto: also a command that changes something runs by itself (never on production). Only when the owner picked it' })),
    by: Type.Optional(Type.String({ maxLength: 100, description: 'who added it' })),
    at: Type.Optional(Type.String({ maxLength: 40, description: 'when it was added (ISO time)' })),
    expires: Type.Optional(Type.String({ maxLength: 40, description: 'not in force after this time (ISO time); unset: never expires' })),
    note: Type.Optional(Type.String({ maxLength: 300 })),
  },
  closed,
);
export type PermissionRule = Static<typeof PermissionRuleSchema>;
/** A wait such as 30m, 8h or 3d (SPEC §7.4). */
const Wait = Type.String({ pattern: '^[1-9][0-9]{0,3}(m|h|d)$', description: 'a wait: minutes (m), hours (h) or days (d), e.g. 30m, 8h, 3d' });
/**
 * What happens to a question dop asked a person that nobody answers (SPEC §7.4): reminders, a second person, and the
 * pause. A question never fails a task by itself.
 */
export const QuestionSettingsSchema = Type.Object(
  {
    remind: Type.Optional(Type.Array(Wait, { maxItems: 6, uniqueItems: true, description: 'when to remind, counted from the question; default 1h, 8h, 24h. [] never reminds' })),
    escalate: Type.Optional(Type.Object({
      after: Type.Optional(Wait),
      to: Type.Array(Type.String({ minLength: 1, maxLength: 100 }), { minItems: 1, maxItems: 10, description: 'people or roles who are asked too' }),
    }, { ...closed, description: 'ask a second person or role too after this long (default 24h); unset: nobody else is asked' })),
    expire: Type.Optional(Type.Union([Wait, Type.Literal('never')], { description: 'after this long without an answer the task is paused (Waiting); an answer resumes it. Default 72h' })),
  },
  { ...closed, description: 'unanswered questions: reminders, escalation, and when the task pauses (SPEC §7.4)' },
);
/**
 * A pre-approved night action (SPEC §5.21.5): one exact step of one playbook that an on-duty agent may let run without
 * a person: a cluster change with its exact target, or fixed commands, nothing looser. Each run is audited and reported.
 */
export const NightActionSchema = Type.Object(
  {
    id: Name,
    agent: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'only for this agent; any on-duty agent when left out' })),
    playbook: Name,
    step: Name,
    change: Type.Optional(Type.Object(
      {
        action: Type.Union([Type.Literal('rollout-restart'), Type.Literal('scale'), Type.Literal('rollout-undo')]),
        kind: Type.String({ minLength: 1 }),
        namespace: Type.String({ minLength: 1 }),
        name: Type.String({ minLength: 1 }),
      },
      { ...closed, description: 'the exact cluster change the step makes' },
    )),
    commands: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 2000 }), { minItems: 1, maxItems: 10, description: 'or the exact fixed commands of the step (run), in order' })),
    why: Type.String({ minLength: 3, maxLength: 300 }),
  },
  closed,
);
export type NightAction = Static<typeof NightActionSchema>;

export const PolicySchema = kind(
  'Policy',
  Type.Object(
    {
      autonomy: Type.Optional(
        Type.Union([Type.Literal('dry-run'), Type.Literal('assisted'), Type.Literal('auto')], {
          description: 'dry-run: plans only; assisted: W0 also needs approval; auto: W0 per environment rule. Default dry-run.',
        }),
      ),
      environments: Type.Record(Type.String(), EnvRule),
      approvers: Type.Optional(Type.Object({ W0: Type.Optional(Strings), W1: Type.Optional(Strings), connections: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'who may add, change or delete connections, SSH keys, host keys and source tokens (names or roles); unset or empty: anyone signed in' })) }, closed)),
      links: Type.Optional(Type.Object({
        delegation: Type.Optional(Type.Boolean({ description: 'dop link: a person may let named colleagues\' tasks use one of their link credentials for up to 24 h, each use approved in their terminal; default off' })),
      }, { additionalProperties: false, description: 'dop link (SPEC §9.1.9)' })),
      approvals: Type.Optional(Type.Object({
        twoPerson: Type.Optional(Type.Boolean({ description: 'true (the default): a W1 change waits for a second person who may approve W1, never its author. false: any person signed in to the dashboard approves any change, their own too (agents, MCP, Hyperhands and API tokens never). Turning it off is W1; on again takes effect at once (SPEC §5.17)' })),
        toolGrants: Type.Optional(Type.Union([Type.Literal('direct'), Type.Literal('propose')], { description: "an agent's tool switch (Off / Read / Read + write) that gives more: direct (the default while the two-person rule is off) applies it at once when the person clicking may approve it themselves; propose keeps it a proposal for the Inbox. With the two-person rule on it is always a proposal" })),
        taskGrantHours: Type.Optional(Type.Number({ minimum: 0.25, maximum: 24, description: '"Allow all for this task" on a command card (SPEC §5.10.17, Allow all for this task): how many hours the task allowance holds at most (it also ends with the task). Default 4, at most 24' })),
      }, { ...closed, description: 'the two-person rule (SPEC §5.17); unset: DOP_TWO_PERSON of serve, else on' })),
      wholeHome: Type.Optional(Type.Object({
        confirm: Type.Optional(Type.Boolean({ description: 'true: with dop local up --native --whole-home, sandbox agents wait until a person signed in with a one-time code types the user name to confirm what agents get from that home, again after each change. false (the default): nothing waits; the Inbox and Health show the list as information (docs/laptop.md)' })),
      }, { ...closed, description: 'dop local up --native --whole-home (docs/laptop.md, A dedicated dop user)' })),
      never: Type.Optional(Strings),
      permissions: Type.Optional(Type.Array(PermissionRuleSchema, { maxItems: 300, description: 'permission rules for server commands (SPEC §5.10.17): deny, then ask, then allow' })),
      budgets: Type.Optional(Type.Object({ usdPerTask: Type.Optional(Type.Number({ minimum: 0 })), usdPerDay: Type.Optional(Type.Number({ minimum: 0 })) }, closed)),
      hours: Type.Optional(Type.Object({ tz: Type.String(), W1: Type.Optional(Type.String()) }, closed)),
      wip: Type.Optional(Type.Integer({ minimum: 1 })),
      questions: Type.Optional(QuestionSettingsSchema),
      stalls: Type.Optional(Type.Object({
        after: Type.Optional(Wait),
        notify: Type.Optional(Type.Object({
          slack: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: 'a Slack channel or user id the connected Slack bot writes the notice to once; unset: the dashboard only' })),
          quiet: Type.Optional(Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]-([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'HH:MM-HH:MM in the Policy hours.tz (UTC without it): no Slack notice then; it is sent when the quiet time ends' })),
          off: Type.Optional(Type.Boolean({ description: 'true: no notice at all (Needs you still lists the task)' })),
        }, closed)),
      }, { ...closed, description: 'why a task is not moving: after how long without progress a working task counts as stalled (default 15m), and the notice once a task waits on a person or stalls' })),
      improve: Type.Optional(Type.Object({ autoFile: Type.Optional(AutoFileSchema) }, { ...closed, description: 'Improve (SPEC §5.11): autoFile files matching findings as tickets by itself' })),
      outbox: Type.Optional(OutboxSettingsSchema),
      chat: Type.Optional(ChatSettingsSchema),
      context: Type.Optional(ContextSettingsSchema),
      models: Type.Optional(ModelsSettingsSchema),
      knowledge: Type.Optional(TaskKnowledgeSchema),
      nightActions: Type.Optional(Type.Array(NightActionSchema, { maxItems: 50, description: 'exact runbook steps an on-duty agent may run without a person (SPEC §5.21.5); empty by default. Being in the Policy, adding one always waits for approval' })),
      pollers: Type.Optional(Type.Object({
        tokensRunNow: Type.Optional(Type.Boolean({ description: 'true: API and MCP tokens (and agents) may ask a poller to run now (POST /api/pollers/<id>/run). Default false: only a person signed in' })),
      }, { ...closed, description: 'the Pollers (SPEC §11.1.2)' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Intake
/** The roles of a repository (SPEC §5.20.2): tickets (its issues are tasks, findings may be filed there), knowledge, skills. */
export const REPO_ROLES = ['tickets', 'knowledge', 'skills', 'knowledge-base'] as const;
const KB_NODE = '^(org|service):[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
const KbNode = Type.String({ pattern: KB_NODE, description: 'a node of the knowledge tree: org:<OrgUnit> or service:<Service>' });
const KbGlob = Type.String({ minLength: 1, maxLength: 200, pattern: '^(?!/)(?!.*(^|/)\\.\\.(/|$))[^\\x00-\\x1f]+$', description: 'a path pattern: * (within a folder), ** (any folders), ?' });
/**
 * A repository that is the company's knowledge base (role knowledge-base, docs/knowledge-repos.md): a handbook, a wiki
 * in git, an Obsidian vault, runbooks, ADRs. Its Markdown files become document chunks on the nodes of the tree.
 */
export const KnowledgeBaseSchema = Type.Object(
  {
    ref: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$', description: 'the branch read; the default branch when left out' })),
    include: Type.Optional(Type.Array(KbGlob, { minItems: 1, maxItems: 50, uniqueItems: true, description: 'the files read; default **/*.md and **/*.markdown' })),
    exclude: Type.Optional(Type.Array(KbGlob, { maxItems: 50, uniqueItems: true, description: 'files left out (after include), e.g. drafts/**, templates/**; dot folders (.obsidian, .git) always are' })),
    node: Type.Optional(Type.String({ pattern: KB_NODE, description: 'where a file goes when nothing else places it; default the repository\'s owner. Such files are listed in Needs a place' })),
    folders: Type.Optional(Type.Array(Type.Object({
      path: Type.String({ pattern: '^(?!/)(?!.*(^|/)\\.\\.(/|$))[^\\x00-\\x1f*?]+/$', description: 'a folder of the repository, ending in /' }),
      node: KbNode,
    }, closed), { maxItems: 200, description: 'folder → node: the files under a folder go on that node (the longest folder wins); front matter service/team/department of a file wins over it' })),
    label: Type.Optional(Type.Union([Type.Literal('team'), Type.Literal('internal')], { description: 'team (default): every agent and person who reads the node reads its files; internal: every file of it is internal' })),
    internal: Type.Optional(Type.Array(KbGlob, { maxItems: 50, uniqueItems: true, description: 'files labelled internal, e.g. internal/**: only the Policy\'s knowledge.internal readers and agents read them' })),
    maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000, description: 'at most this many files; default 2000' })),
    maxFileKb: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048, description: 'a larger file is skipped; default 256 KiB' })),
    webhookSecret: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'a stored connection (Connections → All sign-ins, kind Webhook secret) whose secret signs the push webhook: dop then takes only a signed one (GitHub X-Hub-Signature-256, Gitea X-Gitea-Signature)' })),
  },
  { ...closed, description: 'role knowledge-base: what is read and where it goes (docs/knowledge-repos.md)' },
);
/** One repository of a gitea Intake that lists them (SPEC §5.20.1): what it leaves out it takes from the Intake. */
export const IntakeRepositorySchema = Type.Object(
  {
    repository: Type.String({ pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', description: 'owner/name' }),
    as: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the name its tickets and its Pollers row go by (an old intake\'s name keeps its tasks); default <intake>-<repository name>' })),
    credential: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'only when this repository needs another Credential than the intake\'s (gitea-token; github: github-token or github-app)' })),
    labels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'only issues with one of these labels; default the intake\'s' })),
    playbooks: Type.Optional(Type.Array(Name, { minItems: 1, uniqueItems: true })),
    environment: Type.Optional(Type.String({ minLength: 1, maxLength: 63 })),
    coordinator: Type.Optional(Name),
    doneStatus: Type.Optional(Type.String({ minLength: 1 })),
    roles: Type.Optional(Type.Array(Type.Union(REPO_ROLES.map((r) => Type.Literal(r))), { minItems: 1, uniqueItems: true, description: 'tickets, knowledge, skills, knowledge-base (several allowed); default tickets. Without tickets its issues are not read; knowledge-base: the whole repository is the company\'s knowledge base (see knowledge)' })),
    knowledge: Type.Optional(KnowledgeBaseSchema),
    owner: Type.Optional(Type.String({ pattern: '^(org|service):[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', description: 'the node of the knowledge tree it belongs to: org:<OrgUnit> or service:<Service>; default the Service that lists it, else the company' })),
    enabled: Type.Optional(Type.Boolean({ description: 'false: this repository is not read; default the intake\'s' })),
  },
  closed,
);
export const IntakeSchema = kind(
  'Intake',
  Type.Object(
    {
      type: Type.Union([Type.Literal('jira'), Type.Literal('linear'), Type.Literal('gitea'), Type.Literal('slack'), Type.Literal('github')], { description: 'github: knowledge bases only (its repositories have the role knowledge-base), read with a github-token or github-app Credential' }),
      credential: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the core-held Credential it signs in with; without it, the one matching connection of this workspace (github: a github-token or github-app Credential, needed)' })),
      site: Type.Optional(Type.String({ pattern: '^https://' })),
      jql: Type.Optional(Type.String()),
      repository: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', description: 'gitea: the repository whose issues are read, owner/name (one repository; or list them in repositories)' })),
      repositories: Type.Optional(Type.Array(IntakeRepositorySchema, { minItems: 1, maxItems: 100, description: 'gitea: every repository of the server this intake reads, each with its own overrides (SPEC §5.20); read as one intake per repository. github: the knowledge-base repositories it reads' })),
      teams: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'linear: team keys, e.g. OPS' })),
      labels: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: 'linear, gitea: only issues with one of these labels' })),
      assignee: Type.Optional(Type.String({ minLength: 1, description: 'linear: "me" (the account of the key) or an e-mail' })),
      project: Type.Optional(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]*$', description: 'jira: the project key, linear: the team key, that a Recurring work proposal is filed in ("Create ticket"); default: the one project of jql, the first of teams' })),
      issueType: Type.Optional(Type.String({ minLength: 1, description: 'jira: the issue type a proposal is filed as; default Task' })),
      webhookSecret: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'jira: a stored connection (Connections → All sign-ins, kind Webhook secret) whose secret the Jira webhook is signed with (POST /api/sources/<intake>/jira, docs/jira.md): a comment or a change is read at once; polling stays the fallback' })),
      doneStatus: Type.Optional(Type.String({ minLength: 1, description: 'jira, linear: the status a finished ticket is moved to; without it the status is left alone. gitea: closed (the default) or open' })),
      pollEvery: Type.Optional(Duration),
      playbooks: Type.Optional(Type.Array(Name, { minItems: 1, uniqueItems: true, description: 'triage of a ticket from this intake picks only from these playbooks (of the workspace or shared); without it, every playbook that fits the intake\'s provider' })),
      environment: Type.Optional(Type.String({ minLength: 1, maxLength: 63, description: 'the environment of a ticket from this intake when triage finds none and the ticket gives no environment input; one of the Policy\'s environments. A ticket that names one keeps it' })),
      epicsAsGroups: Type.Optional(Type.Boolean()),
      mode: Type.Optional(Type.Literal('socket')),
      channels: Type.Optional(Type.Union([Type.Literal('auto'), Strings], { description: 'a list, or "auto": every channel the bot is a member of' })),
      excludeChannels: Type.Optional(Strings),
      mentions: Type.Optional(Type.Array(Type.String({ pattern: '^@[a-z0-9._-]+$' }), { description: 'team user groups whose mentions are asks for the team, e.g. @sre' })),
      classifier: Type.Optional(Name),
      sort: Type.Optional(Type.Union([Type.Literal('words'), Type.Literal('mentions')], {
        description: 'slack messages that mention nobody: words (default): code lets questions, requests and problems through to the model; mentions: they are never read by a model',
      })),
      keywords: Type.Optional(Type.Array(Type.String({ minLength: 3 }), { description: 'slack: words that always get a message looked at, e.g. your service names' })),
      reply: Type.Optional(Type.Union([Type.Literal('manual'), Type.Literal('suggest'), Type.Literal('auto')], {
        description: 'Slack asks: manual (a card only), suggest (a card with a drafted reply, the default), auto (the bot answers informational asks itself)',
      })),
      replyChannels: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal('manual'), Type.Literal('suggest'), Type.Literal('auto')]), {
        description: 'per channel (name with or without #, or id): overrides reply; auto is opt-in per channel',
      })),
      replyModel: Type.Optional(Name),
      taskThreads: Type.Optional(Type.String({ pattern: '^#?[A-Za-z0-9._-]{1,80}$', description: 'slack: a channel (#name or id) where every task gets its card and thread; unset: only tasks someone names in Slack get a thread (that conversation)' })),
      autoConfidence: Type.Optional(Type.Number({ minimum: 0.5, maximum: 1, description: 'auto replies only at or above this confidence (default 0.85)' })),
      coordinator: Name,
      enabled: Type.Optional(Type.Boolean({ description: 'false: devops-operator stops reading this intake (Settings → Operators); default true' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Source
const LabelName = Type.String({ pattern: '^[a-zA-Z_][a-zA-Z0-9_]*$' });
/** Labels and the regular expressions their values must match in full, as in a Prometheus matcher `label=~"re"`. */
const Matchers = Type.Record(LabelName, Type.String({ minLength: 1, maxLength: 500 }), { maxProperties: 20, additionalProperties: false });
export const AlertmanagerSchema = Type.Object(
  {
    url: Type.Optional(Type.String({ pattern: '^https?://[^/@\\s?#]+(/[^@\\s?#]*)?$', description: 'the Alertmanager address when it needs no sign-in; with a credential the address comes from its connection' })),
    match: Type.Optional(Type.Record(LabelName, Type.String({ minLength: 1, maxLength: 500 }), { maxProperties: 20, additionalProperties: false, description: 'only alerts whose labels match all of these, e.g. { severity: "warning|critical" }' })),
    exclude: Type.Optional(Type.Array(Matchers, { maxItems: 50, description: 'an alert that matches every label of one entry is left out, e.g. [{ alertname: Watchdog }]' })),
    pollEvery: Type.Optional(Type.String({ pattern: '^[0-9]+(s|m|h)$', description: 'how often core reads it; default 60s, at least 15s' })),
    receive: Type.Optional(Type.Boolean({ description: 'push instead of poll: the Alertmanager sends its webhook to POST /api/sources/<name>/alertmanager with this source\'s token (dop source token <name>); no url, credential or pollEvery then' })),
    staleAfter: Type.Optional(Type.String({ pattern: '^[0-9]+(m|h)$', description: 'receive only: no push for this long is shown as stale in Fleet and Pollers (findings stay); about 3 x repeat_interval; default 3h, at least 5m' })),
  },
  { ...closed, description: 'type alertmanager: the firing alerts of a Prometheus Alertmanager, read-only: core reads its API v2, or receives its webhook (receive: true)' },
);
/** The monitor states a polled Datadog source takes (GET /api/v1/monitor): Alert, Warn and No Data by default. */
export const DATADOG_STATES = ['Alert', 'Warn', 'No Data'] as const;
export const DatadogSchema = Type.Object(
  {
    match: Type.Optional(Type.Record(LabelName, Type.String({ minLength: 1, maxLength: 500 }), { maxProperties: 20, additionalProperties: false, description: 'only alerts whose labels match all of these, e.g. { env: "prod" } (labels: alertname, severity, state, priority, monitor_id, host, service, env and the tags)' })),
    exclude: Type.Optional(Type.Array(Matchers, { maxItems: 50, description: 'an alert that matches every label of one entry is left out, e.g. [{ service: "canary" }]' })),
    pollEvery: Type.Optional(Type.String({ pattern: '^[0-9]+(s|m|h)$', description: 'how often core reads the monitors; default 60s, at least 30s' })),
    states: Type.Optional(Type.Array(Type.Union(DATADOG_STATES.map((s) => Type.Literal(s))), { minItems: 1, uniqueItems: true, description: 'polled: the monitor states that become alerts; default Alert, Warn and No Data' })),
    monitorTags: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z0-9_.:/-]{1,200}$' }), { maxItems: 20, uniqueItems: true, description: 'polled: only monitors with all of these monitor tags, e.g. [team:platform]' })),
    receive: Type.Optional(Type.Boolean({ description: 'push instead of poll: the Datadog Webhooks integration posts to POST /api/sources/<name>/datadog with this source\'s token as a custom header (dop source token <name>); no credential or pollEvery then' })),
    staleAfter: Type.Optional(Type.String({ pattern: '^[0-9]+(m|h)$', description: 'receive only: no push for this long is shown as stale (findings stay); Datadog posts only when a monitor changes, so by default only "no push yet" is stale; at least 5m' })),
    site: Type.Optional(Type.String({ pattern: '^(datadoghq\\.com|datadoghq\\.eu|us3\\.datadoghq\\.com|us5\\.datadoghq\\.com|ap1\\.datadoghq\\.com|ap2\\.datadoghq\\.com|ddog-gov\\.com)$', description: 'receive only: the Datadog site the monitor links point to when the webhook has no $LINK; polled sources take it from their connection' })),
  },
  { ...closed, description: 'type datadog: the monitors of Datadog in Alert, Warn or No Data, read-only: core reads its monitors API, or receives the Webhooks integration (receive: true)' },
);
export const SourceSchema = kind(
  'Source',
  Type.Object(
    {
      type: Type.Union(SourceTypes.map((t) => Type.Literal(t)), { description: 'the operator this connection reads (SPEC §5.11.2)' }),
      inCluster: Type.Optional(Type.Boolean({ description: 'read it in the cluster devops-operator itself runs in' })),
      clusters: Type.Optional(Type.Array(Name, { description: 'the other clusters its objects are listed in: types finops and ward read clusters joined through the DOP Cluster Agent (dop cluster list) by name; kubeconfig Credentials are named here too but not read yet' })),
      endpoint: Type.Optional(Type.String({ pattern: '^https://', description: 'its API, when it is not read from clusters' })),
      machines: Type.Optional(Type.Boolean({ description: 'type skt: plain machines send their skt-agent reports here, each with its own token (dop admin api machine add)' })),
      credential: Type.Optional(Name),
      alertmanager: Type.Optional(AlertmanagerSchema),
      datadog: Type.Optional(DatadogSchema),
      toolServers: Type.Optional(Type.Array(Name, { description: 'tool servers that come with this source; agents lose them while it is off' })),
      enabled: Type.Optional(Type.Boolean({ description: 'false: devops-operator stops reading it (Settings → Operators); default true' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- the knowledge tree (SPEC §5.6)
export const ORG_LEVELS = ['company', 'department', 'team'] as const;
export const OrgUnitSchema = kind(
  'OrgUnit',
  Type.Object(
    {
      level: Type.Union(ORG_LEVELS.map((l) => Type.Literal(l)), { description: 'company (the top), department (under a company) or team (under a department or a company)' }),
      title: Type.String({ minLength: 1, maxLength: 120 }),
      parent: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the OrgUnit above; none for a company' })),
      owners: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 120 }), { maxItems: 20, description: 'people or groups who answer for it (names, not addresses)' })),
      description: Type.Optional(Type.String({ maxLength: 500 })),
    },
    closed,
  ),
);
const RepoName = Type.String({ pattern: '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$', description: 'owner/name' });
const LabelKey = Type.String({ pattern: '^[a-zA-Z_][a-zA-Z0-9_]*$' });
export const ServiceSchema = kind(
  'Service',
  Type.Object(
    {
      title: Type.String({ minLength: 1, maxLength: 120 }),
      team: Type.Optional(Type.String({ pattern: Name.pattern!, description: 'the OrgUnit that owns it (a team, or a department or company)' })),
      description: Type.Optional(Type.String({ maxLength: 500 })),
      aliases: Type.Optional(Type.Array(Type.String({ minLength: 2, maxLength: 60 }), { maxItems: 20, uniqueItems: true, description: 'other names people use for it ("billing api", "payments"); a task whose words name one is suggested this service' })),
      repos: Type.Optional(Type.Array(Type.Object({
        host: Type.Union([Type.Literal('gitea'), Type.Literal('github'), Type.Literal('bitbucket')]),
        credential: Type.String({ pattern: Name.pattern!, description: 'the Credential core reads it with (gitea-token, github-token or bitbucket-token)' }),
        repo: RepoName,
        ref: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$', description: 'the branch or tag the docs are read from; the default branch when left out' })),
        docsPath: Type.String({ pattern: '^(?!.*(^|/)\\.\\.(/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}/$|^$', description: 'the folder whose Markdown files are imported, ending in /; "" for the whole repository' }),
        sync: Type.Optional(Type.Boolean({ description: 'false: its docs are not imported; default true' })),
      }, closed), { maxItems: 20 })),
      environments: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' }), { maxItems: 20, uniqueItems: true, description: 'the environments it runs in, e.g. staging, prod' })),
      cluster: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: 'the Kubernetes cluster it runs in' })),
      namespaces: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' }), { maxItems: 20, uniqueItems: true })),
      cloudAccounts: Type.Optional(Type.Array(Type.Object({
        provider: Type.Union([Type.Literal('aws'), Type.Literal('gcp'), Type.Literal('azure')]),
        id: Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$', description: 'the account, project or subscription id' }),
        environment: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$' })),
      }, closed), { maxItems: 20 })),
      dependsOn: Type.Optional(Type.Array(Type.String({ pattern: Name.pattern! }), { maxItems: 30, uniqueItems: true, description: 'the Services it calls or needs; a task of this one also gets their top facts and docs' })),
      match: Type.Optional(Type.Object({
        repos: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z0-9_.*?-]+/[A-Za-z0-9_.*?-]+$' }), { maxItems: 50, description: 'repositories (owner/name, * and ?) whose tickets are this service\'s; its own repos count without listing them' })),
        projects: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Za-z][A-Za-z0-9_]*$' }), { maxItems: 20, description: 'Jira project keys or Linear team keys' })),
        labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 80 }), { maxItems: 30, description: 'ticket labels' })),
        alerts: Type.Optional(Type.Record(LabelKey, Type.String({ minLength: 1, maxLength: 300 }), { maxProperties: 10, additionalProperties: false, description: 'alert labels and the regular expressions their values match in full, e.g. { service: "billing|billing-api" }' })),
      }, closed)),
      toolServers: Type.Optional(Type.Array(Type.String({ pattern: Name.pattern! }), { maxItems: 30, uniqueItems: true, description: 'the ToolServers a task of this service needs; a step gets only these of its agent\'s tools. It never gives an agent a tool its allow list lacks' })),
      docs: Type.Optional(Type.Object({
        every: Type.Optional(Duration),
        maxFiles: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
        maxFileKb: Type.Optional(Type.Integer({ minimum: 1, maximum: 2048 })),
      }, { ...closed, description: 'the docs import: how often (default 1h), at most how many files per repository (default 300) and how large one (default 256 KiB)' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- cloud accounts (SPEC §5.18, docs/cloud-identity.md)
/**
 * A cloud account dop reads by federation: it signs a short token as `dop:<profile>:<name>`, the cloud trades it for
 * credentials of minutes, nothing is stored. Level 1 is read-only; writes (level 2, 3) are not in this kind yet.
 */
export const CLOUD_PROVIDERS = ['aws', 'gcp'] as const;
const GcpId = Type.String({ pattern: '^[a-z0-9-]{4,32}$', description: 'lower case letters, digits and dashes, 4–32' });
export const CloudAccountSchema = kind(
  'CloudAccount',
  Type.Object(
    {
      provider: Type.Union(CLOUD_PROVIDERS.map((p) => Type.Literal(p)), { description: 'aws or gcp (azure later)' }),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
      mode: Type.Optional(Type.Literal('read-only', { description: 'read-only: the only mode of level 1; the role or service account must not be able to write, and Check access proves it' })),
      environment: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9-]{0,62}$', description: 'the environment it belongs to, e.g. prod' })),
      aws: Type.Optional(Type.Object(
        {
          accountId: Type.String({ pattern: '^[0-9]{12}$', description: 'the 12-digit account id' }),
          roleArn: Type.String({ pattern: '^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9+=,.@_/-]{1,512}$', description: 'the role dop assumes with its token (AssumeRoleWithWebIdentity)' }),
          region: Type.String({ pattern: '^[a-z]{2}-[a-z]+-[0-9]$', description: 'the region of the STS endpoint and of the reads, e.g. eu-central-1' }),
          regions: Type.Optional(Type.Array(Type.String({ pattern: '^[a-z]{2}-[a-z]+-[0-9]$' }), { maxItems: 20, uniqueItems: true, description: 'regions whose EC2, EKS and RDS are counted; default the region' })),
          sessionSeconds: Type.Optional(Type.Integer({ minimum: 900, maximum: 3600, description: 'how long the credentials live; default 900 (15 minutes)' })),
          costExplorer: Type.Optional(Type.Boolean({ description: 'read the cost of this month so far once a day; Cost Explorer charges USD 0.01 a call. Default false' })),
        },
        { ...closed, description: 'provider aws' },
      )),
      gcp: Type.Optional(Type.Object(
        {
          projectNumber: Type.String({ pattern: '^[0-9]{6,20}$', description: 'the project number (not the id): the pool lives in it' }),
          projectId: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]$', description: 'the project id, for the templates and the reads; read from the project when left out' })),
          pool: GcpId,
          provider: GcpId,
          serviceAccount: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$', description: 'impersonate this service account; without it the federated identity is given roles directly' })),
          tokenSeconds: Type.Optional(Type.Integer({ minimum: 900, maximum: 3600, description: 'how long the impersonated token lives; default 900' })),
        },
        { ...closed, description: 'provider gcp: Workload Identity Federation' },
      )),
      pollEvery: Type.Optional(Type.String({ pattern: '^[0-9]+(m|h)$', description: 'how often the cloud poller reads it; default 15m, at least 5m' })),
      enabled: Type.Optional(Type.Boolean({ description: 'false: dop stops reading it and mints no token for it; default true' })),
    },
    closed,
  ),
);

export const SCHEMAS = {
  Workspace: WorkspaceSchema,
  ModelConfig: ModelConfigSchema,
  ModelProvider: ModelProviderSchema,
  ToolServer: ToolServerSchema,
  Credential: CredentialSchema,
  Agent: AgentSchema,
  Playbook: PlaybookSchema,
  Policy: PolicySchema,
  Intake: IntakeSchema,
  Source: SourceSchema,
  OrgUnit: OrgUnitSchema,
  Service: ServiceSchema,
  CloudAccount: CloudAccountSchema,
} as const;

export type Kind = keyof typeof SCHEMAS;
export const KINDS = Object.keys(SCHEMAS) as Kind[];
export type Workspace = Static<typeof WorkspaceSchema>;
export type ModelConfig = Static<typeof ModelConfigSchema>;
export type ModelProvider = Static<typeof ModelProviderSchema>;
export type ToolServer = Static<typeof ToolServerSchema>;
export type Tool = Static<typeof ToolSchema>;
export type Credential = Static<typeof CredentialSchema>;
export type Agent = Static<typeof AgentSchema>;
export type Playbook = Static<typeof PlaybookSchema>;
export type Policy = Static<typeof PolicySchema>;
export type Intake = Static<typeof IntakeSchema>;
export type Source = Static<typeof SourceSchema>;
export type OrgUnit = Static<typeof OrgUnitSchema>;
export type Service = Static<typeof ServiceSchema>;
export type CloudAccount = Static<typeof CloudAccountSchema>;
export type Resource = Workspace | ModelConfig | ModelProvider | ToolServer | Credential | Agent | Playbook | Policy | Intake | Source | OrgUnit | Service | CloudAccount;
export type ResourceOf<K extends Kind> = Static<(typeof SCHEMAS)[K]>;
