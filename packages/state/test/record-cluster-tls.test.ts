import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClusterKv, clusterClientPath, clusterConfig, namespaceOf, openProfileState, type RecordStateStore } from '../src/index.js';
import { threeReplicas, type TestCluster } from './cluster-procs.js';

// A profile on a real store cluster over mutual TLS with a client token (DOP_TEST_KURWA_SERVER: the server's binary).
const BIN = process.env.DOP_TEST_KURWA_SERVER;
const ADDON = process.env.DOP_KURWA_ADDON;

describe.skipIf(!BIN || !ADDON)('the store cluster over mutual TLS with a client token', () => {
  const root = mkdtempSync(join(tmpdir(), 'dop-clsec-'));
  const good = 'dop-core-token-0123456789abcdef', tok = join(root, 'tok');
  const client = join(root, 'kc-client-dop-core');
  let cl: TestCluster;
  beforeAll(async () => {
    // certificates as the chart's job makes them
    const r = spawnSync(BIN!, ['certs', '--release', 'kc', '--names', 'localhost,127.0.0.1', '--clients', 'dop-core,other', '--out', root], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`certs: ${r.stderr}`);
    writeFileSync(join(root, 'tokens'), `dop-core ${good}\n`);
    cl = await threeReplicas(BIN!, 3, ['--tls-dir', join(root, 'kc-tls'), '--tls-clients', 'dop-core', '--tls-peers', 'localhost', '--client-tokens', join(root, 'tokens')]);
  }, 90_000);
  afterAll(async () => { await cl?.stop(); rmSync(root, { recursive: true, force: true }); });

  const open = (name: string, more: Record<string, string>) => openProfileState(root, name, {
    env: { DOP_STORE: 'kurwa', DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_RECORD_NO_BACKUP: 'accept', DOP_STORE_CLUSTER_STATUS_MS: '500', DOP_STORE_CLUSTER_TIMEOUT_MS: '2000', ...more },
    log: () => undefined, waitLeaseMs: 0,
  }) as RecordStateStore;
  const files = { DOP_STORE_CLUSTER_CA_FILE: join(client, 'ca.crt'), DOP_STORE_CLUSTER_CERT_FILE: join(client, 'tls.crt'), DOP_STORE_CLUSTER_KEY_FILE: join(client, 'tls.key'), DOP_STORE_CLUSTER_SERVERNAME: 'localhost' };

  it('writes and reads; Health says TLS and a token; the writer lease is this core\'s', () => {
    writeFileSync(tok, `${good}\n`);
    const s = open('hs', { DOP_STORE_CLUSTER_TLS_DIR: client, DOP_STORE_CLUSTER_TOKEN_FILE: tok });
    for (let i = 0; i < 20; i++) s.audit({ actor: 'anna', kind: 'api.call', data: { i } });
    expect(s.verifyAudit()).toEqual({ ok: true, rows: 20 });
    expect(s.storeHealth()).toMatchObject({ mode: 'record', backend: 'kurwa', open: true, cluster: { client: { tls: true, token: true } } });
    const env = { DOP_STORE_CLUSTER: cl.addrs.join(','), DOP_KURWA_ADDON: ADDON!, DOP_STORE_CLUSTER_TLS_DIR: client, DOP_STORE_CLUSTER_TOKEN_FILE: tok };
    const cfg = clusterConfig(env);
    const second = new ClusterKv(cfg, { namespace: namespaceOf(join(root, 'hs'), cfg), clientJs: clusterClientPath(env) });
    expect(second.acquire().ok).toBe(false);
    second.close();
    s.close();
  }, 60_000);

  it('a wrong token is refused with the reason, and nothing starts empty; the corrected file opens the profile', () => {
    writeFileSync(tok, 'not-the-token-0123456789\n');
    expect(() => open('hs', { ...files, DOP_STORE_CLUSTER_TOKEN_FILE: tok })).toThrow(/KURWA_DENIED|refused/);
    writeFileSync(tok, `${good}\n`);
    const s = open('hs', { ...files, DOP_STORE_CLUSTER_TOKEN_FILE: tok });
    expect(s.verifyAudit()).toEqual({ ok: true, rows: 20 });
    s.close();
  }, 60_000);

  it('without TLS, or with a certificate that is not let in, nothing is opened', () => {
    expect(() => open('plain', { DOP_STORE_CLUSTER_TOKEN_FILE: tok })).toThrow();
    expect(() => open('other', { DOP_STORE_CLUSTER_TLS_DIR: join(root, 'kc-client-other'), DOP_STORE_CLUSTER_TOKEN_FILE: tok })).toThrow();
  }, 60_000);
});
