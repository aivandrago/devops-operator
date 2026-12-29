/**
 * Where dop's releases are and what is in them (docs/upgrade.md): the same files install.sh reads.
 *
 *   <base>/latest/VERSION            the newest stable version (edge/VERSION: the newest edge build)
 *   <base>/v<version>/SHA256SUMS     the checksums of the release's files
 *   <base>/v<version>/dop-<os>-<arch>, images.digests, CHANGELOG.md, SHA256SUMS.sigstore.json (when the release has them)
 *
 * The base is DOP_BASE (as for install.sh), else the public release server. Used by `dop update`, `dop local update`
 * and by the dashboard's "a new dop is out" line (/api/release), which asks at most once a day and never when the
 * install is air-gapped (DOP_AIR_GAPPED=1) or the check is off (DOP_UPDATE_CHECK=off).
 *
 * Node's own modules only: the client binary carries this file.
 */
import { createHash } from 'node:crypto';

export const RELEASE_BASE = 'https://registry.hypersurgery.dev/dop/releases/download';
/** The upgrade guide, in the install kit and the repository. */
export const UPGRADE_DOCS = 'docs/upgrade.md';
export type Channel = 'stable' | 'edge';

interface Env { [k: string]: string | undefined }

export function releaseBase(env: Env = process.env): string {
  return (env.DOP_BASE?.trim() || RELEASE_BASE).replace(/\/+$/, '');
}

/** The files of the release server: null when a file is not there (404); a network error throws. */
export interface Feed {
  readonly base: string;
  get(path: string): Promise<Uint8Array | null>;
}

export function httpFeed(base: string, fetchFn: typeof fetch = fetch, timeoutMs = 60_000): Feed {
  return {
    base,
    async get(path) {
      // GitHub keeps the newest release at …/releases/latest/download/<file> (as install.sh)
      const url = /^https:\/\/github\.com\/.*\/releases\/download$/.test(base) && path.startsWith('latest/')
        ? `${base.replace(/\/download$/, '')}/latest/download/${path.slice('latest/'.length)}`
        : `${base}/${path}`;
      const r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
  };
}

const text = (b: Uint8Array) => new TextDecoder().decode(b);

// ---------------------------------------------------------------- versions
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
export const isVersion = (v: string) => SEMVER.test(v);

/** -1, 0 or 1, as semver orders them (a pre-release before its release). */
export function compareVersions(a: string, b: string): number {
  const x = SEMVER.exec(a), y = SEMVER.exec(b);
  if (!x || !y) return a === b ? 0 : a < b ? -1 : 1;
  for (let i = 1; i <= 3; i++) { const d = Number(x[i]) - Number(y[i]); if (d) return d < 0 ? -1 : 1; }
  if (!x[4] || !y[4]) return x[4] ? -1 : y[4] ? 1 : 0;
  const p = x[4].split('.'), q = y[4].split('.');
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const m = /^\d+$/.test(p[i]!) && /^\d+$/.test(q[i]!) ? Number(p[i]) - Number(q[i]) : p[i]! < q[i]! ? -1 : p[i]! > q[i]! ? 1 : 0;
    if (m) return m < 0 ? -1 : 1;
  }
  return 0;
}

/** The newest version of a channel: latest/VERSION (stable) or edge/VERSION. */
export async function latestVersion(feed: Feed, channel: Channel = 'stable'): Promise<string> {
  const b = await feed.get(`${channel === 'edge' ? 'edge' : 'latest'}/VERSION`);
  if (!b) throw new Error(`the release server has no ${channel} version (${feed.base}/${channel === 'edge' ? 'edge' : 'latest'}/VERSION)`);
  const v = text(b).trim();
  if (!isVersion(v)) throw new Error(`the ${channel} version "${v.slice(0, 40)}" is not a version (a wrong page?)`);
  return v;
}

// ---------------------------------------------------------------- checksums
export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** SHA256SUMS as file -> checksum. */
export function parseSums(s: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of s.split('\n')) { const r = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(l.trim()); if (r) m.set(r[2]!, r[1]!); }
  return m;
}

/** A file of the release checked against SHA256SUMS: refused when it is not listed or differs. */
export function checked(sums: Map<string, string>, file: string, b: Uint8Array): Uint8Array {
  const want = sums.get(file);
  if (!want) throw new Error(`${file} is not in the release's SHA256SUMS: refused`);
  const got = sha256(b);
  if (got !== want) throw new Error(`checksum mismatch for ${file} (want ${want.slice(0, 16)}…, got ${got.slice(0, 16)}…): refused, nothing changed`);
  return b;
}

/** images.digests: one `<registry>/<name>@sha256:<digest>` per line -> name -> the line. */
export function parseDigests(s: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of s.split('\n').map((x) => x.trim()).filter(Boolean)) {
    const r = /^(?:[^\s@]+\/)?([a-z0-9._-]+)@sha256:[0-9a-f]{64}$/.exec(l);
    if (r) m.set(r[1]!, l);
  }
  return m;
}

// ---------------------------------------------------------------- release notes
export interface NoteItem { title: string; step: boolean; text: string }
export interface VersionNotes { version: string; date?: string; items: NoteItem[] }

/** Words that mark an item a person must act on: "Needs a step from you" (docs/release.md), or a breaking change. */
const STEP = /needs a step from you|breaking change|action required/i;

