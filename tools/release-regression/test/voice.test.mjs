import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, symlinkSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { policy, preflightId, voiceId } from '../policy.mjs';
import { voiceProfiles, voiceArgs, runVoiceMatrix, validateVoiceBundle } from '../voice.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const commit = 'a'.repeat(40);
function fixture(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stage5-matrix-'));
  const c = JSON.parse(readFileSync(path.join(root, 'tools/release-regression/config.example.json')));
  const file = name => { const f = path.join(dir, name); writeFileSync(f, '{}', {mode:0o600}); return f; };
  for(const [id,stack] of Object.entries(c.voice)) {
    stack.apiLog=file(`${id}-api.log`); stack.agentLog=file(`${id}-agent.log`);
    for(const context of ['personal','organization']) if(stack[context]) {
      for(const key of ['authFile','manualAuthFile']) if(stack[context][key]) stack[context][key]=file(`${id}-${context}-${key}.json`);
    }
  }
  return Promise.resolve().then(()=>fn({dir,c,profiles:voiceProfiles(c.voice)})).finally(()=>rmSync(dir,{recursive:true}));
}
function application(binding) {
  return ['web','api','agent'].map((component,i)=>({component,pid:i+1,commit,status:'verified',dirty:false,
    sourceDir:path.join(root,'apps',component==='api'?'server':component),
    processStartedAt:'2026-12-16T01:00:01Z',headMovedAt:'2026-12-16T01:00:00Z',
    endpoint:component==='web'?binding.target:binding.api,
    targets:component==='web'?{VITE_API_BASE_URL:{value:binding.api}}:{LIVEKIT_URL:{value:binding.livekit},SERVER_URL:{value:binding.api},
      ...(component==='api'?{DATABASE_URL:{value:`postgresql://localhost:${binding.stack==='primary'?55601:55602}/spashtai_regression_voice`}}:{})},
    ...(component==='agent'?{recoveryFaultActive:false}:{})}));
}
function bundle(dir,profile,item) {
  const b=profile.binding, app=application(b), scenarios=item?[item]:profile.scope.scenarios;
  const w={command:item?'test':'preflight',outcome:item?'passed':'preflight-ready',target:b.target,api:b.api,livekit:b.livekit,
    workspace:b.workspace,scenarios:scenarios.map(s=>s.scenario),failFast:true,application:app,
    preflight:[{ok:true,level:'access'}],results:item?[{scenario:item.scenario,exit:0}]:[]};
  mkdirSync(dir,{recursive:true});
  writeFileSync(path.join(dir,'workflow.json'),JSON.stringify(w));
  if(item) {
    const run=path.join(dir,'case');mkdirSync(run);
    const names=item.mode===null?
      ['session_ended','transcript_saved','saved_transcript_covers_spoken_replies','analysis_available','async_processing_settled','history_entry_displayed']:
      ['interview_mode_exercised','practice_settings_applied','practice_ended','answers_captured_by_app','saved_answers_cover_spoken_replies','history_entry_api','history_entry_displayed','feedback_available',...(item.mode==='manual'?['manual_controls_outcomes']:[])];
    names.push('candidate_spoke_into_open_mic','spashtai_audio_received','spashtai_speech_recognized','candidate_speech_on_app_mic_track',
      'natural_completion','saved_recording_plays_in_browser','recording_available','saved_recording_contains_candidate_speech');
    const now=Date.now(),r={outcome:'passed',scenario:item.scenario,target:b.target,workspace:b.workspace,finish:{ended:true},
      identifiers:{sessionId:`session_${item.scenario}_${profile.binding.stack}`},startedAt:new Date(now-50).toISOString(),endedAt:new Date(now).toISOString(),
      ...(item.mode?{interviewMode:item.mode}:{}),tool:{commit,dirty:false},application:app,checks:names.map(name=>({name,required:true,status:'passed'}))};
    writeFileSync(path.join(run,'report.json'),JSON.stringify(r));
    mkdirSync(path.join(run,'audio'));
    for(const prefix of ['mic','incoming'])writeFileSync(path.join(run,'audio',`${prefix}-fixture.wav`),Buffer.alloc(45));
  }
  return w;
}

