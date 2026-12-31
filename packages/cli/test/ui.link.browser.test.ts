/**
 * dop link in the dashboard (SPEC §9.1.9): Connections → My sign-ins has one line for the person's own laptop link,
 * "linked: <laptop>, N credentials, online/offline", the names it offers, and how to start one. Runs only with
 * DOP_PLAYWRIGHT=<path to playwright-core>; DOP_SHOTS=<dir> writes the screenshots.
 */
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, LinkHub, Operator, ScriptedModel, linkCanonical } from '@devops-operator/core';
import { memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

describe.skipIf(!PW)('dop link: the line in My sign-ins', () => {
  it('not linked, then online with its names, then offline after Ctrl+C', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-link-'));
    const store = memState() as unknown as StateStore;
    const cat = loadCatalogue(EXAMPLES);
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann');
    const links = new LinkHub({ workspace: 'acme', audit: (actor, kind, data) => store.audit({ actor, kind, data }) });
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({}), workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, links, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(30_000);
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/`);
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]');
      await page.goto(`${base}/#connections/mine`);
      await page.waitForSelector('[data-link=none]');
      expect(await page.textContent('[data-link=none] [data-link-state]')).toBe('not linked');
      expect(await page.textContent('[data-link=none]')).toContain('dop link');

      // ann's laptop links (as dop link does: hello with a session key)
      const kp = generateKeyPairSync('ed25519');
      const raw = kp.publicKey.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
      const h = links.hello({ person: 'ann', session: 's1', device: 'ann-mac' }, { laptop: 'ann@air', sessionKey: raw, credentials: [{ id: 'kubectl:staging', tool: 'kubectl', name: 'staging' }, { id: 'aws:dev', tool: 'aws', name: 'dev' }] });
      await page.reload();
      await page.waitForSelector('[data-link=online]');
      expect(await page.textContent('[data-link-line]')).toBe('linked: ann@air, 2 credentials, online');
      expect(await page.textContent('[data-link-creds]')).toBe('Offers: kubectl:staging, aws:dev');
      if (SHOTS) await page.locator('[data-link]').screenshot({ path: join(SHOTS, 'link-online-1440.png') });

      // Ctrl+C on the laptop: bye
      const at = String(Date.now()), nonce = randomBytes(16).toString('base64url'), body = '{"why":"Ctrl+C"}';
      const l = links.verify('bye', { person: 'ann', session: 's1' }, { 'x-dl-link': h.link, 'x-dl-time': at, 'x-dl-nonce': nonce, 'x-dl-sig': sign(null, linkCanonical('POST', 'bye', at, nonce, body), kp.privateKey).toString('base64url') }, Buffer.from(body));
      links.bye(l, { why: 'Ctrl+C' });
      await page.reload();
      await page.waitForSelector('[data-link=offline]');
      expect(await page.textContent('[data-link-line]')).toBe('linked: ann@air, 2 credentials, offline');
      expect(await page.textContent('[data-link-facts]')).toContain('ended on the laptop: Ctrl+C');
      await page.setViewportSize({ width: 390, height: 844 });
      if (SHOTS) await page.locator('[data-link]').screenshot({ path: join(SHOTS, 'link-offline-390.png') });
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await api.close();
    }
  });
});
