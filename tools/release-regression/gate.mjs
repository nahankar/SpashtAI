import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { policy, preflightId, voiceId } from './policy.mjs';
import { validateProductionRoleEvidence } from './production-role.mjs';

export const sha256 = data => createHash('sha256').update(data).digest('hex');
export const policyDigest = sha256(JSON.stringify(policy));
export const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 30_000 }).trim();
export function assertClean(root) {
  if (git(root, 'status', '--porcelain', '--untracked-files=normal')) throw Error('Release checkout must have no tracked or untracked changes');
}
export function requireCommit(commit) {
  if (!/^[a-f0-9]{40}$/.test(commit ?? '')) throw Error('A full 40-character release commit is required');
}
export function localEndpoint(value) {
  if (typeof value !== 'string') throw Error('Missing local endpoint');
  const u = new URL(value);
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) || u.username || u.password || u.search || u.hash)
    throw Error('Regression targets must be isolated local endpoints without credentials');
  return u.href;
}
export function validateVitest(report, { optional = [] } = {}) {
  if (!report.success || report.numFailedTests || report.numFailedTestSuites || !report.numPassedTests)
    throw Error('Test runner did not report a nonempty successful suite');
  let passed = 0, skippedOptional = 0;
  for (const suite of report.testResults ?? []) {
    if (suite.status !== 'passed') throw Error(`Test file did not pass: ${path.basename(suite.name)}`);
    for (const test of suite.assertionResults ?? []) {
      if (test.status === 'passed') { passed++; continue; }
      const allowed = optional.some(o => path.basename(suite.name) === o.file && test.fullName?.includes(o.name));
      if (allowed && ['pending', 'skipped', 'todo'].includes(test.status)) { skippedOptional++; continue; }
      throw Error(`Required test did not pass: ${test.fullName}`);
    }
  }
  if (skippedOptional > 4) throw Error('Unexpected additional optional cases');
  if (!passed || passed !== report.numPassedTests) throw Error('Missing or inconsistent individual test results');
  return { passed, skippedOptional };
}
const endpointKeys = ['target', 'api', 'livekit'];
export function voiceEndpoints(profile) {
  return Object.fromEntries(endpointKeys.map(key => {
    const value = localEndpoint(profile?.[key]), url = new URL(value);
    if (url.pathname !== '/' || !(key === 'livekit' ? /^wss?:$/ : /^https?:$/).test(url.protocol))
      throw Error('Voice profiles require web/API HTTP origins and a LiveKit WS origin');
    return [key, value];
  }));
}
const portOf = value => { const u = new URL(value); return u.port || (/^(https|wss):$/.test(u.protocol) ? '443' : '80'); };
export function validateVoiceBinding(binding, scope) {
  if (binding?.stack !== scope.stack || binding?.context !== scope.context ||
      !(scope.context === 'personal' ? binding.workspace === 'Personal' :
        typeof binding.workspace === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(binding.workspace)))
    throw Error(`Wrong stack or workspace for ${scope.id}`);
  const endpoints = voiceEndpoints(binding);
  if (endpointKeys.some(key => endpoints[key] !== binding[key])) throw Error('Noncanonical voice binding');
}
export const sameVoiceBinding = (a, b) => ['stack', 'context', 'workspace', ...endpointKeys].every(key => a?.[key] === b?.[key]);
export function assertVoiceLayout(personal, organization, manual) {
  if (endpointKeys.some(key => personal[key] !== organization[key]) || organization.workspace !== manual.workspace)
    throw Error('Primary endpoints and organization slugs must match');
  const ports = [personal, manual].flatMap(profile => endpointKeys.map(key => portOf(profile[key])));
  if (new Set(ports).size !== ports.length) throw Error('Stacks require distinct web, API and LiveKit ports');
}
export function validateVoiceApplication(application, { commit, root, target, api, livekit }) {
  if (!Array.isArray(application) || application.length !== 3) throw Error('Missing or ambiguous voice components');
  const matches = (value, expected) => {
    const actual = new URL(localEndpoint(value)), want = new URL(expected);
    return actual.protocol === want.protocol && actual.pathname === '/' && portOf(value) === portOf(expected);
  };
  for (const component of ['web', 'api', 'agent']) {
    const items = application.filter(a => a.component === component);
    if (items.length !== 1) throw Error(`Missing or ambiguous voice component: ${component}`);
    const item = items[0], started = Date.parse(item.processStartedAt), moved = Date.parse(item.headMovedAt);
    if (item.commit !== commit || item.status !== 'verified' || item.dirty !== false ||
        !Number.isInteger(item.pid) || item.pid < 1 || !Number.isFinite(started) || !Number.isFinite(moved) || started < moved ||
        typeof item.sourceDir !== 'string' ||
        realpathSync(item.sourceDir) !== realpathSync(path.join(root, 'apps', component === 'api' ? 'server' : component)))
      throw Error(`Unverified or wrong-source voice component: ${component}`);
    const targets = item.targets;
    if ((component === 'web' && (item.endpoint !== target || !matches(targets?.VITE_API_BASE_URL?.value, api))) ||
        (component === 'api' && (localEndpoint(item.endpoint) !== api || !matches(targets?.LIVEKIT_URL?.value, livekit))) ||
        (component === 'agent' && (!matches(targets?.LIVEKIT_URL?.value, livekit) || !matches(targets?.SERVER_URL?.value, api) || item.recoveryFaultActive !== false)))
      throw Error(`Wrong stack binding or active fault: ${component}`);
  }
  if (new Set(application.map(item => item.pid)).size !== 3) throw Error('Voice components require separate processes');
}
export function validateVoice(report, options) {
  const { commit, workspace, target, scenario, mode } = options;
  if (report.outcome !== 'passed' || report.scenario !== scenario || report.target !== target ||
      report.workspace !== workspace || report.finish?.ended !== true)
    throw Error('Voice outcome, scenario, target, workspace or completion does not match');
  if (report.tool?.commit !== commit || report.tool?.dirty !== false) throw Error('Voice tool must be clean at the release commit');
  validateVoiceApplication(report.application, options);
  if (report.checks?.some(c => c.name.startsWith('local_recovery_probe_'))) throw Error('Recovery probes are forbidden in the release matrix');
  if (new Set(report.checks?.map(c => c.name)).size !== report.checks?.length) throw Error('Duplicate voice checks');
  if (report.missingEvidence?.length || report.errors?.length) throw Error('Voice evidence has unresolved errors or missing artifacts');
  const required = report.checks?.filter(c => c.required);
  if (!required?.length || required.some(c => c.status !== 'passed')) throw Error('Required voice checks are missing or not passed');
  const dataChecks = scenario === 'elevate-learner'
    ? ['session_ended', 'transcript_saved', 'saved_transcript_covers_spoken_replies', 'analysis_available', 'async_processing_settled', 'history_entry_displayed']
    : ['interview_mode_exercised', 'practice_settings_applied', 'practice_ended', 'answers_captured_by_app', 'saved_answers_cover_spoken_replies', 'history_entry_api', 'history_entry_displayed', 'feedback_available'];
  for (const name of [...dataChecks, 'candidate_spoke_into_open_mic', 'spashtai_audio_received', 'spashtai_speech_recognized', 'candidate_speech_on_app_mic_track',
    'natural_completion', 'saved_recording_plays_in_browser', 'recording_available', 'saved_recording_contains_candidate_speech']) {
    if (!report.checks.some(c => c.name === name && c.status === 'passed')) throw Error(`Required voice evidence missing: ${name}`);
  }
  if (scenario === 'manual-interview' && !required.some(c => c.name === 'manual_controls_outcomes' && c.status === 'passed')) throw Error('Manual controls evidence missing');
  if ((report.interviewMode ?? null) !== mode) throw Error('Wrong Interview mode');
  return { scenario, mode: report.interviewMode ?? null, passed: required.length };
}
export function validatePayload(p, commit, now = Date.now()) {
  requireCommit(commit);
  if (p.schema !== 1 || p.commit !== commit || p.policyDigest !== policyDigest || !/^[a-f0-9]{40}$/.test(p.tree ?? ''))
    throw Error('Release report belongs to a different commit or required policy');
  const start = Date.parse(p.startedAt), end = Date.parse(p.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end > now + 60_000 || now - start > policy.maxAgeHours * 3_600_000)
    throw Error('Release report is stale or has invalid timestamps');
  if (p.outcome !== 'passed' || !Array.isArray(p.stages) || p.stages.length !== policy.stages.length ||
      new Set(p.stages.map(s => s.id)).size !== policy.stages.length) throw Error('Missing, duplicate or failed release stages');
  for (const [i, id] of policy.stages.entries()) {
    const stage = p.stages[i];
    if (stage?.id !== id || stage.status !== 'passed' || stage.exit !== 0 || !/^[a-f0-9]{64}$/.test(stage.evidenceDigest ?? ''))
      throw Error(`Release stage did not pass: ${id}`);
    if (id.startsWith('production-role-permissions')) {
      validateProductionRoleEvidence(stage.productionRole, { commit, nonce: stage.challenge, now: end,
        maxAgeMs: id.endsWith('-final') ? 120_000 : end - start + 60_000 });
      if (Date.parse(stage.productionRole.checkedAt) < start - 60_000) throw Error('Production role check predates this release run');
    }
  }
  const stages = new Map(p.stages.map(stage => [stage.id, stage]));
  const bindings = policy.matrix.map(scope => {
    const binding = stages.get(preflightId(scope)).voice;
    validateVoiceBinding(binding, scope);
    for (const { scenario, mode } of scope.scenarios) {
      const entry = stages.get(voiceId(scope, scenario)).voice;
      if (!sameVoiceBinding(entry, binding) || entry.scenario !== scenario || entry.mode !== mode ||
          entry.failFast !== true || !Number.isInteger(entry.passed) || entry.passed < 1)
        throw Error(`Wrong or incomplete voice evidence: ${voiceId(scope, scenario)}`);
    }
    return binding;
  });
  assertVoiceLayout(...bindings);
  return p;
}
export function signReport(payload, privatePem) {
  validatePayload(payload, payload.commit);
  const key = createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Release signing key must be Ed25519');
  const bytes = Buffer.from(JSON.stringify(payload));
  return { payload: bytes.toString('base64'), signature: sign(null, bytes, key).toString('base64') };
}
export function verifyReport(envelope, publicPem, commit, now = Date.now()) {
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') throw Error('Trusted key must be Ed25519');
  const bytes = Buffer.from(envelope.payload ?? '', 'base64');
  if (!verify(null, bytes, key, Buffer.from(envelope.signature ?? '', 'base64'))) throw Error('Invalid release report signature');
  return validatePayload(JSON.parse(bytes.toString('utf8')), commit, now);
}
export function verifyFile({ report, key, commit, root }) {
  const p = verifyReport(JSON.parse(readFileSync(report, 'utf8')), readFileSync(key), commit);
  if (git(root, 'rev-parse', `${commit}^{tree}`) !== p.tree) throw Error('Release tree does not match signed evidence');
  return p;
}
