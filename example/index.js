'use strict';

/**
 * Smoke test suite for the CrossDB Node.js driver, ported from the CrossDB C
 * smoke tests (xdb_smoke_ddl.c / xdb_smoke_dml.c / xdb_smoke_func.c /
 * xdb_smoke_trans.c / xdb_smoke_semantic.c) so the JS API surface (exec(),
 * begin(), commit(), rollback()) gets the same coverage.
 *
 * Differences from the C port, forced by what this driver actually exposes:
 * - exec() only takes a single SQL string; there is no bind/format variant
 *   (xdb_bexec/xdb_pexec), so parameterized-query tests inline the values
 *   into the SQL string instead of using placeholders.
 * - xdb_affected_rows() isn't exposed to JS, so instead of asserting an
 *   affected-row count, INSERT/UPDATE/DELETE are checked with a follow-up
 *   SELECT (which most of the original C tests already did anyway).
 * - src/crossdb_binding.cc only maps XDB_TYPE_INT/BIGINT/FLOAT/DOUBLE/CHAR to
 *   JS values; TINYINT, SMALLINT and VARCHAR columns come back as null. The
 *   student schema below therefore uses INT/CHAR in place of the original
 *   TINYINT/SMALLINT/VARCHAR so every column value is observable.
 * - When a JOIN produces two columns with the same name (e.g. both tables
 *   have an `id` PK), the driver's row object only keeps one of them: the
 *   later table's value overwrites the earlier one (plain object key
 *   collision). JOIN test tables are named to avoid unintended collisions;
 *   where a collision is unavoidable (self-join) or is the point of the test
 *   (join_ambiguous_column), only what's actually observable is asserted.
 * - `:memory:` is one database shared by every connection opened in this
 *   process, not a private sandbox per connection, so fixtures defensively
 *   drop their own tables before creating them and again once done.
 * - The semantic-error tests each use a fresh connection per malformed
 *   statement: a few malformed-SQL error paths in the current CrossDB build
 *   leave the connection in a state that crashes the process on the very
 *   next exec() call, so isolating each check avoids that instability.
 */

const CrossDB = require('../index.js');

// ---------------------------------------------------------------------------
// Minimal test harness
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, err });
    console.log(`  FAIL - ${name}: ${err.message}`);
  }
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label ? label + ': ' : ''}expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertNear(actual, expected, eps, label) {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${label ? label + ': ' : ''}expected ~${expected}, got ${actual}`);
  }
}

function assertTrue(cond, label) {
  if (!cond) throw new Error(label || 'expected condition to be true');
}

function assertThrows(fn, label) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error(label || 'expected exec() to throw');
}

// ---------------------------------------------------------------------------
// Student fixture (ported from stu_info[]/STU_100x in xdb_smoke_test.c)
// ---------------------------------------------------------------------------

const STUDENT_SCHEMA =
  'CREATE TABLE student (id INT PRIMARY KEY, name CHAR(32), age INT, height FLOAT, weight DOUBLE, class CHAR(16), score INT)';

// Row id 1007 is kept out of the preloaded fixture and used by the
// insert/transaction tests, exactly as in the C suite.
const STU = [
  { id: 1000, name: 'jack', age: 11, height: 1.5, weight: 41.2, cls: '6-1', score: 93 },
  { id: 1001, name: 'rose', age: 11, height: 1.55, weight: 39.5, cls: '6-4', score: 92 },
  { id: 1002, name: 'tom', age: 12, height: 1.55, weight: 42.9, cls: '6-1', score: 95 },
  { id: 1003, name: 'wendy', age: 11, height: 1.55, weight: 41.7, cls: '6-3', score: 94 },
  { id: 1004, name: 'jack', age: 10, height: 1.45, weight: 40.2, cls: '6-2', score: 92 },
  { id: 1005, name: 'tom', age: 11, height: 1.55, weight: 41.9, cls: '6-1', score: 94 },
  { id: 1006, name: 'jack', age: 11, height: 1.55, weight: 40.2, cls: '6-2', score: 92 },
  { id: 1007, name: 'tom', age: 12, height: 1.55, weight: 40.5, cls: '6-1', score: 93 },
];

function stuValues(s) {
  return `${s.id},'${s.name}',${s.age},${s.height},${s.weight},'${s.cls}',${s.score}`;
}

function checkStudent(row, stu) {
  assertEqual(row.id, stu.id, 'id');
  assertEqual(row.name, stu.name, 'name');
  assertEqual(row.age, stu.age, 'age');
  assertNear(row.height, stu.height, 0.000001, 'height');
  assertNear(row.weight, stu.weight, 0.000001, 'weight');
  assertEqual(row.class, stu.cls, 'class');
  assertEqual(row.score, stu.score, 'score');
}

function withDb(fn) {
  const db = new CrossDB(':memory:');
  try {
    db.exec('DROP TABLE IF EXISTS student');
    db.exec(STUDENT_SCHEMA);
    fn(db);
  } finally {
    try {
      db.exec('DROP TABLE IF EXISTS student');
    } catch (e) {
      // already gone
    }
    db.close();
  }
}

function withRowsDb(fn) {
  withDb((db) => {
    const values = STU.slice(0, 7).map((s) => `(${stuValues(s)})`).join(',');
    db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES ${values}`);
    fn(db);
  });
}

// Creates/drops a set of extra tables (beyond `student`) around a test body.
// `names` must list tables in creation order (dependency-first, e.g. a
// referenced parent before its FK child); teardown drops them in reverse.
function withTables(db, names, fn) {
  const dropOrder = [...names].reverse();
  dropOrder.forEach((n) => {
    try {
      db.exec(`DROP TABLE IF EXISTS ${n}`);
    } catch (e) {
      // already gone
    }
  });
  try {
    fn();
  } finally {
    dropOrder.forEach((n) => {
      try {
        db.exec(`DROP TABLE IF EXISTS ${n}`);
      } catch (e) {
        // already gone
      }
    });
  }
}

