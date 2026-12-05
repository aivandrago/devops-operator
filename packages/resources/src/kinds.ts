/**
 * The resource kinds of devops-operator (SPEC §5.10.1). One TypeBox definition gives both the TypeScript type and the JSON Schema.
 * Objects are closed (`additionalProperties: false`) so that a typo in a YAML file is an error, not a silently ignored key.
 */
import { Type, type Static, type TSchema } from '@sinclair/typebox';

export const API_VERSION = 'devops-operator/v1alpha1';

const closed = { additionalProperties: false } as const;
const Name = Type.String({ pattern: '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$', description: 'lower case letters, digits and dashes' });
const Duration = Type.String({ pattern: '^[0-9]+(s|m|h|d)$', description: 'a duration such as 30s, 15m, 1h, 7d' });
export const TierSchema = Type.Union([Type.Literal('R'), Type.Literal('W0'), Type.Literal('W1'), Type.Literal('X')]);
export type Tier = Static<typeof TierSchema>;
const Strings = Type.Array(Type.String({ minLength: 1 }));
const KeychainRef = Type.Object({ keychain: Type.String({ minLength: 1, description: 'item name under the workspace keychainPrefix' }) }, closed);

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
    { apiVersion: Type.Literal(API_VERSION), kind: Type.Literal(k), metadata: Metadata, spec },
    { ...closed, $id: `${k}` },
  );
}

