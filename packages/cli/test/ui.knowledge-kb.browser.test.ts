/**
 * Knowledge bases in git in a real browser (docs/knowledge-repos.md): Connections → Repositories marks the repository
 * Knowledge base and shows its sync card (last commit, files taken, skipped, flagged, errors, links, Read now);
 * Knowledge → From git filters by source and lists Needs a place, where a person places a file. A person who is not a
 * reader of internal files sees neither them nor their number in the queue. With no knowledge base the page has one
 * action, Connect a repository: it saves the role through the Intake's config save (in force now, or waiting for
 * approval). How it works stays folded. A fake host, a sample handbook.
 * DOP_SHOTS=<dir> writes the previews (Haze, 1440 and 390). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, KbSync, KnowledgeView, Operator, ScriptedModel, Settings, stepAt, totp, type DocsFile, type DocsHost } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { memConfig, memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';
import { ddPick } from './dd.js';

const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';
const org = (n: string, level: string, parent: string, title: string) => `${M} OrgUnit\nmetadata: { name: ${n}, workspace: acme }\nspec: { level: ${level}, title: ${title}${parent ? `, parent: ${parent}` : ''} }`;
const YAML = [
  `${M} Workspace\nmetadata: { name: acme }\nspec: { keychainPrefix: devops-operator/acme/, model: m, policy: p }`,
  `${M} Policy\nmetadata: { name: p, workspace: acme }\nspec:\n  environments: {}\n  approvers: { W1: [lead] }`,
  `${M} ModelConfig\nmetadata: { name: m }\nspec: { model: claude-sonnet-5-5, route: subscription }`,
  `${M} Agent\nmetadata: { name: coordinator }\nspec: { role: coordinator, model: m, instructions: c.md }`,
  `${M} Credential\nmetadata: { name: gitea-read, workspace: acme }\nspec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"] }`,
  org('acme-co', 'company', '', 'Acme'), org('engineering', 'department', 'acme-co', 'Engineering'), org('payments', 'team', 'engineering', 'Payments'), org('platform', 'team', 'engineering', 'Platform'),
  `${M} Service\nmetadata: { name: ledger, workspace: acme }\nspec: { title: Ledger, team: payments }`,
].join('\n---\n');
const KB_INTAKE = `${M} Intake\nmetadata: { name: gitea, workspace: acme }\nspec:\n  type: gitea\n  credential: gitea-read\n  repositories:\n    - repository: acme/handbook\n      as: handbook\n      roles: [knowledge-base]\n      knowledge:\n        folders: [{ path: handbook/, node: "org:engineering" }]\n        internal: ["internal/**"]`;
// no knowledge base yet: the intake reads one repository for tickets
const TICKETS_INTAKE = `${M} Intake\nmetadata: { name: gitea, workspace: acme }\nspec:\n  type: gitea\n  credential: gitea-read\n  labels: [dop]\n  repositories:\n    - repository: acme/app`;
const TOKEN = ['xoxb', '000000000000', 'sample-not-real'].join('-');
const FILES: Record<string, string> = {
  'README.md': '# Acme handbook\n\nStart with [[Onboarding]] and [[ledger/overview|the ledger]].\n',
  'handbook/onboarding.md': '---\ntitle: Onboarding\n---\n# Onboarding\n\nDay one: a laptop and two factors. See [[On-call]].\n',
  'handbook/on-call.md': '# On-call\n\nWeekly rotation, handover on Monday.\n',
  'runbooks/ledger/overview.md': '---\nservice: ledger\n---\n# Ledger\n\nThe ledger keeps invoices and payments.\n',
  'runbooks/ledger/restart.md': '# Restarting the ledger\n\nOne replica at a time. Back to [[overview]].\n',
  'notes/payments-sync.md': '# Payments sync notes\n\nThe payments team moves the invoice export to nightly.\n',
  'notes/chat-bot.md': `# Chat bot\n\nIts token was pasted here: ${TOKEN}\n`,
  'internal/salary-bands.md': '# Salary bands\n\nReviewed in March.\n',
};

// a GitHub sign-in (a fine-grained token with Contents: read)
const GH_CRED = `${M} Credential\nmetadata: { name: gh-read, workspace: acme }\nspec: { type: github-token, source: { store: github } }`;
function world(o: { empty?: boolean; github?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kb-'));
  writeFileSync(join(dir, 'all.yaml'), [YAML, o.empty ? TICKETS_INTAKE : KB_INTAKE, ...(o.github ? [GH_CRED] : [])].join('\n---\n'));
  writeFileSync(join(dir, 'c.md'), 'coordinate');
  const store = memState();
  const settings = new Settings({ config: memConfig(), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }) });
  const cat = () => settings.catalogue;
  expect(cat().invalid).toEqual([]);
  const know = store.knowledge('acme');
  const commit = { v: 'a1b2c3d4e5f6' };
  const host: DocsHost = {
    async head() { return commit.v; },
    async list() { return Object.entries(FILES).map(([path, t]): DocsFile => ({ path, sha: `s${path.length}-${t.length}`, size: t.length })); },
    async read(_r, _c, f) { return Buffer.from(FILES[f.path]!); },
  };
  const kb = new KbSync({ know, store, catalogue: cat, workspace: 'acme', hostFor: () => host });
  const knowledge = new KnowledgeView({ store, know, catalogue: cat, workspace: 'acme' });
  const tokens = new ApiTokens(join(dir, 'tokens.json'));
  const users = new ApiUsers(join(dir, 'users.json'));
  const seeds = { anna: users.add('anna', ['lead']).secret, boris: users.add('boris', ['dev']).secret };
  const op = new Operator({ store, catalogue: cat(), model: new ScriptedModel({ structured: {}, agent: () => ({ calls: [], text: 'ok' }) } as never), workspace: 'acme', owner: 't' });
  const api = new ApiServer({ store, operator: op, catalogue: cat(), workspace: 'acme', settings, tokens, users, knowledge, kb, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
  return { api, kb, seeds, commit, settings };
}

type Page = import('playwright-core').Page;
/** A world, a browser, a signed-in page in Haze, and a full-page shot under DOP_SHOTS. */
async function start(o: { empty?: boolean; github?: boolean } = {}) {
  const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
  const w = world(o);
  const { port } = await w.api.listen(0);
  const url = `http://127.0.0.1:${port}`;
  const b = await chromium.launch();
  const errors: string[] = [];
  // one signed-in context per person (a code counts once), a page per screen size
  const ctxs = new Map<string, import('playwright-core').BrowserContext>();
  const open = async (who: 'anna' | 'boris', width: number, height = 900) => {
    let ctx = ctxs.get(who);
    if (!ctx) {
      ctx = await b.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
      expect((await ctx.request.post(`${url}/api/session`, { data: { name: who, code: totp(w.seeds[who], stepAt(Date.now())) } })).status()).toBe(200);
      ctxs.set(who, ctx);
    }
    const page = await ctx.newPage();
    await page.setViewportSize({ width, height });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.dataset.theme = 'haze'; });
    return page;
  };
  const shot = async (page: Page, name: string) => {
    if (!SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'haze'; });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(SHOTS, name), fullPage: true });
  };
  return { w, b, url, errors, open, shot };
}
/** Where `a` sits before `b` in the page. */
const before = (page: Page, a: string, b: string) => page.evaluate(([x, y]) => !!(document.querySelector(x!)!.compareDocumentPosition(document.querySelector(y!)!) & Node.DOCUMENT_POSITION_FOLLOWING), [a, b]);

