/**
 * dop link end to end, in one process: a real core API with device sign-in, the real `dop link` client signed in as
 * dana on a FAKE laptop home, a stub CLI in place of kubectl, and a task of dana's whose step runs
 * `kubectl version --client` through her link. Then: another person's task cannot use it, Ctrl+C ends it and dop
 * refuses at once, and the dashboard's line shows the link. No credential value is anywhere.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { ApiServer, ApiTokens, ApiUsers, DeviceLogins, LinkHub, Operator, ScriptedModel, Settings, stepAt, totp, type Script, type TriageAnswer } from '@devops-operator/core';
import { memConfig, memState } from '../../state/test/stores.js';
import { CredStore } from '../src/tui/creds.js';
import { link, type LinkExec } from '../src/link.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const KUBE_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJsaW5rLWZha2UifQ.ZmFrZS1zaWduYXR1cmUtZmFrZQ';

let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

const triage = (): TriageAnswer => ({
  summary: 'check the staging cluster', playbook: 'p6-terraform-change', environment: 'staging',
  inputs: [{ name: 'repo', value: 'acme/infra' }, { name: 'environment', value: 'staging' }, { name: 'change', value: 'node group to m7i.xlarge' }], questions: [], tags: ['node pool resize'],
});
const SSH_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
type Calls = { tool: string; input: Record<string, string> }[];
const script = (calls: Calls = [{ tool: 'run', input: { server: 'kube-mine', command: 'kubectl version --client' } }]): Script => ({
  structured: {
    triage: () => triage(),
    plan: (req) => ({ steps: ((req.schema as { properties: { steps: { items: { properties: { id: { enum: string[] } } } } } }).properties.steps.items.properties.id.enum).map((id) => ({ id, detail: `detail for ${id}` })), risks: [], rollback: 'none' }),
    report: () => ({ outcome: 'done', summary: 'checked', links: [] }),
  },
  agent: (req) => (req.prompt.includes('Plan step plan') ? { calls, text: 'checked the client' } : { calls: [], text: 'ok' }),
  costUsd: 0.01,
});

/** The example catalogue plus a credential each person keeps on their laptop and a cli server that uses it. */
function catalogue() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-link-cat-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'link.yaml'), [
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: Credential', 'metadata: { name: my-kube, workspace: acme }',
    'spec: { type: host-config, heldBy: link, fromHostConfig: { tool: kubectl, context: staging } }', '---',
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: ToolServer', 'metadata: { name: kube-mine, workspace: acme }',
    'spec:', '  type: cli', '  image: dop-toolbox', '  credential: my-kube', '  tools:',
    '    - { name: version, match: "kubectl version *", tier: R }', '    - { name: get, match: "kubectl get *", tier: R }', '---',
    // an ssh server whose key stays on each person's laptop: its hosts are their ssh:<host name>
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: Credential', 'metadata: { name: my-ssh, workspace: acme }',
    'spec: { type: host-config, heldBy: link, fromHostConfig: { tool: ssh } }', '---',
    'apiVersion: dop.hypersurgery.dev/v1alpha1', 'kind: ToolServer', 'metadata: { name: ssh-mine, workspace: acme }',
    'spec:', '  type: ssh', '  credential: my-ssh', '  tools: [{ name: run, tier: W1 }]', '  ssh:', '    hosts:',
    `      - { name: web-1, address: web-1.example.com, user: dop, hostKeys: ["${SSH_KEY}"] }`, '',
  ].join('\n'));
  const agent = join(dir, 'agents', 'terraform-specialist.yaml');
  writeFileSync(agent, readFileSync(agent, 'utf8').replace('  tools:\n', '  tools:\n    - server: kube-mine\n      allow: [version, get]\n    - server: ssh-mine\n      allow: [run]\n'));
  const cat = loadCatalogue(dir);
  expect(cat.ok, JSON.stringify(cat.errors ?? cat)).toBe(true);
  return { dir, cat };
}