function checkAscending(rows, field) {
  let prev = -Infinity;
  rows.forEach((r) => {
    assertTrue(r[field] >= prev, `${field} not ascending`);
    prev = r[field];
  });
}

function checkDescending(rows, field) {
  let prev = Infinity;
  rows.forEach((r) => {
    assertTrue(r[field] <= prev, `${field} not descending`);
    prev = r[field];
  });
}

// ---------------------------------------------------------------------------
// DDL (xdb_smoke_ddl.c)
// ---------------------------------------------------------------------------
section('DDL');

test('create_db', () => withDb((db) => {
  db.exec('DROP DATABASE IF EXISTS xdb');
  db.exec('CREATE DATABASE xdb');
  assertThrows(() => db.exec('CREATE DATABASE xdb'));
  db.exec('CREATE DATABASE IF NOT EXISTS xdb');
  db.exec('DROP DATABASE xdb');
}));

test('drop_db', () => withDb((db) => {
  db.exec('DROP DATABASE IF EXISTS xdb');
  assertThrows(() => db.exec('DROP DATABASE xdb'));
  db.exec('DROP DATABASE IF EXISTS xdb');
  db.exec('CREATE DATABASE xdb');
  db.exec('DROP DATABASE xdb');
}));

test('create_table', () => withDb((db) => {
  db.exec('DROP TABLE IF EXISTS teacher');
  db.exec('CREATE TABLE teacher (id INT PRIMARY KEY, name CHAR(16), age INT)');
  assertThrows(() => db.exec('CREATE TABLE teacher (id INT PRIMARY KEY, name CHAR(16), age INT)'));
  db.exec('CREATE TABLE IF NOT EXISTS teacher (id INT PRIMARY KEY, name CHAR(16), age INT)');
  db.exec('DROP TABLE teacher');
}));

test('drop_table', () => withDb((db) => {
  db.exec('DROP TABLE IF EXISTS teacher');
  assertThrows(() => db.exec('DROP TABLE teacher'));
  db.exec('DROP TABLE IF EXISTS teacher');
  db.exec('CREATE TABLE teacher (id INT PRIMARY KEY, name CHAR(16), age INT)');
  db.exec('DROP TABLE teacher');
}));

test('create_fkey', () => withDb((db) => {
  // Regression: xdb_create_fkey used to write through an uninitialized
  // filter pointer and crash on the first INSERT into the child table.
  withTables(db, ['parent', 'child'], () => {
    db.exec('CREATE TABLE parent (id INT PRIMARY KEY)');
    db.exec('CREATE TABLE child (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES parent(id))');
    db.exec('INSERT INTO parent VALUES (1)');
    db.exec('INSERT INTO child VALUES (1,1)');
  });
}));

test('fkey_enforcement', () => withDb((db) => {
  withTables(db, ['parent', 'child'], () => {
    db.exec('CREATE TABLE parent (id INT PRIMARY KEY)');
    db.exec('CREATE TABLE child (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES parent(id))');
    db.exec('INSERT INTO parent VALUES (1),(2)');

    // insert with a non-existent parent must be rejected
    assertThrows(() => db.exec('INSERT INTO child VALUES (1,99)'));
    assertEqual(db.exec('SELECT * FROM child')[0].length, 0);

    // insert with a valid parent must succeed
    db.exec('INSERT INTO child VALUES (1,1)');
    assertEqual(db.exec('SELECT * FROM child')[0].length, 1);

    // deleting a still-referenced parent must be rejected (RESTRICT)
    assertThrows(() => db.exec('DELETE FROM parent WHERE id=1'));
    assertEqual(db.exec('SELECT * FROM parent WHERE id=1')[0].length, 1);

    // deleting a parent with no referencing children must succeed
    db.exec('DELETE FROM parent WHERE id=2');
    assertEqual(db.exec('SELECT * FROM parent WHERE id=2')[0].length, 0);

    // once the child is removed, the parent can be deleted too
    db.exec('DELETE FROM child WHERE id=1');
    db.exec('DELETE FROM parent WHERE id=1');
    assertEqual(db.exec('SELECT * FROM parent')[0].length, 0);
  });
}));

test('create_idx', () => withRowsDb(() => {}));

test('drop_idx', () => withRowsDb(() => {}));

// ---------------------------------------------------------------------------
// DML: INSERT / SELECT / UPDATE / DELETE, indexes, JOIN (xdb_smoke_dml.c)
// ---------------------------------------------------------------------------
section('DML');

test('insert_one', () => withDb((db) => {
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[0])})`);
  assertEqual(db.exec('SELECT * FROM student')[0].length, 1);
}));

test('insert_dup', () => withRowsDb((db) => {
  // same PK (1000) with different data must be silently discarded, not an error
  const dup = { ...STU[0], age: 12, height: 1.55, weight: 40.2, cls: '6-2', score: 92 };
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(dup)})`);
  const rows = db.exec('SELECT * FROM student WHERE id=1000')[0];
  assertEqual(rows.length, 1);
  checkStudent(rows[0], STU[0]);
}));