/** The parts of CHANGELOG.md for the versions after `from`, up to and with `to`, newest first. */
export function notesBetween(md: string, from: string, to: string): VersionNotes[] {
  const out: VersionNotes[] = [];
  let cur: VersionNotes | undefined, item: string[] | undefined, stepHead = false;
  const close = () => {
    if (cur && item) {
      const t = item.join(' ').replace(/\s+/g, ' ').trim();
      const bold = /^\*\*(.+?)\*\*/.exec(t);
      cur.items.push({ title: (bold ? bold[1]! : t.length > 110 ? `${t.slice(0, 107)}…` : t).replace(/\s*[.:]$/, ''), step: stepHead || STEP.test(t), text: t });
    }
    item = undefined;
  };
  for (const l of md.split('\n')) {
    const v = /^## \[([^\]]+)\](?:\s*-\s*(\S+))?/.exec(l);
    if (v) {
      close(); stepHead = false;
      const ver = v[1]!;
      cur = isVersion(ver) && compareVersions(ver, from) > 0 && compareVersions(ver, to) <= 0 ? { version: ver, ...(v[2] ? { date: v[2] } : {}), items: [] } : undefined;
      if (cur) out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^###\s/.test(l)) { close(); stepHead = STEP.test(l); continue; }
    if (/^- /.test(l)) { close(); item = [l.slice(2)]; continue; }
    if (item && /^\s+\S/.test(l)) item.push(l.trim());
    else if (item && !l.trim()) close();
  }
  close();
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/** The notes as lines for the terminal: each version's items by their titles, what needs a step from you in full. */
export function notesLines(notes: VersionNotes[], max = 12): string[] {
  const out: string[] = [];
  for (const n of notes) {
    out.push(`  ${n.version}${n.date ? ` (${n.date})` : ''}`);
    const steps = n.items.filter((i) => i.step), rest = n.items.filter((i) => !i.step);
    for (const s of steps) out.push(`    ! ${s.text.replace(/\*\*/g, '')}`);
    for (const r of rest.slice(0, max)) out.push(`    - ${r.title}`);
    if (rest.length > max) out.push(`    … and ${rest.length - max} more`);
    if (!n.items.length) out.push('    (no notes)');
  }
  return out;
}

// ---------------------------------------------------------------- the dashboard's check (/api/release)
export type InstallKind = 'local' | 'kubernetes' | 'compose';

export interface ReleaseView {
  current: string;
  latest: string | null;
  newer: boolean;
  checkedAt: number | null;
  install: InstallKind;
  /** Why nothing was asked: the install is air-gapped, or the check is off. */
  off?: 'air-gapped' | 'off';
  error?: string;
  notes: { version: string; date?: string; items: { title: string; step: boolean }[] }[];
  /** How to update this install: the command (local) and the guide. */
  command?: string;
  docs: string;
}

export function installKind(env: Env = process.env): InstallKind {
  if (env.DOP_INSTALL === 'local') return 'local';
  if (env.KUBERNETES_SERVICE_HOST) return 'kubernetes';
  return 'compose';
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * The newest stable release, read at most once a day (also after a failure: no retry storm), only when someone opens
 * the dashboard and has the line on; no call at all while DOP_AIR_GAPPED=1 or DOP_UPDATE_CHECK=off.
 */
export class ReleaseCheck {
  private last: { at: number; latest: string | null; error?: string; notes: ReleaseView['notes'] } | undefined;
  private inflight: Promise<void> | undefined;
  constructor(private readonly o: { current: string; env?: Env; feed?: Feed; now?: () => number }) {}

  private env() { return this.o.env ?? process.env; }

  off(): 'air-gapped' | 'off' | undefined {
    const e = this.env();
    if (/^(1|true|yes|on)$/i.test(e.DOP_AIR_GAPPED?.trim() ?? '')) return 'air-gapped';
    if (/^(0|false|no|off)$/i.test(e.DOP_UPDATE_CHECK?.trim() ?? '')) return 'off';
    return undefined;
  }

  async view(): Promise<ReleaseView> {
    const now = (this.o.now ?? Date.now)();
    const install = installKind(this.env());
    const base: ReleaseView = { current: this.o.current, latest: null, newer: false, checkedAt: null, install, notes: [], docs: UPGRADE_DOCS, ...(install === 'local' ? { command: 'dop local update' } : {}) };
    const off = this.off();
    if (off) return { ...base, off };
    if (!this.last || now - this.last.at >= DAY) {
      this.inflight ??= this.read(now).finally(() => { this.inflight = undefined; });
      await this.inflight;
    }
    const l = this.last!;
    return { ...base, latest: l.latest, newer: !!l.latest && compareVersions(l.latest, this.o.current) > 0, checkedAt: l.at, notes: l.notes, ...(l.error ? { error: l.error } : {}) };
  }

  private async read(now: number): Promise<void> {
    const feed = this.o.feed ?? httpFeed(releaseBase(this.env()), fetch, 15_000);
    try {
      const latest = await latestVersion(feed, 'stable');
      let notes: ReleaseView['notes'] = [];
      if (compareVersions(latest, this.o.current) > 0) {
        const md = await feed.get(`v${latest}/CHANGELOG.md`).catch(() => null);
        if (md) notes = notesBetween(text(md), this.o.current, latest).map((n) => ({ version: n.version, ...(n.date ? { date: n.date } : {}), items: n.items.slice(0, 20).map((i) => ({ title: i.title, step: i.step })) }));
      }
      this.last = { at: now, latest, notes };
    } catch (e) {
      this.last = { at: now, latest: null, error: (e as Error).message.slice(0, 200), notes: [] };
    }
  }
}
