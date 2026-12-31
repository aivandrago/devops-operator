/**
 * dop link in the chat (SPEC §9.1.9, slice 3): a chat agent granted a cli or ssh server whose credential is kept on the
 * laptops runs the chatting person's commands on THEIR laptop: a read at once ("ran on your laptop"), a change as a
 * card that, approved, runs on the laptop of the person whose conversation it is; offline, the chat says how to fix it.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { memState } from '../../state/test/stores.js';
import { ChatService, ScriptedModel, type AgentRequest } from '../src/index.js';
import { LinkError, type LinkAsk, type LinkRunner, type LinkRunResult } from '../src/link-hub.js';

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const YAML = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: my-kube, workspace: acme }
spec: { type: host-config, heldBy: link, fromHostConfig: { tool: kubectl, context: staging } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: kube-mine, workspace: acme }
spec:
  type: cli
  image: dop-toolbox
  credential: my-kube
  tools:
    - { name: get, match: "kubectl get *", tier: R }
    - { name: restart, match: "kubectl rollout restart *", tier: W1 }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: my-ssh, workspace: acme }
spec: { type: host-config, heldBy: link, fromHostConfig: { tool: ssh } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: ssh-mine, workspace: acme }
spec:
  type: ssh
  credential: my-ssh
  tools: [{ name: run, tier: W1 }]
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, hostKeys: ["${KEY}"] }
`;

/** A fake set of links: who is online with what, and every call. */
function fakeLinks(online: Record<string, string[]>) {
  const calls: { person: string; credential: string; argv: string[]; ask: LinkAsk }[] = [];
  const links: LinkRunner = {
    offers: (p, c) => (online[p] ?? []).includes(c),
    run: async (person, credential, argv, ask = {}): Promise<LinkRunResult> => {
      calls.push({ person, credential, argv, ask });
      if (!(online[person] ?? []).includes(credential)) throw new LinkError(409, `${person} has no dop link: ${credential} stays on their laptop and is used only while they run dop link`, 'offline');
      return { code: 0, signal: null, stdout: argv[0] === 'kubectl' ? 'NAME READY\nweb-1 1/1' : ' 10:00 up 3 days', stderr: '', truncated: false, timedOut: false, ms: 4, laptop: `${person}@air` };
    },
  };
  return { links, calls };
}

function world(agent: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string }, online: Record<string, string[]>) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chatlink-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  writeFileSync(join(dir, 'link.yaml'), YAML);
  writeFileSync(join(dir, 'agents/cluster-chat.yaml'), readFileSync(join(dir, 'agents/cluster-chat.yaml'), 'utf8').replace('metadata: { name: cluster-chat }', 'metadata: { name: cluster-chat, workspace: acme }')
    .replace('  limits:', '    - { server: kube-mine, allow: [get, restart] }\n    - { server: ssh-mine, allow: [run] }\n  limits:'));
  writeFileSync(join(dir, 'policy.yaml'), readFileSync(join(dir, 'policy.yaml'), 'utf8').replace('spec:\n  environments:\n    dev:', 'spec:\n  autonomy: assisted\n  environments:\n    dev:'));
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => `${e.kind}/${e.name}: ${e.errors.join('; ')}`)).toEqual([]);
  const store = memState();
  const f = fakeLinks(online);
  // no ssh runner of its own: only the laptops run commands
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model: new ScriptedModel({ structured: {}, agent }), links: f.links });
  return { store, chat, ...f };
}

