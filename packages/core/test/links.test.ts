/**
 * Links back to the dashboard (Workspace spec.dashboardUrl): a filed ticket points at its finding on Improve, a comment
 * core writes on a task's ticket at the task. Without the address no link: no host name is ever made up.
 */
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type Catalogue } from '@devops-operator/resources';
import { type Finding } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { Daemon, Operator, ScriptedModel, autoTicketDraft, dashboardUrl, findingLink, taskLink, type Tracker, autoOutbox } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');

function catalogue(url?: string): Catalogue {
  const dir = mkdtempSync(join(tmpdir(), 'dop-links-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  if (url !== undefined) {
    const p = join(dir, 'workspaces.yaml');
    writeFileSync(p, readFileSync(p, 'utf8').replace('  title: ACME (main job)\n', `  title: ACME (main job)\n  dashboardUrl: "${url}"\n`));
  }
  return loadCatalogue(dir);
}

describe('dashboard links', () => {
  it('only from an https dashboardUrl of the workspace', () => {
    const cat = catalogue('https://ops.example.com/');
    expect(cat.invalid.flatMap((e) => e.errors)).toEqual([]);
    expect(dashboardUrl(cat, 'acme')).toBe('https://ops.example.com');
    expect(taskLink(cat, 'acme', 'PLAT-1')).toBe('https://ops.example.com/w/acme/#task/PLAT-1');
    expect(findingLink(cat, 'acme', 'theme:vpn issues')).toBe('https://ops.example.com/w/acme/#inbox/findings/theme%3Avpn%20issues');
    // another workspace without an address: no link
    expect(taskLink(cat, 'globex', 'OPS-1')).toBeUndefined();

    const none = catalogue();
    expect(taskLink(none, 'acme', 'PLAT-1')).toBeUndefined();
    expect(findingLink(none, 'acme', 'x')).toBeUndefined();

    for (const bad of ['http://ops.example.com', 'https://ops.example.com/?a=b', 'javascript:alert(1)']) {
      const c = catalogue(bad);
      expect(c.invalid.find((e) => e.kind === 'Workspace' && e.name === 'acme')?.errors.join(' ')).toContain('dashboardUrl');
    }
  });

  it('an automatically filed ticket ends with its finding on Inbox → Findings', () => {
    const f = { id: 1, key: 'approval-wait', kind: 'bottleneck', title: 'Approvals wait', figure: 9, data: {}, proposal: 'add an approver', hours: null, first: Date.parse('2026-12-01'), last: Date.parse('2026-12-17'), seen: 3, status: 'open', workspace: 'acme' } as unknown as Finding;
    const link = findingLink(catalogue('https://ops.example.com'), 'acme', f.key);
    expect(autoTicketDraft(f, 'default', link).description.split('\n').at(-1)).toBe('Findings: https://ops.example.com/w/acme/#inbox/findings/approval-wait');
    expect(autoTicketDraft(f, 'default', undefined).description).not.toContain('Patterns:');
  });

  it('a comment core writes on the task\'s ticket ends with the link to the task', async () => {
    for (const url of ['https://ops.example.com', undefined]) {
      const cat = catalogue(url);
      const store = memState();
      const op = new Operator({ store, catalogue: cat, model: new ScriptedModel({}), workspace: 'acme', owner: 't' });
      op.intake({ key: 'PLAT-1', title: 'x', requester: 'dana' }, 'jira');
      store.audit({ task: 'PLAT-1', actor: 'core', kind: 'ticket.note', data: { text: 'Root cause: the disk is full.' } });
      const posted: string[] = [];
      const t: Tracker = { source: 'jira', name: 'Jira', poll: async () => [], comment: async (_k, _o, text) => { posted.push(text); return 'posted'; }, transition: async () => 'moved' };
      await new Daemon({ operator: op, store, outbox: autoOutbox(store), trackers: [t], taskLink: (k) => taskLink(cat, 'acme', k) }).flush();
      expect(posted).toEqual([url ? 'Root cause: the disk is full.\n\nDetails: https://ops.example.com/w/acme/#task/PLAT-1' : 'Root cause: the disk is full.']);
    }
  });
});
