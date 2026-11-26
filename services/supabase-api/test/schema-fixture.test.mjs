import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixtureMigrationNames, applyFixtureMigrations } from './schema-fixture.mjs';
import { currentSchemaVersion } from '../src/schema.ts';

test('shared fixture pins the entire current migration lineage and historical cutoffs', () => {
  const all = fixtureMigrationNames();
  assert.equal(all.length, currentSchemaVersion - 7 + 1);
  assert.deepEqual(fixtureMigrationNames(7), all.slice(0, 1));
  assert.deepEqual(fixtureMigrationNames(14), all.slice(0, -1));
  for (const invalid of [0, 6, 16, 14.5, '15', null]) {
    assert.throws(() => fixtureMigrationNames(invalid), /invalid_fixture_schema_version/);
  }
  all.pop();
  assert.equal(fixtureMigrationNames().length, currentSchemaVersion - 7 + 1);
});

test('only the embedded lane substitutes the single unsupported lock statement', async () => {
  const collect = async withAdvisoryLock => {
    const statements = [];
    await applyFixtureMigrations({ exec: async sql => statements.push(sql) }, { withAdvisoryLock });
    return statements;
  };
  const native = await collect(true), embedded = await collect(false);
  const lock = 'PERFORM pg_advisory_xact_lock(704536419730718193::bigint);';
  assert.ok(native.some(sql => sql.includes(lock)));
  assert.deepEqual(embedded, native.map(sql => sql.replace(lock, '')));
});
