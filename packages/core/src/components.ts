/**
 * The components of dop and their contract (SPEC §5.22, the table of §5.22.7). Every part that attaches to the core is
 * registered here with an answer for each row of the contract, and where in the code that answer lives. The contract
 * test (packages/cli/test/components-contract.test.ts) checks that every registered component answers every row, that
 * the evidence is really in the files named, that every route and token role of the internal API belongs to a
 * registered component, and that `GET /api/health` shows each of them. A new component is registered here before it
 * is merged; a gap is written down as a gap, with its size, never left out.
 */

/** The rows of §5.22.7, in its order. */
export const CONTRACT_ROWS = ['identity', 'reads', 'writes', 'failSafe', 'scaling', 'limits', 'health', 'stop'] as const;
export type ContractRow = (typeof CONTRACT_ROWS)[number];

export const CONTRACT_ROW_TITLE: Record<ContractRow, string> = {
  identity: 'Identity and token', reads: 'What it reads', writes: 'What it writes', failSafe: 'How it fails safe',
  scaling: 'Scaling', limits: 'Budget and limits', health: 'Health', stop: 'Stopping it',
};

export interface ContractAnswer {
  /** meets: built as the row says; gap: not (yet), with its size; n/a: the row has nothing to ask of this part. */
  status: 'meets' | 'gap' | 'n/a';
  /** How this component answers the row, in one or two sentences. */
  how: string;
  /** Evidence: `<file from the repository root>: <text found in it>`. The contract test reads each one. */
  where: string[];
  /** A gap's size: S (a day or less), M (a few days), L (a week or more). */
  size?: 'S' | 'M' | 'L';
}

export interface ComponentContract {
  id: string;
  name: string;
  /** Its section of the SPEC. */
  section: string;
  /** The token roles it signs in to the internal API with (empty: it does not use the internal API). */
  roles: string[];
  /** The paths of `/api/internal/…` it calls. */
  internal: string[];
  rows: Record<ContractRow, ContractAnswer>;
}

