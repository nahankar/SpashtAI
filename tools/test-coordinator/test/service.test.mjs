// Synthetic supervision tests: disposable Git repositories, private temp homes and trivial Node commands.
// No application, container, voice session, provider or launchd service is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Coordinator, git, processIdentity, accessPreflight, ACCESS_REASON, orphanState } from '../core.mjs';
import { plist, crashGuard, installedCli, CRASH_LIMIT } from '../service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '../../..');
const harness = path.join(here, 'worker-harness.mjs');
const noExternal = () => [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 20_000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error(`Timed out waiting for ${what}`); await sleep(100); }
}
function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-service-test-')));
  const workers = [];
  t.after(() => { for (const w of workers) { try { w.kill('SIGKILL'); } catch {} } fs.rmSync(temp, { recursive: true, force: true }); });
  const root = path.join(temp, 'repo'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'README'), 'synthetic\n');
  execFileSync('git', ['init', '-q', root]); git(root, 'config', 'user.email', 'test@example.invalid'); git(root, 'config', 'user.name', 'Fixture');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'Synthetic fixture, never a real release');
  const home = path.join(temp, 'home'); const coordinator = new Coordinator(home);
  let n = 0;
  const plan = (code, timeoutMinutes = 1) => {
    const file = path.join(temp, `plan-${n++}.json`);
    fs.writeFileSync(file, JSON.stringify({ steps: [{ argv: [process.execPath, '-e', code], timeoutMinutes }] }), { mode: 0o600 });
    return file;
  };
  const submit = (code, owner = 'Claude') => coordinator.submit({ root, profile: 'focused', plan: plan(code), owner });
  const job = async id => (await coordinator.status()).jobs.find(j => j.id === id);
  const worker = (mode = 'service', env = process.env) => {
    const p = spawn(process.execPath, [harness, home, mode], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    p.output = ''; p.stdout.on('data', b => p.output += b); p.stderr.on('data', b => p.output += b);
    p.exited = new Promise(resolve => p.on('exit', (code, signal) => resolve({ code, signal })));
    workers.push(p); return p;
  };
  return { temp, root, home, coordinator, plan, submit, job, worker };
}
const js = value => JSON.stringify(value);

test('queued work without a live worker is diagnosed, and availability is never a test result', async t => {
  const f = fixture(t); await f.submit('0');
  const s = await f.coordinator.status();
  assert.equal(s.jobs[0].status, 'queued');
  assert.ok(s.diagnostics.some(d => d.startsWith('QUEUED WITHOUT WORKER')));
  assert.match(s.note, /never mean tests passed/);
});

