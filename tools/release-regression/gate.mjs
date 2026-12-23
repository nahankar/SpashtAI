import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { policy } from './policy.mjs';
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
export function validateVoice(report, { commit, root, workspace, target, scenario }) {
  if (report.outcome !== 'passed' || report.scenario !== scenario || report.target !== new URL(target).href ||
      (report.workspace ?? 'Personal') !== (workspace ?? 'Personal') || !report.finish?.ended)
    throw Error('Voice outcome, scenario, target, workspace or completion does not match');
  if (report.tool?.commit !== commit || report.tool?.dirty) throw Error('Voice tool must be clean at the release commit');
  for (const component of ['web', 'api', 'agent']) {
    const items = report.application?.filter(a => a.component === component);
    if (items?.length !== 1) throw Error(`Missing or ambiguous voice component: ${component}`);
    const item = items[0];
    if (!item || item.commit !== commit || item.status !== 'verified' || item.dirty ||
        realpathSync(item.sourceDir) !== realpathSync(path.join(root, 'apps', component === 'api' ? 'server' : component)))
      throw Error(`Unverified or wrong-source voice component: ${component}`);
  }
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
  const expectedMode = scenario === 'manual-interview' ? 'manual' : 'automatic';
  if (scenario !== 'elevate-learner' && report.interviewMode !== expectedMode) throw Error('Wrong Interview mode');
  return { scenario, passed: required.length };
}
export function validatePayload(p, commit, now = Date.now()) {
  requireCommit(commit);
  if (p.schema !== 1 || p.commit !== commit || !/^[a-f0-9]{40}$/.test(p.tree ?? '')) throw Error('Release report belongs to a different commit');
  if (p.policyDigest !== policyDigest) throw Error(`Release report was produced under a different required policy (this commit requires v${policy.version}, ` +
    'including signed fixture-flag recovery evidence). Earlier evidence is never accepted: rerun the complete suite');
  const start = Date.parse(p.startedAt), end = Date.parse(p.finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || end > now + 60_000 || now - start > policy.maxAgeHours * 3_600_000)
    throw Error('Release report is stale or has invalid timestamps');
  if (p.outcome !== 'passed' || !Array.isArray(p.stages) || p.stages.length !== policy.stages.length ||
      new Set(p.stages.map(s => s.id)).size !== policy.stages.length) throw Error('Missing, duplicate or failed release stages');
  for (const id of policy.stages) {
    const stage = p.stages.find(s => s.id === id);
    if (!stage || stage.status !== 'passed' || stage.exit !== 0 || !/^[a-f0-9]{64}$/.test(stage.evidenceDigest ?? ''))
      throw Error(`Release stage did not pass: ${id}`);
    if (id.startsWith('production-role-permissions')) {
      validateProductionRoleEvidence(stage.productionRole, { commit, nonce: stage.challenge, now: end,
        maxAgeMs: id.endsWith('-final') ? 120_000 : end - start + 60_000 });
      if (Date.parse(stage.productionRole.checkedAt) < start - 60_000) throw Error('Production role check predates this release run');
    }
    if (id.startsWith('voice-') && ['voice-personal', 'voice-organization'].includes(id)) {
      const cases = stage.scenarios;
      if (!Array.isArray(cases) || cases.length !== policy.scenarios.length || new Set(cases.map(c => c.scenario)).size !== policy.scenarios.length ||
          policy.scenarios.some(s => !cases.some(c => c.scenario === s && c.passed > 0))) throw Error(`Incomplete voice matrix: ${id}`);
    }
  }
  validateFixtureFlagEvidence(p.fixtureFlag, start, end);
  return p;
}
const FLAG_FIELDS = ['hidden', 'enabled', 'disabled', 'audience'];
function validateFixtureFlagEvidence(checks, start, end) {
  const phases = policy.fixtureFlagChecks;
  if (!Array.isArray(checks) || checks.length !== phases.length || checks.some((c, i) => c?.phase !== phases[i]))
    throw Error('Fixture-flag recovery evidence is missing or incomplete');
  let previous = start;
  for (const c of checks) {
    const at = Date.parse(c.checkedAt);
    if (!Number.isFinite(at) || at < previous || at > end || !Number.isFinite(Date.parse(c.updatedAt)) ||
        !['hidden', 'enabled', 'disabled'].every(k => typeof c[k] === 'boolean') || !['EVERYONE', 'SELECTED_USERS'].includes(c.audience))
      throw Error(`Fixture-flag evidence is invalid: ${c.phase}`);
    previous = at;
  }
  // Every check saw the same (baseline) value; the runner compared it with the private baseline.
  if (checks.some(c => FLAG_FIELDS.some(k => c[k] !== checks[0][k]))) throw Error('Fixture flag was not at one baseline value at every check');
  const at = phase => checks.find(c => c.phase === phase);
  if (at('before-voice').updatedAt !== at('after-voice-personal').updatedAt) throw Error('Fixture flag was written during the Personal voice group');
  if (at('after-voice-organization').updatedAt !== at('before-signing').updatedAt) throw Error('Fixture flag was written after the organization matrix restored it');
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
