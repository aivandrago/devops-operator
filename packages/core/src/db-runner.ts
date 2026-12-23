/**
 * The database runner (SPEC §5.10.13): psql and the MariaDB client never run in core. Each database call (a read, the
 * plan and dry run of a proposal, an approved write) runs in a short-lived container, or pod, of the small db-runner
 * image (images/db-runner), and is removed after it.
 *
 * - Docker: a container through the same Docker API (the docker-proxy) as the workers, on the database network
 *   (DOP_DB_NETWORK), hardened like a worker: non-root, read-only root, no capabilities, no new privileges, a small
 *   tmpfs for /tmp, limits; it stops by itself after the call's time.
 * - Kubernetes: a pod in the workers namespace, hardened the same way, no service account token, activeDeadlineSeconds,
 *   small requests and limits, and one NetworkPolicy per run that lets that pod (by its run label) reach only the
 *   database's address and port; the namespace's own policy still holds everything else. Both go when the call ends.
 *
 * Nothing secret is in the container or pod spec, the exec request or a file on disk: the password, a client
 * certificate and its key go to the runner's entry script (dop-db-run) on its stdin, which puts the password in the
 * client's environment only and the files in its own tmpfs, removed when it ends. Output comes back on stdout, capped
 * by the runner (and again by core).
 */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import type { DockerPort } from './docker.js';
import type { ClientResult, ClientRun, DbExec } from './db.js';
import { labelValue } from './pods.js';
import { LABEL_WS } from './worker.js';

export const DB_RUN_LABEL = 'devops-operator.db-run';
/** The runner image's user (images/db-runner/Dockerfile). */
export const DB_RUNNER_USER = '10002:10002';
/** Where the runner writes the files of a run (CA, client certificate and key): its own tmpfs. */
export const DB_RUN_DIR = '/tmp/dop';
export const DB_RUNNER_ENTRY = 'dop-db-run';
const PROTOCOL = 'dop-db-run 1';
/** Seconds a runner lives beyond the call's timeout: pulling and starting it. */
const START_MARGIN = 120;

/** What core asks the cluster for while a runner pod runs (KubePods). */
export interface PolicyPort {
  createPolicy(manifest: Record<string, unknown>): Promise<void>;
  deletePolicy(name: string): Promise<void>;
  listPolicies(labels: Record<string, string>): Promise<string[]>;
}

/** Where a run connects: the name (for the certificate check), the address core checked, the port. */
export interface DbDest { host: string; ip: string; port: number }

export interface DbRunnerOptions {
  /** Docker (DockerApi through the docker-proxy) or the cluster (KubePods). */
  port: DockerPort;
  /** The db-runner image, pinned by digest in production (DOP_DB_RUNNER). */
  image: string;
  workspace: string;
  /** Docker: the network a runner joins (it must reach the databases); pods ignore it. */
  network?: string;
  /** Kubernetes: per-run NetworkPolicies in the workers namespace. */
  policies?: PolicyPort;
  memoryMb?: number;
  cpus?: number;
  log?: (s: string) => void;
}

const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');
const fill = (s: string) => s.replace(/\{\{file:([a-zA-Z0-9_.-]+)\}\}/g, (_, k: string) => `${DB_RUN_DIR}/${safeName(k)}`);
const safeName = (k: string) => k.replace(/[^a-z0-9_.-]/gi, '_');

/**
 * The runner's stdin: a header (protocol, timeout, byte cap, files, environment, argv; every value base64 on its own
 * line), then the client's own stdin. `{{file:name}}` in argv and env becomes the file's path in the runner.
 */
export function runnerInput(run: ClientRun, o: { timeoutSec: number; maxBytes: number }): Buffer {
  const files = Object.entries(run.files ?? {});
  const env = Object.entries(run.env);
  const lines = [
    PROTOCOL, String(Math.max(1, Math.ceil(o.timeoutSec))), String(Math.max(1, Math.floor(o.maxBytes))),
    String(files.length), ...files.flatMap(([k, v]) => [safeName(k), b64(v)]),
    String(env.length), ...env.map(([k, v]) => b64(`${k}=${fill(v)}`)),
    String(run.argv.length), ...run.argv.map((a) => b64(fill(a))),
  ];
  return Buffer.concat([Buffer.from(`${lines.join('\n')}\n`), Buffer.from(run.stdin ?? '')]);
}

