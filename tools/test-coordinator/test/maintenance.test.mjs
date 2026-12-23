// Maintenance-guard tests. Synthetic homes, a FAKE launchctl and a temporary LaunchAgents directory only:
// no test can unload, disable, reload or signal the live com.spashtai.test-worker service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Coordinator, git, processIdentity } from '../core.mjs';
import { serviceCommand, serviceOverview, doctor, DISRUPTIVE, confirmationPhrase, maintenanceFile, recentEvents, LABEL } from '../service.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '../../..');
const cli = path.join(source, 'tools/test-coordinator/cli.mjs');
const harness = path.join(here, 'worker-harness.mjs');
const TEST_LABEL = 'com.spashtai.test-worker.guardtest';
const mac = process.platform === 'darwin';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 20_000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error(`Timed out waiting for ${what}`); await sleep(100); }
}
function fakeLaunchctl(loaded = true) {
  const fn = (...args) => {
    fn.calls.push(args);
    if (args[0] === 'print') { if (!fn.loaded) throw Error('Could not find service'); return '\tstate = running\n\tpid = 4242\n'; }
    if (args[0] === 'bootout') fn.loaded = false;
    if (args[0] === 'bootstrap') fn.loaded = true;
    return '';
  };
  fn.calls = []; fn.loaded = loaded; fn.mutating = () => fn.calls.filter(c => c[0] !== 'print');
  return fn;
}
const owner = action => ({ isTTY: true, asked: 0, ask: async function () { this.asked++; return confirmationPhrase(action); } });
function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-service-test-guard-')));
  const workers = [];
  t.after(() => { for (const w of workers) { try { w.kill('SIGKILL'); } catch {} } fs.rmSync(temp, { recursive: true, force: true }); });
  const root = path.join(temp, 'repo'); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'README'), 'synthetic\n');
  execFileSync('git', ['init', '-q', root]); git(root, 'config', 'user.email', 'test@example.invalid'); git(root, 'config', 'user.name', 'Fixture');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'Synthetic fixture');
  const home = path.join(temp, 'home'), plistDir = path.join(temp, 'LaunchAgents'); fs.mkdirSync(plistDir);
  const coordinator = new Coordinator(home);
  let n = 0;
  const submit = code => {
    const file = path.join(temp, `plan-${n++}.json`);
    fs.writeFileSync(file, JSON.stringify({ steps: [{ argv: [process.execPath, '-e', code], timeoutMinutes: 1 }] }), { mode: 0o600 });
    return coordinator.submit({ root, profile: 'focused', plan: file, owner: 'Claude' });
  };
  const job = async id => (await coordinator.status()).jobs.find(j => j.id === id);
  const worker = (mode = 'service') => {
    const p = spawn(process.execPath, [harness, home, mode], { stdio: ['ignore', 'pipe', 'pipe'] });
    p.output = ''; p.stdout.on('data', b => p.output += b); p.stderr.on('data', b => p.output += b);
    p.exited = new Promise(resolve => p.on('exit', (code, signal) => resolve({ code, signal })));
    workers.push(p); return p;
  };
  const opts = extra => ({ home, label: TEST_LABEL, plistDir, probe: () => [], launchctl: fakeLaunchctl(), ...extra });
  return { temp, root, home, plistDir, coordinator, submit, job, worker, opts };
}
const js = v => JSON.stringify(v);

test('every disruptive service command refuses without an interactive owner, changing nothing', { skip: !mac }, async t => {
  const f = fixture(t);
  for (const action of DISRUPTIVE.filter(a => a !== 'install')) {
    const launchctl = fakeLaunchctl();
    await assert.rejects(serviceCommand(action, f.opts({ launchctl, reason: 'routine testing', io: { isTTY: false } })), /Owner approval required/);
    assert.deepEqual(launchctl.mutating(), [], `${action} must not touch launchd`);
  }
  assert.ok(!fs.existsSync(maintenanceFile(f.home)));
  const refusals = recentEvents(f.home, 50).filter(e => e.event === 'maintenance-refused');
  assert.equal(refusals.length, DISRUPTIVE.length - 1);
  assert.equal(fs.statSync(path.join(f.home, 'service', 'events.jsonl')).mode & 0o077, 0);
});

