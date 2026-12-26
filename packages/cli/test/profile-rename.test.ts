import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConnectionStore, openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const cookie = (r: Response) => /dop_session=[^;]+/.exec(r.headers.get('set-cookie') ?? '')?.[0] ?? '';
const SECRET = 'lin_api_rename-test-secret-123';

/** The folder of the examples with Workspace acme renamed to `to` (acme kept as a former name), or back. */
function renameFolder(agents: string, from: string, to: string, title: string) {
  for (const f of ['workspaces.yaml', 'credentials.yaml', 'intake.yaml', 'policy.yaml', 'sources.yaml', 'models.yaml']) {
    const p = join(agents, f);
    if (!existsSync(p)) continue;
    let s = readFileSync(p, 'utf8').replace(new RegExp(`workspace: ${from} }`, 'g'), `workspace: ${to} }`);
    if (f === 'workspaces.yaml') {
      s = s.replace(`metadata: { name: ${from} }`, `metadata: { name: ${to} }`)
        .replace(/title: .*\(main job\)|title: Hypersurgery/, `title: ${title}`)
        .replace(/\n {2}aliases: \[[a-z, ]*\]/, '')
        .replace('  keychainPrefix: devops-operator/acme/', `  aliases: [${from}]\n  keychainPrefix: devops-operator/acme/`);
    }
    writeFileSync(p, s);
  }
}

// SQLite files moved; the record mode's refusal is the case below
const RECORD = process.env.DOP_STORE === 'kurwa' || process.env.DOP_STORE === 'kurwa-embedded';   // the record mode: no SQLite files

