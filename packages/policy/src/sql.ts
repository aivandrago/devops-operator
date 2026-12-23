/**
 * SQL tiers (SPEC §5.10.13): code, not a model, says what a statement given to `sql_query` may do.
 *
 * - **R**: reads (SELECT, WITH … SELECT, VALUES, TABLE, SHOW, DESCRIBE, EXPLAIN without ANALYZE, COPY … TO STDOUT,
 *   PRAGMA reads). Core runs them at once inside a read-only transaction with a timeout and a row and byte cap.
 * - **W1**: writes (INSERT, UPDATE, DELETE, MERGE, REPLACE, DDL, GRANT, REVOKE, VACUUM, REINDEX, CALL, DO, EXPLAIN
 *   ANALYZE of a write, SELECT … FOR UPDATE or INTO, functions that change state such as nextval or
 *   pg_terminate_backend, and anything not recognised). A person approves the exact text; core runs it once.
 * - **never**: refused whoever asks: ALTER SYSTEM, COPY … PROGRAM, COPY from or to a server file, LOAD DATA, INTO
 *   OUTFILE, functions that read server files or run programs, SET ROLE and SESSION AUTHORIZATION, transaction
 *   control (core holds the transaction), session settings, dynamic SQL (EXECUTE, PREPARE), untrusted languages and
 *   superuser grants, client meta-commands (a backslash outside a string, mysql client commands), MySQL executable
 *   comments, sqlite ATTACH and extensions, DROP DATABASE and DROP SCHEMA … CASCADE on production, and several
 *   statements in one call unless all of them read.
 *
 * The tokenizer knows each dialect's comments (nested in PostgreSQL, `#` and the `-- ` rule of MySQL), strings
 * (doubled quotes, E'…' escapes, MySQL backslash escapes), dollar quoting, quoted identifiers ("", ``, []) and `;`.
 * It is strict: an unterminated string, identifier or comment is an error, never a guess.
 */

export type SqlDialect = 'postgres' | 'mysql' | 'sqlite';
export type SqlTier = 'R' | 'W1' | 'never';

export interface SqlToken {
  t: 'word' | 'qident' | 'string' | 'number' | 'punct';
  /** The text as written (a quoted identifier: its name without quotes). */
  v: string;
  /** Words: upper case. */
  up: string;
  start: number;
  end: number;
}

export interface SqlStatement {
  /** The statement exactly as given, without the comments before it and the `;` after it. */
  text: string;
  tier: SqlTier;
  /** What it is, for people: SELECT, UPDATE, CREATE INDEX, EXPLAIN ANALYZE UPDATE… */
  kind: string;
  reason: string;
  /** INSERT, UPDATE, DELETE, MERGE, REPLACE: rows it changes can be counted, bounded and dry-run. */
  dml: boolean;
  /** It may run inside a transaction that is rolled back on failure (PostgreSQL VACUUM, MySQL DDL: no). */
  transactional: boolean;
}

export interface SqlClass {
  tier: SqlTier;
  reason: string;
  statements: SqlStatement[];
}

export class SqlSyntaxError extends Error {}

const WORD0 = /[A-Za-z_\u0080-\uffff]/;
const WORDN = /[A-Za-z0-9_$\u0080-\uffff]/;