test('an agent shell (no terminal) cannot run maintenance through the CLI', { skip: !mac }, async t => {
  const f = fixture(t);
  const run = args => new Promise(resolve => {
    const p = spawn(process.execPath, [cli, ...args, '--home', f.home, '--service-label', TEST_LABEL], { stdio: ['pipe', 'pipe', 'pipe'] });
    let err = ''; p.stderr.on('data', b => err += b); p.stdin.end(confirmationPhrase(args[1]) + '\n');   // piping the phrase is not approval
    p.on('exit', code => resolve({ code, err }));
  });
  const drain = await run(['service', 'drain', '--reason', 'try to pause worker']);
  assert.equal(drain.code, 1); assert.match(drain.err, /Owner approval required/);
  const disable = await run(['service', 'disable', '--reason', 'try to stop worker']);
  assert.equal(disable.code, 1); assert.match(disable.err, /Owner approval required|Refusing service disable/);
  assert.ok(!fs.existsSync(maintenanceFile(f.home)));
});

test('a missing reason or wrong confirmation phrase refuses with nothing changed', { skip: !mac }, async t => {
  const f = fixture(t), launchctl = fakeLaunchctl();
  await assert.rejects(serviceCommand('drain', f.opts({ launchctl, io: owner('drain') })), /--reason/);
  await assert.rejects(serviceCommand('disable', f.opts({ launchctl, reason: 'maintenance window', io: { isTTY: true, ask: async () => 'yes' } })), /did not match/);
  assert.deepEqual(launchctl.mutating(), []); assert.ok(!fs.existsSync(maintenanceFile(f.home)));
});

