/**
 * Send as yourself (SPEC §7.2.4): Connections → My sign-ins (also in the person's menu) connects the person's own Jira
 * through Atlassian's consent page and back; without the workspace's sign-in app it says exactly what the admin sets
 * up (the callback address, the scopes). The message card says before Send whether it goes "as you" or "as dop" (with
 * Connect); a refused token is one error on the card with Reconnect and "Send as dop instead", and nothing went out.
 * The timeline says how it was sent. Haze at 1440 and 390 px. Runs only with DOP_PLAYWRIGHT=<path to playwright-core>;
 * DOP_SHOTS=<dir> writes the screenshots. Atlassian is mocked (its consent page answers with the redirect at once).
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import { ApiServer, ApiTokens, ConnectionService, Daemon, JiraClient, Operator, Outbox, PersonSignins, ScriptedModel, jiraTracker, type FetchLike, type SigninFetch } from '@devops-operator/core';
import { memConnections, memState } from '../../state/test/stores.js';
import { uiFile } from '../src/serve.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const PW = process.env.DOP_PLAYWRIGHT;
const SHOTS = process.env.DOP_SHOTS;
const SITE = 'https://acme.atlassian.net';
const CLOUD = '11111111-2222-3333-4444-555555555555';
const json = (status: number, v: unknown) => new Response(JSON.stringify(v), { status, headers: { 'Content-Type': 'application/json' } });

describe.skipIf(!PW)('send as yourself', () => {
  it('My sign-ins connects Jira; the card says as you / as dop; a refused token asks before sending as dop', async () => {
    const { chromium } = createRequire(import.meta.url)(PW!) as typeof import('playwright-core');
    const dir = mkdtempSync(join(tmpdir(), 'dop-ui-sendas-'));
    const store = memState() as unknown as StateStore;
    const cat = loadCatalogue(EXAMPLES);
    const connections = memConnections('acme', () => Buffer.alloc(32, 5));
    const conns = new ConnectionService({ connections, store, workspace: 'acme', catalogue: () => cat });
    conns.save({ name: 'jira-app', provider: 'jira-oauth-app', fields: { clientId: 'atl-client-1', clientSecret: 'atl-secret' } }, 'admin', ['platform-lead']);
    const atl: SigninFetch = async (url, init) => {
      if (url === 'https://auth.atlassian.com/oauth/token') return JSON.parse(String(init?.body)).code === 'good' ? json(200, { access_token: 'atl-access', refresh_token: 'atl-refresh', expires_in: 3600 }) : json(403, { error: 'invalid_grant' });
      if (url.endsWith('/accessible-resources')) return json(200, [{ id: CLOUD, url: SITE, name: 'acme' }]);
      if (url.endsWith('/myself')) return json(200, { accountId: 'acc-ann', displayName: 'Ann Smith' });
      return json(404, {});
    };
    const signins = new PersonSignins({ connections, store, workspace: 'acme', fetch: atl });
    let personStatus = 201;
    const posted: string[] = [];
    const jf: FetchLike = async (url, init) => {
      const ok = (v: unknown, status = 200) => ({ status, headers: { get: () => null }, text: async () => JSON.stringify(v) });
      if (init.method === 'GET') return ok({ comments: [], total: 0 });
      const person = url.startsWith('https://api.atlassian.com/');
      if (person && personStatus !== 201) return ok({ errorMessages: ['token expired'] }, personStatus);
      posted.push(person ? 'person' : 'bot');
      return ok({ id: String(300 + posted.length) }, 201);
    };
    const tracker = jiraTracker(new JiraClient({ site: SITE, auth: async () => 'svc@acme.io:t', fetch: jf }), { source: 'jira:platform-jira', jql: 'project = PLAT', once: store, fetch: jf });
    store.upsertTask({ key: 'PLAT-21', workspace: 'acme', title: 'The build host disk fills up every night', state: 'Executing' });
    store.audit({ task: 'PLAT-21', actor: 'jira:platform-jira', kind: 'ticket', data: { key: 'PLAT-21', title: 'The build host disk fills up every night', body: 'CI fails at 03:00.' } });
    const thread: string[] = [];
    const threads = {
      covers: (task: string) => task === 'PLAT-21', blocked: () => undefined,
      reply: async (_c: { key: string }, _o: string, text: string) => { thread.push(text); return 'posted' as const; },
      askApproval: async () => 'posted' as const,
    };
    const outbox = new Outbox({ store, workspace: 'acme', signins: () => signins });
    new Daemon({ operator: {} as never, store, trackers: [tracker], outbox, slack: () => ({ threads }) });
    const jiraReply = (await outbox.queue({ workspace: 'acme', once: 'PLAT-21:reply:1', target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-21' }, kind: 'reply', task: 'PLAT-21', facts: {}, author: 'ann', text: 'Thanks, Maria: we prune the cache tonight at 22:00.' })).draft;
    const slackNote = (await outbox.queue({ workspace: 'acme', once: 'slack:PLAT-21:status', target: 'slack', where: { via: 'slack-thread', label: 'the Slack thread of PLAT-21' }, kind: 'status-note', task: 'PLAT-21', facts: { note: 'We found it: the docker cache grows by 40 GB a night.' }, author: 'core' })).draft;
    const tokens = new ApiTokens(join(dir, 'tokens.json'));
    const token = tokens.add('ann', ['platform-lead']);
    const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({}), workspace: 'acme', owner: 't' });
    const api = new ApiServer({ store, operator: op, catalogue: cat, workspace: 'acme', tokens, connections: conns, trackers: () => [tracker], trackersWrite: () => true, outbox, slackThreads: () => threads, signins, ui: (p) => uiFile(p) } as ConstructorParameters<typeof ApiServer>[0]);
    const { port } = await api.listen(0);
    const base = `http://127.0.0.1:${port}`;
    const b = await chromium.launch();
    const errors: string[] = [];
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
    const shot = async (page: import('playwright-core').Page, name: string, sel?: string) => {
      if (!SHOTS) return;
      // the message after a click is not part of the picture
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.style.visibility = 'hidden'; });
      await page.mouse.move(0, 0);
      if (sel) await page.locator(sel).screenshot({ path: join(SHOTS, `${name}.png`) });
      else await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true });
      await page.evaluate(() => { const t = document.getElementById('toast'); if (t) t.style.visibility = ''; });
    };
    try {
      const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
      page.setDefaultTimeout(30_000);
      page.on('pageerror', (e) => errors.push(e.message));
      // Atlassian's consent page: the person allows, the browser goes back to dop's callback with a code
      await page.route('https://auth.atlassian.com/**', (r) => {
        const u = new URL(r.request().url());
        void r.fulfill({ status: 302, headers: { Location: `${base}/signin-callback/jira?code=good&state=${u.searchParams.get('state')}` } });
      });
      await page.goto(`${base}/`);
      await page.evaluate(() => localStorage.setItem('dop-theme', 'haze'));
      await page.fill('input[aria-label="API token"]', token);
      await page.click('button:has-text("Sign in")');
      await page.waitForSelector('[data-itab]');

      // the person's menu leads to My sign-ins
      await page.click('[data-user-menu] .um-btn');
      expect(await page.getAttribute('[data-user-signins]', 'href')).toBe('#connections/mine');
      await page.click('[data-user-signins]');
      await page.waitForSelector('[data-signin=jira]');
      expect(await page.isVisible('[data-user-panel]')).toBe(false);
      expect(await page.getAttribute('[data-signin=jira]', 'data-state')).toBe('none');
      expect(await page.textContent('[data-signin=jira] [data-signin-connect]')).toBe('Connect my Jira');
      // Slack has no sign-in app yet: exactly what to set up, the redirect address included
      expect(await page.isDisabled('[data-signin=slack] [data-signin-connect]')).toBe(true);
      expect(await page.textContent('[data-signin-callback=slack]')).toBe(`${base}/signin-callback/slack`);
      expect(await page.textContent('[data-signin-setup=slack]')).toContain('chat:write');
      expect(await page.getAttribute('[data-signin-setup-link=slack]', 'href')).toBe('#connections/add/other/slack-oauth-app');
      await shot(page, 'my-signins-not-connected-1440');

      // the task page before connecting: both cards go as dop, with the way to send as you
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      const jc = `[data-outbox="${jiraReply.id}"]`, sc = `[data-outbox="${slackNote.id}"]`;
      await page.waitForSelector(`${jc} [data-send-as=dop]`);
      expect(await page.textContent(`${jc} [data-send-as]`)).toContain('as dop');
      expect(await page.getAttribute(`${jc} [data-send-as-connect]`, 'href')).toBe('#connections/mine');
      await page.waitForSelector(`${sc} [data-send-as=dop]`);
      expect(await page.locator(`${sc} [data-send-as-noapp]`).count()).toBe(1);
      await shot(page, 'card-as-dop-1440', jc);

      // Connect my Jira: Atlassian and back; My sign-ins says it is connected, as whom, where
      await page.evaluate(() => { location.hash = '#connections/mine'; });
      await page.click('[data-signin=jira] [data-signin-connect]');
      await page.waitForSelector('[data-my-signins-connected=jira]');
      await page.waitForSelector('[data-signin=jira][data-state=ok]');
      expect(await page.textContent('[data-signin=jira] [data-signin-facts]')).toContain('As Ann Smith');
      expect(await page.textContent('[data-signin=jira] [data-signin-facts]')).toContain(SITE);
      expect(await page.textContent('[data-signin=jira] [data-signin-remove]')).toBe('Remove');
      expect(await page.content()).not.toContain('atl-access');
      await shot(page, 'my-signins-connected-1440');

      // the card says "as you" before Send; Send posts with the person's own token
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      await page.waitForSelector(`${jc} [data-send-as=you]`);
      expect(await page.textContent(`${jc} [data-send-as]`)).toContain('Sends as Ann Smith in Jira.');
      await shot(page, 'card-as-you-1440', jc);

      // the token was revoked meanwhile: one clear error, Reconnect, "Send as dop instead"; nothing went out
      personStatus = 401;
      await page.click(`${jc} [data-outbox-send]`);
      await page.waitForSelector(`${jc} [data-outbox-signin-error=jira]`);
      expect(await page.textContent(`${jc} [data-outbox-signin-error]`)).toContain('Your Jira sign-in no longer works');
      expect(await page.getAttribute(`${jc} [data-outbox-reconnect]`, 'href')).toBe('#connections/mine?reconnect=jira');
      expect(posted).toEqual([]);
      await page.waitForSelector(`${jc} [data-send-as=reconnect]`);
      await shot(page, 'card-signin-error-1440', jc);
      // drawn again (a reload): the card still says it, and its line says Reconnect
      await page.reload();
      await page.waitForSelector(`${jc} [data-outbox-signin-error=jira]`);
      await page.waitForSelector(`${jc} [data-send-as=reconnect]`);
      // the person chose: send as dop
      await page.click(`${jc} [data-outbox-send-dop]`);
      await page.waitForSelector(`[data-outbox-done="${jiraReply.id}"] [data-sent-as=dop]`);
      expect(posted).toEqual(['bot']);
      expect(await page.textContent(`[data-outbox-done="${jiraReply.id}"] [data-sent-as]`)).toBe('sent by ann as dop');

      // reconnected: back to "as you"; the timeline then says "as Ann Smith"
      personStatus = 201;
      await page.evaluate(() => { location.hash = '#connections/mine?reconnect=jira'; });
      await page.waitForSelector('[data-signin=jira][data-state=reconnect]');
      await shot(page, 'my-signins-reconnect-1440');
      await page.click('[data-signin=jira] [data-signin-connect]');
      await page.waitForSelector('[data-signin=jira][data-state=ok]');
      const again = (await outbox.queue({ workspace: 'acme', once: 'PLAT-21:reply:2', target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-21' }, kind: 'reply', task: 'PLAT-21', facts: {}, author: 'ann', text: 'Done: pruned, 40 GB free.' })).draft;
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      await page.waitForSelector(`[data-outbox="${again.id}"] [data-send-as=you]`);
      await page.click(`[data-outbox="${again.id}"] [data-outbox-send]`);
      await page.waitForSelector(`[data-outbox-done="${again.id}"] [data-sent-as=person]`);
      expect(await page.textContent(`[data-outbox-done="${again.id}"] [data-sent-as]`)).toBe('sent by ann as Ann Smith');
      expect(posted).toEqual(['bot', 'person']);

      // a phone: nothing wider than the screen
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { location.hash = '#connections/mine'; });
      await page.waitForSelector('[data-signin=jira][data-state=ok]');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await shot(page, 'my-signins-390');
      await page.evaluate(() => { location.hash = '#task/PLAT-21'; });
      await page.waitForSelector(`${sc} [data-send-as]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await page.locator(sc).scrollIntoViewIfNeeded();
      await shot(page, 'card-as-dop-390', sc);
      personStatus = 401;
      const third = (await outbox.queue({ workspace: 'acme', once: 'PLAT-21:reply:3', target: 'jira', where: { via: 'comment', source: 'jira:platform-jira', label: 'PLAT-21' }, kind: 'reply', task: 'PLAT-21', facts: {}, author: 'ann', text: 'One more thing: the runner too.' })).draft;
      await page.reload();
      await page.waitForSelector(`[data-outbox="${third.id}"] [data-send-as=you]`);
      await page.click(`[data-outbox="${third.id}"] [data-outbox-send]`);
      await page.waitForSelector(`[data-outbox="${third.id}"] [data-outbox-signin-error=jira]`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      await shot(page, 'card-signin-error-390', `[data-outbox="${third.id}"]`);
      expect(errors, errors.join(' | ')).toEqual([]);
    } finally { await b.close(); await api.close(); }
  }, 180_000);
});
