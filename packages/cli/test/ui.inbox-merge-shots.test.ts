/**
 * Screenshots of the Inbox with a full day of made-up work (owner 2026-12-25: History folds into Jobs, Jobs gets the
 * rows of Needs you): Needs you, Jobs expanded, Done over 14 days, a job open, a phone. Sample data only (example
 * names and hosts). Runs only with DOP_PLAYWRIGHT and DOP_SHOTS=<dir>; DOP_SHOT_PREFIX names the files (before-, after-),
 * DOP_SHOT_THEME picks the theme (light by default).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Page = import('playwright-core').Page;

const now = Date.now();
const M = 60_000, H = 3_600_000, D = 86_400_000;
const done = (machine: number, p50: number, n = 12) => ({ actual: { machine }, recorded: { p50, p80: p50 * 1.6, n, basis: `${n} runs of its playbook` }, accuracy: Math.round((machine / p50) * 100) / 100 });
const going = (spent: number, p50: number) => ({ p50, p80: p50 * 1.6, basisText: 'from 12 runs of its playbook', confidence: 'medium', machineSpent: spent, remaining: { p50: Math.max(0, p50 - spent) }, waiting: null });
const TASKS = [
  { key: 'shop/api#41', title: 'Bump the base image of the api service', state: 'Executing', playbook: 'pb-dependency-bump', env: 'staging', created: now - 52 * M, updated: now - M, spent: 0.42, eta: going(31 * M, 45 * M) },
  { key: 'OPS-131', title: 'Scale the search cluster for the sale', state: 'Verifying', playbook: 'p3-scale', env: 'prod-eu', created: now - 2 * H, updated: now - 3 * M, spent: 0.31, eta: going(22 * M, 25 * M) },
  { key: 'OPS-120', title: 'Restart the stuck payment worker', state: 'AwaitingApproval', playbook: 'p2-restart-pod', env: 'prod-eu', created: now - 2 * H, updated: now - 14 * M, spent: 0.11, eta: { ...going(6 * M, 12 * M), waiting: 14 * M } },
  { key: 'OPS-127', title: 'Rotate the database password of billing', state: 'AwaitingApproval', playbook: 'p5-rotate-secret', env: 'prod-us', created: now - 3 * H, updated: now - 40 * M, spent: 0.18 },
  { key: 'OPS-125', title: 'Raise the memory limit of the image resizer', state: 'Clarifying', playbook: 'p6-limits', env: 'staging', created: now - 90 * M, updated: now - 20 * M, spent: 0.05, asked: ['Which limit: 1 GiB or 2 GiB?'] },
  { key: 'OPS-118', title: 'Fix the failing backup of the reports volume', state: 'Blocked', playbook: 'p7-backup', env: 'prod-eu', created: now - 5 * H, updated: now - 2 * H, spent: 0.27 },
  { key: 'OPS-133', title: 'Add an alert for the queue depth of mailer', state: 'New', playbook: 'p8-alert', env: 'prod-eu', created: now - 6 * M, updated: now - 6 * M },
  { key: 'OPS-121', title: 'Renew the TLS certificate of shop.example.com', state: 'Done', playbook: 'p4-cert', env: 'prod-eu', created: now - 4 * H, updated: now - 2 * H, spent: 0.2, eta: done(31 * M, 25 * M) },
  { key: 'OPS-119', title: 'Clean the old CI caches', state: 'Done', playbook: 'p1-cleanup', env: 'ci', created: now - 7 * H, updated: now - 6 * H, spent: 0.05, eta: done(9 * M, 12 * M) },
  { key: 'OPS-116', title: 'Drain the old node pool', state: 'Failed', playbook: 'p3-scale', env: 'staging', created: now - 9 * H, updated: now - 8 * H, spent: 0.33, eta: done(58 * M, 30 * M) },
  { key: 'OPS-110', title: 'Upgrade the ingress controller', state: 'Done', playbook: 'pb-dependency-bump', env: 'staging', created: now - 3 * D - 2 * H, updated: now - 3 * D, spent: 0.61, eta: done(44 * M, 40 * M) },
  { key: 'OPS-104', title: 'Move the logs bucket to the new region', state: 'Done', playbook: 'p9-storage', env: 'prod-eu', created: now - 6 * D - H, updated: now - 6 * D, spent: 0.9, eta: done(70 * M, 55 * M) },
  { key: 'OPS-98', title: 'Turn on the slow query log of orders', state: 'Done', playbook: 'p6-limits', env: 'prod-us', created: now - 10 * D - H, updated: now - 10 * D, spent: 0.12, eta: done(11 * M, 15 * M) },
  { key: 'OPS-95', title: 'Remove the unused staging databases', state: 'Failed', playbook: 'p1-cleanup', env: 'staging', created: now - 12 * D - H, updated: now - 12 * D, spent: 0.08, eta: done(20 * M, 18 * M) },
].map((t) => ({ workspace: 'acme', ...t }));
const WORK = [
  { id: 31, title: 'Status page for the shop', status: 'running', progress: 'second draft of the incident view', repo: 'acme/status', product: 'site', kind: 'feature', links: [], created: now - 3 * H, updated: now - 2 * M, duration: 3 * H, createdBy: 'mcp:helper' },
  { id: 33, title: 'Release 2.4 of the mobile app', status: 'waiting-ci', progress: 'build 1187 on CI', repo: 'acme/app', product: 'app', kind: 'release', links: [], created: now - 5 * H, updated: now - 12 * M, duration: 5 * H, createdBy: 'mcp:helper' },
  { id: 32, title: 'Release notes for 1.2', status: 'done', progress: 'published', repo: 'acme/site', product: 'site', kind: 'docs', links: [], created: now - 9 * H, updated: now - 4 * H, duration: 5 * H, createdBy: 'mcp:helper' },
  { id: 28, title: 'Dependency audit of the web shop', status: 'done', progress: '14 packages bumped', repo: 'acme/shop', product: 'shop', kind: 'fix', links: [], created: now - 5 * D, updated: now - 4 * D, duration: D, createdBy: 'mcp:helper' },
];
const dec = (id: number, title: string, question: string, x: Record<string, unknown> = {}) => ({ id, title, question, context: '', urgency: 'medium', status: 'open', options: [{ id: 'a', label: 'Yes, go on', description: '', recommended: true }, { id: 'b', label: 'Not now', description: '' }],
  allowText: true, you: true, mayAnswer: [], history: [], tags: [], createdBy: 'mara', created: now - 2 * H, revision: 1, ...x });
const OPEN = [dec(41, 'Pick the maintenance window for the database upgrade', 'Sunday 02:00 or Tuesday 23:00 (UTC)?', { urgency: 'high', created: now - 50 * M }),
  dec(42, 'Keep the old staging cluster for one more week?', 'It costs about $120 a week.', { created: now - 5 * H })];
const DECIDED = [
  dec(38, 'Turn on the cost alerts for every team', 'Alert at 80% of the budget?', { status: 'answered', chosen: 'Yes, go on', answer: { option: 'a' }, answeredBy: 'lee', answeredAt: now - 3 * H }),
  dec(35, 'Retire the old VPN gateway', 'Nobody used it in 30 days.', { status: 'answered', chosen: 'Yes, go on', answer: { option: 'a' }, answeredBy: 'lee', answeredAt: now - 4 * D }),
  dec(33, 'Move the build cache to the new storage', 'Is now a good time?', { status: 'cancelled', cancelledBy: 'oskar', cancelledAt: now - 9 * D, cancelReason: 'done another way' }),
];
const APPROVALS = [
  { task: 'OPS-120', step: 'restart', title: 'Restart the stuck payment worker', tier: 'W1', env: 'prod-eu', since: now - 14 * M, does: 'kubectl rollout restart deploy/payment-worker -n payments', requester: 'mara' },
  { task: 'OPS-127', step: 'rotate', title: 'Rotate the database password of billing', tier: 'W1', env: 'prod-us', since: now - 40 * M, does: 'A new password in the vault, then a rolling restart of billing', requester: 'oskar' },
];
const BLOCKED = [{ task: 'OPS-118', step: 'snapshot', title: 'Fix the failing backup of the reports volume', since: now - 2 * H, cause: 'permission denied', system: 'storage', reason: 'the backup role cannot snapshot the volume', retry: true, fix: 'Give the backup role the snapshot permission on the reports volume, then retry.' }];
const LANES = TASKS.filter((t) => t.updated > now - 20 * H).slice(0, 8).map((t, i) => ({ key: t.key, title: t.title, done: t.state === 'Done' ? t.updated : null, failed: t.state === 'Failed' ? t.updated : null,
  segments: [{ kind: 'queued', from: t.created, to: t.created + 4 * M }, { kind: 'work', from: t.created + 4 * M, to: t.created + 30 * M }, { kind: i % 3 === 0 ? 'you' : 'watch', from: t.created + 30 * M, to: Math.min(now, t.created + 50 * M) },
    { kind: 'work', from: Math.min(now, t.created + 50 * M), to: ['Done', 'Failed'].includes(t.state) ? t.updated : null }] }));
const DAY = { from: now - 24 * H, to: now, since: null, bucketMs: H, buckets: Array.from({ length: 24 }, (_, i) => (i * 7 + 3) % 11 + (i > 14 ? 6 : 0)),
  groups: [{ operator: 'platform', lanes: LANES }], yours: [{ at: now - 3 * H, task: 'OPS-121', text: 'approved renew' }],
  log: TASKS.slice(0, 10).map((t, i) => ({ at: now - i * 37 * M, task: t.key, actor: i % 2 ? 'coordinator' : 'lee', text: i % 2 ? 'step done' : 'step approved' })) };
const DETAIL = (key: string) => {
  const t = TASKS.find((x) => x.key === key) ?? TASKS[2]!;
  return { task: t, spent: t.spent, eta: t.eta, approvals: [], plan: { version: 1, steps: [{ id: 'check', tier: 'R', do: 'read the pod state' }, { id: 'restart', tier: 'W1', do: 'restart the deployment' }, { id: 'verify', tier: 'R', do: 'watch the error rate for 10 minutes' }] },
    steps: [{ step: 'check', state: 'done' }, { step: 'restart', state: 'awaiting-approval' }],
    audit: [{ at: t.created, kind: 'task.created', actor: 'intake' }, { at: t.created + 2 * M, kind: 'triage', actor: 'coordinator' }, { at: t.created + 5 * M, kind: 'plan.created', actor: 'coordinator' }, { at: t.created + 9 * M, kind: 'step.done', actor: 'worker', data: { step: 'check' } }, { at: t.updated, kind: 'approval.requested', actor: 'coordinator', data: { step: 'restart' } }] };
};

async function sample(page: Page) {
  await page.route(/\/api\/tasks(\?view=list)?$/, safeRoute(async (r) => (r.request().method() === 'GET' ? r.fulfill({ json: TASKS }) : r.continue())));
  await page.route(/\/api\/tasks\/[^/?]+$/, safeRoute(async (r) => (r.request().method() === 'GET' ? r.fulfill({ json: DETAIL(decodeURIComponent(r.request().url().split('/').pop()!)) }) : r.continue())));
  await page.route('**/api/work?status=all', safeRoute((r) => r.fulfill({ json: { items: WORK, products: ['site', 'app', 'shop'], counts: { active: 2, running: 1, waiting: 1, done: 2, all: 4 } } })));
  await page.route(/\/api\/work\/\d+$/, safeRoute((r) => { const id = Number(r.request().url().split('/').pop()); const x = WORK.find((y) => y.id === id) ?? WORK[0]!; return r.fulfill({ json: { ...x, history: [{ at: x.created, status: 'running', progress: 'started' }, { at: x.updated, status: x.status, progress: x.progress }] } }); }));
  await page.route('**/api/decisions?*', safeRoute((r) => { const st = new URL(r.request().url()).searchParams.get('status'); const xs = [...OPEN, ...DECIDED].filter((d) => !st || st === 'all' || d.status === st || (st === 'decided' && d.status !== 'open')); return r.fulfill({ json: { decisions: xs, tags: [] } }); }));
  await page.route('**/api/day?*', safeRoute((r) => r.fulfill({ json: DAY })));
  await page.route('**/api/inbox', safeRoute(async (r) => {
    if (r.request().method() !== 'GET') return r.continue();
    const j = await (await r.fetch()).json() as Record<string, unknown>;
    j.approvals = APPROVALS; j.blocked = BLOCKED; j.decisions = OPEN; j.decided = DECIDED.slice(0, 1);
    j.work = { active: WORK.filter((w) => !['done', 'failed'].includes(w.status)), ended: WORK.slice(2, 3) };
    await r.fulfill({ json: j });
  }));
}

