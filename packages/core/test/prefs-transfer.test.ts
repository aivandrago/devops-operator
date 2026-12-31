import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { connectionStoreFor } from '@devops-operator/state';
import { memConfig, memState } from '../../state/test/stores.js';
import { ApiServer, ApiTokens, ApiUsers, ConnectionService, DeviceLogins, Operator, ProfileTransfer, ScriptedModel, Settings, UiPrefs, ageDecrypt, ageEncrypt, ageIdentity, ageRecipientOf, isAge, stepAt, totp, PLACEHOLDER } from '../src/index.js';
import { bech32Decode, bech32Encode, decryptAsync, encryptAsync } from '../src/age.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

describe('UI preferences', () => {
  it('two scopes, checked keys, null removes, migrate never overwrites; a 600 file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-prefs-'));
    const p = new UiPrefs(join(dir, 'ui-prefs.json'));
    expect(p.get('anna', 'acme')).toEqual({ global: {}, profile: {}, stored: false });
    p.put('anna', 'acme', { global: { theme: 'dark', 'tui.numbers': true }, profile: { days: '90', folded: { services: false } } });
    expect(p.get('anna', 'acme')).toEqual({ global: { theme: 'dark', 'tui.numbers': true }, profile: { days: '90', folded: { services: false } }, stored: true });
    // another profile: the global ones only
    expect(p.get('anna', 'globex')).toMatchObject({ global: { theme: 'dark' }, profile: {} });
    // the browser's old choices on its first visit: the server wins
    // (an old browser's range of before, 1h, is kept as 24h)
    expect(p.put('anna', 'acme', { global: { theme: 'light', bg: 'plain' }, profile: { days: '30', range: '1h' } }, true))
      .toMatchObject({ global: { theme: 'dark', bg: 'plain' }, profile: { days: '90', range: '24h' } });
    expect(p.put('anna', 'acme', { profile: { days: null } }).profile.days).toBeUndefined();
    expect(() => p.put('anna', 'acme', { global: { days: '30' } })).toThrow('profile preference');
    expect(() => p.put('anna', 'acme', { global: { theme: 'pink' } })).toThrow('not a value');
    expect(() => p.put('anna', 'acme', { global: { token: 'x' } })).toThrow('unknown preference');
    expect(() => p.put('anna', 'acme', { profile: { feedFilter: 'a b c <script>' } })).toThrow('not a value');
    expect(() => p.put('anna', 'acme', { profile: { folded: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}`, true])) } })).toThrow('not a value');
    expect(statSync(join(dir, 'ui-prefs.json')).mode & 0o777).toBe(0o600);
    expect(new UiPrefs(join(dir, 'ui-prefs.json')).get('anna', 'acme').global.theme).toBe('dark');
    expect(p.forget('anna')).toBe(true);
    expect(p.get('anna', 'acme').stored).toBe(false);
  });
});

describe('UI preferences of a removed feature', () => {
  it('the Canvas keys of before: a kept file still reads without them, an old browser that sends them is not refused', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dop-prefs-'));
    const f = join(dir, 'ui-prefs.json');
    writeFileSync(f, JSON.stringify({ v: 1, people: { anna: { global: { theme: 'dark' }, profiles: { acme: { canvas: 'on', canvasLayer: 'cost', canvasCostDays: 30, days: '90' }, globex: { canvas: 'off' } }, at: 1 } } }), { mode: 0o600 });
    const p = new UiPrefs(f);
    expect(p.get('anna', 'acme')).toEqual({ global: { theme: 'dark' }, profile: { days: '90' }, stored: true });
    // an old page still sends them (also with a bad value or the wrong scope): dropped, the rest is kept
    expect(p.put('anna', 'acme', { global: { canvas: 'on' }, profile: { canvas: 'maybe', canvasLayer: 'health', range: '7d' } }).profile).toEqual({ days: '90', range: '7d' });
    const kept = JSON.parse(readFileSync(f, 'utf8')) as { people: Record<string, { global: Record<string, unknown>; profiles: Record<string, Record<string, unknown>> }> };
    expect(Object.keys(kept.people.anna!.profiles.acme!).sort()).toEqual(['days', 'range']);
    expect(kept.people.anna!.global).toEqual({ theme: 'dark' });
    // only an old key kept for a person: nothing is stored, so the browser moves its own choices on its first visit
    writeFileSync(f, JSON.stringify({ v: 1, people: { bob: { global: {}, profiles: { acme: { canvas: 'on' } }, at: 1 } } }), { mode: 0o600 });
    expect(p.get('bob', 'acme')).toEqual({ global: {}, profile: {}, stored: false });
    expect(p.put('bob', 'acme', { profile: { canvas: 'on', days: '30' } }, true).profile).toEqual({ days: '30' });
  });
});

describe('age', () => {
  it('bech32 round trip and a typo is caught', () => {
    const k = randomBytes(32);
    const s = bech32Encode('age', k);
    expect(bech32Decode(s).data.equals(k)).toBe(true);
    const typo = s.slice(0, -1) + (s.endsWith('q') ? 'p' : 'q');
    expect(() => bech32Decode(typo)).toThrow('checksum');
  });

  it('passphrase: round trip of empty, small and many-chunk files; a wrong passphrase, a changed byte, a cut file fail', () => {
    for (const size of [0, 10, 64 * 1024, 64 * 1024 + 1, 200_000]) {
      const plain = randomBytes(size);
      const f = ageEncrypt(plain, { passphrase: 'correct horse battery', logN: 10 });
      expect(isAge(f)).toBe(true);
      expect(f.toString('latin1')).toMatch(/^age-encryption\.org\/v1\n-> scrypt [A-Za-z0-9+/]{22} 10\n[A-Za-z0-9+/]{43}\n--- [A-Za-z0-9+/]{43}\n/);
      expect(ageDecrypt(f, { passphrase: 'correct horse battery' }).equals(plain)).toBe(true);
    }
    const f = ageEncrypt(Buffer.from('secret text'), { passphrase: 'correct horse battery', logN: 10 });
    expect(() => ageDecrypt(f, { passphrase: 'wrong horse' })).toThrow('wrong passphrase');
    const bad = Buffer.from(f); bad[bad.length - 3]! ^= 1;
    expect(() => ageDecrypt(bad, { passphrase: 'correct horse battery' })).toThrow('changed');
    expect(() => ageDecrypt(f.subarray(0, f.length - 5), { passphrase: 'correct horse battery' })).toThrow();
    // the header is authenticated: another work factor in the stanza does not open
    const hdr = Buffer.from(f.toString('latin1').replace(' 10\n', ' 11\n'), 'latin1');
    expect(() => ageDecrypt(hdr, { passphrase: 'correct horse battery' })).toThrow();
    // too much memory asked for
    const big = Buffer.from(f.toString('latin1').replace(' 10\n', ' 22\n'), 'latin1');
    expect(() => ageDecrypt(big, { passphrase: 'correct horse battery' })).toThrow('work factor');
  });

  it('the async forms (scrypt off the main thread) make and open the same files, with the same refusals', async () => {
    const plain = randomBytes(70_000);
    const f = await encryptAsync(plain, { passphrase: 'correct horse battery', logN: 10 });
    expect(ageDecrypt(f, { passphrase: 'correct horse battery' }).equals(plain)).toBe(true);
    expect((await decryptAsync(ageEncrypt(plain, { passphrase: 'correct horse battery', logN: 10 }), { passphrase: 'correct horse battery' })).equals(plain)).toBe(true);
    await expect(decryptAsync(f, { passphrase: 'wrong horse' })).rejects.toThrow('wrong passphrase');
    const big = Buffer.from(f.toString('latin1').replace(' 10\n', ' 22\n'), 'latin1');
    await expect(decryptAsync(big, { passphrase: 'correct horse battery' })).rejects.toThrow('work factor');
    const id = ageIdentity();
    const x = await encryptAsync(Buffer.from('hi'), { recipients: [id.recipient] });
    expect((await decryptAsync(x, { identities: id.identity })).toString()).toBe('hi');
    await expect(decryptAsync(x, { passphrase: 'x' })).rejects.toThrow('not for a passphrase');
  });

  it('X25519: for one of several recipients; the wrong identity fails; a passphrase does not open it', () => {
    const a = ageIdentity();
    const b = ageIdentity();
    expect(a.recipient).toMatch(/^age1[02-9ac-hj-np-z]{58}$/);
    expect(a.identity).toMatch(/^AGE-SECRET-KEY-1[0-9A-Z]{58}$/);
    expect(ageRecipientOf(a.identity)).toBe(a.recipient);
    const f = ageEncrypt(Buffer.from('hello'), { recipients: [b.recipient, a.recipient] });
    expect(ageDecrypt(f, { identities: `# a comment\n${a.identity}\n` }).toString()).toBe('hello');
    expect(() => ageDecrypt(f, { identities: ageIdentity().identity })).toThrow('none of the identities');
    expect(() => ageDecrypt(f, { passphrase: 'x' })).toThrow('not for a passphrase');
  });
});