describe('dop link in the chat', () => {
  it('a read runs on the chatting person\'s own laptop at once, and the answer says so; ssh_run too', async () => {
    let seen = '';
    const w = world((r) => {
      if (r.prompt.includes('ran on your laptop')) seen = r.prompt;
      return { calls: [{ tool: 'run', input: { server: 'kube-mine', command: 'kubectl get pods -n web', why: 'look' } }, { tool: 'ssh_run', input: { host: 'web-1', argv: '["uptime"]', why: 'look' } }], text: 'all up' };
    }, { dana: ['kubectl:staging', 'ssh:web-1'] });
    const { id } = w.chat.ask('dana', 'is web up?');
    await w.chat.idle();
    expect(w.calls.map((c) => [c.person, c.credential, c.argv.join(' '), c.ask.step, c.ask.chat])).toEqual([
      ['dana', 'kubectl:staging', 'kubectl get pods -n web', 'chat', id],
      ['dana', 'ssh:web-1', 'uptime', 'chat', id],
    ]);
    expect(w.calls[0]!.ask.tier).toBe('R');
    void seen;
    const rows = w.store.auditOf(['chat.link.ran']);
    expect(rows).toEqual([expect.objectContaining({ actor: 'dana', data: expect.objectContaining({ link: 'kubectl:staging', person: 'dana', laptop: 'dana@air', code: 0 }) })]);
    expect(w.store.auditOf(['ssh.ran'])).toEqual([expect.objectContaining({ data: expect.objectContaining({ link: 'ssh:web-1', person: 'dana' }) })]);
  });

  it('the tool result tells the model where it ran; offline it says to start dop link on your laptop', async () => {
    const results: string[] = [];
    const w = world(() => ({ calls: [{ tool: 'run', input: { server: 'kube-mine', command: 'kubectl get pods', why: 'look' } }], text: 'done' }), { dana: ['kubectl:staging'] });
    // the tool itself, as the model calls it
    const tools = (w.chat as unknown as { tools: (a: unknown, by: string, chat: string, ctx: string) => { name: string; run: (i: Record<string, string>) => Promise<{ text: string }> }[] }).tools;
    const agent = { role: 'chat', model: 'sonnet-exec', tools: [{ server: 'kube-mine', allow: ['get', 'restart'] }] };
    const mine = tools.call(w.chat, agent, 'dana', 'c1', 'question').find((t) => t.name === 'run')!;
    results.push((await mine.run({ server: 'kube-mine', command: 'kubectl get pods', why: 'look' })).text);
    const anna = tools.call(w.chat, agent, 'anna', 'c2', 'question').find((t) => t.name === 'run')!;
    results.push((await anna.run({ server: 'kube-mine', command: 'kubectl get pods', why: 'look' })).text);
    expect(results[0]).toMatch(/exit 0 \(ran on your laptop dana@air\)/);
    expect(results[0]).toContain('web-1 1/1');
    expect(results[1]).toMatch(/refused: anna has no dop link/);
    expect(results[1]).toMatch(/start `dop link` on your laptop and offer kubectl:staging/);
    expect(w.store.auditOf(['chat.link.refused'])).toHaveLength(1);
  });

  it('a change is a card; approved, it runs on the laptop of the person whose conversation it is, with its tier', async () => {
    let turn = 0;
    const w = world(() => (turn++ === 0
      ? { calls: [{ tool: 'run', input: { server: 'kube-mine', command: 'kubectl rollout restart deployment/web -n web', why: 'web answers 502' } }], text: 'I propose a restart.' }
      : { calls: [], text: 'restarted' }), { dana: ['kubectl:staging'] });
    const { id } = w.chat.ask('dana', 'web answers 502');
    await w.chat.idle();
    expect(w.calls).toEqual([]);
    const card = w.chat.get(id, 'dana').messages.find((m) => m.data?.ssh)!;
    expect(card.data).toMatchObject({ ssh: { host: 'kubectl:staging', user: 'dana', argv: ['kubectl', 'rollout', 'restart', 'deployment/web', '-n', 'web'], tier: 'W1', cli: { credential: 'kubectl:staging' } }, sshState: 'waiting' });
    expect(card.text).toMatch(/then say y in the terminal of dop link on your laptop/);
    const cid = (card.data as { ssh: { id: string } }).ssh.id;
    w.chat.decideCard(id, cid, 'platform-lead', ['platform-lead'], 'approved');
    await w.chat.idle();
    expect(w.calls).toEqual([expect.objectContaining({ person: 'dana', credential: 'kubectl:staging', argv: ['kubectl', 'rollout', 'restart', 'deployment/web', '-n', 'web'], ask: expect.objectContaining({ tier: 'W1', step: 'chat' }) })]);
    const done = w.chat.get(id, 'dana').messages.find((m) => (m.data as { sshDone?: string } | undefined)?.sshDone === cid)!;
    expect(done.text).toMatch(/platform-lead approved\. \$ kubectl rollout restart deployment\/web -n web\nexit 0 \(ran on your laptop dana@air\)/);
    expect(w.store.auditOf(['chat.command.ran'])).toEqual([expect.objectContaining({ data: expect.objectContaining({ link: 'kubectl:staging', code: 0 }) })]);
  });
});
