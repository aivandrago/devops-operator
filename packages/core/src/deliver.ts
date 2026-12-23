/**
 * Copies a stored credential into one named Kubernetes Secret of an external agent (ToolServer `deliver`, SPEC §5.10.5).
 * For credentials the other side must hold itself, like a token its own tools use. The Secret must exist already: core may
 * patch that one name and can neither create nor list Secrets. Runs on every tick and writes only when something changed.
 */
import type { Catalogue, ToolServer } from '@devops-operator/resources';
import type { StateStore } from '@devops-operator/state';
import type { KubeApi } from './k8s.js';

export interface DelivererOptions {
  store: StateStore;
  catalogue: () => Catalogue;
  workspace: string;
  kube?: KubeApi;
  /** The value, and a mark that changes with it (never the value). */
  credential(name: string, usedFor: string): { value: string; version: number };
  now?: () => number;
}

const RETRY_MS = 10 * 60_000;

export class Deliverer {
  private readonly done = new Map<string, string>();
  private readonly failed = new Map<string, { why: string; until: number; mark: string }>();
  constructor(private readonly o: DelivererOptions) {}

  /** How many Secrets the ToolServers of this workspace that are on ask to be kept filled. */
  targets(): number {
    const cat = this.o.catalogue();
    const off = cat.toolServersOff(this.o.workspace);
    return cat.ofKind('ToolServer').filter((e) => e.resource && !off.has(e.name) && e.workspace === this.o.workspace).reduce((n, e) => n + ((e.resource as ToolServer).spec.deliver?.length ?? 0), 0);
  }

  async tick(): Promise<{ delivered: string[]; errors: string[] }> {
    const out = { delivered: [] as string[], errors: [] as string[] };
    const now = (this.o.now ?? Date.now)();
    const cat = this.o.catalogue();
    const off = cat.toolServersOff(this.o.workspace);
    for (const e of cat.ofKind('ToolServer')) {
      if (!e.resource || off.has(e.name) || e.workspace !== this.o.workspace) continue;
      for (const d of (e.resource as ToolServer).spec.deliver ?? []) {
        const at = `${d.namespace}/${d.secret}`;
        const id = `${e.name}:${at}:${d.key}`;
        let mark = `${d.credential}`;
        try {
          const c = this.o.credential(d.credential, `${e.name} (Secret ${at})`);
          mark = `${d.credential}:${c.version}`;
          if (this.done.get(id) === mark) continue;
          const f = this.failed.get(id);
          if (f && f.mark === mark && now < f.until) continue;
          if (!this.o.kube) throw new Error('core does not run in a Kubernetes cluster, or its pod has no service account token');
          const r = await this.o.kube.mergePatch(`/api/v1/namespaces/${d.namespace}/secrets/${d.secret}`, { data: { [d.key]: Buffer.from(c.value, 'utf8').toString('base64') } });
          if (r.status === 404) throw new Error(`there is no Secret ${at}: make it first (kubectl -n ${d.namespace} create secret generic ${d.secret})`);
          if (r.status === 403) throw new Error(`core may not change the Secret ${at}: give its service account "patch" on that one name`);
          if (r.status >= 300) throw new Error(`the Kubernetes API answered ${r.status}`);
          this.done.set(id, mark);
          this.failed.delete(id);
          this.o.store.audit({ actor: 'core', kind: 'secret.delivered', data: { workspace: this.o.workspace, server: e.name, credential: d.credential, version: c.version, secret: at, key: d.key } });
          out.delivered.push(`${d.credential} → ${at}`);
        } catch (x) {
          const why = (x as Error).message;
          const f = this.failed.get(id);
          if (f && f.why === why && f.mark === mark && now < f.until) continue;
          this.failed.set(id, { why, until: now + RETRY_MS, mark });
          this.o.store.audit({ actor: 'core', kind: 'secret.not-delivered', data: { workspace: this.o.workspace, server: e.name, credential: d.credential, secret: at, why } });
          out.errors.push(`${d.credential} → ${at}: ${why}`);
        }
      }
    }
    return out;
  }
}