test('supervised worker starts queued work with the submitter environment, never its own', async t => {
  const f = fixture(t), counter = path.join(f.temp, 'env.txt'), old = process.env.COORDINATOR_TEST_PROVIDER;
  try {
    process.env.COORDINATOR_TEST_PROVIDER = 'submitter-value';
    const { id } = await f.submit(`require('fs').writeFileSync(${js(counter)}, String(process.env.COORDINATOR_TEST_PROVIDER))`);
    // A service environment like launchd's: minimal, and with a conflicting provider value.
    const w = f.worker('service', { HOME: os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin', COORDINATOR_TEST_PROVIDER: 'service-value' });
    await until(async () => (await f.job(id)).status === 'completed', 20_000, 'completion');
    assert.equal(fs.readFileSync(counter, 'utf8'), 'submitter-value');
    const s = await f.coordinator.status();
    assert.equal(s.jobs[0].deploymentEligible, false);
    assert.ok(s.workers.some(x => x.mode === 'service' && x.health === 'live'));
    assert.deepEqual(s.diagnostics, []);
    assert.ok(!JSON.stringify(s).includes('service-value') && !JSON.stringify(s).includes('submitter-value'));
    // No owner maintenance record: an idle SIGTERM is treated as unexpected (exit 1, launchd restarts it).
    w.kill('SIGTERM'); assert.equal((await w.exited).code, 1);
    assert.equal((await f.coordinator.status()).workers.length, 0, 'a handled stop removes the heartbeat');
  } finally { if (old === undefined) delete process.env.COORDINATOR_TEST_PROVIDER; else process.env.COORDINATOR_TEST_PROVIDER = old; }
});

test('a killed worker is replaced without duplicate execution, retry or inferred success', async t => {
  const f = fixture(t), counter = path.join(f.temp, 'runs.txt'), after = path.join(f.temp, 'after.txt');
  const a = await f.submit(`const fs=require('fs');fs.appendFileSync(${js(counter)},'start\\n');setTimeout(()=>fs.appendFileSync(${js(counter)},'end\\n'),2500)`);
  const b = await f.submit(`require('fs').writeFileSync(${js(after)}, 'ran')`);
  const first = f.worker('service');
  await until(async () => (await f.job(a.id)).childAlive, 20_000, 'job A child');
  first.kill('SIGKILL'); await first.exited; // unexpected exit while the detached child keeps running
  const second = f.worker('service');
  await until(async () => (await f.coordinator.status()).workers.some(w => w.health === 'live' && /lost its worker/.test(w.activity.reason || '')), 10_000, 'orphan diagnosis');
  let s = await f.coordinator.status();
  assert.equal(s.jobs.find(j => j.id === a.id).status, 'running'); assert.equal(s.jobs.find(j => j.id === b.id).status, 'queued');
  assert.ok(s.diagnostics.some(d => d.startsWith(`ORPHANED JOB ${a.id}`)));
  await until(async () => (await f.job(b.id)).status === 'completed', 20_000, 'job B');
  const closed = await f.job(a.id);
  assert.equal(closed.status, 'blocked'); assert.equal(closed.recovery, 'automatic'); assert.match(closed.reason, /no pass inferred/);
  assert.equal(fs.readFileSync(counter, 'utf8'), 'start\nend\n', 'the interrupted step ran exactly once');
  assert.ok(Date.parse((await f.job(b.id)).startedAt) >= Date.parse(closed.finishedAt), 'B started only after A fully exited');
  second.kill('SIGTERM'); await second.exited;
});

test('holds keep a supervised worker waiting, with the reason visible', async t => {
  const f = fixture(t); const hold = await f.coordinator.hold('Existing Copilot run'); const { id } = await f.submit('0');
  const w = f.worker('service');
  await until(async () => (await f.coordinator.status()).workers.some(x => /Operator hold/.test(x.activity.reason || '')), 10_000, 'hold diagnosis');
  await sleep(500);
  const s = await f.coordinator.status();
  assert.equal(s.jobs[0].status, 'queued');
  assert.ok(s.diagnostics.some(d => /is waiting: Operator hold/.test(d)));
  assert.ok(!s.diagnostics.some(d => d.startsWith('QUEUED WITHOUT WORKER')));
  await f.coordinator.releaseHold(hold.id);
  await until(async () => (await f.job(id)).status === 'completed', 10_000, 'completion after hold');
  w.kill('SIGTERM'); await w.exited;
});

test('one service instance; several workers still run one heavy job at a time', async t => {
  const f = fixture(t), log = path.join(f.temp, 'intervals.txt');
  const a = f.worker('service');
  await until(async () => (await f.coordinator.status()).workers.some(w => w.mode === 'service' && w.health === 'live'), 10_000, 'service');
  const duplicate = f.worker('service');
  assert.equal((await duplicate.exited).code, 0); assert.match(duplicate.output, /Another service worker/);
  const c = f.worker('watch'), d = f.worker('watch');
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await f.submit(`const fs=require('fs');fs.appendFileSync(${js(log)},'S'+Date.now()+'\\n');setTimeout(()=>fs.appendFileSync(${js(log)},'E'+Date.now()+'\\n'),700)`)).id);
  await until(async () => (await Promise.all(ids.map(f.job))).every(j => j.status === 'completed'), 30_000, 'all jobs');
  const events = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(events.length, 6);
  for (let i = 0; i < events.length; i += 2) { assert.equal(events[i][0], 'S'); assert.equal(events[i + 1][0], 'E'); }
  for (const w of [a, c, d]) w.kill('SIGTERM');
});

