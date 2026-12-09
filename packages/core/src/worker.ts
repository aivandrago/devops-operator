/**
 * Workers (SPEC §4, §9): every task gets its own short-lived container, and its commands run there, never on the core
 * host. The container is hardened (non-root, read-only root, no capabilities, no new privileges, limits) and holds only
 * what the task was given: the minted credentials as files in a tmpfs and env per command. It is removed when the task
 * ends, is stopped or fails, and on core start for any container left from a crash.
 */
import type { DockerPort } from './docker.js';
import { AgentRelay, RELAY_SOCK } from './ssh-relay.js';
import type { Redactor } from './redact.js';
import type { RunResult } from './run.js';

export const LABEL_TASK = 'devops-operator.task';
export const LABEL_WS = 'devops-operator.workspace';

export interface WorkerOptions {
  docker: DockerPort;
  workspace: string;
  /** The toolbox image, pinned by digest in production. */
  image: string;
  /** Docker network: the workspace's egress network behind the allow-list proxy; "none" when there is none. */
  network?: string;
  /** Process kept alive in the container; commands run as exec. */
  cmd?: string[];
  user?: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /** Per-command timeout, enforced inside the container with coreutils `timeout`. */
  timeoutSec?: number;
  maxBytes?: number;
  now?: () => number;
  /** The egress proxy: grants per task, and its URL as workers see it (e.g. http://dop-egress:3128). */
  egress?: { proxy: EgressPort; url: string };
}

/** What the worker pool needs from the egress proxy (EgressProxy in-process, or a client of it). */
export interface EgressPort {
  grant(g: { task: string; workspace: string; hosts: string[] }, token?: string): string;
  revoke(task: string, workspace: string): void;
}

/** What a task's commands get: env per command, files under FILES_DIR, and the values the redactor must strip. */
export interface Grant { env?: Record<string, string>; files?: Record<string, string>; secrets?: string[]; /** Hosts the task may reach through the egress proxy. */ egress?: string[]; /** The task's ssh agent socket in core: relayed into the worker (ssh-relay.ts). */ agentSocket?: string }

export const HOME = '/work';
export const FILES_DIR = '/work/.dop';

/**
 * A path inside the task's work folder: relative, no "..", never the credentials folder (.dop), where the minted
 * credentials sit. The agent reads and writes its checkout, not its keys.
 */
/**
 * Shell prelude for the file tools: resolve $1 with every symlink followed, and refuse what ends outside the work
 * folder or inside the credentials folder (a checked-out repo may hold a link to ../.dop). Sets $p.
 */
const INSIDE = 'p=$(readlink -f -- "$1") || exit 3; case "$p" in /work/.dop|/work/.dop/*) echo "the credentials folder is not readable" >&2; exit 3;; /work|/work/*) ;; *) echo "outside the work folder" >&2; exit 3;; esac';

export function workPath(rel: string): string {
  const parts = rel.replace(/^\.\/+/, '').split('/').filter((x) => x && x !== '.');
  if (rel.startsWith('/') || parts.includes('..')) throw new Error(`"${rel}": a path inside the work folder, relative, without ".."`);
  if (parts[0] === '.dop') throw new Error(`"${rel}": the credentials folder is not readable`);
  return parts.length ? `${HOME}/${parts.join('/')}` : HOME;
}

export function containerName(workspace: string, task: string): string {
  return `dop-${workspace}-${task}`.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 120);
}

export class WorkerPool {
  private readonly ids = new Map<string, Promise<string>>();
  /** Per task: file -> content already in the worker, so an unchanged grant is not written again. */
  private readonly written = new Map<string, Map<string, string>>();
  private readonly relays = new Map<string, AgentRelay>();
  constructor(private readonly o: WorkerOptions) {}

  private labels(task: string) { return { [LABEL_TASK]: task, [LABEL_WS]: this.o.workspace }; }

