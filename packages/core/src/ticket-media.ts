/**
 * The files of a task kept for its page: the ticket's (Jira attachments: screenshots in the description and in
 * comments, logs, diagrams) and those posted in its Slack thread (slack-files.ts). A copy, not the record: the bytes
 * are a cache on disk beside the profile (`<data>/<profile>/ticket-media/`), which the tracker or Slack can give again;
 * what was kept or left out, and why, is in the audit (`ticket.attachment` for Jira, `slack.file` for Slack), so no
 * table of the state changes. The limits are one budget for the task, whatever the source.
 *
 * Limits: a file of at most `fileMax` (default 10 MiB), at most `taskMax` (default 50 MiB) for one task. A file above
 * either is listed with the reason and a link to the ticket; it is never read. Only pictures of a few known types are
 * shown in the page; every other file is downloaded as bytes (never shown as a page of this site).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StateStore } from '@devops-operator/state';
import type { JiraAttachment } from './jira.js';

export const MEDIA_FILE_MAX = 10 * 1024 * 1024;
export const MEDIA_TASK_MAX = 50 * 1024 * 1024;
/** Pictures the task page shows; an SVG (it may carry script) and every other type is a download. */
export const PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Where a file came from, and the audit kind its rows are kept in. */
export type MediaSource = 'jira' | 'slack';
export const MEDIA_KINDS: Record<MediaSource, string> = { jira: 'ticket.attachment', slack: 'slack.file' };
/** A file id: Jira's are numbers, Slack's F and capitals or digits. Both make safe file names. */
export const MEDIA_ID = /^(?:\d{1,20}|F[A-Z0-9]{6,24})$/;

export interface MediaRow {
  id: string;
  /** Jira or Slack; a row without one is Jira's (written before Slack files were kept). */
  source?: MediaSource;
  name: string;
  mime: string;
  size: number;
  /** Kept here: the page shows (a picture) or offers it. */
  stored: boolean;
  /** Why it was not kept. */
  why?: string;
  author?: string;
  created?: number;
  /** Deleted where it came from (Slack): no longer kept here, its bytes are gone. */
  deleted?: boolean;
  /** Not kept for want of access (a scope): tried again at the next look, written down again only when that changes. */
  retry?: boolean;
  /** A text file or snippet: its text, capped, shown in the page like a comment. */
  text?: string;
  /** Where to open it at the source (a Slack permalink). */
  link?: string;
  /** Slack: the message it was posted in, and that message's thread. */
  channel?: string;
  ts?: string;
  thread?: string;
}

/** A file to keep: Jira's attachment, or a Slack file with the fields its row carries. */
export interface MediaItem {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  author?: string;
  created?: number;
  /** Fields the row carries as they are (Slack: link, channel, ts, thread). */
  extra?: Pick<MediaRow, 'link' | 'channel' | 'ts' | 'thread'>;
  /** Why it cannot be read now (no access): listed with this reason, tried again later. */
  denied?: string;
  /** Why it is not to be read at all (kept outside Slack, hidden by a plan limit): listed once with this reason. */
  skip?: string;
}

export interface TakeOptions {
  /** Default jira. */
  source?: MediaSource;
  /** Where a person opens what is not kept: "the ticket" (Jira), "Slack". */
  where?: string;
  /** The text of a kept file to show in the page, or undefined (not a text file). */
  text?: (item: MediaItem, body: Buffer) => string | undefined;
}

export interface TicketMediaOptions {
  /** The folder of the cache, e.g. <data>/<profile>/ticket-media. */
  dir: string;
  store: Pick<StateStore, 'audit' | 'auditOf'>;
  fileMax?: number;
  taskMax?: number;
}

