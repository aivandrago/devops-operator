/**
 * Why tasks failed (SPEC §5.10.21) and how dop fixes them (§5.10.22) in a real browser: the "Why it failed" card of a
 * failed task (the category chip, the reason, how it ended, the fix with its page, the evidence links into the step
 * log, dop's fix and where it stands); the failures that wait for a person as rows of Inbox → Needs you (fix ready,
 * same cause again, a failed task with a draft, one that needs a playbook; their buttons on the row, counted on the
 * menu) and what dop fixed itself folded under them (owner 2026-12-28: the Failures tab is gone); Jobs → Why tasks
 * fail (the causes over 7/30/90 days, the playbooks and agents that fail most, the autofix log, the open ones by cause
 * with Approve fix and Re-run with fix, the older and resolved ones folded, a deep link); the one line left on
 * Settings → AI → Models and the old addresses that land on the view, the "fails: mostly …" line of a failing agent's
 * tile; the phone at 390.
 * A real serve with a scripted model; the failure data is sample data shaped like the live one (a playbook that failed
 * 12 of 13 runs).
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes the previews (Haze, 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-fail-ui-'));
  const script = join(dir, 'script.json');
  // a playbook that was not offered: the task blocks before its plan ("none" takes a built-in fallback since SPEC §7.3)
  writeFileSync(script, JSON.stringify({ triage: { summary: 'resize', playbook: 'nope', environment: 'staging', inputs: [], questions: [], tags: [] } }));
  const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  const url = `http://127.0.0.1:${port}`;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`${url}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-DOP': '1' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return await r.json() as Record<string, unknown>;
  };
  // a real task that ends Failed (triage refused, then a person stops it): its page is real, its failure is sample data
  const t = await call('POST', '/api/tasks', { title: 'Do issue acme/web#34: comment the pull request link on the issue' });
  for (let i = 0; i < 50 && (await call('GET', `/api/tasks/${t.task as string}`) as { task: { state: string } }).task.state !== 'Blocked'; i++) await new Promise((r) => setTimeout(r, 100));
  // only a person stops (SPEC §5.13): the token signs in as the dashboard does
  const cookie = (await fetch(`${url}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })).headers.get('set-cookie')!.split(';')[0]!;
  await fetch(`${url}/api/tasks/${t.task as string}/stop`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-DOP': '1' }, body: JSON.stringify({ reason: 'the issue was closed' }) });
  return { url, token, key: t.task as string, stop: async () => { ac.abort(); await done; } };
}

const now = Date.now();
/** The failure of the task page: a comment step blocked for a tool not granted, then stopped (live: acme/site#186). */
const FAILURE = (key: string) => ({
  task: key, state: 'Failed', category: 'tool', code: 'missing-tool', title: 'A tool the step needs is not granted',
  why: 'A tool the step needs is not granted (step report): I couldn\'t comment on #34, my tools can read issues but can\'t post comments.',
  fix: { text: 'Grant agent terraform-specialist a tool server that can do this (it tried gitea), or take the step out of playbook p6-terraform-change.', where: 'Agent terraform-specialist → tool servers', href: '#settings/ai/agents/terraform-specialist' },
  evidence: [{ kind: 'audit', seq: 41, step: 'report', text: 'I couldn\'t comment on #34.' }, { kind: 'tool', step: 'report', tool: 'comment_issue', text: 'tool server "gitea" is not granted to this agent' }],
  also: [{ category: 'human', code: 'stopped' }], ended: { by: 'lee', reason: 'the issue was closed', from: 'Blocked', at: now - 60_000 },
  by: 'rules', confidence: 'high', playbook: 'p6-terraform-change', agent: 'terraform-specialist', updated: now, at: now,
});
const fix = (code: string, title: string, text: string, where: string, href: string, n: number) => ({ code, title, text, where, href, n });
/** A reason of the Failures page (owner 2026-12-30): the cause, its counts, the one action, the newest examples. */
const reason = (code: string, category: string, title: string, n: number, blocked: number, doIt: string, f: Record<string, unknown>, examples: [string, string, string?][]) => ({
  category, code, title, n, failed: n - blocked, blocked, do: doIt, fix: f, tasks: examples.map((x) => x[0]),
  examples: examples.map(([task, why, state], i) => ({ task, title: `Change of ${task}`, state: state ?? 'Failed', why: `${title}: ${why}`, at: now - (i + 1) * 3_600_000, ...(state ? {} : { ended: { by: 'lee', reason: 'not needed' } }) })),
});
const R_CHECKOUT = reason('wrong-checkout', 'context', 'The checkout is the wrong branch or incomplete', 4, 1, 'Name the right branch',
  { text: 'Check out the right branch: name the base branch in the ticket, or fix the checkout ref of playbook p6-terraform-change, then run it again.', where: 'playbook p6-terraform-change', href: '#config/Playbook/p6-terraform-change/edit' },
  [['MCP-2', 'no packages/ folder.'], ['MCP-3', 'the plan was built on master, the repo works on main.', 'Blocked']]);
const R_TOOL = reason('missing-tool', 'tool', 'A tool the step needs is not granted', 2, 0, 'Grant the tool',
  { text: 'Grant agent ops-admin a tool server that can do this (it tried gitea), or take the step out of playbook investigate.', where: 'Agent ops-admin → tool servers', href: '#settings/ai/agents/ops-admin' },
  [['OPS-7', 'I couldn\'t read the issue: gitea isn\'t granted to me.']]);
const R_NONE = reason('no-playbook', 'context', 'No playbook fits the ticket', 2, 0, 'Investigate',
  { text: 'Investigate this one read-only now; add a playbook if this kind of ticket comes often.', where: 'Investigate', href: '#task/MCP-4', action: 'investigate' }, [['MCP-4', 'no playbook fits']]);