/** Split SQL into tokens (comments dropped). Throws SqlSyntaxError on what it cannot read with certainty. */
export function tokenizeSql(sql: string, dialect: SqlDialect): SqlToken[] {
  // MySQL reads a backslash in a string as an escape or as a character depending on the server's sql_mode
  // (NO_BACKSLASH_ESCAPES): where a string ends cannot be known here, so no backslash at all
  if (dialect === 'mysql' && sql.includes('\\')) throw new SqlSyntaxError('a backslash: in MySQL its meaning depends on the server\'s sql_mode; write the value without one (CHAR(92) for a backslash)');
  const out: SqlToken[] = [];
  const n = sql.length;
  let i = 0;
  const push = (t: SqlToken['t'], v: string, start: number, end: number) => out.push({ t, v, up: t === 'word' ? v.toUpperCase() : v, start, end });
  /** A quoted run from i (at the opening quote) to its closing quote; doubled quotes, and backslash escapes when `bs`. */
  const quoted = (q: string, bs: boolean, what: string): number => {
    let j = i + 1;
    for (;;) {
      if (j >= n) throw new SqlSyntaxError(`an unterminated ${what}`);
      const c = sql[j]!;
      if (bs && c === '\\') { j += 2; continue; }
      if (c === q) { if (sql[j + 1] === q) { j += 2; continue; } return j + 1; }
      j++;
    }
  };
  while (i < n) {
    const c = sql[i]!;
    const d = sql[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    // comments
    if (c === '-' && d === '-' && (dialect !== 'mysql' || i + 2 >= n || /[\s\x00-\x1f]/.test(sql[i + 2]!))) {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '#' && dialect === 'mysql') { while (i < n && sql[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') {
      if (dialect === 'mysql' && (sql[i + 2] === '!' || (sql[i + 2] === 'M' && sql[i + 3] === '!'))) throw new SqlSyntaxError('a MySQL executable comment (/*! … */) runs as SQL: write the statement itself');
      let depth = 1;
      let j = i + 2;
      while (depth > 0) {
        if (j >= n) throw new SqlSyntaxError('an unterminated /* comment');
        if (sql[j] === '*' && sql[j + 1] === '/') { depth--; j += 2; continue; }
        if (dialect === 'postgres' && sql[j] === '/' && sql[j + 1] === '*') { depth++; j += 2; continue; }
        j++;
      }
      i = j;
      continue;
    }
    // strings and quoted identifiers
    if (c === '\'') {
      const prev = out.at(-1);
      // E'…' (PostgreSQL escape string): the E must touch the quote
      const esc = dialect === 'mysql' || (dialect === 'postgres' && !!prev && prev.t === 'word' && prev.end === i && /^[eE]$/.test(prev.v));
      const end = quoted('\'', esc, 'string');
      push('string', sql.slice(i, end), i, end);
      i = end;
      continue;
    }
    if (c === '"') {
      const end = quoted('"', dialect === 'mysql', dialect === 'mysql' ? 'string' : 'quoted identifier');
      push(dialect === 'mysql' ? 'string' : 'qident', dialect === 'mysql' ? sql.slice(i, end) : sql.slice(i + 1, end - 1).replace(/""/g, '"'), i, end);
      i = end;
      continue;
    }
    if (c === '`' && dialect !== 'postgres') {
      const end = quoted('`', false, 'quoted identifier');
      push('qident', sql.slice(i + 1, end - 1).replace(/``/g, '`'), i, end);
      i = end;
      continue;
    }
    if (c === '[' && dialect === 'sqlite') {
      const end = sql.indexOf(']', i + 1);
      if (end < 0) throw new SqlSyntaxError('an unterminated [identifier]');
      push('qident', sql.slice(i + 1, end), i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === '$' && dialect === 'postgres') {
      if (d !== undefined && /[0-9]/.test(d)) { let j = i + 1; while (j < n && /[0-9]/.test(sql[j]!)) j++; push('punct', sql.slice(i, j), i, j); i = j; continue; }
      const m = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i, i + 130));
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close < 0) throw new SqlSyntaxError(`an unterminated dollar-quoted string ${tag}`);
        push('string', sql.slice(i, close + tag.length), i, close + tag.length);
        i = close + tag.length;
        continue;
      }
    }
    if (WORD0.test(c) || (c === '$' && dialect !== 'postgres')) {
      let j = i + 1;
      while (j < n && WORDN.test(sql[j]!)) j++;
      push('word', sql.slice(i, j), i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && d !== undefined && /[0-9]/.test(d))) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(sql[j]!)) { if ((sql[j] === 'e' || sql[j] === 'E') && (sql[j + 1] === '+' || sql[j + 1] === '-')) j++; j++; }
      push('number', sql.slice(i, j), i, j);
      i = j;
      continue;
    }
    push('punct', c, i, i + 1);
    i++;
  }
  return out;
}

