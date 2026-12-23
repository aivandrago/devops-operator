/**
 * Database clients (ToolServer `type: postgres | mysql | sqlite`, SPEC §5.10.13): the commands core builds and runs
 * for `sql_query`, never the model. The agent gives SQL; core classifies it (policy sql.ts), then runs it with the
 * client of the database (psql, mysql, sqlite3) as a process without a shell, never in core itself: psql and mysql in a
 * short-lived container or pod of the db-runner image (db-runner.ts), sqlite3 in the task's worker (the file is in the
 * checkout):
 *
 * - a read (R) inside a read-only transaction (PostgreSQL `BEGIN READ ONLY` and default_transaction_read_only, MySQL
 *   `START TRANSACTION READ ONLY`, sqlite3 `-readonly`), with a statement timeout and a row and byte cap, as the
 *   read-only user when the login has one;
 * - an approved write (W1) once, as the writing user, in a transaction that is rolled back when it changes more rows
 *   than were approved (PostgreSQL: a DO block that counts with GET DIAGNOSTICS and raises; MySQL and sqlite: a
 *   temporary table whose primary key refuses a second row when the count is over, so the client stops before COMMIT);
 * - an estimate before a write: the plan's rows (EXPLAIN) and, for INSERT, UPDATE, DELETE and MERGE, the rows a dry run
 *   changes in a transaction that is always rolled back.
 *
 * The password goes in the environment of the client (PGPASSWORD, MYSQL_PWD), certificates in files of a private
 * temporary folder that is removed after the run; both reach the runner on its stdin, never in its spec or argv.
 * psql gets the SQL as -c arguments (no meta-commands, no variables), the mysql client runs with --sandbox (no system,
 * source, tee). Results are capped, masked and redacted before the agent sees them.
 */
import { randomBytes } from 'node:crypto';
import type { SqlStatement } from '@devops-operator/policy';
import type { ToolServer } from '@devops-operator/resources';
import { makeRedactor, type Redactor } from './redact.js';
import type { RunResult } from './run.js';

export interface DbLogin { user: string; password?: string; readUser?: string; readPassword?: string; ca?: string; clientCert?: string; clientKey?: string }

/** One client process: argv (no shell), env, and files (CA, client certificate and key) put in a private folder. */
export interface ClientRun {
  argv: string[];
  env: Record<string, string>;
  /** name → content; `{{file:name}}` in argv and env becomes its path. */
  files?: Record<string, string>;
  stdin?: string;
}
export interface ClientResult { code: number | null; stdout: string; stderr: string; truncated: boolean; timedOut: boolean }
/**
 * Runs a client: in a db-runner container or pod (postgres, mysql), or in the task's worker (sqlite, where the checkout
 * is). `dest` is where it connects: the runner's egress is opened to that address and port only.
 */
export type DbExec = (run: ClientRun, o: { timeoutMs: number; maxBytes: number; signal?: AbortSignal; dest?: { host: string; ip: string; port: number } }) => Promise<ClientResult>;

export type DbType = 'postgres' | 'mysql' | 'sqlite';
export const SYSTEM_CA = '/etc/ssl/certs/ca-certificates.crt';
export const DEFAULT_MAX_ROWS = 200;
const MAX_BYTES = 2 * 1024 * 1024;

/** A database ToolServer as core uses it. */
export interface DbTarget {
  type: DbType;
  host?: string;
  /** The address the host resolved to (PostgreSQL connects there and still checks the certificate against host). */
  hostaddr?: string;
  port?: number;
  database?: string;
  file?: string;
  tls: 'verify-full' | 'verify-ca' | 'require' | 'disable';
  timeoutMs: number;
}

export function targetOf(spec: ToolServer['spec']): DbTarget {
  const d = spec.db ?? {};
  const m = /^(\d+)(s|m|h|d)$/.exec(d.timeout ?? '');
  const timeoutMs = m ? Math.min(Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 's']!, 30 * 60_000) : 30_000;
  return {
    type: spec.type as DbType, ...(d.host ? { host: d.host } : {}), ...(d.port ? { port: d.port } : {}), ...(d.database ? { database: d.database } : {}), ...(d.file ? { file: d.file } : {}),
    tls: d.tls ?? 'verify-full', timeoutMs,
  };
}

// ---------------------------------------------------------------- commands

