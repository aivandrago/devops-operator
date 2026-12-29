/**
 * The encrypted credentials file (docs/cli-credentials.md, An encrypted credentials file): scrypt + AES-256-GCM with
 * the header as additional data. A round trip; a wrong password and a file changed anywhere fail the same way; a
 * key derivation below what dop accepts is refused; the item names are encrypted unless the person allowed them;
 * --update keeps the item ids. The service: locked until a password, the tries, the lockout, Lock now, the idle lock,
 * the end dates and a 401 make an item stale. No value of the fixture is in a state file, a log line or a view.
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredsFileError, CREDS_FILE_MAGIC, decryptCredsFile, encryptCredsFile, keepIds, KDF_DEFAULT, readCredsHeader, type CredsItem } from '../src/creds-file.js';
import { CredsFileLockedError, CredsFileService, LOCKOUT_MS, MAX_TRIES, TRY_GAP_MS } from '../src/creds-file-service.js';

const VALUE = 'ghp\x5fFIXTUREnotRealValue000000000000000001';
const VALUE2 = 'glpat\x2dFIXTUREnotReal0000000002';
const PW = 'correct horse battery';
/** A git-https value as the host helper gives it: host, user and token. */
const ROOT2 = JSON.stringify({ host: 'gitlab.example.com', username: 'anna', token: VALUE2 });
const items = (): CredsItem[] => [
  { id: 'i-aaaaaaaaaa', sid: 'gh:github.com:anna', title: 'GitHub anna (gh)', type: 'github-token', credential: 'github-anna', from: { cli: 'gh', host: 'github.com', account: 'anna' }, value: VALUE },
  { id: 'i-bbbbbbbbbb', sid: 'netrc:gitlab.example.com:anna', title: 'gitlab.example.com anna (netrc)', type: 'git-https', from: { netrc: 'gitlab.example.com' }, expires: '2027-03-01T00:00:00.000Z', value: ROOT2 },
];

describe('the credentials file, its format', () => {
  it('round trip; the header holds the version, the date, the count and the KDF, never a name by default', async () => {
    const t = await encryptCredsFile(items(), PW, { now: new Date('2026-12-28T10:00:00Z') });
    expect(t.split('\n')[0]).toBe(CREDS_FILE_MAGIC);
    const h = readCredsHeader(t);
    expect(h).toMatchObject({ v: 1, created: '2026-12-28T10:00:00.000Z', count: 2, aead: 'aes-256-gcm', kdf: { alg: 'scrypt', N: 2 ** 17, r: 8, p: 1 } });
    expect(KDF_DEFAULT.N).toBeGreaterThanOrEqual(2 ** 17);
    expect(Buffer.from(h.kdf.salt, 'base64')).toHaveLength(32);
    expect(Buffer.from(h.nonce, 'base64')).toHaveLength(12);
    expect(h.items).toBeUndefined();
    for (const s of [VALUE, VALUE2, 'anna', 'github', 'gitlab']) expect(t.includes(s), s).toBe(false);
    const { payload } = await decryptCredsFile(t, PW);
    expect(payload.items.map((i) => [i.id, i.value])).toEqual([['i-aaaaaaaaaa', VALUE], ['i-bbbbbbbbbb', ROOT2]]);
    expect(payload.created).toBe('2026-12-28T10:00:00.000Z');
  });

  it('the names in the header only when allowed (never a value)', async () => {
    const t = await encryptCredsFile(items(), PW, { publicMeta: true });
    expect(readCredsHeader(t).items).toEqual([{ id: 'i-aaaaaaaaaa', title: 'GitHub anna (gh)', type: 'github-token' }, { id: 'i-bbbbbbbbbb', title: 'gitlab.example.com anna (netrc)', type: 'git-https', expires: '2027-03-01T00:00:00.000Z' }]);
    expect(t.includes(VALUE) || t.includes(VALUE2)).toBe(false);
  });

  it('a wrong password and a changed header or body fail the same way', async () => {
    const t = await encryptCredsFile(items(), PW);
    const err = async (text: string, pw = PW) => { try { await decryptCredsFile(text, pw); return 'opened'; } catch (e) { return e instanceof CredsFileError ? `${e.code}: ${e.message}` : String(e); } };
    expect(await err(t, 'correct horse batterz')).toBe('wrong: wrong password, or the file was changed');
    const [m, head, body] = t.split('\n') as [string, string, string];
    // the header changed (the count, or the names made public afterwards): the tag fails
    expect(await err([m, head.replace('"count":2', '"count":3'), body, ''].join('\n'))).toMatch(/^wrong:/);
    const h = JSON.parse(head);
    expect(await err([m, JSON.stringify({ ...h, items: [{ id: 'x', title: 'evil', type: 'github-token' }] }), body, ''].join('\n'))).toMatch(/^wrong:/);
    // one bit of the body flipped
    const b = Buffer.from(body, 'base64'); b[5] = b[5]! ^ 1;
    expect(await err([m, head, b.toString('base64'), ''].join('\n'))).toMatch(/^wrong:/);
    // the tag cut off
    expect(await err([m, head, Buffer.from(body, 'base64').subarray(0, 10).toString('base64'), ''].join('\n'))).toMatch(/^format:/);
    expect(await err('hello\n{}\n')).toMatch(/^format: not a dop credentials file/);
  });

  it('a key derivation below what dop accepts is refused, written or read', async () => {
    await expect(encryptCredsFile(items(), PW, { kdf: { N: 2 ** 14, r: 8, p: 1 } })).rejects.toMatchObject({ code: 'weak' });
    await expect(encryptCredsFile(items(), 'short')).rejects.toMatchObject({ code: 'password' });
    const t = await encryptCredsFile(items(), PW);
    const [m, head, body] = t.split('\n') as [string, string, string];
    for (const kdf of [{ N: 2 ** 14 }, { N: 2 ** 21 }, { N: 3 * 2 ** 16 }, { r: 1 }, { p: 9 }]) {
      const h = JSON.parse(head);
      Object.assign(h.kdf, kdf);
      expect(() => readCredsHeader([m, JSON.stringify(h), body].join('\n')), JSON.stringify(kdf)).toThrow(/outside what dop accepts/);
    }
  });

  it('--update keeps the ids by the scan id, new sign-ins get new ones', () => {
    const old = [{ id: 'i-aaaaaaaaaa', sid: 'gh:github.com:anna' }, { id: 'i-cccccccccc', sid: 'gone' }];
    const out = keepIds([{ sid: 'netrc:x:anna' }, { sid: 'gh:github.com:anna' }], old);
    expect(out[1]!.id).toBe('i-aaaaaaaaaa');
    expect(out[0]!.id).toMatch(/^i-[0-9a-f]{10}$/);
    expect(out[0]!.id).not.toBe('i-cccccccccc');
  });
});