/** Functions that read server files, reach other servers or run programs. */
const NEVER_FUNCS: Record<SqlDialect, string[]> = {
  postgres: ['pg_read_file', 'pg_read_binary_file', 'pg_ls_dir', 'pg_stat_file', 'pg_file_write', 'pg_file_rename', 'pg_file_unlink', 'pg_file_sync', 'pg_logdir_ls',
    'lo_import', 'lo_export', 'dblink', 'dblink_exec', 'dblink_connect', 'dblink_connect_u', 'dblink_send_query', 'dblink_open', 'pg_promote'],
  mysql: ['load_file', 'sys_exec', 'sys_eval', 'sys_get', 'sys_set'],
  sqlite: ['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer', 'zipfile', 'lsdir'],
};
/** Functions that change state even inside a SELECT. */
const WRITE_FUNCS: Record<SqlDialect, (string | RegExp)[]> = {
  postgres: ['nextval', 'setval', 'pg_terminate_backend', 'pg_cancel_backend', 'pg_reload_conf', 'set_config', 'pg_rotate_logfile', 'pg_switch_wal', 'pg_create_restore_point',
    'pg_logical_emit_message', 'pg_notify', 'lo_create', 'lo_creat', 'lo_unlink', 'lo_put', 'lo_from_bytea', 'lo_truncate', 'pg_backup_start', 'pg_backup_stop', 'pg_start_backup', 'pg_stop_backup',
    'pg_wal_replay_pause', 'pg_wal_replay_resume', 'pg_log_backend_memory_contexts', 'pg_import_system_collations', 'pg_sequence_last_value',
    /^pg_advisory/, /^pg_try_advisory/, /^pg_stat_reset/, /^pg_stat_statements_reset/, /^pg_replication_origin_/, /^pg_create_/, /^pg_drop_/, /^pg_copy_/],
  mysql: ['get_lock', 'release_lock', 'release_all_locks', 'master_pos_wait', 'source_pos_wait'],
  sqlite: [],
};
/** Statement words that write when they appear anywhere in a read (a data-modifying CTE, SELECT … FOR UPDATE). */
const WRITE_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COPY', 'LOCK', 'CALL']);
/** These are also functions in MySQL (INSERT(str,…), REPLACE(…), TRUNCATE(x, d)): followed by "(" they are not writes. */
const ALSO_FUNCS = new Set(['REPLACE', 'TRUNCATE', 'INSERT']);
const DML = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'UPSERT']);
const DDL = new Set(['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'COMMENT', 'GRANT', 'REVOKE', 'RENAME', 'VACUUM', 'REINDEX', 'CLUSTER', 'ANALYZE', 'ANALYSE', 'REFRESH',
  'OPTIMIZE', 'REPAIR', 'CHECK', 'CHECKSUM', 'SECURITY', 'IMPORT', 'REASSIGN', 'CHECKPOINT', 'LISTEN', 'NOTIFY', 'UNLISTEN', 'LOCK', 'UNLOCK', 'CALL', 'DO', 'KILL', 'FLUSH',
  'PURGE', 'HANDLER', 'REINDEX']);
const TXN = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'END', 'SAVEPOINT', 'RELEASE', 'ABORT', 'XA']);
const MYSQL_CLIENT = new Set(['DELIMITER', 'SOURCE', 'SYSTEM', 'PAGER', 'NOPAGER', 'TEE', 'NOTEE', 'CONNECT', 'CHARSET', 'EXIT', 'QUIT', 'GO', 'EGO', 'PRINT', 'PROMPT',
  'REHASH', 'STATUS', 'WARNINGS', 'NOWARNING', 'EDIT', 'HELP', 'CLEAR', 'RESETCONNECTION', 'QUERY_ATTRIBUTES', 'SSL_SESSION_DATA_PRINT']);
