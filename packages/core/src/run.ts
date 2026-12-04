/**
 * The guarded `run` tool (SPEC §5.1, §9): runs one already-approved argv with execFile, never through a shell.
 * Output is capped and redacted before it goes anywhere. The policy decision happens before this is called.
 */
import { execFile } from 'node:child_process';
import type { Redactor } from './redact.js';

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Max bytes kept from stdout and from stderr each (the rest is cut, with a note). */
  maxBytes?: number;
  redact: Redactor;
  signal?: AbortSignal;
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  ms: number;
}

/** A minimal environment: nothing from the core process leaks into a command unless passed explicitly. */
export const BASE_ENV: Record<string, string> = {
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  LANG: 'C.UTF-8',
  HOME: '/tmp',
};

export function runArgv(argv: string[], opts: RunOptions): Promise<RunResult> {
  const [file, ...args] = argv;
  if (!file) return Promise.reject(new Error('empty argv'));
  const max = opts.maxBytes ?? 64 * 1024;
  const t0 = Date.now();
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: { ...BASE_ENV, ...(opts.env ?? {}) },
        timeout: opts.timeoutMs ?? 10 * 60_000,
        maxBuffer: max * 4,
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: NodeJS.Signals }) | null;
        let truncated = false;
        const cap = (s: string) => {
          if (Buffer.byteLength(s) <= max) return s;
          truncated = true;
          return Buffer.from(s).subarray(0, max).toString('utf8') + `\n… [output cut at ${max} bytes]`;
        };
        const timedOut = !!e?.killed && e.signal === 'SIGTERM';
        const spawnError = e && typeof e.code === 'string' ? `${e.code}: ${e.message}` : '';
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
          signal: e?.signal ?? null,
          stdout: opts.redact(cap(String(stdout ?? ''))),
          stderr: opts.redact(cap(String(stderr ?? '') + (spawnError ? `\n${spawnError}` : ''))),
          truncated,
          timedOut,
          ms: Date.now() - t0,
        });
      },
    );
  });
}
