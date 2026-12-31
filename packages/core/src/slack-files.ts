/**
 * Files posted in a task's Slack thread, and in the message that started it, become files of the task (SPEC §7.1), the
 * same way the ticket's attachments do: kept in the one cache of ticket-media.ts with its limits (10 MB a file, 50 MB a
 * task, Jira's and Slack's together), served by the same address with the same rules (pictures of four types inline,
 * everything else a download). Each file is an audit row `slack.file` (`id`, `name`, `mime`, `size`, `stored`, `why`,
 * `author`, `created`, `channel`, `ts`, `thread`, `link`, `text` for a snippet or text file, `deleted`), read by the task
 * page and, later, by its timeline; no table of the state changes.
 *
 * - Read with the bot's own token: `files.info` for what a file is, its `url_private_download` with the token as
 *   `Authorization: Bearer` for the bytes, only from a host of slack.com. The bot needs the scope `files:read`; without
 *   it a file is listed as "no access (needs files:read)" and tried again at the next look.
 * - A file is written down once: a second look (a restart, the thread read again) finds it known.
 * - A file deleted in Slack (the `file_deleted` event, its message deleted, its tombstone in the thread, or gone from
 *   the thread when it is read again) is marked deleted and its bytes leave the cache.
 */
import type { StateStore } from '@devops-operator/state';
import { SlackError, type SlackWeb } from './slack.js';
import type { MediaItem, TicketMedia } from './ticket-media.js';

export const FILES_SCOPE = 'files:read';
export const NO_ACCESS = `no access (needs ${FILES_SCOPE})`;
/** The text of a snippet or a text file shown in the page, in characters. */
export const SLACK_TEXT_MAX = 16 * 1024;
export const TEXT_CUT = '\n… (cut here: download the file for the rest)';
const DELETED = 'deleted in Slack';
/** Slack's answers that mean the bot may not read files. */
const DENIED = new Set(['missing_scope', 'no_permission', 'not_allowed_token_type', 'access_denied', 'not_authed']);
const GONE = new Set(['file_deleted', 'file_not_found']);

/** A file as Slack gives it in a message or from files.info. */
export interface SlackFile {
  id: string;
  name?: string;
  title?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  mode?: string;
  user?: string;
  created?: number;
  permalink?: string;
  url_private?: string;
  url_private_download?: string;
  is_external?: boolean;
}

/** A message of a thread, as far as its files go. */
export interface FileMessage { channel: string; ts: string; thread_ts?: string; user?: string; bot_id?: string; files?: SlackFile[] }

/** GET the bytes of a file with the bot token; refused above maxBytes (an error with status 413). */
export type SlackDownload = (url: string, token: string, maxBytes: number) => Promise<Buffer>;

