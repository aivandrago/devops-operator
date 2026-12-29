import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { auditChainRow } from '../src/store-mirror.js';
import { CLUSTER_TIMEOUT_MS, ClusterError, ClusterKv, SetDigest, SqliteStateStore, StateError, storeAway, clusterChainKeys, clusterConfig, setDigest, clusterDual, dualParts, isUnavailable, loadKurwa, namespaceOf, openWorkspaceState, storeDigest, type ClusterView, type KurwaStore, type MirrorCluster, type StoreMirror } from '../src/index.js';

// The store cluster as the mirror (DOP_STORE=kurwa-cluster-dual). The mirror's own behaviour runs against a stand-in:
// an embedded store behind a switch that makes it "away" (the codes the cluster client gives); the real cluster
// (three kurwa-server processes) runs in store-cluster-server.test.ts when DOP_TEST_KURWA_SERVER names the binary.
const ADDON = process.env.DOP_KURWA_ADDON;
const SETS = !!ADDON && typeof (loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store as unknown as { prototype: Record<string, unknown> }).prototype.setMark === 'function';
const dir = () => mkdtempSync(join(tmpdir(), 'dop-cl-'));
const quiet = { shadowMs: 0, log: () => undefined };

describe('the cluster settings', () => {
  it('is its own mode; the embedded double write stays as it was', () => {
    expect(clusterDual({ DOP_STORE: 'kurwa-cluster-dual' })).toBe(true);
    expect(clusterDual({ DOP_STORE: 'kurwa-dual' })).toBe(false);
    expect(dualParts({ DOP_STORE: 'kurwa-cluster-dual', DOP_STORE_DUAL: 'knowledge,audit' })).toEqual(new Set(['knowledge', 'audit']));
    expect(dualParts({ DOP_STORE: 'kurwa-dual' })).toEqual(dualParts({ DOP_STORE: 'kurwa-dual' }));
  });

  it('names the replicas and refuses what is wrong, with the variable', () => {
    expect(() => clusterConfig({})).toThrow(/DOP_STORE_CLUSTER/);
    expect(() => clusterConfig({ DOP_STORE_CLUSTER: 'a:7700,b' })).toThrow(/not host:port: b/);
    const c = clusterConfig({ DOP_STORE_CLUSTER: 'kurwa-0.kurwa:7700, kurwa-1.kurwa:7700,[::1]:7700' });
    expect(c).toMatchObject({ addrs: ['kurwa-0.kurwa:7700', 'kurwa-1.kurwa:7700', '[::1]:7700'], ns: 'profile', timeoutMs: 15_000, statusMs: 5000, leaseMs: 30_000 });
    expect(c.tls).toBeUndefined();
    expect(() => clusterConfig({ DOP_STORE_CLUSTER: 'a:1', DOP_STORE_CLUSTER_TIMEOUT_MS: '50' })).toThrow(/TIMEOUT_MS: a whole number of ms from 200/);
    expect(() => clusterConfig({ DOP_STORE_CLUSTER: 'a:1', DOP_STORE_CLUSTER_READ: 'fast' })).toThrow(/READ/);
    expect(() => clusterConfig({ DOP_STORE_CLUSTER: 'a:1', DOP_STORE_CLUSTER_NS: 'x' })).toThrow(/NS/);
    expect(clusterConfig({ DOP_STORE_CLUSTER: 'a:1', DOP_STORE_CLUSTER_READ: 'stale:500' }).read).toBe('stale:500');
  });

  it('waits 15 s for a call by default; away is a code of the cluster or the store\'s error that wraps one, nothing else', () => {
    expect(CLUSTER_TIMEOUT_MS).toBe(15_000);
    expect(clusterConfig({ DOP_STORE_CLUSTER: 'a:1', DOP_STORE_CLUSTER_TIMEOUT_MS: '4000' }).timeoutMs).toBe(4000);
    for (const code of ['KURWA_TIMEOUT', 'KURWA_DOWN', 'KURWA_CONN', 'KURWA_NOT_LEADER', 'KURWA_LEASE']) expect(storeAway(new ClusterError(code, 'x'))).toBe(true);
    expect(storeAway(new StateError('the store cannot be written: KURWA_DOWN: the cluster is away since 17:22:27 UTC (no answer in 3000 ms (getBodies))', 'io'))).toBe(true);
    expect(storeAway(new StateError('the store cluster cannot be written: the writer lease of this namespace is not held', 'io'))).toBe(true);
    expect(storeAway(new ClusterError('KURWA_INVALID', 'bad query'))).toBe(false);
    expect(storeAway(new StateError('the store cannot be written: KURWA_INVALID: bad query', 'io'))).toBe(false);
    expect(storeAway(new StateError('KURWA_DOWN in a title', 'invalid'))).toBe(false);
    expect(storeAway(new Error('KURWA_DOWN'))).toBe(false);
    expect(storeAway(undefined)).toBe(false);
  });

  it('mutual TLS from a client Secret or three files (paths: read again per connection), the token from its file', () => {
    const d = dir();
    writeFileSync(join(d, 'ca'), 'CA');
    writeFileSync(join(d, 'crt'), 'CRT');
    writeFileSync(join(d, 'key'), 'KEY');
    writeFileSync(join(d, 'tok'), ' secret-token-0123456789 \n');
    writeFileSync(join(d, 'short'), 'abc\n');
    writeFileSync(join(d, 'empty'), '\n');
    mkdirSync(join(d, 'sec'));
    for (const f of ['ca.crt', 'tls.crt', 'tls.key']) writeFileSync(join(d, 'sec', f), f);
    mkdirSync(join(d, 'half'));
    writeFileSync(join(d, 'half', 'ca.crt'), 'x');
    const base = { DOP_STORE_CLUSTER: 'a:7700' };
    expect(clusterConfig({ ...base, DOP_STORE_CLUSTER_CA_FILE: join(d, 'ca'), DOP_STORE_CLUSTER_CERT_FILE: join(d, 'crt'), DOP_STORE_CLUSTER_KEY_FILE: join(d, 'key'), DOP_STORE_CLUSTER_TOKEN_FILE: join(d, 'tok'), DOP_STORE_CLUSTER_SERVERNAME: 'kurwa' }))
      .toMatchObject({ tls: { ca: join(d, 'ca'), cert: join(d, 'crt'), key: join(d, 'key'), servername: 'kurwa' }, token: 'secret-token-0123456789', tokenFile: join(d, 'tok') });
    expect(clusterConfig({ ...base, DOP_STORE_CLUSTER_TLS_DIR: join(d, 'sec'), DOP_STORE_CLUSTER_CKPT_KEY_ID: 'k1' })).toMatchObject({ tls: { dir: join(d, 'sec') }, ckptKeyId: 'k1' });
    expect(clusterConfig(base)).not.toHaveProperty('tls');
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_TLS_DIR: join(d, 'half') })).toThrow(/TLS_DIR: .*tls\.crt cannot be read \(ENOENT\)/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_CERT_FILE: join(d, 'crt') })).toThrow(/go together/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_CA_FILE: join(d, 'ca') })).toThrow(/mutual TLS needs/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_SERVERNAME: 'kurwa' })).toThrow(/SERVERNAME .* needs TLS/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_TOKEN_FILE: join(d, 'empty') })).toThrow(/empty/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_TOKEN_FILE: join(d, 'short') })).toThrow(/16 characters/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_CA_FILE: join(d, 'nope') })).toThrow(/cannot be read \(ENOENT\)/);
    expect(() => clusterConfig({ ...base, DOP_STORE_CLUSTER_CKPT_KEY_ID: 'a b' })).toThrow(/CKPT_KEY_ID/);
    rmSync(d, { recursive: true, force: true });
  });

  it('a cluster client without TLS or tokens is refused for them (never plain text when TLS was asked for)', () => {
    const d = dir();
    writeFileSync(join(d, 'cluster.js'), 'module.exports = { clusterFeatures: [], ClusterStore: class {}, open: async () => ({}) };');
    for (const f of ['ca.crt', 'tls.crt', 'tls.key']) writeFileSync(join(d, f), f);
    writeFileSync(join(d, 'tok'), 'secret-token-0123456789');
    const cfg = clusterConfig({ DOP_STORE_CLUSTER: 'a:7700', DOP_STORE_CLUSTER_TLS_DIR: d });
    expect(() => new ClusterKv(cfg, { namespace: 'x', clientJs: join(d, 'cluster.js') })).toThrow(/has no TLS/);
    const tok = clusterConfig({ DOP_STORE_CLUSTER: 'a:7700', DOP_STORE_CLUSTER_TOKEN_FILE: join(d, 'tok') });
    expect(() => new ClusterKv(tok, { namespace: 'x', clientJs: join(d, 'cluster.js') })).toThrow(/sends no token/);
    rmSync(d, { recursive: true, force: true });
  });

  it('a key set digest does not depend on the order, and names a changed entry', () => {
    const es = [{ hash: 'a'.repeat(32), at: 1, exp: 0 }, { hash: 'b'.repeat(32), at: 2, exp: 9, val: 'no' }];
    expect(setDigest(es)).toEqual(setDigest([...es].reverse()));
    expect(setDigest(es).count).toBe(2);
    expect(setDigest(es).digest).not.toBe(setDigest([es[0]!, { ...es[1]!, val: 'yes' }]).digest);
    const d = new SetDigest();
    d.addKey('poller-push/k1', 5, 0);
    expect(d.done()).toEqual(setDigest([{ hash: createHash('sha256').update('poller-push/k1').digest('hex').slice(0, 32), at: 5, exp: 0 }]));
  });

  it('the cluster\'s chain key is a key id only (the replicas hold the key)', () => {
    expect(clusterChainKeys({ checkpointKeyId: 'k1' })).toMatchObject({ current: { id: 'k1' }, source: 'cluster' });
    expect(clusterChainKeys({ checkpointKeyId: 'k1' }).current!.key.length).toBe(0);
    expect(clusterChainKeys({})).toMatchObject({ source: 'none', error: expect.stringMatching(/DOP_STORE_CLUSTER_CKPT_KEY_ID/) });
  });

  it('a profile is a namespace (a linked profile is the one it links to); none keeps the names', () => {
    const d = dir();
    mkdirSync(join(d, 'hs'));
    symlinkSync(join(d, 'hs'), join(d, 'sandbox'));
    expect(namespaceOf(join(d, 'hs', 'state.db'), { ns: 'profile' })).toBe('hs');
    expect(namespaceOf(join(d, 'sandbox', 'state.db'), { ns: 'profile' })).toBe('hs');
    expect(namespaceOf(join(d, 'hs', 'state.db'), { ns: 'none' })).toBe('');
    expect(namespaceOf('/x/.odd name/state.db', { ns: 'profile' })).toBe('p_odd_name');
    rmSync(d, { recursive: true, force: true });
  });

  it('the codes of an away cluster pause; any other error does not', () => {
    for (const c of ['KURWA_CONN', 'KURWA_NOT_LEADER', 'KURWA_TIMEOUT', 'KURWA_DOWN', 'KURWA_FENCED', 'KURWA_LEASE', 'KURWA_DENIED']) expect(isUnavailable(new ClusterError(c, 'x'))).toBe(true);
    expect(isUnavailable(new ClusterError('KURWA_CHAIN', 'x'))).toBe(false);
    expect(isUnavailable(new Error('x'))).toBe(false);
  });

  it('a missing cluster client leaves dop on SQLite with the reason in Health', () => {
    const d = dir();
    const s = openWorkspaceState(d, 'acme', { env: { DOP_STORE: 'kurwa-cluster-dual', DOP_STORE_DUAL: 'audit', DOP_STORE_CLUSTER: '127.0.0.1:1', DOP_KURWA_ADDON: join(d, 'none.node') }, ...quiet });
    s.audit({ actor: 'anna', kind: 'api.call', data: {} });
    expect(s.storeHealth()).toMatchObject({ open: false });
    expect(String((s.storeHealth() as { error?: string }).error)).toMatch(/cluster/);
    expect(s.verifyAudit().ok).toBe(true);
    s.close();
    rmSync(d, { recursive: true, force: true });
  });
});

