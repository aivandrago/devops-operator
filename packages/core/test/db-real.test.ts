/**
 * sql_query against real databases, with the real clients. psql and mysql run the way core runs them: in a container
 * of the db-runner image per call (Docker mode, DbRunner), the login on its stdin. Runs only when they are given:
 *   DOP_TEST_DB_RUNNER=<image>    the db-runner image (images/db-runner), and Docker at /var/run/docker.sock
 *   DOP_TEST_DB_NETWORK=<name>    the Docker network the runner joins, where the databases are
 *   DOP_TEST_PG=<host>:<port>     a PostgreSQL whose user postgres has the password in DOP_TEST_PG_PASSWORD
 *   DOP_TEST_MYSQL=<host>:<port>  a MySQL or MariaDB whose root has the password in DOP_TEST_MYSQL_PASSWORD
 *   DOP_TEST_SQLITE=1             sqlite3 is installed here (sqlite runs in the task's worker, not in the runner)
 * Each sets up its own tables and users, checks that reads cannot write (the read-only transaction, whatever the
 * user may do), that a change runs only after the approval, and that more rows than approved roll back.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadCatalogue } from '@devops-operator/resources';
import { SqliteStateStore } from '@devops-operator/state';
import { DbRunner, DbService, DockerApi, readCommand, readTables, rowsOf, targetOf, writeCommand, type ClientResult, type ClientRun, type DbExec, type DbLogin } from '../src/index.js';

const PG = process.env.DOP_TEST_PG;
const MY = process.env.DOP_TEST_MYSQL;
const LITE = process.env.DOP_TEST_SQLITE === '1';
const IMAGE = process.env.DOP_TEST_DB_RUNNER;
/** MySQL 8 signs in with caching_sha2_password: over TLS (require) when the client has no RSA key exchange. */
const MY_TLS = (process.env.DOP_TEST_MYSQL_TLS ?? 'disable') as 'disable' | 'require';
const runner = IMAGE ? new DbRunner({ port: new DockerApi({ socketPath: '/var/run/docker.sock' }), image: IMAGE, workspace: `dbreal-${process.pid}`, network: process.env.DOP_TEST_DB_NETWORK ?? 'bridge' }) : undefined;
/** Every runner call's time, from create to remove: the latency a query pays for its own container. */
const times: number[] = [];
const timed: DbExec = async (r, o) => { const t0 = Date.now(); try { return await runner!.exec(r, o); } finally { times.push(Date.now() - t0); } };
const run = (r: ClientRun) => timed(r, { timeoutMs: 30_000, maxBytes: 1 << 20 });
afterAll(() => {
  if (!times.length) return;
  const s = [...times].sort((a, b) => a - b);
  console.log(`db runner: ${s.length} calls, median ${s[Math.floor(s.length / 2)]} ms, p90 ${s[Math.floor(s.length * 0.9)]} ms, max ${s.at(-1)} ms`);
});

/** sqlite3 here, as a process: what the task's worker does with it. */
function local(r: ClientRun): Promise<ClientResult> {
  return new Promise((resolve) => {
    const [file, ...args] = r.argv;
    const c = spawn(file!, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (b: Buffer) => { stdout += b.toString('utf8'); });
    c.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8'); });
    c.on('close', (code) => resolve({ code, stdout, stderr, truncated: false, timedOut: false }));
    c.stdin.end(r.stdin ?? '');
  });
}

function catalogue(type: 'postgres' | 'mysql', host: string, port: number, database: string, tls = 'disable') {
  const dir = mkdtempSync(join(tmpdir(), 'dop-dbreal-'));
  writeFileSync(join(dir, 'all.yaml'), `apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Workspace
metadata: { name: acme }
spec: { keychainPrefix: devops-operator/acme/, model: m, policy: default, egress: ["${host}"] }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ModelConfig
metadata: { name: m }
spec: { model: claude-sonnet-5-5, route: subscription }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Policy
metadata: { name: default }
spec: { autonomy: assisted, environments: { prod: { W0: approve, W1: approve, fourEyes: true } }, approvers: { W1: [lead] } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: ToolServer
metadata: { name: db, workspace: acme }
spec:
  type: ${type}
  credential: login
  egress: ["${host}"]
  db: { host: "${host}", port: ${port}, database: ${database}, tls: ${tls}, environment: prod }
  tools: [{ name: read, tier: R }, { name: write, tier: W1 }]
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Credential
metadata: { name: login, workspace: acme }
spec: { type: db-login, source: { store: login } }
---
apiVersion: dop.hypersurgery.dev/v1alpha1
kind: Agent
metadata: { name: dba, workspace: acme }
spec: { role: task, model: m, instructions: dba.md, tools: [{ server: db, allow: ["(read|write)"] }] }
`);
  writeFileSync(join(dir, 'dba.md'), 'Read first; propose one change at a time.\n');
  const cat = loadCatalogue(dir);
  expect(cat.invalid.map((e) => e.errors)).toEqual([]);
  return cat;
}

