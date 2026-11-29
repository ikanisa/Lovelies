import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../../../../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('migrations.json', import.meta.url), 'utf8'));

function localCommit(commit) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  const type = execFileSync('git', ['cat-file', '--batch-check=%(objecttype)'], {
    cwd: root, input: `${commit}\n`, encoding: 'utf8', timeout: 10000,
  }).trimEnd();
  if (type === `${commit} missing`) return null;
  assert.equal(type, 'commit', `Expected pinned commit ${commit}`);
  return commit;
}

function load(commit, entries, bundledDirectory = 'supabase/migrations') {
  return entries.map(({ file, sha256 }) => {
    assert.match(file, /^\d{14}_[a-z0-9_]+\.sql$/);
    const sql = commit
      ? execFileSync('git', ['show', `${commit}:supabase/migrations/${file}`], {
        cwd: root, timeout: 10000, maxBuffer: 1024 * 1024,
      })
      : readFileSync(new URL(`${bundledDirectory}/${file}`, root));
    assert.equal(createHash('sha256').update(sql).digest('hex'), sha256, file);
    return { file, sql: sql.toString('utf8') };
  });
}

function replaceExactlyOnce(sql, pattern, replacement) {
  assert.equal([...sql.matchAll(new RegExp(pattern.source, 'g'))].length, 1, pattern.source);
  return sql.replace(pattern, replacement);
}

function renumber(migrations, firstVersion) {
  return migrations.map(({ file, sql }, index) => {
    const next = firstVersion + index;
    // Keep historical bytes and logical version names intact in their original
    // branches. Adapt only the three reviewed markers in the rehearsal.
    let adapted = replaceExactlyOnce(sql, /IF actual IS DISTINCT FROM \d+ THEN/, `IF actual IS DISTINCT FROM ${next - 1} THEN`);
    adapted = replaceExactlyOnce(adapted, /(_requires_schema_v)\d+/, (_, prefix) => `${prefix}${next - 1}`);
    adapted = replaceExactlyOnce(adapted, /(INSERT INTO (?:lovelies_private\.)?schema_versions\(version,applied_at\) VALUES\()\d+,/, (_, prefix) => `${prefix}${next},`);
    return { file, sql: adapted };
  });
}

export function migrationLineages() {
  const mainCommit = localCommit(manifest.mainCommit);
  const candidateCommit = localCommit(manifest.candidateCommit);
  const common = load(mainCommit, manifest.common);
  assert.deepEqual(load(candidateCommit, manifest.common), common);
  const main = load(mainCommit, manifest.main);
  const candidate = load(candidateCommit, manifest.candidate, 'services/supabase-api/test/consolidation/migrations');
  return {
    common,
    main: { original: main, bridge: renumber(candidate, 16), version: 15 },
    candidate: { original: candidate, bridge: renumber(main, 20), version: 19 },
  };
}

/** The historical v19 chain for testing its original migrations and upgrade path. */
export function historicalProductMigrations() {
  const { common, candidate } = migrationLineages();
  return new Map([...common, ...candidate.original].map(({ file, sql }) => [file, sql]));
}
