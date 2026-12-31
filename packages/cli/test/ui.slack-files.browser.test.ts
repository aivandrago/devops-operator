/**
 * Files of a task's Slack thread on its page (docs/settings.md "Files in the thread"): items of the task's timeline
 * with the ticket's, each with its source (Jira, Slack); a Slack picture shown, a snippet's text in place, a file deleted in Slack
 * struck through, one without access with its reason and the link to it in Slack.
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
  const dir = mkdtempSync(join(tmpdir(), 'dop-ui-slack-files-'));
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
  description: 'After deploy **812** the `api` pods crash.',
  attachments: [
    { id: '10001', source: 'jira', name: 'error.png', mime: 'image/png', size: 2048, stored: true, author: 'Bob' },
    { id: 'F0SHOT0001', source: 'slack', name: 'grafana-latency.png', mime: 'image/png', size: 182_000, stored: true, author: 'U01ANNA', created: now - 1_800_000, channel: 'C1', ts: '1.2', thread: '1.1', link: 'https://acme.slack.com/files/U01ANNA/F0SHOT0001' },
    { id: 'F0SNIP0001', source: 'slack', name: 'api-crash.log', mime: 'text/plain', size: 900, stored: true, author: 'U02EVE', created: now - 900_000, channel: 'C1', ts: '1.3', thread: '1.1', link: 'https://acme.slack.com/files/U02EVE/F0SNIP0001',
      text: '2026-12-30T10:41:07Z ERROR migration 0042: lock timeout on orders\n2026-12-30T10:41:07Z FATAL api exiting (code 1)\n2026-12-30T10:41:09Z INFO restart 4/5' },
    { id: 'F0GONE0001', source: 'slack', name: 'old-values.yaml', mime: 'text/yaml', size: 400, stored: false, deleted: true, why: 'deleted in Slack', author: 'U02EVE', channel: 'C1', ts: '1.4', thread: '1.1' },
    { id: 'F0DENY0001', source: 'slack', name: 'heap.png', mime: 'image/png', size: 0, stored: false, retry: true, why: 'no access (needs files:read)', author: 'U01ANNA', channel: 'C1', ts: '1.5', thread: '1.1', link: 'https://acme.slack.com/files/U01ANNA/F0DENY0001' },
  ],
};

describe.runIf(!!PW)('Slack files on a task page', () => {
  it('the files in the timeline with the source of each; picture, snippet text, deleted, no access', async () => {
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
        await r.fulfill({ json: { ...j, ticket: TICKET, comments: [] } });
      }));
      // the files are items of the task's timeline (task-timeline.ts), each with its source
      const items = TICKET.attachments.map((f, i) => ({ id: `a${10 + i}`, at: now - 3_600_000 + i, source: f.source, kind: 'file', who: f.author, title: 'added a file', file: f }));
      await page.route('**/api/tasks/PLAT-7/timeline*', safeRoute(async (r) => {
        await r.fulfill({ json: { task: 'PLAT-7', order: 'asc', items, more: 0, cursor: null, total: 5, all: 5, sources: { jira: 1, slack: 4 }, kinds: { file: 5 } } });
      }));
      const asked: string[] = [];
      await page.route('**/api/tasks/PLAT-7/attachments/*', safeRoute(async (r) => { asked.push(new URL(r.request().url()).pathname.split('/').pop()!); await r.fulfill({ status: 200, contentType: 'image/png', body: pic }); }));
      await page.goto(`${w.url}/#task/PLAT-7`);
      await page.waitForSelector('[data-timeline] [data-ticket-attachment]');
      expect(await page.getAttribute('[data-tl-chip="kind:file"]', 'data-n')).toBe('5');
      const files = page.locator('[data-timeline]');
      expect(await files.locator('[data-ticket-attachment]').evaluateAll((l) => l.map((x) => [x.getAttribute('data-ticket-attachment'), x.getAttribute('data-file-source')]))).toEqual([
        ['10001', 'jira'], ['F0SHOT0001', 'slack'], ['F0SNIP0001', 'slack'], ['F0GONE0001', 'slack'], ['F0DENY0001', 'slack']]);
      expect(await files.locator('[data-tl-item]:has([data-ticket-attachment="10001"]) .tl-src').textContent()).toBe('Jira');
      expect(await files.locator('[data-tl-item]:has([data-ticket-attachment="F0SHOT0001"]) .tl-src').textContent()).toBe('Slack');
      // the Slack picture: a thumbnail from dop's own address, and the link to it in Slack
      await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-ticket-attachment="F0SHOT0001"] img'); return !!i && i.complete && i.naturalWidth > 0; });
      expect(await files.locator('[data-ticket-attachment="F0SHOT0001"] a[download="grafana-latency.png"]').getAttribute('href')).toMatch(/\/api\/tasks\/PLAT-7\/attachments\/F0SHOT0001$/);
      expect(await files.locator('[data-ticket-attachment="F0SHOT0001"] a[href="https://acme.slack.com/files/U01ANNA/F0SHOT0001"]').getAttribute('rel')).toContain('noopener');
      // the snippet: its text in place, as text
      expect(await files.locator('[data-file-text="F0SNIP0001"]').textContent()).toContain('lock timeout on orders');
      expect(await files.locator('[data-file-text="F0SNIP0001"] *').count()).toBe(0);
      // deleted in Slack: struck through, no link, no picture
      const gone = files.locator('[data-ticket-attachment="F0GONE0001"]');
      expect(await gone.getAttribute('data-file-deleted')).toBe('');
      expect(await gone.locator('s').textContent()).toBe('old-values.yaml');
      expect(await gone.locator('[data-file-gone]').textContent()).toBe('deleted in Slack');
      expect(await gone.locator('a').count()).toBe(0);
      // no access: the reason and the link to it in Slack, nothing fetched
      const deny = files.locator('[data-ticket-attachment="F0DENY0001"]');
      expect(await deny.locator('[data-ticket-skipped]').textContent()).toContain('not kept: no access (needs files:read)');
      expect(await deny.locator('a[href="https://acme.slack.com/files/U01ANNA/F0DENY0001"]').textContent()).toBe('open it in Slack');
      expect(asked).not.toContain('F0DENY0001');
      expect(asked).not.toContain('F0GONE0001');
      if (SHOTS) {
        await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
        for (const [width, height] of [[1440, 900], [390, 844]] as const) {
          await page.setViewportSize({ width, height });
          await page.reload();
          await page.waitForFunction(() => { const i = document.querySelector<HTMLImageElement>('[data-ticket-attachment="F0SHOT0001"] img'); return !!i && i.complete && i.naturalWidth > 0; });
          await page.evaluate(() => { document.querySelector('[data-tl-file]')?.scrollIntoView(); document.getElementById('toast')?.classList.remove('on'); });
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(SHOTS, `slack-files-${width}-haze.png`) });
        }
      }
      expect(errors).toEqual([]);
    } finally { await b.close(); await w.stop(); }
  }, 180_000);
});
