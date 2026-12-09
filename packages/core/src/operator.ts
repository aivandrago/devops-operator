/**
 * The operator loop for one workspace (SPEC §7): New → Triaged → Planned → (AwaitingApproval) → Executing → Verifying → Done.
 *
 * - The coordinator triages and plans with structured answers; the task agent executes with gated tools.
 * - Tiers come only from the playbook. The policy decides each step; in dry-run nothing is written, but a step that
 *   would need a person still stops for one, so the approval path is exercised end to end.
 * - Every step runs at most once (claim with lease + fencing); spend is recorded; a quota refusal parks the task.
 */
import type { Agent, Catalogue, ModelConfig, Playbook, Policy, ToolServer, Workspace } from '@devops-operator/resources';
import { decide, decideTier, type Call, type Decision } from '@devops-operator/policy';
import type { Plan, PlanStep, StateStore, Task, Tier } from '@devops-operator/state';
import { NEEDS_PERSON, diagnose, tail, type Diagnosis, type Failure } from './diagnose.js';
import { move } from './lifecycle.js';
import { QuotaError, type AgentTool, type Gate, type ModelPort, type Usage } from './model.js';
import { makeRedactor, type Redactor } from './redact.js';
import { runArgv, type RunResult } from './run.js';
import type { Watcher } from './watches.js';
import type { Broker } from './broker.js';
import { workPath, type Grant, type WorkerPool } from './worker.js';
import { taskEgress } from './egress.js';
import { planSchema, reportSchema, triageSchema, type PlanAnswer, type ReportAnswer, type TriageAnswer } from './schemas.js';

export interface Ticket {
  key: string;
  title: string;
  body?: string;
  requester?: string;
}

export type Runner = (argv: string[], opts: { redact: Redactor; signal?: AbortSignal }) => Promise<RunResult>;

export interface OperatorOptions {
  store: StateStore;
  catalogue: Catalogue;
  model: ModelPort;
  workspace: string;
  /** Who owns step claims (one per core process). */
  owner?: string;
  runner?: Runner;
  /** Extra tools for task agents (watches, MCP); the guarded `run` tool is always offered. */
  tools?: (task: Task) => AgentTool[];
  coordinator?: string;
  leaseMs?: number;
  /** Gives task agents `wait_for`; without it they cannot wait (SPEC §5.12). */
  watcher?: Watcher;
  /** Revokes the task's credentials when it ends or blocks (SPEC §9.1.2). */
  broker?: Broker;
  /** Runs every command of a task in the task's own container (SPEC §4, M5). Without it, commands run on the host (dev only). */
  workers?: WorkerPool;
  now?: () => number;
}

interface StepGuard {
  failures: Failure[];
  abort: (reason: Error) => void;
  stopped?: Diagnosis;
  /** The step's credentials for its worker: minted on the step's first command, once. */
  step?: string;
  credentials?: string[];
  tools?: string[];
  grant?: Promise<Grant>;
}

export interface TaskErrors {
  steps: { step: string; reason?: string; diagnosis?: Diagnosis; failures: Failure[] }[];
  commands: { at: number; argv: string[]; code: number; error?: string; cause?: string }[];
  egress: { at: number; host: string; port: number; why: string }[];
  credentials: { at: number; kind: string; credential: string; why?: string; error?: string }[];
  retries: { at: number; by: string; step: string }[];
}

export type Outcome =
  | { state: 'Clarifying'; questions: string[] }
  | { state: 'AwaitingApproval'; step: string; approvers: string[]; fourEyes: boolean; reason: string }
  | { state: 'Blocked'; reason: string }
  | { state: 'Parked'; reason: string }
  | { state: 'Waiting'; step: string; watch: number; what: string }
  | { state: 'Done' | 'Failed'; report?: ReportAnswer; reason?: string };

const TIER_ORDER: Tier[] = ['R', 'W0', 'W1', 'X'];

export class Operator {
  private readonly owner: string;
  private readonly runner: Runner;
  private readonly redact = makeRedactor();
  private readonly now: () => number;

  constructor(private readonly o: OperatorOptions) {
    this.owner = o.owner ?? `core-${process.pid}`;
    this.now = o.now ?? Date.now;
    this.runner = o.runner ?? ((argv, opts) => runArgv(argv, opts));
  }

