/**
 * The policy engine (SPEC §9): code, not a model. It maps every proposed call to a tool and a tier, then decides
 * allow / ask / deny from the tier, the environment, the workspace Policy and the autonomy mode.
 * The model can ask for anything; it can never raise its own tier.
 */
import { allowSelects, globMatch, type Agent, type Policy, type Tier, type ToolServer } from '@devops-operator/resources';
import { ShellSyntaxError, splitCommand } from './argv.js';
import { builtinX, matchesDeny, matchesPrefix } from './match.js';
import { decideSsh } from './ssh.js';

export type Verdict = 'allow' | 'ask' | 'deny';
export type Autonomy = 'dry-run' | 'assisted' | 'auto';

export type Call =
  | { server: string; kind: 'cli'; command: string }
  | { server: string; kind: 'mcp'; tool: string }
  | { server: string; kind: 'ssh'; host: string; argv: string[] };

export interface DecideInput {
  policy: Policy['spec'];
  agent: Agent['spec'];
  /** ToolServers by name, as resolved for the task's workspace. */
  servers: Record<string, ToolServer['spec']>;
  /** The task's environment (dev, staging, prod…). Unknown or missing = treated as the strictest. */
  env?: string;
  call: Call;
  /** Context keys checked against the deny table, e.g. `aws:222222222222`, `repo:infra`. */
  denyKeys?: string[];
  isDenied?: (keys: string[]) => { key: string; reason: string } | undefined;
  spentUsd?: { task?: number; day?: number };
  /** USD a person added to this one task's budget (task-budget.ts): the task budget in force is usdPerTask + this. */
  extraUsdPerTask?: number;
  /** The agent's name, for the messages a person reads. */
  agentName?: string;
  /** ssh: the two-person rule in force (false: one person approves production, typing the host name). Unset: on. */
  twoPerson?: boolean;
  /** ssh: has a person approved a command under this "ask once per task" permission rule here already? */
  granted?: (rule: string) => boolean;
}

export interface Decision {
  verdict: Verdict;
  reason: string;
  server: string;
  /** The ToolServer tool entry the call matched. */
  tool?: string;
  tier?: Tier;
  argv?: string[];
  /** For `ask`: who may approve, and whether the requester is excluded. */
  approvers?: string[];
  fourEyes?: boolean;
  /** In dry-run, what the verdict would have been. */
  wouldBe?: Verdict;
  /** ssh: the host (by name), the account, the address and whether it is production. */
  host?: string;
  user?: string;
  address?: string;
  production?: boolean;
  /** ssh: the pattern the command matched. */
  rule?: string;
  /** ssh: the permission rule of the Policy that decided it (permissions.ts), and what it did. */
  permission?: { id: string; effect: 'deny' | 'ask' | 'auto' | 'once'; command: string };
  /** ssh, two-person rule off: a production host; the one approver types this host name to confirm. */
  confirm?: string;
  /** ssh: a person's task allowance (core task-allowance.ts) lets this command run without a card: its id. */
  allowance?: string;
}

const STRICTEST = { W0: 'approve', W1: 'approve', fourEyes: true } as const;

/** Decision for a tier alone: used for plan steps (playbook steps carry their tier) and after a call is classified. */
export function decideTier(policy: Policy['spec'], tier: Tier, env?: string): Omit<Decision, 'server'> {
  const autonomy: Autonomy = policy.autonomy ?? 'dry-run';
  const rule = (env && policy.environments[env]) || STRICTEST;
  const envNote = env && policy.environments[env] ? `env ${env}` : `env ${env ?? '(none)'} is not in the policy, so the strictest rule applies`;
  let verdict: Verdict;
  let reason: string;
  if (tier === 'X') return { verdict: 'deny', tier, reason: 'tier X: never allowed' };
  if (tier === 'R') { verdict = 'allow'; reason = 'tier R: read-only'; }
  else if (tier === 'W1') { verdict = 'ask'; reason = `tier W1: a person approves every step (${envNote})`; }
  else if (autonomy === 'assisted') { verdict = 'ask'; reason = `tier W0: autonomy "assisted" asks for every write (${envNote})`; }
  else if (rule.W0 === 'auto') { verdict = 'allow'; reason = `tier W0: automatic in ${envNote}`; }
  else { verdict = 'ask'; reason = `tier W0: needs approval in ${envNote}`; }

  const out: Omit<Decision, 'server'> = { verdict, tier, reason };
  if (verdict === 'ask') {
    out.approvers = (tier === 'W1' ? policy.approvers?.W1 : policy.approvers?.W0 ?? policy.approvers?.W1) ?? [];
    out.fourEyes = rule.fourEyes ?? false;
  }
  if (autonomy === 'dry-run' && tier !== 'R') {
    return { ...out, verdict: 'deny', wouldBe: verdict, reason: `dry-run: plan only, nothing is written (would be "${verdict}": ${reason})` };
  }
  return out;
}

