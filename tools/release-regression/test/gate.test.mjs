import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { policy, preflightId, voiceId } from '../policy.mjs';
import { policyDigest, signReport, verifyReport, validatePayload, validateVitest, validateVoice, assertClean, localEndpoint, verifyFile } from '../gate.mjs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const commit = 'a'.repeat(40), tree = 'b'.repeat(40), digest = 'c'.repeat(64);
const pair = () => generateKeyPairSync('ed25519', { privateKeyEncoding: { format: 'pem', type: 'pkcs8' }, publicKeyEncoding: { format: 'pem', type: 'spki' } });
const keys = pair();
const lastVoice = p => p.stages.findLast(s => s.voice?.scenario);
const iso = ms => new Date(ms).toISOString();
const dbOf = stack => ({host:'loopback',port:stack==='primary'?'55601':'55602',database:'spashtai_regression_voice'});
function flagObservation(phase, stack, at, t0) {
 return {phase,stack,checkedAt:iso(at),database:dbOf(stack),server:{systemIdentifier:stack==='primary'?'7722445705193267241':'7722445745468141609',databaseOid:'16384'},
   enabled:true,...policy.fixtureFlag.expected[stack],updatedAt:iso(t0-60_000),xmin:stack==='primary'?'948':'1594',grantCount:1,grants:'e'.repeat(64)};
}
function payload() {
 const t0 = Date.now()-2000; let n = 0;
 const stages = policy.stages.map(id => ({id,status:'passed',exit:0,evidenceDigest:digest,...(id.startsWith('production-role-permissions')?roleEvidence():{})}));
 for (const scope of policy.matrix) {
   const secondary=scope.stack==='organizationManual';
   const binding={stack:scope.stack,context:scope.context,workspace:scope.context==='personal'?'Personal':'release-lab',
     target:`http://localhost:${secondary?5684:5683}/`,api:`http://localhost:${secondary?4620:4610}/`,livekit:`ws://localhost:${secondary?7955:7940}/`};
   stages.find(s=>s.id===preflightId(scope)).voice=binding;
   for(const item of scope.scenarios) { n++; stages.find(s=>s.id===voiceId(scope,item.scenario)).voice={...binding,...item,passed:15,failFast:true,
     sessionId:`session_synthetic_${n}`,startedAt:iso(t0+200+n*10),endedAt:iso(t0+205+n*10),database:dbOf(scope.stack)}; }
 }
 const sessionsOf = stack => stages.filter(s=>s.voice?.scenario&&s.voice.stack===stack).map(s=>s.voice.sessionId).sort();
 const fixtureFlags = [flagObservation('before-voice','primary',t0+100,t0),flagObservation('before-voice','organizationManual',t0+101,t0),
   {...flagObservation('before-signing','primary',t0+600,t0),sessions:sessionsOf('primary')},{...flagObservation('before-signing','organizationManual',t0+601,t0),sessions:sessionsOf('organizationManual')}];
 return {schema:1,commit,tree,policyDigest,outcome:'passed',startedAt:iso(t0),finishedAt:new Date().toISOString(),stages,fixtureFlags};
}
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
  ['missing voice scenario', p => delete lastVoice(p).voice],
  ['duplicate voice scenario', p => lastVoice(p).voice.scenario = 'confident-interview'],
  ['zero voice assertions', p => lastVoice(p).voice.passed = 0], ['preflight only', p => p.outcome = 'preflight-ready'],
]) test(`blocks ${name}`, () => { const p = payload(); change(p); assert.throws(() => validatePayload(p, commit)); });

