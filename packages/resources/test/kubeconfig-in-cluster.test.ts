import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '../src/index.js';

const head = (kind: string, name: string, ws?: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? `, workspace: ${ws}` : ''} }\n`;
const BASE = `${head('Workspace', 'acme')}spec: { model: sonnet }\n---\n${head('Policy', 'default')}---\n${head('ModelConfig', 'sonnet')}---\n${head('Agent', 'coordinator')}spec: { role: coordinator, instructions: p.md }\n---\n${head('Agent', 'task-default')}spec: { instructions: p.md }\n`;

function errors(spec: string): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'dop-kc-'));
  writeFileSync(join(dir, 'a.yaml'), `${BASE}---\n${head('Credential', 'kc', 'acme')}spec:\n${spec}`);
  writeFileSync(join(dir, 'p.md'), 'do it');
  const e = loadCatalogue(dir).entries.find((x) => x.kind === 'Credential' && x.name === 'kc')!;
  return e.errors;
}

describe('Credential kubeconfig, cluster in-cluster', () => {
  it('takes a ServiceAccount <namespace>/<name> and a ttl of 10m or more', () => {
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: hypersurgery-workers/dop-tfstate\n')).toEqual([]);
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: ns/sa.name-1\n  ttl: 30m\n')).toEqual([]);
  });

  it('needs kubeServiceAccount, refuses via, source, kube-system and a ttl under 10m', () => {
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n').join()).toContain('spec.kubeServiceAccount: required');
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: a/b\n  via: aws\n').join()).toContain('spec.via');
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: a/b\n  source: { store: x }\n').join()).toContain('spec.source');
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: kube-system/b\n').join()).toContain('kube-system');
    expect(errors('  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: a/b\n  ttl: 5m\n').join()).toContain('10m at least');
  });

  it('the schema refuses names Kubernetes would not take', () => {
    for (const bad of ['UPPER/sa', 'ns', 'ns/', '/sa', 'a/b/c', 'ns/-sa', 'n_s/sa']) {
      expect(errors(`  type: kubeconfig\n  cluster: in-cluster\n  kubeServiceAccount: "${bad}"\n`).length, bad).toBeGreaterThan(0);
    }
    expect(errors('  type: kubeconfig\n  cluster: incluster\n  kubeServiceAccount: a/b\n').length).toBeGreaterThan(0);
  });

  it('eks/gke still need via and never take kubeServiceAccount; other types never take it', () => {
    expect(errors('  type: kubeconfig\n  cluster: eks:staging\n').join()).toContain('spec.via: required');
    expect(errors('  type: kubeconfig\n  cluster: eks:staging\n  via: aws\n  kubeServiceAccount: a/b\n').join()).toContain('only for cluster in-cluster');
    expect(errors('  type: github-token\n  source: { store: gh }\n  kubeServiceAccount: a/b\n').join()).toContain('only for type kubeconfig');
  });
});
