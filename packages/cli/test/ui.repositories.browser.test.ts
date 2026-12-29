/**
 * Settings → Infrastructure → Repositories (SPEC §5.20.5): one Gitea intake lists the repositories of its server; the
 * page shows each with its roles, owner, access and last read, adds repositories ticked from what the token sees and
 * removes one. Findings → tickets (now in AI) offers each repository by the name it is read as.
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

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-repos-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  writeFileSync(join(res, 'gitea.yaml'), GITEA);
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

describe.runIf(!!PW)('Settings → Repositories', () => {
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
      expect(api.connections).toEqual([{ name: 'gitea', shared: false, credential: 'gitea', repos: 3, single: false }]);
      expect(api.repos.map((r) => [r.repo, r.roles.join('+'), r.access, r.intake?.as])).toEqual([
        ['acme/handbook', 'knowledge+skills', 'read/write', 'gitea-handbook'], ['acme/ops', 'tickets', 'read/write', 'gitea-ops'], ['acme/sandbox', 'tickets', 'read/write', 'gitea-sandbox'],
      ]);

      await page.goto(`${w.url}/#settings/infrastructure/repositories`);
      await page.waitForSelector('[data-repos="3"]');
      expect(await page.textContent('[data-set-title]')).toBe('Repositories');
      expect(await page.getAttribute('tr[data-repo="acme/handbook"] [data-roles]', 'data-roles')).toBe('knowledge,skills');
      expect(await page.$$eval('tr[data-repo="acme/handbook"] [data-role]', (xs) => xs.map((x) => x.textContent))).toEqual(['Knowledge', 'Skills']);
      expect(await page.textContent('tr[data-repo="acme/ops"] [data-access]')).toBe('read/write');
      expect(await page.textContent('tr[data-repo="acme/ops"] td:first-child')).toContain('Intake gitea (as gitea-ops)');
      expect(await page.getAttribute('tr[data-repo="acme/ops"] a.key', 'href')).toBe('#config/Intake/gitea');
      await shot(page, 'repositories-1440-haze');

      // Add: the server's list (the token is not stored in this test: the list is given to the page), tick one
      await page.route('**/api/repositories/available?credential=gitea', (r) => r.fulfill({ json: { credential: 'gitea', more: false, repos: [{ repo: 'acme/new', private: false, allowed: true }, { repo: 'acme/ops', private: true, allowed: true }, { repo: 'other/x', private: false, allowed: false }] } }));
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
      await phone.goto(`${w.url}/#settings/infrastructure/repositories`);
      await phone.waitForSelector('[data-repos="3"]');
      expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      await shot(phone, 'repositories-390-haze');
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
      await page.goto(`${w.url}/#settings/infrastructure/repositories`);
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
      expect(await page.textContent('[data-ft-state]')).toBe('On: new findings become tickets in the repository of their owner in the knowledge tree, else in Gitea acme/ops.');
      expect(await ddText(page, '[data-ft-route]')).toBe('By owner (from the knowledge tree)');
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
});
