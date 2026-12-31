import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CLUSTER_TIMEOUT_MS, ClusterError, ClusterKv, StateError, clusterConfig, isUnavailable, loadKurwa, namespaceClash, namespaceName, namespaceOf, NAMESPACE_MAX, recordMode, storeAway } from '../src/index.js';
import { createHash } from 'node:crypto';

// The settings of the store cluster (DOP_STORE=kurwa); the cluster itself: record-state.test.ts and record-cluster-tls.test.ts.
const dir = () => mkdtempSync(join(tmpdir(), 'dop-cl-'));

describe('where the store is', () => {
  it('embedded unless DOP_STORE names the cluster; what is gone is refused, never taken for another', () => {
    expect(recordMode({})).toBe('kurwa-embedded');
    expect(recordMode({ DOP_STORE: '' })).toBe('kurwa-embedded');
    expect(recordMode({ DOP_STORE: 'kurwa' })).toBe('kurwa');
    for (const m of ['kurwa-dual', 'kurwa-cluster-dual', 'kurwa-knowledge', 'sqlite']) expect(() => recordMode({ DOP_STORE: m })).toThrow(/SQLite and the double write are gone/);
  });
  it('a missing module is an error that says what to do', () => {
    expect(() => loadKurwa({ DOP_KURWA_ADDON: '/nonexistent/kurwa' })).toThrow(/cannot be loaded.*DOP_KURWA_ADDON/);
  });
});

describe('the cluster settings', () => {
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

  it('close facts: a client or replicas older than the question answer none; any other failure is an error', () => {
    const ask = (alike: string) => {
      const d = dir();
      writeFileSync(join(d, 'cluster.js'), `module.exports = { clusterFeatures: [], ClusterStore: class {}, open: async () => ({ close() {}, count: async () => 7${alike} }) };`);
      const kv = new ClusterKv(clusterConfig({ DOP_STORE_CLUSTER: '127.0.0.1:1' }), { namespace: 'x', clientJs: join(d, 'cluster.js') });
      try { expect(kv.count('facts')).toBe(7); return kv.alike('facts', { terms: ['a'], k: 3 }); } finally { kv.close(); rmSync(d, { recursive: true, force: true }); }
    };
    const fails = (code: string, why: string) => `, alike: async () => { const e = new Error(${JSON.stringify(why)}); e.code = ${JSON.stringify(code)}; throw e; }`;
    expect(ask(', alike: async (c, q) => [{ id: 1, score: /^x.facts$/.test(c) && q.k === 3 ? 0.5 : 0 }]')).toEqual([{ id: 1, score: 0.5 }]);
    expect(ask('')).toEqual([]);
    expect(ask(fails('KURWA_INVALID', 'unknown method "alike"'))).toEqual([]);
    expect(() => ask(fails('KURWA_INVALID', 'a filter needs a field'))).toThrow(/a filter needs a field/);
  });

  it('a profile is a namespace (a linked profile is the one it links to); none keeps the names', () => {
    const d = dir();
    mkdirSync(join(d, 'hs'));
    symlinkSync(join(d, 'hs'), join(d, 'sandbox'));
    expect(namespaceOf(join(d, 'hs'), { ns: 'profile' })).toBe('hs');
    expect(namespaceOf(join(d, 'sandbox'), { ns: 'profile' })).toBe('hs');
    expect(namespaceOf(join(d, 'hs'), { ns: 'none' })).toBe('');
    expect(namespaceOf('/x/.odd name', { ns: 'profile' })).toBe('p_odd_name');
    rmSync(d, { recursive: true, force: true });
  });

  it('a short name keeps the namespace it always had (short names like hs and cloud); a long one is shortened without a clash', () => {
    // live clusters hold these names: they must never change
    expect(namespaceName('hs')).toBe('hs');
    expect(namespaceName('cloud')).toBe('cloud');
    expect(namespaceOf('/data/hs', { ns: 'profile' })).toBe('hs');
    expect(namespaceOf('/data/cloud', { ns: 'profile' })).toBe('cloud');
    // up to 40 characters: the old form (slice(0, 40), a p before an odd start) exactly
    const old = (n: string) => { const x = n.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40); return /^[A-Za-z0-9]/.test(x) ? x : `p${x}`; };
    for (const n of ['a', 'client-b', 'x1', 'a'.repeat(39), 'b'.repeat(40), `${'c'.repeat(20)}-${'d'.repeat(19)}`, '.odd name', `_${'e'.repeat(39)}`]) expect(namespaceName(n), n).toBe(old(n));
    expect(NAMESPACE_MAX).toBe(40);
    // two profiles that share their first 40 characters (names go up to 63) shared one namespace before
    const a = `${'team-platform-production-eu-west-'.padEnd(40, 'x')}-alpha`, b = `${'team-platform-production-eu-west-'.padEnd(40, 'x')}-beta`;
    expect(old(a)).toBe(old(b));
    expect(namespaceName(a)).not.toBe(namespaceName(b));
    for (const n of [a, b, 'z'.repeat(63)]) {
      const ns = namespaceName(n);
      expect(ns).toBe(`${n.slice(0, 31)}-${createHash('sha256').update(n).digest('hex').slice(0, 8)}`);
      expect(ns.length).toBe(40);
      expect(ns).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
      expect(namespaceName(n)).toBe(ns);   // stable
    }
    expect(namespaceName(`.${'o'.repeat(50)}`)).toMatch(/^p_o{29}-[0-9a-f]{8}$/);
  });

  it('two profiles in one namespace, or several with DOP_STORE_CLUSTER_NS=none, are refused', () => {
    const d = dir();
    mkdirSync(join(d, 'hs'));
    mkdirSync(join(d, 'cloud'));
    symlinkSync(join(d, 'hs'), join(d, 'sandbox'));
    expect(namespaceClash([join(d, 'hs'), join(d, 'cloud')], { ns: 'profile' })).toBeUndefined();
    expect(namespaceClash([join(d, 'hs')], { ns: 'none' })).toBeUndefined();
    expect(namespaceClash([join(d, 'hs'), join(d, 'sandbox')], { ns: 'none' })).toBeUndefined();   // one profile, two names
    expect(namespaceClash([join(d, 'hs'), join(d, 'cloud')], { ns: 'none' })).toMatch(/DOP_STORE_CLUSTER_NS=none .*one profile only, and 2 are open here \(hs, cloud\)/);
    // a 40-character name that is the shortened form of a longer one
    const long = 'q'.repeat(50), short = namespaceName(long);
    expect(namespaceClash([join(d, long), join(d, short)], { ns: 'profile' })).toBe(`the profiles ${long} and ${short} would share the store cluster's namespace "${short}" and so each other's state: rename one of them`);
    rmSync(d, { recursive: true, force: true });
  });

  it('the codes of an away cluster pause; any other error does not', () => {
    for (const c of ['KURWA_CONN', 'KURWA_NOT_LEADER', 'KURWA_TIMEOUT', 'KURWA_DOWN', 'KURWA_FENCED', 'KURWA_LEASE', 'KURWA_DENIED']) expect(isUnavailable(new ClusterError(c, 'x'))).toBe(true);
    expect(isUnavailable(new ClusterError('KURWA_CHAIN', 'x'))).toBe(false);
    expect(isUnavailable(new Error('x'))).toBe(false);
  });
});
