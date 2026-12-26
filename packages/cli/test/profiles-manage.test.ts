/**
 * Settings → Profiles against a real serve: a profile is proposed, approved by a second person and served at once;
 * a copy carries no secret; archive stops it, restore starts it; the registry brings it back after a restart; delete
 * moves its data to the trash folder; resources are copied and moved between profiles.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { doctor } from '../src/doctor.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const SECRET = 'jira-secret-value-that-must-never-be-copied';
// the profile's state: state.db, or the record's store files (DOP_STORE=kurwa-embedded)
const STATE_FILE = process.env.DOP_STORE === 'kurwa-embedded' ? 'kurwa' : 'state.db';

describe('Settings → Profiles', () => {
  let stop: (() => Promise<unknown>) | undefined;
  afterEach(async () => { await stop?.(); stop = undefined; });

  async function tokens(dir: string) {
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data')];
    const add = async (name: string, roles: string[]) => {
      const out: string[] = [];
      await run(['api', 'token', 'add', name, ...(roles.length ? ['--roles', roles.join(',')] : []), '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
      return out.join('\n').split('\n')[0]!;
    };
    return { anna: await add('anna', ['platform-lead']), bob: await add('bob', ['platform-lead']), carl: await add('carl', []) };
  }

  async function up(dir: string) {
    const ac = new AbortController();
    const err: string[] = [];
    let done!: Promise<number>;
    const port = await new Promise<number>((r) => {
      done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--agents', EXAMPLES, '--data', join(dir, 'data'), '--model', 'none', '--store-key', join(dir, 'key', 'k')], { out: () => undefined, err: (s) => err.push(s) }, { signal: ac.signal, onListen: r });
      void done.then(() => r(0));
    });
    stop = async () => { ac.abort(); await done; stop = undefined; };
    const url = `http://127.0.0.1:${port}`;
    const call = async (t: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(url + path, { method, headers: { Authorization: `Bearer ${t}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json().catch(() => null) as Record<string, unknown> & { error?: string } };
    };
    return { call, err: () => err.join('\n'), url };
  }

  it('a profile is proposed, approved by a second person, served at once, archived, restored, kept over a restart and deleted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-pm-'));
    const t = await tokens(dir);
    let s = await up(dir);
    // a stored connection in acme: its secret must never reach the new profile
    expect((await s.call(t.anna, 'POST', '/api/connections/save', { name: 'jira-main', provider: 'jira', fields: { site: 'https://acme.atlassian.net', email: 'bot@acme.example', token: SECRET } })).status).toBe(200);

    // names: a DNS label, not reserved, not taken
    for (const [name, status] of [['Bad_Name', 400], ['-x', 400], ['a'.repeat(64), 400], ['api', 400], ['acme', 409], ['globex', 409]] as const) {
      const r = await s.call(t.anna, 'POST', '/api/profiles', { name, title: 'x' });
      expect(r.status, `${name}: ${r.body.error}`).toBe(status);
    }
    expect((await s.call(t.anna, 'POST', '/api/profiles', { name: 'lab', title: '' })).status).toBe(400);
    expect((await s.call(t.anna, 'POST', '/api/profiles', { name: 'lab', title: 'Lab', copy: ['Agent'] })).body.error).toMatch(/copy needs from/);

    const copy = ['ModelConfig', 'Credential', 'Connection', 'Agent', 'Playbook', 'ToolServer'];
    const p = await s.call(t.anna, 'POST', '/api/profiles', { name: 'lab', title: 'Lab', colour: '#0c8599', description: 'experiments', from: 'acme', copy });
    expect(p.status, p.body.error).toBe(200);
    expect(p.body).toMatchObject({ status: 'proposed', approvers: ['platform-lead'] });
    const id = p.body.id as number;
    // not before the approval
    expect((await s.call(t.anna, 'GET', '/w/lab/api/me')).status).toBe(404);
    const waiting = (await s.call(t.bob, 'GET', '/api/profiles/manage')).body as { requests: { id: number; op: string; status: string }[] };
    expect(waiting.requests).toEqual([expect.objectContaining({ id, op: 'create', status: 'proposed' })]);
    expect((await s.call(t.bob, 'GET', '/api/inbox')).body.profiles).toBe(1);
    // not by the author, not by someone who may not approve W1
    expect((await s.call(t.anna, 'POST', `/api/profiles/requests/${id}/approve`, {})).status).toBe(403);
    expect((await s.call(t.carl, 'POST', `/api/profiles/requests/${id}/approve`, {})).status).toBe(403);
    const ok = await s.call(t.bob, 'POST', `/api/profiles/requests/${id}/approve`, {});
    expect(ok.status, ok.body.error).toBe(200);
    expect(ok.body).toMatchObject({ status: 'approved', op: 'create', name: 'lab' });

    // hot: served now, with the people of acme, its own strict Policy, and the copied resources
    expect((await s.call(t.anna, 'GET', '/w/lab/api/me')).body).toMatchObject({ name: 'anna', workspace: 'lab' });
    const res = (await s.call(t.anna, 'GET', '/w/lab/api/config/resources')).body as unknown as { kind: string; name: string; workspace: string | null }[];
    expect(res.filter((r) => r.kind === 'Agent').length).toBeGreaterThan(0);
    expect(res).toContainEqual(expect.objectContaining({ kind: 'Policy', name: 'default', workspace: 'lab' }));
    expect(res.some((r) => r.kind === 'Intake' || r.kind === 'Source')).toBe(false);
    // made here, not from the folder: no drift against the folder
    expect((await s.call(t.anna, 'GET', '/w/lab/api/config/drift')).body).toMatchObject({ differs: [], newInFolder: [] });
    const pol = (await s.call(t.anna, 'GET', '/w/lab/api/fleet')).body;
    expect(pol.autonomy).toBe('dry-run');
    // no secret: the connection is a placeholder to enter again
    const conns = (await s.call(t.anna, 'GET', '/w/lab/api/connections')).body as { connections: unknown[]; placeholders: { name: string }[] };
    expect(conns.connections).toEqual([]);
    expect(conns.placeholders.map((x) => x.name)).toEqual(['jira-main']);
    // every file of the profile, the record's store files too
    for (const f of readdirSync(join(dir, 'data', 'lab'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())) expect(readFileSync(join(f.parentPath, f.name)).includes(SECRET), f.name).toBe(false);
    const list = (await s.call(t.anna, 'GET', '/api/profiles/manage')).body as { profiles: { name: string; title: string; colour: string; origin: string; counts: Record<string, number>; connections: { set: number; missing: string[] }; autonomy: string; archived: unknown }[] };
    const lab = list.profiles.find((x) => x.name === 'lab')!;
    expect(lab).toMatchObject({ title: 'Lab', colour: '#0c8599', origin: 'created', autonomy: 'dry-run', archived: null, connections: { set: 0, missing: ['jira-main'] } });
    expect(lab.counts.Agent).toBeGreaterThan(0);
    expect(list.profiles.find((x) => x.name === 'acme')).toMatchObject({ origin: 'folder', connections: { set: 1 } });
    expect(((await s.call(t.anna, 'GET', '/api/profiles')).body as unknown as { name: string }[]).map((x) => x.name).sort()).toEqual(['acme', 'lab']);
    expect(statSync(join(dir, 'data', 'profiles.json')).mode & 0o777).toBe(0o600);

    // edit: at once, in the profile's own config.db
    expect((await s.call(t.anna, 'POST', '/api/profiles/lab', { title: 'Lab two', colour: '#3b5bdb' })).body).toMatchObject({ title: 'Lab two', colour: '#3b5bdb' });
    expect((await s.call(t.anna, 'POST', '/api/profiles/lab', { colour: 'red' })).status).toBe(400);

    // copy and move resources between profiles: a copy follows the rules there; a move is W1
    const cp = await s.call(t.anna, 'POST', '/api/config/transfer', { kind: 'Source', name: 'alert-prom-staging', to: 'lab', mode: 'copy' });
    expect(cp.status, cp.body.error).toBe(200);
    expect(cp.body.status).toBe('running');
    expect((await s.call(t.anna, 'POST', '/api/config/transfer', { kind: 'Source', name: 'alert-prom-staging', to: 'lab', mode: 'copy' })).status).toBe(409);
    const mv = await s.call(t.anna, 'POST', '/api/config/transfer', { kind: 'Source', name: 'subnet-aws-org', to: 'lab', mode: 'move' });
    expect(mv.status, mv.body.error).toBe(200);
    expect(mv.body.status).toBe('proposed');
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${mv.body.id}/approve`, {})).status).toBe(200);
    const names = async (ws: string) => ((await s.call(t.anna, 'GET', `/w/${ws}/api/config/resources`)).body as unknown as { kind: string; name: string }[]).filter((r) => r.kind === 'Source').map((r) => r.name);
    expect(await names('lab')).toContain('subnet-aws-org');
    expect(await names('acme')).not.toContain('subnet-aws-org');

    // archive: its loop and pollers stop, its address is gone, its data stays
    expect((await s.call(t.anna, 'POST', '/api/profiles/lab/delete', { confirm: 'lab' })).status).toBe(409);
    const ar = await s.call(t.anna, 'POST', '/api/profiles/lab/archive', {});
    expect(ar.status, ar.body.error).toBe(200);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${ar.body.id}/approve`, {})).status).toBe(200);
    expect((await s.call(t.anna, 'GET', '/w/lab/api/me')).status).toBe(404);
    expect(s.err()).toContain('lab: profile archived: its loop and pollers stopped');
    expect(existsSync(join(dir, 'data', 'lab', STATE_FILE))).toBe(true);
    const arch = (await s.call(t.anna, 'GET', '/api/profiles/manage')).body as { profiles: { name: string; archived: unknown; running: boolean }[] };
    expect(arch.profiles.find((x) => x.name === 'lab')).toMatchObject({ archived: expect.objectContaining({ by: 'bob' }), running: false });
    expect(((await s.call(t.anna, 'GET', '/api/profiles')).body as unknown as { name: string }[]).map((x) => x.name)).toEqual(['acme']);
    // the last running profile is not archived
    expect((await s.call(t.anna, 'POST', '/api/profiles/acme/archive', {})).status).toBe(409);

    // restore, then a restart: the registry brings it back
    const rs = await s.call(t.anna, 'POST', '/api/profiles/lab/restore', {});
    expect(rs.status, rs.body.error).toBe(200);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${rs.body.id}/approve`, {})).status).toBe(200);
    expect((await s.call(t.anna, 'GET', '/w/lab/api/me')).status).toBe(200);
    await stop!();
    s = await up(dir);
    expect((await s.call(t.anna, 'GET', '/w/lab/api/me')).body).toMatchObject({ workspace: 'lab' });
    expect(await names('lab')).toContain('subnet-aws-org');

    // delete: only archived, with the name typed; the data folder goes to the trash folder, nothing is erased
    const a2 = await s.call(t.anna, 'POST', '/api/profiles/lab/archive', {});
    await s.call(t.bob, 'POST', `/api/profiles/requests/${a2.body.id}/approve`, {});
    expect((await s.call(t.anna, 'POST', '/api/profiles/lab/delete', { confirm: 'lbb' })).status).toBe(400);
    const del = await s.call(t.anna, 'POST', '/api/profiles/lab/delete', { confirm: 'lab' });
    expect(del.status, del.body.error).toBe(200);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${del.body.id}/approve`, {})).status).toBe(200);
    expect(existsSync(join(dir, 'data', 'lab'))).toBe(false);
    const trash = readdirSync(join(dir, 'data', '.trash'));
    expect(trash).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\d-\d\d-\d\d-\d\d-lab$/)]);
    expect(existsSync(join(dir, 'data', '.trash', trash[0]!, STATE_FILE))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'data', 'profiles.json'), 'utf8')).profiles).toEqual([]);
  }, 60_000);

  it('a reject needs a comment; a copy from a profile one is not signed in to is refused; doctor warns about a name in both', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-pm-'));
    const t = await tokens(dir);
    const s = await up(dir);
    const p = await s.call(t.anna, 'POST', '/api/profiles', { name: 'side', title: 'Side' });
    expect(p.status, p.body.error).toBe(200);
    expect((await s.call(t.anna, 'POST', '/api/profiles', { name: 'side', title: 'Side' })).status).toBe(409);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${p.body.id}/reject`, {})).status).toBe(400);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${p.body.id}/reject`, { comment: 'not now' })).status).toBe(200);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${p.body.id}/approve`, {})).status).toBe(404);
    // globex is not served here and anna has no token there
    expect((await s.call(t.anna, 'POST', '/api/profiles', { name: 'side2', title: 'S', from: 'globex', copy: ['Agent'] })).status).toBe(400);
    // an empty profile: Workspace and the strict Policy only
    // it grants nothing: its author approves it too, and the page says so
    const e = await s.call(t.anna, 'POST', '/api/profiles', { name: 'empty', title: 'Empty' });
    expect(e.body).toMatchObject({ status: 'proposed', tier: 'now', approvers: [] });
    const view = (await s.call(t.anna, 'GET', '/api/profiles/manage')).body as { requests: { id: number; anyone: boolean; because: string[] }[] };
    expect(view.requests.find((r) => r.id === e.body.id)).toMatchObject({ anyone: true, because: [expect.stringContaining('grants nothing')] });
    expect((await s.call(t.anna, 'POST', `/api/profiles/requests/${e.body.id}/approve`, {})).status).toBe(200);
    // a copy that brings an agent and its credentials: W1, a second person; a token is never the solo owner
    const w1 = await s.call(t.anna, 'POST', '/api/profiles', { name: 'side3', title: 'S', from: 'acme', copy: ['Agent'] });
    expect(w1.body).toMatchObject({ tier: 'W1', approvers: ['platform-lead'] });
    const own = await s.call(t.anna, 'POST', `/api/profiles/requests/${w1.body.id}/approve`, {});
    expect([own.status, own.body.error]).toEqual([403, expect.stringContaining('a second person approves it, because it copies Agent from acme')]);
    expect((await s.call(t.anna, 'POST', `/api/profiles/requests/${w1.body.id}/approve`, { solo: true, confirm: 'side3' })).status).toBe(403);
    expect((await s.call(t.bob, 'POST', `/api/profiles/requests/${w1.body.id}/reject`, { comment: 'not now' })).status).toBe(200);
    const res = (await s.call(t.anna, 'GET', '/w/empty/api/config/resources')).body as unknown as { kind: string }[];
    expect(res.map((r) => r.kind).sort()).toEqual(['Policy', 'Workspace']);
    await stop!();
    // the registry names a folder profile: the folder wins, doctor says so
    const f = JSON.parse(readFileSync(join(dir, 'data', 'profiles.json'), 'utf8'));
    f.profiles.push({ name: 'globex', title: 'Globex copy', created: 1, by: 'x' });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'data', 'profiles.json'), JSON.stringify(f), { mode: 0o600 });
    const out: string[] = [];
    await doctor(['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--store-key', join(dir, 'key', 'k')], { out: (x) => out.push(x), err: () => undefined }, {});
    expect(out.join('\n')).toMatch(/warn +profiles +globex is in the resource folder and in .*profiles\.json: the folder's Workspace is used/);
  }, 60_000);
});
