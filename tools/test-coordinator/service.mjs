// Unattended worker: a continuous loop plus per-user launchd supervision on macOS.
// Availability only. Starting, restarting or heartbeating never means a test passed.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Coordinator, WorkerPresence, defaultHome, unmanagedRuns, workerRecords, serviceMarker } from './core.mjs';

export const LABEL = 'com.spashtai.test-worker';
export const CRASH_WINDOW_MS = 10 * 60_000, CRASH_LIMIT = 5;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}
const serviceDir = home => path.join(path.resolve(home), 'service');
const log = (event, detail = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...detail }));
// Waiting intervals: short while polling, long when the obstacle needs an operator (permission, hold, runtime).
export function delayFor(result, failures) {
  if (result?.error) return Math.min(60_000, 5_000 * 2 ** Math.min(failures, 4));
  if (result?.state === 'waiting' && /Privacy|Node v|hold|lost its worker and has no recorded child/i.test(result.reason || '')) return 30_000;
  if (result?.state === 'waiting') return 5_000;
  return 1_000;
}

/** Records this start; returns a refusal reason when the service has been restarting in a loop. */
export function crashGuard(home, now = Date.now()) {
  const dir = serviceDir(home), startsFile = path.join(dir, 'starts.json'), stopped = path.join(dir, 'stopped.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(stopped)) return 'Service is stopped after a restart loop; run service reset after investigating';
  const starts = readJson(startsFile, []).filter(t => Number.isFinite(t) && now - t < CRASH_WINDOW_MS);
  if (starts.length >= CRASH_LIMIT) {
    const reason = `${starts.length} starts within ${CRASH_WINDOW_MS / 60_000} minutes`;
    writePrivate(stopped, { reason, at: new Date(now).toISOString() });
    return `Restart loop detected (${reason}); stopping without restart`;
  }
  writePrivate(startsFile, [...starts, now]);
  return null;
}

/**
 * Continuous worker loop. `mode` is 'service' (supervised) or 'watch' (a terminal).
 * Continuous workers close interrupted jobs as blocked once every process of theirs has exited;
 * they never retry a job, never infer success and never start a second heavy job.
 */
export async function runWorker({ home = defaultHome(), mode = 'service', probe = unmanagedRuns, workOptions = {}, signals = true, pollMs } = {}) {
  const coordinator = new Coordinator(home);
  if (mode === 'service') {
    const refusal = crashGuard(home);
    if (refusal) { log('service-not-started', { reason: refusal }); return 0; }
    const other = workerRecords(home).find(w => w.mode === 'service' && w.health !== 'dead' && w.pid !== process.pid);
    if (other) { log('service-not-started', { reason: `Another service worker (pid ${other.pid}) is alive` }); return 0; }
  }
  const presence = new WorkerPresence(home, mode).start();
  let stopping = false, current = null, failures = 0, previous;
  const stop = signal => {
    stopping = true;
    // The job's detached process group keeps running; a later continuous worker marks it blocked after it exits.
    log('worker-stopping', { signal, activeJob: current || undefined });
    presence.stop(); process.exit(0);
  };
  if (signals) for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, stop);
  log('worker-started', { mode, pid: process.pid, version: presence.record.version, node: process.version });
  while (!stopping) {
    let result;
    try {
      presence.update({ state: 'polling' });
      result = await coordinator.workOnce({ probe, autoRecover: true, ...workOptions,
        onClaim: job => { current = job; presence.update({ state: 'running', job }); } });
      failures = 0;
    } catch (error) {
      failures++;
      // Never echo raw errors: they can contain private paths or configuration fragments.
      result = { state: 'waiting', error: true, reason: /locked|inspection|Process/i.test(error.message) ? error.message.slice(0, 200) : 'Worker iteration failed; it will retry without running any job twice' };
    }
    current = null;
    presence.update({ state: result.state, ...(result.reason ? { reason: result.reason } : {}), ...(result.id || result.job ? { job: result.id || result.job } : {}) });
    const summary = JSON.stringify({ state: result.state, reason: result.reason, job: result.id || result.job, recovered: result.recovered });
    if (summary !== previous) { log('worker-result', JSON.parse(summary)); previous = summary; }
    if (workOptions.once) break;
    await sleep(pollMs ?? delayFor(result, failures));
  }
  presence.stop();
  return 0;
}

