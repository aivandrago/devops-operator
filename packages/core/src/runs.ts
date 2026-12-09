/**
 * Task runs (SPEC §5.5): every ticket has its own agent, and tickets run side by side, at most `wip` at a time.
 * One run per ticket at a time: a second request for the same ticket waits for the first instead of racing it.
 * The loop (Daemon) and the API (an approval, a retry) share one TaskRuns, so neither starts a ticket the other runs.
 */
import type { Outcome } from './operator.js';

export class TaskRuns {
  private readonly runs = new Map<string, Promise<Outcome | undefined>>();

  constructor(
    private readonly run: (key: string) => Promise<Outcome>,
    private readonly o: { wip?: number; log?: (line: string) => void } = {},
  ) {}

  /** The work-in-progress limit: how many tickets the loop runs at once (default 3). */
  get wip(): number { return Math.max(1, this.o.wip ?? 3); }
  get size(): number { return this.runs.size; }
  has(key: string): boolean { return this.runs.has(key); }
  running(): string[] { return [...this.runs.keys()]; }

  /** Run a ticket now, after any run of it still going; errors are logged, never thrown. */
  kick(key: string): Promise<Outcome | undefined> {
    const prev = this.runs.get(key) ?? Promise.resolve(undefined);
    const next = prev.catch(() => undefined).then(() => this.run(key)).catch((e) => { this.o.log?.(`run ${key}: ${(e as Error).message}`); return undefined; });
    this.runs.set(key, next);
    void next.finally(() => { if (this.runs.get(key) === next) this.runs.delete(key); });
    return next;
  }

  /** Track a run started elsewhere (a retry that runs its step in the background). */
  track(key: string, p: Promise<unknown>): void {
    const next = p.then(() => undefined, () => undefined);
    this.runs.set(key, next);
    void next.finally(() => { if (this.runs.get(key) === next) this.runs.delete(key); });
  }

  /** Wait until nothing runs (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.runs.size) await Promise.all([...this.runs.values()]);
  }
}
