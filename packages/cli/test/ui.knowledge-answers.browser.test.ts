/**
 * Knowledge from answers in a real browser (SPEC §5.6.15): a job in Clarifying, the person sends the answer in the job's
 * chat; dop reads it for facts that last and the chat shows "Saved as knowledge: 2 facts · Undo" with each fact on the
 * service, "from your answer on PLAT-7", and the one-off that stayed on the task; Undo archives them. A real serve with
 * a scripted model, sample data. DOP_SHOTS=<dir> writes the previews. Runs only with DOP_PLAYWRIGHT=<playwright-core>.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
type Browser = import('playwright-core').Browser;
const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;

const ANSWER = 'Disk cleanups on the build host run only on weekdays after 18:00; platform-lead approves them. For this ticket prune images older than 7 days.';
const FACTS = [
  { text: 'Disk cleanups on the build host run only on weekdays after 18:00.', durable: true, evidence: ['A1'] },
  { text: 'platform-lead approves disk cleanups on the build host.', durable: true, evidence: ['A1'] },
  { text: 'Prune images older than 7 days for this ticket.', durable: false, evidence: ['A1'] },
];

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-afacts-ui-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'platform')}spec: { level: team, title: Platform, parent: acme-co }`,
    `${H('Service', 'build')}spec: { title: Build host, team: platform, match: { projects: [PLAT] } }`,
  ].join('\n---\n'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { summary: 'disk', playbook: 'p6-terraform-change', environment: 'staging', inputs: [{ name: 'repo', value: 'acme/infra' }], questions: ['When may the cleanup run, and who approves it?', 'How old may the images be that go?'], tags: [] }, answerFacts: FACTS, costUsd: 0.0012 }));
  const common = ['--agents', agents, '--data', join(dir, 'data'), '--ws', 'acme', '--model', `scripted:${script}`];
  const quiet = { out: () => undefined, err: () => undefined };
  const out: string[] = [];
  await run(['api', 'token', 'add', 'lee', '--roles', 'platform-lead', ...common], { out: (s) => out.push(s), err: () => undefined });
  const token = out[0]!.split('\n')[0]!;
  await run(['task', 'new', 'PLAT-7', 'Find what fills the disk and add runbook_url', ...common], quiet);
  process.env.DOP_TWO_PERSON = 'false';
  const ac = new AbortController();
  let port = 0;
  let done!: Promise<number>;
  await new Promise<void>((r) => { done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--store-key', join(dir, 'k'), ...common], quiet, { signal: ac.signal, onListen: (p) => { port = p; r(); } }); });
  delete process.env.DOP_TWO_PERSON;
  const facts = () => { const s = openProfileState(join(dir, 'data'), 'acme'); try { return s.knowledge('acme').listFacts({ nodes: ['service:build'] }); } finally { s.close(); } };
  return { url: `http://127.0.0.1:${port}`, token, facts, stop: async () => { ac.abort(); await done; } };
}

describe.skipIf(!PW)('knowledge from answers', () => {
  let b: Browser;
  let w: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    b = await chromium.launch();
    w = await world();
  }, 90_000);
  afterAll(async () => { await b?.close(); await w?.stop(); });

  it('the answer in the job\'s chat → "Saved as knowledge: 2 facts · Undo" on the service; Undo archives them', async () => {
    const errors: string[] = [];
    const page = await b.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${w.url}/`);
    await page.evaluate(() => { localStorage.setItem('dop-theme', 'dark'); localStorage.setItem('dop-jobs-fold', '1'); });
    await page.fill('input[aria-label="API token"]', w.token);
    await page.click('button:has-text("Sign in")');
    await page.waitForSelector('[data-profile-switcher] .psw-btn', { state: 'attached', timeout: 20_000 });
    await page.goto(`${w.url}/#task/PLAT-7`);
    await page.waitForSelector('[data-chatpanel] [data-asked-answer="PLAT-7"]');
    await page.fill('[data-chatpanel] [data-asked-answer="PLAT-7"]', ANSWER);
    await page.click('[data-chatpanel] [data-asked-send="PLAT-7"]');
    const note = '[data-chatpanel] [data-answer-facts-note="PLAT-7"] [data-answer-facts][data-status=done]';
    await page.waitForSelector(note, { timeout: 20_000 });
    const text = (await page.textContent(note))!.replace(/\s+/g, ' ');
    expect(text).toContain('Saved as knowledge: 2 facts · Undo · 1 detail stayed on this task only');
    expect(text).toContain('Disk cleanups on the build host run only on weekdays after 18:00. · on Build host · from your answer on PLAT-7');
    const kept = w.facts();
    expect(kept.map((f) => [f.status, f.by, f.source.note]).sort()).toEqual([['confirmed', 'lee', 'answer:PLAT-7'], ['confirmed', 'lee', 'answer:PLAT-7']]);
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.locator(note).scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: join(SHOTS, '2-answer-facts-1440.png') }); }
    await page.click(`${note} [data-answer-facts-undo]`);
    await page.waitForFunction(() => /Undone: 2 facts archived/.test(document.querySelector('[data-chatpanel] [data-answer-facts-note="PLAT-7"] [data-answer-facts]')?.textContent ?? ''));
    expect(w.facts().map((f) => f.status)).toEqual(['retired', 'retired']);
    expect(errors).toEqual([]);
    await page.close();
  }, 120_000);
});
