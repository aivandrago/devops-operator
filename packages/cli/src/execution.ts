/**
 * The real execution path (SPEC §4, §9.1.2): credentials through the host keyring bridge and the broker, commands in a
 * worker container (or pod, on Kubernetes) per task, the worker's traffic through the egress proxy in core. Without these, commands of R steps
 * run on the core host with no credentials (development and dry-run only), and doctor says so.
 */
import { existsSync, readFileSync } from 'node:fs';
import type http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Broker, ConnectionSecrets, DbRunner, EgressProxy, WorkerPool } from '@devops-operator/core';
import type { Catalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import type { Io } from './commands.js';

export const TOOLBOX_DEFAULT = 'registry.example.com/dop/dop-toolbox:latest';
export const WORKER_NAMESPACE = 'hypersurgery-workers';

/** Are workers set up for this install (Docker or pods)? Then commands never run on the core host. */
export function workersConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.DOP_DOCKER || env.DOP_WORKERS === 'kubernetes';
}

/** A native dop (dop local up --native): commands never run on the host, workers or nothing. */
export const isNative = (env: NodeJS.ProcessEnv = process.env) => env.DOP_NATIVE === '1';

export const EXECUTION_HELP = `  --keyring <socket>          the host keyring bridge (default: its own default path; env DOP_KEYRING)
  --workers docker|kubernetes where workers run: Docker containers (give --docker), or pods of the cluster core runs in (env DOP_WORKERS)
  --docker <socket|url>       Docker for worker containers, best the docker-proxy socket (env DOP_DOCKER)
  --worker-namespace <name>   with --workers kubernetes: the workers' namespace (env DOP_WORKER_NAMESPACE; default ${WORKER_NAMESPACE})
  --worker-pull <policy>      with --workers kubernetes: IfNotPresent, Never or Always (env DOP_WORKER_PULL; default IfNotPresent)
  --pull-secret <name>        with --workers kubernetes: the docker-registry Secret of the workers' namespace (env DOP_PULL_SECRET)
  --toolbox <image>           the workers' image, pin it by digest (env DOP_TOOLBOX; default ${TOOLBOX_DEFAULT})
  --worker-cpus <n>           each worker's CPU limit, e.g. 1 or 0.5 (env DOP_WORKER_CPUS; default 1)
  --worker-memory <MiB>       each worker's memory limit in MiB (env DOP_WORKER_MEMORY; default 1024)
  --worker-requests <cpu,mem> with --workers kubernetes: what each pod asks for, e.g. 250m,512Mi (env DOP_WORKER_REQUESTS;
                              default 100m,128Mi); the scheduler keeps that much free for it
  --worker-network <name>     the workers' Docker network, internal, with core on it (env DOP_WORKER_NETWORK; default none)
  --egress <host:port>        run the egress proxy in core on this address (env DOP_EGRESS)
  --egress-url <url>          the proxy as workers reach it, e.g. http://core:3128 (env DOP_EGRESS_URL)
  --remote-workers <dir>      a second cluster that runs task pods for core (env DOP_REMOTE_WORKERS): the folder holds
                              server (its API URL), ca.crt and token (a service account of its workers namespace)
  --remote-max <n>            at most this many workers there at once (env DOP_REMOTE_WORKERS_MAX; default 2)
  --remote-egress-url <url>   core's egress proxy as those workers reach it (env DOP_REMOTE_WORKERS_EGRESS_URL)
  --remote-name <name>        the pool's name on screens (env DOP_REMOTE_WORKERS_NAME; default remote)
                              each new task goes there while it has room and its capacity flag (ConfigMap dop-capacity
                              in its namespace: accept, reason, updated) is fresh and says accept; else it runs here
  --db-runner <image>         sql_query on PostgreSQL and MySQL: the db-runner image, one container or pod per call, pin
                              it by digest (env DOP_DB_RUNNER; none: those databases cannot be queried)
  --db-network <name>         with Docker: the network a runner joins, one that reaches the databases (env DOP_DB_NETWORK;
                              default bridge)`;

