// The organization conversation switch is global, so its automatic and manual
// cases need separate fixture configurations. The candidate never changes flags.
// Every flag change goes through flag-recovery.mjs: recorded durably before it is made, restored and verified
// on completion, failure, timeout or a catchable signal, and reconciled at the next start (matrix, runner or
// operator command) after SIGKILL, a crash or a restart. Restoration after a forced kill is not instantaneous.
import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { policy } from './policy.mjs';
import { FLAG, RecoveryError, beginFlagRun, defaultRecoveryDirectory, newOwner, prismaFlagStore, recoveryStatus,
  reconcileFlag, resolveRecovery, targetIdentity } from './flag-recovery.mjs';

export function fixtureDatabase(value) {
  const u = new URL(value);
  if (u.protocol !== 'postgresql:' || !['127.0.0.1', 'localhost'].includes(u.hostname) ||
      !/^\/spashtai_regression(?:_[a-z0-9]+)*$/.test(u.pathname)) throw Error('Organization voice fixtures require a named isolated local regression database');
  return value;
}
export const manualScenario = scenario => scenario === 'manual-interview';
export const scenarioFlag = scenario => ({ hidden: false, enabled: true, disabled: manualScenario(scenario) });
export const SIGNALS = Object.freeze({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 });
export const STOP_GRACE_MS = 5_000;   // inside the canonical runner's 10 s SIGTERM->SIGKILL escalation

/** The same database URL limited to one pooled connection, so a session advisory lock stays on that connection. */
export function singleConnection(value) {
  const u = new URL(value); u.searchParams.set('connection_limit', '1'); return u.toString();
}
/** Opens the isolated fixture database and binds recovery to it (host, port, database, workspace id; no credentials). */
export async function openFixture(voice, scope) {
  const url = fixtureDatabase(voice.fixtureDatabaseUrl);
  const db = new PrismaClient({ datasourceUrl: url });
  try {
    const workspace = await db.workspace.findUnique({ where: { slug: scope.slug }, select: { id: true, slug: true, name: true } });
    if (workspace?.name !== 'Release regression lab') throw Error('Dedicated voice workspace marker missing');
    const store = prismaFlagStore(db, { openSession: () => new PrismaClient({ datasourceUrl: singleConnection(url) }) });
    return { db, store, target: targetIdentity(url, workspace), dir: voice.flagRecoveryDirectory || defaultRecoveryDirectory() };
  } catch (error) { await db.$disconnect().catch(() => {}); throw error; }
}

/** A scenario child that can be stopped (signal) or times out; never blocks the event loop. */
export function startChild(command, args, { cwd, env = process.env, timeoutMs, stdio = 'inherit' }) {
  const child = spawn(command, args, { cwd, env, stdio });
  let timedOut = false, killer;
  const terminate = () => { if (child.exitCode !== null || child.signalCode) return; try { child.kill('SIGTERM'); } catch {} killer ??= setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, STOP_GRACE_MS); };
  const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
  const done = new Promise(resolve => {
    child.on('error', () => { clearTimeout(timer); clearTimeout(killer); resolve({ code: 1, timedOut }); });
    child.on('exit', (code, signal) => { clearTimeout(timer); clearTimeout(killer); resolve({ code: code ?? 1, signal, timedOut }); });
  });
  return { child, done, stop: terminate };
}

/**
 * Runs the scenarios in order. With a flag run, each scenario's flag value is applied durably first and the
 * original is restored in every outcome the process survives. A SIGTERM/SIGINT/SIGHUP stops the current scenario
 * child and restores before exiting (fast path). SIGKILL cannot be handled: reconciliation repairs it later.
 */
