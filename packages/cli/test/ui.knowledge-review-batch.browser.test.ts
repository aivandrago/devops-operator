/**
 * Knowledge → To review, by import, in a real browser (owner 2026-12-31): a zip of documents is imported with its facts;
 * To review shows them as one group with the file, date and count, and "Confirm all N from <file>". One dialog gives the
 * count, how many look risky, what is held (a secret-like fact) and what waits in Clean-up (a conflict); one request
 * confirms the rest, the held one stays listed; Undo takes them all back. An API token gets 403.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> keeps screenshots (Haze, 1440).
 * DOP_BEFORE=1 stops after the first picture (the same page on a build without the feature).
 */
import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp, zip } from '@devops-operator/core';
import { openProfileState } from '@devops-operator/state';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const BEFORE = process.env.DOP_BEFORE === '1';
type Page = import('playwright-core').Page;
const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); };
const GHP = `ghp\x5f${'A1b2C3d4'.repeat(5)}`;
const FACTS = [
  'Billing deploys go through Argo CD from the main branch.',
  'Deploy windows are Tuesdays and Thursdays.',
  'The billing database is Postgres 16 on db-1.',
  'Billing runs 3 replicas in production.',
  'Alerts of billing go to the payments on-call rota.',
  'Backups of the billing database run nightly at 02:00.',
];
const SECRET = `The old bastion token was ${GHP} and it is revoked.`;
const KB = `# DevOps KB & handoff\n\nWhat the next person needs.\n\n## Deploys\n\n${FACTS.slice(0, 2).join('\n')}\n\n## Runtime\n\n${FACTS.slice(2).join('\n')}\n\n## Access\n\n${SECRET}\n`;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-krb-'));
  const agents = join(dir, 'agents');
  cpSync(EXAMPLES, agents, { recursive: true });
  const H = (kind: string, name: string) => `apiVersion: dop.hypersurgery.dev/v1alpha1\nkind: ${kind}\nmetadata: { name: ${name}, workspace: acme }\n`;
  writeFileSync(join(agents, 'knowledge.yaml'), [
    `${H('OrgUnit', 'acme-co')}spec: { level: company, title: Acme }`,
    `${H('OrgUnit', 'payments')}spec: { level: team, title: Payments, parent: acme-co }`,
    `${H('Service', 'billing')}spec: { title: Billing API, team: payments }`,
  ].join('\n---\n'));
  const script = join(dir, 'script.json');
  writeFileSync(script, JSON.stringify({ triage: { kind: 'task', title: 'x', summary: 'x' }, sourceFacts: [...FACTS, SECRET].map((t) => ({ text: t, quote: t })), costUsd: 0.004 }));
  const common = ['--agents', agents, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  const secret = /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!;
  const tok: string[] = [];
  await run(['api', 'token', 'add', 'bot', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => tok.push(s), err: () => undefined });
  const token = tok.join('\n').split('\n')[0]!;
  const ac = new AbortController();
  let done!: Promise<number>;
  const errs: string[] = [];
  const port = await new Promise<number>((r, j) => {
    done = serve(['--listen', '127.0.0.1:0', '--every', '50m', '--model', `scripted:${script}`, '--store-key', join(dir, 'k'), '--ws', 'acme', ...common], { out: () => undefined, err: (s) => errs.push(s) }, { signal: ac.signal, onListen: r });
    void done.then((c) => j(new Error(`serve ended (${c}): ${errs.join('\n')}`)));
  });
  let last = -Infinity;
  const code = () => { const now = stepAt(Date.now()); last = Math.max(now - 1, last + 1); if (last > now + 1) throw new Error('no fresh code in this step'); return totp(secret, last); };
  return { dir, data: join(dir, 'data'), token, url: `http://127.0.0.1:${port}`, code, stop: async () => { ac.abort(); await done; } };
}
const statusOf = (data: string, ids: number[]) => { const st = openProfileState(data, 'acme'); try { return ids.map((id) => st.knowledge('acme').getFact(id)!.status); } finally { st.close(); } };