/** Where the bridge listens when nobody says: the same rule as the bridge's own default (keyring/main.go). */
export function defaultKeyringSocket(env: NodeJS.ProcessEnv = process.env): string {
  const run = env.XDG_RUNTIME_DIR || join(tmpdir(), `devops-operator-${process.getuid?.() ?? 0}`);
  return join(run, 'devops-operator', 'keyring.sock');
}

export interface ExecutionConfig {
  keyring: string;
  /** Said explicitly (flag or env), so a missing socket is an error, not a quiet fallback. */
  keyringExplicit: boolean;
  docker?: string;
  /** Pods in the cluster core runs in, instead of Docker containers. */
  kubernetes?: { namespace: string; pull: 'IfNotPresent' | 'Never' | 'Always'; pullSecret?: string };
  toolbox: string;
  network: string;
  egress?: { listen: { host: string; port: number }; url: string };
  /** A second cluster that runs task pods for core (placement.ts). */
  remote?: { dir: string; max: number; egressUrl: string; name: string; namespace: string };
  /** The db-runner image (sql_query on PostgreSQL and MySQL) and, with Docker, the network its containers join. */
  dbRunner?: { image: string; network: string };
  /** Each worker's limits (CPUs, MiB) and, for pods, its requests. */
  size?: { cpus?: number; memoryMb?: number; requests?: { cpu: string; memory: string } };
}