const UNTRUSTED_LANGS = /^(c|internal|plpythonu|plpython2u|plpython3u|plperlu|pltclu|plsh|plr|plv8u|pljavau)$/i;
const UNTRUSTED_EXTS = /^(plpythonu|plpython2u|plpython3u|plperlu|pltclu|plsh|adminpack|file_fdw|dblink|postgres_fdw|lo|pg_execute_server_program|untrusted|plr)$/i;
const SERVER_FILE_ROLES = /^(pg_execute_server_program|pg_read_server_files|pg_write_server_files)$/i;
const PRAGMA_READ = new Set(['table_info', 'table_xinfo', 'index_list', 'index_info', 'index_xinfo', 'foreign_key_list', 'foreign_key_check', 'integrity_check', 'quick_check', 'table_list',
  'database_list', 'page_count', 'page_size', 'freelist_count', 'user_version', 'schema_version', 'application_id', 'compile_options', 'journal_mode', 'encoding', 'collation_list',
  'function_list', 'module_list', 'pragma_list', 'auto_vacuum', 'cache_size', 'foreign_keys', 'max_page_count', 'synchronous', 'data_version']);
/** PostgreSQL statements that cannot run inside a transaction block (no rollback, no bound). */
const PG_NO_TXN = (w: string[]): boolean => w[0] === 'VACUUM' || (w[0] === 'CREATE' && (w[1] === 'DATABASE' || w[1] === 'TABLESPACE')) || (w[0] === 'DROP' && (w[1] === 'DATABASE' || w[1] === 'TABLESPACE'))
  || ((w[0] === 'CREATE' || w[0] === 'DROP' || w[0] === 'REINDEX') && w.includes('CONCURRENTLY')) || (w[0] === 'CLUSTER' && w.length === 1) || (w[0] === 'ALTER' && w[1] === 'DATABASE' && w.includes('TABLESPACE'));

interface Ctx { dialect: SqlDialect; production: boolean }

const never = (kind: string, reason: string): Omit<SqlStatement, 'text'> => ({ tier: 'never', kind, reason, dml: false, transactional: false });
const read = (kind: string, reason = 'reads only'): Omit<SqlStatement, 'text'> => ({ tier: 'R', kind, reason, dml: false, transactional: true });
const write = (kind: string, reason: string, o: { dml?: boolean; transactional?: boolean } = {}): Omit<SqlStatement, 'text'> => ({ tier: 'W1', kind, reason, dml: !!o.dml, transactional: o.transactional ?? true });

/** The functions a statement calls: names (words or quoted) right before "(". */
function calls(tk: SqlToken[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < tk.length; i++) if ((tk[i]!.t === 'word' || tk[i]!.t === 'qident') && tk[i + 1]!.v === '(') out.push(tk[i]!.v.toLowerCase());
  return out;
}

