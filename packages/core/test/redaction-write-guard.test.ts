// MCP-13: the model reads files through redaction, so code lines that look like a secret reach it as
// `[REDACTED:assignment]`. Those placeholders went back into the pull request: once copied by the agent, and once
// because stage_file redacted the whole file it took from the checkout. 13 real lines of a page, a test and the
// changelog were replaced and the page script no longer parsed. Now a placeholder the base does not have is refused
// (file tools, stage_file, open_pull_request, core's write), and the file core commits is never redacted.
import { describe, expect, it } from 'vitest';
import { makeRedactor, newPlaceholders, newSecrets, REDACTED_MARK, secretRefusal } from '../src/redact.js';
import { draftTools, type Draft } from '../src/outputs.js';
import { giteaWriter, githubWriter, VcsError, type FileCheck } from '../src/vcs.js';

const redact = makeRedactor();

// the lines of the MCP-13 pull request, as main has them and as the agent's commits carried them
const MAIN_LINES = [
  "    const body = mode === 'code' ? { name: name.value.trim(), code: code.value.trim() } : { token: tok.value.trim() };",
  "  const token = out[0]!.split('\\n')[0]!;",
  "async function signIn(page: Page, url: string, token: string, hash = '#inbox') {",
  "    return h('div', { class: 'card', 'data-source-token': x.name },",
  "        h('span', { class: `pill ${x.token ? 'ok' : 'you'}`, 'data-has-token': String(!!x.token) }, 'token'),",
  "  client Secret: `ca.crt`, `tls.crt`, `tls.key`) or `DOP_STORE_CLUSTER_CA_FILE` / `_CERT_FILE` / `_KEY_FILE`, with",
];
const PAGE = ['<script>', 'function showLogin(mode) {', ...MAIN_LINES, '}', '</script>', ''].join('\n');
const SHOWN = redact(PAGE);
const SKINS = PAGE.replace('function showLogin(mode) {', "const SKINS = ['slate', 'night', 'neon', 'forest', 'plum', 'paper'];\nfunction showLogin(mode) {");

describe('the MCP-13 lines', () => {
  it('each looks like a secret to the redactor: the model sees placeholders', () => {
    for (const l of MAIN_LINES) expect(redact(l)).toMatch(REDACTED_MARK);
    expect(SHOWN).not.toContain('tok.value.trim()');
  });

  it('the page as read, the change made on it: every placeholder line is new, the file is refused', () => {
    const copied = redact(SKINS);
    const r = newSecrets(copied, PAGE, redact);
    expect(r.placeholders).toEqual([4, 5, 6, 7, 8, 9]);
    expect(newPlaceholders(copied, PAGE)).toEqual(r.placeholders);
    const why = secretRefusal('packages/cli/ui/index.html', r)!;
    expect(why).toContain('packages/cli/ui/index.html holds the placeholder "[REDACTED…]" on lines 4, 5, 6, 7, 8, 9, where its base has other text');
    expect(why).toContain('edit_file, change a smaller passage that leaves them out');
  });

  it('the change made on the real file: the secret-looking lines are main\'s, nothing is new, the file goes as it is', () => {
    expect(newSecrets(SKINS, PAGE, redact)).toEqual({ placeholders: [], secrets: [] });
    expect(secretRefusal('index.html', newSecrets(SKINS, PAGE, redact))).toBeUndefined();
  });

  it('a placeholder the base really holds (a test of the redactor) may stay; a new one may not', () => {
    const base = "expect(r).toBe('[REDACTED:assignment]');\n";
    expect(newSecrets(`${base}// more\n`, base, redact)).toEqual({ placeholders: [], secrets: [] });
    expect(newSecrets(`${base}x = '[REDACTED]';\n`, base, redact).placeholders).toEqual([2]);
  });
});

