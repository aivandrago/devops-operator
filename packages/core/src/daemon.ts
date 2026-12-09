/**
 * The core loop (`devops-operator serve`): Jira intake, the operator on every active task, watches, and the outbox.
 *
 * The outbox is the audit log: questions, approval requests, reports and stops are written there first, then posted.
 * So a crash anywhere loses nothing (the next start reads the audit again) and posts nothing twice (a posted row is
 * `seen`; a post that happened just before a crash is found again by its once key on the Jira comment or Slack message).
 */
import type { AuditRow, StateStore, TaskState } from '@devops-operator/state';
import type { JiraClient, JiraPoster } from './jira.js';
import { pollJira } from './jira.js';
import type { Operator, Outcome } from './operator.js';
import { retryBlocks, type SlackThreads } from './slack.js';
import type { Watcher } from './watches.js';
import type { Broker, CredentialProbe } from './broker.js';
import { flowScan } from './flowscan.js';
import { TaskRuns } from './runs.js';

export interface DaemonOptions {
  operator: Operator;
  store: StateStore;
  jira?: {
    client: JiraClient;
    poster: JiraPoster;
    jql: string;
    /** seen source, e.g. jira:platform-jira */
    source: string;
    /** Status to move a done ticket to, e.g. "Done"; the ticket is left as it is when unset. */
    doneStatus?: string;
    /** Settings → Operators: no polling while this returns false (the Intake is off). */
    enabled?: () => boolean;
  };
  slack?: { threads: SlackThreads };
  watcher?: Watcher;
  /** Credential health probes (SPEC §9.1.3): every credential is test-minted every `everyMs` (default 30 min). */
  probes?: { broker: Pick<Broker, 'probeAll'>; everyMs?: number };
  /** The flow scan (SPEC §5.11.1), daily by default; code over the state, no tokens. */
  flowScan?: { workspace: string; everyMs?: number };
  log?: (line: string) => void;
  now?: () => number;
  /**
   * Tickets run side by side, at most `runs.wip` at a time (default 3), one run per ticket. Share it with the API.
   * A tick waits up to `settleMs` for the runs it started (default: until they end); the rest go on in the background.
   */
  runs?: TaskRuns;
  settleMs?: number;
}

const OUTBOX = new Set(['question', 'approval.requested', 'report', 'task.stopped', 'step.diagnosis']);
const ACTIVE: TaskState[] = ['New', 'Triaged', 'Planned', 'AwaitingApproval', 'Executing', 'Verifying'];

export interface TickResult { picked: string[]; ran: Record<string, Outcome['state']>; posted: string[]; errors: string[]; probes?: CredentialProbe[] }

export class Daemon {
  private cursor = 0;
  private nextProbe = 0;
  private nextScan = 0;
  readonly runs: TaskRuns;
  private readonly origin = new Map<string, string>();
  constructor(private readonly o: DaemonOptions) {
    this.runs = o.runs ?? new TaskRuns((k) => o.operator.run(k), { log: (s) => this.log(s) });
  }

  private log(s: string): void { this.o.log?.(s); }

  /** One pass. Safe to run again at any time; every part is idempotent. */
  async tick(): Promise<TickResult> {
    const res: TickResult = { picked: [], ran: {}, posted: [], errors: [] };
    if (this.o.jira && (this.o.jira.enabled?.() ?? true)) {
      try {
        res.picked = (await pollJira(this.o.jira.client, this.o.jira.jql, this.o.operator, this.o.jira.source)).picked;
      } catch (e) {
        res.errors.push(`jira poll: ${(e as Error).message}`);
      }
    }
    if (this.o.probes) {
      const now = (this.o.now ?? Date.now)();
      if (now >= this.nextProbe) {
        this.nextProbe = now + (this.o.probes.everyMs ?? 30 * 60_000);
        try {
          res.probes = await this.o.probes.broker.probeAll();
          for (const p of res.probes.filter((x) => !x.ok)) this.log(`credential ${p.credential}: ${p.cause ?? 'failed'}: ${p.error}`);
        } catch (e) { res.errors.push(`probes: ${(e as Error).message}`); }
      }
    }
    if (this.o.flowScan) {
      const now = (this.o.now ?? Date.now)();
      if (now >= this.nextScan) {
        this.nextScan = now + (this.o.flowScan.everyMs ?? 86_400_000);
        try {
          const r = flowScan(this.o.store, { workspace: this.o.flowScan.workspace, now });
          const fresh = r.findings.filter((x) => x.change === 'new' || x.change === 'reopened');
          this.o.store.audit({ actor: 'core', kind: 'flow.scan', data: { findings: r.findings.length, new: fresh.length } });
          for (const x of fresh) this.log(`finding: ${x.finding.title}`);
        } catch (e) { res.errors.push(`flow scan: ${(e as Error).message}`); }
      }
    }
    if (this.o.watcher) {
      try { await this.o.watcher.tick(); } catch (e) { res.errors.push(`watches: ${(e as Error).message}`); }
    }
    const started: Promise<unknown>[] = [];
    for (const t of this.o.store.listTasks({ states: ACTIVE })) {
      if (this.runs.has(t.key)) continue;          // its agent is still at work
      if (this.runs.size >= this.runs.wip) break;  // the rest wait for a free slot (oldest first)
      started.push(this.runs.kick(t.key).then((o) => { if (o) res.ran[t.key] = o.state; }));
    }
    if (started.length) {
      const all = Promise.allSettled(started);
      if (this.o.settleMs === undefined) await all;
      else await Promise.race([all, new Promise((r) => setTimeout(r, this.o.settleMs))]);
    }
    await this.flush(res);
    for (const e of res.errors) this.log(`error: ${e}`);
    return res;
  }

