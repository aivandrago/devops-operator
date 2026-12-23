import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { kubeTokenChecks } from '../src/doctor.js';
import { run } from '../src/main.js';

async function cli(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(args, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('dop kube token-manifest', () => {
  it('prints a Role limited to the named ServiceAccounts, bound to core', async () => {
    const r = await cli('kube', 'token-manifest', 'hypersurgery-workers/dop-tfstate');
    expect(r.code).toBe(0);
    expect(r.out).toContain('resources: [serviceaccounts/token], verbs: [create], resourceNames: [dop-tfstate]');
    expect(r.out).toContain('subjects: [{ kind: ServiceAccount, name: dop-core, namespace: hypersurgery }]');
    expect((await cli('kube', 'token-manifest', 'a/b', '--service-account', 'core2', '--namespace', 'ops')).out).toContain('name: core2, namespace: ops');
  });

  it('refuses a missing or bad name', async () => {
    expect((await cli('kube', 'token-manifest')).code).toBe(2);
    const r = await cli('kube', 'token-manifest', 'not-a-pair');
    expect(r.code).toBe(2);
    expect(r.err).toContain('<namespace>/<name>');
    expect((await cli('kube', 'nope')).code).toBe(2);
  });
});

describe('doctor: in-cluster kubeconfig credentials', () => {
  let allowed = true;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ status: { allowed } })); });
  });
  let url = '';
  beforeAll(async () => { await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r())); url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  function catalogue() {
    const dir = mkdtempSync(join(tmpdir(), 'dop-kube-'));
    cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
    writeFileSync(join(dir, 'tfstate.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: tfstate, workspace: acme }\nspec:\n  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: hypersurgery-workers/dop-tfstate\n');
    return loadCatalogue(dir);
  }

  it('ok when core may mint, fail with the command otherwise, fail outside a cluster, nothing without such a credential', async () => {
    const cat = catalogue();
    expect(await kubeTokenChecks(cat, 'acme', {}, { url, token: () => 't' })).toEqual([['ok', 'kubeconfig', 'tfstate: core may mint short tokens of hypersurgery-workers/dop-tfstate']]);
    allowed = false;
    const [f] = await kubeTokenChecks(cat, 'acme', {}, { url, token: () => 't' });
    expect(f![0]).toBe('fail');
    expect(f![2]).toContain('dop kube token-manifest hypersurgery-workers/dop-tfstate | kubectl apply -f -');
    expect((await kubeTokenChecks(cat, 'acme', {}))[0]![2]).toContain('does not run in a cluster');
    expect(await kubeTokenChecks(cat, 'globex', {})).toEqual([]);
  });
});
