/**
 * Sources → Discover in a real serve (docs/discover.md): the host helper in this process (DOP_HOST_HELPER=local) over
 * a FAKE home folder, never a real one. The view groups the findings, a re-run shows the diff, ticked drafts become
 * proposals that wait (nothing in force, nothing approved), memory pieces become proposed facts on the node their text
 * names, once. No secret value of the fixture is in any answer, log line or file of the data folder.
 */
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { serve } from '../src/serve.js';
import { run } from '../src/main.js';
import { HOME, SECRETS, SECRET_VALUES, TREE, fakeHome } from '../../core/test/discover-fixture.js';
import { guardRealClouds, offline } from './no-real-cloud.js';

const guard = guardRealClouds();
afterAll(() => { guard.restore(); expect(guard.hits).toEqual([]); });

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

const noSecret = (what: string, t: string) => { for (const s of SECRET_VALUES) expect(t.includes(s), `${what}: a secret leaked (${s.slice(0, 8)}…)`).toBe(false); };
function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); const s = statSync(p); return s.isDirectory() ? filesUnder(p) : s.isFile() ? [p] : []; });
}

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-discover-api-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'tree.yaml'), TREE);
  const root = join(dir, 'host');
  fakeHome(root);
  const token = 'd'.repeat(40);
  const vars = { DOP_CLOUD_POLLER: 'off', DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead', DOP_HOST_HELPER: 'local', DOP_HOST_ROOT: root, DOP_HOST_HOME: HOME };
  Object.assign(process.env, vars);
  const ac = new AbortController();
  let done!: Promise<number>;
  const logs: string[] = [];
  const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: (s) => logs.push(s), err: (s) => logs.push(s) }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
  for (const k of Object.keys(vars)) delete process.env[k];
  const url = `http://127.0.0.1:${port}`;
  const H = { Authorization: `Bearer ${token}`, 'X-DOP': '1', 'Content-Type': 'application/json' };
  const bodies: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: H, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const t = await r.text();
    bodies.push(t);
    return { status: r.status, j: JSON.parse(t) as any };
  };
  return { dir, root, logs, call, bodies, stop: async () => { ac.abort(); await done; } };
}