const R_STOP = reason('stopped', 'human', 'A person stopped it', 1, 0, '', { text: 'Nothing to fix in dop: a person stopped it.', where: 'The task', href: null }, [['MCP-5', 'not needed any more']]);
/** Settings → AI → Models → Failures, shaped like the live profile: a playbook that failed 12 of 13 runs. */
const SUMMARY = {
  scope: null, reasons: [R_CHECKOUT, R_TOOL, R_NONE, R_STOP],
  days: 30, failed: 15, blocked: 1, categories: { context: 6, plan: 3, infra: 2, tool: 2, permission: 1, human: 1 },
  playbooks: [
    { name: 'p6-terraform-change', agent: 'terraform-specialist', failed: 12, categories: { context: 4, plan: 3, infra: 2, tool: 2, permission: 1 }, top: 'context', fixes: [], reasons: [R_CHECKOUT] },
    { name: '(no playbook)', agent: null, failed: 3, categories: { context: 2, human: 1 }, top: 'context', fixes: [], reasons: [R_NONE, R_STOP] },
    // a built-in fallback: it has no editor; its name opens its failures, its agent's settings beside it
    { name: 'investigate', agent: 'ops-admin', builtin: true, failed: 2, categories: { tool: 2 }, top: 'tool', fixes: [], reasons: [R_TOOL] },
  ],
  agents: [{ name: 'terraform-specialist', failed: 12, categories: { context: 4, plan: 3, infra: 2, tool: 2, permission: 1 }, top: 'context', fixes: [], reasons: [R_CHECKOUT] }],
  fixes: [
    fix('wrong-checkout', 'The checkout is the wrong branch or incomplete', 'Check out the right branch: name the base branch in the ticket, or fix the checkout ref of playbook p6-terraform-change, then run it again.', 'playbook p6-terraform-change', '#config/Playbook/p6-terraform-change/edit', 4),
    fix('no-playbook', 'No playbook fits the ticket', 'Add a playbook for this kind of ticket, or widen the match hints of one that fits.', 'Agents → playbooks', '#settings/ai/agents', 2),
    fix('missing-tool', 'A tool the step needs is not granted', 'Grant agent terraform-specialist a tool server that can do this, or take the step out of playbook p6-terraform-change.', 'Agent terraform-specialist → tool servers', '#settings/ai/agents/terraform-specialist', 2),
  ],
  recent: [
    { task: 'MCP-12', category: 'infra', code: 'work-lost', title: 'A retry started from a fresh checkout and lost the edits', why: 'A retry started from a fresh checkout and lost the edits (step change): The checkout is fresh and has none of the edits.', playbook: 'p6-terraform-change', agent: 'terraform-specialist', at: now - 3_600_000 },
    { task: 'MCP-11', category: 'permission', code: 'refused', title: 'A rule refused a read or a command', why: 'A rule refused a read or a command (step change): The tools refuse to read or search the file.', playbook: 'p6-terraform-change', agent: 'terraform-specialist', at: now - 7_200_000 },
  ],
  model: { on: true, why: null, spentToday: 0, usdPerDay: 0.05 },
};
/** The task list the Agents tiles count: 1 done and 12 failed runs of the agent's playbook. */
const TASKS = [...Array.from({ length: 12 }, (_, i) => ({ key: `MCP-${i + 1}`, title: `Change ${i + 1}`, state: 'Failed', playbook: 'p6-terraform-change', created: now - (i + 2) * 3_600_000, updated: now - (i + 1) * 3_600_000, spent: 0.4 })),
  { key: 'MCP-13', title: 'Change 13', state: 'Done', playbook: 'p6-terraform-change', created: now - 7_200_000, updated: now - 3_600_000, spent: 0.6 }];

/** dop's fix of a failure (SPEC §5.10.22), as GET /api/failures/inbox and the task view carry it. */
const FIX = (task: string, x: Record<string, unknown>) => ({ task, category: 'context', code: 'wrong-checkout', failureAt: now - 3_600_000, action: 'replan', safe: true, text: 'Plan again with base ref feature/skins (the ticket names feature/skins).', status: 'applied', attempt: 1, by: 'rules', actor: 'dop-autofix', at: now - 3_000_000, inputs: { ref: 'feature/skins' }, ...x });
const FAIL = (task: string, category: string, code: string, why: string, updated: number, state = 'Failed') => ({ ...FAILURE(task), state, category, code, why, updated, ended: undefined, also: [] });
/** Inbox → Failures: one proposal to approve, a retry dop ran, a suggestion, an old one with a draft, a resolved one. */
const INBOX = (approved = false) => ({
  days: 30, open: 3, proposals: approved ? 0 : 1,
  groups: [{ category: 'tool', label: 'missing tool', n: 1, open: 1 }, { category: 'infra', label: 'infrastructure error', n: 1, open: 1 }, { category: 'human', label: 'stopped by a person', n: 1, open: 1 }],
  auto: { on: true, why: null, spentToday: 0.02, usdPerDay: 3, usdPerFix: 0.05, dryRun: false, killed: false },
  items: [
    { task: 'acme/site#186', title: 'Comment the link on the issue', state: approved ? 'Planned' : 'Blocked', open: true, resolved: false, old: false, failure: FAIL('acme/site#186', 'tool', 'missing-tool', 'A tool the step needs is not granted (step report): I couldn\'t comment on #186.', now - 600_000, 'Blocked'),
      fix: FIX('acme/site#186', { category: 'tool', code: 'missing-tool', failureAt: now - 600_000, action: 'config', safe: false, status: approved ? 'approved' : 'proposed', proposal: 7, inputs: undefined, actor: approved ? 'lee' : 'dop-autofix', text: 'Grant agent task-default the tools it was refused (gitea: comment_issue).',
        config: { kind: 'Agent', name: 'task-default', shared: false, yaml: 'kind: Agent\n', why: 'gitea: comment_issue', diff: [{ op: ' ', text: 'tools:' }, { op: '+', text: '  - { server: gitea, allow: [comment_issue] }' }] } }) },
    { task: 'MCP-7', title: 'Change 7', state: 'Blocked', open: true, resolved: false, old: false, failure: FAIL('MCP-7', 'infra', 'checkout-missing', 'The work folder lost its checkout (step change): /work/repo isn\'t in my work folder.', now - 900_000, 'Blocked'),
      fix: FIX('MCP-7', { category: 'infra', code: 'checkout-missing', failureAt: now - 900_000, action: 'retry', step: 'change', inputs: undefined, status: 'drafted', reason: 'the Policy is in dry-run: dop only drafts', text: 'Retry step change once with a fresh checkout (infrastructure error: checkout missing).' }) },
    { task: 'OPS-1', title: 'Rotate the key', state: 'Failed', open: true, resolved: false, old: false, failure: FAIL('OPS-1', 'human', 'question-unanswered', 'Its question was not answered: dop asked: Which host?', now - 1_200_000),
      fix: FIX('OPS-1', { category: 'human', code: 'question-unanswered', action: 'suggest', safe: false, inputs: undefined, status: 'suggested', text: 'Answer dop\'s question on the task, then retry it.' }) },
    { task: 'MCP-2', title: 'Change 2', state: 'Failed', open: false, resolved: false, old: true, failure: FAIL('MCP-2', 'context', 'wrong-checkout', 'The checkout is the wrong branch or incomplete (step read): no packages/ folder.', now - 9 * 86_400_000),
      fix: FIX('MCP-2', { failureAt: now - 9 * 86_400_000, status: 'drafted', backfill: true, inputs: { ref: 'feature/two' }, text: 'Plan again with base ref feature/two (the ticket names feature/two).' }) },
    { task: 'MCP-1', title: 'Change 1', state: 'Executing', open: false, resolved: true, old: false, failure: null, fix: FIX('MCP-1', {}) },
  ],
});