const mb = (n: number) => `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;

export class TicketMedia {
  readonly fileMax: number;
  readonly taskMax: number;
  constructor(private readonly o: TicketMediaOptions) {
    this.fileMax = o.fileMax ?? MEDIA_FILE_MAX;
    this.taskMax = o.taskMax ?? MEDIA_TASK_MAX;
  }

  /** The folder of one task: a hash of its key, so no key makes a path. */
  private folder(task: string): string { return join(this.o.dir, createHash('sha256').update(task).digest('hex').slice(0, 32)); }

  /** What is known of the task's files, Jira's and Slack's, newest row of each, in the order they came. */
  list(task: string, source?: MediaSource): MediaRow[] {
    const m = new Map<string, MediaRow>();
    const kinds = source ? [MEDIA_KINDS[source]] : Object.values(MEDIA_KINDS);
    for (const r of this.o.store.auditOf(kinds, { task })) {
      const d = r.data as MediaRow;
      if (!d?.id) continue;
      // a later row of the same file replaces it in place: the list keeps the order the files came in
      m.set(d.id, { ...d, source: r.kind === MEDIA_KINDS.slack ? 'slack' : 'jira' });
    }
    return [...m.values()];
  }

  /**
   * A file deleted where it came from: its bytes go from the cache and its row says so. False when it is not known
   * for the task, or already marked.
   */
  gone(task: string, id: string, actor: string, source: MediaSource, why: string): boolean {
    const row = this.list(task, source).find((r) => r.id === id);
    if (!row || row.deleted || !MEDIA_ID.test(id)) return false;
    rmSync(join(this.folder(task), id), { force: true });
    // the row of a deleted file keeps what it was (name, size, where), not its text
    const data: MediaRow = { ...row, stored: false, deleted: true, why };
    delete data.source; delete data.retry; delete data.text;
    this.o.store.audit({ task, actor, kind: MEDIA_KINDS[source], data });
    return true;
  }

  /**
   * Keep the files not kept yet, within the limits. A file that failed to come (Jira down, a network error) is not
   * written down and is tried again at the next look; one above a limit is listed once with the reason.
   */
  async take(task: string, actor: string, items: (JiraAttachment | MediaItem)[], get: (id: string, maxBytes: number) => Promise<Buffer>, o: TakeOptions = {}): Promise<{ stored: string[]; skipped: string[]; errors: string[] }> {
    const source = o.source ?? 'jira';
    const kind = MEDIA_KINDS[source];
    const where = o.where ?? 'the ticket';
    // the budget is the task's, Jira's and Slack's files together
    const all = this.list(task);
    const known = new Map(all.filter((r) => (r.source ?? 'jira') === source).map((r) => [r.id, r]));
    let used = all.filter((r) => r.stored).reduce((n, r) => n + r.size, 0);
    const out = { stored: [] as string[], skipped: [] as string[], errors: [] as string[] };
    for (const it of items) {
      const a = it as MediaItem;
      if (!MEDIA_ID.test(a.id)) continue;
      const was = known.get(a.id);
      if (was && !was.retry) continue;
      const row: MediaRow = { id: a.id, name: a.filename, mime: a.mimeType, size: a.size, stored: false, ...(a.author ? { author: a.author } : {}), ...(a.created ? { created: a.created } : {}), ...(a.extra ?? {}) };
      const skip = (why: string, retry = false) => {
        // no access again, for the same reason: nothing new to write down
        if (!(was && was.why === why && retry)) this.o.store.audit({ task, actor, kind, data: { ...row, why, ...(retry ? { retry: true } : {}) } });
        out.skipped.push(a.id);
      };
      if (a.denied) { skip(a.denied, true); continue; }
      if (a.skip) { skip(a.skip); continue; }
      if (a.size > this.fileMax) { skip(`larger than ${mb(this.fileMax)} (${mb(a.size)}): open it in ${where}`); continue; }
      if (used + a.size > this.taskMax) { skip(`the files of this task are kept up to ${mb(this.taskMax)}: open it in ${where}`); continue; }
      let body: Buffer;
      try { body = await get(a.id, this.fileMax); } catch (e) {
        if ((e as { status?: number }).status === 413) { skip(`larger than ${mb(this.fileMax)}: open it in ${where}`); continue; }
        const denied = (e as { denied?: string }).denied;
        if (denied) { skip(denied, true); continue; }
        out.errors.push(`${a.id}: ${(e as Error).message}`);
        continue;
      }
      if (used + body.length > this.taskMax) { skip(`the files of this task are kept up to ${mb(this.taskMax)}: open it in ${where}`); continue; }
      const dir = this.folder(task);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, a.id);
      writeFileSync(`${path}.tmp`, body, { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
      used += body.length;
      const text = o.text?.(a, body);
      this.o.store.audit({ task, actor, kind, data: { ...row, size: body.length, stored: true, ...(text !== undefined ? { text } : {}) } });
      out.stored.push(a.id);
    }
    return out;
  }

  /** A kept file and how to serve it: a picture inline, anything else as a download. */
  read(task: string, id: string): { row: MediaRow; body: Buffer; inline: boolean } | undefined {
    if (!MEDIA_ID.test(id)) return undefined;
    const row = this.list(task).find((r) => r.id === id && r.stored);
    if (!row) return undefined;
    const path = join(this.folder(task), id);
    if (!existsSync(path)) return undefined;
    return { row, body: readFileSync(path), inline: PREVIEW_TYPES.has(row.mime.toLowerCase()) };
  }
}