/** Proposal → approval by a second person → the run; the counts read before and after. */
async function lifecycle(type: 'postgres' | 'mysql', host: string, port: number, login: DbLogin, admin: (sql: string) => Promise<void>, count: (where: string) => Promise<number>) {
  const cat = catalogue(type, host, port, 'shop', type === 'mysql' ? MY_TLS : 'disable');
  const store = new SqliteStateStore(':memory:');
  const db = new DbService({ store, workspace: 'acme', catalogue: () => cat, login: () => login, exec: timed, resolve: async () => [host] });
  const agent = (cat.find('Agent', 'dba', 'acme')!.resource as { spec: never }).spec;
  const q = (sql: string, expectRows?: string) => db.tools(agent, { by: 'anna', task: 'T-1' })[0]!.run({ server: 'db', sql, why: 'test', ...(expectRows ? { expectRows } : {}) }, new AbortController().signal);

  // a read: rows, masked e-mails
  const r = await q("SELECT id, email, status FROM orders WHERE status = 'stuck' ORDER BY id");
  expect(r.isError, r.text).toBeUndefined();
  expect(r.text).toBe('id | email | status\n1 | ••• | stuck\n2 | ••• | stuck\n3 | ••• | stuck\n(3 rows)\n\nmasked (look like secrets or personal data): email; the ToolServer\'s db.visible lists columns to show');
  // two reads in one call
  expect((await q('SELECT 1 AS a; SELECT 2 AS b')).text).toBe('-- SELECT 1\na\n1\n(1 row)\n\n-- SELECT 2\nb\n2\n(1 row)');

  // a change: the dry run counts 3 and changes nothing
  const p = await q("UPDATE orders SET status = 'paid' WHERE status = 'stuck'", '3');
  const id = /(sql-[0-9a-f]{8})/.exec(p.text)?.[1];
  expect(id, p.text).toBeDefined();
  expect(db.get(id!)).toMatchObject({ state: 'pending', bound: 3, estimate: { dryRunRows: 3 } });
  expect(await count("status = 'stuck'")).toBe(3);
  db.decide(id!, 'boris', 'approved', { roles: ['lead'] });
  await db.settled(id!);
  expect(db.get(id!)).toMatchObject({ state: 'done', result: { ok: true, rows: 3 } });
  expect(await count("status = 'stuck'")).toBe(0);

  // more rows than approved: rolled back
  const p2 = await q("UPDATE orders SET status = 'late' WHERE status = 'paid'", '5');
  const id2 = /(sql-[0-9a-f]{8})/.exec(p2.text)![1]!;
  expect(db.get(id2)).toMatchObject({ bound: 5, estimate: { dryRunRows: 5 } });
  await admin("INSERT INTO orders VALUES (6, 'f@example.com', 'paid')");
  db.decide(id2, 'boris', 'approved', { roles: ['lead'] });
  await db.settled(id2);
  expect(db.get(id2)).toMatchObject({ state: 'failed', result: { ok: false, rows: 6, text: 'it changed 6 rows, more than the approved 5: rolled back, nothing changed' } });
  expect(await count("status = 'late'")).toBe(0);
  expect(await count("status = 'paid'")).toBe(6);

  // DDL: no dry run; a person approves; it runs
  const p3 = await q('CREATE INDEX orders_status ON orders (status)');
  const id3 = /(sql-[0-9a-f]{8})/.exec(p3.text)![1]!;
  db.decide(id3, 'boris', 'approved', { roles: ['lead'] });
  await db.settled(id3);
  expect(db.get(id3)).toMatchObject({ state: 'done' });
  return { db, q };
}