  /** Post every outbox row not posted yet, in order. A failing row stops the flush; the next tick retries from it. */
  async flush(res: TickResult = { picked: [], ran: {}, posted: [], errors: [] }): Promise<TickResult> {
    for (;;) {
      const rows = this.o.store.auditRows(this.cursor + 1, 500);
      if (!rows.length) return res;
      for (const r of rows) {
        if (r.task && r.kind === 'ticket') this.origin.set(r.task, r.actor);
        if (r.task && OUTBOX.has(r.kind)) {
          try {
            const posted = await this.post(r);
            if (posted) res.posted.push(posted);
          } catch (e) {
            res.errors.push(`post ${r.task} ${r.kind}: ${(e as Error).message}`);
            return res;
          }
        }
        this.cursor = r.seq;
      }
    }
  }

  private async post(r: AuditRow): Promise<string | undefined> {
    const task = r.task!;
    const onceKey = `${task}:${r.kind}:${r.seq}`;
    if (this.o.store.hasSeen('answer', onceKey)) return undefined;
    const text = render(r);
    const fromJira = this.origin.get(task)?.startsWith('jira');
    let did = false;
    if (fromJira && this.o.jira) {
      did = (await this.o.jira.poster.comment(task, onceKey, text)) === 'posted' || did;
      const d = r.data as { outcome?: string };
      if (r.kind === 'report' && d.outcome === 'done' && this.o.jira.doneStatus) await this.o.jira.poster.transition(task, this.o.jira.doneStatus);
    }
    if (this.o.slack) {
      const t = this.o.store.getTask(task);
      const card = { key: task, title: t?.title ?? task, state: t?.state ?? '' };
      const d = r.data as { step?: string; tier?: string; approvers?: string[]; fourEyes?: boolean };
      const plan = this.o.store.getPlan(task);
      did = (r.kind === 'approval.requested' && d.step && plan
        ? await this.o.slack.threads.askApproval(card, { step: d.step, planVersion: plan.version, tier: d.tier ?? '', what: plan.steps.find((s) => s.id === d.step)?.do ?? d.step, approvers: d.approvers ?? [], fourEyes: d.fourEyes ?? false })
        : await this.o.slack.threads.reply(card, onceKey, text, r.kind === 'step.diagnosis' && d.step ? retryBlocks(text, task, d.step) : undefined)) === 'posted' || did;
    }
    this.o.store.markSeen('answer', onceKey);
    if (did) this.log(`posted ${onceKey}`);
    return did ? onceKey : undefined;
  }

  /** Start: resume what was running, then tick every `everyMs` until the signal aborts. */
  async serve(everyMs: number, signal: AbortSignal): Promise<void> {
    await this.o.operator.resumeAll();
    while (!signal.aborted) {
      await this.tick();
      await new Promise<void>((r) => {
        const t = setTimeout(r, everyMs);
        signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
      });
    }
  }
}

function render(r: AuditRow): string {
  const d = r.data as Record<string, unknown>;
  switch (r.kind) {
    case 'question':
      return `Before I start, I need a few answers:\n\n${(d.questions as string[]).map((q, i) => `${i + 1}. ${q}`).join('\n')}\n\nReply in this ticket.`;
    case 'approval.requested':
      return `Step ${d.step} (${d.tier}) needs approval${(d.approvers as string[] | undefined)?.length ? ` from ${(d.approvers as string[]).map((a) => `@${a}`).join(', ')}` : ''}${d.fourEyes ? ', not by the requester' : ''}. Approve in the Slack thread or the dashboard.`;
    case 'report': {
      const links = (d.links as string[] | undefined) ?? [];
      return `${String(d.summary ?? '').trim()}${links.length ? `\n\n${links.join('\n')}` : ''}`;
    }
    case 'step.diagnosis': {
      const ev = (d.evidence as { argv: string[]; excerpt: string }[] | undefined)?.at(-1);
      const what = `${String(d.cause).replace('-', ' ')} (${d.system}${d.action ? `: ${d.action}` : ''}${d.resource ? ` on ${d.resource}` : ''})`;
      return `Blocked at step ${d.step}: ${what}. I stopped instead of retrying, because only a person can fix this.\n\nWhat to do: ${d.fix}\n\n${ev ? `Last command: ${ev.argv.join(' ')}\n${ev.excerpt.split('\n').slice(-6).join('\n')}\n\n` : ''}After the fix, retry the step from the Slack thread or the dashboard.`;
    }
    case 'task.stopped':
      return `Stopped by ${r.actor}${d.reason ? ` (${d.reason})` : ''}. Nothing more will run for this ticket; its credentials are revoked.`;
    default:
      return r.kind;
  }
}
