/**
 * Step outputs (SPEC §8): a playbook step whose result core writes itself. The agent drafts it with the tools here,
 * which write nothing; core checks the draft and then posts the comment, opens the pull request, makes the repository,
 * sets branch protection or records an access expiry. In dry-run the draft is shown (audit, dashboard) and nothing is
 * written, so a dry run shows exactly what would go out.
 */
import type { StateStore, StepOutput } from '@devops-operator/state';
import type { AgentTool } from './model.js';
import type { ProtectionDraft, PullRequestDraft, RepositoryDraft } from './vcs.js';
import { newPlaceholders, newSecrets, REDACTED_MARK, secretRefusal } from './redact.js';

export interface ExpiryDraft { who: string; what: string; until: number; removal: string }

export interface Draft {
  comment?: string;
  files: { path: string; content: string }[];
  pr?: Omit<PullRequestDraft, 'files'>;
  repository?: RepositoryDraft;
  protection?: ProtectionDraft;
  expiry?: ExpiryDraft;
}

export const MAX_COMMENT = 20_000;
export const MAX_FILES = 20;
/** The largest file content the agent writes itself into a pull request (`stage_file` with `content`), in bytes. */
export const MAX_FILE = 256 * 1024;
/**
 * The largest text file the agent changes in a checkout and puts into a pull request as it is there (`read_file`,
 * `edit_file`, `stage_file` without content), in bytes: a built page of a few MB (#334). What the model reads of it
 * stays bounded by the read and search answers (file-tools.ts).
 */
export const MAX_CHANGE_FILE = 4 * 1024 * 1024;
/** A byte limit in words: 4 MiB, 256 KiB. */
export const sizeText = (bytes: number): string => (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0 ? `${bytes / 1024 / 1024} MiB` : `${bytes / 1024} KiB`);
const DAY = 86_400_000;
/** An access grant ends at the latest after this; "forever" is not a choice (P1). */
export const MAX_EXPIRY_DAYS = 365;
export const EXPIRY_NOTICE_MS = 7 * DAY;

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const BRANCH = /^(?!\/)(?!.*\/\/)(?!.*\.\.)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,100}$/;
/** Files that hold credentials by their name: never written, whatever the agent drafts. */
export const SECRET_FILE = /(^|\/)(\.env(\.(?!example$|sample$|template$)[^/]*)?|\.netrc|\.npmrc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|[^/]*\.(pem|key|p12|pfx|jks|kdbx|tfstate|tfvars))$/i;

const str = (props: Record<string, string>, required: string[]): AgentTool['schema'] => ({ type: 'object', properties: Object.fromEntries(Object.entries(props).map(([k, description]) => [k, { type: 'string' as const, description }])), required, additionalProperties: false });