/** Never, whatever the statement: what reaches past the database or past core's hold on the session. */
function anywhereNever(tk: SqlToken[], c: Ctx): Omit<SqlStatement, 'text'> | undefined {
  if (c.dialect !== 'sqlite' && tk.some((t) => t.t === 'punct' && t.v === '\\')) return never('meta-command', 'a backslash outside a string: client meta-commands (\\! and others) are refused');
  for (const f of calls(tk)) if (NEVER_FUNCS[c.dialect].includes(f)) return never(`function ${f}`, `${f}() reads server files, reaches another server or runs a program`);
  const w = tk.filter((t) => t.t === 'word').map((t) => t.up);
  const seq = (...s: string[]) => w.some((_, i) => s.every((x, k) => w[i + k] === x));
  if (seq('ALTER', 'SYSTEM')) return never('ALTER SYSTEM', 'ALTER SYSTEM changes the server configuration');
  if (w.includes('PROGRAM') && w.includes('COPY')) return never('COPY PROGRAM', 'COPY … PROGRAM runs a program on the database server');
  if (seq('LOAD', 'DATA') || seq('LOAD', 'XML')) return never('LOAD DATA', 'LOAD DATA reads files');
  if (seq('INTO', 'OUTFILE') || seq('INTO', 'DUMPFILE')) return never('INTO OUTFILE', 'INTO OUTFILE writes a file on the database server');
  if (seq('SET', 'ROLE') || seq('SET', 'SESSION', 'ROLE') || seq('SET', 'LOCAL', 'ROLE') || seq('RESET', 'ROLE') || seq('SESSION', 'AUTHORIZATION')) return never('SET ROLE', 'changing the role of the session is refused');
  if (w.includes('SONAME')) return never('CREATE FUNCTION SONAME', 'a function from a shared library runs native code');
  if ((w[0] === 'CREATE' || w[0] === 'ALTER') && (w.includes('SUPERUSER') || w.includes('BYPASSRLS') || w.includes('REPLICATION') && (w.includes('ROLE') || w.includes('USER')))) return never(`${w[0]} ROLE`, 'superuser, replication or bypass-RLS rights are never given here');
  if (w.includes('LANGUAGE')) {
    const at = tk.findIndex((t) => t.t === 'word' && t.up === 'LANGUAGE');
    const lang = tk[at + 1];
    if (lang && UNTRUSTED_LANGS.test(lang.t === 'string' ? lang.v.replace(/^'|'$/g, '') : lang.v)) return never('untrusted language', `LANGUAGE ${lang.v} runs code outside the database's sandbox`);
    if (w[0] === 'CREATE' && (seq('CREATE', 'LANGUAGE') || seq('TRUSTED', 'LANGUAGE') || seq('PROCEDURAL', 'LANGUAGE'))) return never('CREATE LANGUAGE', 'a new procedural language is refused');
  }
  if (seq('CREATE', 'EXTENSION')) {
    let k = tk.findIndex((t, i) => t.t === 'word' && t.up === 'EXTENSION' && tk[i - 1]?.up === 'CREATE') + 1;
    while (tk[k] && tk[k]!.t === 'word' && /^(IF|NOT|EXISTS)$/.test(tk[k]!.up)) k++;
    const name = tk[k]?.v ?? '';
    if (UNTRUSTED_EXTS.test(name)) return never('CREATE EXTENSION', `the extension ${name} reaches files, programs or other servers`);
  }
  if (w[0] === 'GRANT') {
    if (tk.some((t) => (t.t === 'word' || t.t === 'qident') && SERVER_FILE_ROLES.test(t.v))) return never('GRANT', 'the server-file and program roles are never given here');
    if (c.dialect === 'mysql') {
      const on = w.indexOf('ON');
      const privs = w.slice(1, on < 0 ? undefined : on);
      if (privs.some((x) => ['FILE', 'SUPER', 'SHUTDOWN', 'PROCESS', 'RELOAD'].includes(x))) return never('GRANT', 'server-wide rights (FILE, SUPER, SHUTDOWN, PROCESS, RELOAD) are never given here');
      if (tk.some((t, i) => t.v === '*' && tk[i + 1]?.v === '.' && tk[i + 2]?.v === '*')) return never('GRANT', 'rights on every database (*.*) are never given here');
    }
  }
  if (c.production && (seq('DROP', 'DATABASE') || (seq('DROP', 'SCHEMA') && (c.dialect === 'mysql' || w.includes('CASCADE'))))) return never(`DROP ${w[1]}`, `DROP ${w[1]}${w.includes('CASCADE') ? ' … CASCADE' : ''} on a production database is never done here`);
  return undefined;
}

