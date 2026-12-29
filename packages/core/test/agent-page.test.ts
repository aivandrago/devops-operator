/**
 * One Agent page (owner 2026-12-29): POST /api/agents/<name>/save is one change set over the agent
 * (model, the level of each connection), its playbooks and its connections' credentials, through saveBundle. Levels:
 * Off, Read (R), Write (R + W0), W1-ask (R + W0 + W1); a level never gives a tool the server does not have at that
 * tier. `dry` checks the parts and says whether it needs approval; for an approver with the two-person rule off a
 * change whose only W1 parts are the agent's grants is in force at once.
 */
import { describe, expect, it } from 'vitest';
import { agentChangeSet, pageLevelOf, pagePresets } from '../src/index.js';
import { served } from './agent-page-harness.js';

const H = (kind: string, name: string, ws = true) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}${ws ? ', workspace: acme' : ''} }\n`;
const PROFILE = [
  `${H('Workspace', 'acme', false)}spec: { title: ACME, policy: default, model: sonnet-exec }`,
  `${H('Policy', 'default', false)}spec:\n  environments: { dev: { W0: auto, W1: approve } }\n  approvers: { W1: [platform-lead] }`,
  `${H('ModelConfig', 'sonnet-exec', false)}spec: { model: claude-sonnet-5-5, route: subscription }`,
  `${H('ModelConfig', 'opus-plan', false)}spec: { model: claude-opus-5-5, route: subscription }`,
  `${H('Credential', 'gitea')}spec: { type: gitea-token, source: { store: gitea }, repositories: [acme/api], writeRepositories: [acme/api] }`,
  `${H('ToolServer', 'gitea')}spec: { type: gitea, credential: gitea, tools: [{ name: pulls, tier: R }, { name: comment, tier: W0 }, { name: issue_state, tier: W1 }] }`,
  `${H('Agent', 'developer')}spec:\n  role: task\n  model: sonnet-exec\n  instructions: |\n    Fix things.\n    Open pull requests.\n  tools: [{ server: gitea, allow: [pulls] }]`,
  `${H('Playbook', 'code-change')}spec:\n  title: Code change\n  agent: developer\n  match: { hints: [fix] }\n  steps:\n    - { id: read, do: read the code, tier: R, checkout: { host: gitea, repo: "{{repo}}" } }\n    - { id: pr, do: open the pull request, tier: W0, output: { kind: pull-request, host: gitea, repo: "{{repo}}" } }`,
].join('\n---\n');

describe('the Agent page: one change set', () => {
  it('levels map to the server\'s tiers; custom is anything else', () => {
    const spec = { type: 'gitea', credential: 'gitea', tools: [{ name: 'pulls', tier: 'R' }, { name: 'comment', tier: 'W0' }, { name: 'issue_state', tier: 'W1' }] } as never;
    expect(pagePresets(spec)).toEqual({ read: ['pulls'], w0: ['pulls', 'comment'], write: ['pulls', 'comment', 'issue_state'] });
    expect(['', 'pulls', 'pulls,comment', 'pulls,comment,issue_state', 'comment'].map((x) => pageLevelOf(x ? x.split(',') : [], spec))).toEqual(['off', 'read', 'w0', 'write', 'custom']);
    expect(() => agentChangeSet({ agent: 'a', agentDoc: { spec: { role: 'task', model: 'm', instructions: 'x' } } as never, servers: new Map([['ro', { type: 'gitea', tools: [{ name: 'pulls', tier: 'R' }] } as never]]), creds: new Map(), credDoc: () => undefined, playbookAgent: () => undefined, models: new Set(['m']), workspace: 'acme' }, { tools: [{ server: 'ro', level: 'w0' }] })).toThrow('ro has no W0 writes: pick Read or W1-ask');
  });

  it('model, a level, a repository and a job in one Save; dry says what it needs; direct for an approver', async () => {
    const w = await served(PROFILE);
    const body = {
      model: 'opus-plan',
      tools: [{ server: 'gitea', level: 'w0' }],
      scopes: [{ credential: 'gitea', repositories: ['acme/api', 'acme/web'], writeRepositories: ['acme/api', 'acme/web'] }],
      playbooks: [{ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Playbook', metadata: { name: 'code-change', workspace: 'acme' }, spec: { ...w.spec('Playbook', 'code-change'), title: 'Code change from an issue' } }],
    };
    const dry = await w.call('POST', '/api/agents/developer/save', { ...body, dry: true });
    expect(dry.status).toBe(200);
    expect((dry.json!.items as { kind: string; ok: boolean }[]).map((i) => `${i.kind}:${i.ok}`)).toEqual(['Credential:true', 'Agent:true', 'Playbook:true']);
    expect(w.spec<{ model: string }>('Agent', 'developer').model).toBe('sonnet-exec');
    const r = await w.call('POST', '/api/agents/developer/save', body);
    expect(r.status).toBe(200);
    expect(r.json!.status).toBe('running');
    const a = w.spec<{ model: string; tools: { server: string; allow: string[] }[] }>('Agent', 'developer');
    expect(a.model).toBe('opus-plan');
    expect(a.tools).toEqual([{ server: 'gitea', allow: ['pulls', 'comment'] }]);
    expect(w.spec<{ repositories: string[] }>('Credential', 'gitea').repositories).toEqual(['acme/api', 'acme/web']);
    expect(w.spec<{ title: string }>('Playbook', 'code-change').title).toBe('Code change from an issue');
    expect(w.settings.proposals()).toEqual([]);
    // Off of the connection its jobs sign in with is refused, with the reason; the workspace default model saves
    const off = await w.call('POST', '/api/agents/developer/save', { model: null, tools: [{ server: 'gitea', level: 'off' }] });
    expect(off.status).toBe(422);
    expect(String(off.json!.error)).toContain('breaks Playbook/code-change: spec.steps[0].checkout: agent developer has no Gitea connection to sign in with');
    expect((await w.call('POST', '/api/agents/developer/save', { model: null })).json).toMatchObject({ status: 'running' });
    expect(w.spec<{ model?: string }>('Agent', 'developer').model).toBe('sonnet-exec');
    // refused: an unknown model, a job of another agent, a credential the agent does not use
    expect((await w.call('POST', '/api/agents/developer/save', { model: 'nope' })).status).toBe(422);
    expect((await w.call('POST', '/api/agents/developer/save', { playbooks: [{ kind: 'Playbook', metadata: { name: 'x' }, spec: { agent: 'other', steps: [] } }] })).status).toBe(422);
    expect((await w.call('POST', '/api/agents/developer/save', { scopes: [{ credential: 'gitea', repositories: ['acme/x'] }] })).status).toBe(422);
    expect((await w.call('POST', '/api/agents/nobody/save', { model: null })).status).toBe(404);
  });
});
