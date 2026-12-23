import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { policy } from '../policy.mjs';
import { policyDigest, signReport, verifyReport, validatePayload, validateVitest, validateVoice, assertClean, localEndpoint, verifyFile } from '../gate.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const commit = 'a'.repeat(40), tree = 'b'.repeat(40), digest = 'c'.repeat(64);
const pair = () => generateKeyPairSync('ed25519', { privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
const keys = pair();
function flagEvidence(start) {
  const first = new Date(start - 60_000).toISOString(), restored = new Date(start + 400).toISOString();
  return policy.fixtureFlagChecks.map((phase, i) => ({ phase, checkedAt: new Date(start + 100 + i * 200).toISOString(),
    hidden: false, enabled: true, disabled: false, audience: 'SELECTED_USERS', updatedAt: i < 2 ? first : restored }));
}
function payload() { const start = Date.now() - 1000; return { schema: 1, commit, tree, policyDigest, outcome: 'passed', startedAt: new Date(start).toISOString(), finishedAt: new Date().toISOString(), fixtureFlag: flagEvidence(start), stages: policy.stages.map(id => ({ id, status: 'passed', exit: 0, evidenceDigest: digest, ...(['voice-personal', 'voice-organization'].includes(id) ? { scenarios: policy.scenarios.map(scenario => ({ scenario, passed: 15 })) } : {}), ...(id.startsWith('production-role-permissions') ? roleEvidence() : {}) })) }; }
function roleEvidence() {
 const t=policy.productionRole,challenge='12345678-1234-4234-8234-123456789abc';
 return {challenge,productionRole:{schema:1,outcome:'passed',credentialSource:'ec2-instance-profile',commit,nonce:challenge,
 roleArn:t.roleArn,callerArn:`arn:aws:sts::${t.roleArn.split(':')[4]}:assumed-role/${t.roleArn.split('/').at(-1)}/${t.instanceId}`,
 instanceId:t.instanceId,region:t.region,model:t.model,streamedResponseReceived:true,stopReason:'end_turn',requestId:'synthetic-unit-test',checkedAt:new Date().toISOString()}};
}
test('valid signature is bound to full commit and current policy', () => { const p = payload(); assert.deepEqual(verifyReport(signReport(p, keys.privateKey), keys.publicKey, commit), p); });
for (const [name, change] of [
  ['different release commit', p => p.commit = 'd'.repeat(40)], ['different coverage policy', p => p.policyDigest = digest],
  ['stale report', p => p.startedAt = new Date(Date.now() - 25 * 3600000).toISOString()],
  ['future report', p => p.finishedAt = new Date(Date.now() + 3600000).toISOString()],
  ['missing stage', p => p.stages.pop()], ['duplicate stage', p => p.stages[1] = p.stages[0]],
  ['nonzero exit', p => p.stages[0].exit = 1], ['failed stage', p => p.stages[0].status = 'failed'],
  ['pending stage', p => p.stages[0].status = 'pending'], ['skipped stage', p => p.stages[0].status = 'skipped'],
  ['inconclusive stage', p => p.stages[0].status = 'inconclusive'], ['no evidence', p => delete p.stages[0].evidenceDigest],
  ['missing voice scenario', p => p.stages.find(s=>s.id==='voice-organization').scenarios.pop()],
  ['duplicate voice scenario', p => {const s=p.stages.find(s=>s.id==='voice-organization');s.scenarios[1]=s.scenarios[0]}],
  ['zero voice assertions', p => p.stages.find(s=>s.id==='voice-organization').scenarios[0].passed = 0], ['preflight only', p => p.outcome = 'preflight-ready'],
  // Policy v3: signed fixture-flag recovery evidence.
  ['no fixture-flag evidence (v2-shaped report)', p => delete p.fixtureFlag], ['missing pre-sign flag check', p => p.fixtureFlag.pop()],
  ['flag checks out of order', p => p.fixtureFlag.reverse()], ['unknown flag check', p => p.fixtureFlag[1].phase = 'reporting the failure'],
  ['flag check outside the run', p => p.fixtureFlag[0].checkedAt = new Date(Date.parse(p.startedAt) - 5000).toISOString()],
  ['flag check after finish', p => p.fixtureFlag[3].checkedAt = new Date(Date.parse(p.finishedAt) + 5000).toISOString()],
  ['flag not at one value', p => p.fixtureFlag[2].disabled = true], ['flag audience changed', p => p.fixtureFlag[3].audience = 'EVERYONE'],
  ['flag written during Personal', p => p.fixtureFlag[1].updatedAt = new Date().toISOString()],
  ['flag written after the matrix restored it', p => p.fixtureFlag[3].updatedAt = new Date().toISOString()],
  ['malformed flag evidence', p => p.fixtureFlag[0].hidden = 'false'], ['unparseable flag updatedAt', p => p.fixtureFlag[0].updatedAt = 'soon'],
]) test(`blocks ${name}`, () => { const p = payload(); change(p); assert.throws(() => validatePayload(p, commit)); });
test('evidence from the earlier required policy (v2, no fixture-flag recovery) is rejected explicitly', () => {
  const p = payload(); delete p.fixtureFlag; p.policyDigest = createHash('sha256').update(JSON.stringify({ ...policy, version: 2, fixtureFlagChecks: undefined })).digest('hex');
  assert.throws(() => validatePayload(p, commit), /different required policy \(this commit requires v3.*Earlier evidence is never accepted/);
  assert.throws(() => signReport(p, keys.privateKey), /different required policy/, 'the runner cannot sign it either');
  assert.equal(policy.version, 3); assert.deepEqual(policy.fixtureFlagChecks, ['before-voice', 'after-voice-personal', 'after-voice-organization', 'before-signing']);
});
test('rejects tampering and an untrusted signing key', () => {
  const e = signReport(payload(), keys.privateKey);
  assert.throws(() => verifyReport(e, pair().publicKey, commit));
  e.payload = Buffer.from(JSON.stringify({ ...payload(), outcome: 'failed' })).toString('base64');
  assert.throws(() => verifyReport(e, keys.publicKey, commit));
  assert.throws(() => verifyReport({}, keys.publicKey, commit));
});
const unit = () => ({ success: true, numFailedTests: 0, numFailedTestSuites: 0, numPassedTests: 1, testResults: [{ status: 'passed', name: '/unit.test.ts', assertionResults: [{ status: 'passed', fullName: 'works' }] }] });
test('requires nonempty individual test results, never treats skipped tests as passes', () => {
  assert.equal(validateVitest(unit()).passed, 1);
  for (const status of ['pending', 'skipped', 'todo', 'failed']) { const r = unit(); r.testResults[0].assertionResults[0].status = status; assert.throws(() => validateVitest(r)); }
  for (const change of [r => r.testResults = [], r => r.numPassedTests = 0, r => r.success = false]) { const r = unit(); change(r); assert.throws(() => validateVitest(r)); }
});
test('local targets only; no credentialed or unsupported endpoint', () => {
  assert.equal(localEndpoint('http://localhost:5173'), 'http://localhost:5173/');
  for (const u of ['https://spasht.ai', 'file://localhost/a', 'http://secret@localhost:5173', 'http://localhost/?token=x']) assert.throws(() => localEndpoint(u));
});
test('voice preflight or incomplete reports cannot pass', () => {
  for (const outcome of ['blocked', 'failed', 'inconclusive', 'preflight-ready', 'passed']) assert.throws(() => validateVoice({ outcome }, { commit, root, target: 'http://localhost:5173', scenario: 'elevate-learner' }));
});
test('clean checkout and signed tree verification detect local or commit changes', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'release-gate-'));
  try {
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Gate Test');
    writeFileSync(path.join(dir, 'source'), 'one'); git('add', '.'); git('commit', '-qm', 'fixture'); assertClean(dir);
    const p = payload(); p.commit = git('rev-parse', 'HEAD'); p.tree = git('rev-parse', 'HEAD^{tree}');
    p.stages.filter(s=>s.productionRole).forEach(s=>s.productionRole.commit=p.commit);
    const evidence = mkdtempSync(path.join(os.tmpdir(), 'release-proof-'));
    try {
      const file = path.join(evidence, 'pass.json'), key = path.join(evidence, 'key.pem');
      writeFileSync(file, JSON.stringify(signReport(p, keys.privateKey))); writeFileSync(key, keys.publicKey);
      assert.equal(verifyFile({ report: file, key, commit: p.commit, root: dir }).tree, p.tree);
      p.tree = tree; writeFileSync(file, JSON.stringify(signReport(p, keys.privateKey)));
      assert.throws(() => verifyFile({ report: file, key, commit: p.commit, root: dir }));
    } finally { rmSync(evidence, { recursive: true }); }
    writeFileSync(path.join(dir, 'untracked'), 'two'); assert.throws(() => assertClean(dir));
  } finally { rmSync(dir, { recursive: true }); }
});
test('deployment blocks without proof even with legacy skip switches', () => {
  const env = { ...process.env, SKIP_GIT_PULL: '1', SKIP_HEALTH_WAIT: '1', SKIP_REGRESSION: '1' };
  delete env.RELEASE_COMMIT; delete env.RELEASE_REPORT;
  const r = spawnSync('bash', ['infra/ec2/deploy.sh'], { cwd: root, env, encoding: 'utf8' });
  assert.notEqual(r.status, 0); assert.match(r.stderr, /Deployment blocked/); assert.equal(r.stdout, '');
});

