import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { openProfileConfig, connectionStoreFor } from '@devops-operator/state';
import { memState } from '../../state/test/stores.js';
import { configTier, ConnectionService, Deliverer, type KubeApi } from '../src/index.js';

const API_KEY = 'sk\x2dant-api03-abcdefghijklmnop';
const server = (o: { card?: string; credential?: string; deliver?: string; ws?: boolean } = {}) => `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: kagent${o.ws === false ? '' : ', workspace: acme'} }
spec:
  type: a2a
  agentCard: ${o.card ?? 'http://kagent-controller.kagent.svc:8083/api/a2a/kagent/r/.well-known/agent-card.json'}
${o.credential ? `  credential: ${o.credential}\n` : ''}${o.deliver ? `  deliver: [${o.deliver}]\n` : ''}  tools: [{ name: ask, tier: R }]
`;
const CREDS = [['claude-key', 'anthropic-api', 'claude'], ['gh', 'github-token', 'github'], ['app', 'github-app', 'github']].map(([n, t, s]) => `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: ${n}, workspace: acme }
spec: { type: ${t}, source: { store: ${s} }${t === 'github-app' ? ', appId: 1, repositories: [x]' : ''} }
`).join('---\n');
const GH = '{ credential: gh, namespace: kagent, secret: kagent-github, key: TOKEN }';

function world(yaml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'dop-cred-'));
  cpSync(join(import.meta.dirname, '../../../examples/agents'), join(dir, 'agents'), { recursive: true });
  writeFileSync(join(dir, 'agents', 'zz.yaml'), `${yaml}---\n${CREDS}`);
  const cat = loadCatalogue(join(dir, 'agents'));
  const errors = cat.invalid.flatMap((e) => e.errors);
  const config = openProfileConfig(join(dir, 'data'), 'acme');
  const store = memState();
  const key = Buffer.alloc(32, 7);
  const svc = new ConnectionService({ connections: connectionStoreFor(config, 'acme', () => key), store, workspace: 'acme', catalogue: () => cat });
  return { cat, errors, store, svc };
}

describe('credentials for an external agent', () => {
  it('are refused for an unsafe address, a shared server, a wrong kind and a short-lived credential', () => {
    const bad = (o: Parameters<typeof server>[0]) => world(server(o)).errors.join('\n');
    expect(bad({ credential: 'claude-key', deliver: GH })).toBe('');
    expect(bad({ credential: 'claude-key', card: 'http://kagent.example.com/agent.json' })).toContain('only over https');
    expect(bad({ credential: 'claude-key', card: 'http://kagent.svc.example.com/agent.json' })).toContain('only over https');
    expect(bad({ card: 'http://kagent.example.com/agent.json' })).toBe('');   // no credential: nothing to protect
    expect(bad({ credential: 'gh' })).toContain('must be an anthropic-api credential');
    expect(bad({ deliver: GH.replace('gh,', 'app,') })).toContain('cannot be copied');
    expect(bad({ deliver: GH, ws: false })).toContain('must belong to a workspace');
    expect(bad({ deliver: GH.replace('kagent,', '../x,') })).not.toBe('');
  });

  it('need a second person: copying one, also on a new server, and sending it to another address', () => {
    const doc = (spec: object) => ({ apiVersion: 'dop.hypersurgery.dev/v1alpha1', kind: 'ToolServer', metadata: { name: 'kagent', workspace: 'acme' }, spec: { type: 'a2a', tools: [], ...spec } });
    const d = { credential: 'gh', namespace: 'kagent', secret: 's', key: 'K' };
    expect(configTier('ToolServer', undefined, doc({ deliver: [d] }))).toMatchObject({ tier: 'W1' });
    expect(configTier('ToolServer', doc({ deliver: [d] }), doc({ deliver: [d] })).tier).toBe('now');
    expect(configTier('ToolServer', doc({ deliver: [d] }), doc({ deliver: [{ ...d, namespace: 'other' }] })).tier).toBe('W1');
    expect(configTier('ToolServer', doc({ credential: 'c', agentCard: 'https://a' }), doc({ credential: 'c', agentCard: 'https://b' })).tier).toBe('W1');
  });

  it('an API key is handed out with its version; a subscription token is refused', () => {
    const w = world(server({ credential: 'claude-key' }));
    expect(() => w.svc.forAgent('claude-key', 'T-1')).toThrow('no connection claude yet');
    w.svc.save({ name: 'claude', provider: 'claude', fields: { key: API_KEY } }, 'anna', ['platform-lead']);
    expect(w.svc.forAgent('claude-key', 'T-1')).toEqual({ value: API_KEY, version: 1 });
    w.svc.save({ name: 'claude', provider: 'claude', fields: { key: 'sk\x2dant-oat01-abcdefghijklmnop' } }, 'anna', ['platform-lead']);
    expect(() => w.svc.forAgent('claude-key', 'T-1')).toThrow('subscription token');
  });

  it('are written to the one named Secret once per version, and a failure is said once, not every tick', async () => {
    const w = world(server({ deliver: GH }));
    const sent: { path: string; body: unknown }[] = [];
    let status = 404;
    let now = 1_000_000;
    const kube: KubeApi = { get: async () => { throw new Error('core never reads Secrets'); }, mergePatch: async (path, body) => { sent.push({ path, body }); return { status, body: {} }; } };
    const d = new Deliverer({ store: w.store, catalogue: () => w.cat, workspace: 'acme', kube, credential: (n, f) => w.svc.forAgent(n, f), now: () => now });
    expect((await d.tick()).errors).toEqual(['gh → kagent/kagent-github: gh: there is no connection github yet']);
    expect((await d.tick()).errors).toEqual([]);
    w.svc.save({ name: 'github', provider: 'github', fields: { token: 'ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789' } }, 'anna', ['platform-lead']);
    expect((await d.tick()).errors[0]).toContain('make it first');     // a new connection is tried at once
    expect((await d.tick()).errors).toEqual([]);
    expect(sent).toHaveLength(1);
    status = 200; now += 11 * 60_000;
    expect((await d.tick()).delivered).toEqual(['gh → kagent/kagent-github']);
    expect(sent[1]).toEqual({ path: '/api/v1/namespaces/kagent/secrets/kagent-github', body: { data: { TOKEN: Buffer.from('ghp\x5fabcdefghijklmnopqrstuvwxyz0123456789').toString('base64') } } });
    await d.tick();
    expect(sent).toHaveLength(2);
    w.svc.save({ name: 'github', provider: 'github', fields: { token: 'ghp\x5fZZZZefghijklmnopqrstuvwxyz0123456789' } }, 'anna', ['platform-lead']);
    expect((await d.tick()).delivered).toHaveLength(1);
    const audit = JSON.stringify(w.store.auditRows(1, 1000));
    expect(audit).toContain('secret.delivered');
    expect(audit).not.toMatch(/ghp_/);
  });
});
