// Synthetic, disposable repositories and ephemeral signing keys ONLY. No app/voice/cloud work is started.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync } from 'node:crypto';
import { Coordinator, snapshot, git, processIdentity } from '../core.mjs';
import { submission } from '../entry.mjs';

const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const cli = path.join(source, 'tools/test-coordinator/cli.mjs');
function fixture(t, { mode = 'valid', wait = 0 } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'coordinator-test-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'repo'); fs.mkdirSync(root);
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value, { mode: 0o600 }); };
  put(path.join(root, '.gitignore'), '.release-regression/\n.env\n');
  for (const f of ['gate.mjs', 'policy.mjs', 'verify.mjs', 'production-role.mjs']) put(path.join(root, 'tools/release-regression', f), fs.readFileSync(path.join(source, 'tools/release-regression', f)));
  const { privateKey, publicKey } = generateKeyPairSync('ed25519', { privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
  const key = path.join(temp, 'test-private.pem'), pub = path.join(temp, 'test-public.pem'); put(key, privateKey); put(pub, publicKey);
  const config = path.join(temp, 'config.json'); put(config, JSON.stringify({ signingKey: key, testOnly: true }));
  put(path.join(root, 'tools/release-regression/run.mjs'), `
import * as fs from 'node:fs'; import {execFileSync} from 'node:child_process';
import {signReport,policyDigest} from './gate.mjs'; import {policy,preflightId,voiceId} from './policy.mjs';
const cfg=JSON.parse(fs.readFileSync(process.argv.at(-1))); await new Promise(r=>setTimeout(r,${wait}));
const git=(...a)=>execFileSync('git',a,{encoding:'utf8'}).trim();
const commit=git('rev-parse','HEAD'), tree=git('rev-parse','HEAD^{tree}');
if(${JSON.stringify(mode)}==='exit-failure')process.exit(1);
if(${JSON.stringify(mode)}==='no-report')process.exit(0);
const target=policy.productionRole,challenge='12345678-1234-4234-8234-123456789abc';
const role={schema:1,outcome:'passed',credentialSource:'ec2-instance-profile',commit,nonce:challenge,roleArn:target.roleArn,callerArn:'arn:aws:sts::'+target.roleArn.split(':')[4]+':assumed-role/'+target.roleArn.split('/').at(-1)+'/'+target.instanceId,instanceId:target.instanceId,region:target.region,model:target.model,streamedResponseReceived:true,stopReason:'end_turn',requestId:'synthetic-unit-test',checkedAt:new Date().toISOString()};
const stages=policy.stages.map(id=>({id,status:'passed',exit:0,evidenceDigest:'a'.repeat(64),...(id.startsWith('production-role-permissions')?{challenge,productionRole:role}:{})}));
const t0=Date.now()-2000;let n=0;
for(const scope of policy.matrix){const second=scope.stack==='organizationManual';
const binding={stack:scope.stack,context:scope.context,workspace:scope.context==='personal'?'Personal':'release-lab',target:'http://localhost:'+(second?5684:5683)+'/',api:'http://localhost:'+(second?4620:4610)+'/',livekit:'ws://localhost:'+(second?7955:7940)+'/'};
stages.find(s=>s.id===preflightId(scope)).voice=binding;
for(const item of scope.scenarios){n++;stages.find(s=>s.id===voiceId(scope,item.scenario)).voice={...binding,...item,passed:1,failFast:true,sessionId:'session_synthetic_'+n,startedAt:new Date(t0+200+n*10).toISOString(),endedAt:new Date(t0+205+n*10).toISOString(),database:{host:'loopback',port:second?'55602':'55601',database:'spashtai_regression_voice'}};}}
const ff=(phase,stack,at)=>({phase,stack,checkedAt:new Date(at).toISOString(),database:{host:'loopback',port:stack==='primary'?'55601':'55602',database:'spashtai_regression_voice'},server:{systemIdentifier:stack==='primary'?'101':'202',databaseOid:'16384'},enabled:true,...policy.fixtureFlag.expected[stack],updatedAt:new Date(t0-60000).toISOString(),xmin:stack==='primary'?'948':'1594',grantCount:1,grants:'d'.repeat(64)});
const sessionsOf=stack=>stages.filter(s=>s.voice?.scenario&&s.voice.stack===stack).map(s=>s.voice.sessionId).sort();
const fixtureFlags=[ff('before-voice','primary',t0+100),ff('before-voice','organizationManual',t0+101),{...ff('before-signing','primary',t0+600),sessions:sessionsOf('primary')},{...ff('before-signing','organizationManual',t0+601),sessions:sessionsOf('organizationManual')}];
const p={schema:1,commit,tree,policyDigest,outcome:'passed',startedAt:new Date(t0).toISOString(),finishedAt:new Date().toISOString(),stages,fixtureFlags};
if(${JSON.stringify(mode)}==='wrong-commit')p.commit='f'.repeat(40);
const report=${JSON.stringify(mode)}==='unsigned'?p:signReport(p,fs.readFileSync(cfg.signingKey));
const dir='.release-regression/runs/'+commit+'-'+Date.now();fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/release-pass.json',JSON.stringify(report));
`);
  execFileSync('git', ['init', '-q', root]); git(root, 'config', 'user.email', 'test@example.invalid'); git(root, 'config', 'user.name', 'Coordinator Fixture');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'Synthetic coordinator fixture, never a real release');
  const home = path.join(temp, 'state'); const coordinator = new Coordinator(home);
  const options = { root, config, publicKey: pub, owner: 'Codex' };
  const plan = path.join(temp, 'focused.json');
  put(plan, JSON.stringify({ steps: [{ argv: [process.execPath, '-e', `require('node:fs').writeFileSync('.release-regression-marker', 'done')`], timeoutMinutes: 1 }] }));
  return { temp, root, home, config, pub, key, put, options, coordinator, plan };
}
const noExternal = () => [];
const child = args => new Promise((resolve, reject) => {
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = '';
  p.stdout.on('data', b => out += b); p.stderr.on('data', b => err += b); p.on('error', reject);
  p.on('close', code => code === 0 ? resolve(JSON.parse(out)) : reject(Error(err)));
});
test('concurrent Copilot/Codex submissions join one in-flight job across processes', async t => {
  const f = fixture(t);
  const jobs = await Promise.all(Array.from({ length: 6 }, (_, i) => child([cli, 'submit', '--home', f.home, '--root', f.root, '--config', f.config, '--public-key', f.pub, '--owner', 'agent-' + i])));
  assert.equal(new Set(jobs.map(j => j.id)).size, 1);
  const state = await f.coordinator.status(); assert.equal(state.jobs.length, 1); assert.equal(state.jobs[0].requesters.length, 6);
});
test('different configuration is not deduplicated; secrets do not enter status', async t => {
  const f = fixture(t); const a = await f.coordinator.submit(f.options);
  f.put(f.config, JSON.stringify({ signingKey: f.key, secret: 'do-not-leak-private-token' }));
  const b = await f.coordinator.submit(f.options); assert.notEqual(a.id, b.id);
  assert.ok(!JSON.stringify(await f.coordinator.status()).includes('do-not-leak-private-token'));
});
test('changed cookies create a different request and block the stale queued one', async t => {
  const f = fixture(t); const auth = path.join(f.temp, 'auth.json'); f.put(auth, '{"cookie":"one"}');
  f.put(f.config, JSON.stringify({ signingKey: f.key, voice: { personal: { authFile: auth } } }));
  await f.coordinator.submit(f.options); f.put(auth, '{"cookie":"two"}');
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('startup hold and unmanaged processes launch nothing', async t => {
  const f = fixture(t); await f.coordinator.submit(f.options); const hold = await f.coordinator.hold('Existing Copilot run');
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'waiting');
  await f.coordinator.releaseHold(hold.id);
  assert.equal((await f.coordinator.workOnce({ probe: () => [{ pid: 1, type: 'voice' }] })).state, 'waiting');
  assert.equal((await f.coordinator.status()).jobs[0].status, 'queued');
  assert.ok(!fs.existsSync(path.join(f.root, '.release-regression')));
});
test('unavailable process inspection fails closed', async t => {
  const f = fixture(t); await f.coordinator.submit(f.options);
  await assert.rejects(f.coordinator.workOnce({ probe: () => { throw Error('unavailable'); } }));
  assert.equal((await f.coordinator.status()).jobs[0].status, 'queued');
});
test('queued commit changes block execution instead of testing another revision', async t => {
  const f = fixture(t); await f.coordinator.submit(f.options); f.put(path.join(f.root, 'new'), 'changed');
  git(f.root, 'add', '.'); git(f.root, 'commit', '-qm', 'new fixture commit');
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('dirty source rejected at submission', async t => {
  const f = fixture(t); f.put(path.join(f.root, 'untracked'), 'changed');
  await assert.rejects(f.coordinator.submit(f.options), /clean/);
});
test('a different worker shell cannot change the captured execution environment', async t => {
  const f = fixture(t), old = process.env.COORDINATOR_TEST_MATERIAL_SETTING;
  try {
    process.env.COORDINATOR_TEST_MATERIAL_SETTING = 'submitter-value';
    f.put(f.plan, JSON.stringify({ steps: [{ argv: [process.execPath, '-e', 'console.log(process.env.COORDINATOR_TEST_MATERIAL_SETTING)'], timeoutMinutes: 1 }] }));
    await f.coordinator.submit({ root: f.root, profile: 'focused', plan: f.plan });
    process.env.COORDINATOR_TEST_MATERIAL_SETTING = 'different-worker-value';
    assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'completed');
    const j = (await f.coordinator.status()).jobs[0], log = fs.readFileSync(j.log, 'utf8');
    assert.match(log, /submitter-value/); assert.doesNotMatch(log, /different-worker-value/);
    assert.ok(!JSON.stringify(j).includes('submitter-value'));
  } finally { if (old === undefined) delete process.env.COORDINATOR_TEST_MATERIAL_SETTING; else process.env.COORDINATOR_TEST_MATERIAL_SETTING = old; }
});
test('one heavy slot remains reserved while a worker executes', async t => {
  const f = fixture(t, { wait: 300 }); await f.coordinator.submit(f.options);
  const run = f.coordinator.workOnce({ probe: noExternal });
  await new Promise(r => setTimeout(r, 80));
  assert.equal((await new Coordinator(f.home).workOnce({ probe: noExternal })).state, 'waiting');
  assert.equal((await run).state, 'passed');
});
test('valid new canonical certificate is verified; completed submissions are not cached', async t => {
  const f = fixture(t); const first = await f.coordinator.submit(f.options);
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'passed');
  const second = await f.coordinator.submit(f.options); assert.notEqual(first.id, second.id); assert.equal(second.joined, false);
});
for (const mode of ['unsigned', 'wrong-commit', 'exit-failure', 'no-report']) test(`release cannot pass with ${mode}`, async t => {
  const f = fixture(t, { mode }); await f.coordinator.submit(f.options);
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('old pass cannot replace missing new evidence', async t => {
  const f = fixture(t, { mode: 'no-report' });
  f.put(path.join(f.root, '.release-regression/runs/old/release-pass.json'), '{}');
  await f.coordinator.submit(f.options); assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('focused success is completed, never passed or deployment-eligible', async t => {
  const f = fixture(t); f.put(f.plan, JSON.stringify({ steps: [{ argv: [process.execPath, '-e', 'console.log("synthetic focused check")'], timeoutMinutes: 1 }] }));
  await f.coordinator.submit({ root: f.root, profile: 'focused', plan: f.plan });
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'completed');
  const j = (await f.coordinator.status()).jobs[0]; assert.equal(j.deploymentEligible, false); assert.equal(j.evidence, undefined);
});
test('focused failure blocks and later steps do not execute', async t => {
  const f = fixture(t); f.put(f.plan, JSON.stringify({ steps: [
    { argv: [process.execPath, '-e', 'process.exit(2)'], timeoutMinutes: 1 },
    { argv: [process.execPath, '-e', 'throw Error("must not run")'], timeoutMinutes: 1 },
  ] }));
  await f.coordinator.submit({ root: f.root, profile: 'focused', plan: f.plan });
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('focused plans require bounded commands and cannot escape checkout cwd', t => {
  const f = fixture(t);
  for (const step of [{ argv: ['node'], timeoutMinutes: 0 }, { argv: ['node'], timeoutMinutes: 1, cwd: '..' }]) {
    f.put(f.plan, JSON.stringify({ steps: [step] })); assert.throws(() => snapshot({ root: f.root, profile: 'focused', plan: f.plan }));
  }
});
test('cancel never kills active work; recovery refuses a live worker', async t => {
  const f = fixture(t); const j = await f.coordinator.submit(f.options);
  await f.coordinator.transaction(s => { s.jobs[0].status = 'running'; s.jobs[0].worker = processIdentity(process.pid); });
  await assert.rejects(f.coordinator.cancel(j.id), /Only queued/);
  await assert.rejects(f.coordinator.recover(j.id), /still alive/);
});
test('queue state and logs remain private', async t => {
  const f = fixture(t); await f.coordinator.submit(f.options); await f.coordinator.workOnce({ probe: noExternal });
  assert.equal(fs.statSync(f.home).mode & 0o077, 0);
  assert.equal(fs.statSync(path.join(f.home, 'state.json')).mode & 0o077, 0);
  const j = (await f.coordinator.status()).jobs[0]; assert.equal(fs.statSync(j.log).mode & 0o077, 0);
});
test('private dotenv changes cannot reuse a queued release identity', async t => {
  const f = fixture(t); f.put(path.join(f.root, 'apps/server/.env'), 'EXAMPLE_PRIVATE_SETTING=one');
  await f.coordinator.submit(f.options); f.put(path.join(f.root, 'apps/server/.env'), 'EXAMPLE_PRIVATE_SETTING=two');
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
test('publicly readable private config is refused', async t => {
  const f = fixture(t); fs.chmodSync(f.config, 0o644);
  await assert.rejects(f.coordinator.submit(f.options), /600/);
});
test('installer produces a durable usable launcher and startup hold without running tests', async t => {
  const f = fixture(t);
  for (const file of ['core.mjs', 'cli.mjs', 'service.mjs', 'install.mjs']) f.put(path.join(f.root, 'tools/test-coordinator', file), fs.readFileSync(path.join(source, 'tools/test-coordinator', file)));
  git(f.root, 'add', '.'); git(f.root, 'commit', '-qm', 'Add fixture coordinator');
  const result = JSON.parse(execFileSync(process.execPath, [path.join(f.root, 'tools/test-coordinator/install.mjs'), '--home', f.home], { encoding: 'utf8' }));
  assert.equal(result.workerStarted, false); assert.equal(result.testsStarted, false);
  const status = JSON.parse(execFileSync(process.execPath, [result.launcher, 'status', '--home', f.home], { encoding: 'utf8' }));
  assert.equal(status.holds.length, 1); assert.equal(status.jobs.length, 0);
  assert.ok(!fs.existsSync(path.join(f.root, '.release-regression')));
});
test('Markdown status reports owners and progress without exposing secrets', async t => {
  const f = fixture(t); await f.coordinator.submit(f.options);
  const text = execFileSync(process.execPath, [cli, 'status', '--home', f.home, '--markdown'], { encoding: 'utf8' });
  assert.match(text, /Codex/); assert.match(text, /queued/); assert.match(text, /never authorizes deployment/);
  assert.ok(!text.includes('PRIVATE KEY'));
});
test('following status never rewrites state or takes a writer lock', async t => {
  const f = fixture(t); await f.coordinator.hold('Existing run');
  const file = path.join(f.home, 'state.json'), before = fs.statSync(file);
  fs.mkdirSync(path.join(f.home, 'state.lock'));
  await f.coordinator.status();
  const after = fs.statSync(file);
  assert.equal(after.ino, before.ino); assert.equal(after.mtimeMs, before.mtimeMs);
});
test('standard release entry point queues only, retaining config and trusted verification key', async t => {
  const f = fixture(t); f.put(path.join(f.home, 'spasht-test.mjs'), '');
  const request = submission('release', ['--config', f.config, '--public-key', f.pub, '--owner', 'Copilot'], { root: f.root, home: f.home });
  assert.equal(request.args[0], 'submit'); assert.ok(request.args.includes(f.config)); assert.ok(request.args.includes(f.pub));
  const result = JSON.parse(execFileSync(process.execPath, [cli, ...request.args], { encoding: 'utf8' }));
  assert.equal(result.status, 'queued'); assert.ok(!fs.existsSync(path.join(f.root, '.release-regression')));
});
test('standard voice entry point creates stable private plans and joins duplicates without running them', async t => {
  const f = fixture(t); f.put(path.join(f.home, 'spasht-test.mjs'), ''); await f.coordinator.hold('Existing run');
  const argv = ['--target', 'http://localhost:5173', '--scenario', 'elevate-learner'];
  const a = submission('voice', argv, { root: f.root, home: f.home, owner: 'Cursor' });
  const b = submission('voice', argv, { root: f.root, home: f.home, owner: 'Claude' });
  const plan = a.args[a.args.indexOf('--plan') + 1]; assert.equal(plan, b.args[b.args.indexOf('--plan') + 1]);
  assert.equal(fs.statSync(plan).mode & 0o077, 0);
  const contents = JSON.parse(fs.readFileSync(plan)); assert.deepEqual(contents.steps[0].argv.slice(-argv.length), argv);
  assert.ok(contents.steps[0].argv.includes('test:voice'));
  const first = JSON.parse(execFileSync(process.execPath, [cli, ...a.args], { encoding: 'utf8' }));
  const second = JSON.parse(execFileSync(process.execPath, [cli, ...b.args], { encoding: 'utf8' }));
  assert.equal(first.id, second.id); assert.equal(second.joined, true);
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'waiting');
});
test('standard entry points fail closed when common installation is missing', t => {
  const f = fixture(t);
  assert.throws(() => submission('release', ['--config', f.config], { root: f.root, home: path.join(f.temp, 'not-installed') }), /Install the common/);
});
test('tampered captured environment blocks a queued release', async t => {
  const f = fixture(t); const j = await f.coordinator.submit(f.options);
  f.put(path.join(f.home, 'jobs', j.id, 'environment.json'), JSON.stringify({ PATH: '/tampered' }));
  assert.equal((await f.coordinator.workOnce({ probe: noExternal })).state, 'blocked');
});
