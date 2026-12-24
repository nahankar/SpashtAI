// OPT-IN integration test against a DISPOSABLE Postgres (never a shared fixture or application database).
// Not part of gate-test discovery. Requires FIXTURE_FLAG_TEST_DATABASE_URL naming a throwaway local
// spashtai_regression_flagtest* database as a role that may create roles; the test pushes the app schema and
// writes its own rows. It measures the write-detection claim made in fixture-flags.mjs, including its limits.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { FLAG, LEGACY_LOCK_KEY, assertUnchanged, fixtureDatabase, observeStack, pgFixtureStore } from '../fixture-flags.mjs';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const url = process.env.FIXTURE_FLAG_TEST_DATABASE_URL;
if (!url || !/^\/spashtai_regression_flagtest[a-z0-9_]*$/.test(new URL(url).pathname)) throw Error('Set FIXTURE_FLAG_TEST_DATABASE_URL to a disposable local spashtai_regression_flagtest database');
const target = fixtureDatabase(url), legacyDirectory = mkdtempSync(path.join(os.tmpdir(), 'fixture-flag-pg-'));
const PRIMARY = { hidden: false, enabled: true, disabled: false, audience: 'SELECTED_USERS' };
let db, readerUrl, workspace, users;

before(async () => {
  execFileSync(path.join(root, 'node_modules/.bin/prisma'), ['db', 'push', '--schema', 'apps/server/prisma/schema.prisma', '--skip-generate', '--accept-data-loss'],
    { cwd: root, env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
  db = new PrismaClient({ datasourceUrl: url });
  await db.platformFeatureFlag.deleteMany({ where: { feature: FLAG } });
  workspace = await db.workspace.create({ data: { kind: 'ORGANIZATION', slug: `flagtest-${randomBytes(3).toString('hex')}`, name: 'Release regression lab' } });
  users = await Promise.all(['a', 'b'].map(n => db.user.create({ data: { email: `flagtest-${n}-${randomBytes(3).toString('hex')}@example.invalid` } })));
  await db.platformFeatureFlag.create({ data: { feature: FLAG, label: 'Interview conversation', ...PRIMARY } });
  await db.userFeatureGrant.create({ data: { userId: users[0].id, feature: FLAG } });
  // The least-privileged role the migration recommends for fixtureDatabaseUrl: SELECT on three tables, nothing else.
  const password = randomBytes(18).toString('hex');
  await db.$executeRawUnsafe('DROP ROLE IF EXISTS spashtai_flag_reader_test');
  await db.$executeRawUnsafe(`CREATE ROLE spashtai_flag_reader_test LOGIN PASSWORD '${password}'`);
  await db.$executeRawUnsafe(`GRANT CONNECT ON DATABASE ${target.identity.database} TO spashtai_flag_reader_test`);
  await db.$executeRawUnsafe('GRANT USAGE ON SCHEMA public TO spashtai_flag_reader_test');
  await db.$executeRawUnsafe('GRANT SELECT ON "PlatformFeatureFlag", "UserFeatureGrant", "Session" TO spashtai_flag_reader_test');
  const u = new URL(url); u.username = 'spashtai_flag_reader_test'; u.password = password; readerUrl = u.toString();
});
after(async () => {
  if (db) {
    await db.platformFeatureFlag.deleteMany({ where: { feature: FLAG } }).catch(() => {});
    await db.$executeRawUnsafe('REASSIGN OWNED BY spashtai_flag_reader_test TO CURRENT_USER').catch(() => {});
    await db.$executeRawUnsafe('DROP OWNED BY spashtai_flag_reader_test').catch(() => {});
    await db.$executeRawUnsafe('DROP ROLE IF EXISTS spashtai_flag_reader_test').catch(() => {});
    await db.$disconnect();
  }
});

async function observe(extra = {}) {
  const store = await pgFixtureStore(readerUrl);
  try { return await observeStack({ stack: 'primary', target, store, legacyDirectory, ...extra }); } finally { await store.close(); }
}
const changed = (before, after) => assert.throws(() => assertUnchanged(before, after), e => e.code === 'changed');

test('a read-only role observes the row; repeated observations and FOR SHARE row locks leave it unchanged', async () => {
  const first = await observe();
  assert.deepEqual({ hidden: first.hidden, disabled: first.disabled, audience: first.audience, grantCount: first.grantCount }, { hidden: false, disabled: false, audience: 'SELECTED_USERS', grantCount: 1 });
  assertUnchanged(first, await observe());
  await db.$transaction(async tx => { await tx.$queryRaw`SELECT feature FROM "PlatformFeatureFlag" WHERE feature = ${FLAG} FOR SHARE`; await tx.$queryRaw`SELECT "userId" FROM "UserFeatureGrant" WHERE feature = ${FLAG} FOR SHARE`; });
  assertUnchanged(first, await observe());
  const reader = new PrismaClient({ datasourceUrl: readerUrl });
  try { await assert.rejects(reader.$executeRaw`UPDATE "PlatformFeatureFlag" SET hidden = hidden WHERE feature = ${FLAG}`, /permission denied/); }
  finally { await reader.$disconnect(); }
});

test('xmin detects writes that updatedAt cannot: identical values, raw SQL and an unrelated column', async () => {
  for (const sql of [
    `UPDATE "PlatformFeatureFlag" SET disabled = disabled, hidden = hidden WHERE feature = '${FLAG}'`,
    `UPDATE "PlatformFeatureFlag" SET disabled = true WHERE feature = '${FLAG}'; UPDATE "PlatformFeatureFlag" SET disabled = false WHERE feature = '${FLAG}'`,
    `UPDATE "PlatformFeatureFlag" SET label = label || '' WHERE feature = '${FLAG}'`,
  ]) {
    const before = await observe();
    for (const statement of sql.split('; ')) await db.$executeRawUnsafe(statement);
    const after = await observe();
    assert.equal(after.updatedAt, before.updatedAt, 'raw SQL left updatedAt alone');
    assert.deepEqual([after.hidden, after.disabled, after.audience], [before.hidden, before.disabled, before.audience], 'values are back where they were');
    assert.notEqual(after.xmin, before.xmin); changed(before, after);
  }
  const before = await observe();
  await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { disabled: false } });   // Prisma write of the same value
  changed(before, await observe());
});

