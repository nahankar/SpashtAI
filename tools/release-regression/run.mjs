#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertClean, git, localEndpoint, policyDigest, sha256, signReport, validateVitest, validateVoice } from './gate.mjs';
import { policy } from './policy.mjs';
import { randomUUID } from 'node:crypto';
import { validateProductionRoleEvidence } from './production-role.mjs';
import { fixtureDatabase, openFixture } from './voice-matrix.mjs';
import { assertFlagSettled, reconcileFlag, validBaseline } from './flag-recovery.mjs';

const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 });
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
let out, report;
try {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw Error('Use npm run regression:test -- --config /private/path/release.json');
  assertClean(root);
  const commit = git(root, 'rev-parse', 'HEAD');
  const c = json(values.config);
  if (!c.signingKey || !c.python || !c.env || !c.voice?.organization?.slug) throw Error('Private configuration is incomplete');
  if ((statSync(c.signingKey).mode & 0o077) !== 0) throw Error('Signing key must be private (mode 600)');
  if (realpathSync(c.signingKey).startsWith(root + path.sep)) throw Error('Keep signing key outside the source checkout');
  for (const name of policy.databaseEnv) {
    const u = new URL(c.env[name]);
    if (u.protocol !== 'postgresql:' || !['localhost', '127.0.0.1'].includes(u.hostname)) throw Error(`Missing isolated test database: ${name}`);
  }
  for (const key of ['target', 'api', 'livekit']) localEndpoint(c.voice[key]);
  fixtureDatabase(c.voice.fixtureDatabaseUrl);
  if (!validBaseline(c.voice.fixtureFlagBaseline)) throw Error('Private configuration needs voice.fixtureFlagBaseline {hidden, enabled, disabled, audience} (README: fixture-flag migration)');
  // Independent fixture-flag check (separate from the matrix): reconcile a dead owner's unfinished record if
  // asked, then require no unresolved or corrupt record, no owner anywhere and the configured baseline. Each
  // passing check named by policy.fixtureFlagChecks is signed evidence; the verifier requires the whole chain.
  const fixtureFlag = async (phase, { reconcile = false } = {}) => {
    const f = await openFixture(c.voice, c.voice.organization);
    try {
      if (reconcile) { const r = await reconcileFlag({ store: f.store, dir: f.dir, target: f.target }); if (r !== 'none') console.log(`Fixture flag reconciled before ${phase}: ${r}`); }
      const row = await assertFlagSettled({ store: f.store, dir: f.dir, target: f.target, baseline: c.voice.fixtureFlagBaseline });
      if (policy.fixtureFlagChecks.includes(phase)) {
        const { hidden, enabled, disabled, audience, updatedAt } = row;
        report.fixtureFlag.push({ phase, checkedAt: new Date().toISOString(), hidden, enabled, disabled, audience, updatedAt });
      }
      return row;
    } catch (error) { throw Error(`Fixture flag check (${phase}) failed: ${error.message}`); }
    finally { await f.db.$disconnect().catch(() => {}); }
  };
  // Personal results depend on the global flag too: nothing may write it during the Personal group.
  const unchangedSince = (phase, row) => {
    const before = report.fixtureFlag.find(e => e.phase === phase);
    if (!before || before.updatedAt !== row.updatedAt) throw Error(`The fixture flag was written during the Personal voice group (updatedAt ${before?.updatedAt} -> ${row.updatedAt})`);
  };
  out = path.join(root, '.release-regression', 'runs', `${commit}-${Date.now()}`);
  mkdirSync(out, { recursive: true, mode: 0o700 });
  report = { schema: 1, commit, tree: git(root, 'rev-parse', 'HEAD^{tree}'), policyDigest,
    startedAt: new Date().toISOString(), outcome: 'running', stages: [], fixtureFlag: [] };
  const unchanged = () => { assertClean(root); if (git(root, 'rev-parse', 'HEAD') !== commit) throw Error('Release commit changed during testing'); };
  const execute = (command, args, cwd, logfile, timeout) => new Promise((resolve, reject) => {
    const log = [];
    const child = spawn(command, args, { cwd, env: { ...process.env, ...c.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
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
  // The flag is global: Personal results also depend on it, so it must be settled before either group.
  await fixtureFlag('before-voice', { reconcile: true });
  for (const context of ['personal', 'organization']) {
    const scope = c.voice[context];
    const evidence = path.join(tool, 'runs', `release-${commit}-${context}-${Date.now()}`);
    const args = ['tools/release-regression/voice-matrix.mjs', '--config', path.resolve(values.config), '--context', context, '--output', evidence];
    const voiceStage = stage(`voice-${context}`, process.execPath, args, root, async () => {
      const files = walk(evidence), workflows = files.filter(f => path.basename(f) === 'workflow.json');
      if (workflows.length !== policy.scenarios.length) throw Error('Missing or duplicate voice workflow');
      const outcomes = workflows.map(json);
      if (outcomes.some(w => w.command !== 'test' || w.outcome !== 'passed' || w.results.length !== 1 || w.results[0].exit !== 0) ||
          new Set(outcomes.map(w => w.results[0].scenario)).size !== policy.scenarios.length) throw Error('Voice workflow did not pass');
      const reportFiles = files.filter(f => path.basename(f) === 'report.json');
      for (const file of reportFiles) {
        const runFiles = files.filter(f => f.startsWith(path.dirname(file) + path.sep));
        for (const prefix of ['mic-', 'incoming-']) {
          if (!runFiles.some(f => path.basename(f).startsWith(prefix) && f.endsWith('.wav') && statSync(f).size > 44)) throw Error('Actual microphone/received audio artifact is missing');
        }
      }
      const reports = reportFiles.map(json);
      if (reports.length !== policy.scenarios.length || new Set(reports.map(r => r.scenario)).size !== policy.scenarios.length) throw Error('Voice reports incomplete');
      const scenarios = policy.scenarios.map(scenario => validateVoice(reports.find(r => r.scenario === scenario), { commit, root,
        workspace: context === 'organization' ? scope.slug : 'Personal', target: c.voice.target, scenario }));
      // Bind the complete evidence bundle, including microphone audio and browser playback diagnostics.
      const digest = sha256(files.sort().map(f => `${path.relative(evidence, f)}:${sha256(readFileSync(f))}`).join('\n'));
      // The matrix restored the flag itself; verify that independently before the stage can pass.
      if (context === 'personal') unchangedSince('before-voice', await fixtureFlag('after-voice-personal'));
      if (context === 'organization') await fixtureFlag('after-voice-organization');
      return { scenarios, evidenceDigest: digest, evidenceDirectory: evidence };
    }, 150 * 60_000);
    try { await voiceStage; }
    catch (error) {
      if (context !== 'organization') throw error;
      // After a failure, timeout or kill, repair promptly when the matrix could not (its owner is gone).
      let recovery;
      try { await fixtureFlag('after-organization-failure', { reconcile: true }); recovery = 'fixture flag reconciled and verified'; }
      catch (flagError) { recovery = `${flagError.message}. Resolve with voice-matrix.mjs --recovery status|reconcile|resolve before any further run`; }
      throw Error(`${error.message}. ${recovery}`);
    }
  }
  // No unresolved recovery and the baseline value, or no signed pass. Checked before the final role proof so
  // it never eats into that proof's 120 s freshness window. The verifier requires it to match the row the
  // organization check saw (nothing wrote the flag since the matrix restored it).
  await fixtureFlag('before-signing');
  await roleCheck('production-role-permissions-final');
  unchanged(); report.finishedAt = new Date().toISOString(); report.outcome = 'passed';
  const signed = signReport(report, readFileSync(c.signingKey));
  save(path.join(out, 'report.json'), report); save(path.join(out, 'release-pass.json'), signed);
  console.log(`RELEASE PASSED ${commit}\nSigned report: ${path.join(out, 'release-pass.json')}`);
} catch (error) {
  if (report && out) { report.outcome = 'blocked'; report.finishedAt = new Date().toISOString(); report.reason = error.message; save(path.join(out, 'report.json'), report); }
  console.error(`RELEASE BLOCKED: ${error.message}${out ? `\nPrivate evidence: ${out}` : ''}`); process.exitCode = 1;
}