  // ---------------------------------------------------------------- resources
  private spec<T>(kind: 'Agent' | 'Playbook' | 'Policy' | 'ModelConfig' | 'Workspace', name: string): T {
    const e = this.o.catalogue.find(kind, name, this.o.workspace);
    if (!e?.resource) throw new Error(`${kind} "${name}" is not in the catalogue for workspace ${this.o.workspace}`);
    return (e.resource as unknown as { spec: T }).spec;
  }
  private get ws(): Workspace['spec'] { return this.spec('Workspace', this.o.workspace); }
  private get policy(): Policy['spec'] { return this.spec('Policy', this.ws.policy ?? 'default'); }
  private agent(name: string): Agent['spec'] { return this.spec('Agent', name); }
  /** The role's own words first, then the agent's instructions file (written by the team, part of its pinned version). */
  private system(agent: string, role: string): string {
    const text = this.o.catalogue.find('Agent', agent, this.o.workspace)?.instructions?.trim();
    return text ? `${role}\n\n# Your instructions (agent ${agent})\n\n${text}` : role;
  }
  private modelOf(agent: Agent['spec']): string { return this.spec<ModelConfig['spec']>('ModelConfig', agent.model).model; }
  private playbooks(): string[] {
    return this.o.catalogue.ofKind('Playbook').filter((e) => e.resource && (!e.workspace || e.workspace === this.o.workspace)).map((e) => e.name);
  }
  private servers(): Record<string, ToolServer['spec']> {
    const out: Record<string, ToolServer['spec']> = {};
    const off = this.o.catalogue.toolServersOff(this.o.workspace);
    for (const e of this.o.catalogue.ofKind('ToolServer')) {
      if (off.has(e.name)) continue; // its Source is off: agents do not get it
      if (e.resource && (!e.workspace || e.workspace === this.o.workspace) && !(e.name in out && !e.workspace)) out[e.name] = (e.resource as ToolServer).spec;
    }
    return out;
  }
  private task(key: string): Task {
    const t = this.o.store.getTask(key);
    if (!t) throw new Error(`task ${key} not found`);
    return t;
  }
  private ticketText(key: string): Ticket {
    const row = [...this.o.store.auditRows(0, 100_000)].reverse().find((r) => r.task === key && r.kind === 'ticket');
    return (row?.data as Ticket) ?? { key, title: this.task(key).title };
  }
  private spend(key: string, u: Usage, what: string): void {
    if (u.costUsd > 0) this.o.store.addSpend(key, u.costUsd);
    this.o.store.audit({ task: key, actor: 'core', kind: 'model.usage', data: { what, ...u } });
  }
  private overBudget(key: string): string | undefined {
    const b = this.policy.budgets;
    const s = this.o.store.spent(key);
    if (b?.usdPerTask !== undefined && s.task >= b.usdPerTask) return `task budget of $${b.usdPerTask} is spent`;
    if (b?.usdPerDay !== undefined && s.day >= b.usdPerDay) return `daily budget of $${b.usdPerDay} is spent`;
    return undefined;
  }

  // ---------------------------------------------------------------- intake
  /** Register a ticket once. Returns undefined when it was seen before. */
  intake(t: Ticket, source = 'jira'): Task | undefined {
    if (!this.o.store.markSeen(source, t.key)) return undefined;
    const task = this.o.store.upsertTask({ key: t.key, workspace: this.o.workspace, title: t.title, state: 'New', ...(t.requester ? { requester: t.requester } : {}), pins: this.o.catalogue.pins() });
    this.o.store.audit({ task: t.key, actor: source, kind: 'ticket', data: { ...t, body: this.redact(t.body ?? '') } });
    return task;
  }

  // ---------------------------------------------------------------- triage
  async triage(key: string): Promise<Outcome | undefined> {
    const t = this.task(key);
    const coord = this.agent(this.o.coordinator ?? 'coordinator');
    const playbooks = this.playbooks();
    const envs = Object.keys(this.policy.environments);
    const ticket = this.ticketText(key);
    const r = await this.o.model.structured<TriageAnswer>({
      role: 'triage',
      model: this.modelOf(coord),
      system: this.system(this.o.coordinator ?? 'coordinator', 'You triage infrastructure tickets for a DevOps team. Pick the playbook that fits, the environment, the inputs the ticket states, and ask only for what is missing.'),
      prompt: [`Ticket ${t.key}: ${ticket.title}`, ticket.body ?? '', `Playbooks: ${playbooks.map((p) => `${p} (${this.spec<Playbook['spec']>('Playbook', p).title})`).join('; ')}`].join('\n\n'),
      schema: triageSchema(playbooks, envs),
    });
    this.spend(key, r.usage, 'triage');
    const a = r.value;
    // check the answer again: the schema is a request, not a guarantee
    if (a.playbook !== 'none' && !playbooks.includes(a.playbook)) throw new Error(`triage chose an unknown playbook "${a.playbook}"`);
    const questions = [...a.questions];
    if (a.playbook !== 'none') {
      const pb = this.spec<Playbook['spec']>('Playbook', a.playbook);
      const given = new Map(a.inputs.map((i) => [i.name, i.value]));
      for (const inp of pb.inputs ?? []) {
        const v = given.get(inp.name);
        if (inp.required && !v) questions.push(`What is the ${inp.name}?`);
        if (v && inp.oneOf && !inp.oneOf.includes(v)) questions.push(`${inp.name} must be one of ${inp.oneOf.join(', ')}; which one?`);
      }
    }
    for (const tag of a.tags.slice(0, 3)) this.o.store.tagTask(key, tag.toLowerCase(), 'triage');
    const env = a.environment !== 'unknown' ? a.environment : a.inputs.find((i) => i.name === 'environment')?.value;
    this.o.store.upsertTask({ ...t, ...(a.playbook !== 'none' ? { playbook: a.playbook } : {}), ...(env ? { env } : {}) });
    this.o.store.audit({ task: key, actor: 'coordinator', kind: 'triage', data: a });
    if (questions.length) {
      move(this.o.store, key, 'Clarifying', 'coordinator', 'questions for the requester');
      this.o.store.audit({ task: key, actor: 'coordinator', kind: 'question', data: { questions } });
      return { state: 'Clarifying', questions };
    }
    if (a.playbook === 'none') {
      move(this.o.store, key, 'Blocked', 'coordinator', 'no playbook fits');
      return { state: 'Blocked', reason: 'no playbook fits this ticket: a person decides' };
    }
    move(this.o.store, key, 'Triaged', 'coordinator', `playbook ${a.playbook}`);
    return undefined;
  }

