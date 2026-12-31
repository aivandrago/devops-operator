/**
 * dop link slice 2 with the real `dop serve` and the real `dop link` (SPEC §9.1.9): Settings → People shows each
 * person's link as one line ("linked: <laptop>, N credentials, online"), the count only; dop restarts and the line says
 * "reconnecting" until the laptop links again by itself; an admin's End link stops the laptop. Runs only with
 * DOP_PLAYWRIGHT; DOP_SHOTS writes previews.
 */
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { stepAt, totp } from '@devops-operator/core';
import { run } from '../src/main.js';
import { serve } from '../src/serve.js';
import { CredStore } from '../src/tui/creds.js';
import { link } from '../src/link.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;

const freePort = () => new Promise<number>((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => r(p)); }); });
const until = async (f: () => boolean | Promise<boolean>, ms = 20_000) => { const t0 = Date.now(); while (!(await f())) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 50)); } };

describe.runIf(!!PW)('dop link in Settings → People', () => {
  it('the line with the count only; reconnecting after a restart of dop, online again by itself; an admin ends it and the laptop stops', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-linkppl-'));
    const res = join(dir, 'res');
    cpSync(EXAMPLES, res, { recursive: true });
    const common = ['--agents', res, '--data', join(dir, 'data')];
    const secrets = new Map<string, string>();
    for (const n of ['anna', 'dana']) {
      const out: string[] = [];
      await run(['api', 'user', 'add', n, '--roles', 'platform-lead', '--ws', 'acme', ...common], { out: (s) => out.push(s), err: () => undefined });
      secrets.set(n, /secret=([A-Z2-7]+)/.exec(out.join('\n'))![1]!);
    }
    const last = new Map<string, number>();
    const code = (n: string) => { const now = stepAt(Date.now()); const s = Math.max(now - 1, (last.get(n) ?? -Infinity) + 1); last.set(n, s); return totp(secrets.get(n)!, s); };
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    const said: string[] = [];
    const start = async () => {
      const ac = new AbortController();
      let done!: Promise<number>;
      await new Promise<number>((r, j) => {
        done = serve(['--listen', `127.0.0.1:${port}`, '--every', '1s', '--model', 'none', '--store-key', join(dir, 'k'), ...common], { out: () => undefined, err: (x) => said.push(x) }, { signal: ac.signal, onListen: r });
        void done.then((c) => j(new Error(`serve ended (${c}) before it listened: ${said.join('\n')}`)));
      });
      return async () => { ac.abort(); await done; };
    };
    let stop = await start();
    const b = await chromium.launch();
    const errors: string[] = [];
    try {
      // dana's terminal: dop login (the device code, confirmed in her browser), kept as dop login keeps it
      const dctx = await b.newContext();
      expect((await dctx.request.post(`${url}/api/session`, { data: { name: 'dana', code: code('dana') } })).status()).toBe(200);
      const st = await (await dctx.request.post(`${url}/api/device/start`, { data: { device: 'dana-mac' } })).json();
      expect((await dctx.request.post(`${url}/api/device/approve`, { data: { code: st.userCode }, headers: { 'X-DOP': '1' } })).status()).toBe(200);
      const t = await (await dctx.request.post(`${url}/api/device/token`, { data: { deviceCode: st.deviceCode } })).json();
      const creds = new CredStore({ dir: join(dir, 'laptop-creds'), keychain: null });
      creds.save({ url, name: t.name, device: t.device, session: t.session, access: t.access, refresh: t.refresh, accessUntil: t.accessUntil, refreshUntil: t.refreshUntil }, 'work');
      const home = join(dir, 'laptop');
      mkdirSync(join(home, '.kube'), { recursive: true });
      writeFileSync(join(home, '.kube', 'config'), 'apiVersion: v1\nkind: Config\ncontexts:\n- name: staging\n  context: { cluster: staging, user: dana }\n');
      // the laptop's network, held while dop restarts (so the page sees "reconnecting" before it is back)
      let hold: Promise<void> | undefined;
      const f: typeof fetch = async (u, i) => { if (hold) await hold; return fetch(u, i); };
      const err: string[] = [];
      const linked = link(['--offer', 'kubectl:staging', '--laptop', 'dana-air'], { out: () => {}, err: (x) => err.push(x), creds, home, env: { HOME: home }, fetch: f, exec: async () => ({ code: 0, stdout: '', stderr: '', timedOut: false }) });

      const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      page.setDefaultTimeout(20_000);
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => { void d.accept(); });
      const signInAnna = async () => expect((await ctx.request.post(`${url}/api/session`, { data: { name: 'anna', code: code('anna') } })).status()).toBe(200);
      await signInAnna();
      const people = async (state: string) => {
        await page.goto(`${url}/#settings/access/people`);
        await page.reload(); // the same address: load the page again
        await page.waitForSelector(`[data-person-link=dana][data-link-state=${state}]`);
      };
      await until(async () => { await people('online').catch(() => undefined); return (await page.locator('[data-person-link=dana][data-link-state=online]').count()) > 0; });
      expect(await page.textContent('[data-person-link=dana]')).toBe('linked: dana-air, 1 credential, online End link');
      expect(await page.locator('[data-person-link=anna]').count()).toBe(0);
      expect(await page.content()).not.toContain('kubectl:staging');
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.locator('[data-person=dana]').first().screenshot({ path: join(SHOTS, 'people-link-online-1440.png') }); }

      // dop restarts: the link shows reconnecting, then the laptop links again by itself
      let release!: () => void;
      hold = new Promise<void>((r) => { release = r; });
      await stop();
      stop = await start();
      await signInAnna();
      await people('reconnecting');
      expect(await page.textContent('[data-person-link=dana]')).toMatch(/^linked: dana-air, 1 credential, reconnecting · last seen/);
      hold = undefined;
      release();
      await until(async () => { await page.reload(); await page.waitForSelector('[data-person-link=dana]'); return (await page.getAttribute('[data-person-link=dana]', 'data-link-state')) === 'online'; });

      // anna (an admin) ends it: the laptop stops and says why
      await page.click('[data-person-link-end=dana]');
      expect(await linked).toBe(1);
      expect(err.join('\n')).toContain('dop ended this link: ended in dop by anna');
      await people('offline');
      expect(await page.locator('[data-person-link-end=dana]').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await b.close();
      await stop();
    }
  }, 120_000);
});