const nonce = () => randomBytes(6).toString('hex');

/** A dollar-quote tag that does not occur in the text. */
function dollarTag(text: string): string {
  for (;;) { const t = `$dop_${nonce()}$`; if (!text.includes(t)) return t; }
}

function pgEnv(t: DbTarget, user: string, password: string | undefined, login: DbLogin, readOnly: boolean, timeoutMs: number): { env: Record<string, string>; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const opts = [`-c statement_timeout=${timeoutMs}`, '-c lock_timeout=5000', '-c standard_conforming_strings=on', '-c idle_in_transaction_session_timeout=60000', ...(readOnly ? ['-c default_transaction_read_only=on'] : [])];
  const env: Record<string, string> = {
    PGHOST: t.host!, PGPORT: String(t.port ?? 5432), PGDATABASE: t.database!, PGUSER: user, PGCONNECT_TIMEOUT: '10', PGAPPNAME: 'devops-operator', PGOPTIONS: opts.join(' '),
    PGSSLMODE: t.tls, PGCLIENTENCODING: 'UTF8', PGTZ: 'UTC', PSQL_HISTORY: '/dev/null',
  };
  if (t.hostaddr) env.PGHOSTADDR = t.hostaddr;
  if (password) env.PGPASSWORD = password;
  if (t.tls === 'verify-full' || t.tls === 'verify-ca') {
    if (login.ca) { files.ca = login.ca; env.PGSSLROOTCERT = '{{file:ca}}'; } else env.PGSSLROOTCERT = SYSTEM_CA;
  }
  if (login.clientCert && login.clientKey) { files.cert = login.clientCert; files.key = login.clientKey; env.PGSSLCERT = '{{file:cert}}'; env.PGSSLKEY = '{{file:key}}'; }
  return { env, files };
}

function mysqlArgs(t: DbTarget, user: string, login: DbLogin): { argv: string[]; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const tls: string[] = [];
  if (t.tls === 'disable') tls.push('--skip-ssl');
  else {
    tls.push('--ssl');
    if (login.ca) { files.ca = login.ca; tls.push('--ssl-ca={{file:ca}}'); } else if (t.tls !== 'require') tls.push(`--ssl-ca=${SYSTEM_CA}`);
    // the MariaDB client checks the certificate and its name together: verify-ca is checked as verify-full
    tls.push(t.tls === 'require' ? '--skip-ssl-verify-server-cert' : '--ssl-verify-server-cert');
  }
  if (login.clientCert && login.clientKey) { files.cert = login.clientCert; files.key = login.clientKey; tls.push('--ssl-cert={{file:cert}}', '--ssl-key={{file:key}}'); }
  return {
    argv: ['mysql', '--no-defaults', '--batch', '--sandbox', '--quick', '--connect-timeout=10', '--default-character-set=utf8mb4', `--host=${t.host}`, `--port=${t.port ?? 3306}`, `--user=${user}`, `--database=${t.database}`, ...tls],
    files,
  };
}

const SQLITE = ['sqlite3', '-safe', '-bail', '-batch', '-csv', '-header', '-cmd', '.timeout 5000'];

/** The user a read runs as, and the one a write runs as. */
export function usersOf(login: DbLogin): { read: { user: string; password?: string }; write: { user: string; password?: string } } {
  const write = { user: login.user, ...(login.password ? { password: login.password } : {}) };
  return { read: login.readUser ? { user: login.readUser, ...(login.readPassword ? { password: login.readPassword } : {}) } : write, write };
}

/** Reads: one client run, a marker between the results of the statements. */
export function readCommand(t: DbTarget, login: DbLogin | undefined, statements: string[], marker: string, sqliteFile?: string): ClientRun {
  if (t.type === 'postgres') {
    const u = usersOf(login!).read;
    const { env, files } = pgEnv(t, u.user, u.password, login!, true, t.timeoutMs);
    const argv = ['psql', '-X', '-q', '--csv', '-v', 'ON_ERROR_STOP=1', '-v', 'FETCH_COUNT=500', '-c', 'BEGIN TRANSACTION READ ONLY'];
    statements.forEach((s, i) => { if (i) argv.push('-c', `\\echo ${marker}`); argv.push('-c', s); });
    argv.push('-c', 'ROLLBACK');
    return { argv, env, files };
  }
  if (t.type === 'mysql') {
    const u = usersOf(login!).read;
    const { argv, files } = mysqlArgs(t, u.user, login!);
    const stdin = ['START TRANSACTION READ ONLY;', ...statements.flatMap((s, i) => [...(i ? [`SELECT '${marker}' AS dop_marker;`] : []), `${s}\n;`]), 'ROLLBACK;', ''].join('\n');
    return { argv, env: u.password ? { MYSQL_PWD: u.password } : {}, files, stdin };
  }
  const script = statements.map((s, i) => `${i ? `SELECT '${marker}' AS dop_marker;\n` : ''}${s}\n;`).join('\n');
  return { argv: [...SQLITE, '-readonly', sqliteFile!, script], env: {} };
}