describe('new secrets against the base', () => {
  const key = `AKIA${'Q'.repeat(16)}`;
  it('a new or changed secret-looking line is refused with its line; a new file has an empty base', () => {
    expect(newSecrets(`a\nconst k = "${key}";\n`, 'a\n', redact)).toEqual({ placeholders: [], secrets: [{ line: 2, kind: 'aws-access-key' }] });
    expect(newSecrets('password = "hunter2hunter2"\n', '', redact).secrets).toEqual([{ line: 1, kind: 'assignment' }]);
    expect(secretRefusal('a.js', newSecrets(`k = "${key}"\n`, '', redact))).toContain('a.js adds a text that looks like a secret (aws-access-key on line 1): core puts no new secret into a pull request');
  });

  it('a private key over several lines is found by its kind, also when some of its lines are in the base', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----\n';
    const base = 'x\n-----END RSA PRIVATE KEY-----\n';
    const r = newSecrets(`x\n${pem}`, base, redact);
    expect(r.placeholders).toEqual([]);
    expect(r.secrets).toEqual([{ kind: 'private-key' }]);
    expect(secretRefusal('k.pem', r)).toContain('private-key, over several lines or repeated');
    // the same key already in the base: not new
    expect(newSecrets(`x\n${pem}y\n`, `x\n${pem}`, redact)).toEqual({ placeholders: [], secrets: [] });
  });

  it('a known value (a minted credential) is refused anywhere', () => {
    const r = makeRedactor(['minted-0123456789']);
    expect(newSecrets('url = "https://h/?t=minted-0123456789"\n', '', r).secrets).toEqual([{ line: 1, kind: 'known' }]);
  });
});

describe('stage_file and open_pull_request', () => {
  const signal = new AbortController().signal;
  const setup = (checkout: Record<string, string>, base?: Record<string, string>) => {
    const draft: Draft = { files: [] };
    const checkedOut = (_repo: string, path: string) => (path in checkout ? Promise.resolve(checkout[path]!) : Promise.reject(new Error('no such file')));
    const asked: string[] = [];
    const baseFile = base ? async (repo: string, ref: string, path: string) => { asked.push(`${repo}@${ref}:${path}`); return base[path]; } : undefined;
    const tools = draftTools({ kind: 'pull-request', host: 'gitea', credential: 'gitea-sandbox', repo: 'acme/web' } as never, draft, { redact, now: () => 0, checkedOut, ...(baseFile ? { baseFile } : {}) });
    const call = (name: string, input: Record<string, string>) => tools.find((t) => t.name === name)!.run(input, signal);
    const open = () => call('open_pull_request', { base: 'main', branch: 'feat/skins', title: 'Skins', body: 'MCP-13' });
    return { draft, asked, call, open };
  };

  it('a file from the checkout is staged as it is, never redacted', async () => {
    const s = setup({ 'ui/index.html': SKINS }, { 'ui/index.html': PAGE });
    expect((await s.call('stage_file', { path: 'ui/index.html' })).isError).toBeUndefined();
    expect(s.draft.files).toEqual([{ path: 'ui/index.html', content: SKINS }]);
    expect((await s.open()).text).toContain('drafted: feat/skins → main');
    expect(s.asked).toEqual(['acme/web@main:ui/index.html']);
  });

  it('a content given with a placeholder the checkout does not have is refused at once', async () => {
    const s = setup({ 'ui/index.html': PAGE });
    const r = await s.call('stage_file', { path: 'ui/index.html', content: redact(SKINS) });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('refused: ui/index.html holds the placeholder "[REDACTED…]" on lines 4, 5, 6, 7, 8, 9');
    expect(r.text).toContain('stage it again without content');
    expect(s.draft.files).toEqual([]);
  });

  it('the checkout file holding a placeholder main does not have: open_pull_request refuses, nothing is drafted', async () => {
    const s = setup({ 'ui/index.html': redact(SKINS) }, { 'ui/index.html': PAGE });
    expect((await s.call('stage_file', { path: 'ui/index.html' })).isError).toBeUndefined();
    const r = await s.open();
    expect(r.isError).toBe(true);
    expect(r.text).toContain('ui/index.html holds the placeholder "[REDACTED…]" on lines 4, 5, 6, 7, 8, 9, where its base has other text');
    expect(r.text).toContain('Nothing was drafted');
    expect(s.draft.pr).toBeUndefined();
  });

  it('the host does not answer: open_pull_request drafts, core checks again when it writes', async () => {
    const s = setup({ 'a.js': 'x\n' });
    const tools = draftTools({ kind: 'pull-request', host: 'gitea', credential: 'c', repo: 'acme/web' } as never, s.draft, { redact, now: () => 0, checkedOut: () => Promise.resolve('x\n'), baseFile: () => Promise.reject(new Error('down')) });
    await tools.find((t) => t.name === 'stage_file')!.run({ path: 'a.js' }, signal);
    expect((await tools.find((t) => t.name === 'open_pull_request')!.run({ base: 'main', branch: 'b', title: 't', body: 'b' }, signal)).isError).toBeUndefined();
  });
});