const POLLER_COMMON = (g: 'intakes' | 'sources' | 'checks'): Omit<ComponentContract, 'id' | 'name' | 'rows'> & { rows: Omit<Record<ContractRow, ContractAnswer>, 'reads'> } => ({
  section: '§5.22.2',
  roles: ['pollers', `group:${g}`],
  internal: ['/api/internal/pollers/beat', '/api/internal/pollers/push'],
  rows: {
    identity: {
      status: 'meets',
      how: `Its own poller token with the roles pollers and group:${g} (DOP_POLLER_TOKENS_DIR, one file per deployment), checked on every call; a person's token does not open the internal API. Its own service account and NetworkPolicy. A token for every group is never the default: add-poller asks for --groups (or --all-groups by name), compose and the Kubernetes kit make one file per part; the shared DOP_POLLER_TOKEN_FILE (a laptop) still works, and Health, the start of serve and dop doctor say so, doctor with the commands that move to one token per part.`,
      where: ['packages/cli/src/serve.ts: export const GROUP_TOKENS', 'packages/cli/src/serve.ts: name the group this token runs', 'packages/cli/src/doctor.ts: export function pollerTokenChecks', 'compose.pollers.yaml: DOP_POLLER_TOKENS_DIR: /op/pollers', 'packages/core/src/api.ts: private pollerToken(req', 'packages/core/src/poller-hub.ts: may not run', `kubernetes/pollers/pollers.yaml: name: dop-pollers-${g}, namespace: hypersurgery }`],
    },
    writes: {
      status: 'meets',
      how: 'Nothing outside the core: each result is a push with a once key, accepted only for what this pod runs now, checked and capped by the core (tickets and comments 5 000, objects 20 000). Exception, off by default: with DOP_POLLERS_CLUSTER=on a Node poller pod keeps a lease and an effect-once mark in the store cluster (never a record).',
      where: ['packages/core/src/poller-hub.ts: hasSeen(\'poller-push\'', 'packages/core/src/poller-hub.ts: at most 5000 in one push', 'packages/core/src/poller-runner.ts: DOP_POLLERS_CLUSTER=on'],
    },
    failSafe: {
      status: 'meets',
      how: 'A refused token (401, 403) ends the process (Node and Go); errors are redacted in the pod with the secrets of its assignment and again in the core; a pod silent for 3 heartbeats loses its assignment and the core runs the group itself, logged and audited (pollers.fallback).',
      where: ['packages/core/src/poller-runner.ts: e instanceof Refused && (e.status === 401 || e.status === 403)', 'pollers/internal/poller/runner.go: rf.Status == 401 || rf.Status == 403', 'packages/core/src/poller-hub.ts: kind: p ? \'pollers.external\' : \'pollers.fallback\'', 'packages/core/src/poller-hub.ts: this.o.redact ? this.o.redact(e) : e'],
    },
    scaling: {
      status: 'meets',
      how: 'One live pod per group: the core hands each poller to one pod (a pod started with --only first, then the oldest); the waits are handed to one checks pod for three heartbeats.',
      where: ['packages/core/src/poller-hub.ts: a pod started for this one (--only) first, then the oldest', 'kubernetes/pollers/pollers.yaml: replicas: 1'],
    },
    limits: {
      status: 'meets',
      how: 'Requests and limits in the manifests (Node 192 to 384 MiB, Go 64 MiB); the core caps every push; no model is called; egress direct with a NetworkPolicy per group, or through the core\'s egress proxy with a per-heartbeat allow-list.',
      where: ['kubernetes/pollers/pollers.yaml: limits: { cpu: 500m, memory: 384Mi }', 'kubernetes/pollers-go/go-intakes.yaml: memory: 64Mi', 'packages/core/src/poller-hub.ts: private grant(pod'],
    },
    health: {
      status: 'meets',
      how: 'Its heartbeat (pod, version, last beat, live or silent) on the Pollers page and in GET /api/health (components); the Node poller sends node-<version>, the Go pollers go-<version>; dop doctor says who runs each group and since when.',
      where: ['packages/core/src/poller-hub.ts: podList(): PodState[]', 'packages/cli/src/pollers.ts: version: nodeVersion(c.buildInfo().version), log', 'pollers/cmd/dop-pollers/main.go: Version: "go-" + poller.Version', 'packages/core/src/components.ts: export function componentsHealth', 'packages/cli/src/doctor.ts: no poller pod has said hello yet'],
    },
    stop: {
      status: 'meets',
      how: 'Scale it to 0: after 3 missed heartbeats the core runs the group itself. A poller can be turned off per row in What dop reads; the kill switch stops what a result would start.',
      where: ['packages/core/src/poller-hub.ts: core runs them itself', 'packages/core/src/pollers.ts: On or off, and why (off in Settings'],
    },
  },
});

