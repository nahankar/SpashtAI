import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const terminal = new Set(['passed', 'completed', 'blocked', 'cancelled']);
export const defaultHome = () => path.join(os.homedir(), '.spashtai-testing');
export const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function privateDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const s = fs.lstatSync(dir);
  if (!s.isDirectory() || s.isSymbolicLink() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('Coordinator directory must be owned by you, private (700), and not a symlink');
}
function atomic(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}
const boundedLabel = (value, fallback) => {
  const label = String(value || fallback);
  if (label.length > 100 || /[\r\n\x00-\x1f]/.test(label)) throw Error('Use a short, single-line label without secrets');
  return label;
};
function privateFile(file) {
  const resolved = fs.realpathSync(path.resolve(file));
  const s = fs.statSync(resolved);
  if (!s.isFile() || s.uid !== process.getuid() || (s.mode & 0o077)) throw Error('Private configuration and authentication files must be owned by you with mode 600');
  return resolved;
}
function cleanRevision(root) {
  if (git(root, 'status', '--porcelain')) throw Error('Target checkout must be clean; ignored private configuration and evidence are allowed');
  return { commit: git(root, 'rev-parse', 'HEAD'), tree: git(root, 'rev-parse', 'HEAD^{tree}') };
}
function inputDigest(root, file, profile, publicKey) {
  // Never put configuration contents, cookies, credentials, commands or environment values in status output.
  const raw = fs.readFileSync(file), value = JSON.parse(raw);
  const inputs = [[file, hash(raw)]];
  const visit = object => {
    if (!object || typeof object !== 'object') return;
    for (const [key, entry] of Object.entries(object)) {
      if (/^(?:authFile|manualAuthFile|signingKey)$/i.test(key) && typeof entry === 'string') {
        const f = privateFile(entry); inputs.push([f, hash(fs.readFileSync(f))]);
      } else if (typeof entry === 'object') visit(entry);
    }
  };
  if (profile === 'release') visit(value);
  for (const relative of ['apps/server/.env', 'apps/agent/.env', 'tools/voice-test-candidate/.env.local']) {
    const f = path.join(root, relative);
    if (fs.existsSync(f)) inputs.push([relative, hash(fs.readFileSync(f))]);
  }
  if (publicKey) inputs.push(['verificationKey', hash(fs.readFileSync(publicKey))]);
  return hash(canonical(inputs));
}
export function snapshot({ root, config, plan, publicKey, profile = 'release', environment = process.env }) {
  root = fs.realpathSync(path.resolve(root));
  const revision = cleanRevision(root);
  if (!['release', 'focused'].includes(profile)) throw Error('Profile must be release or focused');
  const file = privateFile(profile === 'release' ? config : plan);
  if (profile === 'release') {
    if (!publicKey) throw Error('Release submissions require the trusted local --public-key');
    publicKey = fs.realpathSync(path.resolve(publicKey));
    if (publicKey.startsWith(root + path.sep)) throw Error('Keep the trusted verification key outside the target checkout');
    for (const f of ['run.mjs', 'verify.mjs', 'policy.mjs']) {
      if (!fs.existsSync(path.join(root, 'tools/release-regression', f))) throw Error('Target checkout has no complete canonical release runner');
    }
  } else validatePlan(root, read(file));
  const inputs = inputDigest(root, file, profile, publicKey);
  const runtime = hash(canonical(Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !/^(?:VSCODE_|CODEX_|ELECTRON_|TERM_PROGRAM|TERM_SESSION|COLORTERM$|TERM$|PWD$|OLDPWD$|SHLVL$|_$)/.test(key)))));
  const identity = { root, ...revision, profile, inputs, runtime, node: process.version, executable: process.execPath };
  return { ...identity, file, publicKey, fingerprint: hash(canonical(identity)) };
}
function validatePlan(root, plan) {
  if (!Array.isArray(plan.steps) || !plan.steps.length || plan.steps.length > 20) throw Error('Focused plan needs 1–20 explicit steps');
  for (const step of plan.steps) {
    if (!Array.isArray(step.argv) || !step.argv.length || step.argv.some(a => typeof a !== 'string' || a.includes('\0'))) throw Error('Each focused step needs an argv string array (no shell interpolation)');
    const cwd = fs.realpathSync(path.resolve(root, step.cwd || '.'));
    if (cwd !== root && !cwd.startsWith(root + path.sep)) throw Error('Focused step cwd must stay within its target checkout');
    if (!Number.isInteger(step.timeoutMinutes) || step.timeoutMinutes < 1 || step.timeoutMinutes > 60) throw Error('Each focused step needs timeoutMinutes between 1 and 60');
  }
  return plan;
}
export function processIdentity(pid) {
  try {
    const birth = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return birth ? { pid, birth } : null;
  } catch { return null; }
}
export const sameProcess = identity => !!identity && processIdentity(identity.pid)?.birth === identity.birth;
const normalBirth = value => String(value || '').replace(/\s+/g, ' ').trim();
export function processTable() {
  // One read-only snapshot. Throws (fails closed) when process inspection is unavailable.
  const listing = execFileSync('ps', ['-axo', 'pid=,pgid=,lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 8 * 1024 * 1024 });
  const rows = listing.split('\n').flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return m ? [{ pid: Number(m[1]), pgid: Number(m[2]), birth: normalBirth(m[3]) }] : [];
  });
  if (!rows.some(r => r.pid === process.pid)) throw Error('Process inspection unavailable');
  return rows;
}
export function orphanState(job, table) {
  // live: its worker still owns it. child-running: worker gone, but its detached process group is still
  // working. unknown-child: worker gone during a run whose child identity was never recorded (manual only).
  // recoverable: worker, child and the child's whole process group have exited.
  const alive = id => !!id && table.some(r => r.pid === id.pid && r.birth === normalBirth(id.birth));
  if (alive(job.worker)) return 'live';
  if (job.status === 'running' && !job.child) return 'unknown-child';
  if (job.child && (alive(job.child) || table.some(r => r.pgid === job.child.pid || r.pid === job.child.pid))) return 'child-running';
  return 'recoverable';
}
export const ACCESS_REASON = 'Worker cannot read the queued checkout within the time limit. On macOS, a launchd worker needs this Node binary allowed for the folder that holds the checkout (System Settings > Privacy & Security > Files and Folders or Full Disk Access). The job stays queued; the worker retries.';
export function accessPreflight(candidate, { timeoutMs = 20_000 } = {}) {
  // Runs in a disposable child so a pending macOS privacy prompt cannot hang the worker or a claimed job.
  const script = `const fs=require('node:fs');const [root,...files]=JSON.parse(process.argv[1]);
try{fs.readdirSync(root);for(const f of files){fs.closeSync(fs.openSync(f,'r'));}}
catch(e){process.exit(['EPERM','EACCES'].includes(e.code)?3:0);}`;
  const files = [candidate.file, candidate.publicKey].filter(Boolean);
  const result = spawnSync(process.execPath, ['-e', script, JSON.stringify([candidate.root, ...files])],
    { timeout: timeoutMs, killSignal: 'SIGKILL', stdio: 'ignore', env: process.env });
  if (result.error?.code === 'ETIMEDOUT' || result.signal || result.status === 3) return { ok: false, reason: ACCESS_REASON };
  // Any other problem (missing file, drift) is handled by the normal identity recheck, which blocks the job.
  return { ok: true };
}
export const workerRuntime = () => ({ node: process.version, executable: process.execPath });
export function unmanagedRuns() {
  // Inspection only. Never send a signal, adopt a certificate, or print command-line credentials.
  const listing = execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  return listing.split('\n').flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(.+)$/); if (!m || Number(m[1]) === process.pid) return [];
    const command = m[2];
    const type = /(?:^|\s)(?:node|[^\s]*\/node|tsx|[^\s]*\/tsx)(?:\s|$)/.test(command)
      && (/tools\/release-regression\/(?:run|voice|voice-matrix)\.mjs(?:\s|$)/.test(command)
        || /src\/(?:workflow|cli)\.ts\s+(?:test|run)\b/.test(command)
        || /current-focused-voice\.(?:mts|mjs)\b/.test(command)) ? 'voice-or-release' : null;
    return type ? [{ pid: Number(m[1]), type }] : [];
  });
}
function passes(root) {
  const dir = path.join(root, '.release-regression/runs');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).map(name => path.join(dir, name, 'release-pass.json')).filter(f => fs.existsSync(f));
}
function recentProgress(job) {
  if (!job.startedAt || job.profile !== 'release') return [];
  try {
    const dir = path.join(job.root, '.release-regression/runs');
    const reports = fs.readdirSync(dir).filter(n => n.startsWith(job.commit + '-')).map(n => path.join(dir, n, 'report.json'))
      .filter(f => fs.existsSync(f) && fs.statSync(f).mtimeMs >= Date.parse(job.startedAt)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    const stages = reports[0] ? read(reports[0]).stages : [];
    return stages.map(s => ({ id: String(s.id).replace(/[^a-z0-9_-]/gi, '').slice(0, 100), status: ['passed', 'failed', 'running'].includes(s.status) ? s.status : 'unknown' }));
  } catch { return []; }
}

export const coordinatorVersion = () => (import.meta.url.match(/\/versions\/([0-9a-f]{40})\//) || [])[1] || 'checkout';
export const HEARTBEAT_SECONDS = 15, STALE_SECONDS = 90;
export class WorkerPresence {
  // Availability only. A heartbeat says a worker process is alive and polling; it never says a test passed.
  constructor(home, mode) {
    this.dir = path.join(path.resolve(home), 'workers'); privateDir(this.dir);
    this.identity = processIdentity(process.pid); if (!this.identity) throw Error('Cannot identify coordinator worker');
    this.file = path.join(this.dir, `${process.pid}.json`);
    this.record = { ...this.identity, mode, version: coordinatorVersion(), ...workerRuntime(), startedAt: new Date().toISOString(), activity: { state: 'starting' } };
  }
  start() {
    // Drop records of workers that no longer exist so status never mistakes them for availability.
    for (const name of fs.readdirSync(this.dir)) {
      try { const r = read(path.join(this.dir, name)); if (r.pid !== process.pid && !sameProcess(r)) fs.rmSync(path.join(this.dir, name)); } catch {}
    }
    this.write(); this.timer = setInterval(() => this.write(), HEARTBEAT_SECONDS * 1000); this.timer.unref?.();
    return this;
  }
  update(activity) { this.record.activity = activity; this.write(); }
  write() { try { atomic(this.file, { ...this.record, heartbeatAt: new Date().toISOString() }); } catch {} }
  stop() { clearInterval(this.timer); try { fs.rmSync(this.file); } catch {} }
}
export function workerRecords(home) {
  const dir = path.join(path.resolve(home), 'workers'); if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).flatMap(n => { try { return [read(path.join(dir, n))]; } catch { return []; } }).map(r => {
    const age = Math.max(0, Math.round((Date.now() - Date.parse(r.heartbeatAt)) / 1000));
    const alive = sameProcess(r);
    const activity = r.activity && typeof r.activity === 'object' ? { state: String(r.activity.state || 'unknown').slice(0, 40), ...(r.activity.reason ? { reason: String(r.activity.reason).slice(0, 400) } : {}), ...(r.activity.job ? { job: String(r.activity.job).slice(0, 64) } : {}) } : { state: 'unknown' };
    return { pid: r.pid, mode: r.mode, version: r.version, node: r.node, startedAt: r.startedAt, heartbeatAt: r.heartbeatAt, heartbeatAgeSeconds: age,
      health: !alive ? 'dead' : age > STALE_SECONDS ? 'stale' : 'live', activity };
  });
}
export function serviceMarker(home) {
  const file = path.join(path.resolve(home), 'service', 'stopped.json');
  try { const m = read(file); return { stopped: true, reason: String(m.reason || '').slice(0, 300), at: m.at }; } catch { return undefined; }
}
export function diagnose(jobs, workers, service) {
  // Worker availability diagnostics. None of these is a test outcome.
  const out = [], queued = jobs.filter(j => j.status === 'queued'), active = jobs.filter(j => ['starting', 'running'].includes(j.status));
  const continuous = workers.filter(w => w.health === 'live' && ['service', 'watch'].includes(w.mode));
  if (service?.stopped) out.push(`SERVICE STOPPED: the supervised worker stopped itself (${service.reason}). Investigate its log, then run: service reset`);
  for (const j of active) if (j.workerAlive === false) out.push(`ORPHANED JOB ${j.id}: its worker is gone${j.childAlive ? ' but its test process is still running' : ''}. It is never retried or passed; a continuous worker marks it blocked after all of its processes exit`);
  if (queued.length && !continuous.length) out.push(active.some(j => j.workerAlive) ? `NO CONTINUOUS WORKER: ${queued.length} queued job(s) will not start after the active job unless the service or work --watch is running`
    : `QUEUED WITHOUT WORKER: ${queued.length} queued job(s) and no live worker heartbeat. Install/reset the service or run work --watch`);
  for (const w of workers) if (w.health !== 'live' && w.mode === 'service') out.push(`SERVICE WORKER ${w.pid} heartbeat is ${w.health} (${w.heartbeatAgeSeconds}s old)`);
  for (const w of continuous) if (queued.length && w.activity.state === 'waiting' && w.activity.reason) out.push(`Worker ${w.pid} (${w.mode}) is waiting: ${w.activity.reason}`);
  return out;
}

export class Coordinator {
  constructor(home = defaultHome()) {
    this.home = path.resolve(home); privateDir(this.home); privateDir(path.join(this.home, 'jobs'));
    this.stateFile = path.join(this.home, 'state.json'); this.lock = path.join(this.home, 'state.lock');
  }
  async transaction(fn) {
    let acquired = false;
    for (let n = 0; n < 150; n++) {
      try { fs.mkdirSync(this.lock, { mode: 0o700 }); acquired = true; break; }
      catch (e) { if (e.code !== 'EEXIST') throw e; await sleep(20); }
    }
    if (!acquired) throw Error('Coordinator state is locked. Do not remove a live lock; inspect state.lock/owner.json and use repair-lock only after its owner exits');
    try {
      atomic(path.join(this.lock, 'owner.json'), { pid: process.pid });
      const state = fs.existsSync(this.stateFile) ? read(this.stateFile) : { schema: 1, holds: [], jobs: [] };
      if (state.schema !== 1) throw Error('Unsupported coordinator state schema');
      const result = await fn(state); atomic(this.stateFile, state); return result;
    } finally { fs.rmSync(this.lock, { recursive: true }); }
  }
  async submit(options) {
    const captured = snapshot(options);
    return this.transaction(state => {
      const existing = state.jobs.find(j => j.fingerprint === captured.fingerprint && !terminal.has(j.status));
      const owner = boundedLabel(options.owner, 'terminal');
      if (existing) {
        if (!existing.requesters.includes(owner)) existing.requesters.push(owner);
        return { id: existing.id, joined: true, status: existing.status };
      }
      const job = { id: randomUUID(), ...captured, requesters: [owner], label: boundedLabel(options.label, captured.profile),
        status: 'queued', submittedAt: new Date().toISOString() };
      // Pin execution to the submitter's environment. A worker launched from a different IDE/npm shell
      // must not silently change provider credentials, PATH or test flags. Never expose this in status.
      const jobDir = path.join(this.home, 'jobs', job.id); privateDir(jobDir);
      job.environmentFile = path.join(jobDir, 'environment.json'); atomic(job.environmentFile, { ...process.env });
      state.jobs.push(job); return { id: job.id, joined: false, status: job.status };
    });
  }
  async hold(reason) {
    return this.transaction(state => { const hold = { id: randomUUID(), reason: boundedLabel(reason, 'Existing unmanaged runs'), createdAt: new Date().toISOString() }; state.holds.push(hold); return hold; });
  }
  async releaseHold(id) {
    return this.transaction(state => { if (!state.holds.some(h => h.id === id)) throw Error('Unknown hold'); state.holds = state.holds.filter(h => h.id !== id); return { released: id }; });
  }
  async cancel(id) {
    return this.transaction(state => { const j = state.jobs.find(j => j.id === id); if (j?.status !== 'queued') throw Error('Only queued jobs can be cancelled; running processes are never killed by this command'); j.status = 'cancelled'; j.finishedAt = new Date().toISOString(); return { cancelled: id }; });
  }
  async status() {
    // Writers publish with an atomic rename, so observers need no write lock or queue mutation.
    const state = fs.existsSync(this.stateFile) ? read(this.stateFile) : { schema: 1, holds: [], jobs: [] };
    if (state.schema !== 1) throw Error('Unsupported coordinator state schema');
    const jobs = state.jobs.map(j => ({
      id: j.id, label: j.label, profile: j.profile, status: j.status, root: j.root, commit: j.commit,
      requesters: j.requesters, submittedAt: j.submittedAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
      elapsedSeconds: j.startedAt ? Math.max(0, Math.round((Date.parse(j.finishedAt || new Date().toISOString()) - Date.parse(j.startedAt)) / 1000)) : 0,
      reason: j.reason, recovery: j.recovery, evidence: j.evidence, log: j.log, stages: terminal.has(j.status) ? (j.stages || []) : recentProgress(j),
      workerAlive: !terminal.has(j.status) && j.worker ? sameProcess(j.worker) : undefined,
      childAlive: !terminal.has(j.status) && j.child ? sameProcess(j.child) : undefined,
      deploymentEligible: j.status === 'passed' && j.profile === 'release' ? 'Reverify canonical certificate and production gate; queue status alone never authorizes deployment' : false,
    }));
    const workers = workerRecords(this.home), service = serviceMarker(this.home);
    return { schema: 1, holds: state.holds, jobs, workers, ...(service ? { service } : {}), diagnostics: diagnose(jobs, workers, service),
      note: 'Worker availability and successful submission never mean tests passed' };
  }
  async recover(id) {
    return this.transaction(state => {
      const j = state.jobs.find(j => j.id === id);
      if (!j || !['starting', 'running'].includes(j.status)) throw Error('Job is not active');
      for (const p of [j.worker, j.child].filter(Boolean)) {
        // Fail closed on inspection failure; never infer a dead child from an unavailable ps command.
        try { process.kill(p.pid, 0); throw Error('Worker or child is still alive; refusing recovery'); }
        catch (e) { if (e.code !== 'ESRCH') throw e; }
      }
      j.status = 'blocked'; j.reason = 'Worker interrupted; evidence preserved, no pass inferred'; j.finishedAt = new Date().toISOString(); return { recovered: id };
    });
  }
  async workOnce({ probe = unmanagedRuns, autoRecover = false, processes = processTable, access = accessPreflight, onClaim, mayClaim } = {}) {
    // mayClaim (optional) returns a waiting reason or null. It runs inside both claim transactions, under the state
    // lock, so a maintenance record written under the same lock can never race a claim.
    // Fail closed if process inspection is unavailable. A hold is still needed for legacy multi-command gaps.
    const observed = probe();
    if (observed.length) return { state: 'waiting', reason: 'Existing unmanaged voice/release processes', processes: observed };
    const runtime = workerRuntime();
    const pick = await this.transaction(state => {
      const recovered = [], orphans = {};
      const active = state.jobs.filter(j => ['starting', 'running'].includes(j.status));
      if (autoRecover && active.length) {
        const table = processes();
        for (const j of active) {
          orphans[j.id] = orphanState(j, table);
          // Never retried and never passed: the interrupted job is closed as blocked, evidence untouched.
          if (orphans[j.id] === 'recoverable') {
            j.status = 'blocked'; j.reason = 'Worker interrupted; evidence preserved, no pass inferred';
            j.recovery = 'automatic'; j.finishedAt = new Date().toISOString(); recovered.push(j.id);
          }
        }
      }
      const done = extra => ({ ...extra, ...(recovered.length ? { recovered } : {}) });
      if (state.holds.length) return done({ waiting: 'Operator hold for existing runs' });
      const paused = mayClaim?.(); if (paused) return done({ waiting: paused });
      const owner = state.jobs.find(j => ['starting', 'running'].includes(j.status));
      if (owner) {
        const reason = orphans[owner.id] === 'child-running' ? `Active job ${owner.id} lost its worker; waiting for its remaining processes to exit, then it will be marked blocked`
          : orphans[owner.id] === 'unknown-child' ? `Active job ${owner.id} lost its worker and has no recorded child; inspect its processes, then use recover --job`
          : 'Another coordinated job owns the heavy-test slot';
        return done({ waiting: reason, job: owner.id });
      }
      const head = state.jobs.find(j => j.status === 'queued'); if (!head) return done({ waiting: 'Queue empty' });
      // Queue order is strict: an incompatible head job is reported, never skipped or silently blocked.
      if (head.node !== runtime.node || head.executable !== runtime.executable) {
        return done({ waiting: `Next queued job ${head.id} was submitted with Node ${head.node} (${head.executable}); this worker runs Node ${runtime.node} (${runtime.executable}). Start a worker with that runtime, or cancel and resubmit`, job: head.id });
      }
      return done({ candidate: { id: head.id, root: head.root, file: head.file, publicKey: head.publicKey } });
    });
    const recovered = pick.recovered ? { recovered: pick.recovered } : {};
    if (pick.waiting) return { state: 'waiting', reason: pick.waiting, ...(pick.job ? { job: pick.job } : {}), ...recovered };
    const reachable = access(pick.candidate);
    if (!reachable.ok) return { state: 'waiting', reason: reachable.reason, job: pick.candidate.id, ...recovered };
    const job = await this.transaction(state => {
      if (state.holds.length) return { waiting: 'Operator hold for existing runs' };
      const paused = mayClaim?.(); if (paused) return { waiting: paused };
      if (state.jobs.some(j => ['starting', 'running'].includes(j.status))) return { waiting: 'Another coordinated job owns the heavy-test slot' };
      const j = state.jobs.find(j => j.status === 'queued');
      if (!j || j.id !== pick.candidate.id) return { waiting: 'Queue changed during preflight; retrying' };
      j.status = 'starting'; j.startedAt = new Date().toISOString(); j.worker = processIdentity(process.pid);
      if (!j.worker) throw Error('Cannot identify coordinator worker');
      return structuredClone(j);
    });
    if (job.waiting) return { state: 'waiting', reason: job.waiting, ...recovered };
    onClaim?.(job.id);
    const update = fn => this.transaction(state => fn(state.jobs.find(j => j.id === job.id)));
    try {
      const environment = read(privateFile(job.environmentFile));
      const currentOptions = { root: job.root, profile: job.profile, environment, ...(job.profile === 'release' ? { config: job.file, publicKey: job.publicKey } : { plan: job.file }) };
      const current = snapshot(currentOptions);
      if (current.fingerprint !== job.fingerprint) throw Error('Queued source, runtime, configuration or authentication changed; resubmit for the current inputs');
      if (probe().length) throw Error('An unmanaged test started before launch; no test was launched');
      const dir = path.join(this.home, 'jobs', job.id); privateDir(dir);
      const logfile = path.join(dir, 'runner.log');
      const before = new Set(job.profile === 'release' ? passes(job.root) : []);
      await update(j => { j.status = 'running'; j.log = logfile; });
      const steps = job.profile === 'release' ? [{ argv: [process.execPath, 'tools/release-regression/run.mjs', '--config', job.file], cwd: '.', timeoutMinutes: 720 }]
        : validatePlan(job.root, read(job.file)).steps;
      const fd = fs.openSync(logfile, 'ax', 0o600);
      try {
        for (const step of steps) {
          // Recheck between focused steps too; none can silently move to another commit.
          if (snapshot(currentOptions).fingerprint !== job.fingerprint) throw Error('Inputs changed during execution');
          const result = await new Promise((resolve, reject) => {
            const child = spawn(step.argv[0], step.argv.slice(1), { cwd: path.resolve(job.root, step.cwd || '.'), env: environment, stdio: ['ignore', fd, fd], detached: true });
            let timer, killer, expired = false;
            child.once('error', reject);
            child.once('spawn', async () => {
              try { await update(j => { j.child = processIdentity(child.pid) || { pid: child.pid, birth: 'unobserved' }; }); }
              catch { /* Active slot stays reserved if persistence fails; never start a second job. */ }
            });
            timer = setTimeout(() => {
              expired = true;
              // Only the process group spawned by this worker; never another thread's process.
              try { process.kill(-child.pid, 'SIGTERM'); } catch {}
              killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 10_000);
            }, step.timeoutMinutes * 60_000);
            child.once('close', code => { clearTimeout(timer); clearTimeout(killer); resolve({ code, expired }); });
          });
          if (result.code !== 0 || result.expired) throw Error('Test command failed or timed out; inspect its private log');
        }
      } finally { fs.closeSync(fd); }
      if (snapshot(currentOptions).fingerprint !== job.fingerprint) throw Error('Inputs changed during execution');
      let evidence;
      if (job.profile === 'release') {
        const fresh = passes(job.root).filter(f => !before.has(f));
        if (fresh.length !== 1) throw Error('Canonical runner did not produce exactly one new signed pass');
        evidence = fresh[0];
        try {
          execFileSync(process.execPath, ['tools/release-regression/verify.mjs', '--report', evidence, '--key', job.publicKey, '--commit', job.commit, '--root', job.root],
            { cwd: job.root, env: environment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 });
        } catch { throw Error('Canonical signature, commit, policy or freshness verification failed'); }
      }
      await update(j => { j.status = job.profile === 'release' ? 'passed' : 'completed'; j.finishedAt = new Date().toISOString(); j.evidence = evidence; j.stages = recentProgress(job); });
      return { state: job.profile === 'release' ? 'passed' : 'completed', id: job.id };
    } catch (error) {
      // Only fixed diagnostic messages above are exposed; raw provider output remains private.
      const allowed = /^(Queued source|An unmanaged|Inputs changed|Test command|Canonical runner|Canonical signature|Target checkout)/;
      const reason = allowed.test(error.message) ? error.message : 'Coordinator prerequisite or execution failed; inspect private configuration and evidence';
      await update(j => { j.status = 'blocked'; j.reason = reason; j.finishedAt = new Date().toISOString(); j.stages = recentProgress(job); });
      return { state: 'blocked', id: job.id, reason };
    }
  }
}

export async function repairLock(home = defaultHome()) {
  const lock = path.join(path.resolve(home), 'state.lock');
  const owner = read(path.join(lock, 'owner.json'));
  try { process.kill(owner.pid, 0); throw Error('Lock owner still exists; refusing repair'); }
  catch (e) { if (e.code !== 'ESRCH') throw e; }
  // Explicit maintenance only; callers must stop coordinator workers before repairing a crashed state transaction.
  fs.renameSync(lock, `${lock}.abandoned-${randomUUID()}`);
  return { repaired: true };
}

export const isTerminal = status => terminal.has(status);

export function markdownStatus(state) {
  const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
  return ['# SpashtAI common test queue', '',
    ...(state.holds.length ? state.holds.map(h => `Hold: ${cell(h.reason)} (${h.id})`) : ['No operator holds.']), '',
    '## Worker availability (not test results)', '',
    ...(state.serviceState ? [`- Service: ${cell(state.serviceState.state)} — ${cell(state.serviceState.summary)}`] : []),
    ...((state.workers || []).length ? state.workers.map(w => `- Worker ${w.pid} (${w.mode}, ${w.version.slice(0, 12)}, Node ${w.node}): ${w.health}, heartbeat ${w.heartbeatAgeSeconds}s ago, ${w.activity.state}${w.activity.reason ? ' — ' + cell(w.activity.reason) : ''}`) : ['- No worker heartbeat recorded.']),
    ...(state.diagnostics || []).map(d => `- **${cell(d)}**`), '',
    '| Job | Owners | Profile | Commit | Status | Minutes |', '| --- | --- | --- | --- | --- | --- |',
    ...state.jobs.map(j => `| ${j.id} | ${cell(j.requesters.join(', '))} | ${j.profile} | ${j.commit.slice(0, 12)} | ${j.status} | ${(j.elapsedSeconds / 60).toFixed(1)} |`),
    ...state.jobs.flatMap(j => ['', `## ${cell(j.label)} — ${j.id}`, `Checkout: ${cell(j.root)}`,
      ...(j.reason ? [`Reason: ${cell(j.reason)}`] : []),
      ...j.stages.map(s => `- ${s.id}: ${s.status}`),
      ...(j.log ? [`Private log: ${cell(j.log)}`] : []),
      ...(j.evidence ? [`Canonical evidence: ${cell(j.evidence)}`] : [])]), '',
    'Queue status alone never authorizes deployment. Verify the canonical signed pass for the exact release commit.', ''].join('\n');
}