function voice() {
 const names = ['session_ended','transcript_saved','saved_transcript_covers_spoken_replies','analysis_available','async_processing_settled','history_entry_displayed','candidate_spoke_into_open_mic','spashtai_audio_received','spashtai_speech_recognized','candidate_speech_on_app_mic_track','natural_completion','saved_recording_plays_in_browser','recording_available','saved_recording_contains_candidate_speech'];
 return {outcome:'passed',scenario:'elevate-learner',target:'http://localhost:5173/',finish:{ended:true},tool:{commit,dirty:false},application:['web','api','agent'].map(component=>({component,commit,status:'verified',dirty:false,sourceDir:path.join(root,'apps',component==='api'?'server':component)})),checks:names.map(name=>({name,status:'passed',required:name!=='natural_completion'}))};
}
const voiceOptions={commit,root,target:'http://localhost:5173',workspace:'Personal',scenario:'elevate-learner'};
test('accepts complete real-voice report schema including advisory completion check',()=>assert.equal(validateVoice(voice(),voiceOptions).scenario,'elevate-learner'));
for(const [name,change] of [
 ['wrong application revision',r=>r.application[0].commit=tree],['unverified agent',r=>r.application[2].status='unknown'],
 ['dirty tool',r=>r.tool.dirty=true],['wrong workspace',r=>r.workspace='different'],
 ['abbreviated tool revision',r=>r.tool.commit=commit.slice(0,7)],
 ['missing mic evidence',r=>r.checks=r.checks.filter(c=>c.name!=='candidate_speech_on_app_mic_track')],
 ['pending analysis',r=>r.checks.find(c=>c.name==='analysis_available').status='pending'],
 ['duplicate check',r=>r.checks.push(r.checks[0])],['wrong source checkout',r=>r.application[0].sourceDir=root],
 ['unfinished session',r=>r.finish.ended=false],['missing playback',r=>r.checks=r.checks.filter(c=>c.name!=='saved_recording_plays_in_browser')],
]) test(`voice blocks ${name}`,()=>{const r=voice();change(r);assert.throws(()=>validateVoice(r,voiceOptions));});

for(const [name,change] of [
 ['missing proof',s=>delete s.productionRole],['test credentials',s=>s.productionRole.credentialSource='environment'],
 ['different role',s=>s.productionRole.roleArn='arn:aws:iam::000000000000:role/test'],
 ['wrong commit',s=>s.productionRole.commit='f'.repeat(40)],['replayed nonce',s=>s.productionRole.nonce='wrong'],
 ['partial response',s=>s.productionRole.stopReason='max_tokens'],['no streamed reply',s=>s.productionRole.streamedResponseReceived=false],
 ['stale final permission check',s=>s.productionRole.checkedAt=new Date(Date.now()-180000).toISOString()],
])test(`production role gate blocks ${name}`,()=>{const p=payload();change(p.stages.at(-1));assert.throws(()=>validatePayload(p,commit));});
