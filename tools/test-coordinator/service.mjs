// Unattended worker: a continuous loop plus per-user launchd supervision on macOS.
// Availability only. Starting, restarting or heartbeating never means a test passed.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Coordinator, WorkerPresence, defaultHome, unmanagedRuns, workerRecords, serviceMarker, coordinatorVersion } from './core.mjs';

export const LABEL = 'com.spashtai.test-worker';
export const CRASH_WINDOW_MS = 10 * 60_000, CRASH_LIMIT = 5;
// Grace period, not a guarantee: when launchd stops the job (bootout, unload) it waits up to this long between
// SIGTERM and SIGKILL. The worker defers SIGTERM until its running test finishes, so an accidental bootout
// during a test usually lets it finish. SIGKILL, `launchctl kill 9`, a forced logout or shutdown, and a test
// longer than the grace period are not covered. An idle worker still exits immediately.
export const EXIT_TIMEOUT_SECONDS = 6 * 3600;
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

// ---------- maintenance records and private audit log ----------
// maintenance.json is written only by owner-approved commands. A worker never reverses it by itself.
export const maintenanceFile = home => path.join(serviceDir(home), 'maintenance.json');
const maintenanceReason = home => { const m = readMaintenance(home); return m ? `Owner maintenance (${m.state}) since ${m.at}: ${m.reason}. No new job is started until the owner runs service resume` : null; };
export function readMaintenance(home) {
  const m = readJson(maintenanceFile(home), null);
  return m && ['draining', 'disabled'].includes(m.state) ? { state: m.state, reason: String(m.reason || '').slice(0, 120), at: m.at, action: m.action } : null;
}
const eventsFile = home => path.join(serviceDir(home), 'events.jsonl');
const safeLabel = (value, what = 'reason') => {
  const text = String(value ?? '').trim();
  if (text.length < 4 || text.length > 120 || /[\r\n\x00-\x1f]/.test(text)) throw Error(`Give a short single-line --${what} (4–120 characters, no secrets)`);
  return text;
};
/** Appends one private audit record. Fixed fields only: never environment values, arguments or raw errors. */
export function recordEvent(home, event, detail = {}) {
  const dir = serviceDir(home); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const allowed = ['action', 'reason', 'outcome', 'approval', 'signal', 'job', 'approved', 'previousPid', 'refusal', 'label', 'pid'];
  const clean = Object.fromEntries(Object.entries(detail).filter(([k, v]) => allowed.includes(k) && v !== undefined)
    .map(([k, v]) => [k, typeof v === 'string' ? v.replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 200) : v]));
  const line = JSON.stringify({ at: new Date().toISOString(), event, pid: process.pid, version: coordinatorVersion(), ...clean }) + '\n';
  const fd = fs.openSync(eventsFile(home), 'a', 0o600); try { fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
  fs.chmodSync(eventsFile(home), 0o600);
}
export function recentEvents(home, limit = 20) {
  try { return fs.readFileSync(eventsFile(home), 'utf8').trim().split('\n').slice(-limit).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } }); }
  catch { return []; }
}

/**
 * Continuous worker loop. `mode` is 'service' (supervised) or 'watch' (a terminal).
 * Continuous workers close interrupted jobs as blocked once every process of theirs has exited;
 * they never retry a job, never infer success and never start a second heavy job.
 *
 * Service-mode stop policy (distinguishes maintenance from accidents, never fights maintenance):
 * - A termination signal while a job runs is deferred until that job finishes; the test is never cut short.
 * - With an owner-approved maintenance record the worker then exits 0 (launchd does not restart it).
 * - Without one it exits 1, so launchd restarts it if the agent is still loaded. A launchctl bootout
 *   unloads the agent, so nothing is restarted or reloaded; status reports it as unexpected.
 * - While a maintenance record exists the worker claims nothing, even if someone reloads it directly.
 */