export const COMPONENTS: ComponentContract[] = [
  {
    id: 'core', name: 'The core (dop-core)', section: '§5.22.1', roles: [], internal: [],
    rows: {
      identity: { status: 'n/a', how: 'The core issues and checks the tokens of every other part. Its own sign-in to the store cluster is a client token and a client certificate of its own (DOP_STORE_CLUSTER_TOKEN_FILE, DOP_STORE_CLUSTER_TLS_DIR).', where: ['packages/cli/src/serve.ts: DOP_POLLER_TOKENS_DIR'] },
      reads: { status: 'meets', how: 'Everything a decision needs, through the connections and the credential broker; the sign-ins of the components\' assignments come from it.', where: ['packages/core/src/poller-hub.ts: the sign-in of exactly those'] },
      writes: { status: 'meets', how: 'The only writer of a profile\'s state: the writer lease, every write fenced by it; a second core opens read only.', where: ['docs/SPEC.md: This is the **writer role**'] },
      failSafe: { status: 'meets', how: 'The store away: writes fail closed (503), reads go on from the caches; a lost lease stops writing at once.', where: ['docs/SPEC.md: **Fail closed.** The store away'] },
      scaling: { status: 'meets', how: 'One replica, strategy Recreate: never two writers.', where: ['kubernetes/base/core.yaml: strategy: { type: Recreate }'] },
      limits: { status: 'meets', how: 'Requests and limits in its manifest; every model call within Spend (usdPerDay, the profile budget) and the kill switch.', where: ['kubernetes/base/core.yaml: limits: { cpu: "1", memory: 768Mi }'] },
      health: { status: 'meets', how: 'GET /api/session for the probes; GET /api/health for the parts (components: pollers, receivers, workers, remote pool, cluster agents, store; the kill switch); dop doctor for the install.', where: ['kubernetes/base/core.yaml: readinessProbe: { httpGet: { path: /api/session', 'packages/core/src/components.ts: export function componentsHealth'] },
      stop: { status: 'meets', how: 'The kill switch stops every running step and starts nothing new; scaled to 0 nothing runs (the components wait or end).', where: ['packages/core/src/api.ts: The kill switch on'] },
    },
  },
  ...(['intakes', 'sources', 'checks'] as const).map((g): ComponentContract => {
    const c = POLLER_COMMON(g);
    const reads: Record<typeof g, ContractAnswer> = {
      intakes: { status: 'meets', how: 'Only the intakes of its assignment (Gitea, Jira, Linear tickets and the comments the core asks for), with the sign-in of exactly those, in memory for that assignment; read only (its tracker has nothing to write with).', where: ['packages/core/src/poller-runner.ts: read only: a pod never comments on a ticket'] },
      sources: { status: 'meets', how: 'Only the sources of its assignment: the Alertmanagers it pulls and the operators\' objects, with a read-only ClusterRole of its own service account.', where: ['packages/core/src/poller-runner.ts: listOperator(kube, x.kube'] },
      checks: { status: 'meets', how: 'Only the waits that are due, each with the sign-in of its own service; one look each, the core keeps the state, deadlines and backoff.', where: ['packages/core/src/poller-runner.ts: One look at a wait, with the sign-in of its own service only'] },
    };
    return { id: `pollers-${g}`, name: `Pollers: ${g}`, ...c, rows: { ...c.rows, reads: reads[g] } };
  }),
  {
    id: 'receiver', name: 'The receiver (webhooks)', section: '§5.22.3', roles: ['receiver'], internal: ['/api/internal/receiver/sources/<name>/alertmanager', '/api/internal/receiver/sources/<name>/datadog', '/api/internal/receiver/sources/<name>/jira', '/api/internal/receiver/beat'],
    rows: {
      identity: { status: 'meets', how: 'Its own token with the role receiver only (it can forward webhooks and say it is there, nothing else); the source\'s own token comes beside it and the core checks it as on its own path. Its own service account (no API token mounted) and NetworkPolicy.', where: ['packages/cli/src/serve.ts: receiver: [\'receiver\']', 'packages/core/src/api.ts: may not forward webhooks', 'kubernetes/pollers/pollers.yaml: metadata: { name: dop-receiver, namespace: hypersurgery }'] },
      reads: { status: 'n/a', how: 'It reads nothing: it takes the webhooks sent to it.', where: [] },
      writes: { status: 'meets', how: 'Nothing outside the core: it forwards each webhook to the internal API. In place of a once key the core takes a webhook by the alerts\' fingerprints, so the same webhook through two replicas is one alert.', where: ['packages/core/src/receiver.ts: /api/internal/receiver/sources/'] },
      failSafe: { status: 'meets', how: 'The core refusing its own token ends the process (exit 1) and fails its readiness; the sender sees a plain 502, never the core\'s reason. A core that does not answer is a 502 for that webhook; the sender retries.', where: ['packages/core/src/receiver.ts: the receiver stops', 'packages/cli/src/pollers.ts: return refused ? 1 : 0'] },
      scaling: { status: 'meets', how: 'Stateless: any number of replicas (two, spread over nodes), dedup in the core.', where: ['kubernetes/pollers/pollers.yaml: replicas: 2'] },
      limits: { status: 'meets', how: 'A token bucket per source and one for all (429 with Retry-After), bodies over 1 MiB refused, slow senders cut off; requests and limits in its manifest; no model.', where: ['packages/core/src/receiver.ts: RECEIVER_DEFAULTS', 'packages/core/src/receiver.ts: server.headersTimeout = 10_000'] },
      health: { status: 'meets', how: 'Readiness GET /healthz; a heartbeat every 15 s with its version (node-<version>), so GET /api/health (components) and the Pollers page (Receiver replicas, beside the poller pods) list each replica, its version, live or silent.', where: ['packages/core/src/receiver.ts: export class ReceiverSeen', 'packages/cli/src/pollers.ts: core, token, pod, version: nodeVersion(', 'packages/cli/ui/connections.js: function receiversPart(health, pl)', 'kubernetes/pollers/pollers.yaml: readinessProbe: { httpGet: { path: /healthz, port: 8772 }'] },
      stop: { status: 'meets', how: 'Scale it to 0: webhooks are refused at the receiver\'s address and the Alertmanagers retry; nothing is lost in dop, because the receiver holds nothing. The kill switch stops what an alert would start.', where: ['kubernetes/pollers/pollers.yaml: stateless: two replicas behind one Service'] },
    },
  },
  {
    id: 'workers', name: 'Workers and the toolbox image', section: '§5.22.4', roles: [], internal: [],
    rows: {
      identity: { status: 'meets', how: 'No token to the core\'s API at all: the core drives a worker. It holds only the credentials the broker minted for the step and a per-task egress proxy token; no service account token.', where: ['packages/core/src/pods.ts: automountServiceAccountToken: false', 'packages/core/src/worker.ts: a container left from before a crash is not reused'] },
      reads: { status: 'meets', how: 'Only the hosts its ToolServers name, through the core\'s egress proxy.', where: ['packages/core/src/egress.ts: grant('] },
      writes: { status: 'meets', how: 'Nothing but the output of its commands, which the core reads, redacts and records: no state, no store.', where: ['docs/SPEC.md: no state, no store, no network but the egress network'] },
      failSafe: { status: 'meets', how: 'Removed when the task ends, blocks or is stopped; what a crash left is removed when the core starts; a step past its deadline is killed.', where: ['packages/core/src/worker.ts: on core start for any container left from a crash', 'packages/core/src/pods.ts: activeDeadlineSeconds'] },
      scaling: { status: 'meets', how: 'One worker per active task, at most --wip at a time.', where: ['packages/core/src/api.ts: wip: this.o.wip ?? null'] },
      limits: { status: 'meets', how: 'CPU, memory and pid limits per worker (default 1 CPU, 1024 MiB, 256 pids), requests in Kubernetes; no model in the worker (the agent loop stays in the core).', where: ['packages/core/src/worker.ts: pidsLimit: this.o.pids ?? 256', 'packages/core/src/pods.ts: resources: { requests:'] },
      health: { status: 'meets', how: 'Fleet → Workers (GET /api/workers); the number running in GET /api/health (components).', where: ['packages/core/src/api.ts: if (p === \'/api/workers\')', 'packages/core/src/components.ts: export function componentsHealth'] },
      stop: { status: 'meets', how: 'Stop the task or turn the kill switch on: the step stops and the worker is removed. Without DOP_WORKERS dop plans only.', where: ['packages/core/src/worker.ts: ends, is stopped or fails'] },
    },
  },
  {
    id: 'remote-pool', name: 'The remote pool (workers link)', section: '§5.22.4', roles: [], internal: [],
    rows: {
      identity: { status: 'meets', how: 'The core reaches the pool with the pool\'s own kubeconfig (DOP_REMOTE_WORKERS); Settings → Infrastructure → Workers reads its cards with a read-only token.', where: ['packages/core/src/placement.ts: export interface RemotePool'] },
      reads: { status: 'meets', how: 'The pool\'s capacity flag and its pods, nothing else.', where: ['packages/core/src/placement.ts: export function capacityFlag'] },
      writes: { status: 'meets', how: 'Task pods in its own namespace only; their egress goes back to the core\'s proxy only.', where: ['packages/core/src/placement.ts: egressUrl(id: string)'] },
      failSafe: { status: 'meets', how: 'Work never waits for it: a pool that failed is left alone for 2 minutes, a pod that does not start is moved back to the local pool, and only while dop-capacity says it accepts.', where: ['packages/core/src/placement.ts: After a remote pool fails a create or start, leave it alone this long'] },
      scaling: { status: 'meets', how: 'At most --remote-max workers there.', where: ['packages/core/src/placement.ts: export async function poolStatus'] },
      limits: { status: 'meets', how: 'The same limits as every worker, plus the pool\'s maximum.', where: ['packages/core/src/placement.ts: max: number'] },
      health: { status: 'meets', how: 'The pool\'s cards on Fleet → Workers; whether one is set up in GET /api/health (components).', where: ['packages/core/src/api.ts: Remote worker pools (placement.ts)'] },
      stop: { status: 'meets', how: 'Set its capacity flag to refuse, or remove DOP_REMOTE_WORKERS: new work runs in the local pool.', where: ['packages/core/src/placement.ts: capacityFlag'] },
    },
  },
  {
    id: 'cluster-agent', name: 'The DOP Cluster Agent', section: '§5.22.4, §5.10.16', roles: [], internal: [],
    rows: {
      identity: { status: 'meets', how: 'An Ed25519 identity of its own per cluster, and a session key for 24 h; every call signed, time-boxed and with a nonce once. It calls its own path (/api/cluster-agent/v1/…, from another cluster, on the public address), not /api/internal. A read-only ClusterRole, its own service account and a NetworkPolicy that lets nothing in.', where: ['packages/core/src/cluster-hub.ts: an agent call is signed', 'packages/core/src/cluster-hub.ts: dop-cluster-agent-no-ingress'] },
      reads: { status: 'meets', how: 'Only the kinds on the allow-list, checked by the agent and again by the core; never Secrets or service accounts.', where: ['packages/core/src/cluster-hub.ts: are never read by the cluster agent', 'cluster-agent/internal/agent/allow.go: secrets'] },
      writes: { status: 'meets', how: 'It writes nothing in its cluster and only reports to the core (capped: 8 MiB a call, 300 events). The core keeps the clusters and the last picture of each in the profile\'s store (schema 29): every change of the list is one store write with its audit row, fenced by the writer lease, in the store\'s backups and history. The files of builds before (clusters.json, clusters/<name>.json) are taken in once by the writer and kept as *.imported-<date>.', where: ['packages/core/src/cluster-hub.ts: this.o.store.putCluster(this.o.workspace', 'packages/core/src/cluster-hub.ts: private importFiles()', 'packages/state/src/record-schema.ts: name: \'clusters\', pk: [\'workspace\', \'id\']', 'packages/core/src/api.ts: const max = 8 * 1024 * 1024;'] },
      failSafe: { status: 'meets', how: 'Errors are redacted in the agent; silent for 3 minutes it is shown silent and its queries are refused with the reason; removed in dop it idles. An identity the core refuses for good (an unknown cluster, an identity key that does not verify on hello) is answered 403 with code refused, and the agent (0.1.2 and later) ends with exit 1; a clock off by 5 minutes, a nonce twice or a session key the core forgot stay 401 and are retried with backoff.', where: ['cluster-agent/internal/agent/redact.go: func', 'packages/core/src/cluster-hub.ts: CLUSTER_SILENT_MS', 'packages/core/src/cluster-hub.ts: export const CLUSTER_REFUSED', 'cluster-agent/internal/agent/link.go: type IdentityRefused struct', 'cluster-agent/cmd/dop-cluster-agent/main.go: os.Exit(1)', 'cluster-agent/internal/agent/run.go: again in %s'] },
      scaling: { status: 'meets', how: 'One per cluster: replicas 1, strategy Recreate.', where: ['packages/core/src/cluster-hub.ts: replicas: 1, strategy: { type: \'Recreate\' }'] },
      limits: { status: 'meets', how: 'Requests and limits in its manifest; a query waits at most 20 s; no model.', where: ['packages/core/src/cluster-hub.ts: limits: { cpu: \'200m\', memory: \'256Mi\' }', 'packages/core/src/cluster-hub.ts: CLUSTER_QUERY_MS = 20_000'] },
      health: { status: 'meets', how: 'Its card on Fleet (waiting, connected, silent); a liveness probe of its own (dop-cluster-agent health); the clusters by state in GET /api/health (components).', where: ['cluster-agent/cmd/dop-cluster-agent/main.go: case "health":', 'packages/core/src/components.ts: export function componentsHealth'] },
      stop: { status: 'meets', how: 'Remove the cluster in dop: the agent is answered 410 and idles; or delete its namespace.', where: ['packages/core/src/cluster-hub.ts: this cluster was removed in dop'] },
    },
  },
  {
    id: 'knowledge-worker', name: 'The knowledge worker', section: '§5.22.8', roles: ['knowledge'], internal: ['/api/internal/knowledge/beat', '/api/internal/knowledge/push'],
    rows: {
      identity: { status: 'meets', how: 'Inline (the default) it is the core. External: its own token with the role knowledge only (add-poller <name> --knowledge, DOP_KNOWLEDGE_TOKEN_FILE, or the file knowledge-worker of DOP_POLLER_TOKENS_DIR), which opens its two internal routes and nothing else; a poller token cannot beat as it. Its own service account (no API token mounted) and NetworkPolicy.', where: ["packages/cli/src/serve.ts: 'knowledge-worker': ['knowledge']", "packages/core/src/api.ts: is not a knowledge worker's (add-poller <name> --knowledge)", 'kubernetes/knowledge-worker/knowledge-worker.yaml: automountServiceAccountToken: false'] },
      reads: { status: 'meets', how: 'Only what each item it was handed names (a pull request, a commit, a tag, a file), with the read sign-in of exactly those repositories, GET only, a redirect refused; a unit on a server is never looked at (only a person\'s Run check).', where: ["packages/core/src/knowledge-look.ts: method: 'GET', redirect: 'manual'", 'packages/core/src/knowledge-look.ts: the code host answered with a redirect'] },
      writes: { status: 'meets', how: 'Nothing but its push, with a once key, for an item leased to it and only the looks it was given; the core redacts, computes the score and writes it (source.score). It never writes a fact, a status or a link.', where: ["packages/core/src/knowledge-worker.ts: hasSeen('knowledge-push', key)", 'packages/core/src/knowledge-worker.ts: is not handed to process'] },
      failSafe: { status: 'meets', how: 'A refused token (401, 403) ends the process; errors are redacted in the process and in the core; silent for 3 heartbeats, the core does not score in its place: the items wait and nothing is added without a score (Health, dop doctor).', where: ['packages/core/src/knowledge-worker-runner.ts: e instanceof RunnerRefused && (e.status === 401 || e.status === 403)', 'packages/core/src/knowledge-worker.ts: nothing is added without a score'] },
      scaling: { status: 'meets', how: 'One live process takes the items (the oldest); a second one waits. Inline, ten items a minute from the core loop.', where: ['packages/core/src/knowledge-worker.ts: private runner(): Pod | undefined', 'kubernetes/knowledge-worker/knowledge-worker.yaml: replicas: 1'] },
      limits: { status: 'meets', how: 'No model; 300 scores a day (a person\'s Check all apart), 8 looks an item; requests and limits in its manifest.', where: ['packages/core/src/knowledge-worker.ts: export const PER_DAY = 300', 'kubernetes/knowledge-worker/knowledge-worker.yaml: limits: { cpu: 250m, memory: 192Mi }'] },
      health: { status: 'meets', how: 'Where it runs, its heartbeat, the queue and the day in GET /api/health (components, knowledgeWorker) and GET /api/knowledge/worker; Settings → Knowledge shows it; dop doctor says who scores.', where: ['packages/core/src/components.ts: knowledge worker: external', 'packages/cli/src/doctor.ts: no worker process has said hello yet'] },
      stop: { status: 'meets', how: 'A person\'s switch in Settings → Knowledge, the kill switch, or DOP_KNOWLEDGE_WORKER=off; external, scale it to 0. New items then wait under To review as before.', where: ['packages/core/src/knowledge-worker.ts: stopped in Settings → Knowledge', 'packages/core/src/knowledge-worker.ts: the kill switch is on'] },
    },
  },
  {
    id: 'store', name: 'The store (KurwaDB)', section: '§5.22.5', roles: [], internal: [],
    rows: {
      identity: { status: 'meets', how: 'Each client signs in with a client token and a client certificate of its own (mutual TLS). With DOP_POLLERS_CLUSTER=on (off by default) a poller pod uses DOP_STORE_CLUSTER_TOKEN_FILE too: give it a token of its own, not the core\'s.', where: ['packages/cli/src/pollers.ts: cfg.token'] },
      reads: { status: 'n/a', how: 'A store is read, it reads nothing.', where: [] },
      writes: { status: 'meets', how: 'It takes writes only from the holder of the writer lease (fenced); the engine never runs dop\'s rules.', where: ['docs/SPEC.md: The engine never runs dop\'s rules'] },
      failSafe: { status: 'meets', how: 'Away: writes fail closed (503, W0/W1 steps stop), reads go on from the writer\'s caches; on a cluster it starts only with a recent good backup.', where: ['docs/SPEC.md: starts only with a recent good backup of the cluster'] },
      scaling: { status: 'meets', how: 'A cluster of three replicas (Raft) or embedded in the profile\'s folder.', where: ['docs/SPEC.md: a cluster of three replicas, Raft'] },
      limits: { status: 'n/a', how: 'Its requests, limits and backup schedule are in its own chart, not in this repository.', where: [] },
      health: { status: 'meets', how: 'The store and its lease in GET /api/health (store), its tile on Settings → Operators and the KurwaDB page.', where: ['packages/core/src/api.ts: const storeHealth = this.o.store.storeHealth?.()'] },
      stop: { status: 'n/a', how: 'In the record mode there is no dop without it: stopping it stops every write (fail closed); the way back is the rollback of §5.7.5.', where: [] },
    },
  },
];

