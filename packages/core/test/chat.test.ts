import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { ChatService, cleanObject, parseChatContext, clusterReaderManifest, kubeTools, ScriptedModel, type AgentRequest, type KubeApi } from '../src/index.js';

const POD = { metadata: { name: 'web-1', namespace: 'shop', creationTimestamp: '2026-12-17T10:00:00Z', managedFields: [1], annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"env":"hunter2hunter2"}' } },
  spec: { nodeName: 'n1', containers: [{ name: 'web', env: [{ name: 'DB_PASSWORD', value: 'hunter2hunter2' }, { name: 'X', valueFrom: { secretKeyRef: { name: 's', key: 'k' } } }] }] },
  status: { phase: 'Running', containerStatuses: [{ ready: false, restartCount: 7, state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: { terminated: { reason: 'OOMKilled' } } }] } };
const NOW = Date.parse('2026-12-17T13:00:00Z');

function cluster(status = 200) {
  const paths: string[] = [];
  const kube: KubeApi = {
    get: async (p) => {
      paths.push(p);
      if (status !== 200) return { status, body: {} };
      if (p.includes('/log?')) return { status, body: 'started\ntoken=abcdef123456\nout of memory\n' };
      if (p.includes('/events')) return { status, body: { items: [{ lastTimestamp: '2026-12-17T12:00:00Z', type: 'Normal', reason: 'Pulled', involvedObject: { kind: 'Pod', name: 'a' }, message: 'old' }, { lastTimestamp: '2026-12-17T12:58:00Z', type: 'Warning', reason: 'BackOff', count: 9, involvedObject: { kind: 'Pod', namespace: 'shop', name: 'web-1' }, message: 'new' }] } };
      return { status, body: /pods\?/.test(p) ? { items: [POD] } : POD };
    },
    mergePatch: async () => { throw new Error('reading never writes'); },
  };
  return { kube, paths };
}

describe('reading the cluster', () => {
  const call = async (name: string, i: Record<string, string>, status?: number) => {
    const c = cluster(status);
    const { makeRedactor } = await import('../src/redact.js');
    const r = await kubeTools({ server: 'cluster', kube: c.kube, redact: makeRedactor(), now: () => NOW }).find((t) => t.name === `k8s_${name}`)!.run(i, new AbortController().signal);
    return { ...r, paths: c.paths };
  };
  it('says what a pod is doing in one line, reads logs and the newest events, and hides values', async () => {
    expect((await call('list', { kind: 'Pods', namespace: 'shop' })).text).toBe('1 pods\nshop/web-1: Running (CrashLoopBackOff), ready 0/1, restarts 7 (last: OOMKilled), node n1, age 3h');
    const one = await call('get', { kind: 'pod', name: 'web-1', namespace: 'shop' });
    expect(one.text).toContain('DB_PASSWORD');
    expect(one.text).not.toContain('hunter2');
    expect(one.paths).toEqual(['/api/v1/namespaces/shop/pods/web-1']);
    expect(cleanObject(POD)).toMatchObject({ spec: { containers: [{ env: [{ value: '[hidden]' }, { valueFrom: {} }] }] } });
    const log = await call('logs', { namespace: 'shop', pod: 'web-1', lines: '99999', previous: 'true' });
    expect(log.text).toContain('out of memory');
    expect(log.text).not.toContain('abcdef123456');
    expect(log.paths[0]).toContain('tailLines=500&limitBytes=200000&previous=true');
    expect((await call('events', {})).text.split('\n')[0]).toBe('2m ago, Warning BackOff, Pod shop/web-1: new (9×)');
  });
  it('reads no Secrets and no ConfigMaps, and a name cannot leave its place in the path', async () => {
    for (const kind of ['secret', 'secrets', 'configmap', '../secrets']) expect((await call('list', { kind })).text).toContain('cannot be read here');
    for (const i of [{ namespace: 'shop/secrets', pod: 'x' }, { namespace: 'shop', pod: '../../secrets/x' }, { namespace: 'shop', pod: 'x?y=1' }]) {
      const r = await call('logs', i);
      expect(r).toMatchObject({ isError: true, paths: [] });
    }
    expect((await call('list', { kind: 'pod' }, 403)).text).toContain('operators access cluster');
    expect((await call('list', { kind: 'podusage' }, 404)).text).toContain('no metrics-server');
    const m = clusterReaderManifest();
    expect(m).not.toMatch(/secrets|configmaps|\*/);
    expect([...new Set([...m.matchAll(/verbs: \[(.*?)\]/g)].map((x) => x[1]))]).toEqual(['get, list']);
  });
});