  // ---------------------------------------------------------------- plan
  async plan(key: string): Promise<Plan> {
    const t = this.task(key);
    if (!t.playbook) throw new Error(`${key} has no playbook`);
    const pb = this.spec<Playbook['spec']>('Playbook', t.playbook);
    const coord = this.agent(this.o.coordinator ?? 'coordinator');
    const ticket = this.ticketText(key);
    const r = await this.o.model.structured<PlanAnswer>({
      role: 'plan',
      model: this.modelOf(coord),
      system: this.system(this.o.coordinator ?? 'coordinator', 'You write the plan for a playbook. Fill in each step for this ticket; never add, drop or reorder steps.'),
      prompt: [`Ticket ${t.key}: ${ticket.title}`, ticket.body ?? '', `Environment: ${t.env ?? 'unknown'}`, `Playbook ${t.playbook}:`, ...pb.steps.map((s) => `- ${s.id}: ${s.do}`)].join('\n'),
      schema: planSchema(pb.steps.map((s) => s.id)),
    });
    this.spend(key, r.usage, 'plan');
    const detail = new Map(r.value.steps.map((s) => [s.id, s.detail]));
    // tiers and order are the playbook's; the model only adds detail
    const steps = pb.steps.map((s) => ({ id: s.id, do: detail.get(s.id) ? `${s.do}: ${detail.get(s.id)}` : s.do, tier: s.tier as Tier }));
    const plan = this.o.store.addPlan(key, steps);
    for (const s of steps) this.o.store.setStep({ task: key, step: s.id, planVersion: plan.version, tier: s.tier, state: 'pending' });
    const top = steps.reduce<Tier>((m, s) => (TIER_ORDER.indexOf(s.tier) > TIER_ORDER.indexOf(m) ? s.tier : m), 'R');
    this.o.store.upsertTask({ ...this.task(key), tier: top });
    this.o.store.audit({ task: key, actor: 'coordinator', kind: 'plan', data: { version: plan.version, hash: plan.hash, risks: r.value.risks, rollback: r.value.rollback } });
    move(this.o.store, key, 'Planned', 'coordinator', `plan v${plan.version}`);
    return plan;
  }

  // ---------------------------------------------------------------- approvals
  /** `roles`: the approver groups `by` belongs to (Slack user groups); without it `by` itself must be on the list. */
  approve(key: string, step: string, by: string, decision: 'approved' | 'rejected', comment?: string, roles?: string[]): void {
    const plan = this.o.store.getPlan(key);
    if (!plan) throw new Error(`${key} has no plan`);
    const s = plan.steps.find((x) => x.id === step);
    if (!s) throw new Error(`step ${step} is not in plan v${plan.version} of ${key}`);
    const d = decideTier(this.policy, s.tier, this.task(key).env);
    const approvers = d.approvers ?? [];
    const as = roles ?? [by];
    if (approvers.length && !as.some((r) => approvers.includes(r))) throw new Error(`${by} is not an approver for ${s.tier} (${approvers.join(', ')})`);
    this.o.store.approve({ task: key, step, planVersion: plan.version, decision, by, fourEyes: d.fourEyes ?? false, ...(comment ? { comment } : {}) });
    this.o.store.audit({ task: key, actor: by, kind: `approval.${decision}`, data: { step, planVersion: plan.version, comment } });
  }

  // ---------------------------------------------------------------- egress
  /** The egress proxy refused a host for a task of this workspace: audit it (the evidence behind an egress-denied). */
  recordEgressDenial(d: { task?: string; workspace?: string; host: string; port: number; why: string }): void {
    if (d.workspace && d.workspace !== this.o.workspace) return;
    this.o.store.audit({ ...(d.task ? { task: d.task } : {}), actor: 'egress-proxy', kind: 'egress.denied', data: { host: d.host, port: d.port, why: d.why } });
  }

  // ---------------------------------------------------------------- credentials for the worker
  /** Mint the agent's credentials for this step through the broker and merge them into one grant (SPEC §9.1.2). */
  private async mintGrant(task: string, step: string, names: string[], tools: string[]): Promise<Grant> {
    const g: Grant & { env: Record<string, string>; files: Record<string, string>; secrets: string[] } = { env: {}, files: {}, secrets: [], egress: taskEgress(this.o.catalogue, this.o.workspace, tools).allow };
    if (!this.o.broker) return g;
    for (const name of names) {
      const m = await this.o.broker.mint(task, name, step);
      const { SSH_AUTH_SOCK: agent, ...env } = m.env ?? {};
      if (agent) {
        // the agent stays in core; the worker gets a relay to it (ssh-relay.ts)
        if (g.agentSocket) throw new Error(`${name}: one ssh credential per agent; this agent already has one`);
        g.agentSocket = agent;
      }
      Object.assign(g.env, env);
      Object.assign(g.files, m.files ?? {});
      g.secrets.push(...m.secrets);
    }
    return g;
  }