test('a restart loop stops the service instead of looping, until an operator resets it', async t => {
  const f = fixture(t); const dir = path.join(f.home, 'service'); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'starts.json'), JSON.stringify(Array.from({ length: CRASH_LIMIT }, () => Date.now() - 1000)), { mode: 0o600 });
  const w = f.worker('service'); assert.equal((await w.exited).code, 0, 'exit 0: launchd KeepAlive(SuccessfulExit=false) will not restart');
  assert.match(w.output, /Restart loop detected/);
  await f.submit('0');
  const s = await f.coordinator.status();
  assert.ok(s.diagnostics.some(d => d.startsWith('SERVICE STOPPED'))); assert.equal(s.jobs[0].status, 'queued');
  assert.match(crashGuard(f.home), /stopped after a restart loop/);
  fs.rmSync(path.join(dir, 'stopped.json')); fs.rmSync(path.join(dir, 'starts.json'));
  assert.equal(crashGuard(f.home), null);
});

test('recovery fails closed: no process table, or no recorded child, means no automatic recovery', async t => {
  const f = fixture(t); const { id } = await f.submit('0');
  const dead = { pid: 999_999, birth: 'Thu Jan  1 00:00:00 1970' };
  await f.coordinator.transaction(s => { Object.assign(s.jobs[0], { status: 'running', worker: dead }); });
  await assert.rejects(f.coordinator.workOnce({ probe: noExternal, autoRecover: true, processes: () => { throw Error('Process inspection unavailable'); } }));
  assert.equal((await f.job(id)).status, 'running');
  const r = await f.coordinator.workOnce({ probe: noExternal, autoRecover: true });
  assert.match(r.reason, /no recorded child/); assert.equal((await f.job(id)).status, 'running');
  // Without autoRecover (one-shot work), nothing is ever closed automatically.
  await f.coordinator.transaction(s => { s.jobs[0].child = { pid: 999_998, birth: 'unobserved' }; });
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'waiting'); assert.equal((await f.job(id)).status, 'running');
});

test('orphan classification tracks the whole detached process group, not just the direct child', () => {
  const me = processIdentity(process.pid), table = [{ pid: 50, pgid: 40, birth: 'x' }];
  assert.equal(orphanState({ status: 'running', worker: me, child: { pid: 40, birth: 'y' } }, [{ pid: process.pid, pgid: 1, birth: me.birth.replace(/\s+/g, ' ') }]), 'live');
  assert.equal(orphanState({ status: 'running', worker: { pid: 1, birth: 'z' }, child: { pid: 40, birth: 'y' } }, table), 'child-running');
  assert.equal(orphanState({ status: 'running', worker: { pid: 1, birth: 'z' }, child: { pid: 41, birth: 'y' } }, table), 'recoverable');
  assert.equal(orphanState({ status: 'starting', worker: { pid: 1, birth: 'z' } }, table), 'recoverable');
});

test('queue order holds: an incompatible-runtime head job is reported, never skipped or blocked', async t => {
  const f = fixture(t); const first = await f.submit('0'); await f.submit('1');
  await f.coordinator.transaction(s => { s.jobs[0].node = 'v0.0.0'; });
  const r = await f.coordinator.workOnce({ probe: noExternal, autoRecover: true });
  assert.equal(r.state, 'waiting'); assert.match(r.reason, /Node v0\.0\.0/); assert.equal(r.job, first.id);
  assert.deepEqual((await f.coordinator.status()).jobs.map(j => j.status), ['queued', 'queued']);
});