test('stopping or replacing the worker refuses while any test is active, even with owner approval', { skip: !mac }, async t => {
  const f = fixture(t); const { id } = await f.submit('0');
  await f.coordinator.transaction(s => { Object.assign(s.jobs[0], { status: 'running', worker: processIdentity(process.pid) }); });
  for (const action of ['disable', 'uninstall']) {
    const io = owner(action), launchctl = fakeLaunchctl();
    await assert.rejects(serviceCommand(action, f.opts({ launchctl, io, reason: 'owner maintenance' })), new RegExp(`Refusing service ${action}: job ${id} is running`));
    assert.equal(io.asked, 0, 'the owner is not even asked'); assert.deepEqual(launchctl.mutating(), []);
  }
  await f.coordinator.transaction(s => { s.jobs[0].status = 'blocked'; });
  const io = owner('disable'), launchctl = fakeLaunchctl();
  await assert.rejects(serviceCommand('disable', f.opts({ launchctl, io, reason: 'owner maintenance', probe: () => [{ pid: 4321, type: 'voice-or-release' }] })), /unmanaged or other workers' voice\/release processes are running \(4321\)/);
  assert.deepEqual(launchctl.mutating(), []);
});

test('owner-approved disable records maintenance and a private audit entry before unloading', { skip: !mac }, async t => {
  const f = fixture(t), launchctl = fakeLaunchctl(true), old = process.env.COORDINATOR_TEST_SECRET;
  process.env.COORDINATOR_TEST_SECRET = 'never-in-audit';
  try {
    const r = await serviceCommand('disable', f.opts({ launchctl, io: owner('disable'), reason: 'Upgrade coordinator version' }));
    assert.equal(r.disabled, true);
    assert.deepEqual(launchctl.mutating().map(c => c[0]), ['bootout', 'disable']);
    assert.match(launchctl.mutating()[0][1], new RegExp(`/${TEST_LABEL.replaceAll('.', '\\.')}$`));
    const m = JSON.parse(fs.readFileSync(maintenanceFile(f.home), 'utf8'));
    assert.equal(m.state, 'disabled'); assert.equal(m.reason, 'Upgrade coordinator version'); assert.equal(m.approval, 'owner-terminal');
    assert.equal(fs.statSync(maintenanceFile(f.home)).mode & 0o077, 0);
    const audit = fs.readFileSync(path.join(f.home, 'service', 'events.jsonl'), 'utf8');
    assert.match(audit, /"event":"maintenance".*"action":"disable".*"reason":"Upgrade coordinator version"/);
    assert.ok(!audit.includes('never-in-audit'));
  } finally { if (old === undefined) delete process.env.COORDINATOR_TEST_SECRET; else process.env.COORDINATOR_TEST_SECRET = old; }
});

test('resume is the explicit owner act that reloads; maintenance is otherwise never reversed', { skip: !mac }, async t => {
  const f = fixture(t), launchctl = fakeLaunchctl(true);
  fs.writeFileSync(path.join(f.plistDir, `${TEST_LABEL}.plist`), '<plist/>');
  await serviceCommand('disable', f.opts({ launchctl, io: owner('disable'), reason: 'Owner maintenance' }));
  const o = await serviceOverview(f.home, { label: TEST_LABEL, launchctl, plistDir: f.plistDir });
  assert.equal(o.state, 'maintenance-disabled'); assert.match(o.summary, /Do not reload/);
  launchctl.calls.length = 0;
  const r = await serviceCommand('resume', f.opts({ launchctl, io: owner('resume'), reason: 'Maintenance finished' }));
  assert.equal(r.resumed, true); assert.deepEqual(launchctl.mutating().map(c => c[0]), ['enable', 'bootstrap']);
  assert.ok(!fs.existsSync(maintenanceFile(f.home)));
});

test('drain lets the running test finish and starts nothing new until the owner resumes', { skip: !mac }, async t => {
  const f = fixture(t), mark = path.join(f.temp, 'a.txt'), b = path.join(f.temp, 'b.txt');
  const a = await f.submit(`setTimeout(()=>require('fs').writeFileSync(${js(mark)},'done'),1500)`);
  const w = f.worker('service');
  await until(async () => (await f.job(a.id)).status === 'running', 20_000, 'job A running');
  await serviceCommand('drain', f.opts({ io: owner('drain'), reason: 'Prepare coordinator upgrade' }));
  const next = await f.submit(`require('fs').writeFileSync(${js(b)},'ran')`);
  await until(async () => (await f.job(a.id)).status === 'completed', 20_000, 'job A completed');
  assert.equal(fs.readFileSync(mark, 'utf8'), 'done', 'drain never cut the running test short');
  await until(async () => (await f.coordinator.status()).workers.some(x => /Owner maintenance \(draining\)/.test(x.activity.reason || '')), 10_000, 'drain reason');
  await sleep(700); assert.equal((await f.job(next.id)).status, 'queued'); assert.ok(!fs.existsSync(b));
  await serviceCommand('resume', f.opts({ io: owner('resume'), reason: 'Upgrade done' }));
  await until(async () => (await f.job(next.id)).status === 'completed', 20_000, 'job B after resume');
  w.kill('SIGTERM'); await w.exited;
});

test('a stray SIGTERM is deferred until the running test finishes, then exits for restart', async t => {
  const f = fixture(t), mark = path.join(f.temp, 'mark.txt');
  const { id } = await f.submit(`setTimeout(()=>require('fs').writeFileSync(${js(mark)},'finished'),2000)`);
  const w = f.worker('service');
  await until(async () => (await f.job(id)).status === 'running', 20_000, 'running');
  w.kill('SIGTERM');
  const exit = await w.exited;
  assert.equal(exit.code, 1, 'no owner maintenance: exit 1 so launchd restarts a still-loaded agent');
  const j = await f.job(id); assert.equal(j.status, 'completed'); assert.equal(fs.readFileSync(mark, 'utf8'), 'finished');
  const events = recentEvents(f.home, 20).map(e => e.event);
  assert.ok(events.includes('termination-deferred')); assert.ok(events.includes('worker-stopped'));
  assert.equal(recentEvents(f.home, 20).find(e => e.event === 'worker-stopped').approved, false);
});

test('a stop during owner maintenance exits 0, and a reloaded worker still does not start jobs', async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.home, 'service'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(maintenanceFile(f.home), JSON.stringify({ state: 'disabled', reason: 'Owner upgrade', at: new Date().toISOString() }), { mode: 0o600 });
  const { id } = await f.submit('0');
  const w = f.worker('service');
  await until(async () => (await f.coordinator.status()).workers.some(x => /Owner maintenance \(disabled\)/.test(x.activity.reason || '')), 10_000, 'maintenance reason');
  await sleep(500); assert.equal((await f.job(id)).status, 'queued', 'a direct reload does not reverse maintenance');
  w.kill('SIGTERM'); assert.equal((await w.exited).code, 0);
  assert.equal(recentEvents(f.home, 20).find(e => e.event === 'worker-stopped').approved, true);
});