export function checkRepo(repo: string, what = 'repo'): string {
  const r = repo.trim();
  if (!REPO.test(r) || r.split('/').some((x) => /^\.+$/.test(x))) throw new Error(`${what} is owner/name`);
  return r;
}
export function checkPath(path: string): string {
  const p = path.trim().replace(/^\.\//, '');
  if (!p || p.startsWith('/') || p.split('/').some((x) => x === '' || x === '.' || x === '..')) throw new Error('path is relative to the repository, without . or ..');
  if (p.split('/')[0] === '.git') throw new Error('nothing under .git is written');
  if (SECRET_FILE.test(p)) throw new Error(`${p} looks like a file with credentials: core never writes one`);
  return p;
}

/** `30d`, `2w`, or a date (2027-01-31): the time it ends, checked against the most a grant may last. */
export function parseUntil(v: string, now: number): number {
  const s = v.trim();
  const rel = /^(\d{1,3})\s*(d|w)$/i.exec(s);
  let at: number;
  if (rel) at = now + Number(rel[1]) * (rel[2]!.toLowerCase() === 'w' ? 7 : 1) * DAY;
  else if (/^\d{4}-\d\d-\d\d(T[\d:.]+Z?)?$/.test(s)) at = Date.parse(s.length === 10 ? `${s}T00:00:00Z` : s);
  else throw new Error('until is a number of days (30d), weeks (2w) or a date (2027-01-31)');
  if (!Number.isFinite(at)) throw new Error('until is not a date');
  if (at <= now) throw new Error('until is in the past');
  if (at - now > MAX_EXPIRY_DAYS * DAY) throw new Error(`a grant lasts at most ${MAX_EXPIRY_DAYS} days; ask for a longer one in the ticket, with the reason`);
  return at;
}

/**
 * The tools an agent drafts a step's output with. They write nothing and need no policy: they only fill `draft`.
 * A repository the step is bound to (`output.repo`) cannot be swapped for another.
 */
export function draftTools(output: StepOutput, draft: Draft, o: {
  redact: (s: string) => string; now: () => number; allowed?: (repo: string) => string | undefined;
  /** A file of the task's checkout of `repo` (step checkout), for stage_file without content; undefined: no checkout. */
  checkedOut?: (repo: string, path: string) => Promise<string> | undefined;
  /**
   * A file of `repo` on branch `ref` as the host has it (undefined: no such file), so open_pull_request can tell the
   * agent at once what core would refuse to write. Left out (a dry run): only core's check when it writes.
   */
  baseFile?: (repo: string, ref: string, path: string) => Promise<string | undefined>;
}): AgentTool[] {
  const fail = (e: unknown) => ({ text: `refused: ${o.redact((e as Error).message)}`, isError: true });
  const repoOf = (v: string | undefined, what = 'repo') => {
    const r = checkRepo(v || output.repo || '', what);
    if (output.repo && r.toLowerCase() !== output.repo.toLowerCase()) throw new Error(`this step works on ${output.repo} only`);
    const why = o.allowed?.(r);
    if (why) throw new Error(why);
    return r;
  };
  const text = (v: string | undefined, what: string, max: number) => {
    const t = o.redact((v ?? '').trim());
    if (!t) throw new Error(`${what} is empty`);
    if (t.length > max) throw new Error(`${what} is longer than ${max} characters`);
    return t;
  };
  const tools: Record<StepOutput['kind'], AgentTool[]> = {
    comment: [{
      name: 'ticket_comment',
      description: 'Draft the comment this step puts in the ticket (markdown). Core posts it; in a dry run it is only shown. Call it once; a second call replaces the draft. Never put a secret in it.',
      schema: str({ text: 'the whole comment' }, ['text']),
      run: async (i) => { try { draft.comment = text(i.text, 'the comment', MAX_COMMENT); return { text: 'drafted: core posts it when the step ends' }; } catch (e) { return fail(e); } },
    }],
    'pull-request': [
      {
        name: 'stage_file',
        description: `Put the whole new content of one file into the pull request this step drafts. Call once per file; the same path again replaces it. Leave content out to take the file as it is now in the checkout core made of this repository in your work folder (after your changes there): up to ${sizeText(MAX_CHANGE_FILE)}, while a content you give is at most ${sizeText(MAX_FILE)}. Nothing is written until core opens the pull request.`,
        schema: str({ repo: 'owner/name', path: 'the path in the repository, e.g. src/app.js', content: 'the complete new content of the file; left out: the file as it is in your checkout of the repository' }, ['path']),
        run: async (i) => {
          try {
            const repo = repoOf(i.repo);
            if (draft.pr && draft.pr.repo !== repo) throw new Error(`the pull request is for ${draft.pr.repo}`);
            const path = checkPath(i.path ?? '');
            let raw = i.content;
            const max = raw === undefined ? MAX_CHANGE_FILE : MAX_FILE;
            if (raw === undefined) {
              const read = o.checkedOut?.(repo, path);
              if (!read) throw new Error(`give the content: there is no checkout of ${repo} in this task`);
              raw = await read;
              if (raw.includes('\u0000')) throw new Error(`${path} is a binary file: a pull request of a step holds text files only`);
            }
            // the file goes as it is: redaction is for what the model and people read, never for the file core writes
            // (it turned real code into placeholders, MCP-13). What it would hide is checked against the base instead:
            // here a placeholder the checkout's own file does not have, and in open_pull_request and core's write the rest.
            if (i.content !== undefined && REDACTED_MARK.test(raw)) {
              const own = await o.checkedOut?.(repo, path)?.catch(() => undefined);
              const lines = newPlaceholders(raw, own ?? '');
              if (lines.length) throw new Error(secretRefusal(path, { placeholders: lines, secrets: [] })!.replace('then stage the file again', 'then stage it again without content (core takes the file from your checkout)'));
            }
            const content = raw;
            const hint = i.content === undefined ? '' : `: change it in your checkout and stage it without content (up to ${sizeText(MAX_CHANGE_FILE)})`;
            if (Buffer.byteLength(content) > max) throw new Error(`${path} is larger than ${sizeText(max)}${hint}`);
            const at = draft.files.findIndex((f) => f.path === path);
            if (at < 0 && draft.files.length >= MAX_FILES) throw new Error(`a pull request of a step has at most ${MAX_FILES} files`);
            if (at >= 0) draft.files[at] = { path, content }; else draft.files.push({ path, content });
            (draft as { filesRepo?: string }).filesRepo = repo;
            return { text: `staged ${path} (${Buffer.byteLength(content)} bytes, ${draft.files.length} file${draft.files.length === 1 ? '' : 's'} staged)` };
          } catch (e) { return fail(e); }
        },
      },
      {
        name: 'open_pull_request',
        description: 'Draft the pull request of the staged files: core makes the branch from base, commits the files and opens it. It never merges. In a dry run it is only shown.',
        schema: str({ repo: 'owner/name', base: 'the branch it goes into: the repository\'s default branch (the checkout note names it) unless the ticket names another existing branch; "main" or "master" is taken as the default branch', branch: 'the new branch, e.g. fix/PLAT-1-lockfile', title: 'one line', body: 'what and why, the evidence, and the ticket key' }, ['base', 'branch', 'title', 'body']),
        run: async (i) => {
          try {
            const repo = repoOf(i.repo);
            const staged = (draft as { filesRepo?: string }).filesRepo;
            if (staged && staged !== repo) throw new Error(`the staged files are for ${staged}`);
            const base = (i.base ?? '').trim();
            const branch = (i.branch ?? '').trim();
            if (!BRANCH.test(base)) throw new Error('base is a branch name');
            if (!BRANCH.test(branch)) throw new Error('branch is a branch name of letters, digits and . _ / -');
            if (branch === base) throw new Error('the new branch must differ from base: core never writes to the base branch');
            if (o.baseFile) {
              const why: string[] = [];
              for (const f of draft.files) {
                const before = await o.baseFile(repo, base, f.path).catch(() => null);
                if (before === null) continue; // the host did not answer: core checks again when it writes
                const no = secretRefusal(f.path, newSecrets(f.content, before ?? '', o.redact));
                if (no) why.push(no);
              }
              if (why.length) throw new Error(`${why.join('. ')}. Nothing was drafted: fix the files and call open_pull_request again`);
            }
            draft.pr = { repo, base, branch, title: text(i.title, 'the title', 200).split('\n')[0]!, body: text(i.body, 'the body', MAX_COMMENT) };
            return { text: `drafted: ${branch} → ${base} in ${repo}, ${draft.files.length} file(s); core opens it when the step ends` };
          } catch (e) { return fail(e); }
        },
      },
    ],
    repository: [{
      name: 'create_repository',
      description: 'Draft the new repository: core makes it from the template and gives the team access. In a dry run it is only shown.',
      schema: str({ repo: 'owner/name of the new repository', template: 'owner/name of the template repository', team: 'the team that owns it (slug)', visibility: 'private (default) or public', description: 'one line' }, ['repo', 'template']),
      run: async (i) => {
        try {
          const repo = repoOf(i.repo);
          const template = checkRepo(i.template ?? '', 'template');
          const why = o.allowed?.(template);
          if (why) throw new Error(why);
          if (i.visibility && !['private', 'public'].includes(i.visibility)) throw new Error('visibility is private or public');
          const team = i.team?.trim();
          if (team && !/^[A-Za-z0-9_.-]{1,100}$/.test(team)) throw new Error('team is a team slug');
          draft.repository = { repo, template, private: i.visibility !== 'public', ...(team ? { team } : {}), ...(i.description?.trim() ? { description: o.redact(i.description.trim()).slice(0, 300) } : {}) };
          return { text: `drafted: ${repo} from ${template}${team ? `, owned by ${team}` : ''}` };
        } catch (e) { return fail(e); }
      },
    }],
    'branch-protection': [{
      name: 'protect_branch',
      description: 'Draft the protection of a branch: reviews, required checks, no force push, no deletion. Core sets it; in a dry run it is only shown.',
      schema: str({ repo: 'owner/name', branch: 'usually the default branch', checks: 'required check names, separated by commas', approvals: 'required approving reviews, 1 when left out' }, ['repo', 'branch']),
      run: async (i) => {
        try {
          const repo = repoOf(i.repo);
          const branch = (i.branch ?? '').trim();
          if (!BRANCH.test(branch)) throw new Error('branch is a branch name');
          const approvals = i.approvals ? Number(i.approvals) : 1;
          if (!Number.isInteger(approvals) || approvals < 1 || approvals > 6) throw new Error('approvals is a number from 1 to 6');
          const checks = (i.checks ?? '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 20);
          draft.protection = { repo, branch, checks, approvals };
          return { text: `drafted: ${branch} of ${repo} protected, ${approvals} approval(s), checks ${checks.join(', ') || 'none'}` };
        } catch (e) { return fail(e); }
      },
    }],
    'access-expiry': [{
      name: 'record_expiry',
      description: 'Record when an access grant ends. Core tells the requester a week before and opens a ticket to remove it when it ends. In a dry run it is only shown.',
      schema: str({ who: 'the person or group that has the access', what: 'the grant, as in the IaC change (role, team, group, namespace)', until: 'when it ends: 30d, 2w or a date (2027-01-31); at most a year', removal: 'how it is removed: the file and line, or the group change' }, ['who', 'what', 'until', 'removal']),
      run: async (i) => {
        try {
          draft.expiry = { who: text(i.who, 'who', 200), what: text(i.what, 'what', 500), until: parseUntil(i.until ?? '', o.now()), removal: text(i.removal, 'removal', 2000) };
          return { text: `drafted: ${draft.expiry.what} for ${draft.expiry.who} until ${new Date(draft.expiry.until).toISOString().slice(0, 10)}` };
        } catch (e) { return fail(e); }
      },
    }],
  };
  return tools[output.kind];
}

/** What the draft lacks for its output, or undefined when it is complete. */
export function draftMissing(kind: StepOutput['kind'], d: Draft): string | undefined {
  switch (kind) {
    case 'comment': return d.comment ? undefined : 'no comment was drafted (ticket_comment)';
    case 'pull-request': return !d.pr ? 'no pull request was drafted (open_pull_request)' : !d.files.length ? 'the pull request has no files (stage_file)' : undefined;
    case 'repository': return d.repository ? undefined : 'no repository was drafted (create_repository)';
    case 'branch-protection': return d.protection ? undefined : 'no branch protection was drafted (protect_branch)';
    case 'access-expiry': return d.expiry ? undefined : 'no expiry was recorded (record_expiry)';
  }
}

/** A short line per file for the audit and the dashboard: never the whole content. */
export function fileSummary(files: Draft['files']): { path: string; bytes: number; lines: number }[] {
  return files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content), lines: f.content.split('\n').length }));
}