// ---------------------------------------------------------------- the API
const script = { structured: {}, agent: () => ({ calls: [], text: 'ok' }) };
let api: ApiServer | undefined;
afterEach(async () => { await api?.close(); api = undefined; });

async function served(o: { people?: string[]; roles?: Record<string, string[]>; owner?: string; twoPersonOff?: boolean; dir?: string; seed?: boolean } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'dop-xfer-'));
  if (!o.dir) cpSync(EXAMPLES, dir, { recursive: true });
  const store = memState();
  const config = memConfig();
  let op: Operator | undefined;
  const settings = new Settings({ config, store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }), apply: (c) => op?.reload(c) });
  op = new Operator({ store, catalogue: settings.catalogue, model: new ScriptedModel(script as never), workspace: 'acme', owner: 'test' });
  const key = randomBytes(32);
  const connections = new ConnectionService({ connections: connectionStoreFor(config, 'acme', () => key), store, workspace: 'acme', catalogue: () => settings.catalogue });
  const know = store.knowledge('acme');
  const tokens = new ApiTokens(join(dir, `api-tokens-${randomBytes(3).toString('hex')}.json`));
  let clock = Date.now();
  const users = new ApiUsers(join(dir, `api-users-${randomBytes(3).toString('hex')}.json`), () => clock);
  const seeds = new Map((o.people ?? ['anna', 'boris']).map((n) => [n, users.add(n, o.roles?.[n] ?? ['platform-lead']).secret]));
  const devices = new DeviceLogins(join(dir, `dev-${randomBytes(3).toString('hex')}.json`), { audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
  const prefs = new UiPrefs();
  const transfer = new ProfileTransfer({ workspace: 'acme', store, settings: () => settings, connections, know, requestsPath: join(dir, `imports-${randomBytes(3).toString('hex')}.json`) });
  const service = tokens.add('anna', ['platform-lead']);
  api = new ApiServer({ store, operator: op, catalogue: settings.catalogue, settings, connections, workspace: 'acme', tokens, users, devices, prefs, transfer, pollMs: 20,
    ...(o.owner ? { soloOwner: o.owner } : {}), ...(o.twoPersonOff ? { twoPerson: false } : {}) });
  const { port } = await api.listen(0);
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, x: { token?: string; cookie?: string; body?: unknown } = {}) => {
    const r = await fetch(`${base}${path}`, { method,
      headers: { ...(x.token ? { Authorization: `Bearer ${x.token}` } : {}), ...(x.cookie ? { Cookie: x.cookie, 'X-DOP': '1' } : {}), ...(x.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(x.body ? { body: JSON.stringify(x.body) } : {}) });
    const text = await r.text();
    return { status: r.status, json: text ? JSON.parse(text) as any : null };
  };
  const code = (name: string) => { clock += 30_000; return totp(seeds.get(name)!, stepAt(clock)); };
  const signIn = async (name: string) => {
    const r = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, code: code(name) }) });
    expect(r.status).toBe(200);
    return r.headers.get('set-cookie')!.split(';')[0]!;
  };
  const device = async (name: string) => {
    const st = (await call('POST', '/api/device/start', { body: { device: `${name}-mac` } })).json;
    const c = await signIn(name);
    await call('POST', '/api/device/approve', { cookie: c, body: { code: st.userCode } });
    return (await call('POST', '/api/device/token', { body: { deviceCode: st.deviceCode } })).json.access as string;
  };
  if (o.seed !== false) {
    connections.save({ name: 'linear', provider: 'linear', fields: { token: 'lin_api_TOPSECRETVALUE123' } }, 'anna', ['platform-lead']);
    know.addFact({ node: 'org:acme', text: 'Deploys freeze on Fridays after 15:00.', status: 'confirmed', source: { kind: 'person', by: 'anna' } });
  }
  /** An export with secrets the long way: asked (it waits), approved by `approver`, then made with a new code. */
  const exportSecrets = async (name: string, x: { cookie?: string; token?: string }, body: Record<string, unknown>, approver = 'boris') => {
    const asked = await call('POST', '/api/profile/export/encrypted', { ...x, body: { ...body, totp: code(name) } });
    expect(asked.json).toMatchObject({ waiting: true });
    const ok = await call('POST', `/api/profile/exports/${asked.json.request}/approve`, { cookie: await signIn(approver), body: {} });
    expect(ok.json).toMatchObject({ status: 'approved', decidedBy: approver });
    const r = await call('POST', '/api/profile/export/encrypted', { ...x, body: { ...body, totp: code(name) } });
    expect(r.status).toBe(200);
    return r;
  };
  return { dir, store, settings, config, connections, know, prefs, call, signIn, device, code, service, base, exportSecrets, api: api! };
}

