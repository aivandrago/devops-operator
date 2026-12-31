/**
 * `dop server knowledge-worker`: the knowledge worker in a process of its own (SPEC §5.22.8). It opens no database and
 * calls no model: a heartbeat on core's internal API gives it the items due with their looks and the read-only sign-in
 * of exactly those repositories; it looks (GET only) and pushes what it found with a once key. Core decides.
 *
 * Sign-ins come in the assignment only, are kept in memory for that assignment and never logged: every error text
 * goes through a redactor that knows them. A refused token ends the process.
 */
import { randomBytes } from 'node:crypto';
import { giteaLook, runChecks, type LookFetch, type RepoLook } from './knowledge-look.js';
import type { CoreFetch } from './poller-runner.js';
import type { WorkerAssignment } from './knowledge-worker.js';
import { makeRedactor } from './redact.js';

export interface KnowledgeRunnerOptions {
  /** Core's internal API, e.g. http://core:8771 (with /w/<profile> when core serves several). */
  core: string;
  token: string;
  pod: string;
  coreFetch?: CoreFetch;
  /** Talks to the code host (tests: a fake). */
  hostFetch?: LookFetch;
  log?: (s: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  version?: string;
  tries?: number;
}

/** Core refused (a wrong token, the mode is not external): a retry does not change it. */
export class RunnerRefused extends Error { constructor(readonly status: number, message: string) { super(message); } }

const nap = (ms: number, signal?: AbortSignal) => new Promise<void>((r) => {
  if (signal?.aborted) return r();
  const end = () => { clearTimeout(t); signal?.removeEventListener('abort', end); r(); };
  const t = setTimeout(end, ms);
  signal?.addEventListener('abort', end);
});

export class KnowledgeRunner {
  private readonly redact = makeRedactor();
  private readonly run = randomBytes(6).toString('hex');
  private seq = 0;
  private saidPaused = '';
  constructor(private readonly o: KnowledgeRunnerOptions) { this.redact.add(o.token); }
  private log(s: string): void { this.o.log?.(this.redact(s)); }

  private async call<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    const f: CoreFetch = this.o.coreFetch ?? ((u, i) => fetch(u, i));
    const tries = this.o.tries ?? 5;
    let wait = 500;
    for (let i = 1; ; i++) {
      let status = 0, text = '';
      try {
        const r = await f(`${this.o.core.replace(/\/+$/, '')}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${this.o.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
        status = r.status; text = await r.text();
      } catch (e) { text = (e as Error).message; }
      if (status >= 200 && status < 300) return JSON.parse(text) as T;
      const why = (() => { try { return (JSON.parse(text) as { error?: string }).error ?? text; } catch { return text; } })().slice(0, 300);
      if (status && status < 500 && status !== 429) throw new RunnerRefused(status, `core refused ${path.split('/').pop()}: HTTP ${status} ${why}`);
      if (i >= tries || signal?.aborted) throw new Error(`core did not take ${path.split('/').pop()} after ${i} tries: ${status ? `HTTP ${status} ` : ''}${why}`);
      await (this.o.sleep ?? nap)(wait, signal);
      wait = Math.min(wait * 2, 15_000);
    }
  }

  /** One round: a heartbeat, the looks of every item handed out, one push each. */
  async cycle(signal?: AbortSignal): Promise<{ assignment: WorkerAssignment; pushed: number; errors: string[] }> {
    const a = await this.call<WorkerAssignment>('/api/internal/knowledge/beat', { pod: this.o.pod, ...(this.o.version ? { version: this.o.version } : {}) }, signal);
    for (const s of Object.values(a.signins ?? {})) this.redact.add(s.token);
    const looks = new Map<string, RepoLook>();
    const lookFor = (repo: string) => {
      const s = a.signins?.[repo];
      if (!s) return undefined;
      if (!looks.has(repo)) looks.set(repo, giteaLook({ url: s.url, token: s.token, repositories: [repo] }, this.o.hostFetch));
      return looks.get(repo);
    };
    let pushed = 0;
    const errors: string[] = [];
    for (const it of a.items ?? []) {
      if (signal?.aborted) break;
      try {
        const results = await runChecks(it.jobs, lookFor, this.redact);
        await this.call('/api/internal/knowledge/push', { pod: this.o.pod, once: `${this.run}-${++this.seq}`, ref: it.ref, stamp: it.stamp, results }, signal);
        pushed++;
      } catch (e) {
        if (e instanceof RunnerRefused && (e.status === 401 || e.status === 403)) throw e;
        errors.push(this.redact(`${it.ref}: ${(e as Error).message}`));
      }
    }
    // the sign-ins live for this assignment only
    looks.clear();
    return { assignment: a, pushed, errors };
  }

  /** Heartbeat, look, push, until stopped. A refused token ends it; other errors are said and tried again. */
  async serve(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let wait = 15_000;
      try {
        const r = await this.cycle(signal);
        wait = r.assignment.heartbeatMs;
        if (r.pushed || r.errors.length) this.log(`knowledge worker: ${r.pushed} scored${r.errors.length ? `, ${r.errors.length} not: ${r.errors.slice(0, 2).join('; ')}` : ''}`);
        // said once when it changes, not every heartbeat
        const paused = r.assignment.paused ?? '';
        if (paused !== this.saidPaused) this.log(paused ? `knowledge worker: paused (${paused})` : 'knowledge worker: scoring again');
        this.saidPaused = paused;
      } catch (e) {
        if (e instanceof RunnerRefused && (e.status === 401 || e.status === 403)) throw e;
        if (e instanceof RunnerRefused && e.status === 409) this.log((e as Error).message);
        else this.log(`knowledge worker: ${(e as Error).message}`);
      }
      await (this.o.sleep ?? nap)(wait, signal);
    }
  }
}
