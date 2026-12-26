import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEDUP_SETS, SESSION_EVENTS, seenKey } from '../src/store-mirror.js';
import { ClusterKv, PART_COLLS, clusterClientPath, clusterConfig, counterTargets, exportRows, openConfigStore, openWorkspaceState, rowsDigest, storeDigest, type SqliteStateStore, type StoreMirror } from '../src/index.js';
import { DatabaseSync } from 'node:sqlite';

// The store cluster for real: three kurwa-server processes on this machine (DOP_TEST_KURWA_SERVER: the binary) and
// the cluster client of the store module (cluster.js beside DOP_KURWA_ADDON). Skipped without them.
const BIN = process.env.DOP_TEST_KURWA_SERVER;
const ADDON = process.env.DOP_KURWA_ADDON;
const CLIENT = (() => { try { return !!ADDON && existsSync(clusterClientPath({ DOP_KURWA_ADDON: ADDON })); } catch { return false; } })();
const ON = !!BIN && !!ADDON && CLIENT;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise<number>((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const dir = () => mkdtempSync(join(tmpdir(), 'dop-clsrv-'));
const quiet = { shadowMs: 0, log: () => undefined };

interface Cl { addrs: string[]; http: string[]; procs: (ChildProcess | undefined)[]; root: string; start(i: number): void; kill(i: number): Promise<void>; leader(): Promise<number | null>; stop(): Promise<void> }

/** Three replicas; `seed`: ordinal 0's directory made by `cluster init --from` before the start. */
async function cluster(o: { seed?: string; extra?: string[] } = {}): Promise<Cl> {
  const root = dir();
  const ports: { client: number; peer: number; http: number }[] = [];
  for (let i = 0; i < 3; i++) ports.push({ client: await freePort(), peer: await freePort(), http: await freePort() });
  const peers = ports.map((p) => `127.0.0.1:${p.peer}`).join(',');
  if (o.seed) {
    const r = spawnSync(BIN!, ['cluster', 'init', '--from', o.seed, '--dir', join(root, 'r0')], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`cluster init: ${r.stderr}`);
  }
  const procs: (ChildProcess | undefined)[] = [];
  const start = (i: number) => {
    const p = ports[i]!;
    const args = ['--id', String(i), '--dir', join(root, `r${i}`), '--peers', peers, '--client', `127.0.0.1:${p.client}`, '--peer', `127.0.0.1:${p.peer}`, '--http', `127.0.0.1:${p.http}`, '--heartbeat-ms', '50', '--election-ms', '300-600', ...(o.extra ?? [])];
    const c = spawn(BIN!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    c.stderr!.on('data', (d) => process.env.KURWA_TEST_LOG && process.stderr.write(d));
    procs[i] = c;
  };
  for (let i = 2; i >= 0; i--) start(i);
  const status = async (i: number) => { try { return (await (await fetch(`http://127.0.0.1:${ports[i]!.http}/status`)).json()) as { status: { state: string; id: number; leader: number | null; voters: number[]; learners: number[] } }; } catch { return null; } };
  for (let t = 0; t < 300; t++) {
    const st = await Promise.all([0, 1, 2].map(status));
    if (st.every((s) => s && s.status.voters.length === 3 && s.status.learners.length === 0 && s.status.leader !== null)) break;
    await sleep(100);
  }
  return {
    addrs: ports.map((p) => `127.0.0.1:${p.client}`), http: ports.map((p) => `127.0.0.1:${p.http}`), procs, root, start,
    async kill(i) { const c = procs[i]; if (c && c.exitCode === null) { c.kill('SIGKILL'); await new Promise((r) => c.once('exit', r)); } procs[i] = undefined; },
    async leader() { for (let i = 0; i < 3; i++) { const s = await status(i); if (s?.status.state === 'Leader') return s.status.id; } return null; },
    async stop() {
      for (const c of procs) if (c && c.exitCode === null) c.kill('SIGTERM');
      await Promise.all(procs.map((c) => (c && c.exitCode === null ? new Promise((r) => c.once('exit', r)) : null)));
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const env = (cl: Cl, more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-cluster-dual', DOP_STORE_DUAL: 'spend,audit,dedup', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_CLUSTER_STATUS_MS: '500', ...more });
const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
type H = { open: boolean; backend: string; error?: string; backlog: number; shadow: { compared: number; diffs: number }; reads: { store: number; fallbacks: number; fallbackWhy?: Record<string, number> }; cluster: { paused?: { why: string }; pauses: number; resumes: number; reachable: number; leader: number | null; voters: number[]; replicas: { lag: number | null }[]; lease: { held: boolean } } };
const health = (s: SqliteStateStore) => s.storeHealth() as unknown as H;
/** Ticks the mirror until it is open again (the cluster elected a leader and the mirror resumed). */
async function untilOpen(s: SqliteStateStore, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { mirrorOf(s).tick(); if (health(s).open) return; await sleep(200); }
  throw new Error(`still not open: ${JSON.stringify(health(s).cluster?.paused ?? health(s).error)}`);
}

describe.skipIf(!ON)('the store cluster for real (three kurwa-server processes)', () => {
  it('copies into the profile\'s namespace, follows, compares and shows the replicas', async () => {
    const cl = await cluster();
    const d = dir();
    try {
      const plain = openWorkspaceState(d, 'hs', { env: {} });
      for (let i = 0; i < 200; i++) { plain.audit({ actor: 'anna', kind: 'api.call', data: { i } }); plain.addSpend(`T-${i % 5}`, 0.01); plain.markSeen('poller-push', `k${i}`); }
      plain.close();
      const s = openWorkspaceState(d, 'hs', { env: env(cl), resumeMs: 200, ...quiet });
      expect(s.migrations.map((m) => [m.part, m.result, m.ok, m.problems])).toEqual([['spend', 'copied', true, []], ['audit', 'copied', true, []], ['dedup', 'copied', true, []]]);
      for (let i = 0; i < 20; i++) { s.audit({ actor: 'core', kind: 'mcp.call', data: { i } }); s.auditTail(10); s.addSpend('T-1', 0.02); s.spent('T-1'); }
      await sleep(1200);
      const h = health(s);
      expect(h).toMatchObject({ open: true, backend: 'cluster', backlog: 0, cluster: { reachable: 3, voters: [0, 1, 2], lease: { held: true } } });
      expect(h.cluster.leader).not.toBeNull();
      expect(h.cluster.replicas).toHaveLength(3);
      expect(h.shadow.diffs).toBe(0);
      expect(h.shadow.compared).toBeGreaterThan(10);
      // names carry the profile: another profile on the same cluster does not see them
      const raw = new ClusterKv(clusterConfig(env(cl)), { namespace: '', clientJs: clusterClientPath(env(cl)), fenced: false });
      expect(raw.chainLast('hs.audit').seq).toBe(s.verifyAudit().rows);
      expect(raw.chainLast('audit').seq).toBe(0);
      raw.close();
      s.close();
      // the next start only verifies
      const again = openWorkspaceState(d, 'hs', { env: env(cl), ...quiet });
      expect(again.migrations.map((m) => [m.part, m.result, m.ok])).toEqual([['spend', 'already', true], ['audit', 'already', true], ['dedup', 'already', true]]);
      again.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); }
  }, 60_000);

  it('the leader killed during the double write: SQLite answers meanwhile (fallbacks counted), no compare is lost or differs, the mirror catches up', async () => {
    const cl = await cluster();
    const d = dir();
    try {
      const s = openWorkspaceState(d, 'hs', { env: env(cl, { DOP_STORE_READ: 'spend,audit', DOP_STORE_READ_WAIT_HOURS: '0', DOP_STORE_CLUSTER_TIMEOUT_MS: '1000' }), resumeMs: 200, ...quiet });
      for (let i = 0; i < 20; i++) s.audit({ actor: 'anna', kind: 'api.call', data: { i } });
      expect(health(s).open).toBe(true);
      const leader = await cl.leader();
      expect(leader).not.toBeNull();
      let writes = 0;
      const kill = cl.kill(leader!);
      // the writes go on while the cluster elects a new leader; none throws, every read answers
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        s.audit({ actor: 'core', kind: 'mcp.call', data: { writes } });
        s.addSpend('T-7', 0.25);
        writes++;
        expect(s.spent('T-7').task).toBeCloseTo(0.25 * writes, 6);
        expect(s.auditTail(1)[0]!.seq).toBe(s.verifyAudit().rows);
        await sleep(20);
      }
      await kill;
      const mid = health(s);
      // the reads the store answered went to SQLite while it was away, and were counted
      const why = (s.storeMetrics('24h') as unknown as { reads: { reasons: Record<string, number> } }).reads.reasons;
      if (mid.cluster.pauses > 0) {
        expect(mid.reads.fallbacks).toBeGreaterThan(0);
        expect(why['cluster unavailable']).toBeGreaterThan(0);
      }
      // nothing else sent a read back: no difference, no store error
      expect(why.difference ?? 0).toBe(0);
      expect(why['store error'] ?? 0).toBe(0);
      await untilOpen(s);
      for (let i = 0; i < 10; i++) { s.auditTail(5); s.spent('T-7'); await sleep(5); }
      const h = health(s);
      expect(h).toMatchObject({ open: true, backlog: 0 });
      expect(h.cluster.resumes).toBe(h.cluster.pauses);
      expect(h.shadow.diffs).toBe(0);
      const rows = s.verifyAudit().rows;
      expect(mirrorOf(s).kv.chainLast('audit').seq).toBe(rows);
      expect(mirrorOf(s).kv.chainVerify('audit')).toMatchObject({ ok: true, rows });
      expect(mirrorOf(s).counter('spend:task:T-7')).toBe(Math.round(0.25 * writes * 1_000_000));
      for (const p of ['spend', 'audit', 'dedup'] as const) expect(mirrorOf(s).check(p)).toMatchObject({ ok: true, problems: [] });
      // the killed replica comes back and catches up
      cl.start(leader!);
      await sleep(2500);
      const back = health(s).cluster;
      expect(back.reachable).toBe(3);

      // the quorum lost (two replicas down): a certain pause; every write and read goes on with SQLite, counted
      const lead = (await cl.leader())!;
      const others = [0, 1, 2].filter((i) => i !== lead);
      await Promise.all(others.map((i) => cl.kill(i)));
      const before = health(s).cluster.pauses;
      const fb0 = health(s).reads.fallbacks;
      for (let i = 0; i < 15; i++) { s.audit({ actor: 'core', kind: 'mcp.call', data: { quorum: i } }); s.addSpend('T-7', 0.25); writes++; s.spent('T-7'); s.auditTail(2); }
      const lost = health(s);
      expect(lost.open).toBe(false);
      expect(lost.cluster.pauses).toBe(before + 1);
      expect(lost.reads.fallbacks).toBeGreaterThan(fb0 + 10);
      expect(s.spent('T-7').task).toBeCloseTo(0.25 * writes, 6);
      for (const i of others) cl.start(i);
      await untilOpen(s, 30_000);
      for (let i = 0; i < 5; i++) { s.auditTail(5); s.spent('T-7'); }
      const end2 = health(s);
      expect(end2).toMatchObject({ open: true, backlog: 0 });
      expect(end2.cluster.resumes).toBe(end2.cluster.pauses);
      expect(end2.shadow.diffs).toBe(0);
      expect(mirrorOf(s).kv.chainLast('audit').seq).toBe(s.verifyAudit().rows);
      expect(mirrorOf(s).counter('spend:task:T-7')).toBe(Math.round(0.25 * writes * 1_000_000));
      for (const p of ['spend', 'audit', 'dedup'] as const) expect(mirrorOf(s).check(p)).toMatchObject({ ok: true, problems: [] });
      s.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); }
  }, 90_000);

  it('rows and config over the cluster: every table in the profile\'s names, the leader killed while writing, nothing lost, the files made again equal', async () => {
    const cl = await cluster();
    const d = dir();
    const e = env(cl, { DOP_STORE_DUAL: 'audit,rows,config', DOP_STORE_CLUSTER_TIMEOUT_MS: '1000' });
    const prev = { ...process.env };
    Object.assign(process.env, e);
    try {
      const s = openWorkspaceState(d, 'hs', { env: e, resumeMs: 200, ...quiet });
      const cfg = openConfigStore(d, 'hs');
      cfg.setMeta('first', '1');
      const rms = mirrorOf(s).rowsMirrors();
      expect(rms.map((r) => r.part).sort()).toEqual(['config', 'rows']);
      // config.db opened after core started: copied when it was opened
      expect(s.rowMigrations.map((m) => [m.part, m.result, m.ok])).toEqual([['rows', 'copied', true]]);
      expect(rms.find((r) => r.part === 'config')!.health()).toMatchObject({ open: true, verify: { ok: true } });
      const leader = await cl.leader();
      const kill = cl.kill(leader!);
      let writes = 0;
      const t0 = Date.now();
      // the writes go on while the cluster elects a new leader: SQLite is the record, none throws
      while (Date.now() - t0 < 3000) {
        s.upsertTask({ key: `T-${writes}`, workspace: 'acme', title: `t ${writes}`, state: 'New' });
        s.markSeen('poller-push', `w${writes}`);
        s.audit({ actor: 'core', kind: 'mcp.call', data: { writes } });
        if (writes % 5 === 0) cfg.batch(() => cfg.setMeta(`k${writes}`, String(writes)));
        writes++;
        await sleep(15);
      }
      await kill;
      await untilOpen(s);
      for (let i = 0; i < 50 && rms.some((r) => r.backlog() > 0 || !r.health().open); i++) { mirrorOf(s).tick(); await sleep(250); }
      for (const r of rms) expect(r.verifyAll()).toMatchObject({ ok: true, problems: [] });
      expect(rms.every((r) => r.backlog() === 0)).toBe(true);
      // the names carry the profile
      const raw = new ClusterKv(clusterConfig(e), { namespace: '', clientJs: clusterClientPath(e), fenced: false });
      expect(raw.count('hs.row.t.tasks')).toBe(writes);
      expect(raw.count('row.t.tasks')).toBe(0);
      raw.close();
      // made again from the cluster alone: the same rows, row by row
      const kv = mirrorOf(s).kv;
      await exportRows(kv, 'row', join(d, 'state.export.db'));
      await exportRows(kv, 'cfg', join(d, 'config.export.db'));
      const a = new DatabaseSync(join(d, 'state.export.db'));
      const b = new DatabaseSync(join(d, 'config.export.db'));
      expect(rowsDigest(a)).toEqual(rowsDigest(s.db));
      expect(rowsDigest(b)).toEqual(rowsDigest(cfg.db));
      a.close(); b.close();
      process.stdout.write(`ROWS-CLUSTER writes=${writes} pauses=${health(s).cluster.pauses}\n`);
      cfg.close();
      s.close();
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
      Object.assign(process.env, prev);
      await cl.stop(); rmSync(d, { recursive: true, force: true });
    }
  }, 120_000);

  it('a second core on the same profile does not write: the first holds the writer lease', async () => {
    const cl = await cluster();
    const d = dir();
    try {
      const a = openWorkspaceState(d, 'hs', { env: env(cl), ...quiet });
      a.audit({ actor: 'anna', kind: 'api.call', data: {} });
      const b = openWorkspaceState(d, 'hs', { env: env(cl), ...quiet });
      b.audit({ actor: 'anna', kind: 'api.call', data: { b: 1 } });
      expect(health(b).open).toBe(false);
      expect(health(b).cluster.paused?.why).toMatch(/another dop process writes/);
      expect(health(a).open).toBe(true);
      // the first applies the second's row through the outbox
      mirrorOf(a).tick();
      expect(mirrorOf(a).kv.chainLast('audit').seq).toBe(a.verifyAudit().rows);
      b.close();
      a.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); }
  }, 60_000);

  it('the seed: a cluster made from a copy of the embedded store has the same digest, and the file finds it copied', async () => {
    const d = dir();
    const prof = join(d, 'hs');
    // the embedded double write as it runs today, then a copy of its store with core stopped
    const emb = { DOP_STORE: 'kurwa-dual', DOP_STORE_DUAL: 'spend,audit,dedup', DOP_KURWA_ADDON: ADDON! };
    const s = openWorkspaceState(d, 'hs', { env: emb, ...quiet });
    for (let i = 0; i < 300; i++) { s.audit({ actor: 'anna', kind: 'api.call', data: { i } }); s.addSpend(`T-${i % 4}`, 0.03); s.markSeen('poller-push', `p${i}`); }
    s.close();
    const copy = join(d, 'copy');
    cpSync(join(prof, 'kurwa'), copy, { recursive: true });
    const cl = await cluster({ seed: copy });
    try {
      const parts = ['spend', 'audit', 'dedup'];
      const pick = (k: 'colls' | 'chains' | 'sets') => parts.flatMap((p) => PART_COLLS[p]?.[k] ?? []);
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(prof, 'state.db'), { readOnly: true });
      const counters = [...counterTargets(db).keys(), 'mirror:outbox:counters'];
      db.close();
      const spec = { colls: pick('colls'), chains: pick('chains'), sets: pick('sets'), counters, cache: parts.map((p) => `meta:migrated:${p}`) };
      const { loadKurwa } = await import('../src/index.js');
      const local = loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(copy, { durability: 'never' });
      const kv = new ClusterKv(clusterConfig(env(cl)), { namespace: '', clientJs: clusterClientPath(env(cl)), fenced: false });
      const a = storeDigest(local, spec), b = storeDigest(kv, spec);
      local.close();
      kv.close();
      expect(Object.keys(a).length).toBeGreaterThan(5);
      expect(b).toEqual(a);
      // core switched to the cluster with no prefix finds every part copied from this file: nothing copied again
      const c = openWorkspaceState(d, 'hs', { env: env(cl, { DOP_STORE_CLUSTER_NS: 'none' }), ...quiet });
      expect(c.migrations.map((m) => [m.part, m.result, m.ok, m.problems])).toEqual([['spend', 'already', true, []], ['audit', 'already', true, []], ['dedup', 'already', true, []]]);
      c.audit({ actor: 'core', kind: 'after', data: {} });
      expect(health(c).shadow.diffs).toBe(0);
      c.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); }
  }, 90_000);

  // ------------------------------------------------------------------ mutual TLS, client tokens, set scans, checkpoints
  /** Certificates as the chart's job makes them (`kurwa-server certs`), a token file and a checkpoint key file. */
  function secrets(): { root: string; server: string; client: string; other: string; tokens: string; keys: string; good: string } {
    const root = mkdtempSync(join(tmpdir(), 'dop-clsec-'));
    const r = spawnSync(BIN!, ['certs', '--release', 'kc', '--names', 'localhost,127.0.0.1', '--clients', 'dop-core,other', '--out', root], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`certs: ${r.stderr}`);
    const good = 'dop-core-token-0123456789abcdef';
    writeFileSync(join(root, 'tokens'), `dop-core ${good}\n`);
    writeFileSync(join(root, 'keys'), `k1 ${Buffer.alloc(32, 7).toString('base64')}\n`);
    return { root, server: join(root, 'kc-tls'), client: join(root, 'kc-client-dop-core'), other: join(root, 'kc-client-other'), tokens: join(root, 'tokens'), keys: join(root, 'keys'), good };
  }
  const secure = (x: ReturnType<typeof secrets>, version2 = true) => ['--tls-dir', x.server, '--tls-clients', 'dop-core', '--tls-peers', 'localhost', '--client-tokens', x.tokens, '--checkpoint-keys', x.keys, ...(version2 ? ['--auto-enable-version'] : [])];
  /** A worker's session: steps, commands, output, exits. */
  const work = (s: SqliteStateStore, task: string, n: number) => {
    s.appendSession({ task, workspace: 'hs', kind: 'worker', text: 'pod worker-1' });
    for (let i = 0; i < n; i++) {
      const step = `s${i % 3}`;
      const cmd = s.appendSession({ task, workspace: 'hs', kind: 'cmd', text: `kubectl get pods -n app-${i}`, step, data: { by: 'agent' } });
      s.appendSession({ task, workspace: 'hs', kind: 'out', text: `line ${i} `.repeat(20), step, stream: 'stdout', ref: cmd.seq });
      s.appendSession({ task, workspace: 'hs', kind: 'exit', text: '', step, ref: cmd.seq, data: { code: 0, ms: 10 + i } });
    }
  };
  type Chain = { first: number; last: number; checkpoints: number; lastCheckpoint?: { keyId: string }; signing: string; keyId?: string; held?: string; verify?: { ok: boolean } };
  const sessionsChain = (s: SqliteStateStore) => (s.storeHealth() as unknown as { sessionsChain?: Chain }).sessionsChain;

  it('over mutual TLS with a client token: copies every part (sessions too), verifies the key sets whole by scan, closes the sessions chain with the replicas\' key', async () => {
    const x = secrets();
    const cl = await cluster({ extra: secure(x) });
    const d = dir();
    try {
      writeFileSync(join(x.root, 'tok'), `${x.good}\n`);
      const plain = openWorkspaceState(d, 'hs', { env: {} });
      for (let i = 0; i < 300; i++) { plain.audit({ actor: 'anna', kind: 'api.call', data: { i } }); plain.addSpend(`T-${i % 5}`, 0.01); plain.markSeen('poller-push', `k${i}`); }
      work(plain, 'T-1', 6);
      plain.close();
      const e = env(cl, { DOP_STORE_DUAL: 'spend,audit,dedup,sessions', DOP_STORE_CLUSTER_TLS_DIR: x.client, DOP_STORE_CLUSTER_TOKEN_FILE: join(x.root, 'tok'), DOP_STORE_CLUSTER_CKPT_KEY_ID: 'k1', DOP_STORE_CHAIN_KEEP: '5' });
      // command version 2 is on once every voter reports it (the leader looks every 2 s)
      const probe = new ClusterKv(clusterConfig(e), { namespace: '', clientJs: clusterClientPath(e), fenced: false });
      for (let t = 0; t < 100 && (probe.raw('clusterStatus', [], 'stale:3600000') as { active_version?: number }).active_version !== 2; t++) await sleep(100);
      probe.close();
      const s = openWorkspaceState(d, 'hs', { env: e, resumeMs: 200, ...quiet });
      expect(s.migrations.map((m) => [m.part, m.result, m.ok, m.problems])).toEqual([['spend', 'copied', true, []], ['audit', 'copied', true, []], ['sessions', 'copied', true, []], ['dedup', 'copied', true, []]]);
      // the key sets were compared whole: count and digest of every entry, not a sample
      const dd = s.migrations.find((m) => m.part === 'dedup')!;
      expect(dd.counts.seen).toEqual({ sqlite: 300, store: 300 });
      expect(dd.hashes.seen!.store).toMatch(/^300 keys [0-9a-f]{32}$/);
      expect(dd.hashes.seen!.store).toBe(dd.hashes.seen!.sqlite);
      await sleep(1200);
      const h = health(s) as H & { cluster: { client?: { tls: boolean; token: boolean; checkpointKeyId?: string; features: string[] } } };
      expect(h).toMatchObject({ open: true, backend: 'cluster', backlog: 0, cluster: { reachable: 3, lease: { held: true }, client: { tls: true, token: true, checkpointKeyId: 'k1' } } });
      expect(h.cluster.client!.features).toEqual(['tls', 'token', 'setScan', 'setDrop', 'chainCheckpoint']);
      // the sessions part follows, laid out lean on the replicas; past 2 × keep the chain is closed by a checkpoint
      // the replicas sign with their key k1 (core holds none), and the replicas verify it
      work(s, 'T-2', 5);
      const m = mirrorOf(s);
      expect(m.kv.schema!(SESSION_EVENTS)).toMatchObject({ coldBodies: true, fieldIndex: false });
      expect(m.checkpointSessions()).toMatchObject({ ok: true, checkpoints: 1 });
      const c = sessionsChain(s)!;
      expect(c).toMatchObject({ checkpoints: 1, lastCheckpoint: { keyId: 'k1' }, signing: 'cluster', keyId: 'k1', verify: { ok: true } });
      expect(c.held).toBeUndefined();
      expect(c.last - c.first + 1).toBe(5);
      expect(m.check('sessions')).toMatchObject({ ok: true, problems: [] });
      expect(s.sessionEvents('T-2').length).toBeGreaterThan(10);
      // a key set that is not the file's is found by the whole scan: one key more, then the same count with another key
      const raw = new ClusterKv(clusterConfig(e), { namespace: '', clientJs: clusterClientPath(e), fenced: false });
      raw.setPut!(`hs.${DEDUP_SETS.seen}`, [{ key: seenKey('poller-push', 'extra'), at: 1, exp: 0 }]);
      expect(m.check('dedup').problems).toEqual(expect.arrayContaining(['seen: 300 in SQLite, 301 in the store', 'seen: the contents differ']));
      raw.setDel!(`hs.${DEDUP_SETS.seen}`, [seenKey('poller-push', 'k7')]);
      expect(m.check('dedup').problems).toEqual(['seen: the contents differ']);
      raw.setDel!(`hs.${DEDUP_SETS.seen}`, [seenKey('poller-push', 'extra')]);
      raw.setPut!(`hs.${DEDUP_SETS.seen}`, [{ key: seenKey('poller-push', 'k7'), at: 9, exp: 0 }]);
      expect(m.check('dedup').problems).toEqual(['seen: the contents differ']);
      raw.close();
      // copied again, the sets are dropped first (setDrop): the copy holds the file's keys only
      expect(s.migrateStore({ parts: ['dedup'], force: true })).toMatchObject([{ result: 'copied', ok: true, problems: [] }]);
      expect(health(s).shadow.diffs).toBe(0);
      s.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); rmSync(x.root, { recursive: true, force: true }); }
  }, 90_000);

  it('a wrong client token pauses the mirror with the reason (no restart, SQLite answers); the corrected file resumes it; no TLS, or a certificate not let in, never writes', async () => {
    const x = secrets();
    const cl = await cluster({ extra: secure(x) });
    const d = dir();
    try {
      const tok = join(x.root, 'tok');
      writeFileSync(tok, 'not-the-token-0123456789\n');
      const e = env(cl, { DOP_STORE_CLUSTER_CA_FILE: join(x.client, 'ca.crt'), DOP_STORE_CLUSTER_CERT_FILE: join(x.client, 'tls.crt'), DOP_STORE_CLUSTER_KEY_FILE: join(x.client, 'tls.key'), DOP_STORE_CLUSTER_SERVERNAME: 'localhost', DOP_STORE_CLUSTER_TOKEN_FILE: tok, DOP_STORE_CLUSTER_TIMEOUT_MS: '2000' });
      const s = openWorkspaceState(d, 'hs', { env: e, resumeMs: 200, ...quiet });
      for (let i = 0; i < 20; i++) { s.audit({ actor: 'anna', kind: 'api.call', data: { i } }); s.addSpend('T-1', 0.1); s.markSeen('poller-push', `d${i}`); }
      const h = health(s) as H & { cluster: { client?: { denied?: number } } };
      expect(h.open).toBe(false);
      expect(h.cluster.paused?.why).toMatch(/KURWA_DENIED: the store cluster refused this core's client token/);
      expect(h.cluster.paused?.why).toMatch(/DOP_STORE_CLUSTER_TOKEN_FILE/);
      expect(s.verifyAudit()).toMatchObject({ ok: true });
      expect(s.verifyAudit().rows).toBeGreaterThanOrEqual(20);
      expect(s.spent('T-1').task).toBeCloseTo(2, 6);
      // tried again, still refused: still a pause, the reason kept, nothing thrown
      await sleep(300);
      mirrorOf(s).tick();
      expect(health(s).open).toBe(false);
      expect(health(s).cluster.paused?.why).toMatch(/KURWA_DENIED/);
      expect((health(s) as H & { cluster: { client?: { denied?: number } } }).cluster.client?.denied).toBeGreaterThan(0);
      // the Secret corrected (the mounted file changes): the next try reads it, copies and catches up
      writeFileSync(tok, `${x.good}\n`);
      await untilOpen(s);
      expect(s.migrations.map((m) => [m.part, m.ok])).toEqual([['spend', false], ['audit', false], ['dedup', false]]);
      for (const p of ['spend', 'audit', 'dedup'] as const) expect(mirrorOf(s).check(p)).toMatchObject({ ok: true, problems: [] });
      expect(mirrorOf(s).kv.chainLast('audit').seq).toBe(s.verifyAudit().rows);
      expect(health(s).cluster.resumes).toBe(1);
      s.close();
      // TLS asked of a cluster that has it: without TLS the client gets no answer (no plain text is spoken)
      const plainEnv = env(cl, { DOP_STORE_CLUSTER_TOKEN_FILE: tok, DOP_STORE_CLUSTER_TIMEOUT_MS: '1000' });
      const p = openWorkspaceState(dir(), 'hs', { env: plainEnv, resumeMs: 200, ...quiet });
      expect(health(p).open).toBe(false);
      expect(health(p).cluster.paused?.why).not.toMatch(/KURWA_DENIED/);
      p.close();
      // a certificate of another client: refused at the handshake, a pause too
      const otherEnv = env(cl, { DOP_STORE_CLUSTER_TLS_DIR: x.other, DOP_STORE_CLUSTER_TOKEN_FILE: tok, DOP_STORE_CLUSTER_TIMEOUT_MS: '1000' });
      const o = openWorkspaceState(dir(), 'hs', { env: otherEnv, resumeMs: 200, ...quiet });
      expect(health(o).open).toBe(false);
      o.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); rmSync(x.root, { recursive: true, force: true }); }
  }, 90_000);

  it('a cluster before command version 2: the copy goes on without setDrop, no checkpoint is made (Health says why) until the version is on; a key id the replicas lack is named', async () => {
    const x = secrets();
    const cl = await cluster({ extra: secure(x, false) });
    const d = dir();
    try {
      writeFileSync(join(x.root, 'tok'), `${x.good}\n`);
      const plain = openWorkspaceState(d, 'hs', { env: {} });
      for (let i = 0; i < 50; i++) plain.markSeen('poller-push', `v${i}`);
      work(plain, 'T-1', 6);
      plain.close();
      const base = { DOP_STORE_DUAL: 'audit,dedup,sessions', DOP_STORE_CLUSTER_TLS_DIR: x.client, DOP_STORE_CLUSTER_TOKEN_FILE: join(x.root, 'tok'), DOP_STORE_CHAIN_KEEP: '5' };
      const s = openWorkspaceState(d, 'hs', { env: env(cl, { ...base, DOP_STORE_CLUSTER_CKPT_KEY_ID: 'k1' }), resumeMs: 200, ...quiet });
      expect(s.migrations.map((m) => [m.part, m.result, m.ok, m.problems])).toEqual([['audit', 'copied', true, []], ['sessions', 'copied', true, []], ['dedup', 'copied', true, []]]);
      const m = mirrorOf(s);
      const n = m.kv.chainLast(SESSION_EVENTS).seq;
      expect(m.checkpointSessions()).toMatchObject({ ok: true });
      let c = sessionsChain(s)!;
      expect(c.checkpoints).toBe(0);
      expect(c.held).toMatch(/command version 2/);
      expect(c.last).toBe(n);
      expect(health(s).open).toBe(true);
      // the version enabled on the leader: the next look closes the chain
      const http = cl.http.join(',');
      const r = spawnSync(BIN!, ['enable-version', '2', '--to', http], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(m.checkpointSessions()).toMatchObject({ ok: true, checkpoints: 1 });
      c = sessionsChain(s)!;
      expect(c).toMatchObject({ checkpoints: 1, lastCheckpoint: { keyId: 'k1' } });
      expect(c.held).toBeUndefined();
      s.close();
      // a key id the replicas do not hold: refused by the leader, named in Health, the mirror stays open
      const t = openWorkspaceState(d, 'hs', { env: env(cl, { ...base, DOP_STORE_CLUSTER_CKPT_KEY_ID: 'k9' }), resumeMs: 200, ...quiet });
      work(t, 'T-3', 6);
      expect(mirrorOf(t).checkpointSessions()).toMatchObject({ ok: true, checkpoints: 1 });
      expect(sessionsChain(t)!.held).toMatch(/refused the checkpoint .*k9/);
      expect(health(t).open).toBe(true);
      expect(mirrorOf(t).check('sessions')).toMatchObject({ ok: true, problems: [] });
      t.close();
    } finally { await cl.stop(); rmSync(d, { recursive: true, force: true }); rmSync(x.root, { recursive: true, force: true }); }
  }, 90_000);
});