test('a checkout the worker cannot read (macOS privacy prompt) keeps the job queued without hanging', async t => {
  const f = fixture(t); const { id } = await f.submit('0');
  const fifo = path.join(f.temp, 'blocks-on-open'); execFileSync('mkfifo', [fifo]);
  const started = Date.now();
  assert.deepEqual(accessPreflight({ root: f.root, file: fifo }, { timeoutMs: 700 }), { ok: false, reason: ACCESS_REASON });
  assert.ok(Date.now() - started < 5_000);
  const r = await f.coordinator.workOnce({ probe: noExternal, access: () => ({ ok: false, reason: ACCESS_REASON }) });
  assert.equal(r.state, 'waiting'); assert.equal(r.job, id); assert.equal((await f.job(id)).status, 'queued');
  assert.deepEqual(accessPreflight({ root: f.root, file: path.join(f.root, 'README') }), { ok: true });
});

test('launchd definition pins an installed version, restarts only on failure and inherits no secrets', t => {
  const old = process.env.COORDINATOR_TEST_SECRET; process.env.COORDINATOR_TEST_SECRET = 'do-not-copy-into-service';
  try {
    const cli = `/Users/example/.spashtai-testing/versions/${'a'.repeat(40)}/cli.mjs`;
    const text = plist({ node: '/opt/homebrew/bin/node', cli, home: '/Users/example/.spashtai-testing' });
    assert.ok(!text.includes('do-not-copy-into-service'));
    assert.match(text, /<key>KeepAlive<\/key><dict><key>SuccessfulExit<\/key><false\/><\/dict>/);
    assert.match(text, /<key>ThrottleInterval<\/key><integer>30<\/integer>/);
    assert.match(text, /<key>ExitTimeOut<\/key><integer>21600<\/integer>/, 'a stop during a test waits for the deferred worker');
    assert.match(text, /<key>ProcessType<\/key><string>Standard<\/string>/);
    assert.match(text, new RegExp(`<string>${cli}</string>\\s*<string>work</string>\\s*<string>--service</string>`));
    const env = text.match(/<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/)[1];
    assert.deepEqual([...env.matchAll(/<key>([^<]+)<\/key>/g)].map(m => m[1]), ['HOME', 'PATH']);
    if (process.platform === 'darwin') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-service-test-plist-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      fs.writeFileSync(path.join(dir, 'x.plist'), text); execFileSync('plutil', ['-lint', path.join(dir, 'x.plist')], { stdio: 'ignore' });
    }
    assert.throws(() => installedCli(), /installed launcher/, 'a mutable checkout is never supervised');
  } finally { if (old === undefined) delete process.env.COORDINATOR_TEST_SECRET; else process.env.COORDINATOR_TEST_SECRET = old; }
});

test('upgrading the installed coordinator neither adds nor releases holds', async t => {
  const f = fixture(t);
  for (const file of ['core.mjs', 'cli.mjs', 'service.mjs', 'install.mjs']) {
    const out = path.join(f.root, 'tools/test-coordinator', file); fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(source, 'tools/test-coordinator', file), out);
  }
  git(f.root, 'add', '.'); git(f.root, 'commit', '-qm', 'Add fixture coordinator');
  const install = () => JSON.parse(execFileSync(process.execPath, [path.join(f.root, 'tools/test-coordinator/install.mjs'), '--home', f.home], { encoding: 'utf8' }));
  assert.equal(install().startupHold, true);
  const [hold] = (await f.coordinator.status()).holds; await f.coordinator.releaseHold(hold.id);
  const again = install(); assert.equal(again.workerStarted, false); assert.equal(again.startupHold, false);
  assert.equal((await f.coordinator.status()).holds.length, 0);
  const operator = await f.coordinator.hold('Operator hold during upgrade'); install();
  assert.deepEqual((await f.coordinator.status()).holds.map(h => h.id), [operator.id]);
});