/** The NetworkPolicy of one run: its pod may open TCP to the database's address and port, and nothing more. */
export function egressPolicy(name: string, run: string, dest: DbDest, workspace: string): Record<string, unknown> {
  const cidr = net.isIPv6(dest.ip) ? `${dest.ip}/128` : `${dest.ip}/32`;
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name, labels: { 'app.kubernetes.io/name': 'devops-operator-db-runner', 'app.kubernetes.io/managed-by': 'devops-operator', [LABEL_WS]: labelValue(workspace), [DB_RUN_LABEL]: run } },
    spec: {
      podSelector: { matchLabels: { [DB_RUN_LABEL]: run } },
      policyTypes: ['Egress'],
      egress: [{ to: [{ ipBlock: { cidr } }], ports: [{ protocol: 'TCP', port: dest.port }] }],
    },
  };
}

export class DbRunner {
  constructor(private readonly o: DbRunnerOptions) {}

  /** One call in a new runner; it is removed after, whatever happened. */
  readonly exec: DbExec = async (run, o) => {
    const id = randomBytes(6).toString('hex');
    const timeoutSec = Math.ceil(o.timeoutMs / 1000);
    const d = this.o.port;
    const kube = !!(d as { namespace?: string }).namespace;
    const labels = { [LABEL_WS]: this.o.workspace, [DB_RUN_LABEL]: id };
    const dest = o.dest;
    let policy: string | undefined;
    let cid: string | undefined;
    const fail = (stderr: string, timedOut = false): ClientResult => ({ code: null, stdout: '', stderr, truncated: false, timedOut });
    try {
      if (kube && dest) {
        if (!this.o.policies) return fail('the database runner needs NetworkPolicies in the workers namespace here');
        await this.o.policies.createPolicy(egressPolicy(`dop-db-${id}`, id, dest, this.o.workspace));
        policy = `dop-db-${id}`;
      }
      cid = await d.create({
        name: `dop-db-${id}`,
        image: this.o.image,
        // the runner stops by itself, even when core cannot remove it (a crash): sleep, and the pod's deadline
        cmd: ['sleep', String(timeoutSec + START_MARGIN)],
        user: DB_RUNNER_USER,
        workdir: '/tmp',
        labels,
        env: ['LANG=C.UTF-8'],
        tmpfs: { '/tmp': 'rw,nosuid,nodev,noexec,size=16m,mode=1777' },
        network: this.o.network ?? 'none',
        memoryBytes: (this.o.memoryMb ?? 256) * 1024 * 1024,
        nanoCpus: Math.round((this.o.cpus ?? 0.5) * 1e9),
        pidsLimit: 64,
        deadlineSeconds: timeoutSec + START_MARGIN,
        requests: { cpu: '50m', memory: '64Mi' },
        app: 'devops-operator-db-runner',
        // the MariaDB client resolves the name itself: in a pod, to the address core checked and the policy allows
        ...(kube && dest && !net.isIP(dest.host) ? { hostAliases: [{ ip: dest.ip, hostnames: [dest.host] }] } : {}),
      });
      await d.start(cid);
      const ac = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ac.abort(); }, o.timeoutMs + 5_000);
      const stop = () => ac.abort();
      o.signal?.addEventListener('abort', stop, { once: true });
      try {
        const r = await d.exec(cid, { argv: [DB_RUNNER_ENTRY], stdin: runnerInput(run, { timeoutSec, maxBytes: o.maxBytes }), workdir: '/tmp', signal: ac.signal });
        const truncated = r.stdout.length >= o.maxBytes;
        // 124: coreutils timeout in the runner stopped the client
        return { code: r.code, stdout: r.stdout.subarray(0, o.maxBytes).toString('utf8'), stderr: r.stderr.subarray(0, 64 * 1024).toString('utf8'), truncated, timedOut: r.code === 124 };
      } catch (e) {
        return fail(timedOut ? '' : (e as Error).message, timedOut);
      } finally {
        clearTimeout(timer);
        o.signal?.removeEventListener('abort', stop);
      }
    } catch (e) {
      return fail(`the database runner did not run: ${(e as Error).message}`);
    } finally {
      if (cid) await d.remove(cid).catch((e: Error) => this.o.log?.(`db runner: cannot remove ${cid}: ${e.message}`));
      if (policy && this.o.policies) await this.o.policies.deletePolicy(policy).catch((e: Error) => this.o.log?.(`db runner: cannot delete NetworkPolicy ${policy}: ${e.message}`));
    }
  };

  /** On start: runners and their NetworkPolicies left from a crash. Returns how many were removed. */
  async reap(): Promise<number> {
    let n = 0;
    for (const c of await this.o.port.list({ [LABEL_WS]: this.o.workspace })) {
      if (c.labels[DB_RUN_LABEL] === undefined) continue;
      await this.o.port.remove(c.id);
      n++;
    }
    if (this.o.policies) {
      for (const p of await this.o.policies.listPolicies({ 'app.kubernetes.io/name': 'devops-operator-db-runner', [LABEL_WS]: this.o.workspace })) { await this.o.policies.deletePolicy(p); n++; }
    }
    return n;
  }
}
