#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertClean, git, policyDigest, sha256, signReport, validateVitest } from './gate.mjs';
import { policy } from './policy.mjs';
import { randomUUID } from 'node:crypto';
import { validateProductionRoleEvidence } from './production-role.mjs';
import { voiceProfiles, voiceArgs, runVoiceMatrix, validateVoiceBundle } from './voice.mjs';
import { STACKS, assertUnchanged, fixtureTargets, observeStack, pgFixtureStore } from './fixture-flags.mjs';

const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
let out, report;
try {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw Error('Use npm run regression:test -- --config /private/path/release.json');
  assertClean(root);
  const commit = git(root, 'rev-parse', 'HEAD');
  const c = json(values.config);
  if (!c.signingKey || !c.python || !c.env) throw Error('Private configuration is incomplete');
  if ((statSync(c.signingKey).mode & 0o077) !== 0) throw Error('Signing key must be private (mode 600)');
  if (realpathSync(c.signingKey).startsWith(root + path.sep)) throw Error('Keep signing key outside the source checkout');
  for (const name of policy.databaseEnv) {
    const u = new URL(c.env[name]);
    if (u.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(u.hostname)) throw Error(`Missing isolated test database: ${name}`);
  }
  if ((c.env.VTC_LOCAL_RECOVERY_PROBE ?? process.env.VTC_LOCAL_RECOVERY_PROBE ?? '').trim() ||
      (c.env.SPASHTAI_DEV_STT_FAULT ?? process.env.SPASHTAI_DEV_STT_FAULT ?? '').trim()) throw Error('Release runs forbid recovery probes and faults');
  const profiles = voiceProfiles(c.voice);
  const fixtures = fixtureTargets(c.voice);
  out = path.join(root, '.release-regression', 'runs', `${commit}-${Date.now()}`);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  report = { schema: 1, commit, tree: git(root, 'rev-parse', 'HEAD^{tree}'), policyDigest,
    startedAt: new Date().toISOString(), outcome: 'running', stages: [], fixtureFlags: [] };
  const unchanged = () => { assertClean(root); if (git(root, 'rev-parse', 'HEAD') !== commit) throw Error('Release commit changed during testing'); };
  const execute = (command, args, cwd, logfile, timeout) => new Promise((resolve, reject) => {
    const log = [];
    const child = spawn(command, args, { cwd, env: { ...process.env, ...c.env, CI: '1', VTC_WORKSPACE: '', VTC_LOCAL_RECOVERY_PROBE: '', SPASHTAI_DEV_STT_FAULT: '' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    // Raw diagnostics stay in a private ignored evidence directory. Never publish them as CI console output.
    child.stdout.on('data', b => log.push(b)); child.stderr.on('data', b => log.push(b));
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch {} }, timeout);
    const killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timeout + 10_000);
    child.on('error', error => { clearTimeout(timer); clearTimeout(killer); reject(error); });
    child.on('close', code => { clearTimeout(timer); clearTimeout(killer); writeFileSync(logfile, Buffer.concat(log), { mode: 0o600 }); resolve({ code: timedOut ? 124 : code ?? 1, text: Buffer.concat(log).toString() }); });
  });
  const stage = async (id, command, args, cwd = root, validate = () => ({}), timeout = 20 * 60_000) => {
    unchanged(); console.log(`Checking ${id}…`);
    const log = path.join(out, `${id}.log`);
    const result = await execute(command, args, cwd, log, timeout);
    const entry = { id, status: 'failed', exit: result.code, evidenceDigest: sha256(readFileSync(log)) };
    report.stages.push(entry);
    if (result.code !== 0) throw Error(`${id} failed (exit ${result.code}); inspect private evidence`);
    Object.assign(entry, await validate(result.text)); unchanged(); entry.status = 'passed';
    console.log(`Passed ${id}`); save(path.join(out, 'report.json'), report);
  };
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const tests = readdirSync(path.join(root, 'tools/release-regression/test')).filter(f => f.endsWith('.test.mjs')).map(f => `tools/release-regression/test/${f}`);
  await stage('gate-tests', process.execPath, ['--test', '--test-reporter=tap', ...tests], root, text => {
    if (!/# tests [1-9]\d*/.test(text) || !/# fail 0\b/.test(text) || !/# skipped 0\b/.test(text) || !/# todo 0\b/.test(text)) throw Error('Gate tests incomplete');
  });
  const roleCheck = async id => {
    const nonce = randomUUID();
    await stage(id, process.execPath, ['tools/release-regression/production-role.mjs', '--config', path.resolve(values.config), '--commit', commit, '--nonce', nonce], root,
      text => ({ challenge: nonce, productionRole: validateProductionRoleEvidence(JSON.parse(text), { commit, nonce }) }), 2 * 60_000);
  };
  await roleCheck('production-role-permissions');
  await stage('server-build', npm, ['--workspace', 'apps/server', 'run', 'build']);
  await stage('web-typecheck', npm, ['--workspace', 'apps/web', 'run', 'typecheck']);
  await stage('web-build', npm, ['--workspace', 'apps/web', 'run', 'build']);
  for (const [id, cwd, args, optional] of [
    ['server-tests', 'apps/server', ['run', '--no-file-parallelism'], policy.optionalServerCases],
    ['web-tests', 'apps/web', ['run', 'src'], []],
  ]) {
    const file = path.join(out, `${id}.json`);
    await stage(id, path.join(root, 'node_modules/.bin/vitest'), [...args, '--reporter=json', `--outputFile=${file}`], path.join(root, cwd), () => ({ ...validateVitest(json(file), { optional }), resultDigest: sha256(readFileSync(file)) }));
  }
  const agentFile = path.join(out, 'agent-tests.json');
  await stage('agent-tests', c.python, ['tools/release-regression/agent-tests.py', agentFile], root, () => {
    const s = json(agentFile);
    if (!(s.run > 0) || ['failures', 'errors', 'skipped', 'expectedFailures', 'unexpectedSuccesses'].some(k => s[k] !== 0)) throw Error('Agent tests incomplete');
    return { passed: s.run, resultDigest: sha256(readFileSync(agentFile)) };
  });
  const tool = path.join(root, 'tools/voice-test-candidate');
  await stage('voice-tool-typecheck', npm, ['run', 'typecheck'], tool);
  const toolFile = path.join(out, 'voice-tool-tests.json');
  await stage('voice-tool-tests', npm, ['test', '--', '--reporter=json', `--outputFile=${toolFile}`], tool, () => ({ ...validateVitest(json(toolFile)), resultDigest: sha256(readFileSync(toolFile)) }));
  const runVoiceStage = async (id, profile, scenario) => {
    const evidence = path.join(tool, 'runs', `release-${commit}-${id}-${Date.now()}`);
    const args = voiceArgs(profile, scenario ? [scenario] : profile.scope.scenarios,
      { root, output: evidence, preflight: !scenario });
    await stage(id, npm, args, tool,
      () => validateVoiceBundle(evidence, profile, { commit, root, scenario, database: fixtures[profile.scope.stack].identity }),
      scenario ? 30 * 60_000 : 10 * 60_000);
  };
  // Read-only fixture-flag observations of every stack (fixture-flags.mjs): nothing changes the flag during a run.
  // Before signing, each stack must show the same row version and must contain the sessions its cases created.
  const observeFixtures = async phase => {
    for (const stack of STACKS) {
      const store = await pgFixtureStore(fixtures[stack].url);
      try {
        const sessions = phase === 'before-signing' ? report.stages.filter(s => s.voice?.scenario && s.voice.stack === stack).map(s => ({ sessionId: s.voice.sessionId, startedAt: s.voice.startedAt, endedAt: s.voice.endedAt })) : null;
        const observation = await observeStack({ stack, target: fixtures[stack], store, sessions });
        if (phase === 'before-signing') assertUnchanged(report.fixtureFlags.find(e => e.phase === 'before-voice' && e.stack === stack), observation);
        report.fixtureFlags.push({ phase, checkedAt: new Date().toISOString(), ...observation });
      } catch (error) { throw Error(`Fixture flag check (${phase}, ${stack}) failed: ${error.message}`); }
      finally { await store.close().catch(() => {}); }
    }
    save(path.join(out, 'report.json'), report);
  };
  await observeFixtures('before-voice');
  await runVoiceMatrix(profiles,
    (id, profile) => runVoiceStage(id, profile),
    (id, profile, scenario) => runVoiceStage(id, profile, scenario));
  // Before the final production-role proof, so that proof's 120 s freshness window is unchanged.
  await observeFixtures('before-signing');
  await roleCheck('production-role-permissions-final');
  unchanged(); report.finishedAt = new Date().toISOString(); report.outcome = 'passed';
  const signed = signReport(report, readFileSync(c.signingKey));
  save(path.join(out, 'report.json'), report); save(path.join(out, 'release-pass.json'), signed);
  console.log(`RELEASE PASSED ${commit}\nSigned report: ${path.join(out, 'release-pass.json')}`);
} catch (error) {
  if (report && out) { report.outcome = 'blocked'; report.finishedAt = new Date().toISOString(); report.reason = error.message; save(path.join(out, 'report.json'), report); }
  console.error(`RELEASE BLOCKED: ${error.message}${out ? `\nPrivate evidence: ${out}` : ''}`); process.exitCode = 1;
}
