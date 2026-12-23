// OPT-IN integration test against a DISPOSABLE Postgres (never a shared fixture or application database).
// Not part of gate-test discovery. Requires FLAG_RECOVERY_TEST_DATABASE_URL naming a throwaway local
// spashtai_regression_flagtest* database; the test pushes the app schema into it and writes its own rows.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { FLAG, assertFlagSettled, newOwner, nextStamp, readRecord, reconcileFlag } from '../flag-recovery.mjs';
import { fixtureDatabase, openFixture } from '../voice-matrix.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(here, '../../..');
const url = process.env.FLAG_RECOVERY_TEST_DATABASE_URL;
if (!url || !/\/spashtai_regression_flagtest[a-z0-9_]*$/.test(new URL(url).pathname)) throw Error('Set FLAG_RECOVERY_TEST_DATABASE_URL to a disposable local spashtai_regression_flagtest database');
fixtureDatabase(url);
const BASELINE = { hidden: true, enabled: true, disabled: false, audience: 'SELECTED_USERS' }, MANUAL = { hidden: false, enabled: true, disabled: true };
const pick = v => ({ hidden: v.hidden, enabled: v.enabled, disabled: v.disabled });
const FLAGS = { hidden: BASELINE.hidden, enabled: BASELINE.enabled, disabled: BASELINE.disabled };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let db, temp, voice, scope;

before(async () => {
  execFileSync(path.join(root, 'node_modules/.bin/prisma'), ['db', 'push', '--schema', 'apps/server/prisma/schema.prisma', '--skip-generate', '--accept-data-loss'],
    { cwd: root, env: { ...process.env, DATABASE_URL: url }, stdio: 'ignore' });
  db = new PrismaClient({ datasourceUrl: url });
  await db.platformFeatureFlag.deleteMany({ where: { feature: FLAG } });
  await db.workspace.deleteMany({ where: { slug: 'flagtest-lab' } });
  await db.workspace.create({ data: { kind: 'ORGANIZATION', slug: 'flagtest-lab', name: 'Release regression lab' } });
  await db.platformFeatureFlag.create({ data: { feature: FLAG, label: 'Interview conversation', ...BASELINE } });
  temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flag-recovery-pg-')));
  scope = { slug: 'flagtest-lab' };
  voice = { fixtureDatabaseUrl: url, fixtureFlagBaseline: BASELINE, flagRecoveryDirectory: path.join(temp, 'recovery') };
});
after(async () => { await db?.$disconnect(); if (temp) fs.rmSync(temp, { recursive: true, force: true }); });

const flag = async () => pick(await db.platformFeatureFlag.findUnique({ where: { feature: FLAG } }));
function harness(fixture, scenarios) {
  const cfg = { prismaUrl: url, dir: fixture.dir, target: fixture.target, baseline: BASELINE, scenarios };
  const p = spawn(process.execPath, [path.join(root, 'tools/release-regression/test-support/flag-matrix-harness.mjs'), JSON.stringify(cfg)], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = ''; p.stdout.on('data', b => p.out += b);
  p.exited = new Promise(resolve => p.on('exit', (code, signal) => resolve({ code, signal })));
  p.until = async text => { const end = Date.now() + 30_000; while (!p.out.includes(text)) { if (Date.now() > end) throw Error(`Timed out: ${p.out}`); await sleep(25); } };
  return p;
}
const plan = slow => ['confident-interview', 'manual-interview', 'hesitant-interview'].map(name => ({ name, ms: name === slow ? 30_000 : 5 }));

test('Prisma compare-and-set writes the planned updatedAt, and a stale expectation never overwrites', async () => {
  const f = await openFixture(voice, scope);
  try {
    const a = await f.store.read(), planned = nextStamp(a.updatedAt);
    assert.equal(await f.store.cas(a, MANUAL, planned), true);
    const b = await f.store.read();
    assert.deepEqual(pick(b), MANUAL); assert.equal(b.updatedAt, planned, 'the recorded updatedAt is the one written');
    assert.equal(await f.store.cas(a, FLAGS, nextStamp(b.updatedAt)), false, 'stale updatedAt refuses');
    assert.equal(await f.store.cas(b, FLAGS, nextStamp(b.updatedAt)), true);
    // An ordinary Prisma update (an operator) still advances updatedAt by itself.
    const c = await f.store.read();
    await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { hidden: BASELINE.hidden } });
    assert.ok(Date.parse((await f.store.read()).updatedAt) > Date.parse(c.updatedAt));
    assert.deepEqual(f.target, { host: 'loopback', port: new URL(url).port, database: 'spashtai_regression_flagtest', workspaceId: f.target.workspaceId, workspaceSlug: 'flagtest-lab', flag: FLAG });
    assert.ok(!JSON.stringify(f.target).includes(decodeURIComponent(new URL(url).password)), 'no credentials in the binding');
  } finally { await f.db.$disconnect(); }
});