/** An approved write, at most `bound` rows (null: no bound, it is not a statement that changes rows). */
export function writeCommand(t: DbTarget, login: DbLogin | undefined, s: Pick<SqlStatement, 'text' | 'dml' | 'transactional'>, bound: number | null, sqliteFile?: string, dryRun = false): ClientRun {
  const sql = s.text;
  if (t.type === 'postgres') {
    const u = usersOf(login!).write;
    const { env, files } = pgEnv(t, u.user, u.password, login!, false, t.timeoutMs);
    const base = ['psql', '-X', '-q', '--csv', '-v', 'ON_ERROR_STOP=1'];
    if (!s.transactional) return { argv: [...base, '-c', sql], env, files };
    const inner = dollarTag(sql);
    const outer = dollarTag(sql + inner);
    const check = bound !== null && !dryRun ? `IF n > ${bound} THEN RAISE EXCEPTION 'dop-bound: % rows, more than the approved ${bound}: rolled back', n; END IF; ` : '';
    const end = dryRun ? `RAISE EXCEPTION 'dop-dry-run: %', n; ` : `RAISE NOTICE 'dop-rows: %', n; `;
    const block = `DO ${outer} DECLARE n bigint; BEGIN EXECUTE ${inner}${sql}${inner}; GET DIAGNOSTICS n = ROW_COUNT; ${check}${end}END ${outer}`;
    return { argv: [...base, '-c', block], env, files };
  }
  const table = `dop_bound_${nonce()}`;
  if (t.type === 'mysql') {
    const u = usersOf(login!).write;
    const { argv, files } = mysqlArgs(t, u.user, login!);
    const env: Record<string, string> = u.password ? { MYSQL_PWD: u.password } : {};
    // MySQL commits DDL by itself: no transaction, no bound
    if (!s.dml) return { argv, env, files, stdin: `${sql}\n;\nSELECT ROW_COUNT() AS dop_rows;\n` };
    const lines = dryRun
      ? ['START TRANSACTION;', `${sql}\n;`, 'SELECT ROW_COUNT() AS dop_rows;', 'ROLLBACK;']
      : [`CREATE TEMPORARY TABLE ${table} (k INT PRIMARY KEY);`, 'START TRANSACTION;', `${sql}\n;`, 'SET @dop_n = ROW_COUNT();', 'SELECT @dop_n AS dop_rows;',
        ...(bound !== null ? [`INSERT INTO ${table} VALUES (0), (IF(@dop_n <= ${bound}, 1, 0));`] : []), 'COMMIT;'];
    return { argv, env, files, stdin: `${lines.join('\n')}\n` };
  }
  // sqlite: changes() counts the last INSERT, UPDATE or DELETE
  const lines = dryRun
    ? ['BEGIN;', `${sql}\n;`, 'SELECT changes() AS dop_rows;', 'ROLLBACK;']
    : [`CREATE TEMP TABLE ${table} (k INTEGER PRIMARY KEY);`, ...(s.transactional ? ['BEGIN;'] : []), `${sql}\n;`, 'SELECT changes() AS dop_rows;',
      ...(bound !== null && s.dml ? [`INSERT INTO ${table} VALUES (0), (CASE WHEN changes() <= ${bound} THEN 1 ELSE 0 END);`] : []), ...(s.transactional ? ['COMMIT;'] : [])];
  return { argv: [...SQLITE, sqliteFile!, lines.join('\n')], env: {} };
}