export function executionConfig(f: Record<string, string>, env: NodeJS.ProcessEnv = process.env): ExecutionConfig | string {
  const keyringExplicit = !!(f.keyring || env.DOP_KEYRING);
  const keyring = f.keyring || env.DOP_KEYRING || defaultKeyringSocket(env);
  const docker = f.docker || env.DOP_DOCKER || undefined;
  const toolbox = f.toolbox || env.DOP_TOOLBOX || TOOLBOX_DEFAULT;
  const network = f['worker-network'] || env.DOP_WORKER_NETWORK || 'none';
  const listen = f.egress || env.DOP_EGRESS || undefined;
  const url = f['egress-url'] || env.DOP_EGRESS_URL || undefined;
  if (!!listen !== !!url) return '--egress and --egress-url go together: where the proxy listens, and how workers reach it';
  let egress: ExecutionConfig['egress'];
  if (listen && url) {
    const m = /^(.*):(\d+)$/.exec(listen);
    if (!m) return `--egress is host:port, not "${listen}"`;
    try { new URL(url); } catch { return `--egress-url is a URL, not "${url}"`; }
    egress = { listen: { host: m[1] || '0.0.0.0', port: Number(m[2]) }, url };
  }
  const kind = f.workers || env.DOP_WORKERS || (docker ? 'docker' : '');
  if (kind && kind !== 'docker' && kind !== 'kubernetes') return `--workers is docker or kubernetes, not "${kind}"`;
  let kubernetes: ExecutionConfig['kubernetes'];
  if (kind === 'kubernetes') {
    if (docker) return '--workers kubernetes runs pods, not Docker containers: leave out --docker';
    const namespace = f['worker-namespace'] || env.DOP_WORKER_NAMESPACE || WORKER_NAMESPACE;
    if (!/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(namespace)) return `--worker-namespace is a namespace name, not "${namespace}"`;
    const pull = f['worker-pull'] || env.DOP_WORKER_PULL || 'IfNotPresent';
    if (pull !== 'IfNotPresent' && pull !== 'Never' && pull !== 'Always') return `--worker-pull is IfNotPresent, Never or Always, not "${pull}"`;
    const pullSecret = f['pull-secret'] || env.DOP_PULL_SECRET || undefined;
    if (pullSecret && !/^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/.test(pullSecret)) return `--pull-secret is a Secret name, not "${pullSecret}"`;
    kubernetes = { namespace, pull, ...(pullSecret ? { pullSecret } : {}) };
  } else if (kind === 'docker' && !docker) return '--workers docker needs --docker';
  if (egress && !docker && !kubernetes) return '--egress is for workers: give --docker or --workers kubernetes too';
  let remote: ExecutionConfig['remote'];
  const remoteDir = f['remote-workers'] || env.DOP_REMOTE_WORKERS || undefined;
  if (remoteDir) {
    if (!docker && !kubernetes) return '--remote-workers adds a second pool: give --docker or --workers kubernetes too';
    if (!egress) return '--remote-workers needs core\'s egress proxy (--egress, --egress-url): remote workers reach nothing else';
    const egressUrl = f['remote-egress-url'] || env.DOP_REMOTE_WORKERS_EGRESS_URL || '';
    try { new URL(egressUrl); } catch { return '--remote-workers needs --remote-egress-url: core\'s egress proxy as those workers reach it'; }
    const max = Number(f['remote-max'] || env.DOP_REMOTE_WORKERS_MAX || 2);
    if (!Number.isInteger(max) || max < 1 || max > 50) return `--remote-max is a number from 1 to 50, not "${f['remote-max'] || env.DOP_REMOTE_WORKERS_MAX}"`;
    const name = f['remote-name'] || env.DOP_REMOTE_WORKERS_NAME || 'remote';
    if (!/^[a-z0-9][-a-z0-9]{0,30}$/.test(name)) return `--remote-name is a short lower-case name, not "${name}"`;
    const namespace = env.DOP_REMOTE_WORKERS_NAMESPACE || kubernetes?.namespace || WORKER_NAMESPACE;
    remote = { dir: remoteDir, max, egressUrl, name, namespace };
  }
  const size: NonNullable<ExecutionConfig['size']> = {};
  const cpusS = f['worker-cpus'] || env.DOP_WORKER_CPUS;
  if (cpusS) { const n = Number(cpusS); if (!Number.isFinite(n) || n < 0.1 || n > 32) return `--worker-cpus is a number from 0.1 to 32, not "${cpusS}"`; size.cpus = n; }
  const memS = f['worker-memory'] || env.DOP_WORKER_MEMORY;
  if (memS) { const n = Number(memS); if (!Number.isInteger(n) || n < 128 || n > 65536) return `--worker-memory is MiB from 128 to 65536, not "${memS}"`; size.memoryMb = n; }
  const reqS = f['worker-requests'] || env.DOP_WORKER_REQUESTS;
  if (reqS) {
    const m = /^(\d+m|\d+(?:\.\d+)?),(\d+(?:Mi|Gi))$/.exec(reqS.trim());
    if (!m) return `--worker-requests is cpu,memory like 250m,512Mi, not "${reqS}"`;
    if (!kubernetes) return '--worker-requests is for pods: give --workers kubernetes too';
    size.requests = { cpu: m[1]!, memory: m[2]! };
  }
  const dbImage = f['db-runner'] || env.DOP_DB_RUNNER || undefined;
  if (dbImage && !docker && !kubernetes) return '--db-runner runs a container or pod per database call: give --docker or --workers kubernetes too';
  const dbRunner = dbImage ? { image: dbImage, network: f['db-network'] || env.DOP_DB_NETWORK || 'bridge' } : undefined;
  return { keyring, keyringExplicit, ...(docker ? { docker } : {}), ...(kubernetes ? { kubernetes } : {}), toolbox, network, ...(egress ? { egress } : {}), ...(remote ? { remote } : {}), ...(dbRunner ? { dbRunner } : {}), ...(Object.keys(size).length ? { size } : {}) };
}

