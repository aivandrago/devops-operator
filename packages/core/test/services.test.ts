import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { servicesView } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function catalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-svc-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'gitea.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, repositories: [platform/infra] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea-read, workspace: acme }
spec: { type: gitea, credential: gitea }
`);
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => e.errors)).toEqual([]);
  return cat;
}

describe('services: one place for every outside service', () => {
  const cat = catalogue();
  const base = { workspace: 'acme', catalogue: cat, intakes: [{ name: 'platform-jira', type: 'jira', connected: false, note: 'no jira connection for https://example.atlassian.net' }], health: [] };

  it('a connection that was never stored is "never set up" with a Set up link, not failing', () => {
    const v = servicesView({ ...base, connections: [] });
    const g = v.services.find((s) => s.id === 'conn:gitea')!;
    expect(g.state).toBe('unset');
    expect(g.setup).toBe('#connect/gitea?token=gitea');
    expect(g.reason).toContain('never set up');
    expect(g.items.map((x) => `${x.kind}/${x.name}:${x.state}`)).toEqual(['Credential/gitea:unset', 'ToolServer/gitea-read:unset']);
    expect(g.items[1]!.tools!.every((t) => t.tier === 'R')).toBe(true);
    const jira = v.services.find((s) => s.id === 'intake:jira')!;
    expect(jira.state).toBe('unset');
    expect(jira.items[0]!.reason).toContain('no jira connection');
    expect(v.summary.unset).toBeGreaterThanOrEqual(2);
  });

  it('a stored connection whose test fails is failing; a passing one is ok', () => {
    const bad = servicesView({ ...base, connections: [{ name: 'gitea', provider: 'gitea', title: 'Gitea', public: {}, test: { ok: false, note: 'HTTP 401', at: 5 } }], health: [{ credential: 'gitea', ok: true, checked: 'root', at: 4, ms: 1 }] });
    const g = bad.services.find((s) => s.id === 'conn:gitea')!;
    expect(g.state).toBe('failing');
    expect(g.reason).toBe('the connection test fails: HTTP 401');
    expect(bad.services[0]!.state).toBe('failing'); // the worst first
    const good = servicesView({ ...base, connections: [{ name: 'gitea', provider: 'gitea', title: 'Gitea', public: {}, test: { ok: true, note: 'ok', at: 5 } }], health: [{ credential: 'gitea', ok: true, checked: 'root', at: 4, ms: 1 }] });
    expect(good.services.find((s) => s.id === 'conn:gitea')!.state).toBe('ok');
  });

  it('a Claude subscription has no free test: it says when it last worked', () => {
    const conns = [{ name: 'claude', provider: 'claude', title: 'Claude', public: { route: 'subscription' } }];
    const never = servicesView({ ...base, connections: conns }).services.find((s) => s.id === 'conn:claude')!;
    expect(never.items.some((x) => x.kind === 'ModelConfig' && x.reason.includes('not used yet'))).toBe(true);
    const used = servicesView({ ...base, connections: conns, modelLastUsed: 1000 }).services.find((s) => s.id === 'conn:claude')!;
    expect(used.state).toBe('ok');
    expect(used.connection!.testable).toBe(false);
    expect(used.reason).toContain('last worked in a task');
  });

  it('the own cluster, other clusters and operators: tool servers and sources, a source that is off says so', () => {
    const v = servicesView({ ...base, connections: [] }).services;
    expect(v.find((s) => s.id === 'cluster')!.items.find((x) => x.name === 'cluster')!.tools).toHaveLength(4);
    expect(v.find((s) => s.id === 'clusters')!.items.map((x) => x.name)).toEqual(expect.arrayContaining(['eks-staging', 'skt-staging', 'subnet-aws-org']));
    expect(v.find((s) => s.id === 'operators')!.items).toEqual([{ kind: 'Source', name: 'alert-prom-staging', state: 'off', reason: 'switched off in Settings' }]);
  });
});