describe.runIf(!!PW)('knowledge bases in git in the dashboard', () => {
  it('the sync card and Read now; From git: the source filter, Needs a place, placing a file; internal files hidden from a non-reader', async () => {
    const { w, b, url, errors, open, shot } = await start();
    try {
      // not read yet: the card says so; Read now reads it
      const page = await open('anna', 1440);
      await page.goto(`${url}/#connections?f=code`);
      await page.waitForSelector('[data-kb-card=handbook]');
      expect(await page.textContent('[data-repo="acme/handbook"] [data-roles]')).toBe('Knowledge base');
      expect(await page.locator('[data-repo="acme/handbook"] [data-kb-mark]').count()).toBe(1);
      expect(await page.textContent('[data-kb-card=handbook]')).toContain('Not read yet');
      await page.click('[data-kb-read=handbook]');
      await page.waitForSelector('[data-kb-card=handbook] [data-kb-commit="a1b2c3d4e5f6"]');
      const n = async (k: string) => page.textContent(`[data-kb-card=handbook] [data-kb-num=${k}] b`);
      expect([await n('files'), await n('flagged'), await n('errors'), await n('needs')]).toEqual(['7', '1', 'no', '4']);
      expect(await page.textContent('[data-kb-card=handbook] [data-kb-num=links]')).toContain('links resolved');
      await page.click('[data-kb-card=handbook] [data-kb-list=flagged] summary');
      const flagged = await page.textContent('[data-kb-card=handbook] [data-kb-list=flagged]');
      expect(flagged).toContain('notes/chat-bot.md');
      expect(flagged).toContain('slack-token');
      expect(flagged).not.toContain(TOKEN); // never the value
      expect(await page.getAttribute('[data-kb-card=handbook] [data-kb-internal]', 'data-kb-internal')).toBe('shown');
      await shot(page, 'kb-repositories-1440-haze.png');

      // Knowledge → From git: Needs a place, with suggestions; the source filter lists the files
      await page.goto(`${url}/#knowledge/kb`);
      await page.waitForSelector('[data-kb-queue="4"]');
      expect(await page.getAttribute('[data-knowledge-tab=kb]', 'aria-selected')).toBe('true');
      // one line on top, How it works folded; a card per knowledge base, then Needs a place (N), then the source filter
      // no lead sentence (owner 2026-12-30): it is in Help → Knowledge
      expect(await page.locator('[data-kb-lead]').count()).toBe(0);
      expect(await page.$eval('[data-kb-how]', (d) => (d as HTMLDetailsElement).open)).toBe(false);
      expect(await page.isVisible('[data-kb-how] li')).toBe(false);
      expect(await page.textContent('[data-kb-mini=handbook] [data-kb-mini-files]')).toContain('7 files taken');
      expect(await page.getAttribute('[data-kb-mini=handbook] [data-kb-mini-flagged]', 'data-kb-mini-flagged')).toBe('1');
      expect(await page.textContent('[data-kb-mini=handbook] [data-kb-mini-at]')).toMatch(/^Read /);
      expect(await page.textContent('h2:has-text("Needs a place")')).toBe('Needs a place (4)');
      expect(await before(page, '[data-kb-minis]', '[data-kb-queue]')).toBe(true);
      expect(await before(page, '[data-kb-queue]', '[data-kb-source]')).toBe(true);
      expect(await page.textContent('main')).not.toMatch(/roles: \[|knowledge-base/);
      await page.click('[data-kb-how] summary');
      expect(await page.isVisible('[data-kb-how] li')).toBe(true);
      expect(await page.$$eval('[data-kb-q]', (xs) => xs.map((x) => x.getAttribute('data-kb-q')))).toEqual(['internal/salary-bands.md', 'notes/payments-sync.md', 'README.md', 'runbooks/ledger/restart.md']);
      expect(await page.getAttribute('[data-kb-q="notes/payments-sync.md"] [data-kb-suggest]', 'data-kb-suggest')).toBe('org:payments');
      await page.goto(`${url}/#knowledge/kb?source=handbook`);
      await page.waitForSelector('[data-kb-files="7"]');
      expect(await page.getAttribute('[data-kb-file="runbooks/ledger/overview.md"] [data-node]', 'data-node')).toBe('service:ledger');
      expect(await page.getAttribute('[data-kb-file="handbook/on-call.md"] [data-node]', 'data-node')).toBe('org:engineering');
      await shot(page, 'kb-needs-place-1440-haze.png');
      // a person confirms the suggestion: the file leaves the queue and sits on its node
      await page.click('[data-kb-accept="notes/payments-sync.md"]');
      await page.waitForSelector('[data-kb-queue="3"]');
      await page.waitForSelector('[data-kb-file="notes/payments-sync.md"] [data-node="org:payments"]');

      // a person who is not a reader of internal files: neither the file nor its place in the queue
      const p2 = await open('boris', 390, 844);
      await p2.goto(`${url}/#knowledge/kb?source=handbook`);
      await p2.waitForSelector('[data-kb-queue="2"]');
      expect(await p2.locator('[data-kb-q="internal/salary-bands.md"]').count()).toBe(0);
      expect(await p2.locator('[data-kb-file="internal/salary-bands.md"]').count()).toBe(0);
      expect(await p2.locator('[data-kb-internal-note]').count()).toBe(1);
      await shot(p2, 'kb-needs-place-390-haze.png');
      await p2.goto(`${url}/#connections?f=code`);
      await p2.waitForSelector('[data-kb-card=handbook] [data-kb-internal=hidden]');
      expect(await p2.textContent('[data-kb-card=handbook] [data-kb-num=files] b')).toBe('6');
      // 390: nothing wider than the screen
      expect(await p2.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      await shot(p2, 'kb-repositories-390-haze.png');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);

  it('no knowledge base: Connect a repository picks one dop can read, a folder, Save through the Intake config save; waits for approval when proposed', async () => {
    const { w, b, url, errors, open, shot } = await start({ empty: true });
    try {
      const page = await open('anna', 1440);
      // what the sign-in sees (the same list as Connections → Repositories → Add): one it may not read
      await page.route('**/api/repositories/available?credential=gitea-read', (r) => r.fulfill({ json: { credential: 'gitea-read', more: false,
        repos: [{ repo: 'acme/app', private: false, allowed: true }, { repo: 'acme/handbook', private: true, allowed: true }, { repo: 'other/wiki', private: false, allowed: false }] } }));
      await page.goto(`${url}/#knowledge/kb`);
      await page.waitForSelector('[data-kb-none] [data-kb-connect]');
      expect(await page.textContent('[data-kb-connect]')).toBe('Connect a repository');
      expect(await page.getAttribute('[data-kb-connect]', 'class')).toContain('pri');
      expect(await page.getAttribute('[data-kb-connect-elsewhere]', 'href')).toBe('#connections?f=code');
      expect(await page.$eval('[data-kb-how]', (d) => (d as HTMLDetailsElement).open)).toBe(false);
      expect(await page.innerText('main')).not.toMatch(/roles: \[|knowledge-base|front matter/); // How it works is folded
      await shot(page, 'kb-empty-1440-haze.png');

      // Save that the Policy turns into a proposal: the page says it waits for approval
      await page.click('[data-kb-connect]');
      await page.waitForSelector('[data-kb-connect-box] [data-kb-connect-repo]');
      expect(await page.locator('[data-kb-connect-from]').count()).toBe(0); // one sign-in: nothing to pick
      // no GitHub sign-in: a short link to connect one
      expect(await page.getAttribute('[data-kb-connect-nogithub] [data-kb-connect-github]', 'href')).toBe('#connections/add/github');
      await shot(page, 'kb-connect-1440-haze.png');
      await ddPick(page, '[data-kb-connect-repo]', 'acme/handbook');
      await page.route('**/api/config/save', (r) => r.fulfill({ json: { status: 'proposed', id: 42, approvers: ['lead'] } }));
      await page.click('[data-kb-connect-save]');
      await page.waitForSelector('[data-kb-connect-wait="42"]');
      expect(await page.textContent('[data-kb-connect-wait]')).toContain('waits for approval');
      await page.unroute('**/api/config/save');
      await page.click('[data-kb-connect-cancel]');
      await page.waitForSelector('[data-kb-none] [data-kb-connect]');

      // the real save: the repository's entry in Intake gitea gets the role, the folder its include; acme/app untouched
      const saved: unknown[] = [];
      page.on('request', (r) => { if (r.url().endsWith('/api/config/save') && r.method() === 'POST') saved.push(r.postDataJSON()); });
      await page.click('[data-kb-connect]');
      await page.waitForSelector('[data-kb-connect-box] [data-kb-connect-repo]');
      expect(await page.locator('[data-kb-connect-repo] .dd-btn').count()).toBe(1);
      await ddPick(page, '[data-kb-connect-repo]', 'acme/handbook');
      await page.fill('[data-kb-connect-folder]', '/handbook/');
      await page.click('[data-kb-connect-save]');
      await page.waitForSelector('[data-kb-mini=gitea-handbook]');
      expect(saved.length).toBe(1);
      const doc = (saved[0] as { doc: { kind: string; metadata: { name: string }; spec: { repositories: unknown[] } } }).doc;
      expect([doc.kind, doc.metadata.name]).toEqual(['Intake', 'gitea']);
      expect(doc.spec.repositories).toEqual([{ repository: 'acme/app' }, { repository: 'acme/handbook', roles: ['knowledge-base'], knowledge: { include: ['handbook/**/*.md', 'handbook/**/*.markdown'] } }]);
      // in force: the same as Connections → Repositories shows it
      const intake = w.settings.catalogue.entries.find((e) => e.kind === 'Intake' && e.name === 'gitea')!.resource as unknown as { spec: { repositories: { repository: string; roles?: string[] }[] } };
      expect(intake.spec.repositories.find((r) => r.repository === 'acme/handbook')!.roles).toEqual(['knowledge-base']);
      expect(await page.textContent('[data-kb-mini=gitea-handbook] [data-kb-mini-at]')).toBe('Not read yet');
      // Read now on the card: only the folder's files
      await page.click('[data-kb-mini-read=gitea-handbook]');
      await page.waitForSelector('[data-kb-mini=gitea-handbook] [data-kb-mini-files="2"]');
      await page.goto(`${url}/#connections?f=code`);
      await page.waitForSelector('[data-repo="acme/handbook"] [data-kb-mark]');
      await page.goto(`${url}/#knowledge/kb`);
      await page.waitForSelector('[data-kb-mini=gitea-handbook]');
      await shot(page, 'kb-connected-1440-haze.png');

      // 390: the empty page and its picker fit the screen
      const p2 = await open('anna', 390, 844);
      await p2.route('**/api/repositories/available?credential=gitea-read', (r) => r.fulfill({ json: { credential: 'gitea-read', more: false, repos: [{ repo: 'acme/app', private: false, allowed: true }] } }));
      await p2.route('**/api/knowledge/kb', (r) => r.fulfill({ json: { sources: [], queue: [], internal: true } }));
      await p2.goto(`${url}/#knowledge/kb`);
      await p2.waitForSelector('[data-kb-none] [data-kb-connect]');
      await shot(p2, 'kb-empty-390-haze.png');
      await p2.click('[data-kb-connect]');
      await p2.waitForSelector('[data-kb-connect-box]');
      expect(await p2.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      await shot(p2, 'kb-connect-390-haze.png');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);

  it('GitHub: the picker lists the repositories of every Gitea and GitHub sign-in, grouped by host; a GitHub one saves into a github Intake and gets its sync card', async () => {
    const { w, b, url, errors, open, shot } = await start({ empty: true, github: true });
    try {
      const gitea = { credential: 'gitea-read', host: 'gitea', more: false, repos: [{ repo: 'acme/app', private: false, allowed: true }, { repo: 'acme/wiki', private: true, allowed: true }] };
      const github = { credential: 'gh-read', host: 'github', more: false, repos: [{ repo: 'acme/handbook', private: true, allowed: true }, { repo: 'acme/app', private: false, allowed: true }, { repo: 'other/site', private: false, allowed: false }] };
      const routes = async (p: Page) => {
        await p.route('**/api/repositories/available?credential=gitea-read', (r) => r.fulfill({ json: gitea }));
        await p.route('**/api/repositories/available?credential=gh-read', (r) => r.fulfill({ json: github }));
      };
      const page = await open('anna', 1440);
      await routes(page);
      await page.goto(`${url}/#knowledge/kb`);
      await page.click('[data-kb-none] [data-kb-connect]');
      await page.waitForSelector('[data-kb-connect-box][data-kb-connect-hosts="gitea,github"]');
      expect(await page.locator('[data-kb-connect-nogithub]').count()).toBe(0);
      await page.click('[data-kb-connect-repo] .dd-btn');
      const groups = await page.$$eval('[role=listbox] [role=group]', (gs) => gs.map((g) => [g.querySelector('.dd-g')!.textContent, !!g.querySelector('.dd-g .mono'), [...g.querySelectorAll('[role=option]')].map((o) => o.getAttribute('data-value'))]));
      expect(groups).toEqual([['Gitea · gitea-read', true, ['acme/app', 'acme/wiki']], ['GitHub · gh-read', true, ['acme/handbook', '1|acme/app', 'other/site']]]);
      expect(await page.getAttribute('[role=listbox] [role=option][data-value="other/site"]', 'aria-disabled')).toBe('true');
      await shot(page, 'kb-github-picker-1440-haze.png');
      await page.keyboard.press('Escape');
      const saved: unknown[] = [];
      page.on('request', (r) => { if (r.url().endsWith('/api/config/save') && r.method() === 'POST') saved.push(r.postDataJSON()); });
      await ddPick(page, '[data-kb-connect-repo]', 'acme/handbook');
      await page.click('[data-kb-connect-save]');
      await page.waitForSelector('[data-kb-mini=github-handbook]');
      const doc = (saved[0] as { doc: { kind: string; metadata: { name: string }; spec: Record<string, unknown> } }).doc;
      expect([doc.kind, doc.metadata.name]).toEqual(['Intake', 'github']);
      expect(doc.spec).toEqual({ type: 'github', credential: 'gh-read', coordinator: 'coordinator', repositories: [{ repository: 'acme/handbook', roles: ['knowledge-base'] }] });
      expect(w.settings.catalogue.invalid).toEqual([]);
      expect(await page.getAttribute('[data-kb-mini=github-handbook] [data-kb-host]', 'data-kb-host')).toBe('github');
      await page.click('[data-kb-mini-read=github-handbook]');
      await page.waitForSelector('[data-kb-mini=github-handbook] [data-kb-mini-files="7"]');
      // the sync card on Connections → Repositories: the host, and Edit offers Knowledge base only
      await page.goto(`${url}/#connections?f=code`);
      await page.waitForSelector('[data-kb-card=github-handbook] [data-kb-host=github]');
      expect(await page.textContent('[data-kb-card=github-handbook] [data-kb-host]')).toBe('GitHub');
      await page.click('[data-repo-edit="acme/handbook"]');
      await page.waitForSelector('[data-repo-editor="acme/handbook"] [data-repo-edit-github]');
      expect(await page.$$eval('[data-repo-editor="acme/handbook"] [data-repo-edit-role]', (xs) => xs.map((x) => x.getAttribute('data-repo-edit-role')))).toEqual(['knowledge-base']);
      await page.click('[data-repo-edit-cancel]');
      await page.waitForSelector('[data-repo-editor]', { state: 'detached' });
      await page.waitForSelector('[data-kb-card=github-handbook] [data-kb-host=github]');
      await shot(page, 'kb-github-card-1440-haze.png');
      // 390: the picker with both hosts and the card fit the screen
      const p2 = await open('anna', 390, 844);
      await routes(p2);
      await p2.goto(`${url}/#connections?f=code`);
      await p2.waitForSelector('[data-kb-card=github-handbook] [data-kb-host=github]');
      expect(await p2.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      await shot(p2, 'kb-github-card-390-haze.png');
      await p2.goto(`${url}/#knowledge/kb`);
      await p2.click('[data-kb-connect]');
      await p2.waitForSelector('[data-kb-connect-box]');
      await p2.click('[data-kb-connect-repo] .dd-btn');
      await p2.waitForSelector('[role=listbox] [role=group]');
      expect(await p2.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      await shot(p2, 'kb-github-picker-390-haze.png');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);

  it('previews: From git empty and with the sample handbook, 1440 and 390', async () => {
    for (const empty of [true, false]) {
      const { w, b, url, errors, open, shot } = await start({ empty });
      try {
        if (!empty) await w.kb.readNow('anna', 'handbook');
        for (const width of [1440, 390]) {
          const page = await open('anna', width, width === 390 ? 844 : 900);
          await page.goto(`${url}/#knowledge/kb`);
          await page.waitForSelector(empty ? '[data-kb-none]' : '[data-kb-q]');
          await shot(page, `kb-page-${empty ? 'empty' : 'sample'}-${width}-haze.png`);
          if (!empty) { await page.goto(`${url}/#knowledge/kb?source=handbook`); await page.waitForSelector('[data-kb-files]'); await shot(page, `kb-page-sample-source-${width}-haze.png`); }
        }
        expect(errors).toEqual([]);
      } finally { await b.close(); await w.api.close(); }
    }
  }, 180_000);
});