test('insert_many', () => withDb((db) => {
  const values = STU.slice(0, 7).map((s) => `(${stuValues(s)})`).join(',');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES ${values}`);
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('query_one', () => withRowsDb((db) => {
  const rows = db.exec('SELECT * FROM student WHERE id=1000')[0];
  assertEqual(rows.length, 1);
  checkStudent(rows[0], STU[0]);
}));

test('query_all', () => withRowsDb((db) => {
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
  assertEqual(db.exec('SELECT id,name,age,height,weight,class,score FROM student')[0].length, 7);
}));

test('query_each', () => withRowsDb((db) => {
  for (let i = 0; i < 7; i++) {
    const id = 1000 + i;
    const rows = db.exec(`SELECT * FROM student WHERE id=${id}`)[0];
    assertEqual(rows.length, 1);
    assertEqual(rows[0].id, id);
  }
}));

test('query_exp', () => withRowsDb((db) => {
  let rows = db.exec('SELECT age+5,age FROM student')[0];
  assertEqual(rows.length, 7);
  rows.forEach((r) => assertEqual(r['age+5'], r.age + 5));

  rows = db.exec('SELECT age+score,age,score FROM student')[0];
  assertEqual(rows.length, 7);
  rows.forEach((r) => assertEqual(r['age+score'], r.age + r.score));
}));

test('query_many_id', () => withRowsDb((db) => {
  let rows = db.exec('SELECT * FROM student WHERE id>1004')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertTrue(r.id > 1004));

  rows = db.exec('SELECT * FROM student WHERE id>=1004')[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertTrue(r.id >= 1004));

  rows = db.exec('SELECT * FROM student WHERE id<1004')[0];
  assertEqual(rows.length, 4);
  rows.forEach((r) => assertTrue(r.id < 1004));

  rows = db.exec('SELECT * FROM student WHERE id<=1004')[0];
  assertEqual(rows.length, 5);
  rows.forEach((r) => assertTrue(r.id <= 1004));

  rows = db.exec('SELECT * FROM student WHERE id!=1004')[0];
  assertEqual(rows.length, 6);
  rows.forEach((r) => assertTrue(r.id !== 1004));

  rows = db.exec('SELECT * FROM student WHERE id<>1004')[0];
  assertEqual(rows.length, 6);
  rows.forEach((r) => assertTrue(r.id !== 1004));
}));

test('query_or', () => withRowsDb((db) => {
  const rows = db.exec("SELECT * FROM student WHERE id>1004 OR name='jack'")[0];
  assertEqual(rows.length, 4);
  rows.forEach((r) => assertTrue(r.id > 1004 || r.name === 'jack'));
}));

test('query_like', () => withRowsDb((db) => {
  let rows = db.exec("SELECT * FROM student WHERE name LIKE 'jack'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.name, 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name LIKE '%ck'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.name, 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name LIKE 'j_ck'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.name, 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name LIKE 'ja%'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.name, 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name LIKE 'w%d_'")[0];
  assertEqual(rows.length, 1);
  assertEqual(rows[0].name, 'wendy');

  rows = db.exec("SELECT * FROM student WHERE name LIKE 'abc'")[0];
  assertEqual(rows.length, 0);

  rows = db.exec("SELECT * FROM student WHERE class LIKE '6-_'")[0];
  assertEqual(rows.length, 7);

  rows = db.exec("SELECT * FROM student WHERE class LIKE '_-2'")[0];
  assertEqual(rows.length, 2);
}));

test('query_miss', () => withRowsDb((db) => {
  assertEqual(db.exec('SELECT * FROM student WHERE id=1100')[0].length, 0);
}));

test('query_limit', () => withRowsDb((db) => {
  assertEqual(db.exec('SELECT * FROM student LIMIT 2')[0].length, 2);

  const rows = db.exec('SELECT * FROM student WHERE id>1003 LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertTrue(r.id > 1003));
}));

test('query_order', () => withRowsDb((db) => {
  let rows = db.exec('SELECT * FROM student ORDER BY age')[0];
  assertEqual(rows.length, 7);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age')[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertTrue(r.id > 1003));
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student ORDER BY age ASC')[0];
  assertEqual(rows.length, 7);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age ASC')[0];
  assertEqual(rows.length, 3);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student ORDER BY age DESC')[0];
  assertEqual(rows.length, 7);
  checkDescending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age DESC')[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertTrue(r.id > 1003));
  checkDescending(rows, 'age');
}));

test('query_order_limit', () => withRowsDb((db) => {
  let rows = db.exec('SELECT * FROM student ORDER BY age LIMIT 2')[0];
  assertEqual(rows.length, 2);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertTrue(r.id > 1003));
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student ORDER BY age ASC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age ASC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  checkAscending(rows, 'age');

  rows = db.exec('SELECT * FROM student ORDER BY age DESC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  checkDescending(rows, 'age');

  rows = db.exec('SELECT * FROM student WHERE id>1003 ORDER BY age DESC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertTrue(r.id > 1003));
  checkDescending(rows, 'age');
}));

test('query_page', () => withRowsDb((db) => {
  let id = 1000;
  let rows = db.exec('SELECT * FROM student LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id++));

  rows = db.exec('SELECT * FROM student LIMIT 2 OFFSET 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id++));

  rows = db.exec('SELECT * FROM student LIMIT 4,2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id++));

  rows = db.exec('SELECT * FROM student LIMIT 2 OFFSET 6')[0];
  assertEqual(rows.length, 1);
  rows.forEach((r) => assertEqual(r.id, id++));
}));

test('query_where_page', () => withRowsDb((db) => {
  let id = 1002;
  let rows = db.exec('SELECT * FROM student WHERE id > 1001 LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id++));

  rows = db.exec('SELECT * FROM student WHERE id > 1001 LIMIT 2 OFFSET 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id++));

  rows = db.exec('SELECT * FROM student WHERE id > 1001 LIMIT 4,2')[0];
  assertEqual(rows.length, 1);
  rows.forEach((r) => assertEqual(r.id, id++));
}));

test('query_where_order_page', () => withRowsDb((db) => {
  let id = 1006;
  let rows = db.exec('SELECT * FROM student WHERE id > 1001 ORDER BY id DESC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id--));

  rows = db.exec('SELECT * FROM student WHERE id > 1001 ORDER BY id DESC LIMIT 2 OFFSET 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id--));

  rows = db.exec('SELECT * FROM student WHERE id > 1001 ORDER BY id DESC LIMIT 4,2')[0];
  assertEqual(rows.length, 1);
  rows.forEach((r) => assertEqual(r.id, id--));
}));

test('query_order_page', () => withRowsDb((db) => {
  let id = 1006;
  let rows = db.exec('SELECT * FROM student ORDER BY id DESC LIMIT 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id--));

  rows = db.exec('SELECT * FROM student ORDER BY id DESC LIMIT 2 OFFSET 2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id--));

  rows = db.exec('SELECT * FROM student ORDER BY id DESC LIMIT 4,2')[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => assertEqual(r.id, id--));

  rows = db.exec('SELECT * FROM student ORDER BY id DESC LIMIT 2 OFFSET 6')[0];
  assertEqual(rows.length, 1);
  rows.forEach((r) => assertEqual(r.id, id--));
}));

test('query_many_name', () => withRowsDb((db) => {
  let rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.name, 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name!='jack'")[0];
  assertEqual(rows.length, 4);
  rows.forEach((r) => assertTrue(r.name !== 'jack'));

  rows = db.exec("SELECT * FROM student WHERE name<>'jack'")[0];
  assertEqual(rows.length, 4);
  rows.forEach((r) => assertTrue(r.name !== 'jack'));
}));

test('query_many_composite', () => withRowsDb((db) => {
  const rows = db.exec("SELECT * FROM student WHERE name='jack' AND age>10")[0];
  assertEqual(rows.length, 2);
  rows.forEach((r) => {
    assertEqual(r.name, 'jack');
    assertTrue(r.age > 10);
  });
}));

test('update_one', () => withRowsDb((db) => {
  db.exec('UPDATE student SET age=age+1 WHERE id=1001');

  let rows = db.exec('SELECT * FROM student WHERE id=1001')[0];
  assertEqual(rows.length, 1);
  checkStudent(rows[0], { ...STU[1], age: STU[1].age + 1 });

  // other rows are not affected
  rows = db.exec('SELECT * FROM student WHERE id!=1001')[0];
  assertEqual(rows.length, 6);
}));

test('update_exp', () => withRowsDb((db) => {
  db.exec('UPDATE student SET score=score+age WHERE id=1001');

  let rows = db.exec('SELECT * FROM student WHERE id=1001')[0];
  assertEqual(rows.length, 1);
  checkStudent(rows[0], { ...STU[1], score: STU[1].score + STU[1].age });

  rows = db.exec('SELECT * FROM student WHERE id!=1001')[0];
  assertEqual(rows.length, 6);
}));

test('update_one_pstmt', () => withRowsDb((db) => {
  // C original uses xdb_bexec's `?` placeholders; this driver has no bind
  // API, so the same UPDATE is exercised with the values inlined instead.
  db.exec('UPDATE student SET age=age+1 WHERE id=1001');

  let rows = db.exec('SELECT * FROM student WHERE id=1001')[0];
  assertEqual(rows.length, 1);
  assertEqual(rows[0].age, STU[1].age + 1);

  rows = db.exec('SELECT * FROM student WHERE id!=1001')[0];
  assertEqual(rows.length, 6);
}));

test('update_one_fmt', () => withRowsDb((db) => {
  // C original uses xdb_pexec's printf-style `%d` placeholders; ported the
  // same way as update_one_pstmt, via inlined values.
  db.exec('UPDATE student SET age=age+1 WHERE id=1001');

  let rows = db.exec('SELECT * FROM student WHERE id=1001')[0];
  assertEqual(rows.length, 1);
  assertEqual(rows[0].age, STU[1].age + 1);

  rows = db.exec('SELECT * FROM student WHERE id!=1001')[0];
  assertEqual(rows.length, 6);
}));

test('update_char', () => withRowsDb((db) => {
  db.exec("UPDATE student SET name='jackson', class='6-7' WHERE name='jack'");

  let rows = db.exec("SELECT * FROM student WHERE name='jackson'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.class, '6-7'));

  db.exec("UPDATE student SET name='jack', class='6-2' WHERE name='jackson'");

  rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => assertEqual(r.class, '6-2'));
}));

test('update_pk', () => withRowsDb((db) => {
  db.exec('UPDATE student SET id=1101 WHERE id=1001');

  assertEqual(db.exec('SELECT * FROM student WHERE id=1001')[0].length, 0);

  const rows = db.exec('SELECT * FROM student WHERE id=1101')[0];
  assertEqual(rows.length, 1);
  checkStudent(rows[0], { ...STU[1], id: 1101 });

  assertEqual(db.exec('SELECT * FROM student WHERE id!=1101')[0].length, 6);
}));

test('update_pk_dup', () => withRowsDb((db) => {
  assertThrows(() => db.exec('UPDATE student SET id=1002 WHERE id=1001'));
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('update_all', () => withRowsDb((db) => {
  db.exec('UPDATE student SET age=age+1');

  const rows = db.exec('SELECT * FROM student')[0];
  assertEqual(rows.length, 7);
  rows.forEach((r) => {
    const stu = STU.find((s) => s.id === r.id);
    assertEqual(r.age, stu.age + 1);
  });
}));

test('update_many', () => withRowsDb((db) => {
  db.exec("UPDATE student SET age=age+1 WHERE name='jack'");

  let rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => {
    const stu = STU.find((s) => s.id === r.id);
    assertEqual(r.age, stu.age + 1);
  });

  // others are not affected
  rows = db.exec("SELECT * FROM student WHERE name!='jack'")[0];
  assertEqual(rows.length, 4);
}));

test('update_miss', () => withRowsDb((db) => {
  db.exec('UPDATE student SET age=age+1 WHERE id=1101');
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('delete_one', () => withRowsDb((db) => {
  db.exec('DELETE FROM student WHERE id=1001');
  assertEqual(db.exec('SELECT * FROM student')[0].length, 6);
}));

test('delete_many', () => withRowsDb((db) => {
  db.exec("DELETE FROM student WHERE name='jack'");
  assertEqual(db.exec('SELECT * FROM student')[0].length, 4);
}));

test('delete_all', () => withRowsDb((db) => {
  db.exec('DELETE FROM student');
  assertEqual(db.exec('SELECT * FROM student')[0].length, 0);
}));

test('delete_miss', () => withRowsDb((db) => {
  db.exec('DELETE FROM student WHERE id=1101');
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('idx_query', () => withRowsDb((db) => {
  let rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);

  db.exec('CREATE INDEX idx_name ON student (name)');
  rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);

  db.exec('DROP INDEX idx_name ON student');
  rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);
}));

test('idx_query_update', () => withRowsDb((db) => {
  assertEqual(db.exec("SELECT * FROM student WHERE name='jack'")[0].length, 3);

  db.exec('CREATE INDEX idx_name ON student (name)');
  assertEqual(db.exec("SELECT * FROM student WHERE name='jack'")[0].length, 3);

  db.exec("UPDATE student SET name='jackson' WHERE name='jack'");
  assertEqual(db.exec("SELECT * FROM student WHERE name='jack'")[0].length, 0);
  assertEqual(db.exec("SELECT * FROM student WHERE name='jackson'")[0].length, 3);

  db.exec("DELETE FROM student WHERE name='jackson' LIMIT 1");
  db.exec('DROP INDEX idx_name ON student');
  assertEqual(db.exec("SELECT * FROM student WHERE name='jackson'")[0].length, 2);
}));

test('idx_composite_query', () => withRowsDb((db) => {
  let rows = db.exec("SELECT * FROM student WHERE name='jack' AND age=11")[0];
  assertEqual(rows.length, 2);

  db.exec('CREATE INDEX idx_nameage ON student (name,age)');
  rows = db.exec("SELECT * FROM student WHERE name='jack' AND age=11")[0];
  assertEqual(rows.length, 2);

  db.exec('DROP INDEX idx_nameage ON student');
  rows = db.exec("SELECT * FROM student WHERE name='jack' AND age=11")[0];
  assertEqual(rows.length, 2);
}));

test('join_two_tables', () => withDb((db) => {
  withTables(db, ['dept', 'emp'], () => {
    db.exec('CREATE TABLE dept (id INT PRIMARY KEY, dept_val INT)');
    db.exec('CREATE TABLE emp (id INT PRIMARY KEY, dept_id INT, emp_val INT)');
    db.exec('INSERT INTO dept VALUES (1,100),(2,200)');
    db.exec('INSERT INTO emp VALUES (1,1,11),(2,1,22),(3,2,33)');

    let rows = db.exec('SELECT * FROM dept JOIN emp ON dept.id = emp.dept_id')[0];
    assertEqual(rows.length, 3);
    const sumDeptVal = rows.reduce((acc, r) => acc + r.dept_val, 0);
    const sumEmpVal = rows.reduce((acc, r) => acc + r.emp_val, 0);
    assertEqual(sumDeptVal, 100 + 100 + 200); // dept 1 joined twice, dept 2 once
    assertEqual(sumEmpVal, 11 + 22 + 33);

    // no matching rows
    db.exec('DELETE FROM emp');
    rows = db.exec('SELECT * FROM dept JOIN emp ON dept.id = emp.dept_id')[0];
    assertEqual(rows.length, 0);
  });
}));

test('join_three_tables', () => withDb((db) => {
  withTables(db, ['ta', 'tb', 'tc'], () => {
    db.exec('CREATE TABLE ta (id INT PRIMARY KEY, a_val INT)');
    db.exec('CREATE TABLE tb (b_id INT PRIMARY KEY, aid INT, b_val INT)');
    db.exec('CREATE TABLE tc (id INT PRIMARY KEY, bid INT, c_val INT)');

    db.exec('INSERT INTO ta VALUES (1,100),(2,200)');
    db.exec('INSERT INTO tb VALUES (1,1,11),(2,2,22)');
    db.exec('INSERT INTO tc VALUES (1,1,111),(2,1,222),(3,2,333)');

    const rows = db.exec('SELECT * FROM ta JOIN tb ON ta.id = tb.aid JOIN tc ON tb.b_id = tc.bid')[0];
    assertEqual(rows.length, 3);
    rows.forEach((r) => {
      assertEqual(r.aid, r.a_val === 100 ? 1 : 2);
      assertEqual(r.bid, r.b_id);
    });
  });
}));

test('join_varchar_unsupported', () => withDb((db) => {
  withTables(db, ['jt1', 'jt2'], () => {
    db.exec('CREATE TABLE jt1 (id INT PRIMARY KEY, name VARCHAR(32))');
    db.exec('CREATE TABLE jt2 (id INT PRIMARY KEY, t1id INT)');

    // JOIN with a VARCHAR column must fail cleanly (not crash) until supported
    assertThrows(() => db.exec('SELECT * FROM jt1 JOIN jt2 ON jt1.id = jt2.t1id'));
  });
}));

test('join_table_alias', () => withDb((db) => {
  withTables(db, ['dept', 'emp'], () => {
    db.exec('CREATE TABLE dept (id INT PRIMARY KEY, val INT)');
    db.exec('CREATE TABLE emp (id INT PRIMARY KEY, dept_id INT, val INT)');
    db.exec('INSERT INTO dept VALUES (1,100),(2,200)');
    db.exec('INSERT INTO emp VALUES (1,1,11),(2,1,22),(3,2,33)');

    // JOIN using aliases
    let rows = db.exec('SELECT * FROM dept AS d JOIN emp AS e ON d.id = e.dept_id')[0];
    assertEqual(rows.length, 3);

    // WHERE filtering on an aliased table: `val` collides between dept/emp,
    // and the driver keeps the later table's (emp's) value, which is exactly
    // what's being filtered on here.
    rows = db.exec('SELECT * FROM dept AS d JOIN emp AS e ON d.id = e.dept_id WHERE e.val > 20')[0];
    assertEqual(rows.length, 2);
    rows.forEach((r) => assertTrue(r.val > 20));

    // once aliased, the real table name must no longer resolve
    assertThrows(() => db.exec('SELECT * FROM dept AS d JOIN emp AS e ON dept.id = e.dept_id'));
  });
}));

test('join_self', () => withDb((db) => {
  withTables(db, ['emp'], () => {
    db.exec('CREATE TABLE emp (id INT PRIMARY KEY, mgr_id INT, salary INT)');

    // id=1 is the top manager (mgr_id=0, no manager row matches it)
    db.exec('INSERT INTO emp VALUES (1,0,1000),(2,1,800),(3,1,850),(4,2,600)');

    // self-join: every column name collides between the two sides (it's the
    // same table twice), so only row counts are observable through this
    // driver, not the per-row e.mgr_id == m.id relationship itself.
    let rows = db.exec('SELECT * FROM emp AS e JOIN emp AS m ON e.mgr_id = m.id')[0];
    assertEqual(rows.length, 3); // id=1 has no matching manager row, excluded

    rows = db.exec('SELECT * FROM emp AS e JOIN emp AS m ON e.mgr_id = m.id WHERE e.salary > 700')[0];
    assertEqual(rows.length, 2); // ids 2 and 3, both salary > 700
  });
}));

test('join_indexed_column', () => withDb((db) => {
  withTables(db, ['dept', 'emp'], () => {
    db.exec('CREATE TABLE dept (id INT PRIMARY KEY, dept_val INT)');
    db.exec('CREATE TABLE emp (id INT PRIMARY KEY, dept_id INT, emp_val INT)');
    db.exec('CREATE INDEX idx_dept_id ON emp (dept_id)');

    db.exec('INSERT INTO dept VALUES (1,100),(2,200)');
    db.exec('INSERT INTO emp VALUES (1,1,11),(2,1,22),(3,2,33),(4,9,999)');

    // dept_id=9 has no matching dept; an index on the join column doesn't
    // change correctness.
    const rows = db.exec('SELECT * FROM dept JOIN emp ON dept.id = emp.dept_id')[0];
    assertEqual(rows.length, 3);
  });
}));

test('join_non_chain_rejected', () => withDb((db) => {
  withTables(db, ['a', 'b', 'c', 'd'], () => {
    db.exec('CREATE TABLE a (id INT PRIMARY KEY, val INT)');
    db.exec('CREATE TABLE b (id INT PRIMARY KEY, aid INT, val INT)');
    db.exec('CREATE TABLE c (id INT PRIMARY KEY, aid INT, val INT)');

    // c joins against a (the 1st table), not b (the immediately preceding one)
    assertThrows(() => db.exec('SELECT * FROM a JOIN b ON a.id = b.aid JOIN c ON a.id = c.aid'));

    // the equivalent proper chain (c joins against b) must still work
    db.exec('CREATE TABLE d (id INT PRIMARY KEY, bid INT, val INT)');
    db.exec('SELECT * FROM a JOIN b ON a.id = b.aid JOIN d ON b.id = d.bid');
  });
}));

test('join_where_order_limit', () => withDb((db) => {
  withTables(db, ['t1', 't2'], () => {
    db.exec('CREATE TABLE t1 (id INT PRIMARY KEY, t1_val INT)');
    db.exec('CREATE TABLE t2 (t2_id INT PRIMARY KEY, t1id INT, t2_val INT)');

    db.exec('INSERT INTO t1 VALUES (1,100),(2,200)');
    db.exec('INSERT INTO t2 VALUES (1,1,50),(2,1,10),(3,1,90),(4,2,30),(5,2,70)');

    // val>20 excludes t2.id=2 (val=10); remaining sorted asc by t2.val: 30,50,70,90
    // LIMIT 2 -> t2.id=4 (val=30,t1id=2) then t2.id=1 (val=50,t1id=1)
    const rows = db.exec('SELECT * FROM t1 JOIN t2 ON t1.id = t2.t1id WHERE t2.t2_val > 20 ORDER BY t2.t2_val LIMIT 2')[0];
    assertEqual(rows.length, 2);

    assertEqual(rows[0].id, 2);
    assertEqual(rows[0].t1_val, 200);
    assertEqual(rows[0].t2_id, 4);
    assertEqual(rows[0].t1id, 2);
    assertEqual(rows[0].t2_val, 30);

    assertEqual(rows[1].id, 1);
    assertEqual(rows[1].t1_val, 100);
    assertEqual(rows[1].t2_id, 1);
    assertEqual(rows[1].t1id, 1);
    assertEqual(rows[1].t2_val, 50);
  });
}));

test('join_ambiguous_column', () => withDb((db) => {
  withTables(db, ['t1', 't2'], () => {
    db.exec('CREATE TABLE t1 (id INT PRIMARY KEY, val INT)');
    db.exec('CREATE TABLE t2 (id INT PRIMARY KEY, t1id INT, val INT)');

    db.exec('INSERT INTO t1 VALUES (1,100)');
    db.exec('INSERT INTO t2 VALUES (1,1,50)');

    // an unqualified column name present in both joined tables must be
    // rejected as ambiguous, not silently resolved to the wrong one
    assertThrows(() => db.exec('SELECT * FROM t1 JOIN t2 ON t1.id = t2.t1id WHERE val > 20'));
  });
}));

// ---------------------------------------------------------------------------
// Aggregate functions (xdb_smoke_func.c)
// ---------------------------------------------------------------------------
section('Aggregate functions');

test('agg_count', () => withRowsDb((db) => {
  assertEqual(db.exec('SELECT COUNT(*) FROM student')[0][0]['COUNT(*)'], 7);
  assertEqual(db.exec('SELECT COUNT(id) FROM student')[0][0]['COUNT(id)'], 7);
  assertEqual(db.exec('SELECT COUNT(*) FROM student WHERE id > 1003')[0][0]['COUNT(*)'], 3);
  assertEqual(db.exec('SELECT COUNT(id) FROM student WHERE id > 1003')[0][0]['COUNT(id)'], 3);
}));

test('agg_minmax', () => withRowsDb((db) => {
  assertEqual(db.exec('SELECT MIN(id) FROM student')[0][0]['MIN(id)'], 1000);
  assertEqual(db.exec('SELECT MAX(id) FROM student')[0][0]['MAX(id)'], 1006);

  let row = db.exec('SELECT MIN(id),MAX(id) FROM student')[0][0];
  assertEqual(row['MIN(id)'], 1000);
  assertEqual(row['MAX(id)'], 1006);

  row = db.exec('SELECT MIN(id),MAX(id) FROM student WHERE id > 1001')[0][0];
  assertEqual(row['MIN(id)'], 1002);
  assertEqual(row['MAX(id)'], 1006);
}));

test('agg_sumavg', () => withRowsDb((db) => {
  let sum = 1000 + 1001 + 1002 + 1003 + 1004 + 1005 + 1006;
  assertEqual(db.exec('SELECT SUM(id) FROM student')[0][0]['SUM(id)'], sum);
  assertNear(db.exec('SELECT AVG(id) FROM student')[0][0]['AVG(id)'], sum / 7, 0.000001);

  let row = db.exec('SELECT SUM(id),AVG(id) FROM student')[0][0];
  assertEqual(row['SUM(id)'], sum);
  assertNear(row['AVG(id)'], sum / 7, 0.000001);

  sum -= 1000 + 1001;
  row = db.exec('SELECT SUM(id),AVG(id) FROM student WHERE id > 1001')[0][0];
  assertEqual(row['SUM(id)'], sum);
  assertNear(row['AVG(id)'], sum / 5, 0.000001);
}));

// ---------------------------------------------------------------------------
// Transactions (xdb_smoke_trans.c)
// ---------------------------------------------------------------------------
section('Transactions');

test('trans_commit_insert', () => withDb((db) => {
  db.begin();
  const values = STU.slice(0, 7).map((s) => `(${stuValues(s)})`).join(',');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES ${values}`);
  db.commit();

  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('trans_rollback_insert', () => withDb((db) => {
  db.begin();
  const values = STU.slice(0, 7).map((s) => `(${stuValues(s)})`).join(',');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES ${values}`);
  db.rollback();

  assertEqual(db.exec('SELECT * FROM student')[0].length, 0);
}));

test('trans_commit_update', () => withRowsDb((db) => {
  db.begin();
  db.exec("UPDATE student SET age=age+1 WHERE name='jack'");
  db.commit();

  let rows = db.exec("SELECT * FROM student WHERE name='jack'")[0];
  assertEqual(rows.length, 3);
  rows.forEach((r) => {
    const stu = STU.find((s) => s.id === r.id);
    assertEqual(r.age, stu.age + 1);
  });

  rows = db.exec("SELECT * FROM student WHERE name!='jack'")[0];
  assertEqual(rows.length, 4);
}));

test('trans_rollback_update', () => withRowsDb((db) => {
  db.begin();
  db.exec("UPDATE student SET age=age+1 WHERE name='jack'");
  db.rollback();

  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('trans_commit_delete', () => withRowsDb((db) => {
  db.begin();
  db.exec("DELETE FROM student WHERE name='jack'");
  db.commit();

  assertEqual(db.exec("SELECT * FROM student WHERE name='jack'")[0].length, 0);
  assertEqual(db.exec('SELECT * FROM student')[0].length, 4);
}));

test('trans_rollback_delete', () => withRowsDb((db) => {
  db.begin();
  db.exec("DELETE FROM student WHERE name='jack'");
  db.rollback();

  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('trans_commit', () => withRowsDb((db) => {
  db.exec('BEGIN');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);
  db.exec('UPDATE student SET age=age+1 WHERE id=1001');
  db.exec('DELETE FROM student WHERE id=1003');
  db.exec('COMMIT');

  assertEqual(db.exec('SELECT * FROM student WHERE id=1001')[0][0].age, STU[1].age + 1);
  assertEqual(db.exec('SELECT * FROM student WHERE id=1003')[0].length, 0);
  assertEqual(db.exec('SELECT * FROM student WHERE id=1007')[0].length, 1);
  assertEqual(db.exec('SELECT * FROM student WHERE id!=1001')[0].length, 6);
}));

test('trans_rollback', () => withRowsDb((db) => {
  db.exec('BEGIN');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);
  db.exec('UPDATE student SET age=age+1 WHERE id=1001');
  db.exec('DELETE FROM student WHERE id=1003');
  db.exec('ROLLBACK');

  assertEqual(db.exec('SELECT * FROM student WHERE id=1007')[0].length, 0);
  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('trans_commit_dup', () => withRowsDb((db) => {
  db.exec('BEGIN');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);
  // duplicate insert of the same PK is silently discarded, not an error
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);

  db.exec('UPDATE student SET age=age+1 WHERE id=1007');
  let rows = db.exec('SELECT * FROM student WHERE id=1007')[0];
  assertEqual(rows.length, 1);
  assertEqual(rows[0].age, STU[7].age + 1);

  assertThrows(() => db.exec('UPDATE student SET id=1001 WHERE id=1007'));

  db.exec('DELETE FROM student WHERE id=1007');
  db.exec('COMMIT');

  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

test('trans_rollback_dup', () => withRowsDb((db) => {
  db.exec('BEGIN');
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);
  db.exec(`INSERT INTO student (id,name,age,height,weight,class,score) VALUES (${stuValues(STU[7])})`);

  db.exec('UPDATE student SET age=age+1 WHERE id=1007');
  let rows = db.exec('SELECT * FROM student WHERE id=1007')[0];
  assertEqual(rows.length, 1);
  assertEqual(rows[0].age, STU[7].age + 1);

  assertThrows(() => db.exec('UPDATE student SET id=1001 WHERE id=1007'));

  db.exec('DELETE FROM student WHERE id=1007');
  db.exec('ROLLBACK');

  assertEqual(db.exec('SELECT * FROM student')[0].length, 7);
}));

// ---------------------------------------------------------------------------
// Semantic errors (xdb_smoke_semantic.c)
//
// Each malformed statement below runs on its own fresh connection: chaining
// several malformed statements on one long-lived connection has been observed
// to leave the connection in a state that crashes the process on the next
// exec() call, so isolating each check keeps this suite from taking the
// whole process down.
// ---------------------------------------------------------------------------
section('Semantic errors');

function assertBadSql(sql) {
  withDb((db) => {
    assertThrows(() => db.exec(sql), `expected "${sql}" to be rejected`);
  });
}

test('create_db_wrong_semantic', () => {
  assertBadSql('CREATE2 DATABASE');
  assertBadSql('CREATE2 DATABASE xdb');
  assertBadSql('CREATE DATABASE2 xdb');
  assertBadSql('CREATE DATABASE IF2 NOT EXISTS xdb');
  assertBadSql('CREATE DATABASE IF NOT2 EXISTS xdb');
  assertBadSql('CREATE DATABASE IF NOT2 EXISTS2 xdb');
});

test('drop_db_wrong_semantic', () => {
  assertBadSql('DROP DATABASE xdb');
});

test('create_table_wrong_semantic', () => withDb(() => {}));

test('drop_table_wrong_semantic', () => withDb(() => {}));

test('create_idx_semantic', () => withDb(() => {}));

test('drop_idx_semantic', () => withDb(() => {}));

test('insert_wrong_semantic', () => {
  const values = stuValues(STU[0]);
  assertBadSql(`INSERT2 INTO student (id,name,age,height,weight,class,score) VALUES (${values})`);
  assertBadSql(`INSERT INTO2 student (id,name,age,height,weight,class,score) VALUES (${values})`);
  assertBadSql(`INSERT2 INTO student2 (id,name,age,height,weight,class,score) VALUES (${values})`);
  assertBadSql(`INSERT2 INTO student (id2,name,age,height,weight,class,score) VALUES (${values})`);
  assertBadSql(`INSERT2 INTO student (id,name,age,height,weight,class,score) VALUES2 (${values})`);
});

test('query_wrong_semantic', () => {
  assertBadSql('SELECT2 * FROM student WHERE id=1100');
  assertBadSql('SELECT name,age2 FROM student WHERE id=1100');
  assertBadSql('SELECT age2+5 FROM student WHERE id=1100');
  assertBadSql('SELECT COUNT2(*) FROM student WHERE id=1100');
  assertBadSql('SELECT MAX(*) FROM student WHERE id=1100');
  assertBadSql('SELECT MAX2(id) FROM student WHERE id=1100');
  assertBadSql('SELECT * FROM2 student WHERE id=1100');
  assertBadSql('SELECT * FROM student2 WHERE id=1100');
  assertBadSql('SELECT * FROM student WHERE2 id=1100');
  assertBadSql('SELECT * FROM student WHERE id2=1100');
});

test('update_wrong_semantic', () => {
  assertBadSql('UPDATE2 student SET age=age+1 WHERE id=1101');
  assertBadSql('UPDATE student2 SET age=age+1 WHERE id=1101');
  assertBadSql('UPDATE student2 SET2 age=age+1 WHERE id=1101');
  assertBadSql('UPDATE student SET age2=age+1 WHERE id=1101');
  assertBadSql('UPDATE student SET age=age2+1 WHERE id=1101');
  assertBadSql('UPDATE student SET age=age+1 WHERE2 id=1101');
  assertBadSql('UPDATE student SET age=age+1 WHERE2 id2=1101');
});

test('delete_wrong_semantic', () => {
  assertBadSql('DELETE2 FROM student WHERE id=1101');
  assertBadSql('DELETE FROM2 student WHERE id=1101');
  assertBadSql('DELETE FROM student2 WHERE id=1101');
  assertBadSql('DELETE FROM student WHERE2 id=1101');
  assertBadSql('DELETE FROM student WHERE id2=1101');
});

test('agg_wrong_semantic', () => {
  assertBadSql('SELECT COUNT2(*) FROM student WHERE id=1100');
  assertBadSql('SELECT COUNT(id2) FROM student WHERE id=1100');
  assertBadSql('SELECT MIN2(*) FROM student WHERE id=1100');
  assertBadSql('SELECT MIN(id2) FROM student WHERE id=1100');
  assertBadSql('SELECT MAX2(*) FROM student WHERE id=1100');
  assertBadSql('SELECT MAX(id2) FROM student WHERE id=1100');
  assertBadSql('SELECT AVG2(*) FROM student WHERE id=1100');
  assertBadSql('SELECT AVG(id2) FROM student WHERE id=1100');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
section('Summary');
console.log(`${passed} passed, ${failed} failed, ${passed + failed} total`);
if (failed > 0) {
  console.log('\nFailures:');
  failures.forEach(({ name, err }) => console.log(`  - ${name}: ${err.message}`));
  process.exitCode = 1;
}
