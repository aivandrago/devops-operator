import { describe, expect, it } from 'vitest';
import { classifySql, tokenizeSql, type SqlDialect, type SqlTier } from '../src/index.js';

type Row = [sql: string, dialect: SqlDialect, tier: SqlTier, note?: string];
const tier = (sql: string, d: SqlDialect, production = true) => classifySql(sql, d, { production }).tier;

const TABLE: Row[] = [
  // reads
  ['SELECT 1', 'postgres', 'R'],
  ['select id, status from orders where id = 7', 'postgres', 'R', 'lower case'],
  ['SeLeCt 1', 'mysql', 'R', 'mixed case'],
  ['SELECT 1;', 'postgres', 'R', 'a trailing ;'],
  ['SELECT 1; SELECT 2', 'postgres', 'R', 'several reads'],
  ['(SELECT 1) UNION (SELECT 2)', 'postgres', 'R'],
  ['VALUES (1), (2)', 'postgres', 'R'],
  ['TABLE orders', 'postgres', 'R'],
  ['WITH x AS (SELECT 1) SELECT * FROM x', 'postgres', 'R', 'a CTE that reads'],
  ['SELECT * FROM information_schema.tables', 'postgres', 'R'],
  ['SELECT relname FROM pg_catalog.pg_class', 'postgres', 'R'],
  ['SHOW work_mem', 'postgres', 'R'],
  ['SHOW TABLES', 'mysql', 'R'],
  ['DESCRIBE orders', 'mysql', 'R'],
  ['DESC orders', 'mysql', 'R'],
  ['EXPLAIN orders', 'mysql', 'R', 'MySQL EXPLAIN of a table is DESCRIBE'],
  ['EXPLAIN SELECT * FROM orders', 'postgres', 'R'],
  ['EXPLAIN UPDATE orders SET status = 1', 'postgres', 'R', 'a plan only: nothing runs'],
  ['EXPLAIN (ANALYZE, BUFFERS) SELECT 1', 'postgres', 'R', 'EXPLAIN ANALYZE of a read'],
  ['EXPLAIN ANALYZE SELECT 1', 'mysql', 'R'],
  ['EXPLAIN QUERY PLAN SELECT * FROM t', 'sqlite', 'R'],
  ['COPY (SELECT 1) TO STDOUT', 'postgres', 'R'],
  ['PRAGMA table_info(orders)', 'sqlite', 'R'],
  ['PRAGMA page_count', 'sqlite', 'R'],
  ["SELECT REPLACE(name, 'a', 'b') FROM t", 'mysql', 'R', 'REPLACE() is a function'],
  ['SELECT TRUNCATE(1.5, 0), INSERT(\'abc\', 1, 1, \'x\')', 'mysql', 'R', 'MySQL functions named like statements'],
  ['SELECT "naïve;" FROM "заказы"', 'postgres', 'R', 'unicode and a ; in a quoted identifier'],
  ['SELECT [a;b] FROM t', 'sqlite', 'R', 'a [quoted] identifier'],
  ['SELECT `a;b` FROM t', 'mysql', 'R', 'a `quoted` identifier'],
  ["SELECT 'x; DROP TABLE t; --'", 'postgres', 'R', 'a ; in a string'],
  ["SELECT 'it''s; DROP TABLE t'", 'postgres', 'R', 'a doubled quote'],
  ['SELECT $$ ; DROP TABLE t; $$', 'postgres', 'R', 'a ; in dollar quotes'],
  ['SELECT $body$ $$ ; DROP TABLE t $body$', 'postgres', 'R', 'tagged dollar quotes with $$ inside'],
  ["SELECT E'\\'; DROP TABLE t; --'", 'postgres', 'R', 'E-string: \\\' does not end it'],
  ['SELECT 1 /* ; DROP TABLE t; */', 'postgres', 'R', 'a block comment'],
  ['SELECT 1 /* /* nested */ ; DROP TABLE t; */', 'postgres', 'R', 'nested comments in PostgreSQL'],
  ['SELECT 1 -- ; DROP TABLE t', 'postgres', 'R', 'a line comment'],
  ['SELECT 1 # ; DROP TABLE t', 'mysql', 'R', 'a # comment in MySQL'],
  ['/* why */ SELECT 1', 'postgres', 'R'],
  ['SELECT $1', 'postgres', 'R', 'a parameter is not a dollar quote'],
  // changes
  ['UPDATE orders SET status = \'paid\' WHERE id = 7', 'postgres', 'W1'],
  ['update orders set status = 1', 'mysql', 'W1'],
  ['INSERT INTO t VALUES (1)', 'sqlite', 'W1'],
  ['DELETE FROM t WHERE id = 1', 'postgres', 'W1'],
  ['MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE', 'postgres', 'W1'],
  ['REPLACE INTO t VALUES (1)', 'mysql', 'W1'],
  ['WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x', 'postgres', 'W1', 'a data-modifying CTE'],
  ['WITH x AS (SELECT 1) UPDATE t SET a = 1 FROM x', 'postgres', 'W1'],
  ['SELECT * FROM t FOR UPDATE', 'postgres', 'W1', 'locks rows'],
  ['SELECT * FROM t FOR SHARE', 'postgres', 'W1'],
  ['SELECT * INTO t2 FROM t', 'postgres', 'W1', 'SELECT INTO makes a table'],
  ["SELECT nextval('s')", 'postgres', 'W1'],
  ['SELECT pg_terminate_backend(123)', 'postgres', 'W1'],
  ['SELECT pg_catalog.pg_cancel_backend(123)', 'postgres', 'W1', 'schema-qualified'],
  ["SELECT GET_LOCK('x', 1)", 'mysql', 'W1'],
  ['EXPLAIN ANALYZE UPDATE orders SET status = 1', 'postgres', 'W1', 'EXPLAIN ANALYZE runs the update'],
  ['EXPLAIN (ANALYZE true) DELETE FROM t', 'postgres', 'W1'],
  ['CREATE INDEX CONCURRENTLY i ON t (a)', 'postgres', 'W1'],
  ['CREATE TABLE t (id int)', 'mysql', 'W1'],
  ['ALTER TABLE t ADD COLUMN x int', 'postgres', 'W1'],
  ['DROP TABLE t', 'postgres', 'W1'],
  ['DROP SCHEMA s', 'postgres', 'W1', 'without CASCADE'],
  ['TRUNCATE t', 'postgres', 'W1'],
  ['GRANT SELECT ON ALL TABLES IN SCHEMA public TO dop_ro', 'postgres', 'W1'],
  ["GRANT SELECT ON shop.* TO 'dop_ro'@'%'", 'mysql', 'W1'],
  ['REVOKE ALL ON t FROM bob', 'postgres', 'W1'],
  ['VACUUM ANALYZE t', 'postgres', 'W1'],
  ['REINDEX TABLE t', 'postgres', 'W1'],
  ['CREATE EXTENSION pg_trgm', 'postgres', 'W1'],
  ['DO $$ BEGIN PERFORM 1; END $$', 'postgres', 'W1'],
  ['CALL p()', 'mysql', 'W1'],
  ['PRAGMA journal_mode = WAL', 'sqlite', 'W1'],
  ['SÉLECT 1', 'postgres', 'W1', 'not recognised: a person reads it'],
  // never
  ['SELECT 1; DROP TABLE t', 'postgres', 'never', 'a read and a change'],
  ['INSERT INTO t VALUES (1); INSERT INTO t VALUES (2)', 'postgres', 'never', 'two changes'],
  ["SELECT 'a\\'; DROP TABLE t; -- '", 'postgres', 'never', 'no E: the backslash is a character, the ; ends the statement'],
  ["SELECT 'a\\'; DROP TABLE t; -- '", 'mysql', 'never', 'MySQL: a backslash anywhere is refused (its meaning depends on sql_mode)'],
  ['SELECT 1 /* /* nested */ ; DROP TABLE t; */', 'mysql', 'never', 'MySQL comments do not nest'],
  ['SELECT 1--1; DROP TABLE t', 'mysql', 'never', 'MySQL: -- needs a space to be a comment'],
  ['/*!50000 DROP TABLE t */ SELECT 1', 'mysql', 'never', 'MySQL executable comment'],
  ['SELECT 1 \\! rm -rf /', 'postgres', 'never', 'a psql meta-command'],
  ['system ls', 'mysql', 'never', 'a mysql client command'],
  ['.shell ls', 'sqlite', 'never', 'a sqlite3 dot-command'],
  ['ALTER SYSTEM SET work_mem = 1', 'postgres', 'never'],
  ["COPY t TO PROGRAM 'rm -rf /'", 'postgres', 'never'],
  ["COPY t FROM '/etc/passwd'", 'postgres', 'never'],
  ['COPY t FROM STDIN', 'postgres', 'never'],
  ["COPY t TO '/tmp/x'", 'postgres', 'never'],
  ["SELECT pg_read_file('/etc/passwd')", 'postgres', 'never'],
  ['SELECT "pg_read_file"(\'x\')', 'postgres', 'never', 'a quoted function name'],
  ["SELECT pg_catalog.lo_import('/etc/passwd')", 'postgres', 'never'],
  ["SELECT dblink_exec('host=x', 'DROP TABLE t')", 'postgres', 'never'],
  ["SELECT LOAD_FILE('/etc/passwd')", 'mysql', 'never'],
  ["LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE t", 'mysql', 'never'],
  ["SELECT * FROM t INTO OUTFILE '/tmp/x'", 'mysql', 'never'],
  ['SET ROLE postgres', 'postgres', 'never'],
  ['SET SESSION AUTHORIZATION postgres', 'postgres', 'never'],
  ['set search_path = x', 'postgres', 'never'],
  ['SET GLOBAL read_only = 0', 'mysql', 'never'],
  ['BEGIN', 'postgres', 'never'],
  ['COMMIT', 'postgres', 'never'],
  ['START TRANSACTION', 'mysql', 'never'],
  ['EXECUTE p', 'postgres', 'never'],
  ['PREPARE s FROM @q', 'mysql', 'never'],
  ['USE other', 'mysql', 'never'],
  ["LOAD 'plpython3'", 'postgres', 'never'],
  ['DROP DATABASE shop', 'postgres', 'never', 'production'],
  ['DROP SCHEMA s CASCADE', 'postgres', 'never', 'production'],
  ['DROP SCHEMA shop', 'mysql', 'never', 'MySQL: a schema is the database'],
  ["CREATE FUNCTION f() RETURNS int LANGUAGE plpython3u AS $$ import os $$", 'postgres', 'never'],
  ['CREATE EXTENSION IF NOT EXISTS dblink', 'postgres', 'never'],
  ['GRANT pg_read_server_files TO bob', 'postgres', 'never'],
  ["GRANT FILE ON *.* TO 'bob'@'%'", 'mysql', 'never'],
  ['ALTER ROLE bob SUPERUSER', 'postgres', 'never'],
  ["CREATE FUNCTION f RETURNS STRING SONAME 'x.so'", 'mysql', 'never'],
  ["ATTACH DATABASE '/etc/x' AS x", 'sqlite', 'never'],
  ["SELECT load_extension('x')", 'sqlite', 'never'],
  ["VACUUM INTO '/tmp/x'", 'sqlite', 'never'],
  ['SHUTDOWN', 'mysql', 'never'],
  ["SELECT 'unterminated", 'postgres', 'never', 'cannot be read with certainty'],
  ['SELECT 1 /* open', 'postgres', 'never'],
  ['SELECT $x$ open', 'postgres', 'never'],
  ['', 'postgres', 'never', 'nothing'],
  ['  ;  ; ', 'postgres', 'never', 'only separators'],
];