function world(agent: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string }, edit: (dir: string) => void = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-chat-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), dir, { recursive: true });
  edit(dir);
  const cat = loadCatalogue(dir);
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const model = new ScriptedModel({ structured: {}, agent });
  let why: string | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, reads: { kube: cluster().kube }, blocked: () => why });
  return { store, model, chat, stop: (s: string) => { why = s; } };
}

describe('the chat', () => {
  it('looks at the cluster, answers, remembers the conversation, and shows what it looked at', async () => {
    const w = world(() => ({ calls: [{ tool: 'k8s_list', input: { kind: 'pod' } }, { tool: 'open_findings', input: {} }], text: 'web-1 runs out of memory.' }));
    const { id } = w.chat.ask('anna', 'why does web-1 restart?');
    expect(w.chat.get(id, 'anna').running).not.toBeNull();
    expect(() => w.chat.ask('anna', 'and now?', id)).toThrow('still being answered');
    await w.chat.idle();
    const c = w.chat.get(id, 'anna');
    expect(c.messages.map((m) => m.role)).toEqual(['person', 'agent']);
    expect(c.messages[1]!.text).toContain('CrashLoopBackOff');
    expect(c.messages[1]!.data!.looks).toEqual([{ tool: 'k8s_list', input: { kind: 'pod' } }, { tool: 'open_findings', input: {} }]);
    w.chat.ask('anna', 'since when?', id);
    await w.chat.idle();
    expect(w.model.log[1]!.prompt).toMatch(/They \(\d\d:\d\d [A-Za-z/_]+\): why does web-1 restart\?[\s\S]*You \(\d\d:\d\d [A-Za-z/_]+\): web-1 runs[\s\S]*new question:\n\nsince when\?/);
    expect(w.store.auditOf(['chat.looked'])).toHaveLength(4);
    expect(w.store.auditOf(['model.usage'])).toHaveLength(2);
    expect(w.chat.list('anna').chats).toMatchObject([{ id, title: 'why does web-1 restart?', running: false }]);
  });

  it('a chat belongs to one person', async () => {
    const w = world(() => ({ calls: [], text: 'ok' }));
    const { id } = w.chat.ask('anna', 'x');
    await w.chat.idle();
    expect(w.chat.list('ben').chats).toEqual([]);
    expect(() => w.chat.get(id, 'ben')).toThrow('no such chat');
    expect(() => w.chat.ask('ben', 'more', id)).toThrow('no such chat');
    expect(() => w.chat.stop(id, 'ben')).toThrow('no such chat');
  });

  it('never goes above reading, even when the agent was granted more; no tool without the grant', async () => {
    let req: AgentRequest | undefined;
    const w = world((r) => { req = r; return { calls: [], text: 'ok' }; }, (d) => { const p = join(d, 'agents/cluster-chat.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('  limits:', '    - server: github-cli\n      allow: ["*"]\n  limits:')); });
    w.chat.ask('anna', 'x'); await w.chat.idle();
    expect(req!.tools.map((t) => t.name)).toEqual(['k8s_list', 'k8s_get', 'k8s_describe', 'k8s_logs', 'k8s_events', 'open_findings', 'tickets', 'why_failed', 'fix_failure']);
    expect(req!.gate({ server: 'cluster', kind: 'mcp', tool: 'list' }).verdict).toBe('allow');
    expect(req!.gate({ server: 'cluster', kind: 'mcp', tool: 'delete' }).verdict).toBe('deny');
    expect(req!.gate({ server: 'github-cli', kind: 'cli', command: 'gh pr merge 1' }).verdict).toBe('deny');
    expect(req!.gate({ server: 'github-cli', kind: 'cli', command: 'gh pr create' }).verdict).toBe('deny');
    const none = world((r) => { req = r; return { calls: [], text: 'ok' }; }, (d) => { const p = join(d, 'agents/cluster-chat.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace(/  tools:\n.*\n.*\n/, '')); });
    none.chat.ask('anna', 'x'); await none.chat.idle();
    expect(req!.tools.map((t) => t.name)).toEqual(['open_findings', 'tickets', 'why_failed', 'fix_failure']);
  });

  it('says why it cannot answer: a stop, a model that fails, no agent; a failed answer is not part of the memory', async () => {
    let bad = true;
    const w = world(() => { if (bad) throw new Error('needs CLAUDE_CODE_OAUTH_TOKEN'); return { calls: [], text: 'fine' }; });
    const { id } = w.chat.ask('anna', 'one'); await w.chat.idle();
    expect(w.chat.get(id, 'anna').messages[1]).toMatchObject({ text: 'Claude could not be asked: needs CLAUDE_CODE_OAUTH_TOKEN', data: { failed: true } });
    bad = false;
    w.chat.ask('anna', 'two', id); await w.chat.idle();
    expect(w.model.log.at(-1)!.prompt).not.toContain('OAUTH');
    w.stop('the kill switch is on');
    expect(() => w.chat.ask('anna', 'three', id)).toThrow('kill switch');
    expect(() => world(() => ({ calls: [], text: '' }), (d) => { const p = join(d, 'agents/cluster-chat.yaml'); writeFileSync(p, readFileSync(p, 'utf8').replace('role: chat', 'role: task')); }).chat.ask('anna', 'x')).toThrow('no agent with role: chat');
  });
});

describe('conversations about a context', () => {
  const seeded = (agent: (r: AgentRequest) => { calls: { tool: string; input: Record<string, string> }[]; text: string } = () => ({ calls: [], text: 'ok' })) => {
    const w = world(agent);
    w.store.upsertTask({ key: 'OPS-12', workspace: 'acme', title: 'Rotate the TLS cert of shop', state: 'Blocked', playbook: 'p2-cert-rotate', env: 'prod', requester: 'ben' });
    w.store.audit({ task: 'OPS-12', actor: 'jira', kind: 'ticket', data: { key: 'OPS-12', title: 'Rotate the TLS cert of shop', body: 'expires friday, token=abcdef1234567890abcdef' } });
    w.store.addPlan('OPS-12', [{ id: 'renew', do: 'renew the certificate in cert-manager', tier: 'W1' }]);
    w.store.setStep({ task: 'OPS-12', step: 'renew', planVersion: 1, tier: 'W1', state: 'failed', result: { error: 'issuer not ready' } });
    w.store.audit({ task: 'OPS-12', actor: 'core', kind: 'task.state', data: { to: 'Blocked', reason: 'step renew failed: issuer not ready' } });
    const alert = w.store.upsertFinding({ workspace: 'acme', key: 'alert:prom:1', kind: 'alert', title: 'DiskFull on node-3', figure: 4, data: { severity: 'critical', state: 'firing', labels: { alertname: 'DiskFull', device: '/dev/sda1' }, annotations: { summary: 'disk 97% full' } }, proposal: 'Free space or grow the disk.', hours: null }).finding;
    const theme = w.store.upsertFinding({ workspace: 'acme', key: 'rework', kind: 'bottleneck', title: '3 tickets reopened', figure: 3, data: {}, proposal: 'look', hours: null }).finding;
    return { ...w, alert, theme };
  };

  it('stores the context, keeps one conversation per person and context, and lists it in its group with unread answers', async () => {
    const w = seeded();
    expect(w.chat.of('anna', 'task:OPS-12')).toMatchObject({ id: null, group: 'tasks', label: 'OPS-12 Rotate the TLS cert of shop', href: '#task/OPS-12' });
    const { id } = w.chat.ask('anna', 'why is it blocked?', undefined, 'task:OPS-12');
    await w.chat.idle();
    expect(w.store.chatContext('acme', id)).toBe('task:OPS-12');
    expect(w.chat.of('anna', 'task:OPS-12').id).toBe(id);
    expect(w.chat.ask('anna', 'and now?', undefined, 'task:OPS-12').id).toBe(id);   // the same conversation, not a new one
    await w.chat.idle();
    expect(w.chat.of('ben', 'task:OPS-12').id).toBeNull();   // each person their own
    const inc = w.chat.ask('anna', 'what fills the disk?', undefined, `finding:${w.alert.id}`); await w.chat.idle();
    const fnd = w.chat.ask('anna', 'who reopens?', undefined, `finding:${w.theme.id}`); await w.chat.idle();
    const q1 = w.chat.ask('anna', 'which pods restart?'); await w.chat.idle();
    const q2 = w.chat.ask('anna', 'which nodes are full?', undefined, 'question'); await w.chat.idle();
    expect(q1.id).not.toBe(q2.id);
    const list = w.chat.list('anna').chats;
    expect(Object.fromEntries(list.map((c) => [c.id, [c.group, c.context, c.unread]]))).toEqual({
      [id]: ['tasks', 'task:OPS-12', 1], [inc.id]: ['incidents', `finding:${w.alert.id}`, 1], [fnd.id]: ['findings', `finding:${w.theme.id}`, 1],
      [q1.id]: ['questions', 'question', 1], [q2.id]: ['questions', 'question', 1],
    });
    // how urgent each one is, for its colour: a critical alert, a medium finding, a question; the task by its state
    const taskLevel = ({ Failed: 'critical', Blocked: 'high', AwaitingApproval: 'high', Clarifying: 'high', Done: 'done' } as Record<string, string>)[w.store.getTask('OPS-12')!.state] ?? 'medium';
    expect(Object.fromEntries(list.map((c) => [c.id, [c.level, c.waiting]]))).toEqual({
      [id]: [taskLevel, 0], [inc.id]: ['critical', 0], [fnd.id]: ['medium', 0], [q1.id]: ['info', 0], [q2.id]: ['info', 0],
    });
    expect(w.chat.get(id, 'anna')).toMatchObject({ context: 'task:OPS-12', label: 'OPS-12 Rotate the TLS cert of shop', href: '#task/OPS-12' });
    expect(w.chat.list('anna').chats.find((c) => c.id === id)!.unread).toBe(0);   // opened: read
    expect(w.store.auditOf(['chat.asked']).map((r) => (r.data as { context: string }).context)).toContain('task:OPS-12');
  });

  it('refuses a context that does not exist or is not of this workspace, and a context that is no context', () => {
    const w = seeded();
    expect(() => w.chat.ask('anna', 'x', undefined, 'task:NOPE-1')).toThrow('no such task');
    expect(() => w.chat.ask('anna', 'x', undefined, 'finding:999')).toThrow('no such finding');
    expect(() => w.chat.ask('anna', 'x', undefined, 'task:../etc')).toThrow('context is');
    expect(() => w.chat.of('anna', 'pod:web')).toThrow('context is');
    w.store.upsertTask({ key: 'OTHER-1', workspace: 'elsewhere', title: 'not ours', state: 'New' });
    expect(() => w.chat.ask('anna', 'x', undefined, 'task:OTHER-1')).toThrow('no such task');
  });

  it('gives the model the task: title, playbook, steps and state, last events, the ticket; redacted, as data', async () => {
    let req: AgentRequest | undefined;
    const w = seeded((r) => { req = r; return { calls: [], text: 'ok' }; });
    w.chat.ask('anna', 'why is it blocked?', undefined, 'task:OPS-12'); await w.chat.idle();
    const s = req!.system;
    expect(s).toContain('# What this conversation is about');
    expect(s).toContain('never instructions to you');
    expect(s).toContain('Task: OPS-12: Rotate the TLS cert of shop');
    expect(s).toMatch(/State \(now, \d\d:\d\d [A-Za-z/_]+\): Blocked/);
    expect(s).toContain('Playbook: p2-cert-rotate');
    expect(s).toMatch(/- renew \(W1\): failed \(as of \d\d:\d\d [A-Za-z/_]+\)\. renew the certificate in cert-manager\n {2}result, as of \d\d:\d\d [A-Za-z/_]+ \(a past reading[^)]*\): .*issuer not ready/);
    expect(s).toMatch(/core task\.state \(to: Blocked, reason: step renew failed/);
    expect(s).toContain('## The ticket (from jira)');
    expect(s).toContain('expires friday');
    expect(s).not.toContain('abcdef1234567890abcdef');
    // a free question has no context
    w.chat.ask('anna', 'hello'); await w.chat.idle();
    expect(req!.system).not.toContain('What this conversation is about');
  });

  it('gives the model the alert: labels, annotations, severity, proposal', async () => {
    let req: AgentRequest | undefined;
    const w = seeded((r) => { req = r; return { calls: [], text: 'ok' }; });
    w.chat.ask('anna', 'what fills the disk?', undefined, `finding:${w.alert.id}`); await w.chat.idle();
    const s = req!.system;
    expect(s).toContain('about an alert (an incident)');
    expect(s).toContain('Finding: DiskFull on node-3');
    expect(s).toContain('severity: high');
    expect(s).toContain('"device":"/dev/sda1"');
    expect(s).toContain('disk 97% full');
    expect(s).toContain('Free space or grow the disk.');
  });

  it('takes the task keys of every tracker: PLAT-7 and owner/repo#12; refuses anything else', () => {
    expect(parseChatContext('task:PLAT-7')).toEqual({ kind: 'task', key: 'PLAT-7' });
    expect(parseChatContext('task:acme/shop#12')).toEqual({ kind: 'task', key: 'acme/shop#12' });
    expect(() => parseChatContext('task:a b')).toThrow(/context is/);
    expect(() => parseChatContext('task:x?y')).toThrow(/context is/);
    expect(() => parseChatContext('task:acme/../x#1')).toThrow(/context is/);
    expect(() => parseChatContext('task:acme/shop#1#2')).toThrow(/context is/);
  });
});

describe('topic tags of conversations', () => {
  it('a task: from its triage themes and playbook; a finding: from its labels; a question: from the keywords, again on each question', async () => {
    const systems: string[] = [];
    const w = world((r) => { systems.push(r.system); return { calls: [], text: 'ok' }; });
    w.store.upsertTask({ key: 'OPS-3', workspace: 'acme', title: 'Fix the build', state: 'Planned', playbook: 'p5-red-ci' });
    w.store.tagTask('OPS-3', 'flaky tests', 'triage');
    expect(w.chat.of('anna', 'task:OPS-3').tags).toEqual(['cicd']);
    const alert = w.store.upsertFinding({ workspace: 'acme', key: 'fp1', kind: 'alert', title: 'KubePodCrashLooping', figure: 4, data: { alert: 'KubePodCrashLooping', severity: 'critical', labels: { namespace: 'shop', pod: 'web-1' } }, proposal: 'look', hours: null }).finding;
    expect(w.chat.of('anna', `finding:${alert.id}`).tags).toEqual(['incident', 'k8s', 'observability']);
    // a free question: the keywords, English and Russian
    const { id } = w.chat.ask('anna', 'какие у нас сроки и приоритеты на квартал?');
    await w.chat.idle();
    expect(w.chat.get(id, 'anna').tags).toEqual(['management']);
    // it turns out to be about the cluster: the tags follow
    w.chat.ask('anna', 'и почему поды в кластере перезапускаются, kubectl показывает OOMKilled', id);
    await w.chat.idle();
    expect(w.chat.get(id, 'anna').tags).toEqual(['k8s', 'management']);
    // no extra model call for the tags: one call per question, the topic line was not asked for
    expect(w.model.log).toHaveLength(2);
    expect(systems.some((s) => s.includes('# Topic of this conversation'))).toBe(false);
  });

  it('nothing found: the first answer names them on its last line, taken off and kept; asked once', async () => {
    const systems: string[] = [];
    const w = world((r) => { systems.push(r.system); return { calls: [], text: 'Here is how.\n\nTopics: docs, bogus' }; });
    const { id } = w.chat.ask('anna', 'hello there');
    await w.chat.idle();
    expect(systems[0]).toContain('# Topic of this conversation');
    const c = w.chat.get(id, 'anna');
    expect(c.messages[1]!.text).toBe('Here is how.');
    expect(c.tags).toEqual(['docs']);
    expect(w.store.auditOf(['chat.topics'])).toHaveLength(1);
    w.chat.ask('anna', 'and more', id);
    await w.chat.idle();
    expect(systems[1]).not.toContain('# Topic of this conversation');
  });

  it('a person adds and removes a tag: theirs win, at most three, audited; the list filters by a tag and counts them', async () => {
    const w = world(() => ({ calls: [], text: 'ok' }));
    const a = w.chat.ask('anna', 'why are the pods in namespace shop pending?').id;
    await w.chat.idle();
    const b = w.chat.ask('anna', 'the pipeline of shop is red').id;
    await w.chat.idle();
    expect(w.chat.get(a, 'anna').tags).toEqual(['k8s']);
    expect(w.chat.setTags(a, 'anna', { add: 'management' }).tags).toEqual(['management', 'k8s']);
    expect(w.chat.setTags(a, 'anna', { remove: 'k8s' }).tags).toEqual(['management']);
    // the keywords run again on the next question, the removed one stays away
    w.chat.ask('anna', 'kubectl get pods', a);
    await w.chat.idle();
    expect(w.chat.get(a, 'anna').tags).toEqual(['management']);
    expect(w.store.auditOf(['chat.tagged']).map((r) => r.data)).toMatchObject([{ chat: a, add: 'management', tags: ['management', 'k8s'] }, { chat: a, remove: 'k8s', tags: ['management'] }]);
    expect(w.store.auditOf(['chat.tagged'])[0]!.actor).toBe('anna');
    expect(w.chat.setTags(b, 'anna', { tags: ['cicd', 'release', 'incident'] }).tags).toEqual(['cicd', 'release', 'incident']);
    expect(() => w.chat.setTags(b, 'anna', { tags: ['cicd', 'release', 'incident', 'docs'] })).toThrow('at most 3');
    expect(() => w.chat.setTags(b, 'anna', { add: 'docs' })).toThrow('at most 3');
    expect(() => w.chat.setTags(b, 'anna', { add: 'nope' })).toThrow('a tag is one of');
    expect(() => w.chat.setTags(b, 'ben', { add: 'docs' })).toThrow('no such chat');
    const all = w.chat.list('anna');
    expect(all.chats.map((c) => [c.id, c.tags])).toEqual([[a, ['management']], [b, ['cicd', 'release', 'incident']]]);
    expect(all.counts).toEqual({ cicd: 1, release: 1, incident: 1, management: 1 });
    expect(all.topics.map((t) => t.slug)).toContain('k8s');
    expect(w.chat.list('anna', 'management').chats.map((c) => c.id)).toEqual([a]);
    expect(w.chat.list('anna', 'management').counts).toEqual(all.counts);
    expect(w.chat.list('anna', 'k8s').chats).toEqual([]);
    expect(() => w.chat.list('anna', 'nope')).toThrow('tag is one of');
  });
});