type GetLike = (url: string, init: { method: string; headers: Record<string, string>; redirect?: string }) => Promise<{ status: number; headers: { get(name: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Only Slack's own hosts get the bot token. */
export function slackHost(url: string): boolean {
  try { const u = new URL(url); return u.protocol === 'https:' && (u.hostname === 'slack.com' || u.hostname.endsWith('.slack.com')); } catch { return false; }
}

const fail = (message: string, extra: { status?: number; denied?: string }) => Object.assign(new Error(message), extra);

/** The default download: fetch, capped by Content-Length and by what came; Slack's sign-in page means no access. */
export function slackDownload(get: GetLike = globalThis.fetch as unknown as GetLike): SlackDownload {
  return async (url, token, maxBytes) => {
    if (!slackHost(url)) throw fail('not a Slack address', {});
    const r = await get(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` }, redirect: 'follow' });
    if (r.status === 401 || r.status === 403) throw fail(`Slack answered ${r.status}`, { denied: NO_ACCESS });
    if (r.status >= 400) throw fail(`Slack answered ${r.status}`, { status: r.status });
    // without files:read Slack answers with its sign-in page, not the file
    if (/text\/html/i.test(r.headers.get('content-type') ?? '')) throw fail('Slack sent a page, not the file', { denied: NO_ACCESS });
    const len = Number(r.headers.get('content-length'));
    if (Number.isFinite(len) && len > maxBytes) throw fail(`${len} bytes, more than ${maxBytes}`, { status: 413 });
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw fail(`more than ${maxBytes} bytes`, { status: 413 });
    return buf;
  };
}

const TEXT_TYPES = /^(?:text\/|application\/(?:json|x-yaml|yaml|xml|x-sh|x-shellscript|javascript|x-javascript|toml|x-ndjson|sql)\b)/i;

/** The text of a snippet or a text file, capped; undefined for anything else (a picture, a binary). */
export function fileText(f: { mime?: string; mode?: string }, body: Buffer): string | undefined {
  if (f.mode !== 'snippet' && !TEXT_TYPES.test(f.mime ?? '')) return undefined;
  const head = body.subarray(0, Math.min(body.length, 8192));
  if (head.includes(0)) return undefined;
  const s = body.subarray(0, SLACK_TEXT_MAX * 4).toString('utf8');
  return s.length > SLACK_TEXT_MAX ? `${s.slice(0, SLACK_TEXT_MAX - TEXT_CUT.length)}${TEXT_CUT}` : s;
}

export interface SlackFilesOptions {
  web: Pick<SlackWeb, 'call'>;
  token: () => Promise<string>;
  media: TicketMedia;
  store: Pick<StateStore, 'auditOf'>;
  botUserId: string;
  download?: SlackDownload;
  log?: (s: string) => void;
  /** One look at a task's files at a time, shared by every connection: no file is written down twice. */
  queue?: Map<string, Promise<unknown>>;
}

export interface FilesTaken { stored: string[]; skipped: string[]; errors: string[]; deleted: string[] }

export class SlackFiles {
  private readonly download: SlackDownload;
  private readonly queue: Map<string, Promise<unknown>>;
  constructor(private readonly o: SlackFilesOptions) {
    this.download = o.download ?? slackDownload();
    this.queue = o.queue ?? new Map();
  }

  /** Runs fn after the task's earlier looks. */
  private serial<T>(task: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queue.get(task) ?? Promise.resolve();
    const p = prev.then(fn, fn);
    const tail = p.catch(() => undefined);
    this.queue.set(task, tail);
    void tail.then(() => { if (this.queue.get(task) === tail) this.queue.delete(task); });
    return p;
  }

  /** The files of one message of the task (its thread, or a message that names it). */
  fromMessage(task: string, m: FileMessage): Promise<FilesTaken> {
    return this.serial(task, () => this.take(task, [m]));
  }

  /**
   * Read the task's thread again (conversations.replies, its first message included): files not known yet are kept,
   * files known from this thread that are gone or tombstoned are marked deleted. A read that fails changes nothing.
   */
  readThread(task: string, channel: string, thread: string): Promise<FilesTaken> {
    return this.serial(task, async () => {
      const msgs: FileMessage[] = [];
      let cursor: string | undefined;
      let complete = false;
      for (let page = 0; page < 10; page++) {
        const r = await this.o.web.call<{ messages?: FileMessage[]; has_more?: boolean; response_metadata?: { next_cursor?: string } }>('conversations.replies', {
          channel, ts: thread, limit: 200, ...(cursor ? { cursor } : {}),
        });
        msgs.push(...(r.messages ?? []).map((x) => ({ ...x, channel, thread_ts: x.thread_ts ?? thread })));
        cursor = r.response_metadata?.next_cursor || undefined;
        if (!cursor || !r.has_more) { complete = true; break; }
      }
      const out = await this.take(task, msgs);
      if (!complete) return out;
      const present = new Set(msgs.filter((x) => !this.fromBot(x)).flatMap((x) => (x.files ?? []).filter((f) => f.mode !== 'tombstone').map((f) => f.id)));
      for (const row of this.o.media.list(task, 'slack')) {
        if (row.deleted || row.channel !== channel || row.thread !== thread || present.has(row.id)) continue;
        if (this.o.media.gone(task, row.id, 'slack', 'slack', DELETED)) out.deleted.push(row.id);
      }
      return out;
    });
  }

  /** A file deleted in Slack (the file_deleted event, or its message deleted): marked on every task that has it. */
  gone(fileId: string): string[] {
    const tasks = new Set<string>();
    for (const r of this.o.store.auditOf(['slack.file'])) if (r.task && (r.data as { id?: string })?.id === fileId) tasks.add(r.task);
    return [...tasks].filter((t) => this.o.media.gone(t, fileId, 'slack', 'slack', DELETED));
  }

  private fromBot(m: FileMessage): boolean { return !!m.bot_id || m.user === this.o.botUserId; }

  private async take(task: string, msgs: FileMessage[]): Promise<FilesTaken> {
    const out: FilesTaken = { stored: [], skipped: [], errors: [], deleted: [] };
    const known = new Map(this.o.media.list(task, 'slack').map((r) => [r.id, r]));
    const items: MediaItem[] = [];
    const urls = new Map<string, string>();
    const modes = new Map<string, string>();
    for (const m of msgs) {
      if (this.fromBot(m)) continue;
      for (const f of m.files ?? []) {
        if (!f?.id || urls.has(f.id) || items.some((x) => x.id === f.id)) continue;
        if (f.mode === 'tombstone') { if (this.o.media.gone(task, f.id, 'slack', 'slack', DELETED)) out.deleted.push(f.id); continue; }
        const was = known.get(f.id);
        if (was && !was.retry) continue;
        const item = await this.item(f, m);
        if (!item) continue;
        if (item.url) urls.set(f.id, item.url);
        if (item.mode) modes.set(f.id, item.mode);
        items.push(item.item);
      }
    }
    if (!items.length) return out;
    const token = await this.o.token();
    const r = await this.o.media.take(task, 'slack', items, async (id, max) => {
      const url = urls.get(id);
      if (!url) throw fail('Slack gave no address for this file', { denied: NO_ACCESS });
      return this.download(url, token, max);
    }, { source: 'slack', where: 'Slack', text: (it, body) => fileText({ mime: it.mimeType, ...(modes.get(it.id) ? { mode: modes.get(it.id)! } : {}) }, body) });
    for (const e of r.errors) this.o.log?.(`slack: ${task}: file ${e}`);
    return { ...out, ...r };
  }

  /** What a file is (files.info, else what the message says) and where its bytes are. Undefined: deleted already. */
  private async item(f: SlackFile, m: FileMessage): Promise<{ item: MediaItem; url?: string; mode?: string } | undefined> {
    let info: SlackFile = f;
    let denied: string | undefined;
    try {
      info = { ...f, ...(await this.o.web.call<{ file: SlackFile }>('files.info', { file: f.id })).file };
    } catch (e) {
      const code = e instanceof SlackError ? e.code : '';
      if (GONE.has(code)) return undefined;
      if (DENIED.has(code)) denied = NO_ACCESS;
      else throw e;
    }
    const name = (info.name || info.title || f.id).slice(0, 255);
    const mime = String(info.mimetype || 'application/octet-stream').slice(0, 100);
    const thread = m.thread_ts ?? m.ts;
    const item: MediaItem = {
      id: f.id, filename: name, mimeType: mime, size: Number(info.size) || 0,
      ...(info.user ?? m.user ? { author: (info.user ?? m.user)! } : {}), ...(info.created ? { created: info.created * 1000 } : {}),
      extra: { channel: m.channel, ts: m.ts, thread, ...(info.permalink && /^https:\/\//.test(info.permalink) ? { link: info.permalink } : {}) },
      ...(denied ? { denied } : {}),
      ...(info.is_external ? { skip: 'kept outside Slack: open it in Slack' } : info.mode === 'hidden_by_limit' ? { skip: 'hidden by Slack (the workspace\'s file limit)' } : {}),
    };
    const url = info.url_private_download || info.url_private;
    return { item, ...(url ? { url } : {}), ...(info.mode ? { mode: info.mode } : {}) };
  }
}
