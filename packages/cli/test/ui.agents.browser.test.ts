/**
 * Agents = a role and the problems it solves (owner 2026-12-22), in a real browser against a real serve with the sample
 * resources (plus auto-filing with a label, an agent from the store; a recipe whose agent is gone is given to the page): the old addresses land
 * on the new pages, the shelf and its "describe the problem" search, an agent's page with its access, sources, recipes
 * and instructions, Add a problem prefilled with the agent, Unassigned with its fix, the job line, a 390 px phone.
 * Every change goes through the normal config save: more access is a proposal, nothing is approved here.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (1440 and 390, dusk).
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';
import { ddPick, ddValue } from './dd.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
// a preview from the top of the page, without a toast over it
const shot = async (page: Page, name: string, full = false) => {
  if (!SHOTS) return;
  await page.evaluate(() => { scrollTo(0, 0); document.getElementById('toast')!.classList.remove('on'); });
  await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: full });
};

const EXTRA = `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata:
  name: cert-sentinel
  labels: { dop.hypersurgery.dev/source: store }
  annotations: { dop.hypersurgery.dev/title: Cert Sentinel }
spec:
  role: task
  model: sonnet-exec
  instructions: |
    Track every certificate and renew it ahead of time.
    Never print a private key.
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Playbook
metadata: { name: renew-certificate }
spec:
  title: Renew certificate
  agent: cert-sentinel
  match: { hints: ["certificate", "tls", "expires", "ssl"], labels: [certs] }
  steps:
    - { id: find, do: "list the certificates that expire within 30 days", tier: R }
    - { id: renew, do: "renew them and reload the edge", tier: W1 }
  verify: ["the new certificate is served"]
  rollback: "put the old certificate back"
`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-agents-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  writeFileSync(join(res, 'agents-extra.yaml'), EXTRA);
  // auto-filing on, with a label: a source whose tickets a recipe can be routed to
  const pol = join(res, 'policy.yaml');
  writeFileSync(pol, readFileSync(pol, 'utf8').replace('  wip: 3\n', '  wip: 3\n  improve:\n    autoFile: { tracker: platform-jira, kinds: [theme], labels: [ci-red] }\n'));
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const said: string[] = [];
  // serve ends without listening when the folder does not start: say why instead of waiting for the test's timeout
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}

describe.runIf(!!PW)('Agents: a role and the problems it solves', () => {
  it('old addresses land, the shelf searches by problem, an agent page with its recipes, add a problem, unassigned, a phone', async () => {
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
      // a recipe whose agent is gone cannot be in a folder that starts (core refuses it): the page is given one
      const ORPHAN = { kind: 'Playbook', name: 'rotate-keys', workspace: null, file: 'x.yaml', errors: ['spec.agent: no Agent "key-rotator"'],
        spec: { title: 'Rotate an old access key', agent: 'key-rotator', match: { hints: ['access key', 'rotate'] }, steps: [{ id: 'look', do: 'find the key and who uses it', tier: 'R' }] } };
      let orphan = true;
      let saved: { doc: { spec: { agent: string } } } | null = null;
      await page.route('**/api/catalogue', safeRoute(async (r) => { const x = await r.fetch(); const j = await x.json(); await r.fulfill({ response: x, json: orphan ? [...j, ORPHAN] : j }); }));
      await page.route('**/api/config/resources/Playbook/rotate-keys', (r) => r.fulfill({ json: { kind: 'Playbook', name: 'rotate-keys', workspace: null, doc: { apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'Playbook', metadata: { name: 'rotate-keys' }, spec: ORPHAN.spec }, history: [] } }));
      await page.route('**/api/config/save', async (r) => {
        const body = r.request().postDataJSON() as { doc?: { metadata?: { name?: string }; spec: { agent: string } } };
        if (body.doc && body.doc.metadata && body.doc.metadata.name === 'rotate-keys') { saved = body as typeof saved; orphan = false; await r.fulfill({ json: { status: 'saved', version: 2 } }); } else await r.continue();
      });
      const visible = () => page.$$eval('[data-agent-card]:not([hidden])', (xs) => xs.map((x) => x.getAttribute('data-agent-card')));

      // the old addresses: Playbooks and the components tab land on the shelf; a resource page on its agent's page
      for (const [from, to] of [['#settings/ai/playbooks', /#settings\/ai\/agents$/], ['#settings/components', /#settings\/ai\/agents$/],
        ['#config/Agent/ci-fixer/shared', /#settings\/ai\/agents\/ci-fixer$/], ['#config/Playbook/p5-red-ci/shared', /#settings\/ai\/agents\/ci-fixer\?recipe=p5-red-ci$/],
        ['#config/Playbook/rotate-keys/shared', /#settings\/ai\/agents$/]] as const) {
        await page.goto(`${w.url}/${from}`);
        await expect.poll(() => page.url(), { message: from, timeout: 15_000 }).toMatch(to);
      }
      // …/edit is still the editor of the kind
      await page.goto(`${w.url}/#config/Playbook/p5-red-ci/shared/edit`);
      await page.waitForSelector('#edcheck [data-check]');
      expect(await page.getAttribute('[data-kind-home]', 'href')).toBe('#settings/ai/agents/ci-fixer');
      // Settings → AI: Agents and Models, no Playbooks item
      await page.goto(`${w.url}/#settings/ai`);
      await page.waitForSelector('[data-set-intro=ai]');
      expect(await page.$$eval('.sg-main [data-set-card]', (xs) => xs.map((x) => x.getAttribute('data-set-card')))).toEqual(['ai/agents', 'ai/models', 'ai/knowledge', 'ai/findings-tickets']);
      await page.goto(`${w.url}/#settings/ai/models`);
      await page.waitForSelector('[data-models]');

      // the shelf: one card per agent, with what it solves, its recipes as chips with their tiers, the store mark
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.waitForSelector('[data-agent-shelf] [data-agent-card="ci-fixer"]');
      expect(await visible()).toEqual(expect.arrayContaining(['ci-fixer', 'task-default', 'terraform-specialist', 'cert-sentinel', 'coordinator']));
      expect(await page.textContent('[data-agent-card="cert-sentinel"] [data-solves]')).toBe('Solves: Renew certificate');
      expect(await page.textContent('[data-agent-card="cert-sentinel"] [data-recipe-chip="renew-certificate"] .tier')).toBe('W1');
      expect(await page.locator('[data-agent-card="cert-sentinel"][data-from-store]').count()).toBe(1);
      expect(await page.locator('[data-agent-card="ci-fixer"][data-from-store]').count()).toBe(0);
      expect(await page.textContent('[data-agent-card="cert-sentinel"] b')).toBe('Cert Sentinel');
      expect(await page.textContent('[data-agent-card="ci-fixer"] [data-health]')).toBe('no runs yet');
      expect(await page.textContent('[data-agent-card="ci-fixer"] b')).toBe('CI Fixer');
      // at most three recipe chips, then +N
      expect(await page.locator('[data-agent-card="task-default"] [data-recipe-chip]:visible').count()).toBeLessThanOrEqual(3);
      // the cards are the Operators page's tiles (owner 2026-12-27): one grid, the tile's head (icon, name, state, role),
      // the model chip, the facts, Open and the gear at the bottom
      expect(await page.getAttribute('[data-agent-shelf]', 'class')).toContain('opgrid');
      const ci = '[data-agent-card="ci-fixer"]';
      expect(await page.getAttribute(ci, 'class')).toContain('optile');
      expect(await page.getAttribute(`${ci} [data-agent-icon] .ob.xl`, 'data-k')).toBe('ag-task');
      expect(await page.getAttribute(`${ci} [data-agent-open]`, 'href')).toBe('#settings/ai/agents/ci-fixer');
      expect(await page.textContent(`${ci} [data-agent-status]`)).toBe('Idle');
      expect(await page.textContent(`${ci} [data-agent-kind]`)).toBe('task agent · ci-fixer');
      expect(await page.getAttribute(`${ci} [data-agent-model]`, 'data-agent-model')).toBe('sonnet-exec');
      expect(await page.getAttribute(`${ci} [data-agent-tools-count]`, 'data-agent-tools-count')).toBe('2');
      expect(await page.getAttribute(`${ci} [data-agent-playbooks]`, 'data-agent-playbooks')).toBe('1');
      expect(await page.getAttribute(`${ci} [data-agent-openbtn]`, 'href')).toBe('#settings/ai/agents/ci-fixer');
      expect(await page.getAttribute(`${ci} [data-agent-editbtn]`, 'href')).toBe('#config/Agent/ci-fixer/shared/edit');
      expect(await page.getAttribute('[data-agent-card="coordinator"] [data-agent-icon] .ob', 'data-k')).toBe('ag-coordinator');
      // every tile of a row one height, like the Operators tiles
      const hs = await page.$$eval('[data-agent-shelf] [data-agent-card]', (xs) => xs.slice(0, 3).map((x) => Math.round(x.getBoundingClientRect().height)));
      expect(new Set(hs).size).toBe(1);
      // a click on the tile itself (not a link) opens the agent, as an operator tile opens its details
      await page.click(`${ci} [data-access-line]`);
      await expect.poll(() => page.url()).toMatch(/#settings\/ai\/agents\/ci-fixer$/);
      await page.goBack();
      await page.waitForSelector('[data-agent-shelf] [data-agent-card="ci-fixer"]');
      // describe the problem: the shelf filters by the recipes' hints and labels, the matching chip is marked
      await page.fill('[data-agent-search]', 'the certificate expires');
      expect(await visible()).toEqual(['cert-sentinel']);
      expect(await page.locator('[data-agent-card="cert-sentinel"] [data-recipe-chip="renew-certificate"].hit').count()).toBe(1);
      await page.fill('[data-agent-search]', 'flaky build failed');
      expect(await visible()).toEqual(['ci-fixer']);
      await page.fill('[data-agent-search]', 'zzzz qqqq');
      expect(await visible()).toEqual([]);
      expect(await page.isVisible('[data-agent-none]')).toBe(true);
      await page.keyboard.press('Escape');
      expect((await visible()).length).toBeGreaterThan(4);
      // unassigned: the recipe whose agent is gone, with its fix
      await page.waitForSelector('[data-unassigned-item="rotate-keys"]');
      await shot(page, 'agents-shelf-1440-dusk', true);
      await page.fill('[data-agent-search]', 'red');
      await shot(page, 'agents-shelf-search-1440-dusk');
      await page.fill('[data-agent-search]', '');
      await page.dispatchEvent('[data-agent-search]', 'input');
      await ddPick(page, '[data-unassigned-agent="rotate-keys"]', 'task-default');
      await page.click('[data-unassigned-fix="rotate-keys"]');
      await page.waitForSelector('[data-unassigned-item="rotate-keys"]', { state: 'detached' });
      expect(saved!.doc.spec.agent).toBe('task-default');

      // an agent's page: head, access, sources, recipes (the one asked for open), instructions
      await page.goto(`${w.url}/#settings/ai/agents/ci-fixer?recipe=p5-red-ci`);
      await page.waitForSelector('[data-agent-page="ci-fixer"]');
      // one page (owner 2026-12-29): the model is a pick with its route, the connections and the jobs under it, one Save
      expect(await ddValue(page, '[data-agent-model-pick]')).toBe('sonnet-exec');
      expect(await page.textContent('[data-agent-model-hint]')).toContain('claude-opus-5-6');
      expect(await page.$$eval('[data-agent-access]', (xs) => xs.map((x) => x.getAttribute('data-agent-access')))).toEqual(['Credential/gh-app']);
      // its connections as rows, only the ones it has: R + W0 without merge is Write; the others are in Add a connection
      expect(await page.getAttribute('[data-tool-row="github-cli"]', 'data-level')).toBe('w0');
      expect(await page.getAttribute('[data-tool-row="github-mcp"]', 'data-level')).toBe('w0');
      expect(await page.getAttribute('[data-tool-row="github-mcp"] [data-tool-level=w0]', 'aria-pressed')).toBe('true');
      expect(await page.$$eval('.sg-main section.blk', (xs) => xs.map((x) => x.getAttribute('data-blk')))).toEqual(['setup', 'access', 'problems', 'instructions', 'stats']);
      expect(await page.locator('[data-tool-row="cluster"]').count()).toBe(0);
      await page.locator('[data-conn-add] .dd-btn').click();
      const addList = await page.locator('[data-conn-add] .dd-btn').getAttribute('aria-controls');
      expect(await page.locator(`#${addList} [role=option][data-value="cluster"]`).count()).toBe(1);
      await page.keyboard.press('Escape');
      // stats from the task history: no runs yet, nothing to judge
      expect(await page.textContent('[data-agent-stats] [data-stat=runs] b')).toBe('0');
      expect(await page.isVisible('[data-agent-findings-none]')).toBe(true);
      expect((await (await ctx.request.get(`${w.url}/api/agents/ci-fixer/stats?days=7`)).json()).days).toBe(7);
      expect((await ctx.request.get(`${w.url}/api/agents/nobody/stats`)).status()).toBe(404);
      expect(await page.locator('[data-recipe="p5-red-ci"][open]').count()).toBe(1);
      expect(await page.textContent('[data-recipe="p5-red-ci"] [data-recipe-match]')).toContain('“pipeline”');
      expect(await page.locator('[data-recipe="p5-red-ci"] [data-recipe-steps] li').count()).toBe(4);
      expect(await page.textContent('[data-recipe="p5-red-ci"] [data-recipe-rollback]')).toContain('close the PR');
      expect(await page.textContent('[data-instructions-text]')).toContain('You are the CI specialist');
      expect(await page.getAttribute('[data-agent-edit]', 'href')).toBe('#config/Agent/ci-fixer/shared/edit');
      // where its work comes from is part of Jobs (owner 2026-12-29: no separate Sources block): auto-filing reaches
      // none of its jobs yet, so it is under Unrouted sources; the jira intake has no labels to route by
      expect(await page.textContent('[data-recipe="p5-red-ci"] [data-job-sources]')).toContain('no intake by labels');
      await page.waitForSelector('[data-blk=problems] [data-agent-unrouted] [data-unrouted-source="Policy/default"]');
      expect(await page.locator('[data-unrouted-source="Intake/platform-jira"] [data-route-pick] .dd-btn').isDisabled()).toBe(true);
      expect(await page.getAttribute('[data-blk=problems] [data-agent-reads]', 'href')).toBe('#connections?f=reads');
      await shot(page, 'agent-page-1440-dusk', true);
      // Route to job…: a draft change of the job's labels, saved with the page's one Save (in force at once, Undo)
      await ddPick(page, '[data-route-pick="Policy/default"]', 'p5-red-ci');
      await page.waitForSelector('[data-recipe="p5-red-ci"][data-changed] [data-job-source="Policy/default"]');
      expect(await page.locator('[data-unrouted-source="Policy/default"]').count()).toBe(0);
      expect(await page.textContent('[data-recipe="p5-red-ci"] [data-job-from]')).toContain('auto-filing');
      await page.waitForSelector('[data-agent-save-bar][data-unsaved="1"] [data-agent-save-tier=now]');
      await page.click('[data-agent-save]');
      await page.waitForSelector('[data-agent-undo-bar]');
      const labelsOf = async () => ((await (await ctx.request.get(`${w.url}/api/config/resources/Playbook/p5-red-ci`)).json()) as { doc: { spec: { match: { labels?: string[]; hints: string[] } } } }).doc.spec.match;
      expect((await labelsOf()).labels).toEqual(['ci-red']);
      expect((await labelsOf()).hints).toContain('pipeline');
      await page.waitForSelector('[data-recipe="p5-red-ci"]:not([data-changed]) [data-job-source="Policy/default"]');
      // Undo puts the labels back as they were
      await page.click('[data-agent-undo]');
      await expect.poll(async () => (await labelsOf()).labels).toBeUndefined();
      await page.waitForSelector('[data-unrouted-source="Policy/default"]');
      // Unroute on the job takes the labels out of the draft again: nothing left to save
      await ddPick(page, '[data-route-pick="Policy/default"]', 'p5-red-ci');
      await page.click('[data-route-remove="Policy/default>p5-red-ci"]');
      await page.waitForSelector('[data-recipe="p5-red-ci"]:not([data-changed])');
      await page.waitForSelector('[data-unrouted-source="Policy/default"]');
      expect(await page.isHidden('[data-agent-save-bar]')).toBe(true);
      // Advanced: connect single tools of a server it does not have: more access, so it is a proposal and nothing changes yet
      expect(await page.isVisible('[data-agent-connect-panel]')).toBe(false);
      await page.click('[data-agent-connect-open]');
      await ddPick(page, '[data-agent-connect-pick]', 'ToolServer/cluster');
      await page.fill('[data-agent-connect-verbs]', 'get, logs');
      await page.click('[data-agent-connect]');
      await page.waitForSelector('.toast.on >> text=waits for approval');
      // the waiting proposal shows as its row (nothing in force yet)
      await page.waitForSelector('[data-tool-row="cluster"] [data-tool-pending]');
      expect(await page.getAttribute('[data-tool-row="cluster"]', 'data-level')).toBe('off');
      // access to something new is Connect a system, for this agent (owner 2026-12-28: no access is made on an agent's page)
      expect(await page.locator('[data-agent-new-target]').count()).toBe(0);
      expect(await page.getAttribute('[data-agent-new-connect] a', 'href')).toMatch(/^#connections\/add\?agent=/);
      // take a tool server away: its switch to Off is a draft; Save says it is in force at once and saves it
      await page.click('[data-tool-row="github-mcp"] [data-tool-level=off]');
      await page.waitForSelector('[data-tool-row="github-mcp"][data-level=off][data-changed]');
      await page.waitForSelector('[data-agent-save-bar][data-unsaved="1"] [data-agent-save-tier=now]');
      await page.click('[data-agent-save]');
      await page.waitForSelector('[data-agent-undo-bar]');
      // the row stays while the Advanced proposal above still waits (it would give github-mcp back)
      await page.waitForSelector('[data-tool-row="github-mcp"][data-level=off]:not([data-changed])');
      expect((await (await ctx.request.get(`${w.url}/api/config/resources/Agent/ci-fixer`)).json()).doc.spec.tools.map((t: { server: string }) => t.server)).toEqual(['github-cli']);

      // a store agent with its instructions in the resource: edit them, a new version is kept
      await page.goto(`${w.url}/#settings/ai/agents/cert-sentinel`);
      await page.waitForSelector('[data-agent-page="cert-sentinel"] ~ [data-blk=instructions] [data-instructions-text]');
      expect(await page.textContent('[data-instructions-text]')).toContain('Never print a private key');
      await page.click('[data-instructions-edit]');
      await page.fill('[data-instructions-area]', 'Track every certificate and renew it 30 days ahead.\nNever print a private key.');
      await page.click('[data-instructions-save]');
      await page.waitForSelector('[data-instructions-text] >> text=30 days ahead');
      await page.waitForSelector('[data-instructions-history] li');
      // never a local path in the page
      expect(await page.textContent('[data-instructions-history]')).not.toMatch(/\/tmp\//);
      expect(await page.textContent('[data-instructions-history]')).toContain('imported from the resource folder');

      // add a problem: a new recipe already given to this agent
      await page.click('[data-add-problem="cert-sentinel"]');
      await page.waitForURL(/#config\/new\/blank\/Playbook\?agent=cert-sentinel$/);
      await page.waitForSelector('#edform');
      // the editor's document (the page's own `ed`) has the agent filled in
      expect(await page.evaluate('ed.doc.spec.agent')).toBe('cert-sentinel');
      expect(await page.getAttribute('[data-kind-home]', 'href')).toBe('#settings/ai/agents/cert-sentinel');

      // the job line: who works it and by which recipe
      expect(await page.evaluate(() => (window as unknown as { dopAgents: { jobLine: (p: string) => Promise<unknown> } }).dopAgents.jobLine('renew-certificate')))
        .toEqual({ agent: 'cert-sentinel', agentTitle: 'Cert Sentinel', recipe: 'Renew certificate', recipeName: 'renew-certificate' });

      // Stats with runs (sample numbers given to the page): the figures, the findings with their changes, per recipe and per version
      const STATS = { agent: 'ci-fixer', days: 30, runs: 24, done: 17, failed: 5, cancelled: 2, open: 0, success: 77, usd: 10.8, perRun: 0.45, medianMs: 14 * 60_000, verify: { runs: 22, pass: 18 }, rework: 4, rejected: 3, asks: 2, tokens: 1_200_000,
        recipes: [{ recipe: 'p5-red-ci', title: 'Red CI or a failing pipeline', runs: 24, done: 17, failed: 5, cancelled: 2, open: 0, success: 77, usd: 10.8, perRun: 0.45, medianMs: 14 * 60_000, verify: { runs: 22, pass: 18 }, rework: 4, rejected: 3, asks: 2,
          steps: [{ step: 'logs', failed: 0, rejected: 0, retried: 0 }, { step: 'fix', failed: 8, rejected: 3, retried: 2 }] }],
        versions: [{ version: 'a1b2c3d4e5f6', first: Date.now() - 20 * 864e5, last: Date.now() - 8 * 864e5, runs: 14, done: 12, failed: 2, cancelled: 0, open: 0, success: 86, usd: 5.2, perRun: 0.37, medianMs: 12 * 60_000 },
          { version: '0f9e8d7c6b5a', first: Date.now() - 7 * 864e5, last: Date.now() - 864e5, runs: 10, done: 5, failed: 3, cancelled: 2, open: 0, success: 63, usd: 5.6, perRun: 0.56, medianMs: 17 * 60_000 }],
        tools: { allowed: [], used: {}, denied: { 'mcp__github-mcp__merge_pull_request': 4 } },
        findings: [
          { id: 'step-fails:p5-red-ci:fix', severity: 'medium', text: 'Step “fix” of Red CI or a failing pipeline ended blocked in 8 of 24 runs.', action: { label: 'Open the recipe', href: '#config/Playbook/p5-red-ci/shared/edit' } },
          { id: 'version-worse', severity: 'high', text: 'Success fell from 86% to 63% after the agent changed (version 0f9e8d7c6b5a).', action: { label: 'Compare and revert', href: '#config/Agent/ci-fixer/shared/edit' } },
          { id: 'unused:github-cli:test', severity: 'low', text: 'test on github-cli is allowed but was not used in 24 runs: trim it?', action: { label: 'Trim the tools', href: '#config/Agent/ci-fixer/shared/edit' } }] };
      await page.route('**/api/agents/ci-fixer/stats*', (r) => r.fulfill({ json: STATS }));
      await page.goto(`${w.url}/#settings/ai/agents/ci-fixer`);
      await page.waitForSelector('[data-agent-page="ci-fixer"] ~ [data-blk=stats] [data-finding="version-worse"]');
      expect(await page.textContent('[data-stat=success] b')).toBe('77%');
      expect(await page.getAttribute('[data-finding-act="step-fails:p5-red-ci:fix"]', 'href')).toBe('#config/Playbook/p5-red-ci/shared/edit');
      expect(await page.locator('[data-stats-version]').count()).toBe(2);
      expect(await page.textContent('[data-stats-recipe="p5-red-ci"]')).toContain('fix: 8 blocked, 3 rejected, 2 retried');
      if (SHOTS) { await page.evaluate(() => document.querySelector('[data-blk=stats]')!.scrollIntoView()); await page.screenshot({ path: join(SHOTS, 'agent-stats-1440-dusk.png') }); }
      await page.unroute('**/api/agents/ci-fixer/stats*');

      // a 390 px phone: the shelf is one column, the agent page keeps inside the screen
      await page.setViewportSize({ width: 390, height: 844 });
      const wide = () => page.evaluate(() => document.documentElement.scrollWidth);
      await page.goto(`${w.url}/#settings/ai/agents`);
      await page.waitForSelector('[data-agent-card="cert-sentinel"]');
      expect(await wide()).toBeLessThanOrEqual(390);
      await shot(page, 'agents-shelf-390-dusk', true);
      await page.goto(`${w.url}/#settings/ai/agents/cert-sentinel?recipe=renew-certificate`);
      await page.waitForSelector('[data-recipe="renew-certificate"][open]');
      expect(await wide()).toBeLessThanOrEqual(390);
      await shot(page, 'agent-page-390-dusk', true);
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 300_000);
});
