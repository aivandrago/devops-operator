/**
 * Why this playbook (owner 2026-12-29), in a real browser: the task page's "Playbook: p0-unknown · agent task-default —
 * <why>" under the title, the fold "Other playbooks offered (N)" with each one's agent and why it was not picked, and
 * Change playbook while no change step has started (a prod task waits for the approval of its first W0 step).
 * A real serve with a scripted model. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also
 * writes the previews (Haze, 1440 and 390).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS ? join(process.env.DOP_SHOTS, 'dop-triage-why') : undefined;
type Page = import('playwright-core').Page;
type Browser = import('playwright-core').Browser;
const WHY = 'The ticket asks a question no other playbook covers, so dop reads first and asks before it changes anything.';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-why-ui-'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'q', playbook: 'p0-unknown', why: WHY, environment: 'prod', inputs: [], questions: [], tags: [] } }));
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
  const waiting = async (title: string) => {
    const t = await call('POST', '/api/tasks', { title });
    for (let i = 0; i < 80 && (await call('GET', `/api/tasks/${t.task as string}`) as { task: { state: string } }).task.state !== 'AwaitingApproval'; i++) await new Promise((r) => setTimeout(r, 100));
    return t.task as string;
  };
  const a = await waiting('Which of our nightly exports still write to the old bucket?');
  const b = await waiting('Is the staging certificate renewed by itself?');
  return { url, token, a, b, call, stop: async () => { ac.abort(); await done; } };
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

describe.skipIf(!PW)('why this playbook, on the task page', () => {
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
    page.on('dialog', (d) => { void d.accept(); });
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
    await signIn(page, w.url, w.token);
    return page;
  };

  it('the API: triage with the playbook, its agent, why, the others offered and Change playbook', async () => {
    const v = await w.call('GET', `/api/tasks/${w.a}`) as { task: { state: string }; triage: { playbook: string; agent: string; why: string; offered: { name: string; agent: string | null }[]; leftOut: unknown[]; change: { playbooks: { name: string }[] } | null } };
    expect(v.task.state).toBe('AwaitingApproval');
    expect(v.triage).toMatchObject({ playbook: 'p0-unknown', agent: 'task-default', why: WHY });
    expect(v.triage.offered.map((o) => o.name)).toEqual(expect.arrayContaining(['p0-unknown', 'p1-access', 'p5-red-ci']));
    expect(v.triage.change!.playbooks.map((p) => p.name)).not.toContain('p0-unknown');
  });

  it('the line under the title, the fold of the others with their agents and why not', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.a)}`);
    await page.waitForSelector('[data-triage-why="p0-unknown"]');
    expect(await page.textContent('[data-triage-why]')).toBe(`Playbook: p0-unknown · agent task-default — ${WHY}`);
    expect(await page.getAttribute('[data-triage-why] a', 'href')).toBe('#settings/ai/agents/task-default?recipe=p0-unknown');
    const fold = '[data-triage-others]';
    const n = Number(await page.getAttribute(fold, 'data-triage-others'));
    expect(n).toBeGreaterThan(2);
    expect(await page.textContent(`${fold} > summary`)).toBe(`Other playbooks offered (${n})`);
    expect(await page.isVisible('[data-triage-other="p1-access"]')).toBe(false);
    await page.click(`${fold} > summary`);
    expect(await page.locator('[data-triage-other]').count()).toBe(n);
    expect(await page.textContent('[data-triage-other="p1-access"]')).toMatch(/^p1-access Access request.* · agent task-default — offered, not picked: p0-unknown fitted the ticket better$/);
    expect(await page.getAttribute('[data-triage-other="p5-red-ci"]', 'data-triage-kind')).toBe('not-picked');
    if (await page.locator('[data-triage-other="investigate"]').count()) expect(await page.textContent('[data-triage-other="investigate"]')).toContain('built-in fallback');
    expect(await page.isDisabled('[data-triage-change]')).toBe(true);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-why-1440.png'), fullPage: false });
    expect(errors).toEqual([]);
    await page.close();
  });

  it('Change playbook: pick another; the task is planned again with it and the line says who picked it', async () => {
    const page = await fresh();
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.b)}`);
    await page.waitForSelector('[data-triage-others]');
    await page.click('[data-triage-others] > summary');
    await page.click('[data-triage-change-list] .dd-btn');
    await page.waitForSelector('.dd-pop [role=option]');
    await page.click('.dd-pop [role=option]:has-text("· p6-terraform-change ·")');
    expect(await page.isDisabled('[data-triage-change]')).toBe(false);
    await page.click('[data-triage-change]');
    await page.waitForSelector('[data-triage-why="p6-terraform-change"]', { timeout: 15_000 });
    expect(await page.getAttribute('[data-triage-why]', 'data-triage-by')).toBe('person');
    expect(await page.textContent('[data-triage-why]')).toBe('Playbook: p6-terraform-change · agent terraform-specialist — picked by lee');
    const v = await w.call('GET', `/api/tasks/${w.b}`) as { task: { playbook: string } };
    expect(v.task.playbook).toBe('p6-terraform-change');
    expect(errors).toEqual([]);
    await page.close();
  });

  it('the phone at 390: the line and the open fold fit, nothing scrolls sideways', async () => {
    const page = await fresh(390, 844);
    await page.goto(`${w.url}/#task/${encodeURIComponent(w.a)}`);
    await page.waitForSelector('[data-triage-others]');
    await page.click('[data-triage-others] > summary');
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    if (SHOTS) await page.screenshot({ path: join(SHOTS, 'task-why-390.png'), fullPage: true });
    expect(errors).toEqual([]);
    await page.close();
  });
});