test('an unclean worker exit is recorded separately from maintenance and recovered by restart', async t => {
  const f = fixture(t);
  const first = f.worker('service');
  await until(async () => (await f.coordinator.status()).workers.some(w => w.pid === first.pid && w.health === 'live'), 10_000, 'first');
  first.kill('SIGKILL'); await first.exited;
  const second = f.worker('service');
  await until(async () => recentEvents(f.home, 20).some(e => e.event === 'previous-worker-exited-uncleanly' && e.previousPid === first.pid), 10_000, 'unclean record');
  assert.ok(!recentEvents(f.home, 20).some(e => e.event === 'maintenance'));
  second.kill('SIGTERM'); await second.exited;
});

test('status and doctor separate an unexpected unload from maintenance, read-only', { skip: !mac }, async t => {
  const f = fixture(t), launchctl = fakeLaunchctl(false);
  fs.writeFileSync(path.join(f.plistDir, `${TEST_LABEL}.plist`), '<plist/>');
  await f.coordinator.hold('Existing Copilot run'); await f.submit('0');
  const stateFile = path.join(f.home, 'state.json'), before = fs.statSync(stateFile);
  const o = await serviceOverview(f.home, { label: TEST_LABEL, launchctl, plistDir: f.plistDir });
  assert.equal(o.state, 'unloaded-unexpectedly'); assert.match(o.summary, /NO owner maintenance record/); assert.match(o.summary, /Do not reload it yourself/);
  const d = await doctor(f.home, { label: TEST_LABEL, launchctl, plistDir: f.plistDir, probe: () => [{ pid: 999, type: 'voice-or-release' }] });
  assert.equal(d.readOnly, true); assert.equal(d.queue.queued.length, 1);
  assert.ok(d.blockers.some(b => /Existing Copilot run/.test(b))); assert.ok(d.blockers.some(b => /999/.test(b)));
  assert.ok(d.blockers.some(b => /unloaded/i.test(b) || /NO owner maintenance/.test(b)));
  assert.match(d.guidance, /Never disable, unload, reinstall or kill/);
  assert.deepEqual(launchctl.mutating(), []);
  const after = fs.statSync(stateFile); assert.equal(after.mtimeMs, before.mtimeMs); assert.ok(!fs.existsSync(path.join(f.home, 'state.lock')));
});