/**
 * Access expiries (P1): code over the audit, no tokens. A week before a recorded expiry the ticket gets a note; when it
 * ends, a removal ticket is opened for the same requester. Each happens once (`seen`), also after a restart.
 */
export function expiryFollowUps(store: StateStore, intake: (t: { key: string; title: string; body: string; requester?: string }) => unknown, now: number): { noticed: string[]; opened: string[] } {
  const out = { noticed: [] as string[], opened: [] as string[] };
  const rows = store.auditOf(['expiry.recorded']);
  const n = new Map<string, number>();
  for (const r of rows) {
    if (!r.task) continue;
    const i = (n.get(r.task) ?? 0) + 1;
    n.set(r.task, i);
    const d = r.data as { step?: string; who: string; what: string; until: number; removal: string; pr?: string };
    const id = `${r.task}#${r.seq}`;
    const day = new Date(d.until).toISOString().slice(0, 10);
    if (now >= d.until - EXPIRY_NOTICE_MS && now < d.until && !store.hasSeen('expiry-notice', id)) {
      store.audit({ task: r.task, actor: 'core', kind: 'ticket.note', data: { step: d.step ?? 'expiry', text: `The access "${d.what}" for ${d.who} ends on ${day}. Then a ticket opens to remove it. To keep it, open a new access request with the reason.` } });
      store.markSeen('expiry-notice', id);
      out.noticed.push(r.task);
    }
    if (now >= d.until && !store.hasSeen('expiry-due', id)) {
      const key = `${r.task}-expiry-${i}`;
      const requester = store.getTask(r.task)?.requester;
      intake({
        key,
        title: `Remove expired access: ${d.what} for ${d.who}`.slice(0, 200),
        body: [`The access "${d.what}" for ${d.who} was granted in ${r.task} until ${day}, and that time is over.`, `Remove it: ${d.removal}`, d.pr ? `It was added in ${d.pr}.` : '', 'Open the pull request that removes the grant; apply it after review.'].filter(Boolean).join('\n\n'),
        ...(requester ? { requester } : {}),
      });
      store.audit({ task: r.task, actor: 'core', kind: 'expiry.due', data: { step: d.step, removal: key, what: d.what, who: d.who } });
      store.markSeen('expiry-due', id);
      out.opened.push(key);
    }
  }
  return out;
}