  // ---------------------------------------------------------------- diagnosis
  /** The step failed for a cause a person must fix: record the evidence, audit it once, and block with the fix. */
  private blockWithDiagnosis(key: string, step: PlanStep, planVersion: number, claimKey: string, fence: number, g: StepGuard, completed = true): Outcome {
    const d = g.stopped!;
    const evidence = g.failures.filter((f) => f.diagnosis?.signature === d.signature).slice(-3).map((f) => ({ argv: f.argv, code: f.code, excerpt: f.excerpt.slice(-800) }));
    if (completed) this.o.store.completeStep(claimKey, this.owner, fence, false, { diagnosis: d });
    this.o.store.setStep({ task: key, step: step.id, planVersion, tier: step.tier, state: 'failed', result: { diagnosis: d, failures: g.failures.slice(-5) } });
    this.o.store.audit({ task: key, actor: 'core', kind: 'step.diagnosis', data: { step: step.id, ...d, evidence } });
    const what = `${d.cause.replace('-', ' ')} (${d.system}${d.action ? `: ${d.action}` : ''})`;
    move(this.o.store, key, 'Blocked', 'core', `step ${step.id}: ${what}`);
    return { state: 'Blocked', reason: `step ${step.id}: ${what}. ${d.fix}` };
  }

  // ---------------------------------------------------------------- retry, errors
  /**
   * A person fixed the cause (renewed the SSO session, granted the permission) and retries the step that blocked the
   * task. Only a failed step of the current plan; done steps never run again. The step's approval stays: same plan,
   * same step. The task then runs from there.
   */
  async retry(key: string, by: string, stepId?: string, roles?: string[]): Promise<Outcome> {
    const t = this.task(key);
    if (t.state !== 'Blocked') throw new Error(`${key} is ${t.state}: only a blocked task has a step to retry`);
    const plan = this.o.store.getPlan(key);
    if (!plan) throw new Error(`${key} has no plan: run it again instead (devops-operator task run ${key})`);
    const recs = this.o.store.getSteps(key, plan.version);
    const rec = stepId ? recs.find((r) => r.step === stepId) : plan.steps.map((s) => recs.find((r) => r.step === s.id)).find((r) => r?.state === 'failed');
    if (!rec) throw new Error(stepId ? `${key} has no step ${stepId} in plan v${plan.version}` : `${key} has no failed step: it was blocked for another reason`);
    if (rec.state !== 'failed') throw new Error(`step ${rec.step} is ${rec.state}, not failed`);
    const step = plan.steps.find((s) => s.id === rec.step)!;
    // whoever may approve the step may retry it; an R step anyone of the team
    const approvers = decideTier(this.policy, step.tier, t.env).approvers ?? [];
    if (approvers.length && !(roles ?? [by]).some((r) => approvers.includes(r))) throw new Error(`${by} may not retry a ${step.tier} step (${approvers.join(', ')})`);
    const diagnosis = (rec.result as { diagnosis?: Diagnosis } | undefined)?.diagnosis;
    this.o.store.reopenStep(`${key}#${plan.version}#${step.id}`);
    this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'pending' });
    this.o.store.audit({ task: key, actor: by, kind: 'step.retry', data: { step: step.id, planVersion: plan.version, ...(diagnosis ? { cause: diagnosis.cause, system: diagnosis.system } : {}) } });
    move(this.o.store, key, 'Planned', by, `retry step ${step.id}`);
    return this.run(key);
  }

  /** What went wrong in a task: failed steps with their cause and evidence, failed commands, refused hosts. */
  errors(key: string): TaskErrors {
    this.task(key);
    const plan = this.o.store.getPlan(key);
    const steps = plan ? this.o.store.getSteps(key, plan.version).filter((r) => r.state === 'failed') : [];
    const audit = this.o.store.auditRows(1, 1_000_000).filter((r) => r.task === key);
    return {
      steps: steps.map((r) => {
        const res = r.result as { diagnosis?: Diagnosis; failures?: Failure[] } | string | undefined;
        return {
          step: r.step,
          ...(typeof res === 'string' ? { reason: res } : {}),
          ...(typeof res === 'object' && res?.diagnosis ? { diagnosis: res.diagnosis } : {}),
          failures: typeof res === 'object' && res?.failures ? res.failures : [],
        };
      }),
      commands: audit.filter((r) => r.kind === 'run' && (r.data as { code?: number }).code !== 0).slice(-20).map((r) => {
        const d = r.data as { argv: string[]; code: number; error?: string; cause?: string };
        return { at: r.at, argv: d.argv, code: d.code, ...(d.error ? { error: d.error } : {}), ...(d.cause ? { cause: d.cause } : {}) };
      }),
      egress: audit.filter((r) => r.kind === 'egress.denied').slice(-20).map((r) => ({ at: r.at, ...(r.data as { host: string; port: number; why: string }) })),
      credentials: audit.filter((r) => r.kind === 'cred.failed' || r.kind === 'cred.refused').slice(-20).map((r) => ({ at: r.at, kind: r.kind, ...(r.data as { credential: string }) })),
      retries: audit.filter((r) => r.kind === 'step.retry').map((r) => ({ at: r.at, by: r.actor, step: (r.data as { step: string }).step })),
    };
  }

  // ---------------------------------------------------------------- stop
  private readonly running = new Map<string, AbortController>();

  /**
   * A person stops the task (Slack button, `stop` in the thread, CLI): the running step is aborted, watches are
   * cancelled, the task ends Failed and its credentials are revoked. Anyone in the thread may stop; stopping is never risky.
   */
  async stop(key: string, by: string, reason = 'stopped'): Promise<Outcome> {
    const t = this.task(key);
    if (t.state === 'Done' || t.state === 'Failed') return { state: t.state };
    move(this.o.store, key, 'Failed', by, `stopped by ${by}: ${reason}`);
    this.o.store.audit({ task: key, actor: by, kind: 'task.stopped', data: { from: t.state, reason } });
    this.running.get(key)?.abort(new Error(`stopped by ${by}`));
    for (const w of this.o.store.listWatches({ task: key, status: 'active' })) {
      if (this.o.watcher) await this.o.watcher.cancel(w.id, by);
      else this.o.store.updateWatch(w.id, { status: 'cancelled', result: { summary: `cancelled by ${by}` } });
    }
    await this.o.broker?.revokeTask(key, `task stopped by ${by}`);
    await this.o.workers?.release(key).catch(() => undefined);
    return { state: 'Failed', reason: `stopped by ${by}` };
  }

  /** Put a new catalogue in force (Settings changed); running steps keep what they started with. */
  reload(catalogue: Catalogue): void {
    (this.o as { catalogue: Catalogue }).catalogue = catalogue;
    this.o.broker?.reload(catalogue);
  }

  /** Tasks that wait because a Source they need is off, by source. */
  waitingOnSources(): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const t of this.o.store.listTasks({ states: ['Blocked'] })) {
      const s = this.sourceOffOf(t.key);
      if (s) out.set(s, [...(out.get(s) ?? []), t.key]);
    }
    return out;
  }

  private sourceOffOf(key: string): string | undefined {
    const rows = this.o.store.auditRows(1, 1_000_000).filter((r) => r.task === key && r.kind === 'task.state');
    const last = rows[rows.length - 1];
    const m = /^source (\S+) is off/.exec(String((last?.data as { reason?: string } | undefined)?.reason ?? ''));
    return m ? m[1] : undefined;
  }

  /** A Source is on again: tasks that waited for it continue (the daemon runs them on its next pass). */
  resumeSource(name: string, by: string): string[] {
    const keys = this.waitingOnSources().get(name) ?? [];
    for (const k of keys) move(this.o.store, k, 'Planned', by, `source ${name} is on again`);
    return keys;
  }

  // ---------------------------------------------------------------- the task agent's gate and tools
  gateFor(task: Task, agent: Agent['spec']): Gate {
    const servers = this.servers();
    return (call: Call): Decision =>
      decide({
        policy: this.policy, agent, servers, call,
        ...(task.env ? { env: task.env } : {}),
        denyKeys: [`task:${task.key}`, `workspace:${task.workspace}`],
        isDenied: (k) => this.o.store.isDenied(k),
        spentUsd: this.o.store.spent(task.key),
      });
  }

  /**
   * The task's work folder in its worker: read, list and write files of the checkout, so a fix can be made without a
   * shell. Only with workers (never on the core host); never the credentials folder; output redacted; writes audited.
   */
  private fileTools(task: Task, step: string): AgentTool[] {
    const w = this.o.workers;
    if (!w) return [];
    const fail = (e: unknown) => ({ text: `refused: ${this.redact((e as Error).message)}`, isError: true });
    const path = { type: 'string' as const, description: 'a path relative to your work folder, e.g. repo/src/app.js' };
    return [
      {
        name: 'list_files',
        description: 'List the files under a folder of your work folder (three levels, without .git and node_modules).',
        schema: { type: 'object', properties: { path }, required: [], additionalProperties: false },
        run: async (i) => { try { return { text: (await w.listFiles(task.key, i.path || '.')).join('\n') || '(empty)' }; } catch (e) { return fail(e); } },
      },
      {
        name: 'read_file',
        description: 'Read a text file of your work folder (up to 256 KiB).',
        schema: { type: 'object', properties: { path }, required: ['path'], additionalProperties: false },
        run: async (i) => {
          try {
            const r = await w.readFile(task.key, i.path!);
            return { text: this.redact(r.text) + (r.truncated ? '\n… [cut at 256 KiB]' : '') };
          } catch (e) { return fail(e); }
        },
      },
      {
        name: 'write_file',
        description: 'Write a whole text file of your work folder (your change, before you commit it). Nothing leaves the worker until a command of an allowed step pushes it.',
        schema: { type: 'object', properties: { path, content: { type: 'string', description: 'the complete new content of the file' } }, required: ['path', 'content'], additionalProperties: false },
        run: async (i) => {
          try {
            await w.writeFile(task.key, i.path!, i.content ?? '');
            this.o.store.audit({ task: task.key, actor: 'task-agent', kind: 'file.write', data: { step, path: i.path, bytes: Buffer.byteLength(i.content ?? '') } });
            return { text: `wrote ${i.path}` };
          } catch (e) { return fail(e); }
        },
      },
    ];
  }

  private runTool(task: Task, gate: Gate, guard?: StepGuard): AgentTool {
    return {
      name: 'run',
      description: 'Run one command on a tool server granted to you, without a shell. Writes need the plan step that allows them.',
      schema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'tool server name' },
          command: { type: 'string', description: 'the full command' },
          dir: { type: 'string', description: 'optional: the folder to run in, relative to your work folder (e.g. the repository you cloned)' },
        },
        required: ['server', 'command'],
        additionalProperties: false,
      },
      toCall: (i) => ({ server: i.server!, kind: 'cli', command: i.command! }),
      run: async (i, signal) => {
        const d = gate({ server: i.server!, kind: 'cli', command: i.command! });
        if (d.verdict !== 'allow' || !d.argv) return { text: `refused: ${d.reason}`, isError: true };
        if (i.dir) {
          if (!this.o.workers) return { text: 'refused: dir needs a worker; this install runs commands on the core host', isError: true };
          try { workPath(i.dir); } catch (e) { return { text: `refused: ${(e as Error).message}`, isError: true }; }
        }
        let grant: Grant | undefined;
        if (this.o.workers && guard) {
          try {
            grant = await (guard.grant ??= this.mintGrant(task.key, guard.step ?? 'step', guard.credentials ?? [], guard.tools ?? []));
          } catch (e) {
            guard.grant = undefined; // the next command tries again
            return { text: `refused: the task's credentials could not be prepared: ${this.redact((e as Error).message)}`, isError: true };
          }
        }
        const res = this.o.workers
          ? await this.o.workers.run(task.key, d.argv, { redact: this.redact, signal, ...(grant ? { grant } : {}), ...(i.dir ? { dir: i.dir } : {}) })
          : await this.runner(d.argv, { redact: this.redact, signal });
        // a failed command keeps the tail of its output (redacted) and, when the rules know it, its cause
        const excerpt = res.code !== 0 ? tail(this.redact(`${res.stderr}\n${res.stdout}`.trim()), 2000) : '';
        const diag = res.code !== 0 ? diagnose(excerpt) : undefined;
        this.o.store.audit({ task: task.key, actor: 'task-agent', kind: 'run', data: {
          argv: d.argv, tier: d.tier, code: res.code, ms: res.ms, truncated: res.truncated,
          ...(res.code !== 0 ? { error: excerpt.slice(-500), ...(diag ? { cause: diag.cause, system: diag.system, action: diag.action } : {}) } : {}),
        } });
        const out = { text: `exit ${res.code}\n${res.stdout}${res.stderr ? `\n[stderr]\n${res.stderr}` : ''}`, isError: res.code !== 0 };
        if (guard && res.code !== 0) {
          guard.failures.push({ argv: d.argv, code: res.code ?? -1, excerpt, ...(diag ? { diagnosis: diag } : {}), at: this.now() });
          if (guard.failures.length > 20) guard.failures.shift();
          if (diag) {
            const same = guard.failures.filter((f) => f.diagnosis?.signature === diag.signature).length;
            if (same >= (NEEDS_PERSON.includes(diag.cause) ? 2 : 3)) {
              guard.stopped = diag;
              guard.abort(new Error(`stopped by core: ${diag.cause} (${diag.system}${diag.action ? ` ${diag.action}` : ''}), ${same} times`));
              return { text: `Stopped by core: the same ${diag.cause} ${same} times. A person must fix this: ${diag.fix}`, isError: true };
            }
          }
        }
        return out;
      },
    };
  }

  // ---------------------------------------------------------------- advance
  /** Run the plan as far as it can go: until a person is needed, the task ends, or Claude is out of quota. */
  async advance(key: string): Promise<Outcome> {
    let t = this.task(key);
    const plan = this.o.store.getPlan(key);
    if (!plan) throw new Error(`${key} has no plan`);
    const pb = this.spec<Playbook['spec']>('Playbook', t.playbook!);
    const dryRun = (this.policy.autonomy ?? 'dry-run') === 'dry-run';
    const records = new Map(this.o.store.getSteps(key, plan.version).map((r) => [r.step, r]));

    for (const step of plan.steps) {
      const rec = records.get(step.id);
      if (rec && ['done', 'skipped'].includes(rec.state)) continue;
      let woken = '';
      if (rec?.state === 'waiting') {
        const ws = this.o.store.listWatches({ task: key }).filter((w) => w.step === step.id);
        const last = ws[ws.length - 1];
        if (last && last.status === 'active') return { state: 'Waiting', step: step.id, watch: last.id, what: last.kind };
        const said = String((rec.result as { text?: string } | undefined)?.text ?? '').slice(0, 600);
        const res = (last?.result as { summary?: string } | undefined)?.summary ?? 'no result';
        // only the short event, never the poll history
        const quota = (rec.result as { quota?: string } | undefined)?.quota;
        woken = quota
          ? '\n\nThis step was paused earlier because the Claude quota ran out; the window is open again. Start the step.'
          : `\n\nYou asked to wait (watch ${last?.id}, ${last?.kind}). Outcome: ${last?.status}: ${res}.${said ? `\nWhat you wrote before waiting: ${said}` : ''}\nContinue this step from here.`;
      }
      const d = decideTier(this.policy, step.tier, t.env);
      const needs = d.verdict === 'ask' || d.wouldBe === 'ask';
      if (d.verdict === 'deny' && !d.wouldBe) {
        this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'failed', result: d.reason });
        move(this.o.store, key, 'Blocked', 'core', d.reason);
        return { state: 'Blocked', reason: d.reason };
      }
      if (needs) {
        const a = this.o.store.getApproval(key, step.id, plan.version);
        if (!a) {
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'awaiting-approval' });
          if (this.task(key).state !== 'AwaitingApproval') move(this.o.store, key, 'AwaitingApproval', 'core', `${step.id} (${step.tier}) needs a person`);
          const approvers = d.approvers ?? this.policy.approvers?.W1 ?? [];
          // asked once per step and plan version: a later pass over a waiting task does not ask again
          if (rec?.state !== 'awaiting-approval') this.o.store.audit({ task: key, actor: 'core', kind: 'approval.requested', data: { step: step.id, tier: step.tier, approvers, fourEyes: d.fourEyes ?? false } });
          return { state: 'AwaitingApproval', step: step.id, approvers, fourEyes: d.fourEyes ?? false, reason: d.reason };
        }
        if (a.decision === 'rejected') {
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'skipped', result: `rejected by ${a.by}` });
          move(this.o.store, key, 'Blocked', 'core', `${step.id} rejected by ${a.by}`);
          return { state: 'Blocked', reason: `${step.id} was rejected by ${a.by}${a.comment ? `: ${a.comment}` : ''}` };
        }
      }
      if (!['Executing'].includes(this.task(key).state)) move(this.o.store, key, 'Executing', 'core', `step ${step.id}`);
      t = this.task(key);

      if (dryRun && step.tier !== 'R') {
        this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'skipped', result: `dry-run: would run "${step.do}"` });
        this.o.store.audit({ task: key, actor: 'core', kind: 'step.dry-run', data: { step: step.id, tier: step.tier } });
        continue;
      }
      const over = this.overBudget(key);
      if (over) {
        move(this.o.store, key, 'Blocked', 'core', over);
        return { state: 'Blocked', reason: over };
      }
      const offServers = this.o.catalogue.toolServersOff(this.o.workspace);
      const needOff = (this.agent(pb.agent).tools ?? []).map((x) => x.server).filter((x) => offServers.has(x));
      if (needOff.length) {
        // not a failure: the step waits until a person turns the source on again
        const src = offServers.get(needOff[0]!)!;
        const reason = `source ${src} is off (Settings → Operators): step ${step.id} needs ${needOff.join(', ')}`;
        this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'pending' });
        move(this.o.store, key, 'Blocked', 'core', reason);
        return { state: 'Blocked', reason };
      }
      const claimKey = `${key}#${plan.version}#${step.id}`;
      const claim = this.o.store.claimStep(claimKey, this.owner, this.o.leaseMs ?? 15 * 60_000);
      if (!claim.won) {
        if (claim.state === 'done') { this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'done' }); continue; }
        return { state: 'Parked', reason: `step ${step.id} is held by ${claim.owner}` };
      }
      this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'running' });
      const agentSpec = this.agent(pb.agent);
      const gate = this.gateFor(t, agentSpec);
      const ac = new AbortController();
      this.running.set(key, ac);
      const guard: StepGuard = { failures: [], abort: (r) => ac.abort(r), step: step.id, credentials: agentSpec.credentials ?? [], tools: (agentSpec.tools ?? []).map((t) => t.server) };
      try {
        const res = await this.o.model.agent({
          signal: ac.signal,
          role: 'execute',
          model: this.modelOf(agentSpec),
          system: this.system(pb.agent, `You are a task agent working ticket ${key}. Do only this plan step, with the tools offered. Never try to widen your access.`),
          prompt: `Plan step ${step.id} (${step.tier}): ${step.do}\nEnvironment: ${t.env ?? 'unknown'}${woken}`,
          tools: [this.runTool(t, gate, guard), ...this.fileTools(t, step.id), ...(this.o.watcher ? [this.o.watcher.tool(key, step.id)] : []), ...(this.o.tools?.(t) ?? [])],
          gate,
          ...(agentSpec.limits?.maxTurns ? { maxTurns: agentSpec.limits.maxTurns } : {}),
          ...(agentSpec.limits?.budgetUsd !== undefined ? { maxBudgetUsd: agentSpec.limits.budgetUsd } : {}),
        });
        this.spend(key, res.usage, `step ${step.id}`);
        if (guard.stopped) return this.blockWithDiagnosis(key, step, plan.version, claimKey, claim.fence, guard);
        if (ac.signal.aborted) {
          // stopped by a person while the step ran: the stop already ended the task; record the step and leave
          this.o.store.completeStep(claimKey, this.owner, claim.fence, false, { stopped: true });
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'failed', result: 'stopped' });
          return { state: 'Failed', reason: 'stopped' };
        }
        const text = this.redact(res.text).slice(0, 4000);
        const waiting = this.o.store.listWatches({ task: key, status: 'active' }).find((w) => w.step === step.id);
        if (res.ok && waiting) {
          // the agent ended its turn on wait_for: the step pauses with its claim held; no tokens while it waits
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'waiting', result: { text, watch: waiting.id } });
          return { state: 'Waiting', step: step.id, watch: waiting.id, what: waiting.kind };
        }
        this.o.store.completeStep(claimKey, this.owner, claim.fence, res.ok, { text, denied: res.denied });
        this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: res.ok ? 'done' : 'failed', result: { text, denied: res.denied, error: res.error } });
        if (!res.ok) {
          const known = [...guard.failures].reverse().find((f) => f.diagnosis && NEEDS_PERSON.includes(f.diagnosis.cause));
          if (known) { guard.stopped = known.diagnosis!; return this.blockWithDiagnosis(key, step, plan.version, claimKey, claim.fence, guard, false); }
          move(this.o.store, key, 'Blocked', 'core', `step ${step.id} stopped: ${res.error}`);
          return { state: 'Blocked', reason: `step ${step.id} stopped (${res.error}): ${text.slice(0, 300)}` };
        }
      } catch (e) {
        if (guard.stopped) return this.blockWithDiagnosis(key, step, plan.version, claimKey, claim.fence, guard);
        if (ac.signal.aborted) {
          this.o.store.completeStep(claimKey, this.owner, claim.fence, false, { stopped: true });
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'failed', result: 'stopped' });
          return { state: 'Failed', reason: 'stopped' };
        }
        if (e instanceof QuotaError) {
          const wait = e.retryAfterMs ?? 15 * 60_000;
          this.o.store.audit({ task: key, actor: 'core', kind: 'quota.parked', data: { step: step.id, message: e.message, retryAfterMs: wait } });
          if (this.o.watcher) {
            // a quota watch: the step sleeps until the window opens and is woken like after any other wait; no tokens meanwhile
            const at = this.now() + wait;
            const w = this.o.watcher.add(key, step.id, 'until', new Date(at).toISOString(), `${Math.ceil(wait / 1000) + 3600}s`, at);
            this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'waiting', result: { text: '', watch: w.id, quota: e.message } });
            return { state: 'Parked', reason: `${e.message}; resumes at ${new Date(at).toISOString()}` };
          }
          this.o.store.setStep({ task: key, step: step.id, planVersion: plan.version, tier: step.tier, state: 'pending' });
          return { state: 'Parked', reason: e.message };
        }
        throw e;
      } finally {
        if (this.running.get(key) === ac) this.running.delete(key);
      }
    }

    // verify
    move(this.o.store, key, 'Verifying', 'core', 'all steps finished');
    if (!dryRun && pb.verify?.length) {
      const agentSpec = this.agent(pb.agent);
      const gate = this.gateFor(this.task(key), agentSpec);
      const res = await this.o.model.agent({
        role: 'verify',
        model: this.modelOf(agentSpec),
        system: this.system(pb.agent, 'You verify a finished change with read-only commands. Answer PASS or FAIL on the first line, then the evidence.'),
        prompt: `Ticket ${key}. Check:\n${pb.verify.map((v) => `- ${v}`).join('\n')}`,
        tools: [this.runTool(this.task(key), gate)],
        gate,
      });
      this.spend(key, res.usage, 'verify');
      const pass = res.ok && /^\s*PASS/i.test(res.text);
      this.o.store.audit({ task: key, actor: 'task-agent', kind: 'verify', data: { pass, text: this.redact(res.text).slice(0, 2000) } });
      if (!pass) {
        move(this.o.store, key, 'Blocked', 'core', 'verification failed');
        return { state: 'Blocked', reason: 'verification failed: a person looks at it' };
      }
    }
    const report = await this.report(key, dryRun);
    move(this.o.store, key, 'Done', 'core', dryRun ? 'dry-run finished' : 'verified');
    return { state: 'Done', report };
  }

  private async report(key: string, dryRun: boolean): Promise<ReportAnswer> {
    const t = this.task(key);
    const steps = this.o.store.getSteps(key);
    const r = await this.o.model.structured<ReportAnswer>({
      role: 'report',
      model: this.modelOf(this.agent(this.o.coordinator ?? 'coordinator')),
      system: this.system(this.o.coordinator ?? 'coordinator', 'You write the short closing report for the ticket.'),
      prompt: [`Ticket ${key}: ${t.title}`, dryRun ? 'This was a dry run: nothing was written.' : '', ...steps.map((s) => `- ${s.step} ${s.tier} ${s.state}: ${JSON.stringify(s.result ?? '').slice(0, 300)}`)].join('\n'),
      schema: reportSchema,
    });
    this.spend(key, r.usage, 'report');
    this.o.store.audit({ task: key, actor: 'coordinator', kind: 'report', data: r.value });
    return r.value;
  }

  /**
   * After a restart: drive every unfinished task of the workspace from its stored state. Steps that were running when
   * the process died are taken over once their lease ends (new fence), so nothing runs twice in parallel.
   * Tasks waiting for a person (Clarifying, Blocked) are left alone.
   */
  async resumeAll(): Promise<Record<string, Outcome>> {
    const out: Record<string, Outcome> = {};
    const tasks = this.o.store.listTasks({ workspace: this.o.workspace, states: ['New', 'Triaged', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying'] });
    for (const t of tasks) {
      try { out[t.key] = await this.run(t.key); } catch (e) { out[t.key] = { state: 'Blocked', reason: (e as Error).message }; }
    }
    this.o.store.audit({ actor: 'core', kind: 'resume', data: { workspace: this.o.workspace, tasks: Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.state])) } });
    return out;
  }

  /** Drive a task as far as it goes from where it is; a task that ended or blocked loses its credentials. */
  async run(key: string): Promise<Outcome> {
    const out = await this.drive(key);
    const s = this.task(key).state;
    if (s === 'Done' || s === 'Failed' || s === 'Blocked') {
      if (this.o.broker) await this.o.broker.revokeTask(key, `task ${s}`);
      // the container goes too: nothing of the task stays on a worker
      if (this.o.workers) await this.o.workers.release(key);
    }
    return out;
  }

  private async drive(key: string): Promise<Outcome> {
    const t = this.task(key);
    if (t.state === 'New' || t.state === 'Clarifying') {
      const stop = await this.triage(key);
      if (stop) return stop;
    }
    if (this.task(key).state === 'Triaged') await this.plan(key);
    const s = this.task(key).state;
    if (s === 'Planned' || s === 'AwaitingApproval' || s === 'Executing' || s === 'Verifying') return this.advance(key);
    if (s === 'Done' || s === 'Failed') return { state: s };
    return { state: 'Blocked', reason: `task is ${s}` };
  }
}
