// Fixture-flag recovery: real child-process termination against a disposable file-backed flag store.
// No real database, shared fixture, voice session or provider is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FLAG, RecoveryError, acquireLock, assertFlagSettled, beginFlagRun, newOwner, readRecord, reconcileFlag, recordFile,
  releaseLock, resolveRecovery } from '../flag-recovery.mjs';
import { fileFlagStore, getFlag, initFlag, setFlag } from '../test-support/flag-store-fixture.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const harness = path.join(here, '../test-support/flag-matrix-harness.mjs');
const runner = path.join(here, '../run.mjs');
// Deliberately unlike every scenario value, so a leftover scenario value can never pass for the original.
const BASELINE = Object.freeze({ hidden: true, enabled: true, disabled: false });
const MANUAL = { hidden: false, enabled: true, disabled: true }, AUTO = { hidden: false, enabled: true, disabled: false };
const SCENARIOS = ['confident-interview', 'manual-interview', 'hesitant-interview', 'silence-interview', 'elevate-learner'];
const pick = v => ({ hidden: v.hidden, enabled: v.enabled, disabled: v.disabled });
const sleep = ms => new Promise(r => setTimeout(r, ms));

function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flag-recovery-test-')));
  const children = [];
  t.after(() => { for (const c of children) { try { process.kill(-c.pid, 'SIGKILL'); } catch {} } fs.rmSync(temp, { recursive: true, force: true }); });
  const dir = path.join(temp, 'recovery'), store = path.join(temp, 'flag.json');
  initFlag(store, BASELINE);
  const target = { host: '127.0.0.1', port: '55999', database: 'spashtai_regression_test', workspaceId: 'ws-test', workspaceSlug: 'release-lab', flag: FLAG };
  const run = (cfg = {}) => {
    const plan = (cfg.scenarios || SCENARIOS.map(name => ({ name }))).map(s => typeof s === 'string' ? { name: s } : s);
    // detached: its own process group, exactly as the canonical runner starts the matrix stage.
    const p = spawn(process.execPath, [harness, JSON.stringify({ dir, store, target, baseline: BASELINE, ...cfg, scenarios: plan })], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(p); p.events = []; let buffer = '';
    p.stdout.on('data', b => { buffer += b; let i; while ((i = buffer.indexOf('\n')) >= 0) { p.events.push(JSON.parse(buffer.slice(0, i))); buffer = buffer.slice(i + 1); } });
    p.exited = new Promise(resolve => p.on('exit', (code, signal) => resolve({ code, signal })));
    p.waitFor = async (pred, ms = 15_000) => { const end = Date.now() + ms; for (;;) { const e = p.events.find(pred); if (e) return e; if (Date.now() > end) throw Error(`Timed out; events ${JSON.stringify(p.events)}`); await sleep(20); } };
    p.error = () => p.events.find(e => e.event === 'error');
    return p;
  };
  const flag = () => pick(getFlag(store));
  const record = () => { try { return readRecord(dir, target); } catch (e) { return e; } };
  const s = (opts) => fileFlagStore(store, opts);
  return { temp, dir, store, target, run, flag, record, s };
}
const scenarioPlan = (slowName, ms = 30_000) => SCENARIOS.map(name => ({ name, ms: name === slowName ? ms : 5 }));

test('normal completion restores the original, verifies it and leaves no record or lock', async t => {
  const f = fixture(t); const p = f.run();
  assert.equal((await p.exited).code, 0);
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
  assert.deepEqual(fs.readdirSync(f.dir).filter(n => !n.endsWith('.tmp')), []);
});

test('a failing scenario and a timed-out scenario both restore before exiting', async t => {
  const f = fixture(t);
  const failing = f.run({ scenarios: SCENARIOS.map(name => ({ name, code: name === 'manual-interview' ? 1 : 0 })) });
  assert.equal((await failing.exited).code, 1); assert.match(failing.error().message, /did not pass: manual-interview/);
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
  const slow = f.run({ scenarios: SCENARIOS.map(name => ({ name, ms: name === 'manual-interview' ? 30_000 : 5, timeoutMs: 300 })) });
  assert.equal((await slow.exited).code, 1); assert.match(slow.error().message, /timed out: manual-interview/);
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
});

test('the runner\'s SIGTERM to the whole stage process group restores within its kill window', async t => {
  const f = fixture(t); const p = f.run({ scenarios: scenarioPlan('manual-interview') });
  await p.waitFor(e => e.event === 'scenario' && e.name === 'manual-interview');
  assert.deepEqual(f.flag(), MANUAL, 'the manual value is live while the scenario runs');
  const sent = Date.now(); process.kill(-p.pid, 'SIGTERM');   // as run.mjs does at a stage timeout
  const exit = await p.exited;
  assert.ok(Date.now() - sent < 10_000, 'finished before the runner would escalate to SIGKILL');
  assert.equal(exit.code, 143);
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
});

