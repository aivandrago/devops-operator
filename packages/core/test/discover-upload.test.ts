/**
 * A scan sent from the person's machine (docs/discover.md §8): what `cleanScan` keeps, drops and refuses. Fake home
 * only; no secret of the fixture survives, a planted one drops its finding, links stay inside the dashboard.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { scanHost } from '../src/discover.js';
import { ScanError, cleanScan } from '../src/discover-upload.js';
import { HOME, SECRETS, SECRET_VALUES, fakeHome } from './discover-fixture.js';

const NOW = Date.parse('2026-12-27T10:00:00Z');
function scan() {
  const root = mkdtempSync(join(tmpdir(), 'dop-upload-'));
  fakeHome(root);
  return JSON.parse(JSON.stringify(scanHost({ root, home: HOME }))) as ReturnType<typeof scanHost>;
}

describe('cleanScan', () => {
  it('a real scan comes through whole: the same findings, drafts and fingerprints, no secret', () => {
    const s = scan();
    const c = cleanScan({ scan: s }, NOW);
    expect(c.findings.map((f) => f.id)).toEqual(s.findings.map((f) => f.id));
    expect(c.findings.map((f) => f.fingerprint)).toEqual(s.findings.map((f) => f.fingerprint));
    expect(c.findings.flatMap((f) => f.drafts.map((d) => `${d.kind}/${d.name}`))).toEqual(s.findings.flatMap((f) => f.drafts.map((d) => `${d.kind}/${d.name}`)));
    expect(c.problems.filter((p) => p.startsWith('dropped'))).toEqual([]);
    const text = JSON.stringify(c);
    for (const v of SECRET_VALUES) expect(text.includes(v)).toBe(false);
    // the bare scan (not wrapped in { scan }) is the same
    expect(cleanScan(s, NOW).findings).toHaveLength(c.findings.length);
  });

  it('a finding with a secret-looking value is dropped whole and named, never its value', () => {
    const s = scan();
    const f = s.findings.find((x) => x.drafts.some((d) => d.kind === 'ToolServer'))!;
    f.facts.push(`token ${SECRETS.mcpGithub}`);
    const g = s.findings.find((x) => x.id !== f.id && x.drafts.some((d) => d.kind === 'Credential'))!;
    (g.drafts.find((d) => d.kind === 'Credential')!.doc.spec as Record<string, unknown>).value = SECRETS.awsSecret;
    const c = cleanScan(s, NOW);
    expect(c.findings.some((x) => x.id === f.id || x.id === g.id)).toBe(false);
    // where, never what
    expect(c.problems).toContain(`dropped ${f.id}: a value looks like a secret (in facts.${f.facts.length - 1})`);
    expect(c.problems.some((p) => p.startsWith(`dropped ${g.id}: a value looks like a secret (in drafts.`))).toBe(true);
    expect(JSON.stringify(c)).not.toContain(SECRETS.mcpGithub);
    expect(JSON.stringify(c)).not.toContain(SECRETS.awsSecret);
  });

  it('links outside the dashboard are dropped, unknown kinds and groups refused per finding, metadata reduced to the name', () => {
    const s = scan();
    const w = s.findings.find((x) => x.warnings.some((y) => y.action))!;
    const wa = w.warnings.find((y) => y.action)!;
    wa.action = { label: 'Fix it', href: 'javascript:alert(1)' };
    const d = s.findings.find((x) => x.drafts.some((y) => y.kind === 'Credential'))!;
    const cred = d.drafts.find((y) => y.kind === 'Credential')!;
    cred.alternative = { label: 'elsewhere', href: 'https://evil.example/' };
    (cred.doc.metadata as Record<string, unknown>).workspace = 'other';
    (cred.doc.metadata as Record<string, unknown>).labels = { x: 'y' };
    s.findings.push({ ...s.findings[0]!, id: 'x:bad:kind', drafts: [{ kind: 'Agent' as never, name: 'root', doc: {}, label: 'Agent root', checked: true }] });
    s.findings.push({ ...s.findings[0]!, id: 'x:bad:group', group: 'secrets' as never });
    s.findings.push({ ...s.findings[0]! });
    const c = cleanScan(s, NOW);
    const w2 = c.findings.find((x) => x.id === w.id)!;
    expect(w2.warnings.find((y) => y.code === wa.code && y.text === wa.text)!.action).toBeUndefined();
    const cred2 = c.findings.find((x) => x.id === d.id)!.drafts.find((y) => y.name === cred.name)!;
    expect(cred2.alternative).toBeUndefined();
    expect(cred2.doc.metadata).toEqual({ name: cred.name });
    expect(c.findings.some((x) => x.id === 'x:bad:kind' || x.id === 'x:bad:group')).toBe(false);
    expect(c.problems).toContain('dropped a proposal of a kind discover does not make');
    expect(c.problems).toContain('dropped x:bad:group: an unknown group');
    expect(c.problems).toContain(`${s.findings[0]!.id}: twice, the second dropped`);
  });

  it('not a scan: refused whole; the time is never in the future', () => {
    expect(() => cleanScan({ hello: 1 }, NOW)).toThrow(ScanError);
    expect(() => cleanScan({ findings: Array.from({ length: 501 }, () => ({})) }, NOW)).toThrow(/at most 500/);
    expect(cleanScan({ at: NOW + 10_000_000, findings: [] }, NOW).at).toBe(NOW);
    expect(cleanScan({ findings: [], home: SECRETS.ghToken }, NOW).home).toBe('~');
  });

  it('looksSecret: token shapes and long random words, not names, ids, UUIDs or labels', async () => {
    const { looksSecret } = await import('../src/discover-upload.js');
    for (const v of [SECRETS.ghToken, SECRETS.awsSecret, SECRETS.kubeToken, SECRETS.glabToken, SECRETS.doctlToken, SECRETS.mcpJira, SECRETS.mcpHeader, SECRETS.projectMcp, `token ${SECRETS.mcpGithub}`, 'password=hunter2!x', 'a'.repeat(8) + 'f0'.repeat(20)])
      expect(looksSecret(v), v.slice(0, 10)).toBe(true);
    for (const v of ['az:subscription:00000000-0000-0000-0000-000000000001', 'Credential mcp-jira-secret: reference ~/.claude.json → JIRA_API_TOKEN (read at use time)', 'GITHUB_PERSONAL_ACCESS_TOKEN',
      'arn:aws:iam::444455556666:role/dop-read', 'ghcr.io/github/github-mcp-server', 'https://acme.atlassian.net/rest/api/3/search?jql=labels%3Ddevops', 'secret: reference', 'claude:mcp:project ~/src/shop:slack-bot'])
      expect(looksSecret(v), v).toBe(false);
  });
});