/** The autofix log of the view: what dop ran again by itself, its cost, whether it helped (the re-run ended Done). */
const LOG = { days: 30, fixed: 2, helped: 1, costUsd: 0.013, items: [
  { task: 'MCP-1', title: 'Change 1', category: 'context', code: 'wrong-checkout', action: 'replan', text: 'Plan again with base ref feature/skins (the ticket names feature/skins).', at: now - 3_000_000, actor: 'dop-autofix', costUsd: 0.013, outcome: 'helped' },
  { task: 'MCP-9', title: 'Change 9', category: 'infra', code: 'work-lost', action: 'retry', text: 'Retry step change once with a fresh checkout.', at: now - 6_000_000, actor: 'dop-autofix', rerun: 'MCP-9-r1', costUsd: 0, outcome: 'not-helped' },
] };
/** Needs you's failure rows (GET /api/inbox `failures`, core's failureNeeds) and what dop fixed itself (`failuresFixed`). */
const NEEDS = (approved = false) => {
  const it = INBOX(approved).items;
  const base = { open: true, resolved: false, old: false };
  return {
    failures: [
      { ...base, task: 'OPS-3', title: 'Comment the release notes', state: 'Blocked', need: 'fix-ready', failure: FAIL('OPS-3', 'tool', 'missing-tool', 'A tool the step needs is not granted (step report).', now - 500_000, 'Blocked'), fix: { ...it[0]!.fix, task: 'OPS-3', status: approved ? 'approved' : 'proposed', actor: approved ? 'lee' : 'dop-autofix' } },
      { ...base, task: 'FIX-2', title: 'Bump the chart', state: 'Failed', need: 'same-cause', failure: FAIL('FIX-2', 'context', 'wrong-checkout', 'The checkout is the wrong branch again.', now - 700_000), fix: FIX('FIX-2', { status: 'stopped', failureAt: now - 700_000, reason: 'the same cause came back after dop\'s attempt: a person decides' }) },
      { ...it[1]!, need: 'draft-fix' },
      { ...base, task: 'MCP-4', title: 'Something odd with the export', state: 'Failed', need: 'needs-playbook', fix: null,
        failure: { ...FAIL('MCP-4', 'context', 'no-playbook', 'No playbook fits the ticket.', now - 800_000), fix: { text: 'Investigate this one read-only now; add a playbook if this kind of ticket comes often.', where: 'Investigate', href: '#task/MCP-4', action: 'investigate' } } },
    ],
    failuresFixed: [it[4]!],
    // MCP-7 is blocked too: listed once, as its failure row
    blocked: [{ task: 'MCP-7', title: 'Change 7', since: now - 900_000, step: 'change', reason: 'blocked', retry: true }],
  };
};

