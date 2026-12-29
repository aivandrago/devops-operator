/**
 * A person's own helper (`dop helper`, docs/cli-credentials.md §dop under a separate user or in podman): when dop runs
 * as another user (a service account, rootless Podman under it, a container without the host helper), it cannot see
 * the sign-ins of the person, and must not: they are in the person's own account. The person runs `dop connect` in
 * their own terminal, as themselves; what they share is kept in ~/.config/dop/helper.json (sources only, never a
 * value), and `dop helper` answers dop over a unix socket the person shares with dop's user:
 *
 * - `cli-scan`: the person's sign-ins, only those they shared (metadata only, like the host helper's);
 * - `secret`: the value of a shared sign-in, at use time, asked from the CLI (gh rotates, dop follows);
 * - nothing else: no file scan, no memory, no host-config resolve. Every call is audited in
 *   ~/.local/state/dop/helper-audit.jsonl (time, call, source, type, result; never a value).
 *
 * It works only while it runs: when it does not, dop says "helper offline" on the credential and on Health.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Credential, SourceRef } from '@devops-operator/resources';
import { describeSource, sameSource, type CliScan } from './cli-creds.js';
import { HostHelperError, LocalHostHelper, type HelperHello, type HostHelper, type Resolved } from './host-helper.js';
import type { Discovery, MemoryCandidate, MemorySkip } from './discover.js';

export interface Shared { source: SourceRef; type: Credential['spec']['type']; title?: string; at: number }
export interface HelperConfig { version: 1; shared: Shared[]; socket?: string }

export const helperConfigPath = (home: string) => join(home, '.config', 'dop', 'helper.json');
export const helperAuditPath = (home: string) => join(home, '.local', 'state', 'dop', 'helper-audit.jsonl');

export function readHelperConfig(home: string): HelperConfig {
  try {
    const j = JSON.parse(readFileSync(helperConfigPath(home), 'utf8')) as Partial<HelperConfig>;
    return { version: 1, shared: Array.isArray(j.shared) ? j.shared.filter((x) => x && typeof x === 'object' && x.source && typeof x.type === 'string') : [], ...(typeof j.socket === 'string' ? { socket: j.socket } : {}) };
  } catch { return { version: 1, shared: [] }; }
}

/** Add (or with `remove`, take away) sign-ins the helper may answer for; the file is the person's own, mode 0600. */
export function writeShared(home: string, add: Shared[], o: { remove?: SourceRef[]; socket?: string } = {}): HelperConfig {
  const c = readHelperConfig(home);
  const shared = c.shared.filter((s) => !add.some((a) => sameSource(a.source, s.source) && a.type === s.type) && !(o.remove ?? []).some((r) => sameSource(r, s.source)));
  const next: HelperConfig = { version: 1, shared: [...shared, ...add], ...(o.socket ?? c.socket ? { socket: o.socket ?? c.socket! } : {}) };
  const p = helperConfigPath(home);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(`${p}.tmp`, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
  return next;
}

export class PersonHelper implements HostHelper {
  constructor(private readonly o: { inner: LocalHostHelper; home: string; log?: (s: string) => void; now?: () => number }) {}
  private shared(): Shared[] { return readHelperConfig(this.o.home).shared; }
  private audit(call: string, x: { source?: SourceRef; type?: string; ok: boolean; error?: string; found?: number }): void {
    const line = { at: new Date((this.o.now ?? Date.now)()).toISOString(), call, ...(x.source ? { source: describeSource(x.source) } : {}), ...(x.type ? { type: x.type } : {}), ok: x.ok, ...(x.found !== undefined ? { found: x.found } : {}), ...(x.error ? { error: x.error.slice(0, 300) } : {}) };
    try { const p = helperAuditPath(this.o.home); mkdirSync(dirname(p), { recursive: true, mode: 0o700 }); appendFileSync(p, JSON.stringify(line) + '\n', { mode: 0o600 }); } catch { /* the audit file is best effort; the log line below still says it */ }
    this.o.log?.(`${call}${line.source ? ` ${line.source}` : ''}${x.type ? ` (${x.type})` : ''}: ${x.ok ? 'ok' : `refused or failed: ${line.error ?? ''}`}`);
  }
  private only(what: string): never { throw new HostHelperError('refused', `${what}: the helper of dop connect answers only for the sign-ins you shared (dop discover runs in your own terminal)`); }
  async scan(): Promise<Discovery> { this.only('scan'); }
  async memory(): Promise<{ candidates: MemoryCandidate[]; skipped: MemorySkip[] }> { this.only('memory'); }
  async resolve(): Promise<Resolved> { this.only('resolve'); }

  async hello(): Promise<HelperHello> { return { ...(await this.o.inner.hello()), person: true, shared: this.shared().length }; }

  /** The shared sign-ins only, as the CLIs see them now (one that is not there any more is "source gone" in dop). */
  async cliScan(o: { skip?: string[] } = {}): Promise<CliScan> {
    const shared = this.shared();
    try {
      const r = await this.o.inner.cliScan(o);
      const items = r.items.filter((i) => { const src = (i.credential?.spec as Credential['spec'] | undefined)?.source; return shared.some((s) => sameSource(s.source, src)); });
      this.audit('cli-scan', { ok: true, found: items.length });
      return { ...r, items };
    } catch (e) { this.audit('cli-scan', { ok: false, error: (e as Error).message }); throw e; }
  }

  async secret(source: SourceRef, type: Credential['spec']['type']): Promise<{ value: string; expiresAt?: number }> {
    if (!this.shared().some((s) => sameSource(s.source, source) && s.type === type)) {
      const err = `${describeSource(source) ?? 'this source'} (${type}) was not shared with dop: run dop connect to share it`;
      this.audit('secret', { source, type, ok: false, error: err });
      throw new HostHelperError('refused', err);
    }
    try {
      const v = await this.o.inner.secret(source, type);
      this.audit('secret', { source, type, ok: true });
      return v;
    } catch (e) { this.audit('secret', { source, type, ok: false, error: (e as Error).message }); throw e; }
  }
}
