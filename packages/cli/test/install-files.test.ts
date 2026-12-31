/**
 * The install files and the docs agree with the code: every command the docs show exists, the compose files and the
 * Kubernetes manifests wire core, the docker-proxy, the workers and the egress proxy the way the docs say.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseAllDocuments } from 'yaml';
import { describe, expect, it } from 'vitest';
import { HELP } from '../src/commands.js';
import { TASK_HELP } from '../src/task.js';
import { SERVE_HELP } from '../src/serve.js';
import { CONFIG_HELP } from '../src/config.js';
import { CONNECTION_HELP } from '../src/connection.js';
import { OPERATORS_HELP } from '../src/operators.js';
import { SECRET_HELP } from '../src/secret.js';
import { FINDINGS_HELP } from '../src/findings.js';
import { DOCTOR_HELP } from '../src/doctor.js';
import { TOOLBOX_HELP } from '../src/toolbox.js';
import { LICENCE_HELP } from '../src/licence.js';
import { GROUPS as CLI_GROUPS, TOP } from '../src/main.js';

const ROOT = join(import.meta.dirname, '../../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const docs = (p: string): Doc[] => parseAllDocuments(read(p)).map((d) => d.toJS() as Doc).filter(Boolean);

// the command tree of docs/cli.md: `dop <top>` or `dop <group> <command>`
const TOPS = Object.keys(TOP);
// the commands with words after them, and where those words are listed
const SUBS: Record<string, string> = {
  task: TASK_HELP, api: SERVE_HELP, config: CONFIG_HELP, connection: CONNECTION_HELP, operators: OPERATORS_HELP,
  secret: SECRET_HELP, findings: FINDINGS_HELP, audit: HELP, toolbox: TOOLBOX_HELP, licence: LICENCE_HELP,
};

describe('the docs', () => {
  const files = ['README.md', ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md') && f !== 'SPEC.md' && f !== 'IMPL-v0.1.md' && f !== 'cli.md' && !/^release-(notes-)?0\.1/.test(f) && f !== 'release-notes-1.0.0.md').map((f) => `docs/${f}`)];

  it('show only commands that exist, with sub-commands their help lists', () => {
    const seen = new Set<string>();
    for (const f of files) {
      // inside code: fenced blocks and `inline` spans
      const code = [...read(f).matchAll(/```[a-z]*\n([\s\S]*?)```|`([^`\n]+)`/g)].map((m) => m[1] ?? m[2]!).join('\n');
      // the old name and the old flat forms still run, but the docs show only the new ones
      for (const m of code.matchAll(/(?:^|[\s(])devops-operator[ \t]+([a-z][\w-]*)/gm)) expect.fail(`${f}: old name "${m[0].trim()}"`);
      for (const m of code.matchAll(/(?:^|[\s(])(?<!-n |namespace )(?:dop|run (?:-T )?--rm (?:-T )?(?:--no-deps )?core)[ \t]+([a-z][\w-]*)(?:[ \t]+([a-z][\w-]*))?(?:[ \t]+([a-z][\w-]*))?/gm)) {
        let [cmd, sub] = [m[1]!, m[2]];
        if (Object.hasOwn(CLI_GROUPS, cmd)) {
          if (!sub) continue; // the group itself, as in "dop server …"
          expect(Object.keys(CLI_GROUPS[cmd]!), `${f}: "${m[0].trim()}"`).toContain(sub);
          [cmd, sub] = [sub, m[3]];
        } else expect(TOPS, `${f}: "${m[0].trim()}"`).toContain(cmd);
        seen.add(cmd);
        if (sub && SUBS[cmd]) expect(SUBS[cmd], `${f}: "${m[0].trim()}"`).toMatch(new RegExp(`\\b${sub}\\b`));
      }
    }
    for (const c of ['doctor', 'serve', 'task', 'api', 'config', 'connection', 'operators', 'audit']) expect(seen).toContain(c);
  });

  it('name the doctor flags that exist', () => {
    expect(DOCTOR_HELP).toContain('--online');
    for (const f of files) for (const m of read(f).matchAll(/doctor (--[a-z-]+)/g)) {
      expect(['--online', '--model', '--agents', '--data', '--ws', '--keyring', '--docker', '--worker-network', '--egress', '--egress-url', '--workers'], `${f}: ${m[0]}`).toContain(m[1]);
    }
  });

  it('link only files that exist', () => {
    for (const f of files) {
      for (const m of read(f).matchAll(/\]\(((?:\.\.\/|\.\/)?[\w./-]+?)(?:#[\w-]+)?\)/g)) {
        expect(existsSync(join(ROOT, f.includes('/') ? 'docs' : '', m[1]!)), `${f} → ${m[1]}`).toBe(true);
      }
    }
  });
});

describe('compose files', () => {
  const base = docs('compose.yaml')[0]!;
  const workers = docs('compose.workers.yaml')[0]!;
  const keyring = docs('compose.keyring.yaml')[0]!;

  it('only the docker-proxy has the Docker socket, and it has no network', () => {
    for (const [f, d] of [['compose.yaml', base], ['compose.workers.yaml', workers], ['compose.keyring.yaml', keyring], ['compose.host-core.yaml', docs('compose.host-core.yaml')[0]!]] as const) {
      for (const [name, s] of Object.entries(d.services as Record<string, Doc>)) {
        const sock = ((s.volumes ?? []) as string[]).some((v) => typeof v === 'string' && /docker\.sock\}?:/.test(v));
        expect(sock, `${f}: ${name}`).toBe(name === 'docker-proxy');
      }
    }
    expect(workers.services['docker-proxy'].network_mode).toBe('none');
  });

  it('workers sit on an internal network with core, and reach core\'s egress proxy', () => {
    expect(workers.networks.workers).toMatchObject({ name: 'dop-workers', internal: true });
    expect(workers.services.core.networks).toContain('workers');
    expect(workers.services.core.environment.DOP_WORKER_NETWORK).toBe('dop-workers');
    expect(workers.services['docker-proxy'].command).toEqual(expect.arrayContaining(['--network', 'dop-workers']));
    const [host, port] = new URL(workers.services.core.environment.DOP_EGRESS_URL).host.split(':');
    expect(host).toBe('core');
    expect(workers.services.core.environment.DOP_EGRESS).toBe(`0.0.0.0:${port}`);
  });

  it('with the keyring, core and the docker-proxy run as one uid, and the volumes are handed to it first', () => {
    expect(keyring.services.core.user).toBe(workers.services['docker-proxy'].user);
    expect(keyring.services.core.depends_on['own-volumes'].condition).toBe('service_completed_successfully');
    const own = keyring.services['own-volumes'];
    expect(own.cap_add).toEqual(['CHOWN', 'DAC_READ_SEARCH']);   // chown -R must list the folders (key is 700)
    expect(own.network_mode).toBe('none');
    const mounts = (own.volumes as string[]).map((v) => v.split(':')[1]);
    for (const v of [...(base.services.core.volumes as string[]), ...(workers.services.core.volumes as string[])]) {
      const [src, dst] = v.split(':');
      if (!src!.startsWith('.')) expect(mounts, `${v} is written by core`).toContain(dst);
    }
  });

  it('core stays hardened and on the host\'s loopback', () => {
    const c = base.services.core;
    expect(c).toMatchObject({ read_only: true, cap_drop: ['ALL'] });
    expect(c.ports).toEqual([expect.stringMatching(/^127\.0\.0\.1:/)]);
  });
});

describe('Kubernetes manifests', () => {
  const core = docs('kubernetes/base/core.yaml');
  const workers = docs('kubernetes/base/workers.yaml');
  const find = (d: Doc[], kind: string, name?: string) => d.find((x) => x.kind === kind && (!name || x.metadata.name === name));

  it('kustomization takes both', () => {
    expect(docs('kubernetes/kustomization.yaml')[0]!.resources).toEqual(['base']);
    expect(docs('kubernetes/base/kustomization.yaml')[0]!.resources).toEqual(['core.yaml', 'workers.yaml']);
  });

  it('core runs as the service account and label the workers manifest grants and lets in', () => {
    const dep = find(core, 'Deployment')!;
    const ns = dep.metadata.namespace;
    const pod = dep.spec.template;
    const sa = pod.spec.serviceAccountName;
    expect(find(core, 'ServiceAccount', sa)?.metadata.namespace).toBe(ns);
    expect(find(workers, 'RoleBinding')!.subjects).toEqual([{ kind: 'ServiceAccount', name: sa, namespace: ns }]);
    const label = pod.metadata.labels.app;
    expect(find(workers, 'Service', 'dop-egress')!.spec.selector).toEqual({ app: label });
    const toCore = find(workers, 'NetworkPolicy', 'workers-egress-only')!.spec.egress[0].to[0];
    expect(toCore.namespaceSelector.matchLabels['kubernetes.io/metadata.name']).toBe(ns);
    expect(toCore.podSelector.matchLabels.app).toBe(label);
    expect(dep.spec).toMatchObject({ replicas: 1, strategy: { type: 'Recreate' } });
  });

  it('core reaches the workers\' namespace and its egress Service as configured', () => {
    const c = find(core, 'Deployment')!.spec.template.spec.containers[0];
    const env = Object.fromEntries((c.env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
    expect(env.DOP_WORKERS).toBe('kubernetes');
    expect(find(workers, 'Namespace')!.metadata.name).toBe(env.DOP_WORKER_NAMESPACE);
    const svc = find(workers, 'Service', 'dop-egress')!;
    const u = new URL(env.DOP_EGRESS_URL!);
    expect(u.hostname.split('.').slice(0, 2)).toEqual([svc.metadata.name, svc.metadata.namespace]);
    expect(Number(u.port)).toBe(svc.spec.ports[0].port);
    expect(env.DOP_EGRESS).toBe(`0.0.0.0:${svc.spec.ports[0].targetPort}`);
  });

  it('core meets Pod Security "restricted" and keeps secrets out of the manifest', () => {
    const spec = find(core, 'Deployment')!.spec.template.spec;
    expect(spec.securityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
    expect(spec.containers[0].securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    expect(find(core, 'Namespace')!.metadata.labels['pod-security.kubernetes.io/enforce']).toBe('restricted');
    expect(find(core, 'Secret')).toBeUndefined();
    // no addresses of anybody's network: only "all interfaces" and loopback
    const ips = [...read('kubernetes/base/core.yaml').matchAll(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g)].map((m) => m[0]);
    expect(ips.filter((ip) => ip !== '0.0.0.0' && !ip.startsWith('127.'))).toEqual([]);
  });
});

describe('pollers in their own containers and pods', () => {
  // Kubernetes names carry the dop- prefix; the compose services keep the short ones
  const GROUPS: Record<string, string> = { 'dop-pollers-intakes': 'intakes', 'dop-pollers-sources': 'sources', 'dop-pollers-checks': 'checks' };
  const COMPOSE = Object.fromEntries(Object.entries(GROUPS).map(([n, g]) => [n.replace(/^dop-/, ''), g]));

  it('compose: one service per group from core\'s image, each with its own token file; only the receiver publishes, on loopback', () => {
    const base = docs('compose.yaml')[0]!;
    const p = docs('compose.pollers.yaml')[0]!;
    expect(p.services.core.environment).toMatchObject({ DOP_POLLERS: 'external', DOP_INTERNAL_LISTEN: '0.0.0.0:8771', DOP_POLLER_TOKENS_DIR: '/op/pollers' });
    expect(p.services.core.ports).toBeUndefined();                  // the internal port stays on the compose network
    for (const [name, g] of Object.entries(COMPOSE)) {
      const s = p.services[name];
      expect(s.image, name).toBe(base.services.core.image);
      expect(s.command, name).toEqual(['server', 'poller', '--core', 'http://core:8771', '--group', g, '--pod', name, '--token-file', `/op/pollers/${g}`]);
      expect(s, name).toMatchObject({ read_only: true, cap_drop: ['ALL'] });
      expect(s.ports, name).toBeUndefined();
      expect(s.volumes, name).toEqual(['pollers:/op/pollers:ro']);  // never the data volume: core is the only one with the database
    }
    const r = p.services.receiver;
    expect(r.command).toEqual(expect.arrayContaining(['server', 'receiver', '--token-file', '/op/pollers/receiver']));
    expect(r.ports).toEqual([expect.stringMatching(/^127\.0\.0\.1:8772:8772$/)]);
    for (const [name, s] of Object.entries(p.services as Record<string, Doc>)) {
      expect(JSON.stringify(s.volumes ?? []), name).not.toMatch(/docker\.sock|data:\/op\/data|\.\/|^\//);
      expect(s.network_mode, name).toBeUndefined();               // no host network: the same on macOS
    }
  });

  it('Kubernetes: one Deployment per group with its own token Secret, service account and NetworkPolicy; core takes all four tokens', () => {
    const k = docs('kubernetes/pollers/kustomization.yaml')[0]!;
    expect(k.resources).toEqual(['../base', 'pollers.yaml']);
    const d = docs('kubernetes/pollers/pollers.yaml');
    const find = (kind: string, name: string) => d.find((x) => x.kind === kind && x.metadata.name === name);
    for (const [name, what] of [...Object.entries(GROUPS), ['dop-receiver', 'receiver']]) {
      const dep = find('Deployment', name)!;
      const spec = dep.spec.template.spec;
      expect(dep.spec.replicas, name).toBe(what === 'receiver' ? 2 : 1);      // the receiver is stateless: two
      const c = spec.containers[0];
      expect(c.args.slice(0, 2), name).toEqual(['server', what === 'receiver' ? 'receiver' : 'poller']);
      if (what !== 'receiver') expect(c.args, name).toEqual(expect.arrayContaining(['--group', what]));
      expect(c.args, name).toEqual(expect.arrayContaining(['--core', 'http://dop-core-internal:8771']));
      expect(spec.volumes.find((v: Doc) => v.name === 'token').secret.secretName, name).toBe(`dop-poller-${what}`);
      expect(spec.serviceAccountName, name).toBe(name);
      expect(find('ServiceAccount', name), name).toBeTruthy();
      expect(spec.securityContext, name).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } });
      expect(c.securityContext, name).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
      expect(dep.spec.template.metadata.labels['devops-operator/role'], name).toBe('poller');
      const np = find('NetworkPolicy', name)!;
      expect(np.spec.podSelector.matchLabels.app, name).toBe(dep.spec.template.metadata.labels.app);
      expect(np.spec.policyTypes, name).toEqual(['Ingress', 'Egress']);
      expect(np.spec.egress[0], name).toEqual({ to: [{ podSelector: { matchLabels: { app: 'dop-core' } } }], ports: [{ protocol: 'TCP', port: 8771 }] });
    }
    expect(find('ServiceAccount', 'dop-pollers-intakes')!.automountServiceAccountToken).toBe(false);
    expect(find('ServiceAccount', 'dop-receiver')!.automountServiceAccountToken).toBe(false);
    expect(find('ServiceAccount', 'dop-pollers-checks')!.automountServiceAccountToken).toBe(false);
    const inner = find('NetworkPolicy', 'dop-core-internal-from-pollers')!;
    expect(inner.spec.ingress[0]).toEqual({ from: [{ podSelector: { matchLabels: { 'devops-operator/role': 'poller' } } }], ports: [{ protocol: 'TCP', port: 8771 }] });
    const patch = docs('kubernetes/pollers/core-external.yaml')[0]!;
    const c = patch.spec.template.spec.containers[0];
    const env = Object.fromEntries((c.env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
    expect(env).toEqual({ DOP_POLLERS: 'external', DOP_INTERNAL_LISTEN: '0.0.0.0:8771', DOP_POLLER_TOKENS_DIR: '/op/pollers' });
    const proj = patch.spec.template.spec.volumes[0].projected.sources.map((s: Doc) => [s.secret.name, s.secret.items[0].path]);
    expect(proj).toEqual([['dop-poller-intakes', 'intakes'], ['dop-poller-sources', 'sources'], ['dop-poller-checks', 'checks'], ['dop-poller-receiver', 'receiver']]);
    expect(d.find((x) => x.kind === 'Secret')).toBeUndefined();
  });

  it('DOP_POLLER_EGRESS=proxy: the pollers\' policies allow only core (internal port, egress proxy) and DNS; core lets them in on 3128', () => {
    const k = docs('kubernetes/pollers-egress-proxy/kustomization.yaml')[0]!;
    expect(k.resources).toEqual(['../pollers', 'proxy-from-pollers.yaml']);
    expect(k.patches.filter((p: Doc) => p.path === 'pollers-egress.yaml').map((p: Doc) => p.target.name).sort()).toEqual(['dop-pollers-checks', 'dop-pollers-intakes', 'dop-pollers-sources']);
    const [op] = docs('kubernetes/pollers-egress-proxy/pollers-egress.yaml')[0] as unknown as Doc[];
    expect(op!.op).toBe('replace');
    expect(op!.path).toBe('/spec/egress');
    expect(JSON.stringify(op!.value)).not.toMatch(/ipBlock|0\.0\.0\.0/);
    expect(op!.value[0]).toEqual({ to: [{ podSelector: { matchLabels: { app: 'dop-core' } } }], ports: [{ protocol: 'TCP', port: 8771 }, { protocol: 'TCP', port: 3128 }] });
    expect(op!.value[1].ports).toEqual([{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }]);
    expect(op!.value).toHaveLength(2);
    const env = docs('kubernetes/pollers-egress-proxy/core-proxy.yaml')[0]!.spec.template.spec.containers[0].env;
    expect(env).toEqual([{ name: 'DOP_POLLER_EGRESS', value: 'proxy' }]);
    const np = docs('kubernetes/pollers-egress-proxy/proxy-from-pollers.yaml')[0]!;
    expect(np.spec.ingress).toEqual([{ from: [{ podSelector: { matchLabels: { 'devops-operator/role': 'poller' } } }], ports: [{ protocol: 'TCP', port: 3128 }] }]);
    // the proxy port is the one core's egress proxy listens on
    const coreEnv = Object.fromEntries((docs('kubernetes/base/core.yaml').find((d) => d.kind === 'Deployment')!.spec.template.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
    expect(coreEnv.DOP_EGRESS).toBe('0.0.0.0:3128');
    // compose: the pollers on an internal network with core alone
    const c = docs('compose.pollers-proxy.yaml')[0]!;
    expect(c.services.core.environment).toEqual({ DOP_POLLER_EGRESS: 'proxy', DOP_POLLER_EGRESS_URL: 'http://core:3128' });
    for (const n of Object.keys(COMPOSE)) expect(c.services[n].networks, n).toEqual(['pollers']);
    expect(c.services.receiver).toBeUndefined();
    expect(c.networks.pollers.internal).toBe(true);
    expect(docs('compose.workers.yaml')[0]!.services.core.environment.DOP_EGRESS).toBe('0.0.0.0:3128');
  });
});

describe('the knowledge worker in its own container and pod (SPEC §5.22.8)', () => {
  it('compose: core\'s image, its own token file read only, no data volume, no port; core runs it external', () => {
    const base = docs('compose.yaml')[0]!;
    const p = docs('compose.knowledge-worker.yaml')[0]!;
    expect(p.services.core.environment).toMatchObject({ DOP_KNOWLEDGE_WORKER: 'external', DOP_INTERNAL_LISTEN: '0.0.0.0:8771', DOP_KNOWLEDGE_TOKEN_FILE: '/op/knowledge/token' });
    expect(p.services.core.ports).toBeUndefined();
    const s = p.services['knowledge-worker'];
    expect(s.image).toBe(base.services.core.image);
    expect(s.command).toEqual(['server', 'knowledge-worker', '--core', 'http://core:8771', '--pod', 'knowledge-worker', '--token-file', '/op/knowledge/token']);
    expect(s).toMatchObject({ read_only: true, cap_drop: ['ALL'] });
    expect(s.ports).toBeUndefined();
    expect(s.volumes).toEqual(['knowledge-worker:/op/knowledge:ro']);
    expect(s.network_mode).toBeUndefined();
  });

  it('Kubernetes: one Deployment with its own token Secret, service account (no API token) and NetworkPolicy; core takes its token', () => {
    const k = docs('kubernetes/knowledge-worker/kustomization.yaml')[0]!;
    expect(k.resources).toEqual(['../base', 'knowledge-worker.yaml']);
    const d = docs('kubernetes/knowledge-worker/knowledge-worker.yaml');
    const find = (kind: string, name: string) => d.find((x) => x.kind === kind && x.metadata.name === name);
    const dep = find('Deployment', 'dop-knowledge-worker')!;
    expect(dep.spec.replicas).toBe(1);
    const spec = dep.spec.template.spec;
    const c = spec.containers[0];
    expect(c.args.slice(0, 2)).toEqual(['server', 'knowledge-worker']);
    expect(c.securityContext).toEqual({ allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] } });
    expect(c.resources.limits).toEqual({ cpu: '250m', memory: '192Mi' });
    expect(spec.volumes.find((v: Doc) => v.name === 'token').secret.secretName).toBe('dop-knowledge-worker');
    expect(spec.serviceAccountName).toBe('dop-knowledge-worker');
    expect(find('ServiceAccount', 'dop-knowledge-worker')!.automountServiceAccountToken).toBe(false);
    const np = find('NetworkPolicy', 'dop-knowledge-worker')!;
    expect(np.spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(np.spec.egress[0]).toEqual({ to: [{ podSelector: { matchLabels: { app: 'dop-core' } } }], ports: [{ protocol: 'TCP', port: 8771 }] });
    const patch = docs('kubernetes/knowledge-worker/core-knowledge.yaml')[0]!;
    const env = Object.fromEntries((patch.spec.template.spec.containers[0].env as { name: string; value: string }[]).map((e) => [e.name, e.value]));
    expect(env).toEqual({ DOP_KNOWLEDGE_WORKER: 'external', DOP_INTERNAL_LISTEN: '0.0.0.0:8771', DOP_KNOWLEDGE_TOKEN_FILE: '/op/knowledge/token' });
    expect(d.find((x) => x.kind === 'Secret')).toBeUndefined();
  });
});