describe.runIf(!!PW && !!SHOTS)('Inbox screenshots: Needs you, Jobs, the history in Jobs', () => {
  it('1440 and 390, sample data', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ishots-'));
    const script = join(dir, 'script.json');
    writeFileSync(script, JSON.stringify({ triage: { summary: 'x', playbook: 'p6-terraform-change', environment: 'staging', inputs: [], questions: [], tags: [] } }));
    const common = ['--agents', EXAMPLES, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
    const out: string[] = [];
    await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
    const token = out[0]!.split('\n')[0]!;
    const ac = new AbortController();
    let port = 0;
    await new Promise<void>((r) => { void serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: () => undefined }, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
    const url = `http://127.0.0.1:${port}`;
    const pre = process.env.DOP_SHOT_PREFIX ?? '';
    mkdirSync(SHOTS!, { recursive: true });
    const b = await chromium.launch();
    try {
      const open = async (w: number, hgt: number) => {
        const page = await b.newPage({ viewport: { width: w, height: hgt }, reducedMotion: 'reduce' });
        await sample(page);
        await page.goto(`${url}/`);
        await page.evaluate((t) => { localStorage.clear(); localStorage.setItem('dop-theme', t); }, process.env.DOP_SHOT_THEME || 'light');
        await page.goto(`${url}/#inbox/needs`);
        await page.fill('input[aria-label="API token"]', token);
        await page.click('button:has-text("Sign in")');
        await page.waitForSelector('[data-itab]', { timeout: 20_000 });
        return page;
      };
      const shot = async (page: Page, name: string, hash: string, wait: string, then?: () => Promise<void>) => {
        await page.goto(`${url}/${hash}`);
        await page.waitForSelector(wait, { timeout: 15_000 }).catch(() => undefined);
        if (then) await then();
        await page.waitForTimeout(900);
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(SHOTS!, `${pre}${name}.png`) });
      };
      const page = await open(1440, 900);
      await shot(page, 'needs', '#inbox/needs', '[data-needs-top]');
      await shot(page, 'jobs-wide', '#inbox/tasks', '[data-jobs-list] [data-job-row]');
      if (pre.startsWith('before')) await shot(page, 'history', '#inbox/history', '[data-blk=today]');
      else {
        await shot(page, 'jobs-done-14d', '#inbox/history', '[data-jobs-p="14d"][aria-pressed=true]');
        await shot(page, 'jobs-timeline', '#inbox/tasks?wide&view=timeline&period=7d', '[data-jobs-timeline] [data-day-bars]');
        await page.goto(`${url}/#inbox/tasks?wide`);
        await page.waitForSelector('[data-job-row="OPS-120"] .ntog');
        await page.click('[data-job-row="OPS-120"] .ntog');
        await page.waitForTimeout(400);
        await page.screenshot({ path: join(SHOTS!, `${pre}jobs-row-open.png`) });
      }
      await shot(page, 'job-open', '#inbox/tasks/OPS-120', '[data-job-detail="OPS-120"]');
      await shot(page, 'task-page', '#task/OPS-120', '[data-task-back]');
      await page.close();
      const phone = await open(390, 844);
      await shot(phone, 'phone-jobs', '#inbox/tasks', '[data-jobs-list] [data-job-row]');
      await shot(phone, 'phone-job', '#inbox/tasks/OPS-120', '[data-job-detail="OPS-120"]');
      await shot(phone, 'phone-task-page', '#task/OPS-120', '[data-task-back]');
      await phone.close();
    } finally { await b.close(); ac.abort(); }
  }, 300_000);
});