describe('preferences over the API', () => {
  it('a person (dashboard with a code, or a terminal) keeps them; an API token, a token session and nobody may not', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    expect((await w.call('GET', '/api/me/prefs', { cookie: c })).json).toEqual({ global: {}, profile: {}, stored: false });
    const put = await w.call('PUT', '/api/me/prefs', { cookie: c, body: { global: { theme: 'dark' }, profile: { days: '90' } } });
    expect(put.json).toMatchObject({ global: { theme: 'dark' }, profile: { days: '90' }, stored: true });
    const t = await w.device('anna');
    expect((await w.call('GET', '/api/me/prefs', { token: t })).json.global.theme).toBe('dark');
    expect((await w.call('PUT', '/api/me/prefs', { token: t, body: { global: { 'tui.numbers': true } } })).status).toBe(200);
    expect((await w.call('PUT', '/api/me/prefs', { cookie: c, body: { global: { nope: 1 } } })).status).toBe(400);
    expect((await w.call('GET', '/api/me/prefs', { token: w.service })).status).toBe(403);
    const tc = await fetch(`${w.base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: w.service }) });
    expect((await w.call('GET', '/api/me/prefs', { cookie: tc.headers.get('set-cookie')!.split(';')[0]! })).status).toBe(403);
    expect((await w.call('GET', '/api/me/prefs')).status).toBe(401);
    // without the X-DOP header a cookie may not write
    expect((await fetch(`${w.base}/api/me/prefs`, { method: 'PUT', headers: { Cookie: c, 'Content-Type': 'application/json' }, body: '{"global":{"theme":"light"}}' })).status).toBe(403);
    // boris has his own
    expect((await w.call('GET', '/api/me/prefs', { cookie: await w.signIn('boris') })).json.stored).toBe(false);
  });
});

describe('profile export and import', () => {
  it('YAML: resources, connections with placeholders, facts; no secret anywhere', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    const r = await w.call('GET', '/api/profile/export?facts=1', { cookie: c });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ name: 'acme', placeholders: 1, facts: 1 });
    const y: string = r.json.yaml;
    expect(y).toContain('kind: ProfileExport');
    expect(y).toContain('kind: Workspace');
    expect(y).toContain(`token: ${PLACEHOLDER}`);
    expect(y).toContain('Deploys freeze on Fridays');
    expect(y).not.toContain('TOPSECRETVALUE');
    expect(y).not.toContain('globex');
    expect((await w.call('GET', '/api/profile/export', { token: w.service })).status).toBe(403);
    expect(JSON.stringify(w.store.auditRows(1, 1000))).not.toContain('TOPSECRETVALUE');
  }, 90_000);

  it('encrypted export needs a fresh code and a second person; the file opens with the passphrase only; nothing secret in the audit', async () => {
    const w = await served();
    const c = await w.signIn('anna');
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'a long pass phrase here' } })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'a long pass phrase here', totp: '000000' } })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/export/encrypted', { token: w.service, body: { passphrase: 'a long pass phrase here', totp: w.code('anna') } })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'short', totp: w.code('anna') } })).status).toBe(400);
    // a valid ask: no file, a request that waits for a second person
    const asked = await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'a long pass phrase here', facts: true, totp: w.code('anna') } });
    expect(asked.json).toMatchObject({ waiting: true, request: 1, approvers: ['platform-lead'] });
    expect(asked.json.file).toBeUndefined();
    expect((await w.call('GET', '/api/inbox', { cookie: c })).json.profiles).toBe(1);
    // asking again gives the same request; its author does not approve it, nor does a token
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'a long pass phrase here', facts: true, totp: w.code('anna') } })).json.request).toBe(1);
    expect((await w.call('POST', '/api/profile/exports/1/approve', { cookie: c, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/exports/1/approve', { token: w.service, body: {} })).status).toBe(403);
    const b = await w.signIn('boris');
    expect((await w.call('GET', '/api/profile/exports', { cookie: b })).json.requests).toEqual([expect.objectContaining({ id: 1, by: 'anna', status: 'waiting', detail: { to: 'passphrase', facts: true } })]);
    expect((await w.call('POST', '/api/profile/exports/1/approve', { cookie: b, body: {} })).json).toMatchObject({ status: 'approved', decidedBy: 'boris' });
    // the approval is for that target only: an age key instead is a new request
    const id = ageIdentity();
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { recipient: id.recipient, totp: w.code('anna') } })).json).toMatchObject({ waiting: true, request: 2 });
    expect((await w.call('POST', '/api/profile/exports/2/reject', { cookie: c, body: {} })).json.status).toBe('rejected');
    // request 1 was replaced by 2: ask once more, boris approves, then the file
    const r = await w.exportSecrets('anna', { cookie: c }, { passphrase: 'a long pass phrase here', facts: true });
    const file = Buffer.from(r.json.file, 'base64');
    expect(isAge(file)).toBe(true);
    expect(file.toString('latin1')).not.toContain('TOPSECRETVALUE');
    const text = ageDecrypt(file, { passphrase: 'a long pass phrase here' }).toString();
    expect(text).toContain('lin_api_TOPSECRETVALUE123');
    expect(text).toContain('WITH SECRETS');
    // used once: the next export asks again
    expect((await w.call('POST', '/api/profile/export/encrypted', { cookie: c, body: { passphrase: 'a long pass phrase here', facts: true, totp: w.code('anna') } })).json.waiting).toBe(true);
    // a terminal: the fresh code too
    const t = await w.device('anna');
    expect((await w.call('POST', '/api/profile/export/encrypted', { token: t, body: { recipient: id.recipient } })).status).toBe(403);
    const r2 = await w.exportSecrets('anna', { token: t }, { recipient: id.recipient });
    expect(ageDecrypt(Buffer.from(r2.json.file, 'base64'), { identities: id.identity }).toString()).toContain('TOPSECRETVALUE');
    const audit = JSON.stringify(w.store.auditRows(1, 1000));
    expect(audit).not.toContain('TOPSECRETVALUE');
    expect(audit).not.toContain('a long pass phrase here');
    expect(w.store.auditOf(['profile.exported']).map((x) => [x.data.secrets, x.data.approvedBy])).toEqual([[true, 'boris'], [true, 'boris']]);
    // each export: a Needs you item for the connections approvers
    const alerts = w.api.decisions.list({ status: 'open' }).filter((d) => d.tags.includes('security'));
    expect(alerts).toHaveLength(2);
    expect(alerts[0]).toMatchObject({ title: 'anna exported the profile acme WITH its secrets', urgency: 'high', answerers: ['platform-lead'] });
    expect(alerts[0]!.context).toContain('linear');
  }, 90_000);

  it('export with secrets: only the connections approvers (else W1); the solo owner approves their own; the two-person rule off', async () => {
    const w = await served({ people: ['anna', 'boris', 'carl'], roles: { carl: ['dev'] } });
    const carl = await w.signIn('carl');
    const no = await w.call('POST', '/api/profile/export/encrypted', { cookie: carl, body: { passphrase: 'a long pass phrase here', totp: w.code('carl') } });
    expect(no.status).toBe(403);
    expect(no.json.error).toContain('connections approvers');
    const asked = (await w.call('POST', '/api/profile/export/encrypted', { cookie: await w.signIn('anna'), body: { passphrase: 'a long pass phrase here', totp: w.code('anna') } })).json;
    expect((await w.call('POST', `/api/profile/exports/${asked.request}/approve`, { cookie: carl, body: {} })).status).toBe(403);
    await api!.close(); api = undefined;
    // the solo owner: one explicit confirmation, recorded as their own approval
    const s = await served({ people: ['anna'], owner: 'anna' });
    const a = await s.signIn('anna');
    expect((await s.call('POST', '/api/profile/export/encrypted', { cookie: a, body: { passphrase: 'a long pass phrase here', totp: s.code('anna') } })).json.waiting).toBe(true);
    const solo = await s.call('POST', '/api/profile/export/encrypted', { cookie: a, body: { passphrase: 'a long pass phrase here', solo: true, totp: s.code('anna') } });
    expect(solo.status).toBe(200);
    expect(solo.json.file).toBeTruthy();
    expect(s.store.auditOf(['second.approved'])[0]!.data).toMatchObject({ self: true, how: 'solo owner' });
    expect(s.api.decisions.list({ status: 'open' })).toHaveLength(1);
    await api!.close(); api = undefined;
    // the two-person rule off: the person's own export goes at once, still with the role, the code and the alert
    const o = await served({ twoPersonOff: true });
    const r = await o.call('POST', '/api/profile/export/encrypted', { cookie: await o.signIn('anna'), body: { passphrase: 'a long pass phrase here', totp: o.code('anna') } });
    expect(r.json.file).toBeTruthy();
    expect(o.store.auditOf(['second.approved'])[0]!.data).toMatchObject({ self: true, how: 'two-person rule off' });
    expect(o.api.decisions.list({ status: 'open' })).toHaveLength(1);
  }, 90_000);

  it('import: a plan with diffs first, then proposals only; secrets wait in a W1 request a second person approves', async () => {
    const src = await served();
    const c = await src.signIn('anna');
    const r = await src.exportSecrets('anna', { cookie: c }, { passphrase: 'a long pass phrase here', facts: true });
    const file = r.json.file as string;
    const plain = (await src.call('GET', '/api/profile/export', { cookie: c })).json.yaml as string;
    await api!.close(); api = undefined;
    // a throwaway target: the same folder, no connection, no fact, one changed title
    const w = await served({ seed: false });
    const a = await w.signIn('anna');
    const edited = file;
    expect((await w.call('POST', '/api/profile/import/plan', { cookie: a, body: { file: edited } })).status).toBe(400);
    expect((await w.call('POST', '/api/profile/import/plan', { cookie: a, body: { file: edited, passphrase: 'wrong wrong wrong' } })).status).toBe(403);
    const plan = (await w.call('POST', '/api/profile/import/plan', { cookie: a, body: { file: edited, passphrase: 'a long pass phrase here' } })).json;
    expect(plan).toMatchObject({ name: 'acme', from: 'acme', encrypted: true, secrets: true, facts: 1, digest: 'ok' });
    expect(plan.connections).toEqual([expect.objectContaining({ name: 'linear', provider: 'linear', secret: 'filled', exists: false })]);
    expect(plan.items.every((i: { status: string }) => i.status === 'same')).toBe(true);
    // a changed title shows as a diff
    const y2 = plain.replaceAll('title: ACME (main job)', 'title: ACME imported');
    const p2 = (await w.call('POST', '/api/profile/import/plan', { cookie: a, body: { yaml: y2 } })).json;
    const ws = p2.items.find((i: { kind: string }) => i.kind === 'Workspace');
    expect(ws.status).toBe('changed');
    expect(ws.diff.filter((d: { op: string }) => d.op !== ' ').map((d: { text: string }) => d.text.trim())).toEqual(['title: ACME (main job)', 'title: ACME imported']);
    expect(p2.digest).toBe('edited');
    expect(p2.connections[0].secret).toBe('placeholder');
    expect(p2.secrets).toBe(false);
    // nothing in force from a plan
    expect(w.connections.list()).toEqual([]);
    // the import: proposals, a proposed fact, and the secrets in request #1
    const done = (await w.call('POST', '/api/profile/import', { cookie: a, body: { file: edited, passphrase: 'a long pass phrase here' } })).json;
    expect(done).toMatchObject({ proposals: [], request: 1, facts: 1, placeholders: [] });
    expect(w.connections.list()).toEqual([]);
    expect(w.know.listFacts({ status: ['proposed'] }).map((f) => f.text)).toEqual(['Deploys freeze on Fridays after 15:00.']);
    const y3 = (await w.call('POST', '/api/profile/import', { cookie: a, body: { yaml: y2 } })).json;
    expect(y3.proposals).toHaveLength(1);
    expect(w.settings.proposals()[0]).toMatchObject({ kind: 'Workspace', name: 'acme', by: 'anna' });
    expect((await w.call('GET', '/api/profile/imports', { cookie: a })).json).toEqual([expect.objectContaining({ id: 1, by: 'anna', status: 'waiting', tier: 'W1', connections: [{ name: 'linear', provider: 'linear' }] })]);
    // the staged secret is encrypted at rest and not a connection anyone sees
    expect(readFileSync(join(w.dir, readdirOf(w.dir, 'imports-')), 'utf8')).not.toContain('TOPSECRETVALUE');
    // four eyes: not its author, not a token
    expect((await w.call('POST', '/api/profile/imports/1/approve', { cookie: a, body: {} })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/imports/1/approve', { token: w.service, body: {} })).status).toBe(403);
    const b = await w.signIn('boris');
    expect((await w.call('POST', '/api/profile/imports/1/approve', { cookie: b, body: {} })).json).toMatchObject({ status: 'approved', decidedBy: 'boris' });
    expect(w.connections.list().map((x) => x.name)).toEqual(['linear']);
    expect(w.connections.rawStore.open('linear').secret.token).toBe('lin_api_TOPSECRETVALUE123');
    expect(w.connections.rawStore.list().map((x) => x.name)).toEqual(['linear']);
    expect((await w.call('POST', '/api/profile/imports/1/approve', { cookie: b, body: {} })).status).toBe(404);
    expect(JSON.stringify(w.store.auditRows(1, 1000))).not.toContain('TOPSECRETVALUE');
  }, 90_000);

  it('reject drops the staged secrets; the solo owner approves their own by typing the profile name', async () => {
    const src = await served();
    const c = await src.signIn('anna');
    const file = (await src.exportSecrets('anna', { cookie: c }, { passphrase: 'a long pass phrase here' })).json.file as string;
    await api!.close(); api = undefined;
    const w = await served({ seed: false, people: ['anna'], owner: 'anna' });
    const a = await w.signIn('anna');
    const body = { file, passphrase: 'a long pass phrase here' };
    expect((await w.call('POST', '/api/profile/import', { cookie: a, body })).json.request).toBe(1);
    expect((await w.call('POST', '/api/profile/imports/1/reject', { cookie: a, body: { comment: 'not now' } })).json.status).toBe('rejected');
    expect(w.connections.rawStore.list()).toEqual([]);
    expect((await w.call('POST', '/api/profile/import', { cookie: a, body })).json.request).toBe(2);
    expect((await w.call('POST', '/api/profile/imports/2/approve', { cookie: a, body: { solo: true, confirm: 'nope' } })).status).toBe(403);
    expect((await w.call('POST', '/api/profile/imports/2/approve', { cookie: a, body: { solo: true, confirm: 'acme' } })).json.status).toBe('approved');
    expect(w.connections.list().map((x) => x.name)).toEqual(['linear']);
  }, 90_000);
});

function readdirOf(dir: string, prefix: string): string {
  return readdirSync(dir).find((f) => f.startsWith(prefix))!;
}