function fakeCtx() {
  const audit: { actor: string; kind: string; data: unknown }[] = [];
  const saved: any[] = [];
  const creds: { name: string; workspace: string; resource: any }[] = [];
  const catalogue = {
    find: (_k: string, n: string, ws: string) => creds.find((c) => c.name === n && c.workspace === ws),
    ofKind: () => creds,
  };
  const settings = { catalogue, save: ({ doc }: any) => { saved.push(doc); creds.push({ name: doc.metadata.name, workspace: doc.metadata.workspace, resource: doc }); return { status: 'applied' }; } };
  return { audit, saved, ctx: { workspace: 'acme', settings: () => settings as any, store: { audit: (e: any) => { audit.push(e); } } as any } };
}

describe('the credentials file in core', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dop-creds-file-'));
  const file = join(dir, 'laptop.dopcreds');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(file, await encryptCredsFile(items(), PW, { now: new Date('2026-12-28T10:00:00Z') }), { mode: 0o600 });

  it('locked at start; a person unlocks; values in memory only; Lock now forgets them', async () => {
    let now = 1_800_000_000_000;
    const logs: string[] = [];
    const redacted: string[] = [];
    const seen: string[] = [];
    const svc = new CredsFileService({ path: file, statePath: join(dir, 'state', 'creds-file.json'), now: () => now, log: (s) => logs.push(s), redact: (v) => redacted.push(v),
      fetch: async (url) => { seen.push(url); return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ login: 'anna' }) } as any; } });
    const { ctx, audit, saved } = fakeCtx();
    expect(svc.view(ctx)).toMatchObject({ name: 'laptop.dopcreds', locked: true, count: 2, created: '2026-12-28T10:00:00.000Z', triesLeft: MAX_TRIES, idleMinutes: 0 });
    expect(svc.view(ctx).items).toBeUndefined();
    expect(svc.inbox({ canUnlock: true, ctx })).toEqual([expect.objectContaining({ locked: true, name: 'laptop.dopcreds', count: 2, canUnlock: true })]);
    await expect(svc.secret({ file: 'laptop.dopcreds', item: 'i-aaaaaaaaaa' })).rejects.toThrow(/locked/);
    // a seat never unlocks
    await expect(svc.unlock('mcp:claude', [], PW, ctx)).rejects.toThrow();
    const r = await svc.unlock('anna', ['platform-lead'], PW, ctx);
    expect(r).toMatchObject({ locked: false, count: 2, unlockedBy: 'anna' });
    expect(r.made).toEqual(['github-anna', 'git-https-i-bbbbbbbbbb']);
    expect(saved[0].spec).toEqual({ type: 'github-token', source: { file: 'laptop.dopcreds', item: 'i-aaaaaaaaaa' } });
    expect(redacted).toEqual([VALUE, ROOT2, VALUE2]);
    expect(await svc.secret({ file: 'laptop.dopcreds', item: 'i-aaaaaaaaaa' })).toEqual({ value: VALUE });
    await expect(svc.secret({ file: 'other', item: 'i-aaaaaaaaaa' })).rejects.toThrow(/not mounted here/);
    expect(audit.map((a) => a.kind)).toContain('creds-file.unlocked');
    // a second unlock (after a restart: a new service) makes no second credential
    svc.lock('anna', 'Lock now', ctx);
    expect(svc.isLocked()).toBe(true);
    await expect(svc.secret({ file: 'laptop.dopcreds', item: 'i-aaaaaaaaaa' })).rejects.toThrow(/locked/);
    now += TRY_GAP_MS;
    expect((await svc.unlock('anna', ['platform-lead'], PW, ctx)).made).toEqual([]);
    expect(saved).toHaveLength(2);
    // the idle lock: off by default; 15 minutes
    expect(() => svc.setIdle('anna', [], 3, ctx)).toThrow(/0 \(off\) or 5 to 1440/);
    svc.setIdle('anna', [], 15, ctx);
    now += 14 * 60_000; svc.tick(); expect(svc.isLocked()).toBe(false);
    await svc.secret({ file: 'laptop.dopcreds', item: 'i-aaaaaaaaaa' });
    now += 14 * 60_000; svc.tick(); expect(svc.isLocked()).toBe(false);
    now += 2 * 60_000; svc.tick(); expect(svc.isLocked()).toBe(true);
    expect(audit.map((a) => a.kind)).toContain('creds-file.locked');
    // nothing of a value in the state, the log or the audit
    const all = [...logs, JSON.stringify(audit), JSON.stringify(saved), ...readdirSync(join(dir, 'state')).map((f) => readFileSync(join(dir, 'state', f), 'utf8'))].join('\n');
    expect(all.includes(VALUE) || all.includes(VALUE2)).toBe(false);
  });

  it('wrong passwords: counted, one try every 2 seconds, locked out after 5, then a good one works', async () => {
    let now = 1_900_000_000_000;
    const svc = new CredsFileService({ path: file, now: () => now });
    const { ctx, audit } = fakeCtx();
    const tryPw = async (pw: string) => { try { await svc.unlock('anna', [], pw, ctx); return 200; } catch (e) { return (e as CredsFileLockedError).status; } };
    expect(await tryPw('wrong password 1')).toBe(403);
    expect(await tryPw('wrong password 2')).toBe(429); // too soon
    for (let k = 2; k < MAX_TRIES; k++) { now += TRY_GAP_MS; expect(await tryPw(`wrong password ${k}`)).toBe(403); }
    expect(svc.view(ctx).triesLeft).toBe(1);
    now += TRY_GAP_MS;
    expect(await tryPw('wrong password 5')).toBe(429);
    expect(svc.view(ctx).lockedUntil).toBe(now + LOCKOUT_MS);
    now += TRY_GAP_MS;
    expect(await tryPw(PW)).toBe(429); // even the right one, while locked out
    now += LOCKOUT_MS;
    expect(await tryPw(PW)).toBe(200);
    expect(svc.view(ctx).triesLeft).toBe(MAX_TRIES);
    expect(audit.filter((a) => a.kind === 'creds-file.unlock-failed')).toHaveLength(MAX_TRIES);
  });

  it('an end date passed or a 401 makes the item stale: an Inbox card to export again', async () => {
    let now = Date.parse('2027-01-10T00:00:00Z');
    const svc = new CredsFileService({ path: file, now: () => now, fetch: async (url) => ({ ok: !url.includes('github'), status: url.includes('github') ? 401 : 200, headers: { get: () => null }, json: async () => ({}) }) as any });
    const { ctx } = fakeCtx();
    await svc.unlock('anna', [], PW, ctx);
    expect(await svc.verify(true)).toEqual(['i-aaaaaaaaaa']);
    now = Date.parse('2027-03-02T00:00:00Z');
    svc.tick();
    const cards = svc.inbox({ canUnlock: true, ctx });
    expect(cards.map((c) => [c.item, c.fix])).toEqual([['i-aaaaaaaaaa', 'dop connect --export --update laptop.dopcreds'], ['i-bbbbbbbbbb', 'dop connect --export --update laptop.dopcreds']]);
    expect(String(cards[1]!.why)).toMatch(/ended on 2027-03-01/);
    expect(svc.health(ctx).map((x) => x.kind)).toEqual(['stale', 'stale']);
    svc.lock('anna');
    expect(svc.health(ctx).map((x) => x.kind)).toEqual(['locked', 'locked']);
  });
});