async function sample(page: Page, key: string) {
  await page.route(`**/api/tasks/${key}`, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    await r.fulfill({ json: { ...j, failure: FAILURE(key), autofix: FIX(key, { category: 'tool', code: 'missing-tool', failureAt: now, action: 'config', safe: false, status: 'proposed', proposal: 7, inputs: undefined, text: 'Grant agent terraform-specialist the tools it was refused (gitea: comment_issue).', config: { kind: 'Agent', name: 'terraform-specialist', shared: false, yaml: 'kind: Agent\n', why: 'x', diff: [{ op: '+', text: '  - { server: gitea, allow: [comment_issue] }' }] } }) } });
  }));
  // ?playbook=<recipe>: that recipe's failures and reasons only (the filtered view)
  const scoped: string[] = [];
  (page as Page & { scoped?: string[] }).scoped = scoped;
  await page.route('**/api/failures?*', safeRoute((r) => {
    const pb = new URL(r.request().url()).searchParams.get('playbook');
    if (pb === null) return r.fulfill({ json: SUMMARY });
    scoped.push(pb);
    return r.fulfill({ json: pb === 'p6-terraform-change'
      ? { ...SUMMARY, scope: { playbook: pb, agentOf: 'terraform-specialist' }, failed: 12, blocked: 1, reasons: [R_CHECKOUT, R_STOP], playbooks: [], agents: [] }
      : { ...SUMMARY, scope: { playbook: pb, agentOf: 'ops-admin', ...(pb === 'investigate' ? { builtin: true } : {}) }, failed: 2, blocked: 0, reasons: pb === 'investigate' ? [R_TOOL] : [], playbooks: [], agents: [] } });
  }));
  const investigated: string[] = [];
  (page as Page & { investigated?: string[] }).investigated = investigated;
  await page.route('**/api/tasks/*/investigate', safeRoute((r) => { investigated.push(decodeURIComponent(new URL(r.request().url()).pathname.split('/')[3]!)); return r.fulfill({ status: 202, json: { task: 'MCP-4', accepted: 'investigate' } }); }));
  // Inbox → Failures: approving the fix changes what the list says next
  let approved = false;
  const posts: { path: string; body: unknown }[] = [];
  (page as Page & { fixPosts?: typeof posts }).fixPosts = posts;
  await page.route('**/api/failures/inbox?*', safeRoute((r) => r.fulfill({ json: INBOX(approved) })));
  const days: string[] = [];
  (page as Page & { logDays?: string[] }).logDays = days;
  await page.route('**/api/failures/log?*', safeRoute((r) => { days.push(new URL(r.request().url()).searchParams.get('days')!); return r.fulfill({ json: { ...LOG, days: Number(days.at(-1)) } }); }));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as Record<string, unknown[]>;
    const n = NEEDS(approved);
    await r.fulfill({ json: { ...real, ...n, blocked: [...(real.blocked ?? []), ...n.blocked] } });
  }));
  await page.route('**/api/failures/*/fix', safeRoute(async (r) => {
    posts.push({ path: new URL(r.request().url()).pathname, body: r.request().postDataJSON() });
    if ((r.request().postDataJSON() as { action: string }).action === 'approve') approved = true;
    await r.fulfill({ status: 200, json: { ok: true } });
  }));
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const real = await (await r.fetch()).json() as unknown[];
    await r.fulfill({ json: [...real, ...TASKS.map((t) => ({ workspace: 'acme', eta: null, ...t }))] });
  }));
}

async function signIn(page: Page, url: string, token: string, hash = '#inbox') {
  await page.goto(`${url}/${hash}`);
  await page.fill('input[aria-label="API token"]', token);
  await page.click('button:has-text("Sign in")');
  if (!await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 10_000 }).then(() => true, () => false)) {
    await page.reload();
    if (await page.$('input[aria-label="API token"]')) { await page.fill('input[aria-label="API token"]', token); await page.click('button:has-text("Sign in")'); }
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
  }
}
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

