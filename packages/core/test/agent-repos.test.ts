/**
 * Add repo to connection (SPEC §8.1): POST /api/agents/<name>/repos puts a repository into what an agent may read (or
 * write in) through one of its connections, as one change set: the credential's lists, and a grant that narrows the
 * server to some repositories. The credential saves like any credential change; a widened grant is W1, in force at
 * once for a person who may approve it (two-person rule off). Already there: 409.
 */
import { describe, expect, it } from 'vitest';
import { served } from './agent-page-harness.js';

const PROFILE = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { title: ACME, policy: default }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec:
  environments: { dev: { W0: auto, W1: approve } }
  approvers: { W1: [platform-lead] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: sonnet-exec }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: [acme/api], writeRepositories: [acme/api] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gitea, workspace: acme }
spec: { type: gitea, credential: gitea, tools: [{ name: pulls, tier: R }, { name: comment, tier: W0 }] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: developer, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Fix things.
    Open pull requests.
  tools: [{ server: gitea, allow: [pulls], repositories: [acme/api] }]
`;

describe('Add repo to connection', () => {
  it('the credential and the narrowing grant take it in one change; write adds writeRepositories; twice is 409', async () => {
    const w = await served(PROFILE);
    const r = await w.call('POST', '/api/agents/developer/repos', { via: 'gitea', repo: 'acme/web', write: true });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'running' });
    expect(w.spec<{ repositories: string[]; writeRepositories: string[] }>('Credential', 'gitea')).toMatchObject({ repositories: ['acme/api', 'acme/web'], writeRepositories: ['acme/api', 'acme/web'] });
    expect(w.spec<{ tools: { repositories: string[] }[] }>('Agent', 'developer').tools[0]!.repositories).toEqual(['acme/api', 'acme/web']);
    expect(w.settings.proposals()).toEqual([]);
    expect((await w.call('POST', '/api/agents/developer/repos', { via: 'gitea', repo: 'acme/web', write: true })).status).toBe(409);
    // through the credential's name as well; a read only adds to repositories
    expect((await w.call('POST', '/api/agents/developer/repos', { via: 'gitea', repo: 'acme/docs' })).status).toBe(200);
    expect(w.spec<{ writeRepositories: string[] }>('Credential', 'gitea').writeRepositories).toEqual(['acme/api', 'acme/web']);
    expect((await w.call('POST', '/api/agents/nobody/repos', { via: 'gitea', repo: 'acme/x' })).status).toBe(404);
  });
});