export async function runWorker({ home = defaultHome(), mode = 'service', probe = unmanagedRuns, workOptions = {}, signals = true, pollMs } = {}) {
  const coordinator = new Coordinator(home);
  if (mode === 'service') {
    const refusal = crashGuard(home);
    if (refusal) { log('service-not-started', { reason: refusal }); recordEvent(home, 'service-not-started', { refusal }); return 0; }
    const records = workerRecords(home);
    const other = records.find(w => w.mode === 'service' && w.health !== 'dead' && w.pid !== process.pid);
    if (other) { log('service-not-started', { reason: `Another service worker (pid ${other.pid}) is alive` }); return 0; }
    // A dead service heartbeat that was never removed means the previous worker did not stop cleanly.
    for (const dead of records.filter(w => w.mode === 'service' && w.health === 'dead')) {
      recordEvent(home, 'previous-worker-exited-uncleanly', { previousPid: dead.pid });
    }
  }
  const presence = new WorkerPresence(home, mode).start();
  let current = null, inWork = false, failures = 0, previous, stopSignal = null;
  const finish = signal => {
    const maintenance = mode === 'service' ? readMaintenance(home) : null;
    const approved = mode !== 'service' || !!maintenance;
    log('worker-stopping', { signal, approved });
    if (mode === 'service') recordEvent(home, 'worker-stopped', { signal, approved, outcome: approved ? 'exit 0: maintenance or terminal stop' : 'exit 1: unexpected stop, launchd restarts if still loaded' });
    presence.stop(); process.exit(approved ? 0 : 1);
  };
  const onSignal = signal => {
    // Deferred for the whole workOnce call, not only after onClaim: a signal between the claim transaction and
    // onClaim would otherwise leave a claimed job with no worker and no child.
    if (mode === 'service' && (current || inWork)) {
      if (!stopSignal) { log('termination-deferred', { signal, job: current || undefined }); recordEvent(home, 'termination-deferred', { signal, job: current || undefined }); }
      stopSignal = signal; return;
    }
    finish(signal);
  };
  if (signals) for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, onSignal);
  log('worker-started', { mode, pid: process.pid, version: presence.record.version, node: process.version });
  if (mode === 'service') recordEvent(home, 'worker-started');
  for (;;) {
    let result;
    const maintenance = mode === 'service' ? maintenanceReason(home) : null;
    if (maintenance) {
      result = { state: 'waiting', reason: maintenance };
    } else {
      try {
        presence.update({ state: 'polling' }); inWork = true;
        // The maintenance check is repeated inside the claim transaction (under the state lock), so a drain or
        // a service replacement recorded meanwhile can never race this worker into starting a job.
        result = await coordinator.workOnce({ probe, autoRecover: true, ...workOptions,
          ...(mode === 'service' ? { mayClaim: () => maintenanceReason(home) } : {}),
          onClaim: job => { current = job; presence.update({ state: 'running', job }); } });
        failures = 0;
      } catch (error) {
        failures++;
        // Never echo raw errors: they can contain private paths or configuration fragments.
        result = { state: 'waiting', error: true, reason: /locked|inspection|Process/i.test(error.message) ? error.message.slice(0, 200) : 'Worker iteration failed; it will retry without running any job twice' };
      }
    }
    current = null; inWork = false;
    if (stopSignal) finish(stopSignal);
    presence.update({ state: result.state, ...(result.reason ? { reason: result.reason } : {}), ...(result.id || result.job ? { job: result.id || result.job } : {}) });
    const summary = JSON.stringify({ state: result.state, reason: result.reason, job: result.id || result.job, recovered: result.recovered });
    if (summary !== previous) { log('worker-result', JSON.parse(summary)); previous = summary; }
    if (workOptions.once) break;
    await sleep(pollMs ?? (maintenance ? 5_000 : delayFor(result, failures)));
  }
  presence.stop();
  return 0;
}