describe.skipIf(!PW)('Why tasks failed', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  const errors: string[] = [];
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });
  const fresh = async (width = 1440, height = 900) => {
    const page = await b.newPage({ viewport: { width, height }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await sample(page, w.key);
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
    await signIn(page, w.url, w.token);
    return page;
  };

  it('the task page: Why it failed, its chip, the reason, the stop, the fix with its page, the evidence into the step log', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${w.key}`);
    await page.waitForSelector('[data-failure]');
    expect(await page.getAttribute('[data-failure]', 'data-failure')).toBe('tool');
    expect(await page.getAttribute('[data-failure]', 'data-failure-code')).toBe('missing-tool');
    expect(await page.textContent('[data-failure] .ti')).toBe('Why it failed');
    expect(await page.textContent('[data-failure] [data-fail-chip]')).toBe('Missing tool');
    expect(await page.getAttribute('[data-failure] [data-fail-chip]', 'class')).toContain('bad');
    expect(await page.textContent('[data-fail-why]')).toContain('A tool the step needs is not granted (step report)');
    expect(await page.textContent('[data-fail-ended]')).toBe('Then lee stopped it: the issue was closed');
    expect(await page.textContent('[data-fail-fix]')).toMatch(/^Fix: Grant agent terraform-specialist a tool server .* Agent terraform-specialist → tool servers$/);
    expect(await page.getAttribute('[data-fail-fix-link]', 'href')).toBe('#settings/ai/agents/terraform-specialist');
    expect(await page.$$eval('[data-fail-evidence] [data-fail-ev]', (xs) => xs.map((x) => `${x.textContent} ${x.getAttribute('href')}`))).toEqual([`step report #task/${w.key}?step=report`, `step report · comment_issue refused #task/${w.key}?step=report`]);
    expect(await page.textContent('[data-fail-also]')).toBe('Also seen: stopped by a person (stopped)');
    // dop's fix, on the same card: the drafted Agent change waits for approval
    expect(await page.getAttribute('[data-failure] [data-fix]', 'data-fix-status')).toBe('proposed');
    expect(await page.textContent('[data-failure] [data-fix-line]')).toBe('dop proposed the change #7: it waits for a person\'s approval');
    expect(await page.isVisible('[data-failure] [data-fix-approve]')).toBe(true);
    // it sits above the plan and the errors: the first thing under the title
    expect(await page.evaluate(() => { const f = document.querySelector('[data-failure]')!; const s = document.querySelector('[data-sec=session]')!; return !!(f.compareDocumentPosition(s) & Node.DOCUMENT_POSITION_FOLLOWING); })).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-why-failed-1440-haze.png') });
    await page.click('[data-fail-ev-step="report"] >> nth=0');
    await page.waitForFunction((k) => location.hash === `#task/${k}?step=report`, w.key);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Needs you: each failure that waits for a person is a row with its buttons, counted on the menu; what dop fixed is folded', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-fail-need="fix-ready"]');
    // no Failures tab any more
    expect(await page.$$eval('[data-itab]', (xs) => xs.map((x) => x.getAttribute('data-itab')))).toEqual(['needs', 'findings', 'tasks']);
    const rows = await page.$$eval('[data-needs-top] [data-sec=failures]', (xs) => xs.map((x) => `${x.getAttribute('data-fail-task')}:${x.getAttribute('data-fail-need')}`));
    expect(rows.sort()).toEqual(['FIX-2:same-cause', 'MCP-4:needs-playbook', 'MCP-7:draft-fix', 'OPS-3:fix-ready']);
    const btns = (k: string) => page.$$eval(`[data-fail-task="${k}"] > .nline .nact > *`, (xs) => xs.map((x) => x.textContent));
    expect(await btns('OPS-3')).toEqual(['Approve fix', 'Edit', 'Dismiss']);
    expect(await btns('FIX-2')).toEqual(['Re-run with fix', 'Investigate', 'Dismiss']);
    expect(await btns('MCP-7')).toEqual(['Re-run with fix', 'Dismiss']);
    expect(await btns('MCP-4')).toEqual(['Investigate', 'Draft a playbook']);
    expect(await page.textContent('[data-fail-task="OPS-3"] .nti')).toBe('OPS-3: fix ready — Comment the release notes');
    expect(await page.textContent('[data-fail-task="FIX-2"] .nkind')).toBe('Same cause again');
    // MCP-7 is blocked too: one row, its failure's (not a second Blocked row)
    expect(await page.$$('[data-needs-top] [data-key^="blocked:MCP-7"]')).toHaveLength(0);
    // the menu counts every row that waits, these four with them
    const n = Number(await page.getAttribute('[data-needs-top]', 'data-n'));
    expect(n).toBeGreaterThanOrEqual(4);
    expect(await page.textContent('.top nav a[href="#inbox"] .n')).toBe(String(n));
    // the card under a row: the cause, the fix card, the way to the list
    await page.click('[data-fail-task="FIX-2"] .ntog');
    expect(await page.textContent('[data-fail-task="FIX-2"] [data-fix-line]')).toBe('stopped: a person decides: the same cause came back after dop\'s attempt: a person decides');
    expect(await page.getAttribute('[data-fail-task="FIX-2"] [data-why-fail-link]', 'href')).toBe('#tasks/failures/FIX-2');
    // what dop fixed by itself: folded beside Answered automatically, with what it did
    expect(await page.getAttribute('[data-blk=fixed-automatically]', 'data-open')).toBe('0');
    expect(await page.textContent('[data-blk=fixed-automatically] .fold-n')).toBe('Fixed automatically (1)');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-failures-1440-haze.png') });
    await page.click('[data-blk=fixed-automatically] [data-fold-toggle]');
    expect(await page.textContent('[data-fixed-auto="MCP-1"] [data-fix-line]')).toBe('dop planned it again with base ref feature/skins · running · Why tasks fail →');
    expect(await page.textContent('main')).not.toMatch(/NaN|undefined|\bnull\b/);
    // Approve fix right on the row
    await page.click('[data-fail-task="OPS-3"] [data-fix-approve]');
    const posts = (page as Page & { fixPosts?: { path: string; body: unknown }[] }).fixPosts!;
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ path: '/api/failures/OPS-3/fix', body: { action: 'approve' } });
    // Investigate of the same cause again: a read-first follow-up of FIX-2
    expect(await page.getAttribute('[data-fail-task="FIX-2"] [data-fail-investigate]', 'data-fail-investigate')).toBe('FIX-2');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Jobs → Why tasks fail: the causes over 7/30/90 days, what fails most, the autofix log, the open ones by cause, the older and resolved folded; Approve fix runs it again', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-fail-item="acme/site#186"]');
    // the Jobs tab with its third view pressed, the chat column kept
    expect(await page.getAttribute('[data-itab=tasks]', 'aria-selected')).toBe('true');
    expect(await page.$$eval('.jvsw [aria-pressed=true]', (xs) => xs.map((x) => x.getAttribute('data-jobs-view')))).toEqual(['failures']);
    expect(await page.$$eval('.jvsw button', (xs) => xs.map((x) => x.textContent))).toEqual(['List', 'Timeline', 'Why tasks fail']);
    expect(await page.$$eval('[data-wf-days][aria-pressed=true]', (xs) => xs.map((x) => x.getAttribute('data-wf-days')))).toEqual(['30']);
    expect(await page.$$eval('[data-wf-causes] [data-wf-cause]', (xs) => xs.map((x) => x.textContent))).toEqual(['Missing context 6', 'Wrong plan or model mistake 3', 'Infrastructure error 2', 'Missing tool 2', 'Missing permission 1', 'Stopped by a person 1']);
    expect(await page.textContent('[data-wf-blocked]')).toBe('1 task blocked now.');
    expect(await page.getAttribute('[data-wf-counts]', 'data-wf-counts')).toBe('all');
    // the top reasons, each with its one action and the tasks it hit (a plain stop is no reason to fix: left out here)
    expect(await page.$$eval('[data-wf-reason]', (xs) => xs.map((x) => `${x.getAttribute('data-wf-reason')}:${x.getAttribute('data-wf-reason-n')}`))).toEqual(['wrong-checkout:4', 'missing-tool:2', 'no-playbook:2']);
    expect(await page.textContent('[data-wf-reason=wrong-checkout] .wfn')).toBe('3 tasks failed · 1 blocked now');
    expect(await page.getAttribute('[data-wf-reason=wrong-checkout] [data-wf-do]', 'href')).toBe('#config/Playbook/p6-terraform-change/edit');
    expect(await page.textContent('[data-wf-reason=wrong-checkout] [data-wf-do]')).toBe('Name the right branch');
    expect(await page.$$eval('[data-wf-reason=wrong-checkout] [data-wf-example]', (xs) => xs.map((x) => x.getAttribute('data-wf-example')))).toEqual(['MCP-2', 'MCP-3']);
    expect(await page.textContent('[data-wf-reason=wrong-checkout] [data-wf-example=MCP-2]')).toContain('then lee stopped it: not needed');
    // Investigate of a reason nothing fitted: a button, on its newest failed task
    expect(await page.getAttribute('[data-wf-reason=no-playbook] [data-fail-investigate]', 'data-fail-investigate')).toBe('MCP-4');
    // the recipes and agents that fail most: the name opens its failures (not the agent settings), a small settings link beside it
    expect(await page.$$eval('[data-wf-top=playbooks] [data-wf-row]', (xs) => xs.map((x) => x.getAttribute('data-wf-row')))).toEqual(['p6-terraform-change', '(no playbook)', 'investigate']);
    expect(await page.$$eval('[data-wf-top=playbooks] [data-wf-scope-link]', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#tasks/failures?recipe=p6-terraform-change', '#tasks/failures?recipe=(no%20playbook)', '#tasks/failures?recipe=investigate']);
    expect(await page.$$eval('[data-wf-top=playbooks] [data-wf-settings]', (xs) => xs.map((x) => x.getAttribute('href')))).toEqual(['#settings/ai/agents/terraform-specialist?recipe=p6-terraform-change', '#settings/ai/agents/ops-admin']);
    expect(await page.textContent('[data-wf-top=playbooks] [data-wf-row="(no playbook)"] code')).toBe('no recipe fitted');
    expect(await page.textContent('[data-wf-top=playbooks] [data-wf-row=investigate] [data-wf-why]')).toBe('Missing tool A tool the step needs is not granted (2)');
    expect(await page.getAttribute('[data-wf-top=agents] [data-wf-scope-link]', 'href')).toBe('#tasks/failures?agent=terraform-specialist');
    expect(await page.getAttribute('[data-wf-top=agents] [data-wf-settings]', 'href')).toBe('#settings/ai/agents/terraform-specialist');
    // the autofix log: what dop fixed, its cost, did it help
    expect(await page.textContent('[data-fail-auto]')).toBe('1 of 2 helped (the re-run ended done) · $0.013 of model calls in 30 days. Automatic fixes are on; the model spent $0.02 of $3 today.');
    expect(await page.$$eval('[data-autofix-log]', (xs) => xs.map((x) => `${x.getAttribute('data-autofix-log')}:${x.querySelector('[data-autofix-outcome]')!.textContent}`))).toEqual(['MCP-1:helped: the re-run ended done', 'MCP-9:did not help']);
    expect(await page.textContent('[data-autofix-log="MCP-9"] [data-autofix-meta]')).toBe('by dop · re-run as MCP-9-r1 · cost $0.00');
    // the tasks, open by cause, each fix card with the buttons a person has
    expect(await page.$$eval('[data-fail-group]', (xs) => xs.map((x) => x.getAttribute('data-fail-group')))).toEqual(['tool', 'infra', 'human']);
    expect(await page.$$eval('[data-blk=failures-open] [data-fail-item]', (xs) => xs.map((x) => x.getAttribute('data-fail-item')))).toEqual(['acme/site#186', 'MCP-7', 'OPS-1']);
    const card = (k: string) => `[data-fail-item="${k}"] [data-fix]`;
    expect(await page.getAttribute(card('acme/site#186'), 'data-fix-status')).toBe('proposed');
    expect(await page.$$eval(`${card('acme/site#186')} .row > *`, (xs) => xs.map((x) => x.textContent))).toEqual(['Approve fix', 'Edit', 'Dismiss']);
    expect(await page.textContent(`${card('acme/site#186')} [data-fix-diff] summary`)).toBe('The change: Agent task-default');
    expect(await page.textContent(`${card('MCP-7')} [data-fix-line]`)).toBe('prepared: the Policy is in dry-run: dop only drafts');
    expect(await page.$$eval(`${card('MCP-7')} .row > *`, (xs) => xs.map((x) => x.textContent))).toEqual(['Re-run with fix', 'Dismiss']);
    expect(await page.textContent(`${card('OPS-1')} [data-fix-text]`)).toBe('Answer dop\'s question on the task, then retry it.');
    expect(await page.$$eval(`${card('OPS-1')} .row > *`, (xs) => xs.map((x) => x.textContent))).toEqual(['Dismiss']);
    // the older and the resolved: folded, one row each
    expect(await page.getAttribute('[data-blk=failures-old]', 'data-open')).toBe('0');
    expect(await page.getAttribute('[data-blk=failures-resolved]', 'data-open')).toBe('0');
    expect(await page.textContent('[data-blk=failures-resolved] .fold-n')).toBe('Resolved (1)');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'why-tasks-fail-1440-haze.png') });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'why-tasks-fail-1440-haze-full.png'), fullPage: true });
    await page.click('[data-blk=failures-resolved] [data-fold-toggle]');
    expect(await page.textContent('[data-fail-item="MCP-1"] [data-fix-line]')).toBe('dop planned it again with base ref feature/skins · running');
    expect(await page.textContent('main')).not.toMatch(/NaN|undefined|\bnull\b/);
    // Approve fix: the proposal is approved, the task runs again (the list says so)
    await page.click(`${card('acme/site#186')} [data-fix-approve]`);
    await page.waitForSelector('[data-fail-item="acme/site#186"] [data-fix-status=approved]');
    const posts = (page as Page & { fixPosts?: { path: string; body: unknown }[] }).fixPosts!;
    expect(posts).toEqual([{ path: '/api/failures/acme%2Fsite%23186/fix', body: { action: 'approve' } }]);
    expect(await page.textContent('[data-fail-item="acme/site#186"] [data-fix-line]')).toBe('lee approved the fix; it runs again · running');
    // Re-run with fix of a drafted one
    await page.click(`${card('MCP-7')} [data-fix-rerun]`);
    await expect.poll(() => posts.length).toBe(2);
    expect(posts[1]).toEqual({ path: '/api/failures/MCP-7/fix', body: { action: 'rerun' } });
    // 7 days: the address and what is read follow
    await page.click('[data-wf-days="7"]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?days=7');
    await page.waitForSelector('[data-why-fail="7"]');
    expect((page as Page & { logDays?: string[] }).logDays!.at(-1)).toBe('7');
    // List and back: the switch leads to the other views of Jobs
    await page.click('.jvsw [data-jobs-view=list]');
    await page.waitForFunction(() => location.hash.startsWith('#inbox/tasks'));
    await page.waitForSelector('.jvsw [data-jobs-view=failures]');
    await page.click('.jvsw [data-jobs-view=failures]');
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    // a deep link opens at one of them, its fold opened for this address
    await page.goto(`${w.url}/#tasks/failures/MCP-2`);
    await page.waitForSelector('[data-blk=failures-old][data-open="1"] [data-fail-item="MCP-2"].sel');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('a recipe\'s link opens its failures with their reasons, its tasks, the agent settings beside; Investigate on a reason works', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-wf-top=playbooks]');
    await page.click('[data-wf-top=playbooks] [data-wf-scope-link="p6-terraform-change"]');
    await page.waitForSelector('[data-wf-scope="p6-terraform-change"]');
    expect(await page.evaluate(() => location.hash)).toBe('#tasks/failures?recipe=p6-terraform-change');
    expect((page as Page & { scoped?: string[] }).scoped).toContain('p6-terraform-change');
    expect(await page.textContent('[data-blk=wf-scope]')).toBe('Why recipe p6-terraform-change fails');
    expect(await page.getAttribute('[data-wf-scope] [data-wf-settings]', 'href')).toBe('#settings/ai/agents/terraform-specialist?recipe=p6-terraform-change');
    expect(await page.getAttribute('[data-wf-all]', 'href')).toBe('#tasks/failures');
    expect(await page.textContent('[data-wf-failed]')).toBe('12 tasks failed in the last 30 days, 1 blocked now. The reasons, most tasks first, each with the one thing that fixes it:');
    expect(await page.$$eval('[data-wf-reason]', (xs) => xs.map((x) => x.getAttribute('data-wf-reason')))).toEqual(['wrong-checkout', 'stopped']);
    expect(await page.textContent('[data-wf-reason=stopped] [data-wf-fix]')).toBe('Nothing to fix in dop: a person stopped it.');
    // its tasks below, the ones of this recipe (MCP-1 has no failure: not one of them)
    expect(await page.$$eval('[data-fail-item]', (xs) => xs.map((x) => x.getAttribute('data-fail-item')))).toEqual(['acme/site#186', 'MCP-7', 'OPS-1', 'MCP-2']);
    expect(await page.textContent('main')).not.toMatch(/NaN|undefined|\bnull\b/);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'why-recipe-fails-1440-haze.png'), fullPage: true });
    // 7 days keeps the recipe
    await page.click('[data-wf-days="7"]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?recipe=p6-terraform-change&days=7');
    // a built-in recipe: its failures, its agent; Investigate on the reason nothing fitted starts the read-first follow-up
    await page.goto(`${w.url}/#tasks/failures?recipe=investigate`);
    await page.waitForSelector('[data-wf-scope="investigate"] [data-wf-builtin]');
    expect(await page.getAttribute('[data-wf-scope] [data-wf-settings]', 'href')).toBe('#settings/ai/agents/ops-admin');
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-wf-reason=no-playbook] [data-fail-investigate]');
    await page.click('[data-wf-reason=no-playbook] [data-fail-investigate]');
    await expect.poll(() => (page as Page & { investigated?: string[] }).investigated!).toEqual(['MCP-4']);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('a built-in recipe\'s old address (#config/Playbook/investigate) is its own page, never "no Playbook investigate"', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#config/Playbook/investigate/shared/edit`);
    await page.waitForSelector('[data-builtin-recipe="investigate"]');
    expect(await page.textContent('main')).not.toMatch(/no Playbook/);
    expect(await page.getAttribute('[data-builtin-failures]', 'href')).toBe('#tasks/failures?recipe=investigate');
    await page.goto(`${w.url}/#config/Playbook/ops-disk-space`);
    await page.waitForSelector('[data-builtin-recipe="ops-disk-space"]');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the old Inbox → Failures addresses land on Why tasks fail, a deep link at its row', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#inbox/failures`);
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    await page.waitForSelector('[data-fail-item]');
    await page.goto(`${w.url}/#inbox/failures/${encodeURIComponent('acme/site#186')}`);
    await page.waitForFunction(() => location.hash === `#tasks/failures/${encodeURIComponent('acme/site#186')}`);
    await page.waitForSelector('[data-fail-item="acme/site#186"].sel');
    await page.goto(`${w.url}/#inbox/failures/MCP-2`);
    await page.waitForFunction(() => location.hash === '#tasks/failures/MCP-2');
    await page.waitForSelector('[data-blk=failures-old][data-open="1"] [data-fail-item="MCP-2"].sel');
    // a bare #tasks still lands on Jobs
    await page.goto(`${w.url}/#tasks`);
    await page.waitForFunction(() => location.hash.startsWith('#inbox/tasks'));
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('Settings → AI → Models keeps one line; the old address lands on Why tasks fail; "+N failed" of Estimates leads there', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#settings/ai/models`);
    await page.waitForSelector('[data-failures-line]');
    expect(await page.textContent('[data-failures-line]')).toBe('15 failures in 30 days → Why tasks fail');
    expect(await page.getAttribute('[data-failures-line] a', 'href')).toBe('#tasks/failures');
    expect(await page.$('[data-blk=failures]')).toBeNull();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'models-failures-line-1440-haze.png') });
    await page.goto(`${w.url}/#settings/ai/models/failures`);
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    await page.waitForSelector('[data-fail-item]');
    await page.route('**/api/estimates/accuracy', safeRoute((r) => r.fulfill({ json: { last: 30, recent: [], playbooks: [{ playbook: 'p6-terraform-change', runs: 1, estimated: 0, medianRatio: null, withinP80: null, p50: 213459, ended: 13, failed: 12 }], all: { playbook: 'all', runs: 1, estimated: 0, medianRatio: null, withinP80: null, p50: 213459, ended: 13, failed: 12 } } })));
    await page.goto(`${w.url}/#settings/ai/models/estimates`);
    await page.waitForSelector('[data-est-row="p6-terraform-change"] [data-est-failed] a');
    expect(await page.textContent('[data-est-row="p6-terraform-change"]')).toBe('p6-terraform-change1 +12 failed4 min');
    await page.click('[data-est-row="p6-terraform-change"] [data-est-failed] a');
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('a failing agent\'s tile says what it mostly fails on, and leads to Why tasks fail', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#settings/ai/agents`);
    await page.waitForSelector('[data-agent-fails]');
    expect(await page.$$eval('[data-agent-fails]', (xs) => xs.map((x) => `${x.getAttribute('data-agent-fails')}:${x.textContent}`))).toEqual(['context:fails: mostly missing context']);
    expect(await page.getAttribute('[data-agent-fails]', 'title')).toBe('missing context: 4, wrong plan: 3, infrastructure: 2, missing tool: 2, missing permission: 1');
    expect(await page.getAttribute('[data-agent-fails]', 'href')).toBe('#tasks/failures');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'agents-fails-1440-haze.png') });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);

  it('the causes filter the failures below: one chip or several (either), again off, Open only; in the address; Select all takes the shown ones', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-fail-item="acme/site#186"]');
    const shown = () => page.$$eval('[data-fail-item]', (xs) => xs.map((x) => x.getAttribute('data-fail-item')));
    expect(await shown()).toEqual(['acme/site#186', 'MCP-7', 'OPS-1', 'MCP-2', 'MCP-1']);
    expect(await page.$$eval('[data-wf-cause][aria-pressed=true]', (xs) => xs.length)).toBe(0);
    // one cause: only its failures, the address says so
    await page.click('[data-wf-cause=tool]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?cause=tool');
    await page.waitForSelector('[data-wf-cause=tool][aria-pressed=true]');
    expect(await shown()).toEqual(['acme/site#186']);
    expect(await page.textContent('[data-wf-filtered]')).toBe('Showing 1 of 5 failures: Missing tool. Show all');
    expect(await page.textContent('[data-tsel-all-label]')).toBe('Select all 1 Missing tool');
    // a second one: either of them; a reload keeps it
    await page.click('[data-wf-cause=infra]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?cause=tool,infra');
    await page.waitForSelector('[data-wf-cause=infra][aria-pressed=true]');
    expect(await shown()).toEqual(['acme/site#186', 'MCP-7']);
    await page.reload();
    await page.waitForSelector('[data-wf-cause=infra][aria-pressed=true]');
    expect(await shown()).toEqual(['acme/site#186', 'MCP-7']);
    // Select all: the two shown, and the bulk bar acts on them only
    await page.check('[data-tsel-all]');
    expect(await page.textContent('[data-tbulk-n]')).toBe('2 selected');
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'failures-filtered-1440-haze.png') });
    if (SHOTS) { await page.locator('[data-wf-causes]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'failures-filtered-chips-1440-haze.png') }); }
    await page.click('[data-tbulk-clear]');
    // again: off
    await page.click('[data-wf-cause=tool]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?cause=infra');
    await page.waitForSelector('[data-wf-cause=tool][aria-pressed=false]');
    expect(await shown()).toEqual(['MCP-7']);
    // Open only: the counts are the open ones now (a stop is resolved), the older and resolved leave
    await page.click('[data-wf-cause=infra]');
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    await page.click('[data-wf-open]');
    await page.waitForFunction(() => location.hash === '#tasks/failures?open=1');
    await page.waitForSelector('[data-wf-counts=open]');
    expect(await page.$$eval('[data-wf-cause]', (xs) => xs.map((x) => x.textContent))).toEqual(['Infrastructure error 1', 'Missing tool 1', 'Stopped by a person 1', 'Missing context 0', 'Wrong plan or model mistake 0', 'Missing permission 0']);
    expect(await shown()).toEqual(['acme/site#186', 'MCP-7', 'OPS-1']);
    expect(await page.$('[data-blk=failures-old]')).toBeNull();
    // Show all: every cause, open or not
    await page.click('[data-wf-unfilter]');
    await page.waitForFunction(() => location.hash === '#tasks/failures');
    await page.waitForSelector('[data-wf-counts=all]');
    expect(await page.textContent('main')).not.toMatch(/NaN|undefined|\bnull\b/);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
  it('the causes filter on a phone (390): the chips wrap, nothing scrolls sideways', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#tasks/failures?cause=tool,infra`);
    await page.waitForSelector('[data-wf-cause=infra][aria-pressed=true]');
    expect(await page.$$eval('[data-fail-item]', (xs) => xs.map((x) => x.getAttribute('data-fail-item')))).toEqual(['acme/site#186', 'MCP-7']);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) { await page.locator('[data-wf-causes]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'failures-filtered-390-haze.png') }); }
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
  it('on a phone (390): the card, the rows of Needs you and Why tasks fail fit without sideways scrolling', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#task/${w.key}`);
    await page.waitForSelector('[data-failure]');
    expect(await page.isVisible('[data-fail-fix-link]')).toBe(true);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.locator('[data-failure]').screenshot({ path: join(SHOTS, 'task-why-failed-390-haze.png') });
    await page.goto(`${w.url}/#inbox/needs`);
    await page.waitForSelector('[data-fail-need="fix-ready"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'needs-you-failures-390-haze.png'), fullPage: true });
    await page.goto(`${w.url}/#tasks/failures`);
    await page.waitForSelector('[data-fail-item="acme/site#186"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'why-tasks-fail-390-haze.png'), fullPage: true });
    await page.goto(`${w.url}/#tasks/failures?recipe=p6-terraform-change`);
    await page.waitForSelector('[data-wf-scope="p6-terraform-change"]');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'why-recipe-fails-390-haze.png'), fullPage: true });
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
