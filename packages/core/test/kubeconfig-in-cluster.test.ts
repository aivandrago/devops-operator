import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { Broker, Operator, ScriptedModel, canMintToken, kubeconfig, makeRedactor, parseCluster, parseServiceAccount, tokenRequestManifest, tokenSeconds, type KubeEndpoint } from '../src/index.js';

const T0 = Date.UTC(2026, 11, 18, 9);
const jwt = (sub: string) => `eyJhbGciOiJSUzI1NiJ9.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.c2lnbmF0dXJl`;
const CORE_TOKEN = jwt('system:serviceaccount:hypersurgery:dop-core');
const MINTED = jwt('system:serviceaccount:hypersurgery-workers:dop-tfstate');
const CA = Buffer.from('-----BEGIN CERTIFICATE-----\nfake\n-----END CERTIFICATE-----\n');

// a fake Kubernetes API: TokenRequest and SelfSubjectAccessReview
const calls: { method: string; url: string; auth?: string; body: Record<string, unknown> }[] = [];
let allowed = new Set(['hypersurgery-workers/dop-tfstate']);
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => { b += d; });
  req.on('end', () => {
    const body = b ? JSON.parse(b) as Record<string, unknown> : {};
    calls.push({ method: req.method!, url: req.url!, ...(req.headers.authorization ? { auth: req.headers.authorization } : {}), body });
    const send = (code: number, j: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(j)); };
    const m = /^\/api\/v1\/namespaces\/([^/]+)\/serviceaccounts\/([^/]+)\/token$/.exec(req.url!);
    if (m && req.method === 'POST') {
      if (!allowed.has(`${m[1]}/${m[2]}`)) return send(403, { message: `serviceaccounts "${m[2]}" is forbidden` });
      const secs = (body.spec as { expirationSeconds: number }).expirationSeconds;
      return send(201, { kind: 'TokenRequest', status: { token: MINTED, expirationTimestamp: new Date(T0 + secs * 1000).toISOString() } });
    }
    if (req.url === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      const ra = (body.spec as { resourceAttributes: { namespace: string; name: string } }).resourceAttributes;
      return send(201, { status: { allowed: allowed.has(`${ra.namespace}/${ra.name}`) } });
    }
    send(404, { message: 'not found' });
  });
});
let ep: KubeEndpoint;
beforeAll(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  ep = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ca: CA, token: () => CORE_TOKEN };
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function setup(spec: string, endpoint: () => KubeEndpoint | undefined = () => ep) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kc-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  const p = join(dir, 'agents/terraform-specialist.yaml');
  writeFileSync(p, readFileSync(p, 'utf8').replace('credentials: [aws-nonprod, gh-app]', 'credentials: [tfstate]'));
  writeFileSync(join(dir, 'tfstate.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: tfstate, workspace: acme }\nspec:\n  type: kubeconfig\n  cluster: in-cluster\n${spec}`);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = new SqliteStateStore(':memory:', { now: () => T0 });
  const redact = makeRedactor();
  const broker = new Broker({ store, catalogue: cat, workspace: 'acme', minters: [kubeconfig(async () => ({ code: 1, stdout: '', stderr: 'no exec' }), { inCluster: endpoint })], redact, now: () => T0 });
  store.upsertTask({ key: 'PLAT-1', workspace: 'acme', title: 't', state: 'Executing', playbook: 'p6-terraform-change' });
  return { store, broker, redact, cat };
}

describe('kubeconfig, cluster in-cluster', () => {
  it('parses in-cluster, ServiceAccounts and the token lifetime', () => {
    expect(parseCluster('in-cluster')).toEqual({ kind: 'in-cluster' });
    expect(parseServiceAccount('hypersurgery-workers/dop-tfstate')).toEqual({ namespace: 'hypersurgery-workers', name: 'dop-tfstate' });
    for (const bad of ['dop-tfstate', 'a/b/c', 'UPPER/x', 'ns/', '/sa', 'ns/-x', 'kube-system/x', '../x/y']) expect(() => parseServiceAccount(bad), bad).toThrow();
    expect(tokenSeconds(undefined)).toBe(600);
    expect(tokenSeconds('5m')).toBe(600); // Kubernetes' minimum
    expect(tokenSeconds('30m')).toBe(1800);
    expect(tokenSeconds('1d')).toBe(3600);
  });

  it('mints a TokenRequest with core\'s token: kubeconfig with that token, KUBECONFIG and KUBE_CONFIG_PATH, the API host as egress, redacted', async () => {
    calls.length = 0;
    const { store, broker, redact } = setup('  kubeServiceAccount: hypersurgery-workers/dop-tfstate\n  ttl: 20m\n');
    const m = await broker.mint('PLAT-1', 'tfstate', 'plan');
    const tr = calls.find((c) => c.url.endsWith('/token'))!;
    expect(tr.method).toBe('POST');
    expect(tr.url).toBe('/api/v1/namespaces/hypersurgery-workers/serviceaccounts/dop-tfstate/token');
    expect(tr.auth).toBe(`Bearer ${CORE_TOKEN}`);
    expect(tr.body).toEqual({ apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { expirationSeconds: 1200 } });
    const kc = JSON.parse(m.files!['kube/config']!);
    expect(kc.clusters[0].cluster).toEqual({ server: 'https://kubernetes.default.svc', 'certificate-authority-data': CA.toString('base64') });
    expect(kc.users[0].user).toEqual({ token: MINTED }); // no exec plugin
    expect(kc['current-context']).toBe('in-cluster');
    expect(m.env).toEqual({ KUBECONFIG: '~/.dop/kube/config', KUBE_CONFIG_PATH: '~/.dop/kube/config' });
    expect(m.egress).toEqual(['kubernetes.default.svc']);
    expect(m.expiresAt).toBe(T0 + 1200_000);
    expect(m.secrets).toEqual([MINTED]);
    // the token is redacted, never in the audit, and core's own token never reaches the worker
    expect(redact(`token ${MINTED}`)).not.toContain(MINTED);
    expect(store.exportAudit()).not.toContain(MINTED);
    expect(JSON.stringify(m)).not.toContain(CORE_TOKEN);
    // revoke: it expires
    const [l] = await broker.revokeTask('PLAT-1');
    expect(l!.note).toContain('cannot be revoked early');
  });

  it('default ttl 10 minutes', async () => {
    calls.length = 0;
    const { broker } = setup('  kubeServiceAccount: hypersurgery-workers/dop-tfstate\n');
    await broker.mint('PLAT-1', 'tfstate', 'plan');
    expect(calls.find((c) => c.url.endsWith('/token'))!.body.spec).toEqual({ expirationSeconds: 600 });
  });

  it('refuses core\'s own service account, a ServiceAccount core may not mint for, and a core outside a cluster', async () => {
    allowed = new Set(['hypersurgery-workers/dop-tfstate', 'hypersurgery/dop-core']);
    await expect(setup('  kubeServiceAccount: hypersurgery/dop-core\n').broker.mint('PLAT-1', 'tfstate', 'plan')).rejects.toThrow(/core's own service account/);
    await expect(setup('  kubeServiceAccount: hypersurgery-workers/other\n').broker.mint('PLAT-1', 'tfstate', 'plan')).rejects.toThrow(/may not mint tokens of hypersurgery-workers\/other: apply `dop kube token-manifest/);
    await expect(setup('  kubeServiceAccount: hypersurgery-workers/dop-tfstate\n', () => undefined).broker.mint('PLAT-1', 'tfstate', 'plan')).rejects.toThrow(/does not run in a cluster/);
    allowed = new Set(['hypersurgery-workers/dop-tfstate']);
  });

  it('canMintToken asks a SelfSubjectAccessReview for create serviceaccounts/token of that name', async () => {
    calls.length = 0;
    expect(await canMintToken(ep, 'hypersurgery-workers/dop-tfstate')).toEqual({ allowed: true });
    expect((await canMintToken(ep, 'hypersurgery-workers/x')).allowed).toBe(false);
    expect(calls[0]!.body.spec).toEqual({ resourceAttributes: { namespace: 'hypersurgery-workers', verb: 'create', resource: 'serviceaccounts', subresource: 'token', name: 'dop-tfstate' } });
    expect(calls.some((c) => c.url.endsWith('/token'))).toBe(false); // nothing minted
  });

  it('tokenRequestManifest: a Role per namespace, create on serviceaccounts/token, only the names given, bound to core', () => {
    const y = tokenRequestManifest(['hypersurgery-workers/dop-tfstate', 'shop/deployer', 'hypersurgery-workers/dop-tfstate']);
    expect(y).toContain('metadata: { name: dop-mint-tokens, namespace: hypersurgery-workers }');
    expect(y).toContain('  - { apiGroups: [""], resources: [serviceaccounts/token], verbs: [create], resourceNames: [dop-tfstate] }');
    expect(y).toContain('resourceNames: [deployer]');
    expect(y).toContain('subjects: [{ kind: ServiceAccount, name: dop-core, namespace: hypersurgery }]');
    expect(y.match(/kind: Role\n/g)).toHaveLength(2);
    expect(y).not.toMatch(/ClusterRole|verbs: \[\*\]|resources: \[serviceaccounts\]/);
    expect(tokenRequestManifest(['a/b'], 'other', 'ops')).toContain('metadata: { name: dop-mint-tokens-other, namespace: a }');
    expect(() => tokenRequestManifest([])).toThrow();
    expect(() => tokenRequestManifest(['kube-system/x'])).toThrow();
  });
});

describe('the API server is in the egress grant only while the credential is held', () => {
  it('mintGrant adds a credential\'s egress hosts to the step grant; a grant without it has none', async () => {
    const op = new Operator({ store: new SqliteStateStore(':memory:'), catalogue: loadCatalogue(join(import.meta.dirname, '../../../examples/agents')), model: new ScriptedModel({}), workspace: 'acme' }) as unknown as { o: { broker: unknown }; mintGrant(t: string, s: string, n: string[], tools: string[]): Promise<{ egress?: string[] }> };
    op.o.broker = { mint: async (_t: string, name: string) => (name === 'tfstate' ? { env: {}, files: {}, secrets: [], egress: ['Kubernetes.Default.svc'], expiresAt: 0 } : { env: {}, files: {}, secrets: [], expiresAt: 0 }) };
    expect((await op.mintGrant('T', 'plan', ['tfstate'], [])).egress).toEqual(['kubernetes.default.svc']);
    expect((await op.mintGrant('T', 'plan', ['gh-app'], [])).egress).toEqual([]);
    expect((await op.mintGrant('T', 'plan', [], [])).egress).not.toContain('kubernetes.default.svc');
  });
});