/** The plan of a write, for its estimate (PostgreSQL and MySQL): run like a read, as the writing user. */
export function explainCommand(t: DbTarget, login: DbLogin, sql: string): ClientRun | undefined {
  if (t.type === 'postgres') {
    const u = usersOf(login).write;
    const { env, files } = pgEnv(t, u.user, u.password, login, true, Math.min(t.timeoutMs, 15_000));
    return { argv: ['psql', '-X', '-q', '--csv', '-v', 'ON_ERROR_STOP=1', '-c', 'BEGIN TRANSACTION READ ONLY', '-c', `EXPLAIN (FORMAT JSON) ${sql}`, '-c', 'ROLLBACK'], env, files };
  }
  if (t.type === 'mysql') {
    const u = usersOf(login).write;
    const { argv, files } = mysqlArgs(t, u.user, login);
    return { argv, env: u.password ? { MYSQL_PWD: u.password } : {}, files, stdin: `EXPLAIN ${sql}\n;\n` };
  }
  return undefined;
}

// ---------------------------------------------------------------- output

export interface Table { columns: string[]; rows: (string | null)[][] }

/** CSV as psql --csv and sqlite3 -csv write it; an unquoted empty field is NULL. */
export function parseCsv(text: string): (string | null)[][] {
  const rows: (string | null)[][] = [];
  let row: (string | null)[] = [];
  let i = 0;
  const n = text.length;
  if (!n) return rows;
  for (;;) {
    let v: string | null;
    if (text[i] === '"') {
      let j = i + 1;
      let s = '';
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) { s += text.slice(j); j = n; break; }
        s += text.slice(j, q);
        if (text[q + 1] === '"') { s += '"'; j = q + 2; continue; }
        j = q + 1;
        break;
      }
      v = s;
      i = j;
    } else {
      let j = i;
      while (j < n && text[j] !== ',' && text[j] !== '\n' && text[j] !== '\r') j++;
      v = j === i ? null : text.slice(i, j);
      i = j;
    }
    row.push(v);
    if (i >= n) { rows.push(row); break; }
    if (text[i] === ',') { i++; continue; }
    if (text[i] === '\r') i++;
    if (text[i] === '\n') i++;
    rows.push(row);
    row = [];
    if (i >= n) break;
  }
  return rows;
}

/** The mysql client's --batch output: tab-separated, \t \n \\ \0 escaped, NULL as NULL. */
export function parseBatch(text: string): (string | null)[][] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const un = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : c === '0' ? '\0' : c));
  return lines.map((l) => l.split('\t').map((f) => (f === 'NULL' ? null : un(f))));
}

/** The results of a read, one table per statement, split at the markers. */
export function readTables(type: DbType, stdout: string, marker: string): Table[] {
  const parse = type === 'mysql' ? parseBatch : parseCsv;
  const parts = type === 'postgres' ? stdout.split(`${marker}\n`) : stdout.split(new RegExp(`dop_marker\\r?\\n${marker}\\r?\\n`));
  return parts.map((p) => { const rows = parse(p); return { columns: (rows[0] ?? []).map((c) => c ?? ''), rows: rows.slice(1) }; });
}

/** The rows the write changed, as the client printed them (dop-rows notice, or the dop_rows column). */
export function rowsOf(type: DbType, r: ClientResult): number | undefined {
  if (type === 'postgres') { const m = /dop-(?:rows|dry-run): (\d+)/.exec(r.stderr); return m ? Number(m[1]) : undefined; }
  const m = type === 'mysql' ? /(?:^|\n)dop_rows\n(\d+)/.exec(r.stdout) : /(?:^|\n)dop_rows\r?\n(\d+)/.exec(r.stdout);
  return m ? Number(m[1]) : undefined;
}