test('SIGKILL leaves a durable record; the next start reconciles it and never adopts the leftover value', async t => {
  const f = fixture(t); const p = f.run({ scenarios: scenarioPlan('manual-interview') });
  await p.waitFor(e => e.event === 'scenario' && e.name === 'manual-interview');
  process.kill(-p.pid, 'SIGKILL'); assert.equal((await p.exited).signal, 'SIGKILL');
  assert.deepEqual(f.flag(), MANUAL, 'not restored instantly: SIGKILL cannot be handled');
  const pending = f.record(); assert.equal(pending.writes.length, 2); assert.deepEqual(pick(pending.original), BASELINE);
  await assert.rejects(assertFlagSettled({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'recovery-pending');
  // Restart: a new run reconciles first, then records the TRUE original, not the leftover manual value.
  const next = f.run({ scenarios: scenarioPlan('elevate-learner', 2_000) });
  const began = await next.waitFor(e => e.event === 'began');
  assert.equal(began.recovered, 'restored');
  assert.deepEqual(pick(f.record().original), BASELINE);
  assert.equal((await next.exited).code, 0); assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
  await assertFlagSettled({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE });
});

for (const point of ['begin', 'intent:1', 'set:1', 'intent:2', 'set:2', 'restore-set']) {
  test(`a crash at protocol boundary "${point}" is reconciled to the original`, async t => {
    const f = fixture(t); const p = f.run({ crashAt: point });
    await p.exited; assert.ok(p.events.some(e => e.event === 'crash' && e.point === point), JSON.stringify(p.events));
    assert.ok(f.record(), 'a record survives the crash');
    const outcome = await reconcileFlag({ store: f.s(), dir: f.dir, target: f.target });
    assert.ok(['restored', 'already-restored'].includes(outcome), outcome);
    assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
  });
}

test('a failed flag change still restores the original; a failed restore keeps the record for later', async t => {
  const f = fixture(t);
  const mutation = f.run({ failCasAt: 2 });   // the manual-interview update fails at the database
  assert.equal((await mutation.exited).code, 1); assert.match(mutation.error().message, /simulated database write failure/);
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
  const restoreFails = f.run({ failRestore: true });
  assert.equal((await restoreFails.exited).code, 1);
  assert.equal(restoreFails.error().code, 'restore-failed');
  assert.notDeepEqual(f.flag(), BASELINE); assert.ok(f.record(), 'record kept, not cleared without a verified restore');
  assert.equal(await reconcileFlag({ store: f.s(), dir: f.dir, target: f.target }), 'restored');
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
});

test('corrupt, tampered or misplaced records fail closed without touching the flag', async t => {
  const f = fixture(t); const p = f.run({ crashAt: 'set:2' }); await p.exited;
  const file = recordFile(f.dir, f.target), good = fs.readFileSync(file, 'utf8'), before = getFlag(f.store);
  fs.writeFileSync(file, good.slice(0, 40));
  await assert.rejects(reconcileFlag({ store: f.s(), dir: f.dir, target: f.target }), e => e.code === 'record-corrupt');
  const tampered = JSON.parse(good); tampered.original.disabled = true; fs.writeFileSync(file, JSON.stringify(tampered));
  await assert.rejects(beginFlagRun({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'record-corrupt');
  assert.deepEqual(getFlag(f.store), before, 'nothing was modified');
  fs.writeFileSync(file, good);
  const other = { ...f.target, workspaceId: 'another-workspace' };
  fs.copyFileSync(file, recordFile(f.dir, other));
  await assert.rejects(reconcileFlag({ store: f.s(), dir: f.dir, target: other }), e => e.code === 'target-mismatch');
});

test('a second owner is refused while the first is alive, and takes over only after it is dead', async t => {
  const f = fixture(t); const a = f.run({ scenarios: scenarioPlan('manual-interview', 4_000), label: 'owner-a' });
  await a.waitFor(e => e.event === 'scenario' && e.name === 'manual-interview');
  const recordA = f.record().recordId;
  const b = f.run({ label: 'owner-b' });
  assert.equal((await b.exited).code, 1); assert.equal(b.error().code, 'concurrent-owner');
  assert.equal(f.record().recordId, recordA, 'B neither overwrote nor restored A\'s record');
  assert.deepEqual(f.flag(), MANUAL, 'B did not restore A\'s state underneath it');
  await assert.rejects(reconcileFlag({ store: f.s(), dir: f.dir, target: f.target }), e => e.code === 'concurrent-owner');
  process.kill(-a.pid, 'SIGKILL'); await a.exited;
  const c = f.run({ label: 'owner-c' });
  assert.equal((await c.waitFor(e => e.event === 'began')).recovered, 'restored');
  assert.equal((await c.exited).code, 0); assert.deepEqual(f.flag(), BASELINE);
});

test('an intervening operator change is never overwritten, during a run or after a kill', async t => {
  const f = fixture(t); const OPERATOR = { hidden: false, enabled: false, disabled: false };
  const p = f.run({ scenarios: scenarioPlan('confident-interview', 1_500) });
  await p.waitFor(e => e.event === 'scenario' && e.name === 'confident-interview');
  setFlag(f.store, OPERATOR);
  assert.equal((await p.exited).code, 1);
  assert.match(p.error().message, /changed outside this run/); assert.match(p.error().message, /NOT restored|not overwriting/);
  assert.deepEqual(f.flag(), OPERATOR, 'the operator value stands');
  const pending = f.record(); assert.ok(pending, 'record kept for a decision');
  await assert.rejects(reconcileFlag({ store: f.s(), dir: f.dir, target: f.target }), e => e.code === 'intervening-change');
  assert.equal(await resolveRecovery({ store: f.s(), dir: f.dir, target: f.target, recordId: pending.recordId, action: 'keep-current' }), 'cleared; current value kept by operator decision');
  assert.deepEqual(f.flag(), OPERATOR); assert.equal(f.record(), null);

  // Same value written again after our confirmed write: updatedAt reveals it.
  setFlag(f.store, BASELINE);
  const k = f.run({ scenarios: scenarioPlan('manual-interview') });
  await k.waitFor(e => e.event === 'scenario' && e.name === 'manual-interview');
  process.kill(-k.pid, 'SIGKILL'); await k.exited;
  setFlag(f.store, MANUAL);
  await assert.rejects(reconcileFlag({ store: f.s(), dir: f.dir, target: f.target }), e => e.code === 'intervening-change' && /updatedAt/.test(e.message));
  assert.deepEqual(f.flag(), MANUAL);
  const id = f.record().recordId;
  await assert.rejects(resolveRecovery({ store: f.s(), dir: f.dir, target: f.target, recordId: 'wrong-id', action: 'restore-original' }), e => e.code === 'record-mismatch');
  assert.equal(await resolveRecovery({ store: f.s(), dir: f.dir, target: f.target, recordId: id, action: 'restore-original' }), 'restored to the recorded original by operator decision');
  assert.deepEqual(f.flag(), BASELINE);
});

test('a leftover value with no record (e.g. a pre-fix kill) is never adopted as the original', async t => {
  const f = fixture(t); setFlag(f.store, MANUAL);
  const p = f.run(); assert.equal((await p.exited).code, 1); assert.equal(p.error().code, 'baseline-mismatch');
  assert.deepEqual(f.flag(), MANUAL); assert.equal(f.record(), null);
});

test('unavailable or unsafe recovery storage and unreadable targets fail closed before any change', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.dir, { mode: 0o755 }); fs.chmodSync(f.dir, 0o755);
  await assert.rejects(beginFlagRun({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'storage-unavailable');
  fs.rmSync(f.dir, { recursive: true }); fs.writeFileSync(f.dir, 'not a directory');
  await assert.rejects(beginFlagRun({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'storage-unavailable');
  fs.rmSync(f.dir);
  await assert.rejects(beginFlagRun({ store: f.s({ failRead: () => true }), dir: f.dir, target: f.target, baseline: BASELINE }), e => e.code === 'target-unverifiable');
  await assert.rejects(beginFlagRun({ store: f.s(), dir: f.dir, target: f.target, baseline: undefined }), e => e.code === 'baseline-missing');
  assert.deepEqual(f.flag(), BASELINE); assert.equal(f.record(), null);
});

test('the pre-sign check refuses a live owner, a pending record or a changed flag', async t => {
  const f = fixture(t), check = () => assertFlagSettled({ store: f.s(), dir: f.dir, target: f.target, baseline: BASELINE });
  assert.deepEqual(await check(), { flag: FLAG, ...BASELINE });
  const lock = acquireLock(f.dir, f.target, newOwner('live-test-owner'));
  await assert.rejects(check(), e => e.code === 'concurrent-owner'); releaseLock(lock);
  setFlag(f.store, AUTO); await assert.rejects(check(), e => e.code === 'baseline-mismatch');
  assert.ok(new RecoveryError('x', 'y') instanceof Error);
});

test('the canonical runner checks the flag independently before the voice groups and before signing', () => {
  const src = fs.readFileSync(runner, 'utf8');
  const at = s => { const i = src.indexOf(s); assert.ok(i >= 0, `run.mjs must contain ${s}`); return i; };
  assert.ok(at("await fixtureFlag('the voice groups', { reconcile: true })") < at("for (const context of ['personal', 'organization'])"));
  assert.ok(at("await fixtureFlag('passing voice-organization')") < at("await fixtureFlag('signing')"));
  assert.ok(at("await fixtureFlag('signing')") < at("await roleCheck('production-role-permissions-final')"));
  assert.ok(at("await roleCheck('production-role-permissions-final')") < at('signReport(report'));
  assert.match(src, /voice\.fixtureFlagBaseline/);
});
