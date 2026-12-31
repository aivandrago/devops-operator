/**
 * Connections → Repositories (SPEC §5.20.5; Settings → Infrastructure → Repositories until 2026-12-29, whose address
 * lands there): one Gitea intake lists the repositories of its server; the page shows each with its roles, owner, access,
 * last read and the connection that gives the access, adds repositories ticked from what the token sees and removes one.
 * The Gitea page of Connections counts them and opens the list narrowed to Gitea. Findings → tickets (now in AI) offers each repository by the name it is read as.
 * Edit shows a role the repository has from elsewhere (its Service, a second intake) ticked and locked, saying where.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, haze).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { ddPick, ddText } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
};

const GITEA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: gitea, workspace: acme }
spec: { type: gitea-token, source: { store: gitea }, repositories: ["acme/*"], writeRepositories: [acme/handbook] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: gitea, workspace: acme }
spec:
  type: gitea
  credential: gitea
  labels: [dop]
  repositories:
    - { repository: acme/ops, as: gitea-ops }
    - { repository: acme/sandbox, as: gitea-sandbox, labels: [devops] }
    - { repository: acme/handbook, roles: [knowledge, skills] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: OrgUnit
metadata: { name: acme-co, workspace: acme }
spec: { level: company, title: Acme }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: OrgUnit
metadata: { name: platform, workspace: acme }
spec: { level: team, parent: acme-co, title: Platform }
`;

async function world(more = '') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-repos-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  writeFileSync(join(res, 'gitea.yaml'), GITEA + more);
  const pol = join(res, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('  wip: 3\n', '  wip: 3\n  improve:\n    autoFile: { tracker: gitea-sandbox, kinds: [theme, source] }\n'));
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('Connections → Repositories', () => {
  it('one intake, its repositories with roles, owner, access; add from the server\'s list, remove; Findings → tickets per repository', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      // the API: one row per repository, the intake's repositories read as intakes of their own
      const api = await (await ctx.request.get(`${w.url}/api/repositories`)).json() as { repos: { repo: string; roles: string[]; access: string; intake?: { as: string } }[]; connections: { name: string; repos: number }[] };
      expect(api.connections).toEqual([{ name: 'gitea', host: 'gitea', shared: false, credential: 'gitea', repos: 3, single: false }]);
      expect(api.repos.map((r) => [r.repo, r.roles.join('+'), r.access, r.intake?.as])).toEqual([
        ['acme/handbook', 'knowledge+skills', 'read/write', 'gitea-handbook'], ['acme/ops', 'tickets', 'read/write', 'gitea-ops'], ['acme/sandbox', 'tickets', 'read/write', 'gitea-sandbox'],
      ]);

      // the old Settings address lands on Connections → Repositories, its query kept
      await page.goto(`${w.url}/#settings/infrastructure/repositories?host=gitea`);
      await page.waitForFunction(() => location.hash === '#connections?f=code&open=gitea&part=repositories');
      await page.goto(`${w.url}/#connections?f=code`);
      await page.waitForSelector('[data-repos="3"]');
      expect(await page.getAttribute('[data-cn-filter=code]', 'aria-pressed')).toBe('true');
      expect(await page.getAttribute('nav a.on', 'href')).toBe('#connections');
      expect(await page.textContent('main h1')).toBe('Connections');
      // each row links to the connection that gives the access: its sign-in on the Gitea page
      expect(await page.getAttribute('tr[data-repo="acme/ops"] [data-repo-conn]', 'href')).toBe('#connections?credential=gitea');
      expect(await page.textContent('tr[data-repo="acme/ops"] [data-repo-conn]')).toBe('via gitea →');
      expect(await page.getAttribute('tr[data-repo="acme/handbook"] [data-roles]', 'data-roles')).toBe('knowledge,skills');
      expect(await page.$$eval('tr[data-repo="acme/handbook"] [data-role]', (xs) => xs.map((x) => x.textContent))).toEqual(['Docs', 'Skills']);
      // the role id stays `knowledge`; the chip says Docs and what it means
      expect(await page.getAttribute('tr[data-repo="acme/handbook"] [data-role=skills]', 'title')).toMatch(/^Skills: dop reads its \.dop\/skills\/ into its team's skills/);
      expect(await page.textContent('tr[data-repo="acme/ops"] [data-access]')).toBe('read/write');
      expect(await page.textContent('tr[data-repo="acme/ops"] td:first-child')).toContain('Intake gitea (as gitea-ops)');
      expect(await page.getAttribute('tr[data-repo="acme/ops"] a.key', 'href')).toBe('#config/Intake/gitea');
      await shot(page, 'repositories-1440-haze');
      await page.click('tr[data-repo="acme/ops"] [data-repo-conn]');
      // the Gitea row of Connected, open, its repositories in it (the Gitea page with Repositories (3) until 2026-12-30)
      await page.waitForFunction(() => location.hash === '#connections?credential=gitea');
      await page.waitForSelector('[data-cn-body="gitea"] [data-repos="3"]');
      expect(await page.getAttribute('[data-cn-row="gitea"] [data-cn-repo-count]', 'data-cn-repo-count')).toBe('3');
      await shot(page, 'connection-gitea-1440-haze');
      // Settings no longer lists it; its search still finds it, and leads here
      await page.goto(`${w.url}/#settings`);
      await page.waitForSelector('[data-set-over]');
      expect(await page.locator('[data-set-over] [data-set-card="infrastructure/repositories"]').count()).toBe(0);
      expect(await page.isVisible('[data-settings-side] [data-set-item="infrastructure/repositories"]')).toBe(false);
      await page.goto(`${w.url}/#connections?f=code`);
      await page.waitForSelector('[data-repos="3"]');

      // Add: the server's list (the token is not stored in this test: the list is given to the page), tick one
      await page.route('**/api/repositories/available?credential=gitea', (r) => r.fulfill({ json: { credential: 'gitea', more: false, repos: [{ repo: 'acme/new', private: false, allowed: true }, { repo: 'acme/ops', private: true, allowed: true }, { repo: 'other/x', private: false, allowed: false }] } }));
      // + Add repositories is folded under the Gitea row's list (2026-12-30)
      if (!(await page.isVisible('[data-repo-load]'))) await page.click('[data-repo-add-open]');
      await page.click('[data-repo-load]');
      await page.waitForSelector('[data-repo-list]');
      expect(await page.isDisabled('[data-repo-pick="acme/ops"]')).toBe(true);     // already read
      expect(await page.isChecked('[data-repo-pick="acme/ops"]')).toBe(true);
      expect(await page.isDisabled('[data-repo-pick="other/x"]')).toBe(true);      // not in the credential's list
      await page.check('[data-repo-pick="acme/new"]');
      await shot(page, 'repositories-add-1440-haze');
      await page.click('[data-repo-add]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Saved/);
      await page.waitForSelector('tr[data-repo="acme/new"]');
      const doc = await (await ctx.request.get(`${w.url}/api/config/resources/Intake/gitea?workspace=acme`)).json() as { doc: { spec: { repositories: { repository: string }[] } } };
      expect(doc.doc.spec.repositories.map((r) => r.repository)).toEqual(['acme/ops', 'acme/sandbox', 'acme/handbook', 'acme/new']);
      // Remove takes it out of the intake again
      await page.click('[data-repo-remove="acme/new"]');
      await page.waitForSelector('#toast.on');
      await page.waitForFunction(() => !document.querySelector('tr[data-repo="acme/new"]'));
      const after = await (await ctx.request.get(`${w.url}/api/config/resources/Intake/gitea?workspace=acme`)).json() as { doc: { spec: { repositories: { repository: string }[] } } };
      expect(after.doc.spec.repositories.map((r) => r.repository)).toEqual(['acme/ops', 'acme/sandbox', 'acme/handbook']);

      // Findings → tickets lives in AI now; Where names the repository (it read s.repo, the field is repository)
      await page.goto(`${w.url}/#settings/infrastructure/findings-tickets`);
      await page.waitForFunction(() => location.hash === '#settings/ai/findings-tickets');
      await page.waitForSelector('[data-ft-card=on]');
      expect(await page.textContent('[data-set-crumb]')).toBe('AI');
      await page.click('[data-ft-where-fold] summary'); // Where tickets go starts folded
      expect(await ddText(page, '[data-ft-where]')).toBe('gitea-sandbox · acme/sandbox');
      await ddPick(page, '[data-ft-where]', 'gitea-ops');
      expect(await ddText(page, '[data-ft-where]')).toBe('gitea-ops · acme/ops');
      await shot(page, 'findings-tickets-ai-1440-haze');
      // the findings page's auto-filing line links here
      await page.goto(`${w.url}/#inbox/findings`);
      await page.waitForSelector('[data-autofile-settings]', { state: 'attached' });
      expect(await page.getAttribute('[data-autofile-settings]', 'href')).toBe('#settings/ai/findings-tickets');

      // a 390 px phone: the table scrolls in its card, nothing wider than the screen
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/#connections?f=code`);
      await phone.waitForSelector('[data-repos="3"]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(phone, 'repositories-390-haze');
      await phone.goto(`${w.url}/#connections?open=gitea`);
      await phone.waitForSelector('[data-cn-body="gitea"] [data-repos="3"]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(phone, 'connection-gitea-390-haze');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);

  it('Findings → tickets by owner: Where is the knowledge tree, a default and rules; each would-be ticket says where and why', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      // a repository's roles and owner: Edit on its row, saved into the intake's list
      await page.goto(`${w.url}/#connections?f=code`);
      await page.waitForSelector('[data-repos="3"]');
      expect(await page.getAttribute('tr[data-repo="acme/sandbox"] [data-owner]', 'data-owner')).toBe('org:acme-co');   // the company
      await page.click('[data-repo-edit="acme/sandbox"]');
      await page.waitForSelector('[data-repo-editor="acme/sandbox"]');
      await page.check('[data-repo-edit-role=knowledge]');
      await ddPick(page, '[data-repo-edit-owner]', 'org:platform');
      await shot(page, 'repositories-edit-1440-haze');
      await page.click('[data-repo-edit-save]');
      await page.waitForSelector('#toast.on');
      await page.waitForSelector('tr[data-repo="acme/sandbox"] [data-owner="org:platform"]');
      expect(await page.getAttribute('tr[data-repo="acme/sandbox"] [data-roles]', 'data-roles')).toBe('tickets,knowledge');
      const doc = await (await ctx.request.get(`${w.url}/api/config/resources/Intake/gitea?workspace=acme`)).json() as { doc: { spec: { repositories: Record<string, unknown>[] } } };
      expect(doc.doc.spec.repositories[1]).toEqual({ repository: 'acme/sandbox', as: 'gitea-sandbox', labels: ['devops'], roles: ['tickets', 'knowledge'], owner: 'org:platform' });

      await page.goto(`${w.url}/#settings/ai/findings-tickets`);
      await page.waitForSelector('[data-ft-card=on]');
      await page.click('[data-ft-where-fold] summary');
      // the rule in the file has no route: always one place, no rules
      expect(await ddText(page, '[data-ft-route]')).toBe('Always in one place');
      expect(await page.isVisible('[data-ft-rulebox]')).toBe(false);
      expect(await page.textContent('[data-ft-in]')).toBe('In');
      await ddPick(page, '[data-ft-route]', 'owner');
      expect(await page.isVisible('[data-ft-rulebox]')).toBe(true);
      expect(await page.textContent('[data-ft-in]')).toBe('Default');
      await ddPick(page, '[data-ft-where]', 'gitea-ops');
      await page.click('[data-ft-rule-add]');
      await page.fill('[data-ft-rule="0"] [data-ft-rule-words]', 'security');
      await ddPick(page, '[data-ft-rule="0"] [data-ft-rule-to]', 'gitea-sandbox');
      // what it would file: each with its place and why (the server's routing; given here). Given before Save: the save
      // redraws the page with the real answer (dry-run: "may not create tickets yet"), and under a loaded full run that
      // redraw could end after the visit below and draw over it; given first, every draw after the save shows the same
      await page.route('**/api/findings?limit=1', (r) => r.fulfill({ json: { findings: [], autoFile: {
        on: true, policy: 'default', rule: { tracker: 'gitea-ops', kinds: ['source'], route: 'owner', minSeverity: 'medium', perDay: 5 }, tracker: { fileIn: 'Gitea acme/ops' },
        today: 0, perDay: 5, interrupted: [], week: 0, sources: [],
        next: [
          { id: 1, key: 'source:ward:root', title: 'A pod of billing runs as root', severity: 'high', to: 'gitea-sandbox', why: 'goes to acme/sandbox by rule 1 (security)', by: 'rule' },
          { id: 2, key: 'source:finops:idle', title: 'billing: 3 idle nodes', severity: 'medium', to: 'gitea-ops', why: 'goes to acme/ops because service billing belongs to company acme', by: 'owner' },
        ],
      } } }));
      // the repository save above left its own "Saved: it applies now" on screen (2.6 s): without clearing it, the wait
      // below passed at once and the Policy was read before this save reached the server (red under a loaded full run)
      await page.evaluate(() => { const t = document.getElementById('toast')!; t.classList.remove('on'); t.replaceChildren(); });
      await page.click('[data-ft-save]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Saved/);
      const pol = await (await ctx.request.get(`${w.url}/api/config/resources/Policy/default`)).json() as { doc: { spec: { improve: { autoFile: Record<string, unknown> } } } };
      if ((await page.textContent('#toast'))!.includes('applies now')) {
        expect(pol.doc.spec.improve.autoFile).toMatchObject({ tracker: 'gitea-ops', route: 'owner', rules: [{ words: ['security'], to: 'gitea-sandbox' }] });
      }

      await page.goto(`${w.url}/#settings`);
      await page.goto(`${w.url}/#settings/ai/findings-tickets`);
      await page.waitForSelector('[data-ft-would="source:ward:root"]', { state: 'attached' }); // this visit's draw, not the page before
      expect(await page.textContent('[data-ft-state]')).toBe('On · up to 5 a day · Medium and worse · to the owner\'s repo, else acme/ops');
      expect(await ddText(page, '[data-ft-route]')).toBe('By owner');
      await page.click('[data-ft-show]');
      expect(await page.$$eval('[data-ft-would]', (xs) => xs.map((x) => [x.getAttribute('data-ft-to'), x.querySelector('[data-ft-why]')!.textContent]))).toEqual([
        ['gitea-sandbox', 'Goes to acme/sandbox by rule 1 (security)'], ['gitea-ops', 'Goes to acme/ops because service billing belongs to company acme'],
      ]);
      await shot(page, 'findings-by-owner-1440-haze');
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/#settings/ai/findings-tickets`);
      await phone.waitForSelector('[data-ft-card]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(phone, 'findings-by-owner-390-haze');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
  it('Findings → tickets is simple: one line, the switch with its status, three fields, the preview; Where tickets go folded; Save as before', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      // what the server says (given): on, by owner, 15 tickets this week, one it would file now
      const af = { on: true, policy: 'default', rule: { tracker: 'gitea-ops', kinds: ['source', 'theme'], route: 'owner', minSeverity: 'medium', perDay: 5, labels: ['from-findings'] }, tracker: { fileIn: 'Gitea acme/ops' },
        today: 2, perDay: 5, interrupted: [], week: 15, sources: [],
        next: [{ id: 1, key: 'source:ward:root', title: 'A pod of billing runs as root', severity: 'high', to: 'gitea-ops', why: 'goes to acme/ops because service billing belongs to company acme', by: 'owner' }] };
      await page.route('**/api/findings?limit=1', (r) => r.fulfill({ json: { findings: [], autoFile: af } }));
      await page.goto(`${w.url}/#settings/ai/findings-tickets`);
      await page.waitForSelector('[data-ft-card=on] [data-ft-now="1"]');
      // the order: the switch and its status, the three fields, the preview, Where tickets go, Save (no lead line: owner 2026-12-30)
      expect(await page.locator('[data-ft-lead]').count()).toBe(0);
      const order = await page.$$eval('[data-ft-switch], [data-ft-state], [data-ft-severity], [data-ft-perday], [data-ft-chips], [data-ft-week], [data-ft-where-fold], [data-ft-save]',
        (xs) => xs.map((x) => [...x.attributes].map((a) => a.name).find((n) => n.startsWith('data-ft-'))));
      expect(order).toEqual(['data-ft-switch', 'data-ft-state', 'data-ft-severity', 'data-ft-perday', 'data-ft-chips', 'data-ft-week', 'data-ft-where-fold', 'data-ft-save']);
      expect(await page.isChecked('[data-ft-switch]')).toBe(true);
      expect(await page.textContent('[data-ft-state]')).toBe('On · up to 5 a day · Medium and worse · to the owner\'s repo, else acme/ops');
      expect(await ddText(page, '[data-ft-severity]')).toBe('Medium and worse');
      expect(await page.inputValue('[data-ft-perday]')).toBe('5');
      // From: one chip per operator of this profile, all of them and repeating themes ticked
      const chips = await page.$$eval('[data-ft-chips] [data-ft-from]', (xs) => xs.map((x) => x.getAttribute('data-ft-from')));
      expect(chips[0]).toBe('source');
      expect(chips).toContain('source:ward');
      expect(chips).toContain('theme');
      expect(await page.isChecked('[data-ft-from=source]')).toBe(true);
      expect(await page.isChecked('[data-ft-from="source:ward"]')).toBe(false);
      // the preview: visible, right under the fields
      expect(await page.isVisible('[data-ft-week]')).toBe(true);
      expect((await page.textContent('[data-ft-week]'))!.trim()).toBe('Last 7 days: 15 tickets · now: 1 · Show them');
      // Where tickets go starts folded: the place, the label and the rules are not on screen
      expect(await page.getAttribute('[data-ft-where-fold]', 'open')).toBe(null);
      for (const s of ['[data-ft-route]', '[data-ft-where]', '[data-ft-label]', '[data-ft-rulebox]']) expect(await page.isVisible(s)).toBe(false);
      expect(await page.textContent('[data-ft-where-fold] summary')).toBe('Where tickets go · to the owner\'s repo, else acme/ops');
      // no config words and no arrow chains on what is shown
      const shown = await page.$$eval('[data-ft-card]', (xs) => xs.map((e) => (e as HTMLElement).innerText).join('\n'));
      for (const x of ['knowledge tree', 'Policy', 'autoFile', 'improve', '→', 'dry-run']) expect(shown).not.toContain(x);
      await page.click('[data-ft-show]');
      expect(await page.isVisible('[data-ft-would="source:ward:root"]')).toBe(true);
      await shot(page, 'findings-tickets-simple-1440-haze');
      // opened: Where, the default, the label, the rules with two plain lines
      await page.click('[data-ft-where-fold] summary');
      expect(await page.isVisible('[data-ft-rulebox]')).toBe(true);
      expect(await ddText(page, '[data-ft-route]')).toBe('By owner');
      expect(await ddText(page, '[data-ft-where]')).toBe('gitea-ops · acme/ops');
      expect(await page.inputValue('[data-ft-label]')).toBe('from-findings');
      expect(await page.locator('[data-ft-how] li').count()).toBe(2);
      await shot(page, 'findings-tickets-where-1440-haze');
      // Save: the same config save as before, into the Policy's rule
      await ddPick(page, '[data-ft-severity]', 'high');
      await page.fill('[data-ft-perday]', '3');
      await page.check('[data-ft-from="source:ward"]');
      const saved = page.waitForRequest((q) => q.url().endsWith('/api/config/save') && q.method() === 'POST');
      await page.click('[data-ft-save]');
      const body = (await saved).postDataJSON() as { doc: { kind: string; spec: { improve: { autoFile: Record<string, unknown> } } }; why: string };
      expect(body.doc.kind).toBe('Policy');
      expect(body.why).toBe('create tickets from findings');
      expect(body.doc.spec.improve.autoFile).toMatchObject({ tracker: 'gitea-ops', route: 'owner', minSeverity: 'high', perDay: 3, labels: ['from-findings'], kinds: ['source', 'theme', 'source:ward'] });
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Saved/);
      // a new visit: folded again
      await page.goto(`${w.url}/#settings`);
      await page.goto(`${w.url}/#settings/ai/findings-tickets`);
      await page.waitForSelector('[data-ft-where-fold]');
      expect(await page.getAttribute('[data-ft-where-fold]', 'open')).toBe(null);
      // a 390 px phone: nothing wider than the screen, the preview on screen
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.route('**/api/findings?limit=1', (r) => r.fulfill({ json: { findings: [], autoFile: af } }));
      await phone.goto(`${w.url}/#settings/ai/findings-tickets`);
      await phone.waitForSelector('[data-ft-card=on] [data-ft-now="1"]');
      expect(await phone.isVisible('[data-ft-week]')).toBe(true);
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(phone, 'findings-tickets-simple-390-haze');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
  it('Edit: a role from elsewhere is ticked and locked with where it comes from; own roles save alone; Save without a change writes nothing', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    // acme/docs: an old one-repository intake (its Tickets) whose Service lists it (Knowledge); acme/handbook: Knowledge
    // set on its own entry and given by the Service too
    const w = await world(`---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Intake
metadata: { name: docs, workspace: acme }
spec: { type: gitea, credential: gitea, repository: acme/docs, labels: [dop] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Service
metadata: { name: billing, workspace: acme }
spec: { title: Billing, team: platform, repos: [{ host: gitea, credential: gitea, repo: acme/docs, docsPath: "" }, { host: gitea, credential: gitea, repo: acme/handbook, docsPath: docs/ }] }
`);
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror', e.message); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      const intake = async (name: string) => ((await (await ctx.request.get(`${w.url}/api/config/resources/Intake/${name}?workspace=acme`)).json()) as { doc: { spec: Record<string, unknown> } }).doc.spec;
      const docs0 = await intake('docs');
      const gitea0 = await intake('gitea');
      await page.goto(`${w.url}/#connections?f=code`);
      await page.waitForSelector('[data-repos="4"]');
      expect(await page.getAttribute('tr[data-repo="acme/docs"] [data-roles]', 'data-roles')).toBe('tickets,knowledge');
      // each chip says where its role comes from (tooltip and accessible name)
      expect(await page.getAttribute('tr[data-repo="acme/docs"] [data-role=knowledge]', 'title')).toBe('Docs: dop reads its docs/ into its service\'s knowledge. Here: its Service billing lists it');
      expect(await page.getAttribute('tr[data-repo="acme/docs"] [data-role=knowledge]', 'aria-label')).toBe('Docs: dop reads its docs/ into its service\'s knowledge. Here: its Service billing lists it');
      expect(await page.textContent('tr[data-repo="acme/docs"] [data-role=knowledge]')).toBe('Docs');
      expect(await page.getAttribute('tr[data-repo="acme/docs"] [data-role=tickets]', 'title')).toBe('Tickets: dop takes tasks from its issues. Here: Intake docs reads its tickets (the default role)');

      // Edit: Tickets is its own (ticked, editable); Knowledge comes from the Service (ticked, locked, says where)
      await page.click('[data-repo-edit="acme/docs"]');
      await page.waitForSelector('[data-repo-editor="acme/docs"]');
      const box = (k: string) => `[data-repo-editor="acme/docs"] [data-repo-edit-role="${k}"]`;
      expect([await page.isChecked(box('tickets')), await page.isDisabled(box('tickets'))]).toEqual([true, false]);
      expect([await page.isChecked(box('knowledge')), await page.isDisabled(box('knowledge'))]).toEqual([true, true]);
      for (const k of ['skills', 'knowledge-base']) expect([await page.isChecked(box(k)), await page.isDisabled(box(k))]).toEqual([false, false]);
      expect(await page.textContent('[data-repo-editor="acme/docs"] [data-role-note=knowledge]')).toBe('Its Service billing lists it. Change it in Service billing →.');
      expect(await page.getAttribute('[data-repo-editor="acme/docs"] [data-role-note=knowledge] a', 'href')).toBe('#config/Service/billing');
      expect(await page.getAttribute(box('knowledge'), 'aria-describedby')).toBe('repo-role-hint-knowledge repo-role-note-knowledge');
      expect(await page.getAttribute(box('skills'), 'aria-describedby')).toBe('repo-role-hint-skills');
      // the labels and their hints: Docs (a service's docs/) and Knowledge base (the whole repo) are told apart
      expect(await page.$$eval('[data-repo-editor="acme/docs"] [data-repo-role] label', (xs) => xs.map((x) => x.textContent!.trim()))).toEqual(['Tickets', 'Docs', 'Skills', 'Knowledge base']);
      expect(await page.textContent('[data-repo-editor="acme/docs"] [data-role-hint=knowledge]')).toBe('dop reads its docs/ into its service\'s knowledge');
      expect(await page.textContent('[data-repo-editor="acme/docs"] [data-role-hint=knowledge-base]')).toBe('the whole repo is your team\'s knowledge (handbook, runbooks, wiki)');
      expect(await page.getAttribute('[data-repo-editor="acme/docs"] [data-repo-role=knowledge-base] label', 'title')).toBe('Knowledge base: the whole repo is your team\'s knowledge (handbook, runbooks, wiki)');
      expect(await page.textContent('[data-repo-editor="acme/docs"] [data-role-note=tickets]')).toBe('');
      expect(await page.textContent('[data-repo-edit-help]')).toContain('Ticked and locked: a role it has from elsewhere');
      await shot(page, 'repositories-edit-inherited-1440-haze');

      // Save without a change: nothing is written (the one-repository intake stays as it is)
      await page.evaluate(() => { const t = document.getElementById('toast')!; t.classList.remove('on'); t.replaceChildren(); });
      await page.click('[data-repo-edit-save]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toBe('Nothing changed');
      await page.waitForFunction(() => !document.querySelector('[data-repo-editor]'));
      expect(await intake('docs')).toEqual(docs0);
      expect(docs0.repository).toBe('acme/docs');

      // an own role ticked: saved alone, the inherited Knowledge is not written into the entry
      await page.click('[data-repo-edit="acme/docs"]');
      await page.waitForSelector('[data-repo-editor="acme/docs"]');
      await page.check(box('skills'));
      await page.evaluate(() => { const t = document.getElementById('toast')!; t.classList.remove('on'); t.replaceChildren(); });
      await page.click('[data-repo-edit-save]');
      await page.waitForSelector('#toast.on');
      expect(await page.textContent('#toast')).toMatch(/Saved/);
      await page.waitForSelector('tr[data-repo="acme/docs"] [data-roles="tickets,knowledge,skills"]');
      expect((await intake('docs')).repositories).toEqual([{ repository: 'acme/docs', as: 'docs', roles: ['tickets', 'skills'] }]);

      // an own role the Service gives too: editable; unticked, it says it stays on, and only the own roles are saved
      await page.click('[data-repo-edit="acme/handbook"]');
      await page.waitForSelector('[data-repo-editor="acme/handbook"]');
      const hb = (k: string) => `[data-repo-editor="acme/handbook"] [data-repo-edit-role="${k}"]`;
      expect([await page.isChecked(hb('knowledge')), await page.isDisabled(hb('knowledge'))]).toEqual([true, false]);
      expect(await page.textContent('[data-repo-editor="acme/handbook"] [data-role-note=knowledge]')).toBe('also its Service billing lists it: unticking it here leaves it on');
      await page.uncheck(hb('knowledge'));
      expect(await page.textContent('[data-repo-editor="acme/handbook"] [data-role-note=knowledge]')).toBe('stays on: its Service billing lists it. Change it in Service billing →.');
      // the Knowledge base role is an own role like the others: editable, never locked
      expect([await page.isChecked(hb('knowledge-base')), await page.isDisabled(hb('knowledge-base'))]).toEqual([false, false]);
      await shot(page, 'repositories-edit-stays-on-1440-haze');
      await page.evaluate(() => { const t = document.getElementById('toast')!; t.classList.remove('on'); t.replaceChildren(); });
      await page.click('[data-repo-edit-save]');
      await page.waitForSelector('#toast.on');
      await page.waitForFunction(() => !document.querySelector('[data-repo-editor]'));
      const gitea = await intake('gitea') as { repositories: Record<string, unknown>[] };
      expect(gitea.repositories[2]).toEqual({ repository: 'acme/handbook', roles: ['skills'] });
      expect(gitea.repositories.slice(0, 2)).toEqual((gitea0 as { repositories: unknown[] }).repositories.slice(0, 2));
      expect(await page.getAttribute('tr[data-repo="acme/handbook"] [data-roles]', 'data-roles')).toBe('knowledge,skills');   // still from the Service

      // a 390 px phone: Edit brings its form into view (the table had scrolled to the buttons), nothing wider than the screen
      const phone = await (await b.newContext({ viewport: { width: 390, height: 844 }, storageState: await ctx.storageState() })).newPage();
      phone.on('pageerror', (e) => errors.push(e.message));
      await phone.goto(`${w.url}/#connections?f=code`);
      await phone.waitForSelector('[data-repos="4"]');
      await phone.click('[data-repo-edit="acme/docs"]');
      await phone.waitForSelector('[data-repo-editor="acme/docs"]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const r = await phone.locator('[data-repo-editor="acme/docs"] [data-repo-role=knowledge]').boundingBox();
      expect(r!.x).toBeGreaterThanOrEqual(0);
      expect(r!.x + r!.width).toBeLessThanOrEqual(390);
      await shot(phone, 'repositories-edit-inherited-390-haze');
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 120_000);
});