describe.runIf(!!PG && !!IMAGE)('PostgreSQL (real, in the db-runner)', () => {
  const [host, port] = (PG ?? ':').split(':') as [string, string];
  const t = targetOf({ type: 'postgres', db: { host, port: Number(port), database: 'shop', tls: 'disable' }, tools: [] } as never);
  const su: DbLogin = { user: 'postgres', password: process.env.DOP_TEST_PG_PASSWORD ?? '' };
  const as = (login: DbLogin, sql: string, write = true) => run(write ? writeCommand(t, login, { text: sql, dml: false, transactional: false }, null) : readCommand(t, login, [sql], 'm'));
  const admin = async (sql: string) => { const r = await as(su, sql); expect(r.code, r.stderr).toBe(0); };
  const count = async (where: string) => { const r = await run(readCommand(t, su, [`SELECT count(*) AS n FROM orders WHERE ${where}`], 'm')); return Number(readTables('postgres', r.stdout, 'm')[0]!.rows[0]![0]); };

  it('reads run read-only whatever the user may do; a change runs once after approval, within its bound', async () => {
    const sudb = { ...t, database: 'postgres' };
    await run(writeCommand(sudb, su, { text: 'DROP DATABASE IF EXISTS shop', dml: false, transactional: false }, null));
    expect((await run(writeCommand(sudb, su, { text: 'CREATE DATABASE shop', dml: false, transactional: false }, null))).code).toBe(0);
    for (const s of ['DROP ROLE IF EXISTS dop_ro', 'DROP ROLE IF EXISTS dop_rw', "CREATE ROLE dop_ro LOGIN PASSWORD 'ro-pw-1'", "CREATE ROLE dop_rw LOGIN PASSWORD 'rw-pw-1'"]) await run(writeCommand(sudb, su, { text: s, dml: false, transactional: false }, null));
    for (const s of ['CREATE TABLE orders (id int PRIMARY KEY, email text, status text)', "INSERT INTO orders VALUES (1, 'a@example.com', 'stuck'), (2, 'b@example.com', 'stuck'), (3, 'c@example.com', 'stuck'), (4, 'd@example.com', 'paid'), (5, 'e@example.com', 'paid')",
      'GRANT pg_read_all_data TO dop_ro', 'GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO dop_rw', 'GRANT CREATE ON SCHEMA public TO dop_rw', 'ALTER TABLE orders OWNER TO dop_rw']) await admin(s);
    // the read-only transaction holds even for a user who may write, and even for the superuser
    const w = await as({ user: 'dop_rw', password: 'rw-pw-1' }, "UPDATE orders SET status = 'x'", false);
    expect(w.code).not.toBe(0);
    expect(w.stderr).toContain('cannot execute UPDATE in a read-only transaction');
    const s2 = await as(su, 'CREATE TABLE evil (a int)', false);
    expect(s2.stderr).toContain('read-only transaction');
    // a dry run never keeps a row
    const dry = await run(writeCommand(t, su, { text: "DELETE FROM orders WHERE status = 'paid'", dml: true, transactional: true }, null, undefined, true));
    expect(rowsOf('postgres', dry)).toBe(2);
    expect(await count("status = 'paid'")).toBe(2);
    await lifecycle('postgres', host, Number(port), { user: 'dop_rw', password: 'rw-pw-1', readUser: 'dop_ro', readPassword: 'ro-pw-1' }, admin, count);
  }, 120_000);
});

