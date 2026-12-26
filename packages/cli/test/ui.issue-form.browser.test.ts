/**
 * The chat's "New issue" form in a real browser: two explicit buttons ("Create", and "Create — dop takes it", which is
 * off with the reason where no intake reads the place), Regenerate a real button in light and dark; and the server
 * away during a deploy: the reads (labels, draft, options) try again by themselves and the form ends up filled with no
 * error left, while a create that gets a 502 is sent once and says plainly that dop is restarting.
 * Sample data only. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots.
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ChatIssues, ChatService, GiteaIssues, Operator, Outbox, ScriptedModel, type GiteaHttp } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

/** Who Gitea lists as assignable per repository (sample people; e-mails are never passed on). */
const ASSIGNEES: Record<string, { id: number; login: string; full_name: string; email?: string }[]> = {
  'acme/infra': [{ id: 3, login: 'anna', full_name: 'Anna Berg', email: 'anna@example.com' }, { id: 4, login: 'bob', full_name: 'Bob Stone' }, { id: 5, login: 'carl', full_name: '' }],
  'acme/web': [{ id: 3, login: 'anna', full_name: 'Anna Berg' }],
  'tools/ci': [{ id: 6, login: 'dana', full_name: 'Dana Ek' }],
};
const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const DOWN = 'dop is restarting or unreachable — try again in a moment';
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-issueform-'));
  cpSync(EXAMPLES, join(dir, 'agents'), { recursive: true });
  writeFileSync(join(dir, 'agents', 'gitea.yaml'), 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: Credential\nmetadata: { name: gitea-write, workspace: acme }\nspec: { type: gitea-token, source: { store: gitea-write }, repositories: ["acme/infra", "acme/web", "tools/*"] }\n');
  const cat = loadCatalogue(join(dir, 'agents'));
  expect(cat.invalid).toEqual([]);
  const store = new SqliteStateStore(':memory:');
  const model = new ScriptedModel({
    agent: () => ({ calls: [], text: 'web-1 runs out of memory: the limit is `256Mi`, OOMKilled 7 times today.' }),
    structured: { chat: () => ({ title: 'Raise the memory limit of web', body: '## What\n\nRaise the memory limit of web to 512Mi.\n\n## Acceptance\n\n- [ ] no OOMKilled for a day' }) },
  });
  const posts: Record<string, unknown>[] = [];
  const assigneeGets: string[] = [];
  const ok = (json: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(json) });
  const gitea: GiteaHttp = async (url, init) => {
    const path = new URL(url).pathname.replace('/api/v1', '');
    if (init.method === 'GET' && /^\/repos\/acme\/(infra|web)\/labels$/.test(path)) return ok([{ id: 1, name: 'bug' }, { id: 2, name: 'dop' }]);
    if (init.method === 'GET' && path === '/orgs/acme/labels') return ok([]);
    if (init.method === 'GET' && /^\/repos\/tools\/[a-z]+\/labels$/.test(path)) return ok([]);
    if (init.method === 'GET' && path === '/orgs/tools/labels') return ok([]);
    if (init.method === 'GET' && path.endsWith('/assignees')) { assigneeGets.push(path); return ok(ASSIGNEES[path.slice(7, -10)] ?? []); }
    if (init.method === 'POST' && /^\/repos\/(acme\/(infra|web)|tools\/[a-z]+)\/issues$/.test(path)) { posts.push(JSON.parse(init.body!)); return ok({ number: 41, html_url: 'https://git.example.com/acme/infra/issues/41' }, 201); }
    return ok({ message: 'not found' }, 404);
  };
  let issues: ChatIssues | undefined;
  const chat = new ChatService({ store, workspace: 'acme', catalogue: () => cat, model, issues: () => !!issues });
  const outbox = new Outbox({ store, workspace: 'acme' });
  issues = new ChatIssues({ store, workspace: 'acme', catalogue: () => cat, chat, outbox, model, writes: () => true, trackers: () => [],
    gitea: { repos: () => [{ repo: 'acme/infra', intake: 'gitea-issues', labels: ['dop'] }, { repo: 'acme/web', credential: 'gitea-write' }, { repo: 'tools/*', credential: 'gitea-write' }], issues: (repo) => new GiteaIssues({ repository: repo, auth: async () => JSON.stringify({ url: 'https://git.example.com', token: 'd'.repeat(40) }), fetch: gitea }) } });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const token = tokens.add('platform-lead');
  const op = new Operator({ store, catalogue: cat, model, workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, chat, chatIssues: issues, outbox, trackersWrite: () => true, ui: (p) => uiFile(p) });
  const { port } = await api.listen(0);
  return { url: `http://127.0.0.1:${port}`, token, store, posts, assigneeGets, close: () => api.close() };
}