test('policy fixes ten workspace/scenario pairs and 5 + 4 + 1 assignments',()=>{
  assert.deepEqual(policy.matrix.map(s=>[s.stack,s.context,s.scenarios.length]),[['primary','personal',5],['primary','organization',4],['organizationManual','organization',1]]);
  const pairs=policy.matrix.flatMap(s=>s.scenarios.map(c=>`${s.context}:${c.scenario}`));
  assert.equal(pairs.length,10);assert.equal(new Set(pairs).size,10);
  assert.deepEqual(pairs,[
    'personal:confident-interview','personal:manual-interview','personal:hesitant-interview','personal:silence-interview','personal:elevate-learner',
    'organization:confident-interview','organization:hesitant-interview','organization:silence-interview','organization:elevate-learner','organization:manual-interview',
  ]);
});
test('example schema resolves all four original auth files and fixes Personal workspace explicitly',()=>fixture(({profiles})=>{
  assert.equal(profiles.length,3);
  const args=voiceArgs(profiles[0],profiles[0].scope.scenarios,{root,output:'/tmp/example',preflight:true});
  assert.equal(args[1],'preflight');assert.equal(args[args.indexOf('--workspace')+1],'');assert.ok(args.includes('--fail-fast'));
}));
for(const [name,change] of [
  ['missing manual organization auth',c=>delete c.voice.organizationManual.organization.manualAuthFile],
  ['caller-selected scenarios',c=>c.voice.primary.scenarios=[]],
  ['extra stack',c=>c.voice.alternative=c.voice.primary],
  ['same endpoint',c=>c.voice.organizationManual.api=c.voice.primary.api],
  ['production API',c=>c.voice.primary.api='https://api.spasht.ai'],
  ['non-origin endpoint',c=>c.voice.primary.api='http://localhost:4610/api'],
  ['wrong endpoint protocol',c=>c.voice.primary.api='ws://localhost:4610'],
  ['different organization',c=>c.voice.organizationManual.organization.slug='other'],
  ['shared auth file',c=>c.voice.primary.personal.manualAuthFile=c.voice.primary.personal.authFile],
  ['shared log',c=>c.voice.organizationManual.agentLog=c.voice.primary.agentLog],
  ['public auth file',c=>chmodSync(c.voice.primary.personal.authFile,0o644)],
  ['symlinked auth file',c=>{const p=c.voice.primary.personal.authFile;symlinkSync(p,p+'.link');c.voice.primary.personal.authFile=p+'.link';}],
])test(`configuration blocks ${name}`,()=>fixture(({c})=>{change(c);assert.throws(()=>voiceProfiles(c.voice));}));

test('actual matrix orchestration preflights every account profile before validating all ten cases',()=>fixture(async({profiles,dir})=>{
  const events=[];
  await runVoiceMatrix(profiles,async(id,p)=>{
    events.push(id);const d=path.join(dir,id);bundle(d,p);validateVoiceBundle(d,p,{commit,root});
  },async(id,p,item)=>{
    events.push(id);const d=path.join(dir,id);bundle(d,p,item);validateVoiceBundle(d,p,{commit,root,scenario:item});
  });
  assert.deepEqual(events,[...profiles.map(p=>preflightId(p.scope)),...profiles.flatMap(p=>p.scope.scenarios.map(s=>voiceId(p.scope,s.scenario)))]);
  assert.equal(events.length,13);
}));
test('requires captured WAVs in the owning run audio directory, rejecting misplaced and header-only substitutes',()=>fixture(({profiles,dir})=>{
  const profile=profiles[0],item=profile.scope.scenarios[0],d=path.join(dir,'audio-layout');
  bundle(d,profile,item);
  const options={commit,root,scenario:item};
  assert.equal(validateVoiceBundle(d,profile,options).voice.scenario,item.scenario);
  const mic=path.join(d,'case','audio','mic-fixture.wav'),misplaced=path.join(d,'case','mic-fixture.wav');
  renameSync(mic,misplaced);
  assert.throws(()=>validateVoiceBundle(d,profile,options),/audio artifact is missing/);
  renameSync(misplaced,mic);
  writeFileSync(path.join(d,'case','audio','incoming-fixture.wav'),Buffer.alloc(44));
  assert.throws(()=>validateVoiceBundle(d,profile,options),/audio artifact is missing/);
}));
for(const index of [0,1,2])test(`preflight failure ${index+1} prevents every voice case`,()=>fixture(async({profiles})=>{
  const started=[];
  await assert.rejects(runVoiceMatrix(profiles,async(id)=>{started.push(id);if(started.length===index+1)throw Error('blocked');},async()=>assert.fail('voice started')));
  assert.equal(started.length,index+1);
}));
for(const outcome of ['missing','inconclusive','failed','blocked','timed-out','wrong-mode','wrong-stack','missing-audio','duplicate-report','no-fail-fast','wrong-scenario'])
test(`invalid ${outcome} evidence stops later cases even after child exit zero`,()=>fixture(async({profiles,dir})=>{
  const started=[];
  await assert.rejects(runVoiceMatrix(profiles,async()=>{},async(id,p,item)=>{
    started.push(id);const d=path.join(dir,id);const w=bundle(d,p,item);
    const file=path.join(d,'case','report.json'),r=JSON.parse(readFileSync(file));
    if(outcome==='wrong-mode')r.interviewMode='manual';
    else if(outcome==='wrong-stack')r.target=profiles[2].binding.target;
    else if(outcome==='wrong-scenario')r.scenario='manual-interview';
    else if(outcome==='missing-audio')rmSync(path.join(d,'case','audio','mic-fixture.wav'));
    else if(outcome==='duplicate-report'){mkdirSync(path.join(d,'duplicate'));writeFileSync(path.join(d,'duplicate','report.json'),JSON.stringify(r));}
    else if(outcome==='no-fail-fast'){w.failFast=false;writeFileSync(path.join(d,'workflow.json'),JSON.stringify(w));}
    else if(outcome==='missing')rmSync(file);
    else r.outcome=outcome;
    if(outcome!=='missing')writeFileSync(file,JSON.stringify(r));
    validateVoiceBundle(d,p,{commit,root,scenario:item});
  }));
  assert.equal(started.length,1);
}));
