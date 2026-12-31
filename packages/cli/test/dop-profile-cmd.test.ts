/**
 * dop profile export / import against a stand-in dop (fake fetch): what is sent, what is printed, what is refused.
 * The passphrase and the one-time code go to the server in the request body only: never to stdout or stderr.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CredStore } from '../src/tui/creds.js';
import { identityIn, isAge, planLines, profile, type Plan, type ProfileIo } from '../src/tui/profile-cmd.js';

const PASS = 'correct horse battery staple';
const AGE = Buffer.concat([Buffer.from('age-encryption.org/v1\n-> scrypt c2FsdA 18\nbW9jaw\n--- aGVhZA\n'), Buffer.from([0, 1, 2, 250, 251])]);
const WAIT = `age1${'z'.repeat(58)}`;

const plan: Plan = {
  name: 'hs', from: 'hs', encrypted: true, secrets: true, facts: 2,
  items: [
    { kind: 'Agent', name: 'triage', status: 'changed', tier: 'now', changes: ['model: sonnet → haiku'], diff: [{ op: ' ', text: 'kind: Agent' }, { op: '-', text: '  model: sonnet' }, { op: '+', text: '  model: haiku' }], errors: [] },
    { kind: 'Credential', name: 'gitea', status: 'new', tier: 'W1', diff: [{ op: '+', text: 'kind: Credential' }], errors: [] },
    { kind: 'Policy', name: 'default', status: 'same', tier: 'now', diff: [], errors: [] },
  ],
  connections: [{ name: 'gitea', provider: 'gitea', secret: 'filled', fields: ['token'] }, { name: 'slack', provider: 'slack', secret: 'placeholder', fields: [] }],
};

function stand(o: { workspace?: string; url?: string } = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), 'dop-prof-')), 'dop');
  const creds = new CredStore({ dir, keychain: null });
  const url = o.url ?? 'https://dop.example.com';
  creds.save({ url, name: 'anna', device: 'mac', session: 's', access: 'dopd_a', refresh: 'dopr_a', accessUntil: Date.now() + 3_600_000, refreshUntil: Date.now() + 86_400_000 }, 'prod');
  const sent: { method: string; path: string; body: any }[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ method: init?.method ?? 'GET', path: `${u.pathname}${u.search}`, body });
    const p = u.pathname.replace(/^\/w\/[a-z0-9-]+/, '');
    if (p === '/api/me') return Response.json({ name: 'anna', workspace: o.workspace ?? 'hs', roles: [] });
    if (p === '/api/profile/export') return Response.json({ name: 'hs', yaml: 'kind: Workspace\nmetadata:\n  name: hs\n', placeholders: 2, facts: u.searchParams.get('facts') ? 3 : 0 });
    if (p === '/api/profile/export/encrypted') {
      if (body.totp !== '123456') return Response.json({ error: 'wrong one-time code' }, { status: 403 });
      if (body.recipient === WAIT) return Response.json({ name: 'hs', waiting: true, request: 4, approvers: ['platform-lead'], note: 'export request #4 waits for a second person (platform-lead): they approve it in Settings → Profiles; then export again within an hour, to the same target' });
      return Response.json({ name: 'hs', file: AGE.toString('base64'), bytes: AGE.length, sha256: 'ab12' });
    }
    if (p === '/api/profile/import/plan') return Response.json(plan);
    if (p === '/api/profile/import') return Response.json({ proposals: [41, 42], request: 7, facts: 2, placeholders: ['slack'] });
    return Response.json({ error: 'not found' }, { status: 404 });
  }) as typeof fetch;
  const out: string[] = [];
  const err: string[] = [];
  const written: (Buffer | string)[] = [];
  const asked: string[] = [];
  const answers: string[] = [];
  const files = new Map<string, Buffer>();
  const io: ProfileIo = {
    out: (s) => out.push(s), err: (s) => err.push(s), write: (b) => written.push(b), stdoutTTY: false, creds, fetch: f, env: {},
    ask: async (q) => { asked.push(q); if (!answers.length) throw new Error('no terminal'); return answers.shift()!; },
    readFile: (p) => { const b = files.get(p); if (!b) throw new Error(`ENOENT ${p}`); return b; },
  };
  const all = () => [...out, ...err, ...written.map(String)].join('\n');
  return { io, sent, out, err, written, asked, answers, files, all, creds };
}

describe('dop profile export', () => {
  it('YAML without secrets to stdout, the counts on stderr; --facts asks for the facts', async () => {
    const s = stand();
    expect(await profile(['export', 'hs', '--facts'], s.io)).toBe(0);
    expect(String(s.written[0])).toBe('kind: Workspace\nmetadata:\n  name: hs\n');
    expect(s.err[0]).toBe('profile hs: exported without secrets; 2 secrets are placeholders to fill in; 3 facts');
    expect(s.sent.map((x) => x.path)).toEqual(['/api/me', '/api/profile/export?facts=1']);
  });

  it('another profile of the same address: /w/<profile>; a context bound to another profile is refused', async () => {
    const s = stand({ workspace: 'acme' });
    expect(await profile(['export', 'hs'], s.io)).toBe(0);
    expect(s.sent.at(-1)!.path).toBe('/w/hs/api/profile/export');
    const t = stand({ workspace: 'acme', url: 'https://dop.example.com/w/acme' });
    expect(await profile(['export', 'hs', '--context', 'prod'], t.io)).toBe(2);
    expect(t.err[0]).toContain('this context is profile acme');
    expect(await profile(['export', 'Bad_Name'], t.io)).toBe(2);
  });

  it('--encrypt: the passphrase twice and a fresh code; the age file as bytes; nothing secret printed', async () => {
    const s = stand();
    s.answers.push(PASS, PASS, '123456');
    expect(await profile(['export', 'hs', '--encrypt'], s.io)).toBe(0);
    expect(Buffer.compare(s.written[0] as Buffer, AGE)).toBe(0);
    expect(s.asked).toEqual(['Passphrase: ', 'The passphrase again: ', 'A fresh one-time code (an export with secrets needs it): ']);
    expect(s.sent.at(-1)).toEqual({ method: 'POST', path: '/api/profile/export/encrypted', body: { facts: false, passphrase: PASS, totp: '123456' } });
    expect(s.err[0]).toContain('WITH its secrets');
    expect(s.all()).not.toContain(PASS);
  });

  it('--encrypt that waits for a second person: the note on stderr, exit 3, nothing written', async () => {
    const s = stand();
    s.answers.push('123456');
    expect(await profile(['export', 'hs', '--encrypt', '--recipient', WAIT], s.io)).toBe(3);
    expect(s.written).toEqual([]);
    expect(s.err[0]).toBe('profile hs: export request #4 waits for a second person (platform-lead): they approve it in Settings → Profiles; then export again within an hour, to the same target');
  });

  it('--encrypt refuses a terminal as stdout, two different or short passphrases, a wrong code; --recipient asks no passphrase', async () => {
    const tty = stand();
    tty.io.stdoutTTY = true;
    expect(await profile(['export', 'hs', '--encrypt'], tty.io)).toBe(2);
    expect(tty.err[0]).toContain('redirect it');
    const diff = stand();
    diff.answers.push(PASS, `${PASS}!`);
    expect(await profile(['export', 'hs', '--encrypt'], diff.io)).toBe(2);
    expect(diff.err[0]).toContain('differ');
    expect(diff.sent.some((x) => x.path.includes('encrypted'))).toBe(false);
    const short = stand();
    short.answers.push('short');
    expect(await profile(['export', 'hs', '--encrypt'], short.io)).toBe(2);
    expect(short.err[0]).toContain('at least 12');
    const wrong = stand();
    wrong.answers.push(PASS, PASS, '000000');
    expect(await profile(['export', 'hs', '--encrypt'], wrong.io)).toBe(1);
    expect(wrong.err[0]).toContain('wrong one-time code');
    expect(wrong.written).toEqual([]);
    const rec = stand();
    const key = `age1${'q'.repeat(58)}`;
    rec.io.env = { DOP_TOTP: '123456' };
    expect(await profile(['export', 'hs', '--encrypt', '--recipient', key], rec.io)).toBe(0);
    expect(rec.asked).toEqual([]);
    expect(rec.sent.at(-1)!.body).toEqual({ facts: false, recipient: key, totp: '123456' });
    expect(await profile(['export', 'hs', '--recipient', key], rec.io)).toBe(2);
    expect(await profile(['export', 'hs', '--encrypt', '--recipient', 'age1short'], rec.io)).toBe(2);
  });

  it('scripts: DOP_PASSPHRASE_FILE and DOP_TOTP instead of questions', async () => {
    const s = stand();
    s.files.set('/run/pass', Buffer.from(`${PASS}\n`));
    s.io.env = { DOP_PASSPHRASE_FILE: '/run/pass', DOP_TOTP: '123456' };
    expect(await profile(['export', 'hs', '--encrypt', '--facts'], s.io)).toBe(0);
    expect(s.asked).toEqual([]);
    expect(s.sent.at(-1)!.body).toEqual({ facts: true, passphrase: PASS, totp: '123456' });
  });
});

describe('dop profile import', () => {
  it('an age file: the passphrase once, the plan as a diff, a yes, then the proposals and the import request', async () => {
    const s = stand();
    s.files.set('hs.dop.age', AGE);
    s.answers.push(PASS, 'y');
    expect(await profile(['import', 'hs', 'hs.dop.age'], s.io)).toBe(0);
    const planCall = s.sent.find((x) => x.path === '/api/profile/import/plan')!;
    expect(planCall.body).toEqual({ file: AGE.toString('base64'), passphrase: PASS });
    expect(s.sent.at(-1)).toEqual({ method: 'POST', path: '/api/profile/import', body: { file: AGE.toString('base64'), passphrase: PASS } });
    expect(s.out).toContain('~ Agent/triage  changed · now');
    expect(s.out).toContain('    -   model: sonnet');
    expect(s.out).toContain('    +   model: haiku');
    expect(s.out).toContain('    · model: sonnet → haiku');
    expect(s.out).toContain('  gitea (gitea): secret given (token); waits for a W1 approval');
    expect(s.out).toContain('  slack (slack): a placeholder: enter the secret in Connections → All sign-ins');
    expect(s.out).toContain('proposed: #41, #42 (Inbox → proposals; nothing counts until approved)');
    expect(s.out.some((l) => l.includes('import request #7'))).toBe(true);
    expect(s.all()).not.toContain(PASS);
  });

  it('No at the question proposes nothing; --identity sends the key line; YAML goes as text', async () => {
    const s = stand();
    s.files.set('hs.dop.age', AGE);
    s.answers.push(PASS, 'n');
    expect(await profile(['import', 'hs', 'hs.dop.age'], s.io)).toBe(1);
    expect(s.sent.some((x) => x.path === '/api/profile/import')).toBe(false);
    const k = stand();
    k.files.set('hs.dop.age', AGE);
    k.files.set('key.txt', Buffer.from(`# created: 2026-12-20\n# public key: age1x\nAGE-SECRET-KEY-1${'Q'.repeat(58)}\n`));
    expect(await profile(['import', 'hs', 'hs.dop.age', '--identity', 'key.txt', '--yes'], k.io)).toBe(0);
    expect(k.asked).toEqual([]);
    expect(k.sent.at(-1)!.body.identity).toBe(`AGE-SECRET-KEY-1${'Q'.repeat(58)}`);
    expect(k.all()).not.toContain('AGE-SECRET-KEY');
    const y = stand();
    y.files.set('hs.yaml', Buffer.from('kind: Workspace\n'));
    expect(await profile(['import', 'hs', 'hs.yaml', '--yes', '--why', 'from the backup'], y.io)).toBe(0);
    expect(y.sent.at(-1)!.body).toEqual({ yaml: 'kind: Workspace\n', why: 'from the backup' });
    expect(await profile(['import', 'hs', 'hs.yaml', '--identity', 'key.txt'], y.io)).toBe(2);
  });

  it('the helpers: age detection, identity lines, a plan with nothing to change, unknown commands', async () => {
    expect(isAge(AGE)).toBe(true);
    expect(isAge(Buffer.from('-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n'))).toBe(true);
    expect(isAge(Buffer.from('kind: Workspace\n'))).toBe(false);
    expect(identityIn('# x\n\nAGE-SECRET-KEY-1ABC\n')).toBe('AGE-SECRET-KEY-1ABC');
    expect(identityIn('nothing')).toBeUndefined();
    expect(planLines({ ...plan, items: [], connections: [], facts: 0, encrypted: false })).toEqual(['Import into profile hs (exported from hs):', '', '  no resources']);
    const s = stand();
    expect(await profile(['nope'], s.io)).toBe(2);
    expect(await profile(['export'], s.io)).toBe(2);
    expect(await profile(['export', 'hs', '--bogus'], s.io)).toBe(2);
    expect(s.err.at(-1)).toContain('unknown argument --bogus');
  });
});
