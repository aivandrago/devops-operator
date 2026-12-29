/**
 * Knowledge bases in git in a real browser (docs/knowledge-repos.md): Connections → Repositories marks the repository
 * Knowledge base and shows its sync card (last commit, files taken, skipped, flagged, errors, links, Read now);
 * Knowledge → From git filters by source and lists Needs a place, where a person places a file. A person who is not a
 * reader of internal files sees neither them nor their number in the queue. A fake host, a sample handbook.
 * DOP_SHOTS=<dir> writes the previews (Haze, 1440 and 390). Runs only with DOP_PLAYWRIGHT=<path to playwright-core>.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApiServer, ApiTokens, ApiUsers, KbSync, KnowledgeView, Operator, ScriptedModel, Settings, stepAt, totp, type DocsFile, type DocsHost } from '@devops-operator/core';
import { loadCatalogue } from '@devops-operator/resources';
import { ConfigStore, SqliteStateStore } from '@devops-operator/state';
import { uiFile } from '../src/serve.js';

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
  `${M} Intake\nmetadata: { name: gitea, workspace: acme }\nspec:\n  type: gitea\n  credential: gitea-read\n  repositories:\n    - repository: acme/handbook\n      as: handbook\n      roles: [knowledge-base]\n      knowledge:\n        folders: [{ path: handbook/, node: "org:engineering" }]\n        internal: ["internal/**"]`,
].join('\n---\n');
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

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-kb-'));
  writeFileSync(join(dir, 'all.yaml'), YAML);
  writeFileSync(join(dir, 'c.md'), 'coordinate');
  const store = new SqliteStateStore(':memory:');
  const settings = new Settings({ config: new ConfigStore(':memory:'), store, workspace: 'acme', load: (overrides) => loadCatalogue(dir, { overrides }) });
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
  return { api, kb, seeds, commit };
}

describe.runIf(!!PW)('knowledge bases in git in the dashboard', () => {
  it('the sync card and Read now; From git: the source filter, Needs a place, placing a file; internal files hidden from a non-reader', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = world();
    const { port } = await w.api.listen(0);
    const url = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const open = async (who: 'anna' | 'boris', width: number, height = 900) => {
        const ctx = await b.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
        expect((await ctx.request.post(`${url}/api/session`, { data: { name: who, code: totp(w.seeds[who], stepAt(Date.now())) } })).status()).toBe(200);
        const page = await ctx.newPage();
        page.on('pageerror', (e) => errors.push(e.message));
        await page.goto(`${url}/`);
        await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); document.documentElement.dataset.theme = 'haze'; });
        return page;
      };
      const shot = async (page: import('playwright-core').Page, name: string) => {
        if (!SHOTS) return;
        mkdirSync(SHOTS, { recursive: true });
        await page.evaluate(() => { document.documentElement.dataset.theme = 'haze'; });
        await page.waitForTimeout(300);
        await page.screenshot({ path: join(SHOTS, name), fullPage: true });
      };
      // not read yet: the card says so; Read now reads it
      const page = await open('anna', 1440);
      await page.goto(`${url}/#connections/repositories`);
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
      await p2.goto(`${url}/#connections/repositories`);
      await p2.waitForSelector('[data-kb-card=handbook] [data-kb-internal=hidden]');
      expect(await p2.textContent('[data-kb-card=handbook] [data-kb-num=files] b')).toBe('6');
      // 390: nothing wider than the screen
      expect(await p2.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(392);
      await shot(p2, 'kb-repositories-390-haze.png');
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.api.close(); }
  }, 180_000);
});