/** The rows the plan expects (EXPLAIN): the top plan, or the scan under a ModifyTable. */
export function planRows(type: DbType, r: ClientResult): number | undefined {
  if (r.code !== 0) return undefined;
  if (type === 'postgres') {
    try {
      const cell = parseCsv(r.stdout)[1]?.[0];
      const plan = (JSON.parse(cell ?? '') as { Plan?: { 'Plan Rows'?: number; Plans?: { 'Plan Rows'?: number }[] } }[])[0]?.Plan;
      const n = plan?.['Plan Rows'] || plan?.Plans?.[0]?.['Plan Rows'];
      return typeof n === 'number' ? n : undefined;
    } catch { return undefined; }
  }
  const t = parseBatch(r.stdout);
  const at = (t[0] ?? []).indexOf('rows');
  const n = at >= 0 ? Number(t[1]?.[at]) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/** What the client said when it failed, short: the error lines, never the command (it holds no secret, but is long). */
export function clientError(r: ClientResult): string {
  if (r.timedOut) return 'it took too long: stopped (the timeout of the ToolServer, db.timeout)';
  const lines = r.stderr.split('\n').map((l) => l.trim()).filter((l) => l && !/^(NOTICE|DETAIL|HINT|CONTEXT|PL\/pgSQL function|SQL statement)/.test(l) && !/^psql: warning/.test(l));
  return (lines.slice(0, 4).join(' ').slice(0, 800) || `the client ended with code ${r.code}`).replace(/^psql:[^:]*:\d+: /, '');
}

// ---------------------------------------------------------------- masking

const SECRET_PARTS = new Set(['password', 'passwd', 'pwd', 'pass', 'secret', 'secrets', 'token', 'tokens', 'apikey', 'credential', 'credentials', 'salt', 'hash', 'otp', 'totp', 'ssn',
  'iban', 'cvv', 'cvc', 'email', 'emails', 'mail', 'phone', 'phones', 'mobile', 'msisdn', 'passport', 'dob', 'birthdate', 'birthday', 'pin', 'pan', 'jwt', 'cookie', 'session']);
const SECRET_PAIRS = ['api_key', 'private_key', 'card_number', 'card_no', 'e_mail', 'access_key', 'secret_key', 'birth_date', 'tax_id', 'refresh_token', 'access_token'];
export const MASK = '•••';

/** Does a column's name look like a secret or personal data? */
export function sensitiveColumn(name: string): boolean {
  const norm = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const parts = norm.split(/[^a-z0-9]+/).filter(Boolean);
  if (parts.some((p) => SECRET_PARTS.has(p))) return true;
  const joined = parts.join('_');
  return SECRET_PAIRS.some((p) => joined.includes(p));
}
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Mask the cells of sensitive columns (unless `visible` names them) and e-mail addresses anywhere. */
export function maskTable(t: Table, visible: string[] = []): { table: Table; masked: string[] } {
  const show = new Set(visible.map((v) => v.toLowerCase()));
  const hide = t.columns.map((c) => sensitiveColumn(c) && !show.has(c.toLowerCase()));
  const masked = t.columns.filter((_, i) => hide[i]);
  return { table: { columns: t.columns, rows: t.rows.map((r) => r.map((v, i) => (v === null ? null : hide[i] ? MASK : show.has((t.columns[i] ?? '').toLowerCase()) ? v : v.replace(EMAIL, `${MASK}@${MASK}`)))) }, masked };
}

/** A table as text for the agent: a header, rows with | between cells, long cells cut. */
export function tableText(t: Table, maxRows: number, more = false): string {
  const cell = (v: string | null) => (v === null ? 'NULL' : (v.length > 300 ? `${v.slice(0, 300)}…` : v).replace(/\r?\n/g, '\\n').replace(/\|/g, '\\|'));
  const shown = t.rows.slice(0, maxRows);
  const cut = t.rows.length > maxRows || more;
  if (!t.columns.length) return '(no result set)';
  return [t.columns.join(' | '), ...shown.map((r) => r.map(cell).join(' | ')),
    `(${shown.length} ${shown.length === 1 ? 'row' : 'rows'}${cut ? `; more rows were cut: at most ${maxRows}, narrow the query (WHERE, LIMIT, fewer columns)` : ''})`].join('\n');
}

/** sqlite3 in the task's worker (the checkout is there): argv only, no files, no stdin. */
export function workerDbExec(pool: { run(task: string, argv: string[], opts: { redact: Redactor; timeoutSec?: number; signal?: AbortSignal; grant?: { env?: Record<string, string> } }): Promise<RunResult> }, task: string): DbExec {
  return async (run, o) => {
    if (Object.keys(run.files ?? {}).length || run.stdin) throw new Error('only argv runs in a worker here');
    const r = await pool.run(task, run.argv, { redact: makeRedactor(), timeoutSec: Math.max(5, Math.ceil(o.timeoutMs / 1000)), ...(o.signal ? { signal: o.signal } : {}), ...(Object.keys(run.env).length ? { grant: { env: run.env } } : {}) });
    return { code: r.code, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated, timedOut: r.timedOut };
  };
}