// Policy v3: every case carries its app session and timing; per-stack fixture-flag observations are signed.
for (const [name, message, change] of [
  ['case without session', /incomplete voice evidence/, p => delete lastVoice(p).voice.sessionId], ['case without timing', /incomplete voice evidence/, p => delete lastVoice(p).voice.endedAt],
  ['case before the run started', /incomplete voice evidence/, p => lastVoice(p).voice.startedAt = iso(Date.parse(p.startedAt) - 5000)],
  ['two cases sharing a session', /own session/, p => lastVoice(p).voice.sessionId = p.stages.find(s => s.voice?.scenario).voice.sessionId],
  ['no fixture-flag evidence (v2 or v3 draft shape)', /missing or incomplete/, p => delete p.fixtureFlags], ['missing pre-sign observation', /missing or incomplete/, p => p.fixtureFlags.pop()],
  ['observations out of order', /missing or incomplete/, p => p.fixtureFlags.reverse()], ['unknown stack', /missing or incomplete/, p => p.fixtureFlags[1].stack = 'alternative'],
  ['primary flag disabled', /policy expectation/, p => { p.fixtureFlags[0].disabled = true; p.fixtureFlags[2].disabled = true; }],
  ['organization-manual flag enabled', /policy expectation/, p => { p.fixtureFlags[1].disabled = false; p.fixtureFlags[3].disabled = false; }],
  ['audience EVERYONE', /policy expectation/, p => { p.fixtureFlags[0].audience = 'EVERYONE'; p.fixtureFlags[2].audience = 'EVERYONE'; }],
  ['hidden flag', /policy expectation/, p => { p.fixtureFlags[1].hidden = true; p.fixtureFlags[3].hidden = true; }],
  ['row written during the run (xmin)', /changed during the run/, p => p.fixtureFlags[2].xmin = '949'],
  ['updatedAt changed', /changed during the run/, p => p.fixtureFlags[3].updatedAt = iso(Date.now())], ['grant set changed', /changed during the run/, p => p.fixtureFlags[2].grants = 'f'.repeat(64)],
  ['legacy enabled column changed', /changed during the run/, p => p.fixtureFlags[2].enabled = false],
  ['observed a different database later', /changed during the run/, p => p.fixtureFlags[3].database = { ...p.fixtureFlags[3].database, port: '55603' }],
  ['both stacks on one database', /own fixture database/, p => { for (const i of [1, 3]) Object.assign(p.fixtureFlags[i], { database: { ...p.fixtureFlags[0].database }, server: { ...p.fixtureFlags[0].server } });
    for (const s of p.stages) if (s.voice?.scenario && s.voice.stack === 'organizationManual') s.voice.database = { ...p.fixtureFlags[0].database }; }],
  ['before-voice observation after a case started', /bracket/, p => { p.fixtureFlags[1].checkedAt = iso(Date.parse(p.stages.find(s => s.voice?.scenario).voice.startedAt) + 1); }],
  ['pre-sign observation before the last case ended', /bracket/, p => { p.fixtureFlags[2].checkedAt = iso(Date.parse(lastVoice(p).voice.endedAt) - 1); p.fixtureFlags[3].checkedAt = iso(Date.parse(lastVoice(p).voice.endedAt) - 1); }],
  ['observation outside the run', /invalid/, p => p.fixtureFlags[0].checkedAt = iso(Date.parse(p.startedAt) - 5000)],
  ['pre-sign sessions missing one', /bound to the stack/, p => p.fixtureFlags[2].sessions.pop()], ['session list on before-voice', /bound to the stack/, p => p.fixtureFlags[0].sessions = []],
  ['pre-sign sessions from the other stack', /bound to the stack/, p => { p.fixtureFlags[3].sessions = p.fixtureFlags[2].sessions; }],
  ['malformed xmin', /invalid/, p => { p.fixtureFlags[0].xmin = 'x'; p.fixtureFlags[2].xmin = 'x'; }], ['remote database', /invalid/, p => { p.fixtureFlags[0].database.host = 'db.example.com'; }],
  ['malformed observation', /invalid/, p => p.fixtureFlags[0].hidden = 'false'],
  ['case without API database', /incomplete voice evidence/, p => delete lastVoice(p).voice.database],
  ['case API on another database than observed', /different database/, p => { lastVoice(p).voice.database = { ...lastVoice(p).voice.database, port: '55609' }; }],
  ['observation without server identity', /invalid/, p => { delete p.fixtureFlags[0].server; delete p.fixtureFlags[2].server; }],
  ['server identity changed during the run', /changed during the run/, p => p.fixtureFlags[2].server = { ...p.fixtureFlags[2].server, systemIdentifier: '1' }],
  ['two ports forwarding to one database', /own fixture database/, p => { for (const i of [1, 3]) p.fixtureFlags[i].server = { ...p.fixtureFlags[0].server }; }],
]) test(`blocks ${name}`, () => { const p = payload(); change(p); assert.throws(() => validatePayload(p, commit), message); assert.throws(() => signReport(p, keys.privateKey), message); });
test('evidence from policy v2 or a v3 draft without fixture-flag evidence is rejected explicitly', () => {
  for (const draft of [{ ...policy, version: 2 }, { ...policy, fixtureFlag: undefined }]) {
    const p = payload(); delete p.fixtureFlags; p.policyDigest = createHash('sha256').update(JSON.stringify(draft)).digest('hex');
    assert.throws(() => validatePayload(p, commit), /different required policy\. This commit requires policy v3.*never accepted/);
    assert.throws(() => signReport(p, keys.privateKey), /different required policy/);
  }
  // The v3 draft at 2c8bcb6 (blocked Stage 5 release 478dfe1e) signed under this digest; it must never verify here.
  assert.notEqual(policyDigest, '7ca49b44d18469478e4ae67e1b297071511e65f85b83bec4ea18f097363b3efd');
  assert.equal(policy.version, 3);
  assert.deepEqual(policy.fixtureFlag.expected, { primary: { hidden: false, disabled: false, audience: 'SELECTED_USERS' }, organizationManual: { hidden: false, disabled: true, audience: 'SELECTED_USERS' } });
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
 return {outcome:'passed',scenario:'elevate-learner',workspace:'Personal',target:'http://localhost:5173/',finish:{ended:true},identifiers:{sessionId:'cmsessionfixture01',sessionName:null},startedAt:'2026-12-16T01:01:00.000Z',endedAt:'2026-12-16T01:09:00.000Z',tool:{commit,dirty:false},application:['web','api','agent'].map(component=>({component,commit,status:'verified',dirty:false,pid:['web','api','agent'].indexOf(component)+1,processStartedAt:'2026-12-16T01:00:01Z',headMovedAt:'2026-12-16T01:00:00Z',endpoint:component==='web'?'http://localhost:5173/':'http://localhost:4000/',targets:component==='web'?{VITE_API_BASE_URL:{value:'http://localhost:4000/'}}:{LIVEKIT_URL:{value:'ws://localhost:7960/'},SERVER_URL:{value:'http://localhost:4000/'},...(component==='api'?{DATABASE_URL:{value:'postgresql://localhost:55601/spashtai_regression_voice'}}:{})},...(component==='agent'?{recoveryFaultActive:false}:{}),sourceDir:path.join(root,'apps',component==='api'?'server':component)})),checks:names.map(name=>({name,status:'passed',required:name!=='natural_completion'}))};
}
const voiceOptions={commit,root,target:'http://localhost:5173/',api:'http://localhost:4000/',livekit:'ws://localhost:7960/',workspace:'Personal',scenario:'elevate-learner',mode:null};
test('accepts complete real-voice report schema including advisory completion check',()=>assert.equal(validateVoice(voice(),voiceOptions).scenario,'elevate-learner'));
for(const [name,change] of [
 ['wrong application revision',r=>r.application[0].commit=tree],['unverified agent',r=>r.application[2].status='unknown'],
 ['dirty tool',r=>r.tool.dirty=true],['wrong workspace',r=>r.workspace='different'],
 ['abbreviated tool revision',r=>r.tool.commit=commit.slice(0,7)],
 ['missing mic evidence',r=>r.checks=r.checks.filter(c=>c.name!=='candidate_speech_on_app_mic_track')],
 ['pending analysis',r=>r.checks.find(c=>c.name==='analysis_available').status='pending'],
 ['duplicate check',r=>r.checks.push(r.checks[0])],['wrong source checkout',r=>r.application[0].sourceDir=root],
 ['unfinished session',r=>r.finish.ended=false],['no app session identity',r=>delete r.identifiers],['malformed session id',r=>r.identifiers.sessionId='x; drop'],
 ['no case timing',r=>delete r.startedAt],['no API database identity',r=>delete r.application[1].targets.DATABASE_URL],
 ['API database with credentials',r=>r.application[1].targets.DATABASE_URL.value='postgresql://u:p@localhost:55601/spashtai_regression_voice'],
 ['remote API database',r=>r.application[1].targets.DATABASE_URL.value='postgresql://db.example.com:5432/spashtai_regression_voice'],['case ending before it started',r=>r.endedAt='2026-12-16T01:00:00.000Z'],['missing playback',r=>r.checks=r.checks.filter(c=>c.name!=='saved_recording_plays_in_browser')],
]) test(`voice blocks ${name}`,()=>{const r=voice();change(r);assert.throws(()=>validateVoice(r,voiceOptions));});

for(const [name,change] of [
 ['missing proof',s=>delete s.productionRole],['test credentials',s=>s.productionRole.credentialSource='environment'],
 ['different role',s=>s.productionRole.roleArn='arn:aws:iam::000000000000:role/test'],
 ['wrong commit',s=>s.productionRole.commit='f'.repeat(40)],['replayed nonce',s=>s.productionRole.nonce='wrong'],
 ['partial response',s=>s.productionRole.stopReason='max_tokens'],['no streamed reply',s=>s.productionRole.streamedResponseReceived=false],
 ['stale final permission check',s=>s.productionRole.checkedAt=new Date(Date.now()-180000).toISOString()],
])test(`production role gate blocks ${name}`,()=>{const p=payload();change(p.stages.at(-1));assert.throws(()=>validatePayload(p,commit));});
for(const [name,change] of [
 ['wrong stack',p=>lastVoice(p).voice.stack='primary'],
 ['wrong actual mode',p=>lastVoice(p).voice.mode='automatic'],
 ['wrong case endpoint',p=>lastVoice(p).voice.api='http://localhost:4610/'],
 ['wrong organization',p=>lastVoice(p).voice.workspace='other'],
 ['missing fail-fast',p=>delete lastVoice(p).voice.failFast],
 ['missing preflight binding',p=>delete p.stages.find(s=>s.id==='voice-preflight-personal').voice],
 ['reordered stages',p=>[p.stages[9],p.stages[12]]=[p.stages[12],p.stages[9]]],
 ['unexpected stage',p=>p.stages.push({...p.stages[0],id:'extra'})],
 ['shared stack ports',p=>{for(const s of p.stages.filter(s=>s.voice?.stack==='organizationManual'))Object.assign(s.voice,{target:'http://localhost:5683/',api:'http://localhost:4610/',livekit:'ws://localhost:7940/'});} ],
]) test(`matrix rejects ${name}`,()=>{const p=payload();change(p);assert.throws(()=>validatePayload(p,commit));});
for(const [name,change] of [
 ['wrong API target',r=>r.application[0].targets.VITE_API_BASE_URL.value='http://localhost:9999/'],
 ['remote LiveKit',r=>r.application[1].targets.LIVEKIT_URL.value='wss://production.invalid/'],
 ['wrong callback target',r=>r.application[2].targets.SERVER_URL.value='http://localhost:9999/'],
 ['active agent fault',r=>r.application[2].recoveryFaultActive=true],
 ['missing fault inspection',r=>delete r.application[2].recoveryFaultActive],
 ['process predates revision',r=>r.application[0].processStartedAt='2026-12-15T00:00:00Z'],
 ['duplicate processes',r=>r.application[1].pid=r.application[0].pid],
 ['candidate recovery probe',r=>r.checks.push({name:'local_recovery_probe_test',status:'passed',required:true})],
 ['unexpected Elevate mode',r=>r.interviewMode='automatic'],
])test(`voice rejects ${name}`,()=>{const r=voice();change(r);assert.throws(()=>validateVoice(r,voiceOptions));});

test('policy v3 keeps production-role checks before builds and after the voice matrix, with no legacy scenario list',()=>{
  assert.equal(policy.version,3);
  assert.equal(policy.stages[1],'production-role-permissions');
  assert.ok(policy.stages.indexOf('production-role-permissions')<policy.stages.indexOf('server-build'));
  assert.equal(policy.stages.at(-1),'production-role-permissions-final');
  assert.equal(policy.stages.length,10+3+10+1);
  assert.equal(policy.scenarios,undefined);
  assert.ok(policy.productionRole.roleArn&&policy.productionRole.instanceId);
});
test('release stages cannot omit or reorder the first production-role check',()=>{
  for(const change of [p=>p.stages.splice(1,1),p=>[p.stages[1],p.stages[2]]=[p.stages[2],p.stages[1]]]){
    const p=payload();change(p);assert.throws(()=>validatePayload(p,commit));
  }
});