/** Signed in, one question asked in the Inbox chat (something to draft from). */
async function ready(b: Browser, w: Awaited<ReturnType<typeof world>>, before?: (p: Page) => Promise<void>) {
  const page = await b.newPage({ viewport: { width: 1280, height: 1000 } });
  if (before) await before(page);
  await page.goto(`${w.url}/#inbox`);
  await page.fill('input[aria-label="API token"]', w.token);
  await page.click('button:has-text("Sign in")');
  await page.waitForSelector('[data-chatpanel] [data-chatgroup=questions]');
  await page.fill('[data-chatpanel] #chatbox', 'why does web-1 restart?');
  await page.press('[data-chatpanel] #chatbox', 'Enter');
  await page.waitForSelector('[data-chatpanel] [data-msg=agent]', { timeout: 10_000 });
  return page;
}
const titleIs = (page: Page, t: string) => page.waitForFunction((x) => (document.querySelector('[data-issue-title]') as HTMLInputElement | null)?.value === x, t, { timeout: 30_000 });
/** The lower part of the form (Regenerate, the two Create buttons, the hint) in view, the chat panel shot. */
const shot = async (page: Page, path: string) => {
  await page.setViewportSize({ width: 1280, height: 1500 });
  await page.locator('[data-issue-dophint]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(150);
  await page.locator('[data-chatpanel]').screenshot({ path });
  await page.setViewportSize({ width: 1280, height: 1000 });
};
const pick = async (page: Page, value: string) => {
  await page.click('[data-issue-target] .dd-btn');
  await page.click(`.dd-pop [role=option][data-value="${value}"]`);
};

describe.skipIf(!PW)('chat issue form (browser)', () => {
  it('chat: issue form: Create and "Create — dop takes it" (dop: true; off with the reason without an intake), Regenerate is a button in light and dark', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const shots = process.env.DOP_SHOTS;
    const errors: string[] = [];
    try {
      const page = await ready(b, w);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await page.waitForSelector('[data-issue-label=bug]');
      expect(await page.locator('[data-issueform] input[type=checkbox]').count()).toBe(0);
      expect(await page.textContent('[data-issue-create]')).toBe('Create');
      expect(await page.textContent('[data-issue-create-dop]')).toBe('Create — dop takes it');
      expect(await page.isEnabled('[data-issue-create-dop]')).toBe(true);
      expect(await page.getAttribute('[data-issue-create-dop]', 'title')).toContain('intake gitea-issues picks it up');
      // Regenerate: a real button that stands out of the card, in both themes
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        const look = await page.evaluate(() => {
          const r = document.querySelector('[data-issue-regen]') as HTMLElement;
          const card = document.querySelector('[data-issueform]') as HTMLElement;
          const s = getComputedStyle(r);
          return { tag: r.tagName, bg: s.backgroundColor, card: getComputedStyle(card).backgroundColor, border: s.borderTopWidth, cursor: s.cursor };
        });
        expect(look.tag).toBe('BUTTON');
        expect(look.bg).not.toBe(look.card);
        expect(look.border).not.toBe('0px');
        expect(look.cursor).toBe('pointer');
        if (shots) await shot(page, join(shots, `issue-form-${theme}.png`));
      }
      await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
      // a repository no intake reads: the dop button is off and says why
      await pick(page, 'gitea:acme/web');
      await page.waitForFunction(() => (document.querySelector('[data-issue-create-dop]') as HTMLButtonElement).disabled);
      expect(await page.getAttribute('[data-issue-create-dop]', 'title')).toContain('No intake of this profile reads');
      expect(await page.isEnabled('[data-issue-create]')).toBe(true);
      expect(await page.textContent('[data-issue-dophint]')).toContain('cannot take this one');
      if (shots) await shot(page, join(shots, 'issue-form-no-intake.png'));
      // back to the intake's repository: "Create — dop takes it" sends dop: true
      await pick(page, 'gitea:acme/infra');
      await page.waitForFunction(() => !(document.querySelector('[data-issue-create-dop]') as HTMLButtonElement).disabled);
      const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat/issue');
      await page.click('[data-issue-create-dop]');
      expect((await sent).postDataJSON()).toMatchObject({ dop: true, target: 'gitea:acme/infra' });
      await page.waitForSelector('[data-chatpanel] [data-issue="acme/infra#41"]', { timeout: 10_000 });
      expect(w.store.auditOf(['chat.issue.created'])[0]).toMatchObject({ data: { dop: true } });
      expect(w.posts[0]!.labels).toEqual([2]);
      // plain Create sends dop: false
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await page.waitForFunction(() => !(document.querySelector('[data-issue-create]') as HTMLButtonElement).disabled);
      const sent2 = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat/issue');
      await page.click('[data-issue-create]');
      expect((await sent2).postDataJSON()).toMatchObject({ dop: false });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.close(); }
  }, 90_000);

  it('chat: issue form while dop restarts: labels and draft 502 twice then answer → filled, no error; a create with 502 is sent once and says so plainly', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const page = await ready(b, w);
      page.on('pageerror', (e) => errors.push(e.message));
      const n = { labels: 0, draft: 0, create: 0 };
      const bad = { status: 502, contentType: 'text/html', body: '<html><body><center><h1>502 Bad Gateway</h1></center></body></html>' };
      await page.route('**/api/chat/issue/labels*', async (r) => { if (++n.labels <= 2) await r.fulfill(bad); else await r.continue(); });
      await page.route('**/api/chat/issue/draft', async (r) => { if (++n.draft <= 2) await r.fulfill(bad); else await r.continue(); });
      await page.route('**/api/chat/issue', async (r) => { n.create++; await r.fulfill(bad); });
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await page.waitForSelector('[data-issue-label=bug]', { timeout: 30_000 });
      expect(n).toMatchObject({ labels: 3, draft: 3 });
      expect(await page.textContent('[data-issue-err]')).toBe('');
      await page.waitForFunction(() => !(document.querySelector('[data-issue-create]') as HTMLButtonElement).disabled);
      await page.click('[data-issue-create]');
      await page.waitForFunction((t) => document.querySelector('[data-issue-err]')!.textContent === t, DOWN);
      await page.waitForTimeout(2500); // a retry would have come by now
      expect(n.create).toBe(1);
      expect(w.posts).toEqual([]);
      expect(await page.isEnabled('[data-issue-create]')).toBe(true); // the person may try again
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.close(); }
  }, 90_000);

  it('chat: issue form when the retries run out: a plain message, then the form loads what it missed once dop answers again', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      let down = true, tries = 0;
      const page = await ready(b, w, async (p) => { await p.addInitScript(() => { (window as unknown as { __dopRetryMs: number[] }).__dopRetryMs = [100, 100]; }); });
      page.on('pageerror', (e) => errors.push(e.message));
      await page.route('**/api/chat/issue/options*', async (r) => { tries++; if (down) await r.abort('connectionrefused'); else await r.continue(); });
      await page.click('[data-issue-new]');
      await page.waitForFunction((t) => document.querySelector('[data-issue-err]')!.textContent === t, DOWN);
      expect(tries).toBe(3);
      expect(await page.isDisabled('[data-issue-create]')).toBe(true);
      down = false;
      await page.waitForSelector('[data-issue-target] .dd-btn', { timeout: 15_000 });
      await page.waitForSelector('[data-issue-label=bug]');
      expect(await page.textContent('[data-issue-err]')).toBe('');
      expect(await page.isEnabled('[data-issue-create]')).toBe(true);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.close(); }
  }, 90_000);
  it('chat: issue form: the assignee is picked from the people Gitea lists (filter by login or name, keys, "No one"), sends the login; no browser suggestions; reloads with the repository', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const shots = process.env.DOP_SHOTS;
    const errors: string[] = [];
    const shown = (page: Page) => page.locator('.dd-pop [role=option]').evaluateAll((x) => x.map((e) => e.getAttribute('data-value')));
    try {
      const page = await ready(b, w);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await page.waitForSelector('[data-issue-assignee] .dd-btn');
      // no free text field any more, so the browser has nothing to suggest; the filter box says autocomplete off
      expect(await page.locator('[data-issueform] input[aria-label="Assignee"]').count()).toBe(0);
      expect(await page.textContent('[data-issue-assignee] .dd-btn')).toBe('No one');
      await page.click('[data-issue-assignee] .dd-btn');
      expect(await page.getAttribute('.dd-pop [data-dd-search]', 'autocomplete')).toBe('off');
      expect(await page.evaluate(() => document.activeElement?.hasAttribute('data-dd-search'))).toBe(true);
      expect(await shown(page)).toEqual(['', 'anna', 'bob', 'carl']);
      expect(await page.textContent('.dd-pop [role=option][data-value=anna]')).toBe('Anna Berganna'); // full name, then the login
      // filter by full name, then by login
      await page.fill('.dd-pop [data-dd-search]', 'ston');
      expect(await shown(page)).toEqual(['bob']);
      await page.fill('.dd-pop [data-dd-search]', 'car');
      expect(await shown(page)).toEqual(['carl']);
      await page.fill('.dd-pop [data-dd-search]', 'zz');
      expect(await page.textContent('.dd-pop [data-dd-none]')).toBe('Nothing matches');
      // keyboard: Down twice from "No one", Enter
      await page.fill('.dd-pop [data-dd-search]', '');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('ArrowDown');
      await page.keyboard.press('Enter');
      expect(await page.textContent('[data-issue-assignee] .dd-btn')).toBe('Bob Stone');
      // Up, then type and Enter
      await page.click('[data-issue-assignee] .dd-btn');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      expect(await page.textContent('[data-issue-assignee] .dd-btn')).toBe('Anna Berg');
      await page.click('[data-issue-assignee] .dd-btn');
      await page.fill('.dd-pop [data-dd-search]', 'ann');
      for (const theme of ['light', 'dark']) {
        await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
        await page.waitForTimeout(100);
        if (shots) await page.screenshot({ path: join(shots, `assignee-open-${theme}.png`) });
      }
      await page.keyboard.press('Enter');
      expect(await page.textContent('[data-issue-assignee] .dd-btn')).toBe('Anna Berg');
      await page.waitForFunction(() => !(document.querySelector('[data-issue-create]') as HTMLButtonElement).disabled);
      const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat/issue');
      await page.click('[data-issue-create]');
      expect((await sent).postDataJSON()).toMatchObject({ assignee: 'anna', target: 'gitea:acme/infra' });
      await page.waitForSelector('[data-chatpanel] [data-issue="acme/infra#41"]', { timeout: 10_000 });
      expect(w.posts[0]!.assignees).toEqual(['anna']);
      // another form: a pattern target asks for the repository first, then loads its people; again with another one
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await pick(page, 'gitea:tools/*');
      await page.waitForSelector('[data-issue-assignee-none=repo]');
      expect(await page.textContent('[data-issue-assignees]')).toBe('Name the repository first.');
      await page.fill('[data-issue-repo]', 'tools/ci');
      expect(await page.getAttribute('[data-issue-repo]', 'autocomplete')).toBe('off');
      await page.press('[data-issue-repo]', 'Tab');
      await page.waitForSelector('[data-issue-assignee] .dd-btn');
      await page.click('[data-issue-assignee] .dd-btn');
      expect(await shown(page)).toEqual(['', 'dana']);
      await page.keyboard.press('Escape');
      await page.fill('[data-issue-repo]', 'tools/empty');
      await page.press('[data-issue-repo]', 'Tab');
      await page.waitForSelector('[data-issue-assignee-none=empty]');
      expect(await page.textContent('[data-issue-assignees]')).toBe('No one can be assigned in this repository.');
      expect(w.assigneeGets).toEqual(['/repos/acme/infra/assignees', '/repos/tools/ci/assignees', '/repos/tools/empty/assignees']);
      // "No one": no assignee is sent
      await pick(page, 'gitea:acme/web');
      await page.waitForSelector('[data-issue-assignee] .dd-btn');
      await page.waitForFunction(() => !(document.querySelector('[data-issue-create]') as HTMLButtonElement).disabled);
      const sent2 = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/chat/issue');
      await page.click('[data-issue-create]');
      expect((await sent2).postDataJSON().assignee).toBeUndefined();
      // a phone, dark: the picker is a sheet and the form fits
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      if (await page.isVisible('[data-chattoggle]')) await page.click('[data-chattoggle]');
      if (await page.isVisible('[data-chat-sheet]')) await page.click('[data-chat-sheet]');
      await page.click('[data-issue-new]');
      await titleIs(page, 'Raise the memory limit of web');
      await pick(page, 'gitea:acme/infra');
      await page.waitForSelector('[data-issue-assignee] .dd-btn');
      await page.locator('[data-issue-assignee]').scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await page.click('[data-issue-assignee] .dd-btn');
      await page.waitForSelector('.dd-pop.sheet');
      await page.waitForTimeout(150);
      if (shots) await page.screenshot({ path: join(shots, 'assignee-open-390-dark.png') });
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.close(); }
  }, 90_000);
});