describe.skipIf(RECORD)('renaming a profile (Workspace spec.aliases)', () => {
  let stop: (() => Promise<unknown>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; });

  async function up(dir: string, args: string[] = ['--ws', 'all']) {
    const ac = new AbortController();
    const err: string[] = [];
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => {
      done = serve(['--listen', '127.0.0.1:0', '--every', '1s', ...args, '--store-key', join(dir, 'k'), '--agents', join(dir, 'agents'), '--data', join(dir, 'data'), '--model', 'none'],
        { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: r });
      void done.then(() => r(0));
    });
    stop = async () => { ac.abort(); const c = await done; stop = undefined; return c; };
    const url = `http://127.0.0.1:${port}`;
    return { url, err: () => err.join('\n'), done, stop: () => stop!() };
  }

  it('moves the data, keeps tokens, connections, the kill switch and old addresses working, and moves back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rn-'));
    const agents = join(dir, 'agents');
    const data = join(dir, 'data');
    cpSync(EXAMPLES, agents, { recursive: true });
    const key = randomBytes(32);
    writeFileSync(join(dir, 'k'), `${key.toString('base64')}\n`, { mode: 0o600 });
    const common = ['--agents', agents, '--data', data, '--model', 'none'];
    const cli = async (args: string[]) => { const out: string[] = []; const err: string[] = []; const code = await run([...args, ...common], { out: (s) => out.push(s), err: (s) => err.push(s) }); return { code, out: out.join('\n'), err: err.join('\n') }; };
    const token = (await cli(['api', 'token', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme'])).out.split('\n')[0]!;
    const mcp = (await cli(['api', 'token', 'add-mcp', 'bot', '--scopes', 'work:report', '--ws', 'acme'])).out.split('\n')[0]!;
    expect(token).toMatch(/^dop_/);

    // a first run: config.db is made from the folder; the kill switch on, a task, a decision, a connection
    let s = await up(dir);
    const c = cookie(await fetch(`${s.url}/w/acme/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }));
    expect((await fetch(`${s.url}/w/acme/api/kill`, { method: 'POST', headers: { Cookie: c, 'X-DOP': '1', 'Content-Type': 'application/json' }, body: '{"on":true,"reason":"rename test"}' })).status).toBe(200);
    await s.stop();
    {
      const st = openProfileState(data, 'acme');
      st.upsertTask({ key: 'T-1', workspace: 'acme', title: 'one task', state: 'New', pins: { 'Agent/acme/coordinator': 'h1', 'Agent/_shared/x': 'h2' } });
      st.addDecision({ workspace: 'acme', once: 'q1', createdBy: 'bot', title: 'A question', question: 'yes?', options: [{ id: 'yes', label: 'Yes' }], allowText: false, urgency: 'normal', answerers: [], tags: [] } as never);
      st.audit({ actor: 'core', kind: 'cred.probe', data: { workspace: 'acme', credential: 'gh-app', ok: true } });
      st.close();
      const db = new DatabaseSync(join(data, 'acme', 'config.db'));
      new ConnectionStore(db, 'acme', () => key).put({ name: 'linear', provider: 'linear', public: { site: 'x' }, secret: { token: SECRET }, by: 'anna' });
      db.close();
    }
    const chainBefore = openProfileState(data, 'acme');
    const auditCount = chainBefore.auditRows(1, 1_000_000).length;
    chainBefore.close();

    // the rename: the folder says hs, with acme as a former name
    renameFolder(agents, 'acme', 'hs', 'Hypersurgery');
    // before core moved the data, a CLI command on the profile waits for it
    expect((await cli(['api', 'token', 'ls', '--ws', 'hs'])).err).toContain('has not moved yet');
    s = await up(dir);
    expect(s.err()).toContain('profile acme renamed to hs');
    expect(lstatSync(join(data, 'acme')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(data, 'acme'))).toBe('hs');
    expect(existsSync(join(data, 'hs', 'state.before-rename-acme-hs.db'))).toBe(true);
    expect(existsSync(join(data, 'hs', 'config.before-rename-acme-hs.db'))).toBe(true);

    // the old token signs in at the old and the new address; pages of the old address move to the new one
    const bearer = { Authorization: `Bearer ${token}` };
    const me = await (await fetch(`${s.url}/w/hs/api/me`, { headers: bearer })).json() as { workspace: string };
    expect(me.workspace).toBe('hs');
    expect((await (await fetch(`${s.url}/w/acme/api/me`, { headers: bearer })).json() as { workspace: string }).workspace).toBe('hs');
    const page = await fetch(`${s.url}/w/acme/?x=1`, { redirect: 'manual' });
    expect(page.status).toBe(301);
    expect(page.headers.get('location')).toBe('/w/hs/?x=1');
    expect((await fetch(`${s.url}/w/acme`, { redirect: 'manual' })).headers.get('location')).toBe('/w/hs/');
    // the profile list and its title
    const list = await (await fetch(`${s.url}/w/hs/api/profiles`, { headers: bearer })).json() as { name: string; title: string }[];
    expect(list.find((p) => p.name === 'hs')).toMatchObject({ title: 'Hypersurgery' });
    expect(list.some((p) => p.name === 'acme')).toBe(false);
    // the kill switch stayed on
    expect((await (await fetch(`${s.url}/w/hs/api/inbox`, { headers: bearer })).json() as { killed: unknown }).killed).toBeTruthy();
    // MCP token: the root address and the old one
    const mcpCall = (base: string) => fetch(`${s.url}${base}/api/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${mcp}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect((await mcpCall('/w/acme')).status).toBe(200);
    expect((await mcpCall('/w/hs')).status).toBe(200);
    await s.stop();

    // the rows moved, the audit did not change, connections decrypt under the new name
    {
      const st = openProfileState(data, 'hs');
      expect(st.getTask('T-1')).toMatchObject({ workspace: 'hs', pins: { 'Agent/hs/coordinator': 'h1', 'Agent/_shared/x': 'h2' } });
      expect(st.listDecisions({ workspace: 'hs' }).map((d) => d.title)).toContain('A question');
      expect(st.addDecision({ workspace: 'hs', once: 'q1', createdBy: 'bot', title: 'again', question: 'yes?', options: [{ id: 'yes', label: 'Yes' }], allowText: false, urgency: 'normal', answerers: [], tags: [] } as never).created).toBe(false);
      const rows = st.auditRows(1, 1_000_000);
      expect(rows.length).toBeGreaterThan(auditCount);
      expect(rows.some((r) => r.kind === 'profile.renamed')).toBe(true);
      expect(st.verifyAudit()).toMatchObject({ ok: true });
      st.close();
      const db = new DatabaseSync(join(data, 'hs', 'config.db'));
      expect(new ConnectionStore(db, 'hs', () => key).open('linear').secret.token).toBe(SECRET);
      expect(() => new ConnectionStore(db, 'acme', () => key).open('linear')).toThrow();
      const ws = db.prepare("SELECT name, doc FROM versions WHERE kind = 'Workspace' AND status = 'running'").all() as { name: string; doc: string }[];
      expect(ws.map((w) => w.name)).toContain('hs');
      expect(JSON.parse(ws.find((w) => w.name === 'hs')!.doc).spec).toMatchObject({ title: 'Hypersurgery', aliases: ['acme'] });
      expect((db.prepare("SELECT count(*) n FROM versions WHERE workspace = 'acme'").get() as { n: number }).n).toBe(0);
      db.close();
    }
    // --ws with the former name opens the profile
    expect((await cli(['api', 'token', 'ls', '--ws', 'acme'])).out).toContain('anna');
    // a second start changes nothing
    s = await up(dir);
    expect(s.err()).not.toContain('renamed to');
    await s.stop();

    // and back: the folder says acme again with hs as a former name
    renameFolder(agents, 'hs', 'acme', 'ACME (main job)');
    s = await up(dir);
    expect(s.err()).toContain('profile hs renamed to acme');
    expect(lstatSync(join(data, 'acme')).isDirectory()).toBe(true);
    expect(readlinkSync(join(data, 'hs'))).toBe('acme');
    expect((await (await fetch(`${s.url}/w/acme/api/me`, { headers: bearer })).json() as { workspace: string }).workspace).toBe('acme');
    await s.stop();
    const db = new DatabaseSync(join(data, 'acme', 'config.db'));
    expect(new ConnectionStore(db, 'acme', () => key).open('linear').secret.token).toBe(SECRET);
    db.close();
    const st = openProfileState(data, 'acme');
    expect(st.getTask('T-1')).toMatchObject({ workspace: 'acme' });
    expect(st.verifyAudit()).toMatchObject({ ok: true });
    st.close();
  }, 60_000);

  it('refuses, changing nothing, when both data folders hold data', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-rn2-'));
    const agents = join(dir, 'agents');
    cpSync(EXAMPLES, agents, { recursive: true });
    writeFileSync(join(dir, 'k'), `${randomBytes(32).toString('base64')}\n`, { mode: 0o600 });
    let s = await up(dir, ['--ws', 'acme']);
    await s.stop();
    // another start under the new name made its own folder before
    openProfileState(join(dir, 'data'), 'hs').close();
    renameFolder(agents, 'acme', 'hs', 'Hypersurgery');
    s = await up(dir, ['--ws', 'hs']);
    expect(await s.done).toBe(2);
    expect(s.err()).toContain('both data folders exist');
    expect(lstatSync(join(dir, 'data', 'acme')).isDirectory()).toBe(true);
    stop = undefined;
  }, 30_000);
});

describe('renaming a profile in the record mode', () => {
  it('is refused, changing nothing: the data stays under the old name, the new one does not start empty', async () => {
    const { renameProfileData, renamePending } = await import('@devops-operator/core');
    const { mkdirSync, mkdtempSync, existsSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'dop-rn-rec-'));
    mkdirSync(join(root, 'old', 'kurwa'), { recursive: true });
    const was = process.env.DOP_STORE;
    process.env.DOP_STORE = 'kurwa-embedded';
    try {
      expect(renamePending(root, 'old', 'new')).toBe(true);
      expect(() => renameProfileData({ dataRoot: root, from: 'old', to: 'new' })).toThrow(/not supported yet/);
      expect(existsSync(join(root, 'old', 'kurwa'))).toBe(true);
      expect(existsSync(join(root, 'new'))).toBe(false);
    } finally { if (was === undefined) delete process.env.DOP_STORE; else process.env.DOP_STORE = was; }
  });
});