/** One statement (its tokens, without the `;`). */
function classifyOne(tk: SqlToken[], c: Ctx): Omit<SqlStatement, 'text'> {
  const bad = anywhereNever(tk, c);
  if (bad) return bad;
  const first = tk[0]!;
  const w = tk.filter((t) => t.t === 'word').map((t) => t.up);
  const w0 = first.t === 'word' ? first.up : first.v;
  if (c.dialect === 'mysql' && first.t === 'word' && MYSQL_CLIENT.has(w0)) return never(`client command ${first.v}`, `"${first.v}" is a command of the mysql client, not SQL`);
  if (c.dialect === 'sqlite' && first.v === '.') return never('dot-command', 'sqlite3 dot-commands are refused');
  if (TXN.has(w0) || (w0 === 'PREPARE' && w[1] === 'TRANSACTION')) return never(w0, 'core holds the transaction: give the statement alone');
  if (w0 === 'SET' || w0 === 'RESET') return never(w0, 'each call is its own session and core sets it up: session settings are refused');
  if (w0 === 'EXECUTE' || w0 === 'PREPARE' || w0 === 'DEALLOCATE') return never(w0, 'dynamic SQL hides the statement that runs: write it out');
  if (w0 === 'USE') return never('USE', 'the database is the one of the ToolServer');
  if (w0 === 'LOAD') return never('LOAD', 'LOAD reads a library or a file');
  if (w0 === 'ATTACH' || w0 === 'DETACH') return never(w0, 'ATTACH opens other files');
  if (w0 === 'VACUUM' && w.includes('INTO')) return never('VACUUM INTO', 'VACUUM INTO writes a file');
  if (w0 === 'INSTALL' || w0 === 'UNINSTALL') return never(w0, 'server plugins are refused');
  if (w0 === 'SHUTDOWN' || w0 === 'RESTART') return never(w0, 'stopping the server is refused');
  if (c.dialect === 'mysql' && ((w0 === 'RESET') || ((w0 === 'START' || w0 === 'STOP') && /SLAVE|REPLICA|GROUP_REPLICATION/.test(w[1] ?? '')) || (w0 === 'CHANGE' && /MASTER|REPLICATION/.test(w[1] ?? '')))) return never(w0, 'replication control is refused');
  if (w0 === 'DECLARE' || w0 === 'FETCH' || w0 === 'MOVE' || w0 === 'CLOSE' || w0 === 'DISCARD') return never(w0, 'cursors and DISCARD need a session core does not keep');

  const writeFn = calls(tk).find((f) => WRITE_FUNCS[c.dialect].some((p) => (typeof p === 'string' ? p === f : p.test(f))));
  /** A read unless something in it writes. */
  const readish = (kind: string): Omit<SqlStatement, 'text'> => {
    const ww = tk.find((t, i) => t.t === 'word' && WRITE_WORDS.has(t.up) && !(ALSO_FUNCS.has(t.up) && tk[i + 1]?.v === '('));
    if (ww) {
      // WITH … UPDATE …: rows are counted only when the top-level statement (outside the parentheses) changes them
      let depth = 0;
      const top = kind === 'WITH' ? tk.find((t) => { if (t.v === '(') depth++; else if (t.v === ')') depth--; return depth === 0 && t.t === 'word' && /^(SELECT|INSERT|UPDATE|DELETE|MERGE|VALUES|TABLE)$/.test(t.up); }) : undefined;
      const dml = !!top && DML.has(top.up);
      if (kind === 'WITH' && top) return write(`WITH … ${top.up}`, dml ? 'changes rows' : `a CTE contains ${ww.up}`, { dml });
      return write(ww.up === 'UPDATE' && w.includes('FOR') ? `${kind} FOR UPDATE` : `${kind} with ${ww.up}`, ww.up === 'UPDATE' && w.includes('FOR') ? 'locks rows' : `it contains ${ww.up}`, { dml });
    }
    if (w.includes('FOR') && w.some((x, i) => x === 'SHARE' && w[i - 1] === 'FOR' || x === 'SHARE' && w[i - 1] === 'KEY')) return write(`${kind} FOR SHARE`, 'locks rows');
    if (seq(w, 'LOCK', 'IN', 'SHARE', 'MODE')) return write(`${kind} LOCK IN SHARE MODE`, 'locks rows');
    if (w.includes('INTO')) return write(`${kind} INTO`, c.dialect === 'postgres' ? 'SELECT INTO makes a table' : 'SELECT INTO sets variables or writes');
    if (writeFn) return write(`${kind} calling ${writeFn}`, `${writeFn}() changes state`);
    return read(kind);
  };

  if (w0 === 'SELECT' || w0 === 'VALUES' || w0 === 'TABLE' || first.v === '(') return readish(first.v === '(' ? 'SELECT' : w0);
  if (w0 === 'WITH') return readish('WITH');
  if (w0 === 'SHOW' || w0 === 'DESCRIBE' || w0 === 'DESC') return writeFn ? write(`${w0} calling ${writeFn}`, `${writeFn}() changes state`) : read(w0);
  if (w0 === 'EXPLAIN') {
    // the options come first: (ANALYZE, …), or words; then the statement explained
    let i = 1;
    let analyze = false;
    if (tk[i]?.v === '(') {
      let depth = 0;
      for (; i < tk.length; i++) {
        if (tk[i]!.v === '(') depth++;
        else if (tk[i]!.v === ')') { depth--; if (depth === 0) { i++; break; } }
        else if (tk[i]!.t === 'word' && /^ANALY[SZ]E$/.test(tk[i]!.up)) analyze = true;
      }
    } else {
      while (i < tk.length && tk[i]!.t === 'word' && /^(ANALYZE|ANALYSE|VERBOSE|EXTENDED|PARTITIONS|FORMAT|QUERY|PLAN|COSTS|BUFFERS|SETTINGS|WAL|TIMING|SUMMARY|MEMORY|GENERIC_PLAN|TREE|JSON|TRADITIONAL|TEXT|XML|YAML)$/.test(tk[i]!.up) || (tk[i]?.v === '=' && i > 1)) {
        if (/^ANALY[SZ]E$/.test(tk[i]!.up)) analyze = true;
        i++;
      }
    }
    const inner = tk.slice(i);
    if (!inner.length) return never('EXPLAIN', 'EXPLAIN of nothing');
    // MySQL: EXPLAIN <table> is DESCRIBE; EXPLAIN FOR CONNECTION reads
    if (c.dialect === 'mysql' && (inner.length === 1 || inner[0]!.up === 'FOR')) return read('EXPLAIN');
    const x = classifyOne(inner, c);
    if (x.tier === 'never') return x;
    if (!analyze) return read(`EXPLAIN ${x.kind}`, 'shows the plan only, runs nothing');
    return x.tier === 'R' ? read(`EXPLAIN ANALYZE ${x.kind}`, 'runs a read') : write(`EXPLAIN ANALYZE ${x.kind}`, `EXPLAIN ANALYZE runs the ${x.kind}`, { dml: x.dml });
  }
  if (w0 === 'PRAGMA' && c.dialect === 'sqlite') {
    const name = (tk.find((t, i) => i > 0 && (t.t === 'word' || t.t === 'qident') && tk[i + 1]?.v !== '.')?.v ?? '').toLowerCase();
    if (tk.some((t) => t.v === '=')) return write(`PRAGMA ${name}`, 'sets a pragma');
    return PRAGMA_READ.has(name) ? read(`PRAGMA ${name}`) : write(`PRAGMA ${name}`, 'a pragma that may change the database');
  }
  if (w0 === 'COPY') {
    if (c.dialect !== 'postgres') return write('COPY', 'not recognised: a person reads it');
    if (w.includes('FROM') && !w.slice(0, w.indexOf('FROM')).includes('SELECT')) return never('COPY FROM', w.includes('STDIN') ? 'COPY FROM STDIN needs data core does not have: use INSERT' : 'COPY FROM a file reads the database server\'s files');
    if (w.includes('STDOUT')) {
      const ww = tk.find((t, i) => i > 0 && t.t === 'word' && WRITE_WORDS.has(t.up) && t.up !== 'COPY' && !(ALSO_FUNCS.has(t.up) && tk[i + 1]?.v === '('));
      return ww ? write(`COPY with ${ww.up}`, `it contains ${ww.up}`) : writeFn ? write(`COPY calling ${writeFn}`, `${writeFn}() changes state`) : read('COPY TO STDOUT');
    }
    return never('COPY TO', 'COPY TO a file writes on the database server');
  }
  if (DML.has(w0)) return write(w0, 'changes rows', { dml: true });
  if (DDL.has(w0)) {
    const kind = w0 === 'CREATE' || w0 === 'ALTER' || w0 === 'DROP' ? [w0, ...w.slice(1).filter((x) => !/^(OR|REPLACE|UNIQUE|TEMP|TEMPORARY|IF|NOT|EXISTS|CONCURRENTLY|GLOBAL|LOCAL|UNLOGGED|MATERIALIZED|RECURSIVE|DEFINER|SQL|SECURITY|ALGORITHM|TRUSTED|PROCEDURAL)$/.test(x)).slice(0, 1)].join(' ') : w0;
    const transactional = c.dialect === 'mysql' ? false : c.dialect === 'postgres' ? !PG_NO_TXN(w) : w0 !== 'VACUUM';
    const why = w0 === 'DO' ? 'runs a code block: a person reads all of it' : w0 === 'CALL' ? 'runs a procedure' : `${kind} changes the database`;
    return write(kind, transactional ? why : `${why}; it runs outside a transaction and cannot be rolled back`, { transactional });
  }
  return write(w0 || first.v, 'not recognised: a person reads it');
}

