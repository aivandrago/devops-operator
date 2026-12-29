/**
 * A profile of its own for the agent Tools tests (no example resources): a GitHub App credential with three
 * repositories, a GitHub CLI server that uses it, a GitHub MCP server without a sign-in, an agent with no tools, one
 * that reads, and a chat agent. A real serve with a person signed in with a one-time code; two-person rule off.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

export const TOOLS_PROFILE = `apiVersion: dop.hypersurgery.dev/v1alpha1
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
  never: ["delete a repository"]
  budgets: { usdPerTask: 3, usdPerDay: 10 }
  wip: 1
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: sonnet-exec }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gh-app, workspace: acme }
spec: { type: github-app, appId: 123456, source: { keychain: gh-app-key }, repositories: [acme/api, acme/web, acme/ops] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gh-tools, workspace: acme }
spec:
  type: cli
  image: dop-toolbox
  credential: gh-app
  egress: [github.com, api.github.com]
  tools:
    - { name: read, match: "gh pr view * | gh pr list * | gh run view *", tier: R }
    - { name: inspect, match: "git status * | git log *", tier: R }
    - { name: push, match: "git push origin *", tier: W0 }
    - { name: merge, match: "gh pr merge *", tier: W1 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: gh-mcp, workspace: acme }
spec:
  type: mcp-http
  url: https://api.githubcopilot.com/mcp/
  tools:
    - { name: "get_*", tier: R }
    - { name: "list_*", tier: R }
    - { name: create_pull_request, tier: W1 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: fixer, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Fix red CI.
    Open a pull request, never merge.
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: reviewer, workspace: acme }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Review pull requests.
    Only read.
  tools: [{ server: gh-tools, allow: [read, inspect] }]
  credentials: [gh-app]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: helper, workspace: acme }
spec:
  role: chat
  model: sonnet-exec
  instructions: |
    Answer questions.
    Briefly.
`;

/**
 * `extra`: more documents of the profile (the Connect tests add a second server on the same credential). `toolGrants`:
 * the Policy's approvals.toolGrants; `propose` keeps every tool switch a proposal (the tests of the proposal path),
 * the default lets anna's switches apply at once (docs/settings.md "Tool switches").
 */
export async function toolsWorld(extra = '', o: { toolGrants?: 'direct' | 'propose' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-agent-tools-'));
  const res = join(dir, 'res');
  mkdirSync(res);
  const profile = o.toolGrants ? TOOLS_PROFILE.replace('  wip: 1\n', `  wip: 1\n  approvals: { toolGrants: ${o.toolGrants} }\n`) : TOOLS_PROFILE;
  writeFileSync(join(res, 'all.yaml'), extra ? `${profile}---\n${extra}` : profile);
  const common = ['--agents', res, '--data', join(dir, 'data'), '--ws', 'acme'];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  process.env.DOP_TWO_PERSON = 'false';
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  delete process.env.DOP_TWO_PERSON;
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}