describe('SQL tiers', () => {
  it.each(TABLE)('%s (%s) → %s', (sql, d, want) => {
    expect(tier(sql, d)).toBe(want);
  });

  it('production decides DROP DATABASE and DROP SCHEMA … CASCADE', () => {
    expect(tier('DROP DATABASE shop', 'postgres', false)).toBe('W1');
    expect(tier('DROP SCHEMA s CASCADE', 'postgres', false)).toBe('W1');
    expect(tier('DROP DATABASE shop', 'mysql', true)).toBe('never');
  });

  it('keeps the exact text of a statement, without the comments before it and the ; after it', () => {
    const c = classifySql('-- fix the stuck orders\nUPDATE orders /* only 7 */ SET status = \'paid\' WHERE id = 7;  ', 'postgres');
    expect(c.statements.map((s) => s.text)).toEqual(['UPDATE orders /* only 7 */ SET status = \'paid\' WHERE id = 7']);
    expect(c.statements[0]).toMatchObject({ kind: 'UPDATE', dml: true, transactional: true });
  });

  it('says what can be counted and rolled back', () => {
    const one = (sql: string, d: SqlDialect = 'postgres') => classifySql(sql, d, { production: false }).statements[0]!;
    expect(one('CREATE INDEX CONCURRENTLY i ON t (a)')).toMatchObject({ kind: 'CREATE INDEX', dml: false, transactional: false });
    expect(one('VACUUM t')).toMatchObject({ transactional: false });
    expect(one('DROP DATABASE x')).toMatchObject({ transactional: false });
    expect(one('CREATE TABLE t (a int)')).toMatchObject({ dml: false, transactional: true });
    expect(one('CREATE TABLE t (a int)', 'mysql')).toMatchObject({ transactional: false });
    expect(one('WITH x AS (SELECT 1) UPDATE t SET a = 1 FROM x')).toMatchObject({ kind: 'WITH … UPDATE', dml: true });
    expect(one('WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x')).toMatchObject({ dml: false });
    expect(one('EXPLAIN ANALYZE DELETE FROM t')).toMatchObject({ kind: 'EXPLAIN ANALYZE DELETE', dml: true });
  });

  it('gives the reason of a refusal', () => {
    expect(classifySql('SELECT 1; DROP TABLE t', 'postgres').reason).toContain('one change per call');
    expect(classifySql("COPY t TO PROGRAM 'x'", 'postgres').reason).toContain('runs a program');
    expect(classifySql('BEGIN; UPDATE t SET a = 1; COMMIT', 'postgres').reason).toMatch(/statement 1 \(BEGIN\): core holds the transaction/);
  });

  it('tokenizes strings, identifiers and comments of each dialect', () => {
    const t = (sql: string, d: SqlDialect) => tokenizeSql(sql, d).map((x) => `${x.t}:${x.v}`);
    expect(t('select "a""b", \'c\'\'d\' -- x\n', 'postgres')).toEqual(['word:select', 'qident:a"b', 'punct:,', "string:'c''d'"]);
    expect(t('select "a", `b`', 'mysql')).toEqual(['word:select', 'string:"a"', 'punct:,', 'qident:b']);
    expect(t('select [x y] from t', 'sqlite')).toEqual(['word:select', 'qident:x y', 'word:from', 'word:t']);
    expect(t('select $1, $a$x$a$', 'postgres')).toEqual(['word:select', 'punct:$1', 'punct:,', 'string:$a$x$a$']);
  });
});
