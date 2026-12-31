/**
 * The ticket on a task page (docs/jira.md "The whole ticket"): the description and comments as written in Jira
 * (Markdown: headings, lists, code, tables, links), a picture of the ticket shown in place and as an item of the task's
 * timeline, another file as a download link, one dop did not keep with its reason and the ticket's link.
 * Runs only with DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> also writes Haze at 1440 and 390.
 */
import { cpSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { safeRoute } from './route-safe.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-jira-'));
  const res = join(dir, 'res');
  cpSync(EXAMPLES, res, { recursive: true });
  const common = ['--agents', res, '--data', join(dir, 'data')];
  const out: string[] = [];
  await run(['api', 'user', 'add', 'anna', '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
  await run(['task', 'new', 'PLAT-7', 'The api is down after the deploy', ...common, '--ws', 'acme', '--store-key', join(dir, 'k'), '--model', 'none', '--queue'], { out: () => undefined, err: () => undefined });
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

/** A 240×120 PNG: a red bar on grey (a "screenshot of the error"). */
function png(): Buffer {
  const w = 240, hgt = 120;
  const crc = (b: Buffer) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (type: string, data: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(hgt, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.alloc((w * 3 + 1) * hgt);
  for (let y = 0; y < hgt; y++) for (let x = 0; x < w; x++) { const o = y * (w * 3 + 1) + 1 + x * 3; const red = y > 40 && y < 80; rows[o] = red ? 200 : 225; rows[o + 1] = red ? 40 : 228; rows[o + 2] = red ? 40 : 232; }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const now = Date.now();
const TICKET = {
  summary: 'The api is down after the deploy', status: 'In Progress', url: 'https://acme.atlassian.net/browse/PLAT-7',
  description: '## What happened\n\nAfter deploy **812** the `api` pods crash. See the [run](https://ci.example.com/run/812).\n\n- api-1 restarts\n- api-2 restarts\n\n```bash\nkubectl -n prod logs deploy/api --previous\n```\n\n| pod | state |\n| --- | --- |\n| api-1 | CrashLoopBackOff |\n\n![error.png](attachment:10001)',
  attachments: [
    { id: '10001', name: 'error.png', mime: 'image/png', size: 2048, stored: true, author: 'Bob' },
    { id: '10002', name: 'api.log', mime: 'text/plain', size: 41_000, stored: true, author: 'Eve' },
    { id: '10003', name: 'heap.hprof', mime: 'application/octet-stream', size: 480 * 1048576, stored: false, why: 'larger than 10 MB (480 MB): open it in the ticket', author: 'Eve' },
  ],
};
const COMMENTS = [
  { id: '1', version: '1', author: 'Bob', at: now - 3_600_000, text: 'it fails on the migration', markdown: 'It fails on the **migration**:\n\n```\nERROR: lock timeout on orders\n```' },
  { id: '2', version: '2', author: 'Eve', at: now - 600_000, text: 'plain only' },
];

describe.runIf(!!PW)('the ticket on a task page', () => {
  it('rich description and comments, the picture shown, the files listed with a download link and a reason', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const w = await world();
    const b = await chromium.launch();
    const errors: string[] = [];
    const pic = png();
    try {
      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      expect((await ctx.request.post(`${w.url}/api/session`, { data: { name: 'anna', code: w.code() } })).status()).toBe(200);
      await page.route('**/api/tasks/PLAT-7', safeRoute(async (r) => {
        if (r.request().method() !== 'GET') return r.continue();
        const j = await (await r.fetch()).json() as Record<string, unknown>;
        await r.fulfill({ json: { ...j, ticket: TICKET, comments: COMMENTS } });
      }));
      // the comments and files are items of the task's timeline (task-timeline.ts)
      const items = [
        ...COMMENTS.map((c) => ({ id: `a${c.id}`, at: c.at, source: 'jira', kind: 'comment', who: c.author, title: 'commented', text: c.text, ...(c.markdown ? { markdown: c.markdown } : {}), comment: c.id })),
        ...TICKET.attachments.map((f, i) => ({ id: `a${10 + i}`, at: now - 1_800_000 + i, source: 'jira', kind: 'file', who: f.author, title: 'added a file', file: f })),
      ].sort((a, b) => a.at - b.at);
      await page.route('**/api/tasks/PLAT-7/timeline*', safeRoute(async (r) => {
        await r.fulfill({ json: { task: 'PLAT-7', order: 'asc', items, more: 0, cursor: null, total: items.length, all: items.length, sources: { jira: items.length }, kinds: { comment: 2, file: 3 } } });
      }));
      const asked: string[] = [];
      await page.route('**/api/tasks/PLAT-7/attachments/*', safeRoute(async (r) => { asked.push(new URL(r.request().url()).pathname.split('/').pop()!); await r.fulfill({ status: 200, contentType: 'image/png', body: pic }); }));
      await page.goto(`${w.url}/#task/PLAT-7`);
      await page.waitForSelector('[data-ticket-desc]');
      // the description: a heading, a list, code, a table, a link that opens apart, the picture in place
      const desc = page.locator('[data-ticket-desc]');
      expect(await desc.locator('b', { hasText: 'What happened' }).count()).toBe(1);
      expect(await desc.locator('li').allTextContents()).toEqual(['api-1 restarts', 'api-2 restarts']);
      expect(await desc.locator('pre').textContent()).toContain('kubectl -n prod logs deploy/api --previous');
      expect(await desc.locator('table td').allTextContents()).toEqual(['api-1', 'CrashLoopBackOff']);
      expect(await desc.locator('a[href="https://ci.example.com/run/812"]').getAttribute('rel')).toContain('noopener');
      const img = desc.locator('[data-ticket-pic="10001"] img');
      await img.waitFor();
      await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-ticket-pic="10001"] img'); return !!i && i.complete && i.naturalWidth > 0; });
      expect(await img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(240);
      // comments: the Markdown one with its code, the plain one as text
      expect(await page.locator('[data-comment]').count()).toBe(2);
      expect(await page.locator('[data-comment-rich] pre').textContent()).toBe('ERROR: lock timeout on orders');
      expect(await page.locator('[data-comment]').nth(1).textContent()).toContain('plain only');
      // files (items of the timeline): the picture with a thumbnail, the log a download, the heap dump not kept with its
      // reason and the ticket
      const files = page.locator('[data-timeline]');
      expect(await files.locator('[data-ticket-attachment="10001"] img').count()).toBe(1);
      expect(await files.locator('[data-ticket-attachment="10002"] a[download="api.log"]').getAttribute('href')).toMatch(/\/api\/tasks\/PLAT-7\/attachments\/10002$/);
      expect(await files.locator('[data-ticket-attachment="10003"] [data-ticket-skipped]').textContent()).toContain('larger than 10 MB (480 MB)');
      expect(await files.locator('[data-ticket-attachment="10003"] a[href="https://acme.atlassian.net/browse/PLAT-7"]').count()).toBe(1);
      expect(await files.locator('[data-ticket-attachment="10003"] a[download]').count()).toBe(0);
      expect(asked).not.toContain('10003');
      if (SHOTS) {
        await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          await page.reload();
          await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-ticket-pic="10001"] img'); return !!i && i.complete && i.naturalWidth > 0; });
          await page.evaluate(() => { document.querySelector('[data-sec="ticket"]')?.scrollIntoView(); document.getElementById('toast')?.classList.remove('on'); });
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(SHOTS, `jira-ticket-${width}-haze.png`) });
          await page.locator('[data-ticket-attachment="10001"]').scrollIntoViewIfNeeded();
          await page.screenshot({ path: join(SHOTS, `jira-ticket-files-${width}-haze.png`) });
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