// ---------- launchd (macOS per-user agent) ----------
const xml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function plistPath(label = LABEL, dir = path.join(os.homedir(), 'Library', 'LaunchAgents')) { return path.join(dir, `${label}.plist`); }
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
  <key>ExitTimeOut</key><integer>${EXIT_TIMEOUT_SECONDS}</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>${xml(path.join(home, 'service', 'worker.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(home, 'service', 'worker.log'))}</string>
</dict>
</plist>
`;
}
const domain = () => `gui/${process.getuid()}`;
const realLaunchctl = (...args) => execFileSync('launchctl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
export function launchdState(label = LABEL, launchctl = realLaunchctl) {
  if (process.platform !== 'darwin') return { loaded: false, unsupported: true };
  try {
    const text = launchctl('print', `${domain()}/${label}`);
    const field = name => (text.match(new RegExp(`^\\s*${name} = (.+)$`, 'm')) || [])[1];
    return { loaded: true, state: field('state'), pid: field('pid') ? Number(field('pid')) : undefined, runs: field('runs') ? Number(field('runs')) : undefined, lastExit: field('last exit code') };
  } catch { return { loaded: false }; }
}

// ---------- owner approval ----------
// A guard against ACCIDENTAL disruption by agents and scripts, not a security boundary: any process running
// as this macOS user can still call launchctl or kill directly. Approval needs an interactive terminal and a
// typed confirmation. Agents must never fake a terminal, pipe the phrase, or treat test authorization as approval.
export const confirmationPhrase = action => `${action} the shared test worker`;
export async function ownerApproval(action, reason, io) {
  const why = safeLabel(reason);
  const refuse = () => Error(`Owner approval required for "service ${action}". It can interrupt or change the shared unattended worker, so the Mac's owner must run it personally in an interactive Terminal. Agents: do not run it; ordinary testing permission is not maintenance approval. For troubleshooting use the read-only: service doctor`);
  if (!io?.isTTY) throw refuse();
  const answer = String(await io.ask(`Owner maintenance: type "${confirmationPhrase(action)}" to confirm (reason: ${why}): `)).trim();
  if (answer !== confirmationPhrase(action)) throw Error('Confirmation phrase did not match; nothing was changed');
  return why;
}
export function terminalIO() {
  return {
    isTTY: !!(process.stdin.isTTY && process.stdout.isTTY),
    ask: question => new Promise(resolve => {
      process.stdout.write(question); let text = '';
      const onData = chunk => { text += chunk; if (text.includes('\n')) { process.stdin.off('data', onData); process.stdin.pause(); resolve(text.split('\n')[0]); } };
      process.stdin.setEncoding('utf8'); process.stdin.resume(); process.stdin.on('data', onData);
    }),
  };
}

// ---------- read-only overview and doctor ----------
export async function serviceOverview(home = defaultHome(), { label = LABEL, launchctl = realLaunchctl, plistDir } = {}) {
  home = path.resolve(home);
  const status = await new Coordinator(home).status();
  const launchd = launchdState(label, launchctl), maintenance = readMaintenance(home), events = recentEvents(home, 50);
  const service = status.workers.find(w => w.mode === 'service' && w.health === 'live');
  const installed = fs.existsSync(plistPath(label, plistDir));
  const lastStop = [...events].reverse().find(e => e.event === 'worker-stopped');
  const unclean = [...events].reverse().find(e => e.event === 'previous-worker-exited-uncleanly');
  let state, summary;
  if (maintenance) { state = `maintenance-${maintenance.state}`; summary = `Owner maintenance (${maintenance.state}) since ${maintenance.at}: ${maintenance.reason}. Do not reload or reinstall it; the owner resumes with service resume`; }
  else if (service && launchd.loaded) { state = 'running'; summary = `Running (pid ${service.pid}, version ${String(service.version).slice(0, 12)})`; }
  else if (!installed && !launchd.loaded) { state = 'not-installed'; summary = 'Not installed. Queued jobs need a worker; only the owner installs the service'; }
  else if (status.service?.stopped) { state = 'stopped-restart-loop'; summary = `Stopped by its restart-loop guard: ${status.service.reason}. Owner action: investigate the log, then service reset`; }
  else if (!launchd.loaded) { state = 'unloaded-unexpectedly'; summary = `Installed but not loaded, with NO owner maintenance record${lastStop ? ` (last stop ${lastStop.at}, signal ${lastStop.signal})` : ''}. It was stopped outside supported tooling (e.g. direct launchctl). Do not reload it yourself; report it to the owner. You may run a one-shot work for your own queued job` }
  else { state = 'loaded-without-heartbeat'; summary = `Loaded (launchd state ${launchd.state || 'unknown'}) but no live heartbeat; it may be restarting after an unexpected exit${unclean ? ` (last unclean exit recorded ${unclean.at})` : ''}`; }
  return { label, state, summary, launchd, maintenance, installed, lastStop, lastUncleanExit: unclean, status };
}
export async function doctor(home = defaultHome(), options = {}) {
  // Read-only: no lock, no state write, no signal, no launchctl mutation.
  const o = await serviceOverview(home, options), s = o.status;
  const queued = s.jobs.filter(j => j.status === 'queued'), active = s.jobs.filter(j => ['starting', 'running'].includes(j.status));
  let unmanaged; try { unmanaged = (options.probe || unmanagedRuns)(); } catch { unmanaged = 'process inspection unavailable (workers fail closed)'; }
  const service = s.workers.find(w => w.mode === 'service' && w.health === 'live');
  const blockers = [
    ...(s.holds.length ? [`Holds: ${s.holds.map(h => `${h.reason} (${h.id})`).join('; ')}`] : []),
    ...(Array.isArray(unmanaged) && unmanaged.length ? [`Unmanaged or other workers' voice/release processes: ${unmanaged.map(p => p.pid).join(', ')}`] : typeof unmanaged === 'string' ? [unmanaged] : []),
    ...active.map(j => `Active job ${j.id} (${j.label}) holds the heavy slot; worker ${j.workerAlive ? 'alive' : 'gone'}, child ${j.childAlive ? 'alive' : 'gone'}`),
    ...(queued[0] && service && (queued[0].node && service.node !== queued[0].node) ? [`Next job needs Node ${queued[0].node}; service runs ${service.node}`] : []),
    ...(o.state !== 'running' ? [`Service: ${o.summary}`] : []),
    ...(service?.activity?.reason ? [`Service worker says: ${service.activity.reason}`] : []),
  ];
  return { readOnly: true, service: { state: o.state, summary: o.summary, launchd: o.launchd, maintenance: o.maintenance, lastStop: o.lastStop, lastUncleanExit: o.lastUncleanExit },
    queue: { queued: queued.map(j => ({ id: j.id, label: j.label, owners: j.requesters })), active: active.map(j => ({ id: j.id, label: j.label, status: j.status, workerAlive: j.workerAlive, childAlive: j.childAlive })) },
    blockers, diagnostics: s.diagnostics, recentEvents: recentEvents(home, 10),
    guidance: 'Reuse the shared worker. Never disable, unload, reinstall or kill it to get a job started; follow your job, wait, or ask the owner. A one-shot work is acceptable for your own queued job when the service is not running. Worker health is not a test result.' };
}

// ---------- supported service commands ----------
function requireMac() { if (process.platform !== 'darwin') throw Error('The supervised service uses macOS launchd. On Linux run work --watch under a systemd user unit (see README)'); }
// Inventory of supported commands that can interrupt, replace or reverse the worker. All need owner approval.
export const DISRUPTIVE = Object.freeze(['install', 'disable', 'uninstall', 'reset', 'drain', 'resume']);
// Of those, these stop or replace the running worker and therefore also refuse while any test is active.
const INTERRUPTING = new Set(['install', 'disable', 'uninstall']);

export async function serviceCommand(action, { home = defaultHome(), label = LABEL, node, dryRun = false, reason, io = terminalIO(),
  launchctl = realLaunchctl, plistDir, probe = unmanagedRuns, lint = file => execFileSync('plutil', ['-lint', file], { stdio: 'ignore' }) } = {}) {
  home = path.resolve(home);
  if (!/^com\.spashtai\.test-worker(?:\.[a-z0-9-]+)?$/.test(label)) throw Error('Service labels must be com.spashtai.test-worker[.suffix]');
  // Prevent competing installations: alternative labels are for isolated synthetic self-tests only.
  const canonical = p => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  if (label !== LABEL && canonical(home) === canonical(defaultHome())) throw Error('Alternative service labels are only for synthetic self-test homes; reuse the shared worker');
  const coordinator = new Coordinator(home);
  if (action === 'plist') return { plist: plist({ label, node: node || defaultNode(), cli: installedCli(home), home }) };
  if (action === 'status' || action === 'doctor') {
    if (action === 'doctor') return doctor(home, { label, launchctl, plistDir, probe });
    const o = await serviceOverview(home, { label, launchctl, plistDir });
    return { label, state: o.state, summary: o.summary, plist: o.installed ? plistPath(label, plistDir) : null, launchd: o.launchd, maintenance: o.maintenance,
      workers: o.status.workers, diagnostics: o.status.diagnostics, recentEvents: recentEvents(home, 5), log: path.join(home, 'service', 'worker.log'),
      note: 'Worker availability is not a test result. Follow each job for its outcome.' };
  }
  if (!DISRUPTIVE.includes(action)) throw Error('Use service status|doctor|plist, or owner-only install|drain|disable|resume|uninstall|reset');
  requireMac();
  const cli = action === 'install' ? installedCli(home) : null, nodePath = node || defaultNode();
  if (action === 'install') {
    if (!path.isAbsolute(nodePath) || !fs.existsSync(nodePath)) throw Error('Use an absolute existing Node path for --node');
    if (dryRun) return { dryRun: true, plistPath: plistPath(label, plistDir), plist: plist({ label, node: nodePath, cli, home }) };
  }
  const legacyRuns = () => { let legacy; try { legacy = probe(); } catch { return 'process inspection is unavailable'; }
    return legacy.length ? `unmanaged or other workers' voice/release processes are running (${legacy.map(p => p.pid).join(', ')})` : null; };
  const activeIn = s => { const j = s.jobs.find(j => ['starting', 'running'].includes(j.status)); return j ? `job ${j.id} is ${j.status}` : null; };
  const activity = async () => activeIn(await coordinator.status()) || legacyRuns();
  const refuse = (why, detail) => { recordEvent(home, 'maintenance-refused', { action, refusal: detail, label }); return Error(why); };
  // Refuse before asking, so nobody is prompted to approve something that cannot safely happen.
  if (INTERRUPTING.has(action)) {
    const busy = await activity();
    if (busy) throw refuse(`Refusing service ${action}: ${busy}. Stopping or replacing the worker now could cut a test short. Wait until service doctor shows no active job (a hold stops new starts), then retry`, busy);
  }
  if (action === 'drain') {
    // Only a worker of this version honours a drain record; an older running worker would silently ignore it.
    const live = workerRecords(home).find(w => w.mode === 'service' && w.health !== 'dead');
    if (live && live.version !== coordinatorVersion()) throw refuse(`Refusing service drain: the running service worker (pid ${live.pid}) is version ${String(live.version).slice(0, 12)}, which does not honour drain records. Use hold --reason "..." to stop new starts instead`, 'running worker predates drain');
  }
  let approvedReason;
  try { approvedReason = await ownerApproval(action, reason, io); }
  catch (error) { recordEvent(home, 'maintenance-refused', { action, refusal: /required/.test(error.message) ? 'no owner approval (non-interactive)' : error.message.slice(0, 120), label }); throw error; }
  const at = new Date().toISOString(), file = plistPath(label, plistDir);
  const setMaintenance = state => writePrivate(maintenanceFile(home), { state, reason: approvedReason, at, action, approval: 'owner-terminal' });
  const audit = outcome => recordEvent(home, 'maintenance', { action, reason: approvedReason, approval: 'owner-terminal', outcome, label });
  if (action === 'drain') {
    // Written under the state lock, so it is ordered against every claim; the current job finishes normally.
    const busy = await coordinator.transaction(s => { setMaintenance('draining'); return activeIn(s); });
    audit('draining: current job continues, no new starts');
    return { draining: true, activeJob: busy || null, note: 'The running job (if any) finishes normally. No new job starts until service resume. Check service doctor before disabling or reinstalling.' };
  }
  if (action === 'resume') {
    await coordinator.transaction(() => { fs.rmSync(maintenanceFile(home), { force: true }); });
    let loaded = launchdState(label, launchctl).loaded;
    if (!loaded && fs.existsSync(file)) { launchctl('enable', `${domain()}/${label}`); launchctl('bootstrap', domain(), file); loaded = true; }
    audit(loaded ? 'resumed' : 'maintenance cleared; service not installed');
    return { resumed: true, loaded, note: 'Maintenance cleared. The worker starts queued jobs again; holds and all checks still apply.' };
  }
  if (action === 'reset') {
    for (const f of ['stopped.json', 'starts.json']) fs.rmSync(path.join(home, 'service', f), { force: true });
    let started = false;
    const st = launchdState(label, launchctl);
    if (st.loaded && !st.pid) { launchctl('kickstart', `${domain()}/${label}`); started = true; }
    audit(started ? 'restart-loop guard cleared and started' : 'restart-loop guard cleared');
    return { reset: true, started, note: 'Restart-loop guard cleared. No job was retried or changed' };
  }
  // install, disable, uninstall: reserve the queue atomically. In one state-lock transaction, confirm that no job
  // is starting or running and add a temporary hold. Every worker version honours holds inside its claim
  // transaction, so no job can be claimed between this check and the launchd operation (no race with an old worker).
  const reserved = await coordinator.transaction(s => {
    const busy = activeIn(s); if (busy) return { busy };
    const hold = { id: randomUUID(), reason: `Owner service ${action} in progress`, createdAt: new Date().toISOString() };
    s.holds.push(hold); return { hold: hold.id };
  });
  if (reserved.busy) throw refuse(`Refusing service ${action}: ${reserved.busy} started meanwhile; nothing was changed`, reserved.busy);
  const releaseReservation = () => coordinator.releaseHold(reserved.hold).catch(() => {});
  const legacy = legacyRuns();   // re-checked with the queue reserved
  if (legacy) { await releaseReservation(); throw refuse(`Refusing service ${action}: ${legacy}; nothing was changed`, legacy); }
  const previousMaintenance = readJson(maintenanceFile(home), null);
  try {
    if (action === 'disable' || action === 'uninstall') {
      setMaintenance('disabled');   // written first, so the worker's SIGTERM exit is recorded as approved maintenance
      if (launchdState(label, launchctl).loaded) launchctl('bootout', `${domain()}/${label}`);
      try { launchctl('disable', `${domain()}/${label}`); } catch {}
      if (action === 'uninstall' && fs.existsSync(file)) fs.rmSync(file);
      audit(action === 'uninstall' ? 'uninstalled' : 'disabled');
      await releaseReservation();
      return { [action === 'uninstall' ? 'uninstalled' : 'disabled']: true, label, note: 'Owner maintenance recorded. No job, test process, owner hold or evidence was changed. Resume with service resume (owner).' };
    }
    const installed = await installService();
    await releaseReservation();
    return installed;
  } catch (error) {
    // Fail closed: keep the reservation hold so nothing starts in an unknown service state.
    recordEvent(home, 'maintenance-failed', { action, reason: approvedReason, approval: 'owner-terminal', outcome: 'safety hold kept', label });
    if (action === 'install' && previousMaintenance && !fs.existsSync(maintenanceFile(home))) writePrivate(maintenanceFile(home), previousMaintenance);
    throw Error(`service ${action} failed part-way (${String(error.message).split('\n')[0].slice(0, 160)}). The safety hold ${reserved.hold} stays so no job starts; check service doctor, fix launchd, then release-hold --id ${reserved.hold}`);
  }
  async function installService() {
  // install (first install, reinstall or version move): only when idle; clears maintenance as an explicit owner act.
  fs.mkdirSync(path.join(home, 'service'), { recursive: true, mode: 0o700 });
  const logFile = path.join(home, 'service', 'worker.log');
  fs.closeSync(fs.openSync(logFile, 'a', 0o600)); fs.chmodSync(logFile, 0o600);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, plist({ label, node: nodePath, cli, home }), { mode: 0o600 });
  lint(tmp);
  setMaintenance('disabled');   // the old worker's stop during reinstall is approved maintenance
  if (launchdState(label, launchctl).loaded) launchctl('bootout', `${domain()}/${label}`);
  fs.renameSync(tmp, file);
  fs.rmSync(maintenanceFile(home), { force: true });
  launchctl('enable', `${domain()}/${label}`);
  launchctl('bootstrap', domain(), file);
  audit(`installed ${cli.split('/versions/')[1]?.slice(0, 12) || 'version'}`);
  return { installed: true, label, plist: file, cli, node: nodePath, log: logFile,
    note: 'Service started. This is worker availability only; holds, unmanaged-run checks and queue order still apply, and no test has passed.' };
}
}