  /** The task's container, created and started on first use. */
  ensure(task: string): Promise<string> {
    let p = this.ids.get(task);
    if (!p) {
      p = (async () => {
        const d = this.o.docker;
        // a container left from before a crash is not reused: it may hold an old grant
        for (const c of await d.list(this.labels(task))) await d.remove(c.id);
        const id = await d.create({
          name: containerName(this.o.workspace, task),
          image: this.o.image,
          cmd: this.o.cmd ?? ['tail', '-f', '/dev/null'],
          user: this.o.user ?? '10001:10001',
          workdir: HOME,
          labels: this.labels(task),
          env: [`HOME=${HOME}`, 'LANG=C.UTF-8'],
          tmpfs: { [HOME]: 'rw,nosuid,nodev,size=512m,mode=1777', '/tmp': 'rw,nosuid,nodev,size=256m,mode=1777' },
          network: this.o.network ?? 'none',
          memoryBytes: (this.o.memoryMb ?? 1024) * 1024 * 1024,
          nanoCpus: Math.round((this.o.cpus ?? 1) * 1e9),
          pidsLimit: this.o.pids ?? 256,
        });
        await d.start(id);
        return id;
      })();
      this.ids.set(task, p);
      p.catch(() => this.ids.delete(task));
    }
    return p;
  }

  /** Write the grant's files (mode 600, under FILES_DIR). Content goes through stdin, never through argv or env. */
  async put(task: string, files: Record<string, string>): Promise<void> {
    const id = await this.ensure(task);
    const done = this.written.get(task) ?? new Map<string, string>();
    for (const [rel, content] of Object.entries(files)) {
      if (rel.startsWith('/') || rel.split('/').includes('..')) throw new Error(`bad file path ${rel}`);
      if (done.get(rel) === content) continue;
      const path = `${FILES_DIR}/${rel}`;
      const r = await this.o.docker.exec(id, { argv: ['/bin/sh', '-c', 'umask 077 && mkdir -p "$(dirname "$1")" && cat > "$1"', 'put', path], stdin: content });
      if (r.code !== 0) throw new Error(`could not write ${rel} in the worker: ${r.stderr.toString('utf8').trim()}`);
      done.set(rel, content);
    }
    this.written.set(task, done);
  }

  /** Run one argv in the task's container, like runArgv on the host: capped, redacted, a timeout, no shell. */
  async run(task: string, argv: string[], opts: { redact: Redactor; signal?: AbortSignal; grant?: Grant; dir?: string }): Promise<RunResult> {
    if (!argv.length) throw new Error('empty argv');
    const workdir = opts.dir ? workPath(opts.dir) : HOME;
    const t0 = (this.o.now ?? Date.now)();
    const g = opts.grant ?? {};
    for (const s of g.secrets ?? []) opts.redact.add(s);
    const id = await this.ensure(task);
    if (g.files && Object.keys(g.files).length) await this.put(task, g.files);
    const proxyEnv: Record<string, string> = {};
    if (g.agentSocket) {
      const cur = this.relays.get(task);
      if (!cur || cur.agentSocket !== g.agentSocket) {
        if (cur) await cur.close();
        this.relays.set(task, await AgentRelay.start(this.o.docker, id, g.agentSocket, { user: this.o.user ?? '10001:10001' }));
      }
      proxyEnv.SSH_AUTH_SOCK = RELAY_SOCK;
    }
    if (this.o.egress) {
      // the task's own token: the proxy lets it reach only its hosts; without a grant it reaches nothing
      const token = this.o.egress.proxy.grant({ task, workspace: this.o.workspace, hosts: g.egress ?? [] });
      opts.redact.add(token);
      const u = new URL(this.o.egress.url);
      u.username = encodeURIComponent(task);
      u.password = token;
      const url = u.toString().replace(/\/$/, '');
      Object.assign(proxyEnv, { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url, NO_PROXY: '', no_proxy: '' });
    }
    const env = Object.entries({ HOME, DOP_FILES: FILES_DIR, ...(g.env ?? {}), ...proxyEnv }).map(([k, v]) => `${k}=${v.replace(/(^|=)~\//g, `$1${HOME}/`)}`); // "~/" at the start or after "=" is the worker's home
    const secs = this.o.timeoutSec ?? 600;
    const max = this.o.maxBytes ?? 64 * 1024;
    let truncated = false;
    const cap = (b: Buffer) => {
      if (b.length <= max) return b.toString('utf8');
      truncated = true;
      return `${b.subarray(0, max).toString('utf8')}\n… [output cut at ${max} bytes]`;
    };
    try {
      const r = await this.o.docker.exec(id, { argv: ['timeout', '-s', 'TERM', '-k', '10', String(secs), ...argv], env, workdir, ...(opts.signal ? { signal: opts.signal } : {}) });
      return {
        code: r.code,
        signal: null,
        stdout: opts.redact(cap(r.stdout)),
        stderr: opts.redact(cap(r.stderr)),
        truncated,
        // GNU timeout exits 124 (137 after -k); busybox reports the signal, 143. Only a run that lasted the limit counts.
        timedOut: [124, 137, 143].includes(r.code ?? -1) && (this.o.now ?? Date.now)() - t0 >= secs * 900,
        ms: (this.o.now ?? Date.now)() - t0,
      };
    } catch (e) {
      if (opts.signal?.aborted) return { code: null, signal: 'SIGTERM', stdout: '', stderr: 'stopped', truncated: false, timedOut: false, ms: (this.o.now ?? Date.now)() - t0 };
      throw e;
    }
  }