describe('Sources → Discover, the API', () => {
  it('view, proposals that wait, the diff, memory import with dedup; no secret anywhere', async () => {
    const w = await world();
    try {
      const v = await w.call('GET', '/api/discover');
      expect(v.status).toBe(200);
      const groups = v.j.groups.map((g: { id: string }) => g.id);
      expect(groups).toEqual(['cloud', 'kubernetes', 'code', 'trackers', 'servers', 'containers', 'identity', 'claude-mcp', 'claude-permissions', 'claude-memory']);
      expect(v.j.seen).toBeNull();
      expect(v.j.counts.new).toBe(v.j.counts.findings);
      const drafts = v.j.groups.flatMap((g: any) => g.findings.flatMap((f: any) => f.drafts));
      const plan = (key: string) => drafts.find((d: any) => d.key === key);
      expect(plan('Credential/gh-anna-dev')).toMatchObject({ plan: 'new', doc: { metadata: { workspace: 'acme' } } });
      expect(plan('Policy/default')).toMatchObject({ plan: 'changed', tier: 'W1' });
      expect(plan('Policy/default').doc.spec.permissions.map((r: any) => r.id)).toEqual(expect.arrayContaining(['claude-allow-kubectl-get-any', 'claude-deny-rm-rf-any']));

      const picks = ['Credential/gh-anna-dev', 'Credential/aws-prod-read', 'Credential/mcp-jira-secret', 'ToolServer/mcp-jira', 'Policy/default', 'Credential/kube-prod-admin', 'CloudAccount/aws-ops-account'];
      const p = await w.call('POST', '/api/discover/propose', { picks });
      expect(p.status).toBe(200);
      expect(p.j.failed).toEqual([]);
      expect(p.j.proposals.map((x: any) => `${x.kind}/${x.name}`).sort()).toEqual([...picks].sort());
      // proposals of the usual path: waiting, none in force, none approved by discover
      const props = (await w.call('GET', '/api/config/proposals')).j as any[];
      for (const k of picks) expect(props.some((x) => `${x.kind}/${x.name}` === k), k).toBe(true);
      const again = await w.call('GET', '/api/discover');
      const d2 = again.j.groups.flatMap((g: any) => g.findings.flatMap((f: any) => f.drafts));
      for (const k of picks) expect(d2.find((d: any) => d.key === k)?.plan, k).toBe('waiting');
      expect(again.j.seen).not.toBeNull();
      expect(again.j.counts).toMatchObject({ new: 0, changed: 0, removed: 0 });
      // proposing again is refused per resource, not duplicated
      expect((await w.call('POST', '/api/discover/propose', { picks: ['Credential/gh-anna-dev'] })).j).toMatchObject({ proposals: [], skipped: [expect.stringMatching(/waits already/)] });
      expect((await w.call('POST', '/api/discover/propose', { picks: 'all' })).status).toBe(400);

      // the machine changes: a new gh host, an ssh host gone, a kube context changed
      appendFileSync(join(w.root, HOME, '.config/gh/hosts.yml'), 'git.example.org:\n  user: anna2\n');
      writeFileSync(join(w.root, HOME, '.ssh/config'), 'Host bastion\n  HostName bastion.acme.example\n  User anna\n  IdentityFile ~/.ssh/id_ed25519\n');
      const kc = readFileSync(join(w.root, HOME, '.kube/config'), 'utf8').replace('namespace: shop', 'namespace: checkout');
      writeFileSync(join(w.root, HOME, '.kube/config'), kc);
      const diff = (await w.call('GET', '/api/discover')).j;
      expect(diff.counts).toMatchObject({ new: 1, changed: 1, removed: 1 });
      expect(diff.removed).toEqual([{ id: 'ssh:host:db-1', title: 'SSH: db-1' }]);
      const all = diff.groups.flatMap((g: any) => g.findings);
      expect(all.find((f: any) => f.id === 'gh:host:git.example.org').change).toBe('new');
      expect(all.find((f: any) => f.id === 'kube:context:staging').change).toBe('changed');
      expect((await w.call('POST', '/api/discover/seen', {})).status).toBe(200);
      expect((await w.call('GET', '/api/discover')).j.counts).toMatchObject({ new: 0, changed: 0, removed: 0 });

      // memory: a preview with the node each piece goes to; secret-looking pieces only listed
      const m = (await w.call('GET', '/api/discover/memory')).j;
      const c = (t: string) => m.candidates.find((x: any) => x.title === t);
      expect(c('Shop deploys')).toMatchObject({ node: 'service:shop', as: 'fact', imported: false });
      expect(c('Runbook')).toMatchObject({ node: 'org:payments', as: 'doc' });
      expect(c('CLAUDE.md (~/.claude)')).toMatchObject({ node: 'org:acme-co' });
      expect(c('Reply style')).toMatchObject({ node: null, as: 'preference' });
      expect(m.skipped.map((s: any) => s.title)).toEqual(expect.arrayContaining(['DB access', 'Contact', 'CLAUDE.md (~/src/shop): Secrets']));
      const items = m.candidates.map((x: any) => ({ hash: x.hash }));
      // an edit that adds a secret is refused
      const edited = items.map((x: any) => (x.hash === c('Runbook').hash ? { ...x, text: `Runbook token: ${'ghp_'}${'Ab9'.repeat(13)}` } : x));
      const imp = (await w.call('POST', '/api/discover/memory/import', { items: edited })).j;
      expect(imp.facts.length).toBe(m.candidates.filter((x: any) => x.as !== 'preference').length - 1);
      expect(imp.preferences).toEqual(['Reply style']);
      expect(imp.skipped).toEqual([expect.stringMatching(/^Runbook: looks like a secret/)]);
      const kp = (await w.call('GET', '/api/knowledge/proposals')).j as any[];
      const shop = kp.find((f) => f.text.startsWith('Shop deploys:'));
      expect(shop).toMatchObject({ node: 'service:shop', status: 'proposed', source: { kind: 'import', note: 'laptop memory: ~/.claude/projects/-home-anna-src-shop/memory/shop-deploys.md' } });
      // the same again: nothing new (by content hash)
      const re = (await w.call('POST', '/api/discover/memory/import', { items: m.candidates.map((x: any) => ({ hash: x.hash })) })).j;
      expect(re.facts.filter((id: number) => imp.facts.includes(id))).toEqual([]);
      expect(re.facts).toHaveLength(1); // only the Runbook, now without the edit
      expect(re.skipped.filter((s: string) => /imported already/.test(s)).length).toBe(imp.facts.length + 1);
      expect((await w.call('GET', '/api/discover/memory')).j.candidates.every((x: any) => x.imported)).toBe(true);

      // the one rule: no secret value in any answer, log, or file of the data folder (state, config, discover.json, audit)
      for (const b of w.bodies) noSecret('API answer', b);
      noSecret('serve log', w.logs.join('\n'));
      for (const f of filesUnder(join(w.dir, 'data'))) noSecret(f, readFileSync(f).toString('latin1'));
      const audit: string[] = [];
      await run(['audit', 'export', join(w.dir, 'data', 'acme')], { out: (s) => audit.push(s), err: () => undefined });
      noSecret('audit', audit.join('\n'));
      expect(audit.join('\n')).toContain('discover.proposed');
    } finally { await w.stop(); }
  }, 60_000);

  it('Propose all: what each draft becomes (safe, admin-looking, secret by reference, skipped with why), one batch, nothing twice', async () => {
    const w = await world();
    try {
      const drafts = async () => (await w.call('GET', '/api/discover')).j.groups.flatMap((g: any) => g.findings.flatMap((f: any) => f.drafts));
      let ds = await drafts();
      const bulk = (k: string) => ds.find((d: any) => d.key === k)?.bulk;
      expect(bulk('Credential/aws-prod-read')).toEqual({ as: 'safe' });
      expect(bulk('Credential/aws-prod-admin')).toEqual({ as: 'admin' });
      expect(bulk('Credential/kube-prod-admin')).toEqual({ as: 'admin' });
      expect(bulk('Credential/mcp-jira-secret')).toEqual({ as: 'secret' });
      expect(bulk('Credential/gh-github-acme-example-anna')).toMatchObject({ skip: expect.stringMatching(/keychain/), action: { href: '#connect' } });
      expect(bulk('ToolServer/mcp-atlassian')).toMatchObject({ skip: expect.stringMatching(/OAuth/) });
      expect(bulk('ToolServer/mcp-github')).toMatchObject({ skip: expect.stringMatching(/Docker image/) });
      expect(bulk('CloudAccount/aws-ops-account')).toMatchObject({ skip: expect.stringMatching(/federation/) });
      // one already in force (saved as it is): nothing to propose for it
      const gh = ds.find((d: any) => d.key === 'Credential/gh-anna-dev');
      expect((await w.call('POST', '/api/config/save', { doc: gh.doc, why: 'connected before' })).status).toBe(200);
      ds = await drafts();
      expect(ds.find((d: any) => d.key === 'Credential/gh-anna-dev')).toMatchObject({ plan: 'same' });
      expect(bulk('Credential/gh-anna-dev')).toBeUndefined();
      const picks = [...new Set(ds.filter((d: any) => d.bulk && 'as' in d.bulk).map((d: any) => d.key as string))];
      expect(picks.length).toBeGreaterThan(5);
      const p = (await w.call('POST', '/api/discover/propose', { picks })).j;
      expect(p.failed).toEqual([]);
      expect(p.proposals.map((x: any) => `${x.kind}/${x.name}`).sort()).toEqual([...picks].sort());
      // nothing approved, and a second Propose all finds nothing left
      ds = await drafts();
      expect(ds.filter((d: any) => d.bulk && 'as' in d.bulk)).toEqual([]);
      for (const k of picks) expect(ds.find((d: any) => d.key === k)?.plan, k).toBe('waiting');
      const props = (await w.call('GET', '/api/config/proposals')).j as any[];
      expect(props.filter((x) => picks.includes(`${x.kind}/${x.name}`)).length).toBe(picks.length);
    } finally { await w.stop(); }
  }, 60_000);

  it('without a host helper (a dop on a server): 404 with --send, then a scan sent from the machine, proposals, forget; no secret anywhere', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-discover-off-'));
    const root = join(dir, 'host');
    fakeHome(root);
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    const token = 'e'.repeat(40);
    Object.assign(process.env, { DOP_TOKEN: token, DOP_TOKEN_NAME: 'anna', DOP_TOKEN_ROLES: 'platform-lead', DOP_CLOUD_POLLER: 'off' });
    const ac = new AbortController();
    let done!: Promise<number>;
    const logs: string[] = [];
    const port = await new Promise<number>((r) => { done = serve(['--listen', '127.0.0.1:0', '--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none'], { out: (x) => logs.push(x), err: (x) => logs.push(x) }, { signal: ac.signal, onListen: r, cloudFetch: offline }); });
    for (const k of ['DOP_TOKEN', 'DOP_TOKEN_NAME', 'DOP_TOKEN_ROLES', 'DOP_CLOUD_POLLER']) delete process.env[k];
    const bodies: string[] = [];
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'X-DOP': '1', 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const t = await r.text();
      bodies.push(t);
      return { status: r.status, j: JSON.parse(t) as any };
    };
    try {
      const off = await call('GET', '/api/discover');
      expect(off.status).toBe(404);
      expect(off.j.error).toMatch(/dop discover --send/);
      // the scan as `dop discover --json` prints it on the person's machine, with one planted secret
      const out: string[] = [];
      expect(await run(['discover', '--json', '--root', root, '--home', HOME], { out: (x) => out.push(x), err: () => undefined })).toBe(0);
      const scan = JSON.parse(out.join('\n'));
      const planted = scan.findings.find((f: any) => f.id === 'ssh:host:web-1') ?? scan.findings.at(-1);
      planted.facts.push(`password ${SECRETS.mcpHeader}`);
      const up = await call('POST', '/api/discover/upload', { scan });
      expect(up.status).toBe(200);
      expect(up.j.findings).toBe(scan.findings.length - 1);
      expect(up.j.dropped).toBe(1);
      const v = await call('GET', '/api/discover');
      expect(v.status).toBe(200);
      expect(v.j.source).toBe('upload');
      expect(v.j.problems.some((x: string) => x.startsWith(`dropped ${planted.id}: a value looks like a secret (in facts.`))).toBe(true);
      const drafts = v.j.groups.flatMap((g: any) => g.findings.flatMap((f: any) => f.drafts));
      // credentials by reference need the helper at use time: shown, not ticked, said
      const host = drafts.filter((d: any) => d.kind === 'Credential' && d.doc.spec.type === 'host-config');
      expect(host.length).toBeGreaterThan(0);
      expect(host.every((d: any) => d.hostOnly === true && d.checked === false)).toBe(true);
      expect(drafts.some((d: any) => d.kind === 'Policy' && !d.hostOnly)).toBe(true);
      // the memory import stays with the helper
      expect((await call('GET', '/api/discover/memory')).status).toBe(404);
      // proposals wait as usual
      const pick = drafts.find((d: any) => d.kind === 'Policy').key;
      const p = await call('POST', '/api/discover/propose', { picks: [pick] });
      expect(p.status).toBe(200);
      expect(p.j.proposals).toHaveLength(1);
      expect((await call('GET', '/api/config/proposals')).j.some((x: any) => x.id === p.j.proposals[0].id)).toBe(true);
      // proposing marked the scan as seen: the same scan again shows nothing new
      expect((await call('GET', '/api/discover')).j.counts.new).toBe(0);
      // not JSON of a scan
      expect((await call('POST', '/api/discover/upload', { scan: { hello: 1 } })).status).toBe(400);
      expect((await call('POST', '/api/discover/forget', {})).j.forgotten).toBe(true);
      expect((await call('GET', '/api/discover')).status).toBe(404);
      for (const b of bodies) noSecret('API answer', b);
      noSecret('serve log', logs.join('\n'));
      for (const f of filesUnder(join(dir, 'data'))) noSecret(f, readFileSync(f).toString('latin1'));
    } finally { ac.abort(); await done; }
  }, 60_000);
});