test('a hand-started work --service and a competing label are refused', async t => {
  const f = fixture(t);
  const env = { ...process.env }; delete env.XPC_SERVICE_NAME;
  const r = await new Promise(resolve => {
    const p = spawn(process.execPath, [cli, 'work', '--service', '--home', f.home], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; p.stderr.on('data', b => err += b); p.on('exit', code => resolve({ code, err }));
  });
  assert.equal(r.code, 1); assert.match(r.err, /launchd entry point/);
  assert.equal((await f.coordinator.status()).workers.length, 0);
  await assert.rejects(serviceCommand('status', { label: `${LABEL}.second` }), /synthetic self-test homes/);
});

test('repair-lock refuses while any worker heartbeat is live', async t => {
  const f = fixture(t); const w = f.worker('watch');
  await until(async () => (await f.coordinator.status()).workers.some(x => x.health === 'live'), 10_000, 'watch worker');
  fs.mkdirSync(path.join(f.home, 'state.lock'), { mode: 0o700 }); fs.writeFileSync(path.join(f.home, 'state.lock', 'owner.json'), JSON.stringify({ pid: 999_999 }));
  const r = await new Promise(resolve => {
    const p = spawn(process.execPath, [cli, 'repair-lock', '--home', f.home], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = ''; p.stderr.on('data', b => err += b); p.on('exit', code => resolve({ code, err }));
  });
  assert.equal(r.code, 1); assert.match(r.err, /worker heartbeat/); assert.ok(fs.existsSync(path.join(f.home, 'state.lock')));
  fs.rmSync(path.join(f.home, 'state.lock'), { recursive: true }); w.kill('SIGINT'); await w.exited;
});

test('owner install from an installed version writes the plist and refuses while a test runs', { skip: !mac }, async t => {
  const f = fixture(t);
  for (const file of ['core.mjs', 'cli.mjs', 'service.mjs', 'install.mjs']) {
    const out = path.join(f.root, 'tools/test-coordinator', file); fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(source, 'tools/test-coordinator', file), out);
  }
  git(f.root, 'add', '.'); git(f.root, 'commit', '-qm', 'Fixture coordinator');
  execFileSync(process.execPath, [path.join(f.root, 'tools/test-coordinator/install.mjs'), '--home', f.home], { stdio: 'ignore' });
  const commit = git(f.root, 'rev-parse', 'HEAD');
  const installed = await import(pathToFileURL(path.join(f.home, 'versions', commit, 'service.mjs')).href);
  const base = { home: f.home, label: TEST_LABEL, plistDir: f.plistDir, probe: () => [], lint: () => {}, node: process.execPath };
  const { id } = await f.submit('0');
  await f.coordinator.transaction(s => { Object.assign(s.jobs.find(j => j.id === id), { status: 'running', worker: processIdentity(process.pid) }); });
  await assert.rejects(installed.serviceCommand('install', { ...base, launchctl: fakeLaunchctl(true), io: owner('install'), reason: 'Move to new version' }), /Refusing service install/);
  await f.coordinator.transaction(s => { s.jobs.find(j => j.id === id).status = 'blocked'; });
  await assert.rejects(installed.serviceCommand('install', { ...base, launchctl: fakeLaunchctl(true), io: { isTTY: false }, reason: 'Move to new version' }), /Owner approval required/);
  const launchctl = fakeLaunchctl(true);
  const r = await installed.serviceCommand('install', { ...base, launchctl, io: owner('install'), reason: 'Move to new version' });
  assert.equal(r.installed, true); assert.deepEqual(launchctl.mutating().map(c => c[0]), ['bootout', 'enable', 'bootstrap']);
  assert.match(fs.readFileSync(path.join(f.plistDir, `${TEST_LABEL}.plist`), 'utf8'), new RegExp(`/versions/${commit}/cli\\.mjs`));
  assert.ok(!fs.existsSync(installed.maintenanceFile(f.home)), 'install is an explicit owner act that ends maintenance');
});

// ---------- races between maintenance and job claims ----------
const coreUrl = pathToFileURL(path.join(source, 'tools/test-coordinator/core.mjs')).href;
// A worker WITHOUT the maintenance hook, like the installed 42d4201 service: it honours holds only.
const legacyClaim = home => execFileSync(process.execPath, ['--input-type=module', '-e',
  `import { Coordinator } from ${JSON.stringify(coreUrl)}; const r = await new Coordinator(${JSON.stringify(home)}).workOnce({ probe: () => [], access: () => ({ ok: true }) }); console.log(JSON.stringify(r));`], { encoding: 'utf8' });

test('service replacement reserves the queue, so even an older worker cannot start a job meanwhile', { skip: !mac }, async t => {
  // No owner hold: only the command's own reservation protects the swap.
  const f = fixture(t); const { id } = await f.submit('0');
  const launchctl = fakeLaunchctl(true), seen = {};
  const inner = launchctl;
  const recording = (...args) => {
    if (args[0] === 'bootout') {
      seen.holds = JSON.parse(fs.readFileSync(path.join(f.home, 'state.json'), 'utf8')).holds.map(h => h.reason);
      seen.claim = JSON.parse(legacyClaim(f.home));   // a separate worker process tries to claim during the swap
    }
    return inner(...args);
  };
  recording.calls = inner.calls; recording.mutating = inner.mutating;
  await serviceCommand('disable', f.opts({ launchctl: recording, io: owner('disable'), reason: 'Swap during queued work' }));
  assert.deepEqual(seen.holds, ['Owner service disable in progress']);
  assert.equal(seen.claim.state, 'waiting'); assert.match(seen.claim.reason, /Operator hold/);
  assert.equal((await f.job(id)).status, 'queued', 'the queued job is untouched and still queued');
  assert.deepEqual((await f.coordinator.status()).holds, [], 'the reservation is released after success');
});

test('a job claimed during the owner confirmation refuses replacement, leaving nothing behind', { skip: !mac }, async t => {
  const f = fixture(t); const { id } = await f.submit('0'); const launchctl = fakeLaunchctl(true);
  // While the owner is typing, another worker claims the queued job.
  const io = { isTTY: true, ask: async () => {
    await f.coordinator.transaction(s => { Object.assign(s.jobs.find(j => j.id === id), { status: 'starting', worker: processIdentity(process.pid) }); });
    return confirmationPhrase('disable'); } };
  await assert.rejects(serviceCommand('disable', f.opts({ launchctl, io, reason: 'Race check' })), new RegExp(`job ${id} is starting started meanwhile`));
  assert.deepEqual(launchctl.mutating(), []); assert.deepEqual((await f.coordinator.status()).holds, []);
  assert.ok(!fs.existsSync(maintenanceFile(f.home)));
});

test('a launchd failure part-way keeps the safety hold (fail closed) and says how to release it', { skip: !mac }, async t => {
  const f = fixture(t); const launchctl = fakeLaunchctl(true);
  const failing = (...args) => { if (args[0] === 'bootout') { launchctl.calls.push(args); throw Error('Boot-out failed: 5: Input/output error'); } return launchctl(...args); };
  await assert.rejects(serviceCommand('disable', f.opts({ launchctl: failing, io: owner('disable'), reason: 'Failure drill' })), /safety hold .* stays .*release-hold --id/);
  const holds = (await f.coordinator.status()).holds;
  assert.equal(holds.length, 1); assert.equal(holds[0].reason, 'Owner service disable in progress');
  assert.ok(recentEvents(f.home, 10).some(e => e.event === 'maintenance-failed' && e.action === 'disable'));
});

test('drain refuses when the running service worker is an older version that would ignore it', { skip: !mac }, async t => {
  const f = fixture(t); fs.mkdirSync(path.join(f.home, 'workers'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(f.home, 'workers', `${process.pid}.json`), JSON.stringify({ ...processIdentity(process.pid), mode: 'service',
    version: '42d420152d4a14e72db5fe7619514a5fb5c7bed9', node: process.version, startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString(), activity: { state: 'waiting' } }));
  const io = owner('drain');
  await assert.rejects(serviceCommand('drain', f.opts({ io, reason: 'Upgrade window' })), /version 42d420152d4a, which does not honour drain records\. Use hold/);
  assert.equal(io.asked, 0); assert.ok(!fs.existsSync(maintenanceFile(f.home)));
});

test('the claim re-checks maintenance under the state lock, after its preflight', async t => {
  const f = fixture(t); const { id } = await f.submit('0');
  let calls = 0;
  const r = await f.coordinator.workOnce({ probe: () => [], access: () => ({ ok: true }), mayClaim: () => (++calls >= 2 ? 'Owner maintenance (draining)' : null) });
  assert.equal(calls, 2, 'checked in the pick and again in the claim transaction');
  assert.deepEqual([r.state, r.reason], ['waiting', 'Owner maintenance (draining)']);
  assert.equal((await f.job(id)).status, 'queued');
});

test('an alternative label is refused for the shared home even through a symlinked path', async t => {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-service-test-alias-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const shared = path.join(temp, '.spashtai-testing'); fs.mkdirSync(shared); fs.symlinkSync(shared, path.join(temp, 'alias'));
  const old = process.env.HOME; process.env.HOME = temp;
  try { await assert.rejects(serviceCommand('status', { home: path.join(temp, 'alias'), label: TEST_LABEL }), /synthetic self-test homes/); }
  finally { process.env.HOME = old; }
});