export interface Execution {
  broker?: Broker;
  workers?: WorkerPool;
  /** sql_query's clients (psql, mysql): one runner container or pod per call. */
  dbRunner?: DbRunner;
  egress?: EgressProxy;
  /** One line per part, for the start banner and doctor. */
  summary: string[];
  /** Remote worker pools as Fleet shows them (read-only account, or the DOP Cluster Agent of the pool's cluster). */
  pools?: () => Promise<import('@devops-operator/core').PoolView[]>;
  /** Late binding: the pool's cluster through its DOP Cluster Agent, while that agent is connected. */
  poolVia?: () => { cluster: string; reader: import('@devops-operator/core').PoolReader } | undefined;
  /** Late binding: the operator exists after the broker and the workers. */
  onEgressDenied?: (d: { task?: string; workspace?: string; host: string; port: number; why: string }) => void;
  close(): Promise<void>;
}

export async function execution(cfg: ExecutionConfig, o: { workspace: string; store: StateStore; catalogue: Catalogue; connections?: ConnectionSecrets; /** models.localOnly in force (SPEC §5.1.1): the proxy refuses hosted model APIs then */ localOnly?: () => boolean }, io: Io): Promise<Execution | undefined> {
  const core = await import('@devops-operator/core');
  const x: Execution = { summary: [], close: async () => undefined };
  const servers: http.Server[] = [];

  const bridge = existsSync(cfg.keyring);
  if (!bridge && cfg.keyringExplicit) {
    io.err(`no keyring bridge at ${cfg.keyring}: start devops-operator-keyring on the host (see keyring/README.md)`);
    return undefined;
  }
  // host-config credentials (docs/discover.md): the person's own CLI sign-in, resolved by the host helper at use time
  const hostHelper = core.hostHelperFromEnv();
  // a reference's value: from the person's own helper when one is set (dop runs as another user), else the host helper
  const signIns = core.personHelperFromEnv() ?? hostHelper;
  // the encrypted credentials file (dop local up --creds-file): its items while a person has unlocked it
  const credsFile = core.credsFileFromEnv();
  if (bridge || o.connections || hostHelper || signIns || credsFile) {
    const redact = core.makeRedactor();
    x.broker = new core.Broker({
      store: o.store, catalogue: o.catalogue, workspace: o.workspace, redact,
      ...(hostHelper ? { hostHeader: core.hostHeader(() => hostHelper) } : {}),
      ...(signIns ? { sourceSecret: (src, type) => signIns.secret(src, type) } : {}),
      ...(credsFile ? { fileSecret: (src) => credsFile.secret(src) } : {}),
      ...(bridge ? { keyring: new core.SocketKeyring(cfg.keyring) } : {}), ...(o.connections ? { connections: o.connections } : {}),
      minters: [
        core.githubApp((url, init) => fetch(url, init)), core.githubToken(), core.bitbucketToken(), core.gitHttps(),
        core.awsSts(async (argv, env) => {
          const r = await core.runArgv(argv, { redact, env });
          return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
        }),
        // eks:/gke: through their exec plugins; in-cluster: a TokenRequest with core's own service account
        core.kubeconfig(async (argv, env) => {
          const r = await core.runArgv(argv, { redact, env });
          return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
        }, { inCluster: () => core.inClusterEndpoint() }),
        core.hostConfigMinter(() => hostHelper),
      ],
    });
    x.summary.push(`credentials: ${[o.connections ? 'stored connections' : '', bridge ? `the keyring bridge at ${cfg.keyring}` : '', credsFile ? `the credentials file ${credsFile.name} (locked until a person enters its password)` : '', signIns ? (signIns === hostHelper ? 'your machine\'s CLI sign-ins through the host helper (by reference)' : 'a person\'s CLI sign-ins through their own dop helper (by reference)') : ''].filter(Boolean).join(' and ')}`);
  } else x.summary.push('credentials: none (no keyring bridge): steps that need a credential stop');

  let port: import('@devops-operator/core').DockerPort | undefined;
  if (cfg.kubernetes) {
    const endpoint = core.inClusterEndpoint();
    if (!endpoint) {
      io.err('--workers kubernetes: core does not run in a cluster with a service account (no KUBERNETES_SERVICE_HOST or no token)');
      return undefined;
    }
    port = new core.KubePods({ endpoint, namespace: cfg.kubernetes.namespace, pullPolicy: cfg.kubernetes.pull, ...(cfg.kubernetes.pullSecret ? { pullSecret: cfg.kubernetes.pullSecret } : {}), ...(cfg.size?.requests ? { requests: cfg.size.requests } : {}) });
    if (cfg.dbRunner) {
      // its own client of the API: polls a starting pod more often (a query waits for it), gives up sooner
      const pods = new core.KubePods({ endpoint, namespace: cfg.kubernetes.namespace, pullPolicy: cfg.kubernetes.pull, ...(cfg.kubernetes.pullSecret ? { pullSecret: cfg.kubernetes.pullSecret } : {}), pollMs: 150, startTimeoutMs: 90_000 });
      x.dbRunner = new core.DbRunner({ port: pods, policies: pods, image: cfg.dbRunner.image, workspace: o.workspace });
      x.summary.push(`databases: sql_query runs a pod of ${cfg.dbRunner.image} per call in namespace ${cfg.kubernetes.namespace}, its egress only to the database (a NetworkPolicy per run)`);
    }
  } else if (cfg.docker) port = cfg.docker.startsWith('http') ? new core.DockerApi({ url: cfg.docker }) : new core.DockerApi({ socketPath: cfg.docker.replace(/^unix:\/\//, '') });
  if (cfg.docker && cfg.dbRunner && port) {
    x.dbRunner = new core.DbRunner({ port, image: cfg.dbRunner.image, network: cfg.dbRunner.network, workspace: o.workspace });
    x.summary.push(`databases: sql_query runs a container of ${cfg.dbRunner.image} per call, on network ${cfg.dbRunner.network}`);
  }
  if (!cfg.dbRunner && port) x.summary.push('databases: no db-runner image (DOP_DB_RUNNER): sql_query cannot reach PostgreSQL or MySQL');
  if (port && cfg.remote) {
    const r = cfg.remote;
    const file = (n: string) => join(r.dir, n);
    if (!existsSync(file('server')) || !existsSync(file('token'))) {
      io.err(`--remote-workers ${r.dir}: the folder needs the files server and token (and ca.crt for a private CA)`);
      return undefined;
    }
    const endpoint = {
      url: readFileSync(file('server'), 'utf8').trim(),
      ...(existsSync(file('ca.crt')) ? { ca: readFileSync(file('ca.crt')) } : {}),
      token: () => readFileSync(file('token'), 'utf8').trim(), // read per call: the token may be rotated in place
    };
    const pods = new core.KubePods({ endpoint, namespace: r.namespace, pullPolicy: cfg.kubernetes?.pull ?? 'IfNotPresent', startTimeoutMs: 60_000 });
    // Fleet reads the pool with its own read-only account (reader-token), else with core's
    const readerToken = existsSync(file('reader-token')) ? file('reader-token') : file('token');
    const reader = new core.KubePods({ endpoint: { ...endpoint, token: () => readFileSync(readerToken, 'utf8').trim() }, namespace: r.namespace });
    let cachedPools: { at: number; v: Promise<import('@devops-operator/core').PoolView[]> } | undefined;
    x.pools = () => {
      // DOP_REMOTE_WORKERS_CLUSTER: the pool's nodes and pods through its cluster's DOP Cluster Agent (SPEC §5.10.16),
      // the capacity flag with the pool's own account (the agent hides ConfigMap values)
      const agent = x.poolVia?.();
      if (!cachedPools || Date.now() - cachedPools.at > 10_000) cachedPools = { at: Date.now(), v: core.poolStatus(agent?.reader ?? reader, { name: r.name, server: endpoint.url, max: r.max, used: placed.counts()[r.name] ?? 0, ...(agent ? { capacity: pods, via: agent.cluster } : {}) }).then((v) => [v]) };
      return cachedPools.v;
    };
    const placed = new core.PlacedPorts({
      local: port,
      remotes: [{ name: r.name, port: pods, max: r.max, egressUrl: r.egressUrl, accepts: core.capacityFlag(pods) }],
      onPlace: (e) => (e.why === 'placed' ? io.out : io.err)(`workers: ${e.pool}${e.task ? ` ${e.task}` : ''}: ${e.why}${e.worker ? ` (${e.worker})` : ''}`),
    });
    port = placed;
    x.summary.push(`workers: also up to ${r.max} in the remote pool ${r.name} (${endpoint.url}, namespace ${r.namespace}) while its capacity flag says accept; its workers use ${r.egressUrl}`);
  }
  if (port) {
    const docker = port;
    if (cfg.egress) {
      x.egress = new core.EgressProxy({ onDenied: (d) => x.onEgressDenied?.(d), ...(o.localOnly ? { localOnly: (ws: string) => ws === o.workspace && o.localOnly!() } : {}) });
      servers.push(await x.egress.listen(cfg.egress.listen));
      x.summary.push(`egress: proxy on ${cfg.egress.listen.host}:${cfg.egress.listen.port}, workers use ${cfg.egress.url}`);
    } else x.summary.push('egress: none: workers reach nothing outside');
    // a native dop: the person's local folders (and with --whole-home the home) mounted as their own uid
    const native = isNative() ? core.nativeRuntime() : undefined;
    x.workers = new core.WorkerPool({
      docker, workspace: o.workspace, image: cfg.toolbox, network: cfg.kubernetes ? core.POD_NETWORK : cfg.network,
      ...(native ? { user: `${native.uid}:${native.gid}`, mounts: () => native.folders.plan(), prepare: native.prepare, ...(native.wholeHome ? { gate: () => native.wholeHome!.gate() } : {}) } : {}),
      ...(cfg.size?.cpus ? { cpus: cfg.size.cpus } : {}), ...(cfg.size?.memoryMb ? { memoryMb: cfg.size.memoryMb } : {}),
      ...(x.egress && cfg.egress ? { egress: { proxy: x.egress, url: cfg.egress.url } } : {}),
    });
    if (native?.wholeHome) {
      // which files a command read in the home is not observable: the audit says the whole home was there
      x.workers.onStart((task, name) => o.store.audit({ actor: 'dop', kind: 'worker.whole-home', data: { workspace: o.workspace, task, worker: name, home: native.home } }));
      x.summary.push(`workers: the whole home ${native.home} read-only in each (--whole-home); what agents get is in the Inbox and Health`);
    }
    if (native) { const v = native.folders.view(); if (v.dirs.length) x.summary.push(`workers: local folders ${v.dirs.map((d) => `${d.path} (${d.rw ? 'read-write' : 'read-only'})`).join(', ')}, as uid ${native.uid}${v.userns ? ', --userns=keep-id' : ''}`); }
    const sized = `${cfg.size?.cpus ?? 1} CPU, ${cfg.size?.memoryMb ?? 1024} MiB each${cfg.kubernetes ? `, asking ${cfg.size?.requests ? `${cfg.size.requests.cpu} / ${cfg.size.requests.memory}` : '100m / 128Mi'}` : ''}`;
    x.summary.push(cfg.kubernetes
      ? `workers: pods of ${cfg.toolbox} in namespace ${cfg.kubernetes.namespace} (its NetworkPolicy: the egress proxy only), ${sized}`
      : `workers: ${cfg.toolbox} on network ${cfg.network}, through ${cfg.docker}, ${sized}`);
  } else if (isNative()) x.summary.push(`workers: none: ${core.nativeRuntime()?.sandbox.why ?? 'no container engine'} (a native dop never runs commands on this host)`);
  else x.summary.push('workers: none: commands run on this host, with no credentials, and not at all once core holds any (dry-run and development only)');

  x.close = async () => { await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r())))); };
  return x;
}