export async function runMatrix({ scenarios, flagRun = null, runScenario, signals = true, log = message => console.error(message) }) {
  let stopping = null, active = null, failure = null, endedBy = null;
  const onSignal = signal => {
    if (stopping) return;
    stopping = signal; log(`Received ${signal}: stopping the current scenario, then restoring the fixture flag`);
    active?.stop();
  };
  if (signals) for (const s of Object.keys(SIGNALS)) process.on(s, onSignal);
  try {
    for (const scenario of scenarios) {
      if (stopping) throw Error(`Stopped by ${stopping} before ${scenario}`);
      if (flagRun) await flagRun.apply(scenarioFlag(scenario));
      if (stopping) throw Error(`Stopped by ${stopping} before ${scenario}`);
      active = runScenario(scenario);
      const result = await active.done; active = null;
      // A group-wide signal can reach the scenario child before this process's own handler runs.
      endedBy = stopping || (SIGNALS[result.signal] && !result.timedOut ? result.signal : null);
      if (endedBy) throw Error(`Stopped by ${endedBy} during ${scenario}`);
      if (result.signal && !result.timedOut) throw Error(`Required voice scenario ended by ${result.signal}: ${scenario}`);
      if (result.timedOut) throw Error(`Required voice scenario timed out: ${scenario}`);
      if (result.code !== 0) throw Error(`Required voice scenario did not pass: ${scenario}`);
    }
  } catch (error) { failure = error; }
  finally {
    if (flagRun) {
      try { log(`Fixture flag ${FLAG}: ${await flagRun.restore()}`); }
      catch (error) { failure = failure ? Object.assign(Error(`${failure.message}. Fixture flag NOT restored: ${error.message}`), { code: error.code }) : error; }
    }
    if (signals) for (const s of Object.keys(SIGNALS)) process.off(s, onSignal);
  }
  const signal = stopping || endedBy;
  if (failure) { failure.exitCode = signal ? 128 + SIGNALS[signal] : 1; throw failure; }
}

async function recoveryCommand(values, voice, scope) {
  const fixture = await openFixture(voice, scope);
  try {
    // Read-only: pending record (or why it is unreadable), the current row, ownership and the configured baseline.
    if (values.recovery === 'status') return recoveryStatus({ store: fixture.store, dir: fixture.dir, target: fixture.target, baseline: voice.fixtureFlagBaseline });
    if (values.recovery === 'reconcile') return { outcome: await reconcileFlag({ store: fixture.store, dir: fixture.dir, target: fixture.target }) };
    if (values.recovery === 'resolve') return { outcome: await resolveRecovery({ store: fixture.store, dir: fixture.dir, target: fixture.target, recordId: values.record, action: values.action }) };
    throw Error('Use --recovery status|reconcile|resolve');
  } finally { await fixture.db.$disconnect(); }
}

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, context: { type: 'string' }, output: { type: 'string' },
    recovery: { type: 'string' }, record: { type: 'string' }, action: { type: 'string' } } });
  if (!['personal', 'organization'].includes(values.context) || !values.config) throw Error('Missing fixed matrix settings');
  const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
  const c = JSON.parse(readFileSync(values.config, 'utf8')), v = c.voice, scope = v[values.context];
  if (values.recovery) {
    if (values.context !== 'organization') throw Error('Flag recovery applies to the organization fixture');
    console.log(JSON.stringify(await recoveryCommand(values, v, scope), null, 2)); return;
  }
  if (!values.output) throw Error('Missing fixed matrix settings');
  const tool = path.join(root, 'tools/voice-test-candidate');
  const runScenario = scenario => startChild('npm', ['run', 'test:voice', '--', '--target', v.target, '--api-url', v.api, '--livekit-url', v.livekit,
    '--app-source', root, '--api-log', v.apiLog, '--agent-log', v.agentLog, '--auth-file', scope.authFile,
    '--manual-auth-file', scope.manualAuthFile, '--output', values.output, '--scenario', scenario,
    ...(values.context === 'organization' ? ['--workspace', scope.slug] : [])], { cwd: tool, timeoutMs: 25 * 60_000 });
  let fixture = null, flagRun = null;
  try {
    if (values.context === 'organization') {
      fixture = await openFixture(v, scope);
      flagRun = await beginFlagRun({ store: fixture.store, dir: fixture.dir, target: fixture.target, baseline: v.fixtureFlagBaseline,
        owner: newOwner(`voice-matrix organization`) });
      if (flagRun.recovered !== 'none') console.error(`Reconciled an earlier unfinished run first: fixture flag ${flagRun.recovered}`);
    }
    await runMatrix({ scenarios: policy.scenarios, flagRun, runScenario });
  } finally { await fixture?.db.$disconnect().catch(() => {}); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), error => {
    console.error(error instanceof RecoveryError ? `[${error.code}] ${error.message}` : error.message);
    process.exit(error.exitCode ?? 1);
  });
}