async function stand(calls?: Calls) {
  const { dir, cat } = catalogue();
  const store = memState();
  const config = memConfig();
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c),
    operator: { resumeSource: (n, by) => op!.resumeSource(n, by), waitingOnSources: () => op!.waitingOnSources() } });
  const links = new LinkHub({ workspace: 'acme', audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  const hostRan: string[][] = [];
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script(calls)), workspace: 'acme', owner: 'test', links,
    runner: async (argv) => { hostRan.push(argv); return { code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }; } });
  let clock = Date.now();
  const users = new ApiUsers(join(dir, 'api-users.json'), () => clock);
  const seeds = new Map(['dana', 'anna'].map((n) => [n, users.add(n, ['platform-lead']).secret]));
  const devices = new DeviceLogins(join(dir, 'device-sessions.json'), { audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  links.alive = (person, session) => devices.sessions(person).some((x) => x.id === session);
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, workspace: 'acme', tokens: new ApiTokens(join(dir, 'api-tokens.json')), users, devices, links, pollMs: 20 });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) }, ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null }; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  const signIn = async (name: string) => {
    clock += 30_000;
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: totp(seeds.get(name)!, stepAt(clock)) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  /** The device sign-in of `name`'s terminal, kept in a client CredStore as dop login keeps it. */
  const terminal = async (name: string) => {
    const st = (await call('POST', '/api/device/start', { body: { device: `${name}-mac` } })).json;
    const cookie = await signIn(name);
    expect((await call('POST', '/api/device/approve', { cookie, body: { code: st.userCode } })).status).toBe(200);
    const t = (await call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json;
    expect(t.status).toBe('ok');
    const creds = new CredStore({ dir: join(mkdtempSync(join(tmpdir(), 'dop-link-creds-')), 'dop'), keychain: null });
    creds.save({ url: base, name: t.name, device: t.device, session: t.session, access: t.access, refresh: t.refresh, accessUntil: t.accessUntil, refreshUntil: t.refreshUntil }, 'test');
    return { creds, cookie, token: t.access as string };
  };
  return { store, op, links, call, signIn, terminal, base, hostRan, settings };
}

/** A laptop home with one kube context (a made-up token in it) and an ssh Host. */
function laptopHome(o: { ssh?: boolean } = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'dop-link-laptop-'));
  if (o.ssh) { mkdirSync(join(home, '.ssh'), { recursive: true }); writeFileSync(join(home, '.ssh', 'config'), 'Host web-one\n  HostName web-1.example.com\n  User dana\n  IdentityFile ~/.ssh/id_ed25519\n'); }
  mkdirSync(join(home, '.kube'), { recursive: true });
  writeFileSync(join(home, '.kube', 'config'), ['apiVersion: v1', 'kind: Config', 'current-context: staging', 'contexts:', '- name: staging', '  context: { cluster: staging, user: dana }',
    'users:', '- name: dana', `  user: { token: "${KUBE_TOKEN}" }`, ''].join('\n'));
  return home;
}

const until = async (f: () => boolean, ms = 5000) => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