export function decide(input: DecideInput): Decision {
  const { call, agent, servers, policy } = input;
  if (call.kind === 'ssh') return decideSsh({ ...input, call });
  const deny = (reason: string, extra: Partial<Decision> = {}): Decision => ({ verdict: 'deny', reason, server: call.server, ...extra });

  // 1. the agent must hold this tool server at all
  if (!call.server) return deny(`the ${call.kind} call names no tool server`);
  const grant = agent.tools?.find((t) => t.server === call.server);
  if (!grant) return deny(`tool server "${call.server}" is not granted to this agent`);
  const server = servers[call.server];
  if (!server) return deny(`tool server "${call.server}" is not loaded`);
  if (server.type === 'ssh') return deny(`"${call.server}" is an ssh server; only ssh_run calls go to it`);
  const isCli = server.type === 'cli';
  if (isCli !== (call.kind === 'cli')) return deny(`"${call.server}" is a ${server.type} server; a ${call.kind} call cannot go to it`);

  // 2. classify: the X list first, then the first matching tool entry
  let argv: string[] | undefined;
  let entry: ToolServer['spec']['tools'][number] | undefined;
  if (call.kind === 'cli') {
    try {
      argv = server.shell ? call.command.trim().split(/\s+/) : splitCommand(call.command);
    } catch (e) {
      if (e instanceof ShellSyntaxError) return deny(`${e.message}; commands run without a shell`);
      throw e;
    }
    if (!argv.length) return deny('empty command');
    const bx = builtinX(argv);
    if (bx) return deny(`tier X: ${bx}`, { tier: 'X', argv });
    const hit = server.deny?.find((p) => matchesDeny(p, argv!));
    if (hit) return deny(`tier X: matches deny rule "${hit}" of ${call.server}`, { tier: 'X', argv });
    entry = server.tools.find((t) => t.match && matchesPrefix(t.match, argv!));
  } else {
    // a tool name is a concrete name the server offered, never a pattern: `get_*` must not widen an allow list
    if (!/^[A-Za-z0-9_.:-]+$/.test(call.tool)) return deny(`bad tool name "${call.tool}"`);
    const hit = server.deny?.find((p) => globMatch(p, call.tool));
    if (hit) return deny(`tier X: tool "${call.tool}" matches deny rule "${hit}" of ${call.server}`, { tier: 'X' });
    entry = server.tools.find((t) => t.name === call.tool || globMatch(t.name, call.tool));
  }
  if (!entry) return deny(`not declared by ${call.server}: undeclared tools are never offered`, argv ? { argv } : {});

  // 3. the agent's allow list narrows the server
  // cli: allow names the tool entries (describe, logs…); mcp: allow is a glob over the concrete tool name
  const allowed = call.kind === 'cli'
    ? grant.allow.some((a) => allowSelects(a, entry!.name))
    : grant.allow.some((a) => globMatch(a, call.tool));
  if (!allowed) {
    return deny(`tool "${entry.name}" of ${call.server} is not in this agent's allow list`, { tool: entry.name, tier: entry.tier, ...(argv ? { argv } : {}) });
  }

  // 4. the deny table (fast blocklist kept in the state store)
  const blocked = input.isDenied?.(input.denyKeys ?? []);
  if (blocked) return deny(`blocked by deny entry "${blocked.key}": ${blocked.reason}`, { tool: entry.name, tier: entry.tier });

  // 5. budgets
  const b = policy.budgets;
  const perTask = b?.usdPerTask !== undefined ? Math.round((b.usdPerTask + (input.extraUsdPerTask ?? 0)) * 100) / 100 : undefined;
  if (perTask !== undefined && (input.spentUsd?.task ?? 0) >= perTask) return deny(`task budget of $${perTask} is spent`, { tool: entry.name, tier: entry.tier });
  if (b?.usdPerDay !== undefined && (input.spentUsd?.day ?? 0) >= b.usdPerDay) return deny(`daily budget of $${b.usdPerDay} is spent`, { tool: entry.name, tier: entry.tier });

  // 6. tier + environment + autonomy
  return { ...decideTier(policy, entry.tier, input.env), server: call.server, tool: entry.name, ...(argv ? { argv } : {}) };
}