test('delete and re-insert of the row, and of a grant, are detected', async () => {
  let before = await observe();
  const row = await db.platformFeatureFlag.findUnique({ where: { feature: FLAG } });
  const grants = await db.userFeatureGrant.findMany({ where: { feature: FLAG } });
  await db.platformFeatureFlag.delete({ where: { feature: FLAG } });
  await db.platformFeatureFlag.create({ data: { ...row } });
  for (const g of grants) await db.userFeatureGrant.create({ data: { userId: g.userId, feature: FLAG } });
  changed(before, await observe());
  before = await observe();
  await db.userFeatureGrant.deleteMany({ where: { feature: FLAG } });
  await db.userFeatureGrant.create({ data: { userId: users[0].id, feature: FLAG } });
  changed(before, await observe());
});

test('xmin identifies the last writing (sub)transaction, not a count: one transaction with several writes is one change', async () => {
  const before = await observe();
  const [{ top }] = await db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET disabled = true WHERE feature = ${FLAG}`;
    await tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET disabled = false WHERE feature = ${FLAG}`;
    await tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET label = label WHERE feature = ${FLAG}`;
    return tx.$queryRaw`SELECT txid_current()::text AS top`;
  });
  const after = await observe();
  assert.equal(after.xmin, top, 'three updates in one transaction leave that transaction id, once');
  changed(before, after);
  // A write inside a savepoint carries the subtransaction id, which is still a new value.
  const again = await observe();
  await db.$transaction(async tx => { await tx.$executeRawUnsafe('SAVEPOINT s'); await tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET hidden = hidden WHERE feature = ${FLAG}`; await tx.$executeRawUnsafe('RELEASE SAVEPOINT s'); });
  changed(again, await observe());
});

test('maintenance keeps xmin and is not reported as a write: VACUUM FREEZE, VACUUM FULL and CLUSTER', async () => {
  const before = await observe();
  for (const sql of ['VACUUM (FREEZE) "PlatformFeatureFlag"', 'VACUUM (FREEZE) "UserFeatureGrant"', 'VACUUM FULL "PlatformFeatureFlag"', 'VACUUM FULL "UserFeatureGrant"', 'CLUSTER "PlatformFeatureFlag" USING "PlatformFeatureFlag_feature_key"'])
    await db.$executeRawUnsafe(sql);
  assertUnchanged(before, await observe());
});