describe('dop link end to end', () => {
  it('dana links her laptop; her task runs kubectl version --client there; anna\'s task cannot; Ctrl+C ends it at once', async () => {
    const s = await stand();
    const dana = await s.terminal('dana');
    const home = laptopHome();
    const ran: { argv: string[]; env: Record<string, string> }[] = [];
    const exec: LinkExec = async (argv, o) => { ran.push({ argv, env: o.env }); return { code: 0, stdout: 'Client Version: v1.31.0\nKustomize Version: v5.4.2\n', stderr: '', timedOut: false }; };
    const ctrlC = new AbortController();
    const out: string[] = [], err: string[] = [];
    const done = link(['--offer', 'kubectl:staging', '--laptop', 'dana-air'], { out: (x) => out.push(x), err: (x) => err.push(x), creds: dana.creds, home, env: { PATH: '/usr/bin', HOME: home }, exec, signal: ctrlC.signal });
    await until(() => s.links.view('dana')?.state === 'online' && out.length > 0); // the hub knows first, the terminal prints on the answer
    expect(out[0]).toBe(`Linked to ${s.base} as dana, laptop dana-air: 1 credential (kubectl:staging).`);

    // the dashboard's line (Connections → My sign-ins)
    const me = await s.call('GET', '/api/me/link', { cookie: dana.cookie });
    expect(me.json).toMatchObject({ off: false, link: { laptop: 'dana-air', state: 'online', credentials: [{ id: 'kubectl:staging', detail: 'cluster staging, user dana, current' }] } });
    // only a terminal makes a link: the dashboard and API tokens cannot
    expect((await s.call('POST', '/api/link/v1/hello', { cookie: dana.cookie, body: {} })).status).toBe(403);

    // dana's task: the step's command runs on her laptop, through the link; nothing on core's host
    s.op.intake({ key: 'PLAT-71', title: 'check staging', body: 'is the client fine?', requester: 'dana' });
    const r1 = await s.op.run('PLAT-71');
    expect(r1.state).toBe('AwaitingApproval');
    expect(ran.map((x) => x.argv)).toEqual([['kubectl', '--context=staging', 'version', '--client']]);
    expect(ran[0]!.env).toMatchObject({ HOME: home, PATH: '/usr/bin' });
    expect(s.hostRan).toEqual([]);
    const runRow = s.store.auditOf(['run'], { task: 'PLAT-71' }).at(-1)!;
    expect(runRow.data).toMatchObject({ argv: ['kubectl', 'version', '--client'], code: 0, link: 'kubectl:staging', server: 'kube-mine' });
    const linkRow = s.store.auditOf(['link.run']).at(-1)!;
    expect(linkRow.data).toMatchObject({ person: 'dana', credential: 'kubectl:staging', task: 'PLAT-71', step: 'plan', code: 0, laptop: 'dana-air' });
    await until(() => out.some((x) => /PLAT-71 · plan \(R\)  kubectl:staging  kubectl version --client {2}→ exit 0/.test(x)));

    // anna's task with the same server: her own link is needed, dana's is never used
    s.op.intake({ key: 'PLAT-72', title: 'check staging too', body: 'please', requester: 'anna' });
    await s.op.run('PLAT-72');
    expect(ran).toHaveLength(1);
    expect(s.store.auditOf(['run'], { task: 'PLAT-72' }).at(-1)!.data).toMatchObject({ link: 'kubectl:staging', code: null, refused: expect.stringMatching(/anna has no dop link/) });

    // Ctrl+C: the link ends, dop shows it offline and refuses at once
    ctrlC.abort();
    expect(await done).toBe(0);
    expect(out.at(-1)).toMatch(/^Link ended .*dop no longer uses the credentials of this laptop\.$/);
    expect(s.links.view('dana')).toMatchObject({ state: 'offline', why: expect.stringMatching(/ended on the laptop/) });
    expect((await s.call('GET', '/api/me/link', { cookie: dana.cookie })).json.link.state).toBe('offline');
    s.op.intake({ key: 'PLAT-73', title: 'again', body: 'once more', requester: 'dana' });
    await s.op.run('PLAT-73');
    expect(ran).toHaveLength(1);
    expect(s.store.auditOf(['run'], { task: 'PLAT-73' }).at(-1)!.data).toMatchObject({ refused: expect.stringMatching(/dop link of dana \(dana-air\) is offline/) });

    // no value of the laptop anywhere in dop: not in the audit, not in what the API shows
    const everything = JSON.stringify(s.store.auditRows()) + JSON.stringify(me.json);
    expect(everything).not.toContain(KUBE_TOKEN);
    expect(s.store.verifyAudit().ok).toBe(true);
    expect(err).toEqual([]);
  });

  it('without --offer and without a terminal nothing is offered; an unknown name is refused before any call', async () => {
    const s = await stand();
    const dana = await s.terminal('dana');
    const home = laptopHome();
    const err: string[] = [];
    expect(await link([], { out: () => {}, err: (x) => err.push(x), creds: dana.creds, home, env: { HOME: home } })).toBe(2);
    expect(err[0]).toMatch(/no terminal to ask in/);
    expect(await link(['--offer', 'kubectl:prod'], { out: () => {}, err: (x) => err.push(x), creds: dana.creds, home, env: { HOME: home } })).toBe(2);
    expect(err[1]).toMatch(/not found on this laptop/);
    // asked in the terminal, the answer "none": no link
    const out: string[] = [];
    expect(await link([], { out: (x) => out.push(x), err: () => {}, ask: async () => 'none', creds: dana.creds, home, env: { HOME: home } })).toBe(0);
    expect(out.at(-1)).toBe('Nothing selected: nothing is offered, no link is made.');
    expect(s.links.view('dana')).toBeUndefined();
    // --list sends nothing and needs no sign-in
    const list: string[] = [];
    expect(await link(['--list', '--json'], { out: (x) => list.push(x), err: () => {}, creds: new CredStore({ dir: join(home, 'none'), keychain: null }), home, env: { HOME: home } })).toBe(0);
    expect(JSON.parse(list[0]!).items).toEqual([{ id: 'kubectl:staging', tool: 'kubectl', name: 'staging', detail: 'cluster staging, user dana, current' }]);
    expect(list[0]).not.toContain(KUBE_TOKEN);
  });

  it('ssh_run through the link: dana\'s own Host web-one (an alias of dop\'s web-1) and key; W1 asks her in the terminal', async () => {
    const s = await stand([{ tool: 'ssh_run', input: { host: 'web-1', argv: '["uptime"]', why: 'is the load fine' } }]);
    const dana = await s.terminal('dana');
    const home = laptopHome({ ssh: true });
    const ran: { argv: string[]; cfg?: string }[] = [];
    const exec: LinkExec = async (argv) => {
      if (argv[0] === 'ssh' && argv[1] === '-G') { ran.push({ argv }); return { code: 0, stdout: `user dana\nhostname web-1.example.com\nport 22\nidentityfile ~/.ssh/id_ed25519\n`, stderr: '', timedOut: false }; }
      ran.push({ argv, ...(argv[1] === '-F' ? { cfg: readFileSync(argv[2]!, 'utf8') } : {}) });
      return { code: 0, stdout: argv[0] === 'ssh' ? ' 10:00:01 up 3 days,  load average: 0.10\n' : 'deployment.apps/web restarted\n', stderr: '', timedOut: false };
    };
    const answers = ['y', 'n'];
    const asked: string[] = [];
    const ctrlC = new AbortController();
    const out: string[] = [];
    const done = link(['--offer', 'kubectl:staging', '--alias', 'ssh:web-one=web-1', '--laptop', 'dana-air'], {
      out: (x) => out.push(x), err: () => {}, ask: async (q) => { asked.push(q); return answers.shift() ?? 'n'; }, creds: dana.creds, home, env: { PATH: '/usr/bin', HOME: home }, exec, signal: ctrlC.signal,
    });
    await until(() => s.links.view('dana')?.state === 'online' && out.length > 0);
    expect(out[0]).toBe(`Linked to ${s.base} as dana, laptop dana-air: 2 credentials (kubectl:staging, ssh:web-1 = ssh:web-one here).`);
    expect(s.links.view('dana')!.credentials.map((c) => c.id)).toEqual(['kubectl:staging', 'ssh:web-1']);

    // the task's step: ssh_run uptime (R) on web-1, on dana's laptop, with her account and key, only the pinned key
    s.op.intake({ key: 'PLAT-74', title: 'load on web-1', body: 'is it fine?', requester: 'dana' });
    await s.op.run('PLAT-74');
    expect(ran.map((x) => x.argv.slice(0, 2))).toEqual([['ssh', '-G'], ['ssh', '-F']]);
    expect(ran[0]!.argv).toEqual(['ssh', '-G', 'web-one']);
    expect(ran[1]!.argv.slice(3)).toEqual(['-T', 'dop-web-1', '--', 'uptime']);
    expect(ran[1]!.cfg).toContain('  HostName web-1.example.com\n  User dana\n');
    expect(ran[1]!.cfg).toContain('StrictHostKeyChecking yes');
    const sshRow = s.store.auditOf(['ssh.ran'], { task: 'PLAT-74' }).at(-1)!;
    expect(sshRow.data).toMatchObject({ server: 'ssh-mine', host: 'web-1', argv: ['uptime'], code: 0, link: 'ssh:web-1', person: 'dana' });
    expect(sshRow.data.user).toBeUndefined();
    expect(s.store.auditOf(['link.run']).at(-1)!.data).toMatchObject({ credential: 'ssh:web-1', host: 'web-1', task: 'PLAT-74', tier: 'R' });
    expect(asked).toEqual([]); // R: nobody is asked

    // a W1 command (the policy allowed it before): the terminal asks; y runs it, n refuses it
    const r1 = await s.links.run('dana', 'kubectl:staging', ['kubectl', 'rollout', 'restart', 'deploy/web', '-n', 'shop'], { task: 'PLAT-75', step: 'apply', tier: 'W1' });
    expect(r1.stdout).toBe('deployment.apps/web restarted\n');
    expect(asked[0]).toContain('PLAT-75 · apply (W1) wants to run with kubectl:staging:\n    kubectl rollout restart deploy/web -n shop\n  Run it here? [y/N] (no answer in 120 s = no): ');
    expect(s.store.auditOf(['link.approved']).at(-1)!.data).toMatchObject({ person: 'dana', credential: 'kubectl:staging', task: 'PLAT-75', step: 'apply', tier: 'W1', by: 'dana' });
    await expect(s.links.run('dana', 'kubectl:staging', ['kubectl', 'rollout', 'restart', 'deploy/web', '-n', 'shop'], { task: 'PLAT-75', step: 'apply', tier: 'W1' })).rejects.toThrow(/said no in the terminal/);
    expect(s.store.auditOf(['link.refused']).at(-1)!.data).toMatchObject({ by: 'dana in the terminal', approval: 'no' });
    expect(ran.filter((x) => x.argv[0] === 'kubectl')).toHaveLength(1);
    ctrlC.abort();
    expect(await done).toBe(0);
  });

  it('Settings → People shows the line with the count only; the person (or an admin) ends the link and the laptop stops', async () => {
    const s = await stand();
    const dana = await s.terminal('dana');
    const anna = await s.signIn('anna');
    const home = laptopHome();
    const err: string[] = [];
    const done = link(['--offer', 'kubectl:staging', '--laptop', 'dana-air'], { out: () => {}, err: (x) => err.push(x), creds: dana.creds, home, env: { HOME: home }, exec: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }) });
    await until(() => s.links.view('dana')?.state === 'online');
    const ppl = await s.call('GET', '/api/people', { cookie: anna });
    expect(ppl.json.links).toBe(true);
    expect(ppl.json.people.find((u: { name: string }) => u.name === 'dana').link).toMatchObject({ laptop: 'dana-air', state: 'online', credentials: 1 });
    expect(ppl.json.people.find((u: { name: string }) => u.name === 'anna').link).toBeUndefined();
    expect(JSON.stringify(ppl.json)).not.toContain('kubectl:staging');
    // anna does not manage people here (no people directory with a code on this stand): she cannot end dana's link
    expect((await s.call('POST', '/api/people/dana/link/end', { cookie: anna, body: {} })).status).toBe(403);
    expect((await s.call('POST', '/api/people/dana/link/end', { token: dana.token, body: {} })).status).toBe(200);
    expect(await done).toBe(1);
    expect(err.join('\n')).toContain('dop ended this link: ended in dop by you');
    expect(s.links.view('dana')).toMatchObject({ state: 'offline', why: 'ended in dop by you' });
    expect(s.store.auditOf(['link.ended']).at(-1)!.data).toMatchObject({ person: 'dana', by: 'dana' });
    expect((await s.call('POST', '/api/people/dana/link/end', { token: dana.token, body: {} })).status).toBe(409);
  });

  it('Move to my laptop: only my own stored sign-ins, only while my link offers the same name, confirmed by name', async () => {
    const s = await stand();
    const cred = (name: string, context: string) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Credential', metadata: { name, workspace: 'acme' }, spec: { type: 'host-config', fromHostConfig: { tool: 'kubectl', context } } });
    expect(s.settings.save({ doc: cred('dana-staging', 'staging') }, 'dana').status).toBe('running');
    expect(s.settings.save({ doc: cred('anna-staging', 'staging') }, 'anna').status).toBe('running');
    const dana = await s.terminal('dana');
    // not linked yet: listed, not movable now
    let me = (await s.call('GET', '/api/me/link', { cookie: dana.cookie })).json;
    expect(me.movable).toEqual([{ credential: 'dana-staging', link: 'kubectl:staging', kind: 'reference', offered: false, what: expect.any(String) }]);
    expect((await s.call('POST', '/api/me/link/move', { cookie: dana.cookie, body: { credential: 'dana-staging', confirm: 'dana-staging' } })).json.error).toMatch(/does not offer kubectl:staging now: start dop link/);
    const home = laptopHome();
    const ctrlC = new AbortController();
    const done = link(['--offer', 'kubectl:staging'], { out: () => {}, err: () => {}, creds: dana.creds, home, env: { HOME: home }, exec: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }), signal: ctrlC.signal });
    await until(() => s.links.view('dana')?.state === 'online');
    me = (await s.call('GET', '/api/me/link', { cookie: dana.cookie })).json;
    expect(me.movable).toEqual([expect.objectContaining({ credential: 'dana-staging', offered: true })]);
    expect(me).toMatchObject({ delegation: false, delegations: [], delegatedToMe: [] });
    // anna's sign-in is not dana's to move; a wrong confirmation does nothing
    expect((await s.call('POST', '/api/me/link/move', { cookie: dana.cookie, body: { credential: 'anna-staging', confirm: 'anna-staging' } })).status).toBe(404);
    expect((await s.call('POST', '/api/me/link/move', { cookie: dana.cookie, body: { credential: 'dana-staging', confirm: 'yes' } })).status).toBe(400);
    const mv = await s.call('POST', '/api/me/link/move', { cookie: dana.cookie, body: { credential: 'dana-staging', confirm: 'dana-staging' } });
    expect(mv.status).toBe(200);
    expect(mv.json).toMatchObject({ credential: 'dana-staging', link: 'kubectl:staging', status: 'running' });
    expect((s.settings.catalogue.find('Credential', 'dana-staging', 'acme')!.resource as { spec: unknown }).spec).toMatchObject({ type: 'host-config', heldBy: 'link', fromHostConfig: { tool: 'kubectl', context: 'staging' } });
    expect((await s.call('GET', '/api/me/link', { cookie: dana.cookie })).json.movable).toEqual([]);
    expect(s.store.auditOf(['link.moved']).at(-1)!.data).toMatchObject({ credential: 'dana-staging', link: 'kubectl:staging', from: 'reference', status: 'running' });
    // delegation is off in this profile
    expect((await s.call('POST', '/api/me/link/delegations', { cookie: dana.cookie, body: { credential: 'kubectl:staging', to: ['anna'], hours: 2 } })).status).toBe(403);
    ctrlC.abort();
    expect(await done).toBe(0);
  });
});