describe('discover and up --discover, the CLI', () => {
  it('discover lists names only; --print lists the read-only mounts; up --discover --dry-run writes the override as your user', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dop-discover-cli-'));
    fakeHome(root);
    const out: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(`ERR ${s}`) };
    expect(await run(['discover', '--root', root, '--home', HOME], io)).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('AWS: profile prod-admin');
    expect(text).toMatch(/! .*looks like an admin role/);
    expect(text).toContain('+ would propose Credential gh-anna-dev');
    noSecret('discover output', text);
    out.length = 0;
    expect(await run(['discover', '--print', '--root', root, '--home', HOME, '--paths', 'aws,kube,claude'], io)).toBe(0);
    expect(out[0]).toMatch(/^dop local up --discover would mount \d+ paths, read-only, into the host helper only:$/);
    expect(out.join('\n')).toContain(`${HOME}/.aws/`);
    expect(out.join('\n')).not.toContain('.config/gh');
    out.length = 0;
    const kit = mkdtempSync(join(tmpdir(), 'dop-kit-'));
    writeFileSync(join(kit, 'compose.yaml'), 'services: {}\n');
    expect(await run(['local', 'up', '--discover', '--dry-run', '-f', join(kit, 'compose.yaml'), '--root', root, '--home', HOME, '--paths', 'aws,claude'], io)).toBe(0);
    const y = out.join('\n');
    expect(y).toMatch(/user: "\d+:\d+"/);
    expect(y).toContain(`"${HOME}/.aws:/host/root${HOME}/.aws:ro"`);
    expect(y).toContain('DOP_HOST_HELPER: unix:///run/dop-host/helper.sock');
    expect(y).not.toMatch(/\.ssh|\.jsonl|credentials\.json/);
    // the override is valid YAML
    const { parseOne } = await import('@devops-operator/resources');
    expect(parseOne(y).error).toBeUndefined();
  });
});