function seq(w: string[], ...s: string[]): boolean { return w.some((_, i) => s.every((x, k) => w[i + k] === x)); }

/**
 * Classify what a call to sql_query would run. `production`: the database is production (DROP DATABASE and DROP
 * SCHEMA … CASCADE are never done there). Several statements only when all of them read.
 */
export function classifySql(sql: string, dialect: SqlDialect, o: { production?: boolean } = {}): SqlClass {
  let tk: SqlToken[];
  try { tk = tokenizeSql(sql, dialect); } catch (e) {
    if (e instanceof SqlSyntaxError) return { tier: 'never', reason: `cannot be read with certainty: ${e.message}`, statements: [] };
    throw e;
  }
  const c: Ctx = { dialect, production: o.production ?? true };
  const groups: SqlToken[][] = [[]];
  for (const t of tk) { if (t.t === 'punct' && t.v === ';') groups.push([]); else groups.at(-1)!.push(t); }
  const statements: SqlStatement[] = groups.filter((g) => g.length).map((g) => ({ text: sql.slice(g[0]!.start, g.at(-1)!.end), ...classifyOne(g, c) }));
  if (!statements.length) return { tier: 'never', reason: 'no SQL statement', statements };
  const no = statements.find((s) => s.tier === 'never');
  if (no) return { tier: 'never', reason: statements.length > 1 ? `statement ${statements.indexOf(no) + 1} (${no.kind}): ${no.reason}` : no.reason, statements };
  if (statements.length > 1 && statements.some((s) => s.tier !== 'R')) return { tier: 'never', reason: 'one change per call: several statements are allowed only when all of them read', statements };
  const s = statements[0]!;
  return statements.length > 1 ? { tier: 'R', reason: `${statements.length} reads`, statements } : { tier: s.tier, reason: s.reason, statements };
}