test('an uncommitted or rolled-back write is never visible and leaves the row version as it was', async () => {
  const before = await observe();
  await assert.rejects(db.$transaction(async tx => { await tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET disabled = true WHERE feature = ${FLAG}`; throw Error('rollback'); }), /rollback/);
  assertUnchanged(before, await observe());
});

test('observations carry the server identity; the store reads in a read-only REPEATABLE READ transaction', async () => {
  const o = await observe();
  const [{ id, oid }] = await db.$queryRaw`SELECT system_identifier::text AS id, (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS oid FROM pg_control_system()`;
  assert.deepEqual(o.server, { systemIdentifier: id, databaseOid: oid });
  // The same transaction shape as pgFixtureStore.readFlag: one snapshot for every statement, and writes are refused.
  await db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [{ level }] = await tx.$queryRaw`SELECT current_setting('transaction_isolation') AS level`;
    assert.equal(level, 'repeatable read');
    const [{ a }] = await tx.$queryRaw`SELECT pg_current_snapshot()::text AS a`;
    await db.$executeRaw`UPDATE "PlatformFeatureFlag" SET label = label WHERE feature = ${FLAG}`;   // a concurrent commit
    const [{ b }] = await tx.$queryRaw`SELECT pg_current_snapshot()::text AS b`;
    assert.equal(a, b, 'later statements still read the first snapshot');
    await assert.rejects(tx.$executeRaw`UPDATE "PlatformFeatureFlag" SET label = label WHERE feature = ${FLAG}`, /read-only transaction/);
  }, { isolationLevel: 'RepeatableRead' }).catch(error => { if (!/read-only transaction/.test(String(error))) throw error; });
});

test('documented limit: a grant added and removed between the two observations leaves no trace', async () => {
  const before = await observe();
  await db.userFeatureGrant.create({ data: { userId: users[1].id, feature: FLAG } });
  await db.userFeatureGrant.deleteMany({ where: { feature: FLAG, userId: users[1].id } });
  assertUnchanged(before, await observe());
});

test('incorrect values and a missing row are rejected', async () => {
  await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { disabled: true } });
  await assert.rejects(observe(), e => e.code === 'mismatch');
  await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { disabled: false, audience: 'EVERYONE' } });
  await assert.rejects(observe(), e => e.code === 'mismatch');
  await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { audience: 'SELECTED_USERS', enabled: false } });
  assert.equal((await observe()).enabled, false, 'legacy enabled is recorded, not compared');
  await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { enabled: true } });
  const row = await db.platformFeatureFlag.findUnique({ where: { feature: FLAG } });
  const grants = await db.userFeatureGrant.findMany({ where: { feature: FLAG } });
  await db.platformFeatureFlag.delete({ where: { feature: FLAG } });
  await assert.rejects(observe(), e => e.code === 'missing');
  await db.platformFeatureFlag.create({ data: { ...row } });
  for (const g of grants) await db.userFeatureGrant.create({ data: { userId: g.userId, feature: FLAG } });
});

test('an unreachable database is unreadable, not a pass', async () => {
  const u = new URL(readerUrl); u.pathname = '/spashtai_regression_flagtest_absent';
  const store = await pgFixtureStore(u.toString());
  try { await assert.rejects(observeStack({ stack: 'primary', target: fixtureDatabase(u.toString()), store, legacyDirectory }), e => e.code === 'unreadable'); }
  finally { await store.close().catch(() => {}); }
});

test('the legacy advisory lock held by another session blocks; the check itself holds nothing afterwards', async () => {
  const holder = new PrismaClient({ datasourceUrl: (() => { const u = new URL(url); u.searchParams.set('connection_limit', '1'); return u.toString(); })() });
  try {
    const [k0, k1] = LEGACY_LOCK_KEY;
    assert.equal((await holder.$queryRaw`SELECT pg_try_advisory_lock(${k0}::int4, ${k1}::int4) AS ok`)[0].ok, true);
    await assert.rejects(observe(), e => e.code === 'owned');
    await holder.$queryRaw`SELECT pg_advisory_unlock(${k0}::int4, ${k1}::int4)`;
    await observe();
    const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = ${k0}::oid AND objid = ${k1}::oid`;
    assert.equal(n, 0);
  } finally { await holder.$disconnect(); }
});

test('the pre-sign observation requires every session the stack created to be in its database', async () => {
  const sessions = await Promise.all([0, 1].map(() => db.session.create({ data: { userId: users[0].id, module: 'interview', workspaceId: workspace.id, workspaceKind: 'ORGANIZATION' } })));
  const ids = sessions.map(s => s.id), window = id => ({ sessionId: id, startedAt: new Date(Date.now() - 60_000).toISOString(), endedAt: new Date().toISOString() });
  assert.deepEqual((await observe({ sessions: ids.map(window) })).sessions, [...ids].sort());
  await assert.rejects(observe({ sessions: [...ids.map(window), window('session_from_another_stack')] }), e => e.code === 'binding');
  // A session that exists but started long before its case (for example in a copied database) does not bind.
  await db.session.update({ where: { id: ids[0] }, data: { startedAt: new Date(Date.now() - 86_400_000) } });
  await assert.rejects(observe({ sessions: ids.map(window) }), e => e.code === 'binding');
  await db.session.deleteMany({ where: { id: { in: ids } } });
});