// ---------------------------------------------------------------- Workspace
export const WorkspaceSchema = kind(
  'Workspace',
  Type.Object(
    {
      title: Type.String(),
      colour: Type.Optional(Type.String({ pattern: '^#[0-9a-fA-F]{6}$' })),
      keychainPrefix: Type.String({ pattern: '^devops-operator/[a-z0-9-]+/$' }),
      intake: Type.Optional(Type.Array(Name)),
      model: Type.Optional(Name),
      policy: Name,
      egress: Type.Optional(Strings),
      state: Type.Optional(Type.Object({ dir: Type.String() }, closed)),
      hours: Type.Optional(Type.Object({ tz: Type.String(), days: Type.Optional(Strings) }, closed)),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- ModelConfig
export const ModelConfigSchema = kind(
  'ModelConfig',
  Type.Object(
    {
      model: Type.String({ pattern: '^claude-' }),
      route: Type.Union([Type.Literal('subscription'), Type.Literal('api'), Type.Literal('bedrock'), Type.Literal('vertex')]),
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
export const ToolServerSchema = kind(
  'ToolServer',
  Type.Object(
    {
      type: Type.Union([Type.Literal('cli'), Type.Literal('mcp-stdio'), Type.Literal('mcp-http'), Type.Literal('a2a')]),
      image: Type.Optional(Type.String()),
      command: Type.Optional(Strings),
      url: Type.Optional(Type.String({ pattern: '^https?://' })),
      agentCard: Type.Optional(Type.String({ pattern: '^https?://' })),
      credential: Type.Optional(Name),
      runsIn: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('worker')])),
      egress: Type.Optional(Strings),
      shell: Type.Optional(Type.Boolean({ description: 'allow shell operators in commands (off by default)' })),
      tools: Type.Array(ToolSchema, { minItems: 1 }),
      deny: Type.Optional(Strings),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Credential
export const CredentialTypes = [
  'aws-sts', 'gcp-impersonation', 'github-app', 'bitbucket-token', 'atlassian-token', 'slack-bot', 'ssh-key', 'ssh-ca', 'kubeconfig', 'anthropic-api',
] as const;
export const CredentialSchema = kind(
  'Credential',
  Type.Object(
    {
      type: Type.Union(CredentialTypes.map((t) => Type.Literal(t))),
      source: Type.Optional(KeychainRef),
      ttl: Type.Optional(Duration),
      mintTier: Type.Optional(TierSchema),
      heldBy: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('worker')])),
      roleArn: Type.Optional(Type.String({ pattern: '^arn:aws[a-z-]*:iam::[0-9]{12}:role/.+' })),
      region: Type.Optional(Type.String()),
      serviceAccount: Type.Optional(Type.String({ pattern: '^[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$' })),
      appId: Type.Optional(Type.Integer({ minimum: 1 })),
      installationId: Type.Optional(Type.Integer({ minimum: 1, description: 'github-app: the installation to mint for; optional when the App has one installation' })),
      sessionPolicy: Type.Optional(Type.String({ description: 'aws-sts: an IAM policy document (JSON) that narrows the session below the role' })),
      repositories: Type.Optional(Strings),
      hosts: Type.Optional(Type.Array(Type.Object({ host: Type.String(), user: Type.String(), proxyJump: Type.Optional(Type.String()) }, closed), { minItems: 1 })),
      knownHosts: Type.Optional(Type.String()),
      lifetime: Type.Optional(Type.Union([Type.Literal('task'), Duration])),
      cluster: Type.Optional(Type.String({ pattern: '^(eks:[A-Za-z0-9][A-Za-z0-9_-]{0,99}|gke:[a-z][a-z0-9-]{4,29}/[a-z0-9-]+/[a-z0-9-]+)$', description: 'kubeconfig: eks:<name> or gke:<project>/<location>/<name>' })),
      via: Type.Optional(Type.String({ description: 'kubeconfig: the aws-sts or gcp-impersonation credential the cluster token is made from' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Agent
export const AgentSchema = kind(
  'Agent',
  Type.Object(
    {
      role: Type.Union([Type.Literal('coordinator'), Type.Literal('task'), Type.Literal('specialist')]),
      model: Name,
      instructions: Type.String({ minLength: 1 }),
      tools: Type.Optional(Type.Array(Type.Object({ server: Name, allow: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) }, closed))),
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
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Playbook
export const PlaybookSchema = kind(
  'Playbook',
  Type.Object(
    {
      title: Type.String(),
      match: Type.Optional(Type.Object({ jql: Type.Optional(Type.String()), labels: Type.Optional(Strings), hints: Type.Optional(Strings) }, closed)),
      agent: Name,
      inputs: Type.Optional(
        Type.Array(Type.Object({ name: Type.String(), required: Type.Optional(Type.Boolean()), oneOf: Type.Optional(Strings) }, closed)),
      ),
      steps: Type.Array(
        Type.Object(
          {
            id: Name,
            do: Type.String({ minLength: 1 }),
            tier: TierSchema,
            runBy: Type.Optional(Type.Union([Type.Literal('core'), Type.Literal('agent')])),
            credential: Type.Optional(Type.String()),
          },
          closed,
        ),
        { minItems: 1 },
      ),
      verify: Type.Optional(Strings),
      rollback: Type.Optional(Type.String()),
      /** How long a person takes to do this by hand, for Improve's people's hours a month. */
      manualMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_080 })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Policy
const EnvRule = Type.Object(
  {
    W0: Type.Union([Type.Literal('auto'), Type.Literal('approve')]),
    W1: Type.Literal('approve', { description: 'W1 always needs a person' }),
    fourEyes: Type.Optional(Type.Boolean()),
  },
  closed,
);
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
      approvers: Type.Optional(Type.Object({ W0: Type.Optional(Strings), W1: Type.Optional(Strings) }, closed)),
      never: Type.Optional(Strings),
      budgets: Type.Optional(Type.Object({ usdPerTask: Type.Optional(Type.Number({ minimum: 0 })), usdPerDay: Type.Optional(Type.Number({ minimum: 0 })) }, closed)),
      hours: Type.Optional(Type.Object({ tz: Type.String(), W1: Type.Optional(Type.String()) }, closed)),
      wip: Type.Optional(Type.Integer({ minimum: 1 })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Intake
export const IntakeSchema = kind(
  'Intake',
  Type.Object(
    {
      type: Type.Union([Type.Literal('jira'), Type.Literal('slack')]),
      site: Type.Optional(Type.String({ pattern: '^https://' })),
      jql: Type.Optional(Type.String()),
      pollEvery: Type.Optional(Duration),
      epicsAsGroups: Type.Optional(Type.Boolean()),
      mode: Type.Optional(Type.Literal('socket')),
      channels: Type.Optional(Type.Union([Type.Literal('auto'), Strings], { description: 'a list, or "auto": every channel the bot is a member of' })),
      excludeChannels: Type.Optional(Strings),
      mentions: Type.Optional(Type.Array(Type.String({ pattern: '^@[a-z0-9._-]+$' }), { description: 'team user groups whose mentions are asks for the team, e.g. @sre' })),
      classifier: Type.Optional(Name),
      reply: Type.Optional(Type.Union([Type.Literal('manual'), Type.Literal('suggest'), Type.Literal('auto')], {
        description: 'Slack asks: manual (a card only), suggest (a card with a drafted reply, the default), auto (the bot answers informational asks itself)',
      })),
      replyChannels: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Literal('manual'), Type.Literal('suggest'), Type.Literal('auto')]), {
        description: 'per channel (name with or without #, or id): overrides reply; auto is opt-in per channel',
      })),
      replyModel: Type.Optional(Name),
      autoConfidence: Type.Optional(Type.Number({ minimum: 0.5, maximum: 1, description: 'auto replies only at or above this confidence (default 0.85)' })),
      coordinator: Name,
      enabled: Type.Optional(Type.Boolean({ description: 'false: devops-operator stops reading this intake (Settings → Operators); default true' })),
    },
    closed,
  ),
);

// ---------------------------------------------------------------- Source
export const SourceTypes = ['skt', 'subnet', 'alert', 'vpa', 'cost'] as const;
export const SourceSchema = kind(
  'Source',
  Type.Object(
    {
      type: Type.Union(SourceTypes.map((t) => Type.Literal(t)), { description: 'the operator this connection reads (SPEC §5.11.2)' }),
      clusters: Type.Optional(Type.Array(Name, { description: 'kubeconfig Credentials of the clusters its objects are listed in' })),
      endpoint: Type.Optional(Type.String({ pattern: '^https://', description: 'its API, when it is not read from clusters' })),
      credential: Type.Optional(Name),
      toolServers: Type.Optional(Type.Array(Name, { description: 'tool servers that come with this source; agents lose them while it is off' })),
      enabled: Type.Optional(Type.Boolean({ description: 'false: devops-operator stops reading it (Settings → Operators); default true' })),
    },
    closed,
  ),
);

export const SCHEMAS = {
  Workspace: WorkspaceSchema,
  ModelConfig: ModelConfigSchema,
  ToolServer: ToolServerSchema,
  Credential: CredentialSchema,
  Agent: AgentSchema,
  Playbook: PlaybookSchema,
  Policy: PolicySchema,
  Intake: IntakeSchema,
  Source: SourceSchema,
} as const;

export type Kind = keyof typeof SCHEMAS;
export const KINDS = Object.keys(SCHEMAS) as Kind[];
export type Workspace = Static<typeof WorkspaceSchema>;
export type ModelConfig = Static<typeof ModelConfigSchema>;
export type ToolServer = Static<typeof ToolServerSchema>;
export type Tool = Static<typeof ToolSchema>;
export type Credential = Static<typeof CredentialSchema>;
export type Agent = Static<typeof AgentSchema>;
export type Playbook = Static<typeof PlaybookSchema>;
export type Policy = Static<typeof PolicySchema>;
export type Intake = Static<typeof IntakeSchema>;
export type Source = Static<typeof SourceSchema>;
export type Resource = Workspace | ModelConfig | ToolServer | Credential | Agent | Playbook | Policy | Intake | Source;
export type ResourceOf<K extends Kind> = Static<(typeof SCHEMAS)[K]>;