/**
 * The cluster as the mirror sees it, from an embedded store: `down` makes every call fail as an away cluster does
 * (KURWA_DOWN), `holder` makes the writer lease another process's.
 */
class StandIn {
  down = false;
  holder?: string;
  probes = 0;
  readonly kv: KurwaStore & MirrorCluster;
  constructor(readonly inner: KurwaStore) {
    const extra: Pick<MirrorCluster, 'probe' | 'downSince' | 'acquire' | 'status'> = {
      probe: () => { this.probes++; return !this.down; },
      downSince: () => (this.down ? { since: 0, why: 'KURWA_DOWN: no replica answers' } : undefined),
      acquire: () => {
        if (this.down) throw new ClusterError('KURWA_DOWN', 'no replica answers');
        return this.holder ? { ok: false, owner: this.holder, exp: Date.now() + 30_000 } : { ok: true, owner: 'me', exp: Date.now() + 30_000, fence: 1 };
      },
      status: (): ClusterView => ({
        addrs: 3, namespace: 'acme', at: Date.now(), reachable: this.down ? 0 : 3, leader: this.down ? null : 1, term: 4, voters: [0, 1, 2], learners: [], clusterId: 'c1',
        replicas: [0, 1, 2].map((i) => ({ addr: `r${i}:7700`, ok: !this.down, at: Date.now(), id: i, state: i === 1 ? 'Leader' : 'Follower', applied: 100 - i, lag: this.down ? null : i })),
        lastSnapshotIndex: 50, lastBackup: null, lease: { held: !this.holder && !this.down },
      }),
    };
    this.kv = new Proxy(inner as KurwaStore & MirrorCluster, {
      get: (t, k) => {
        if (k in extra) return (extra as Record<string | symbol, unknown>)[k];
        const v = (t as unknown as Record<string | symbol, unknown>)[k];
        if (typeof v !== 'function') return v;
        return (...a: unknown[]) => {
          if (this.down && k !== 'close') throw new ClusterError('KURWA_DOWN', 'no replica answers');
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      },
    });
  }
}

describe.skipIf(!ADDON)('the store cluster as the mirror (a stand-in cluster)', () => {
  const env = (more: Record<string, string> = {}) => ({ DOP_STORE: 'kurwa-cluster-dual', DOP_STORE_DUAL: 'spend,audit', DOP_STORE_CLUSTER: 'r0:7700,r1:7700,r2:7700', DOP_KURWA_ADDON: ADDON!, ...more });
  const mirrorOf = (s: SqliteStateStore) => (s as unknown as { mirror: StoreMirror }).mirror;
  const open = (d: string, si: StandIn, t: () => number, more: Record<string, string> = {}) =>
    openWorkspaceState(d, 'acme', { env: env(more), now: t, resumeMs: 1000, clusterOpen: () => ({ kv: si.kv, vectors: false }), ...quiet });
  type H = { open: boolean; backend: string; error?: string; backlog: number; shadow: { compared: number; diffs: number }; reads: { store: number; fallbacks: number; serving: string[] }; cluster: { paused?: { why: string }; pauses: number; resumes: number; reachable: number; leader: number | null } };

  it('copies, follows and compares as the embedded double write; Health says cluster with its replicas', () => {
    const d = dir();
    const kd = dir();
    const si = new StandIn(loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(kd));
    let t = 1_797_000_000_000;
    const plain = openWorkspaceState(d, 'acme', { env: {}, now: () => t });
    for (let i = 0; i < 30; i++) { plain.audit({ actor: 'anna', kind: 'api.call', data: { i } }); plain.addSpend(`T-${i % 3}`, 0.01); }
    plain.close();
    const s = open(d, si, () => t);
    expect(s.migrations.map((m) => [m.part, m.result, m.ok])).toEqual([['spend', 'copied', true], ['audit', 'copied', true]]);
    for (let i = 0; i < 10; i++) { s.audit({ actor: 'core', kind: 'mcp.call', data: { i } }); s.auditTail(5); s.addSpend('T-1', 0.02); s.spent('T-1'); t += 1000; }
    const h = s.storeHealth() as unknown as H;
    expect(h).toMatchObject({ open: true, backend: 'cluster', backlog: 0, cluster: { reachable: 3, leader: 1, pauses: 0 } });
    expect(h.shadow.compared).toBeGreaterThan(10);
    expect(h.shadow.diffs).toBe(0);
    const m = s.storeMetrics?.('24h') as unknown as { backend: string; cluster: { replicas: unknown[] }; disk?: unknown };
    expect(m.backend).toBe('cluster');
    expect(m.cluster.replicas).toHaveLength(3);
    s.close();
    si.inner.close();
    rmSync(d, { recursive: true, force: true });
    rmSync(kd, { recursive: true, force: true });
  });

  it('the cluster away: SQLite answers (fallbacks counted), nothing breaks; back, the mirror applies what SQLite wrote meanwhile and agrees', () => {
    const d = dir();
    const kd = dir();
    const si = new StandIn(loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(kd));
    let t = 1_797_000_000_000;
    // reads served by the store (no wait) so a pause has fallbacks to count
    const more = { DOP_STORE_READ: 'spend,audit', DOP_STORE_READ_WAIT_HOURS: '0' };
    const s = open(d, si, () => t, more);
    for (let i = 0; i < 5; i++) s.audit({ actor: 'anna', kind: 'api.call', data: { i } });
    expect((s.storeHealth() as unknown as H).reads.serving).toEqual(['spend', 'audit']);
    si.down = true;
    // writes and reads go on with SQLite; none throws
    for (let i = 0; i < 20; i++) { s.audit({ actor: 'core', kind: 'mcp.call', data: { i, away: true } }); s.addSpend('T-9', 0.5); expect(s.spent('T-9').task).toBeCloseTo(0.5 * (i + 1), 9); s.auditTail(3); t += 100; }
    let h = s.storeHealth() as unknown as H;
    expect(h.open).toBe(false);
    expect(h.cluster.paused?.why).toMatch(/KURWA_DOWN/);
    expect(h.cluster.pauses).toBe(1);
    expect(h.reads.fallbacks).toBeGreaterThan(10);
    expect((s.storeMetrics('24h') as unknown as { reads: { reasons: Record<string, number> } }).reads.reasons['cluster unavailable']).toBe(h.reads.fallbacks);
    expect(h.shadow.diffs).toBe(0);
    expect(s.verifyAudit()).toMatchObject({ ok: true, rows: expect.any(Number) });
    // still away at the next try: still paused, no error counted
    t += 2000;
    mirrorOf(s).tick();
    expect((s.storeHealth() as unknown as H).cluster.paused).toBeDefined();
    // back: at the next try the outbox is applied from the marks and the parts serve again
    si.down = false;
    t += 2000;
    mirrorOf(s).tick();
    h = s.storeHealth() as unknown as H;
    expect(h).toMatchObject({ open: true, backlog: 0, cluster: { pauses: 1, resumes: 1 } });
    expect(h.cluster.paused).toBeUndefined();
    const rows = s.verifyAudit().rows;
    expect(mirrorOf(s).kv.chainLast('audit').seq).toBe(rows);
    expect(mirrorOf(s).kv.chainVerify('audit')).toMatchObject({ ok: true, rows });
    expect(s.spent('T-9').task).toBeCloseTo(10, 9);
    const before = h.shadow.compared;
    for (let i = 0; i < 5; i++) { s.auditTail(10); s.spent('T-9'); t += 10; }
    h = s.storeHealth() as unknown as H;
    expect(h.shadow.compared).toBeGreaterThan(before);
    expect(h.shadow.diffs).toBe(0);
    // a migrate-store verify on the file says the same
    for (const p of ['spend', 'audit'] as const) expect(mirrorOf(s).check(p)).toMatchObject({ ok: true });
    s.close();
    si.inner.close();
    rmSync(d, { recursive: true, force: true });
    rmSync(kd, { recursive: true, force: true });
  });

  it('a second process on the file does not write the cluster: the writer lease is the first one\'s', () => {
    const d = dir();
    const kd = dir();
    const si = new StandIn(loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(kd));
    si.holder = 'other-pod:1';
    const s = open(d, si, () => 1_797_000_000_000);
    s.audit({ actor: 'anna', kind: 'api.call', data: {} });
    const h = s.storeHealth() as unknown as H;
    expect(h.open).toBe(false);
    expect(h.cluster.paused?.why).toMatch(/another dop process writes this profile's part .*other-pod:1/);
    expect(si.inner.chainLast('audit').seq).toBe(0);
    expect(mirrorOf(s).writer()).toMatch(/another dop process/);
    s.close();
    si.inner.close();
    rmSync(d, { recursive: true, force: true });
    rmSync(kd, { recursive: true, force: true });
  });

  it('a chain the cluster holds that is not the file\'s is refused at the resume (not paused for ever)', () => {
    const d = dir();
    const kd = dir();
    const si = new StandIn(loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(kd));
    let t = 1_797_000_000_000;
    const s = open(d, si, () => t);
    s.audit({ actor: 'anna', kind: 'api.call', data: {} });
    si.down = true;
    s.audit({ actor: 'anna', kind: 'api.call', data: { 2: 2 } });
    // meanwhile the cluster was rebuilt from something else: its chain is not this file's
    si.inner.close();
    rmSync(kd, { recursive: true, force: true });
    mkdirSync(kd);
    const other = loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store.open(kd);
    const f = dir();
    const st = openWorkspaceState(f, 'zz', { env: {} });
    st.audit({ actor: 'x', kind: 'y', data: { other: true } });
    other.chainImportMany('audit', (st.db.prepare('SELECT * FROM audit ORDER BY seq').all() as Record<string, unknown>[]).map((r) => auditChainRow(r as never)));
    st.close();
    rmSync(f, { recursive: true, force: true });
    const si2 = new StandIn(other);
    (mirrorOf(s) as unknown as { kv: KurwaStore; raw: KurwaStore; o: { cluster: MirrorCluster } }).kv = si2.kv;
    (mirrorOf(s) as unknown as { raw: KurwaStore }).raw = si2.kv;
    (mirrorOf(s) as unknown as { o: { cluster: MirrorCluster } }).o.cluster = si2.kv;
    t += 2000;
    mirrorOf(s).tick();
    const h = s.storeHealth() as unknown as H;
    expect(h.open).toBe(false);
    expect(h.error).toMatch(/audit chain differs from the file/);
    expect(h.cluster.paused).toBeUndefined();
    s.close();
    other.close();
    rmSync(d, { recursive: true, force: true });
    rmSync(kd, { recursive: true, force: true });
  });
});

describe.skipIf(!ADDON)('the seed check (storeDigest)', () => {
  it('two stores with the same parts have the same digest; one record more is named', () => {
    const a = dir(), b = dir();
    const S = loadKurwa({ DOP_KURWA_ADDON: ADDON }).Store;
    const x = S.open(a), y = S.open(b);
    // real chain rows: the file's audit rows
    const f = dir();
    const st = openWorkspaceState(f, 'acme', { env: {} });
    st.audit({ actor: 'a', kind: 'k', data: {} });
    const rows = (st.db.prepare('SELECT * FROM audit ORDER BY seq').all() as Record<string, unknown>[]).map((r) => auditChainRow(r as never));
    st.close();
    for (const kv of [x, y]) {
      kv.put('facts', [{ id: 1, body: '{"t":1}' }, { id: 2, body: '{"t":2}' }]);
      kv.chainImportMany('audit', rows);
      kv.counterAdd([{ name: 'spend:task:T-1', delta: 5 }]);
      kv.cacheSet('meta:migrated:audit', JSON.stringify({ token: 'abc' }));
      if (SETS) kv.setPut!('seen', [{ key: 'k1', at: 1, exp: 0 }]);
    }
    const spec = { colls: ['facts'], chains: ['audit'], sets: SETS ? ['seen'] : [], counters: ['spend:task:T-1'], cache: ['meta:migrated:audit', 'mirror:outbox:records'] };
    expect(storeDigest(x, spec)).toEqual(storeDigest(y, spec));
    expect(storeDigest(x, spec)['mark meta:migrated:audit']).toBe('copy abc');
    y.put('facts', [{ id: 3, body: '{"t":3}' }]);
    const dx = storeDigest(x, spec), dy = storeDigest(y, spec);
    expect(Object.keys(dx).filter((k) => dx[k] !== dy[k])).toEqual(['collection facts']);
    x.close(); y.close();
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
    rmSync(f, { recursive: true, force: true });
  });
});
