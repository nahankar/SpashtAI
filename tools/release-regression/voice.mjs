import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { policy, preflightId, voiceId } from './policy.mjs';
import { assertVoiceLayout, sameVoiceBinding, sha256, validateVoice, validateVoiceApplication, validateVoiceBinding, voiceEndpoints } from './gate.mjs';

const json = file => JSON.parse(readFileSync(file, 'utf8'));
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  if (e.isSymbolicLink()) throw Error('Voice evidence must not contain symlinks');
  return e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)];
});
function privateFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw Error('Use absolute private file references');
  const st = lstatSync(file);
  if (!st.isFile() || (st.mode & 0o077)) throw Error('Authentication must be an original private regular file (mode 600)');
  return realpathSync(file);
}
export function voiceProfiles(voice) {
  if (!voice || Object.keys(voice).sort().join(',') !== 'organizationManual,primary') throw Error('Exactly two policy-owned voice stacks are required');
  const authFiles = [], logs = [];
  const profiles = policy.matrix.map(scope => {
    const stack = voice[scope.stack], account = stack?.[scope.context];
    const allowed = scope.stack === 'primary' ? ['target','api','livekit','apiLog','agentLog','fixtureDatabaseUrl','personal','organization'] : ['target','api','livekit','apiLog','agentLog','fixtureDatabaseUrl','organization'];
    if (!stack || Object.keys(stack).some(key => !allowed.includes(key))) throw Error('Unknown voice stack configuration');
    const keys = scope.context === 'personal' ? ['authFile','manualAuthFile'] : scope.stack === 'primary' ? ['slug','authFile'] : ['slug','manualAuthFile'];
    if (!account || Object.keys(account).sort().join(',') !== keys.sort().join(',')) throw Error('Missing or unexpected voice account configuration');
    const binding = { stack: scope.stack, context: scope.context, workspace: scope.context === 'personal' ? 'Personal' : account.slug, ...voiceEndpoints(stack) };
    validateVoiceBinding(binding, scope);
    for (const key of keys.filter(key => key.endsWith('File'))) authFiles.push(privateFile(account[key]));
    for (const key of ['apiLog', 'agentLog']) {
      if (typeof stack[key] !== 'string' || !path.isAbsolute(stack[key]) || !lstatSync(stack[key]).isFile()) throw Error('Both stacks require original local log files');
      if (scope.id !== 'organization-primary') logs.push(realpathSync(stack[key]));
    }
    return { scope, binding, account, apiLog: stack.apiLog, agentLog: stack.agentLog };
  });
  if (new Set(authFiles).size !== 4 || new Set(logs).size !== 4) throw Error('Use distinct original account and stack log files');
  assertVoiceLayout(...profiles.map(profile => profile.binding));
  return profiles;
}

export function voiceArgs(profile, scenarios, { root, output, preflight = false }) {
  const { binding: b, account } = profile;
  const auth = account.authFile ?? account.manualAuthFile;
  return ['run', preflight ? 'preflight' : 'test:voice', '--', '--target', b.target, '--api-url', b.api, '--livekit-url', b.livekit,
    '--app-source', root, '--api-log', profile.apiLog, '--agent-log', profile.agentLog,
    '--auth-file', auth, '--manual-auth-file', account.manualAuthFile ?? auth,
    '--workspace', b.context === 'personal' ? '' : b.workspace, '--output', output, '--fail-fast',
    ...scenarios.flatMap(({ scenario }) => ['--scenario', scenario])];
}

// Await validation inside each callback: no later profile/case starts after a rejection.
export async function runVoiceMatrix(profiles, preflight, runCase) {
  for (const profile of profiles) await preflight(preflightId(profile.scope), profile);
  for (const profile of profiles) for (const scenario of profile.scope.scenarios)
    await runCase(voiceId(profile.scope, scenario.scenario), profile, scenario);
}

export function validateVoiceBundle(directory, profile, { commit, root, scenario, database }) {
  const files = walk(directory), workflows = files.filter(f => path.basename(f) === 'workflow.json');
  if (workflows.length !== 1) throw Error('Missing or duplicate voice workflow');
  const w = json(workflows[0]), b = profile.binding;
  const wanted = scenario ? [scenario] : profile.scope.scenarios;
  if (w.command !== (scenario ? 'test' : 'preflight') || w.outcome !== (scenario ? 'passed' : 'preflight-ready') ||
      !sameVoiceBinding({ ...b, target: w.target, api: w.api, livekit: w.livekit, workspace: w.workspace }, b) || w.failFast !== true ||
      JSON.stringify(w.scenarios) !== JSON.stringify(wanted.map(s => s.scenario)) ||
      !Array.isArray(w.preflight) || !w.preflight.length || w.preflight.some(item => item.ok !== true && item.advisory !== true))
    throw Error('Voice workflow binding, coverage or preflight did not pass');
  const app = validateVoiceApplication(w.application, { commit, root, ...b });
  // Fail fast (before any case on a wrong database): the running API must use this stack's observed fixture database.
  if (database && JSON.stringify(app.database) !== JSON.stringify(database))
    throw Error(`The ${b.stack} API uses database ${app.database.port}/${app.database.database}, not the configured fixture database`);
  const reports = files.filter(f => path.basename(f) === 'report.json');
  let result = {};
  if (!scenario) {
    if (reports.length || !Array.isArray(w.results) || w.results.length) throw Error('Preflight must not run voice cases');
  } else {
    if (reports.length !== 1 || !Array.isArray(w.results) || w.results.length !== 1 ||
        w.results[0].scenario !== scenario.scenario || w.results[0].exit !== 0) throw Error('Missing, duplicate or nonpassing voice case');
    const runDir = path.dirname(reports[0]);
    for (const prefix of ['mic-', 'incoming-']) {
      if (!files.some(f => path.dirname(f) === path.join(runDir, 'audio') && path.basename(f).startsWith(prefix) && f.endsWith('.wav') && statSync(f).size > 44))
        throw Error('Actual microphone/received audio artifact is missing');
    }
    result = validateVoice(json(reports[0]), { commit, root, ...b, ...scenario });
  }
  const digest = sha256(files.sort().map(f => `${path.relative(directory, f)}:${sha256(readFileSync(f))}`).join('\n'));
  return { voice: { ...b, ...result, ...(scenario ? { failFast: true } : {}) }, evidenceDigest: digest, evidenceDirectory: directory };
}