/** What `GET /api/health` shows of each component: one line, and whether it is there. */
export interface ComponentHealth { id: string; name: string; state: 'live' | 'silent' | 'inline' | 'off' | 'waiting' | 'idle'; line: string; parts?: unknown[] }

export interface ComponentsHealthInput {
  pollers?: { mode: 'inline' | 'external'; status(): { group: string; at: 'inline' | 'pod'; pod?: string; beat?: number; fallback: boolean; note?: string }[] | undefined; podList(): { pod: string; token: string; groups: string[]; at: number; silent: boolean; version?: string }[] };
  /** A poller token core takes opens every group (DOP_POLLER_TOKEN_FILE, or add-poller --all-groups): it is said. */
  sharedPollerToken?: boolean;
  receivers?: { list(): { pod: string; token: string; at: number; silent: boolean; version?: string }[] };
  workers?: { running: number; on: boolean; remote: boolean };
  clusters?: { state: string }[];
  store?: { mode?: string } & Record<string, unknown>;
  knowledge?: { mode: 'inline' | 'external' | 'off'; on: boolean; paused: string | null; silent: boolean; note: string | null; pod: { name: string; beat: number; version: string | null } | null; queue: number };
}

/** One line per registered component for `GET /api/health` (SPEC §5.22.7, Health). */
export function componentsHealth(i: ComponentsHealthInput): ComponentHealth[] {
  const name = (id: string) => COMPONENTS.find((c) => c.id === id)!.name;
  const at = (t: number) => `${new Date(t).toISOString().slice(11, 19)} UTC`;
  const out: ComponentHealth[] = [{ id: 'core', name: name('core'), state: 'live', line: 'serving' }];
  const status = i.pollers?.status();
  const pods = i.pollers?.podList() ?? [];
  for (const g of ['intakes', 'sources', 'checks']) {
    const id = `pollers-${g}`;
    const mine = pods.filter((p) => p.groups.includes(g)).map((p) => ({ pod: p.pod, at: p.at, silent: p.silent, ...(p.version ? { version: p.version } : {}) }));
    const shared = i.sharedPollerToken ? ' · a poller token opens every group (DOP_POLLER_TOKEN_FILE, or add-poller --all-groups): use one per group (DOP_POLLER_TOKENS_DIR; dop doctor prints the commands)' : '';
    if (!i.pollers || i.pollers.mode === 'inline' || !status) { out.push({ id, name: name(id), state: 'inline', line: 'core runs them itself (DOP_POLLERS=inline)' }); continue; }
    const s = status.find((x) => x.group === g);
    if (s?.at === 'pod') out.push({ id, name: name(id), state: 'live', line: `poller pod ${s.pod}, last heartbeat ${at(s.beat!)}${shared}`, parts: mine });
    else out.push({ id, name: name(id), state: mine.length ? 'silent' : 'waiting', line: `${s?.note ?? 'no poller pod'}${shared}`, parts: mine });
  }
  const rcv = i.receivers?.list() ?? [];
  const live = rcv.filter((r) => !r.silent);
  out.push({
    id: 'receiver', name: name('receiver'),
    state: live.length ? 'live' : rcv.length ? 'silent' : 'idle',
    line: live.length ? `${live.length} replica(s) live${rcv.length > live.length ? `, ${rcv.length - live.length} silent` : ''}` : rcv.length ? `every replica is silent (last heartbeat ${at(Math.max(...rcv.map((r) => r.at)))})` : 'no receiver has said hello (none runs, or webhooks come to core\'s own address)',
    parts: rcv.map((r) => ({ pod: r.pod, at: r.at, silent: r.silent, ...(r.version ? { version: r.version } : {}) })),
  });
  const w = i.workers;
  out.push({ id: 'workers', name: name('workers'), state: w?.on ? 'live' : 'off', line: w?.on ? `${w.running} running` : 'no workers: dop plans only (DOP_WORKERS not set)' });
  out.push({ id: 'remote-pool', name: name('remote-pool'), state: w?.remote ? 'live' : 'off', line: w?.remote ? 'set up: its cards on Fleet → Workers' : 'not set up (DOP_REMOTE_WORKERS)' });
  const cl = i.clusters;
  if (!cl) out.push({ id: 'cluster-agent', name: name('cluster-agent'), state: 'off', line: 'other clusters are not set up (DOP_CLUSTER_AGENTS=off)' });
  else {
    const by = (s: string) => cl.filter((c) => c.state === s).length;
    out.push({ id: 'cluster-agent', name: name('cluster-agent'), state: !cl.length ? 'idle' : by('silent') ? 'silent' : by('connected') ? 'live' : 'waiting',
      line: cl.length ? `${by('connected')} connected, ${by('silent')} silent, ${by('waiting')} waiting` : 'no other cluster' });
  }
  const k = i.knowledge;
  if (!k || k.mode === 'off') out.push({ id: 'knowledge-worker', name: name('knowledge-worker'), state: 'off', line: k ? 'off (DOP_KNOWLEDGE_WORKER=off): new items wait under To review' : 'not set up in this core' });
  else if (k.mode === 'inline') out.push({ id: 'knowledge-worker', name: name('knowledge-worker'), state: 'inline', line: `core scores itself (DOP_KNOWLEDGE_WORKER=inline) · ${k.queue} to score${k.paused ? ` · paused: ${k.paused}` : ''}` });
  else out.push({ id: 'knowledge-worker', name: name('knowledge-worker'), state: k.pod ? 'live' : 'silent', line: k.pod ? `knowledge worker: external, process ${k.pod.name}, last heartbeat ${at(k.pod.beat)} · ${k.queue} to score` : `knowledge worker: external, ${k.note ?? 'silent'}`, parts: k.pod ? [{ pod: k.pod.name, at: k.pod.beat, silent: false, ...(k.pod.version ? { version: k.pod.version } : {}) }] : [] });
  const sm = i.store?.mode ?? 'off';
  out.push({ id: 'store', name: name('store'), state: sm === 'off' ? 'off' : 'live', line: sm === 'off' ? 'not reported here' : `mode ${sm}: see store` });
  return out;
}
