import { cpSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCatalogue, type ToolServer } from '../src/index.js';

const EXAMPLES = join(import.meta.dirname, '../../../examples/agents');
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
const M = 'apiVersion: dop.hypersurgery.dev/v1alpha1\nkind:';

function load(server: string, cred = 'ssh-key', agentCreds = '') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-sshres-'));
  cpSync(EXAMPLES, dir, { recursive: true });
  writeFileSync(join(dir, 'ssh.yaml'), `${M} Credential
metadata: { name: ssh-ops, workspace: acme }
spec: { type: ${cred}, heldBy: core, source: { store: ssh-ops } }
---
${M} ToolServer
metadata: { name: servers, workspace: acme }
spec:
${server}
${agentCreds ? `---\n${M} Agent\nmetadata: { name: box, workspace: acme }\nspec: { role: task, model: sonnet-exec, instructions: "x\\ny", credentials: [${agentCreds}] }\n` : ''}`);
  const cat = loadCatalogue(dir);
  const e = cat.entries.find((x) => x.kind === 'ToolServer' && x.name === 'servers')!;
  return { cat, e };
}

describe('ToolServer type ssh', () => {
  it('loads with its hosts and rules; run up to W1 when tools are left out; an unpinned host is a warning', () => {
    const { e } = load(`  type: ssh
  credential: ssh-ops
  ssh:
    hosts:
      - { name: web-1, address: web-1.example.com, user: dop, environment: staging, tags: [web], hostKeys: ["${KEY}"] }
      - { name: bastion, address: 192.0.2.1, user: jump, port: 2222, hostKeys: ["${KEY}"] }
      - { name: db-1, address: 192.0.2.20, user: dop, production: true, proxyJump: bastion }
    rules: { R: ["myapp health"], W1: ["myapp (deploy|migrate) ..."], never: ["myapp wipe"] }
    sudo: ["systemctl ..."]
    timeout: 30s
    maxCommands: 20`);
    expect(e.errors).toEqual([]);
    expect(e.status).toBe('Ready');
    expect(e.warnings.join()).toContain('db-1 has no pinned host key yet');
    expect((e.resource as ToolServer).spec.tools).toEqual([{ name: 'run', tier: 'W1' }]);
  });

  it.each([
    ['a credential that is not ssh-key', 'aws-sts', `  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }] }`, /ssh-key/],
    ['a tool other than run', 'ssh-key', `  type: ssh\n  credential: ssh-ops\n  tools: [{ name: exec, tier: R }]\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }] }`, /one tool, "run"/],
    ['no hosts', 'ssh-key', `  type: ssh\n  credential: ssh-ops`, /spec.ssh/],
    ['a jump host that is not there', 'ssh-key', `  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop, proxyJump: b }] }`, /not a host of this server/],
    ['the same host twice', 'ssh-key', `  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }, { name: a, address: b.example.com, user: dop }] }`, /listed twice/],
    ['ssh on another type', 'ssh-key', `  type: cli\n  tools: [{ name: x, match: "x *", tier: R }]\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }] }`, /only for an ssh server/],
    ['a bad pattern', 'ssh-key', `  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }], rules: { R: ["ls (a|b"] } }`, /unbalanced/],
  ])('refuses %s', (_, cred, server, re) => {
    const { e } = load(server, cred);
    expect(e.errors.join('; ')).toMatch(re);
  });

  it('the schema refuses an address with spaces or a host key that is not one', () => {
    for (const h of ['{ name: a, address: "a b", user: dop }', '{ name: a, address: a.example.com, user: "root; x" }', `{ name: a, address: a.example.com, user: dop, hostKeys: ["ssh-ed25519 AAAA x"] }`]) {
      const { e } = load(`  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [${h}] }`);
      expect(e.errors.length, h).toBeGreaterThan(0);
    }
  });

  it('an ssh-key without hosts is fine for an ssh server, not for an agent\'s worker', () => {
    const ok = `  type: ssh\n  credential: ssh-ops\n  ssh: { hosts: [{ name: a, address: a.example.com, user: dop }] }`;
    const { cat } = load(ok, 'ssh-key', 'ssh-ops');
    expect(cat.entries.find((x) => x.kind === 'Credential' && x.name === 'ssh-ops')!.errors).toEqual([]);
    expect(cat.entries.find((x) => x.kind === 'Agent' && x.name === 'box')!.errors.join()).toContain('has no hosts and knownHosts');
  });
});