  // ---------------------------------------------------------------- the task's files (its scratch space, /work)
  /** Read a file of the task's work folder (never its credentials folder); at most `max` bytes. */
  async readFile(task: string, rel: string, max = 256 * 1024): Promise<{ text: string; truncated: boolean }> {
    const id = await this.ensure(task);
    const r = await this.o.docker.exec(id, { argv: ['/bin/sh', '-c', `${INSIDE}; head -c "$2" -- "$p"`, 'read', workPath(rel), String(max + 1)], user: this.o.user ?? '10001:10001' });
    if (r.code !== 0) throw new Error(r.stderr.toString('utf8').trim() || `cannot read ${rel}`);
    const b = r.stdout;
    return { text: b.subarray(0, max).toString('utf8'), truncated: b.length > max };
  }

  /** Write a file of the task's work folder (a fix before it is committed); folders are made as needed. */
  async writeFile(task: string, rel: string, content: string): Promise<void> {
    if (Buffer.byteLength(content) > 1024 * 1024) throw new Error('a file is at most 1 MiB');
    const id = await this.ensure(task);
    const path = workPath(rel);
    const r = await this.o.docker.exec(id, { argv: ['/bin/sh', '-c', `mkdir -p "$(dirname "$1")" && ${INSIDE} && cat > "$p"`, 'write', path], stdin: content, user: this.o.user ?? '10001:10001' });
    if (r.code !== 0) throw new Error(r.stderr.toString('utf8').trim() || `cannot write ${rel}`);
  }

  /** The files under a folder of the work folder, two levels deep, without .git and the credentials folder. */
  async listFiles(task: string, rel = '.'): Promise<string[]> {
    const id = await this.ensure(task);
    const r = await this.o.docker.exec(id, { argv: ['find', workPath(rel), '-maxdepth', '3', '(', '-name', '.git', '-o', '-name', '.dop', '-o', '-name', 'node_modules', ')', '-prune', '-o', '-print'], user: this.o.user ?? '10001:10001' });
    if (r.code !== 0) throw new Error(r.stderr.toString('utf8').trim() || `cannot list ${rel}`);
    return r.stdout.toString('utf8').split('\n').filter(Boolean).map((x) => x.slice(HOME.length + 1) || '.').slice(0, 500);
  }

  /** The task is over (done, failed, blocked or stopped): remove its container, and every file and process with it. */
  async release(task: string): Promise<void> {
    const p = this.ids.get(task);
    this.ids.delete(task);
    this.written.delete(task);
    this.o.egress?.proxy.revoke(task, this.o.workspace);
    const relay = this.relays.get(task);
    this.relays.delete(task);
    await relay?.close().catch(() => undefined);
    const id = p ? await p.catch(() => undefined) : undefined;
    if (id) await this.o.docker.remove(id);
    for (const c of await this.o.docker.list(this.labels(task))) await this.o.docker.remove(c.id);
  }

  /** On start: remove this workspace's containers whose task is not active any more. Returns the tasks removed. */
  async reap(active: (task: string) => boolean): Promise<string[]> {
    const gone: string[] = [];
    for (const c of await this.o.docker.list({ [LABEL_WS]: this.o.workspace })) {
      const t = c.labels[LABEL_TASK];
      if (t && active(t) && this.ids.has(t)) continue;
      await this.o.docker.remove(c.id);
      if (t) gone.push(t);
    }
    return gone;
  }
}