test('real database: advisory-lock ownership excludes every other client and ends with the owner\'s connection', async () => {
  const f = await openFixture(voice, scope), g = await openFixture({ ...voice, flagRecoveryDirectory: path.join(temp, 'other-worktree') }, scope);
  try {
    const held = await f.store.acquireOwnership(newOwner('pg-owner'));
    assert.ok(held); assert.equal(await g.store.acquireOwnership(newOwner('pg-other')), null, 'another directory cannot own it');
    assert.equal(await g.store.ownershipFree(), false);
    await assert.rejects(assertFlagSettled({ store: g.store, dir: g.dir, target: g.target, baseline: BASELINE }), e => e.code === 'concurrent-owner');
    await held.release(); assert.equal(await g.store.ownershipFree(), true);
    // A SIGKILLed owner's lock ends with its connection: no takeover step is needed.
    const p = harness(f, plan('manual-interview'));
    await p.until('"name":"manual-interview"');
    assert.equal(await g.store.ownershipFree(), false, 'held by the running matrix');
    process.kill(-p.pid, 'SIGKILL'); await p.exited;
    const end = Date.now() + 10_000; while (!(await g.store.ownershipFree())) { if (Date.now() > end) throw Error('lock not released'); await sleep(100); }
    assert.equal(await reconcileFlag({ store: f.store, dir: f.dir, target: f.target }), 'restored');
    assert.deepEqual(await flag(), FLAGS);
  } finally { await f.db.$disconnect(); await g.db.$disconnect(); }
});

test('real database: SIGKILL leaves the flag changed and a record; reconciliation restores and verifies it', async () => {
  const f = await openFixture(voice, scope);
  try {
    const p = harness(f, plan('manual-interview'));
    await p.until('"name":"manual-interview"');
    assert.deepEqual(await flag(), MANUAL);
    process.kill(-p.pid, 'SIGKILL'); await p.exited;
    assert.deepEqual(await flag(), MANUAL); assert.ok(readRecord(f.dir, f.target));
    await assert.rejects(assertFlagSettled({ store: f.store, dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'recovery-pending');
    assert.equal(await reconcileFlag({ store: f.store, dir: f.dir, target: f.target }), 'restored');
    assert.deepEqual(await flag(), FLAGS); assert.equal(readRecord(f.dir, f.target), null);
    await assertFlagSettled({ store: f.store, dir: f.dir, target: f.target, baseline: BASELINE });
  } finally { await f.db.$disconnect(); }
});

test('real database: group SIGTERM restores before exit; an operator change is never overwritten', async () => {
  const f = await openFixture(voice, scope);
  try {
    const p = harness(f, plan('manual-interview'));
    await p.until('"name":"manual-interview"');
    process.kill(-p.pid, 'SIGTERM');
    assert.equal((await p.exited).code, 143);
    assert.deepEqual(await flag(), FLAGS); assert.equal(readRecord(f.dir, f.target), null);

    const q = harness(f, plan('manual-interview'));
    await q.until('"name":"manual-interview"');
    process.kill(-q.pid, 'SIGKILL'); await q.exited;
    await db.platformFeatureFlag.update({ where: { feature: FLAG }, data: { hidden: false, enabled: false, disabled: false } });   // operator
    await assert.rejects(reconcileFlag({ store: f.store, dir: f.dir, target: f.target }), e => e.code === 'intervening-change');
    assert.deepEqual(await flag(), { hidden: false, enabled: false, disabled: false });
  } finally { await f.db.$disconnect(); }
});