describe.runIf(!!PW)('knowledge review by import in the browser', () => {
  it('an import is one group; Confirm all from the file confirms all but the held and the conflicting; Undo restores them; a token gets 403', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(60_000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${w.url}/`);
      await page.evaluate(() => { localStorage.setItem('dop-theme', 'haze'); });
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);

      // the owner's case: a zip of documents, imported with the facts the model found
      const file = zip([{ path: 'DevOps KB & handoff.md', text: KB }]).toString('base64');
      const imp = await ctx.request.post(`${w.url}/api/knowledge/import`, { data: { name: 'DevOps KB & handoff.zip', file, mode: 'facts' }, headers: { 'X-DOP': '1' } });
      expect(imp.status()).toBe(200);
      const batch = (await imp.json()).batch as { id: string; facts: { id: number }[] };
      expect(batch.id).toBe('I1');
      expect(batch.facts).toHaveLength(FACTS.length + 1);
      const ids = batch.facts.map((f) => f.id);
      const desk = async () => (await (await ctx.request.get(`${w.url}/api/knowledge/desk`)).json()) as { total: number; items: { id: string; text: string; group: string; stamp: string; hold: { kind: string } | null }[] };
      let v = await desk();
      const idOf = (t: string) => ids.find((id) => v.items.some((x) => x.id === `F${id}` && x.text === t)) ?? 0;
      const replicas = idOf(FACTS[3]!);
      expect(replicas).toBeGreaterThan(0);
      // another proposal replaces one of them: a conflict, in Clean-up
      const st = openProfileState(w.data, 'acme');
      st.knowledge('acme').addFact({ node: 'service:billing', text: 'Billing runs 5 replicas in production.', status: 'proposed', replaces: replicas, source: { kind: 'agent', by: 'core' } } as never);
      st.close();
      // the server reads the list again (its views are kept a moment)
      for (let i = 0; i < 50 && !(await desk()).items.some((x) => x.group === 'cleanup' && x.id.includes(`F${replicas}`)); i++) await new Promise((r) => setTimeout(r, 200));

      await page.goto(`${w.url}/#knowledge/review`);
      await page.waitForSelector('[data-desk-total]');
      await shot(page, `review-batch-list-1440-haze-${BEFORE ? 'before' : 'after'}`);
      if (BEFORE) return;

      // one group for the import: its file, date and count; one Confirm all for the rest
      v = await desk();
      const group = v.items.filter((x) => x.group === 'import:I1');
      expect(group).toHaveLength(FACTS.length);
      expect(v.items.some((x) => x.group === 'cleanup' && x.id.includes(`F${replicas}`))).toBe(true);
      const g = page.locator('[data-desk-import=I1]');
      expect(await g.locator('.kd-gt b').textContent()).toBe('Import I1 · DevOps KB & handoff.zip');
      const meta = await g.locator('[data-desk-group-meta]').textContent();
      expect(meta).toContain(`${FACTS.length} facts to review`);
      expect(meta).toContain('imported ');
      expect(meta).toContain('1 held');
      expect(meta).toContain('1 in Clean-up');
      const n = FACTS.length - 1;
      expect(await g.locator('[data-desk-import-confirm]').textContent()).toBe(`Confirm all ${n} from DevOps KB & handoff.zip`);
      expect(await g.locator('[data-desk-held=secret]').count()).toBe(1);
      expect(await page.getAttribute('[data-desk-confirm-all]', 'data-desk-confirm-all')).toBe(String(n));
      expect(await page.textContent('[data-desk-confirm-all]')).toBe(`Confirm all on this page (${n})`);

      // an API token never confirms (nor does it answer one)
      const asToken = await fetch(`${w.url}/api/knowledge/quick/confirm-all`, { method: 'POST', headers: { Authorization: `Bearer ${w.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ items: group.map((x) => ({ id: x.id, stamp: x.stamp })), import: 'I1' }) });
      expect(asToken.status).toBe(403);
      expect(statusOf(w.data, ids).filter((s) => s === 'confirmed')).toHaveLength(0);

      // the dialog: the count, the risky ones, the held one, the one in Clean-up
      await g.locator('[data-desk-import-confirm]').click();
      await page.waitForSelector('[data-desk-confirm-dialog="import:I1"]');
      expect(await page.textContent('#kdcttl')).toBe(`Confirm all ${n} from DevOps KB & handoff.zip?`);
      expect(await page.textContent('[data-desk-confirm-sum]')).toBe(`${n} facts become confirmed as your answer, in one go.`);
      // on the company node (a node's reach) is not risky by itself
      expect(await page.textContent('[data-desk-confirm-risky]')).toBe('None of them looks risky.');
      expect(await page.textContent('[data-desk-confirm-held]')).toContain('1 fact held back and left in the list (1 looks like a secret)');
      expect(await page.textContent('[data-desk-confirm-cleanup]')).toContain('1 more waits in Clean-up');
      await shot(page, 'review-batch-dialog-1440-haze-after');
      await page.click('[data-desk-confirm-go]');
      await page.waitForSelector(`[data-desk-confirmed="${n}"]`);
      await page.waitForFunction(() => !document.querySelector('[data-desk-import-confirm]'));
      // all of them confirmed in one request, but the secret-like one and the one in conflict: they stay listed
      const secretId = Number(group.find((x) => x.hold && x.hold.kind === 'secret')!.id.slice(1));
      const rest = ids.filter((id) => id !== replicas && id !== secretId);
      expect(statusOf(w.data, rest).every((s) => s === 'confirmed')).toBe(true);
      expect(statusOf(w.data, [secretId, replicas])).toEqual(['proposed', 'proposed']);
      expect(await page.locator('[data-desk-import=I1] [data-desk-held=secret]').count()).toBe(1);
      expect(await page.locator('[data-desk-group=cleanup]').count()).toBe(1);
      await shot(page, 'review-batch-confirmed-1440-haze-after');

      // Undo takes them all back: they wait again, the group as it was
      await page.click('[data-desk-confirm-undo]');
      await page.waitForSelector(`[data-desk-import-confirm="I1"]`);
      expect(statusOf(w.data, rest).every((s) => s === 'proposed')).toBe(true);
      expect(await page.textContent('[data-desk-import-confirm]')).toBe(`Confirm all ${n} from DevOps KB & handoff.zip`);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await w.stop();
    }
  }, 180_000);
});