describe.runIf(!!MY && !!IMAGE)('MySQL or MariaDB (real, in the db-runner)', () => {
  const [host, port] = (MY ?? ':').split(':') as [string, string];
  const t = targetOf({ type: 'mysql', db: { host, port: Number(port), database: 'mysql', tls: MY_TLS }, tools: [] } as never);
  const shop = { ...t, database: 'shop' };
  const su: DbLogin = { user: 'root', password: process.env.DOP_TEST_MYSQL_PASSWORD ?? '' };
  const admin = async (sql: string, target = shop) => { const r = await run(writeCommand(target, su, { text: sql, dml: false, transactional: false }, null)); expect(r.code, r.stderr).toBe(0); };
  const count = async (where: string) => { const r = await run(readCommand(shop, su, [`SELECT count(*) AS n FROM orders WHERE ${where}`], 'm')); return Number(readTables('mysql', r.stdout, 'm')[0]!.rows[0]![0]); };

  it('reads run read-only whatever the user may do; a change runs once after approval, within its bound', async () => {
    for (const s of ['DROP DATABASE IF EXISTS shop', 'CREATE DATABASE shop', "DROP USER IF EXISTS 'dop_ro'@'%'", "DROP USER IF EXISTS 'dop_rw'@'%'", "CREATE USER 'dop_ro'@'%' IDENTIFIED BY 'ro-pw-1'", "CREATE USER 'dop_rw'@'%' IDENTIFIED BY 'rw-pw-1'",
      "GRANT SELECT ON shop.* TO 'dop_ro'@'%'", "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE TEMPORARY TABLES, INDEX ON shop.* TO 'dop_rw'@'%'"]) await admin(s, t);
    await admin('CREATE TABLE orders (id int PRIMARY KEY, email varchar(100), status varchar(20)) ENGINE=InnoDB');
    await admin("INSERT INTO orders VALUES (1, 'a@example.com', 'stuck'), (2, 'b@example.com', 'stuck'), (3, 'c@example.com', 'stuck'), (4, 'd@example.com', 'paid'), (5, 'e@example.com', 'paid')");
    // the read-only transaction holds for a user who may write
    const w = await run(readCommand(shop, { user: 'dop_rw', password: 'rw-pw-1' }, ["UPDATE orders SET status = 'x'"], 'm'));
    expect(w.code).not.toBe(0);
    expect(w.stderr).toMatch(/READ ONLY transaction/i);
    // the client's own commands are off (--sandbox)
    const sb = await run({ ...readCommand(shop, su, ['SELECT 1'], 'm'), stdin: 'system echo hi\n' });
    expect(sb.stdout).not.toContain('hi');
    await lifecycle('mysql', host, Number(port), { user: 'dop_rw', password: 'rw-pw-1', readUser: 'dop_ro', readPassword: 'ro-pw-1' }, (s) => admin(s), count);
  }, 120_000);
});

describe.runIf(LITE)('sqlite (real)', () => {
  it('-readonly refuses writes; a change within its bound commits, above it rolls back', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'dop-lite-')), 'app.db');
    const t = targetOf({ type: 'sqlite', db: { file: 'x.db' }, tools: [] } as never);
    const exec = (sql: string) => local({ argv: ['sqlite3', '-bail', file, sql], env: {} });
    expect((await exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT); INSERT INTO orders VALUES (1, 'stuck'), (2, 'stuck'), (3, 'paid');")).code).toBe(0);
    const n = async (where: string) => Number(readTables('sqlite', (await local(readCommand(t, undefined, [`SELECT count(*) AS n FROM orders WHERE ${where}`], 'm', file))).stdout, 'm')[0]!.rows[0]![0]);
    const ro = await local(readCommand(t, undefined, ["UPDATE orders SET status = 'x'"], 'm', file));
    expect(ro.code).not.toBe(0);
    expect(ro.stderr).toMatch(/readonly/i);
    expect(await n("status = 'x'")).toBe(0);
    const att = await local(readCommand(t, undefined, ["ATTACH DATABASE '/tmp/other.db' AS o"], 'm', file));
    expect(att.code).not.toBe(0); // -safe
    const dry = await local(writeCommand(t, undefined, { text: "UPDATE orders SET status = 'paid' WHERE status = 'stuck'", dml: true, transactional: true }, null, file, true));
    expect(rowsOf('sqlite', dry)).toBe(2);
    expect(await n("status = 'stuck'")).toBe(2);
    const over = await local(writeCommand(t, undefined, { text: "UPDATE orders SET status = 'late'", dml: true, transactional: true }, 2, file));
    expect(over.code).not.toBe(0);
    expect(rowsOf('sqlite', over)).toBe(3);
    expect(await n("status = 'late'")).toBe(0);
    const ok = await local(writeCommand(t, undefined, { text: "UPDATE orders SET status = 'paid' WHERE status = 'stuck'", dml: true, transactional: true }, 2, file));
    expect(ok.code, ok.stderr).toBe(0);
    expect(rowsOf('sqlite', ok)).toBe(2);
    expect(await n("status = 'paid'")).toBe(3);
  });
});