describe("core's write: every file checked against base before anything is written", () => {
  const check: FileCheck = (path, content, base) => secretRefusal(path, newSecrets(content, base ?? '', redact));
  const draft = (content: string) => ({ repo: 'acme/web', base: 'main', branch: 'feat/skins', title: 'Skins', body: 'MCP-13', files: [{ path: 'ui/index.html', content }] });
  const host = (raw: (url: URL, init: RequestInit) => Response | undefined) => {
    const calls: string[] = [];
    const fetch = async (url: string, init: RequestInit = {}) => {
      const u = new URL(url);
      calls.push(`${init.method ?? 'GET'} ${u.pathname}${u.search}`);
      const r = raw(u, init);
      if (r) return r;
      if (init.method === 'POST' && u.pathname.endsWith('/pulls')) return new Response(JSON.stringify({ number: 1, html_url: 'https://h/pr/1' }), { status: 201 });
      if (init.method === 'POST' && u.pathname.endsWith('/git/refs')) return new Response('{}', { status: 201 });
      if (init.method === 'POST' || init.method === 'PUT') return new Response('{}', { status: 201 });
      if (u.pathname.endsWith('/git/ref/heads/main')) return new Response(JSON.stringify({ object: { sha: 'c0ffee' } }), { status: 200 });
      if (u.pathname.endsWith('/pulls')) return new Response('[]', { status: 200 });
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    };
    return { calls, fetch, writes: () => calls.filter((c) => !c.startsWith('GET')) };
  };

  it('Gitea: the base read raw; a placeholder main does not have stops the pull request before the branch', async () => {
    const h = host((u) => (u.pathname === '/api/v1/repos/acme/web/raw/ui/index.html' && u.searchParams.get('ref') === 'main' ? new Response(PAGE) : undefined));
    const w = giteaWriter({ url: 'https://git.example.com', token: 't', fetch: h.fetch });
    await expect(w.openPullRequest(draft(redact(SKINS)), { ownBranch: false, check })).rejects.toThrow(VcsError);
    await expect(w.openPullRequest(draft(redact(SKINS)), { ownBranch: false, check })).rejects.toThrow('core did not write the pull request: ui/index.html holds the placeholder');
    expect(h.writes()).toEqual([]);
    // the real change goes, the secret-looking lines as main has them
    const ok = await w.openPullRequest(draft(SKINS), { ownBranch: false, check });
    expect(ok.number).toBe(1);
    expect(h.writes()).toEqual(['POST /api/v1/repos/acme/web/branches', 'POST /api/v1/repos/acme/web/contents/ui/index.html', 'POST /api/v1/repos/acme/web/pulls']);
  });

  it('GitHub: the base read through the raw media type; a new file has an empty base', async () => {
    const accept: string[] = [];
    const h = host((u, init) => {
      if (u.pathname === '/repos/acme/web/contents/ui/index.html' && u.searchParams.get('ref') === 'main') {
        accept.push((init.headers as Record<string, string>).Accept!);
        return new Response(PAGE);
      }
      return undefined;
    });
    const w = githubWriter({ token: 't', fetch: h.fetch });
    await expect(w.openPullRequest(draft(redact(SKINS)), { ownBranch: false, check })).rejects.toThrow('ui/index.html holds the placeholder "[REDACTED…]" on lines 4, 5, 6, 7, 8, 9');
    expect(accept).toEqual(['application/vnd.github.raw+json']);
    expect(h.writes()).toEqual([]);
    expect(await w.readFile('acme/web', 'main', 'missing.js')).toBeUndefined();
    await expect(githubWriter({ token: 't', fetch: host(() => undefined).fetch }).openPullRequest({ ...draft(SHOWN), files: [{ path: 'new.js', content: SHOWN }] }, { ownBranch: false, check })).rejects.toThrow('new.js holds the placeholder');
  });
});