// ---------- launchd (macOS per-user agent) ----------
const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function plistPath(label = LABEL) { return path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`); }
export function installedCli(home = defaultHome()) {
  // The supervised worker always runs an immutable installed version, never a mutable checkout.
  const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const versions = path.join(path.resolve(home), 'versions') + path.sep;
  if (!cli.startsWith(versions) || !/^[0-9a-f]{40}$/.test(path.basename(path.dirname(cli)))) {
    throw Error('Run service commands through the installed launcher: node "$HOME/.spashtai-testing/spasht-test.mjs" service ...');
  }
  return cli;
}
export function defaultNode() {
  // Prefer the stable Homebrew symlink when it resolves to this Node, so upgrades do not leave a dead path.
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node']) {
    try { if (fs.realpathSync(candidate) === fs.realpathSync(process.execPath)) return candidate; } catch {}
  }
  return process.execPath;
}
export function plist({ label = LABEL, node, cli, home }) {
  home = path.resolve(home);
  const args = [node, cli, 'work', '--service', '--home', home];
  // Only HOME and a fixed system PATH (git, ps). Every job runs with its own captured submitter
  // environment; the service never injects credentials, provider settings or test flags.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>${xml(os.homedir())}</string>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>WorkingDirectory</key><string>${xml(home)}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(path.join(home, 'service', 'worker.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(home, 'service', 'worker.log'))}</string>
</dict>
</plist>
`;
}
const domain = () => `gui/${process.getuid()}`;
const launchctl = (...args) => execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export function launchdState(label = LABEL) {
  try {
    const text = launchctl('print', `${domain()}/${label}`);
    const field = name => (text.match(new RegExp(`^\\s*${name} = (.+)$`, 'm')) || [])[1];
    return { loaded: true, state: field('state'), pid: field('pid') ? Number(field('pid')) : undefined, runs: field('runs') ? Number(field('runs')) : undefined, lastExit: field('last exit code') };
  } catch { return { loaded: false }; }
}
function serviceOwnsActiveJob(coordinatorStatus, home) {
  const service = workerRecords(home).find(w => w.mode === 'service' && w.health !== 'dead');
  return service && coordinatorStatus.jobs.find(j => ['starting', 'running'].includes(j.status) && service.activity?.job === j.id && j.workerAlive);
}
function requireMac() { if (process.platform !== 'darwin') throw Error('The supervised service uses macOS launchd. On Linux run work --watch under a systemd user unit (see README)'); }

export async function serviceCommand(action, { home = defaultHome(), label = LABEL, node, dryRun = false } = {}) {
  home = path.resolve(home);
  if (!/^com\.spashtai\.test-worker(?:\.[a-z0-9-]+)?$/.test(label)) throw Error('Service labels must be com.spashtai.test-worker[.suffix]');
  const coordinator = new Coordinator(home);
  if (action === 'plist') return { plist: plist({ label, node: node || defaultNode(), cli: installedCli(home), home }) };
  if (action === 'status') {
    const status = await coordinator.status();
    return { label, plist: fs.existsSync(plistPath(label)) ? plistPath(label) : null, launchd: process.platform === 'darwin' ? launchdState(label) : 'unsupported',
      workers: status.workers, service: status.service, diagnostics: status.diagnostics, log: path.join(home, 'service', 'worker.log'),
      note: 'Worker availability is not a test result. Follow each job for its outcome.' };
  }
  requireMac();
  const status = await coordinator.status();
  const busy = serviceOwnsActiveJob(status, home);
  if (action === 'install') {
    const cli = installedCli(home), nodePath = node || defaultNode();
    if (!path.isAbsolute(nodePath) || !fs.existsSync(nodePath)) throw Error('Use an absolute existing Node path for --node');
    const content = plist({ label, node: nodePath, cli, home });
    if (dryRun) return { dryRun: true, plistPath: plistPath(label), plist: content };
    if (busy) throw Error(`The service worker is running job ${busy.id}; reinstalling would orphan it. Wait until it finishes`);
    fs.mkdirSync(path.join(home, 'service'), { recursive: true, mode: 0o700 });
    // launchd creates its log with 644 otherwise; keep it owner-only like every other coordinator file.
    const logFile = path.join(home, 'service', 'worker.log');
    fs.closeSync(fs.openSync(logFile, 'a', 0o600)); fs.chmodSync(logFile, 0o600);
    fs.mkdirSync(path.dirname(plistPath(label)), { recursive: true });
    const file = plistPath(label), tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    execFileSync('plutil', ['-lint', tmp], { stdio: 'ignore' });
    if (launchdState(label).loaded) launchctl('bootout', `${domain()}/${label}`);
    fs.renameSync(tmp, file);
    launchctl('enable', `${domain()}/${label}`);
    launchctl('bootstrap', domain(), file);
    return { installed: true, label, plist: file, cli, node: nodePath, log: path.join(home, 'service', 'worker.log'),
      note: 'Service started. This is worker availability only; holds, unmanaged-run checks and queue order still apply, and no test has passed.' };
  }
  if (action === 'disable' || action === 'uninstall') {
    if (busy) throw Error(`The service worker is running job ${busy.id}. Stopping it would orphan the job. Add a hold to stop new starts, wait for the job to finish, then disable`);
    if (launchdState(label).loaded) launchctl('bootout', `${domain()}/${label}`);
    try { launchctl('disable', `${domain()}/${label}`); } catch {}
    if (action === 'uninstall' && fs.existsSync(plistPath(label))) fs.rmSync(plistPath(label));
    return { [action === 'uninstall' ? 'uninstalled' : 'disabled']: true, label, note: 'No job, test process, hold or evidence was changed' };
  }
  if (action === 'reset') {
    // Recovery after a restart loop: clear the guard, then start the agent if it is loaded but idle.
    for (const f of ['stopped.json', 'starts.json']) fs.rmSync(path.join(home, 'service', f), { force: true });
    let started = false;
    if (launchdState(label).loaded && !launchdState(label).pid) { launchctl('kickstart', `${domain()}/${label}`); started = true; }
    return { reset: true, started, note: 'Restart-loop guard cleared. No job was retried or changed' };
  }
  throw Error('Use service install|status|disable|uninstall|reset|plist');
}
