import { execFileSync, spawn } from 'node:child_process';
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
    return { schema: 1, holds: state.holds, jobs: state.jobs.map(j => ({
      id: j.id, label: j.label, profile: j.profile, status: j.status, root: j.root, commit: j.commit,
      requesters: j.requesters, submittedAt: j.submittedAt, startedAt: j.startedAt, finishedAt: j.finishedAt,
      elapsedSeconds: j.startedAt ? Math.max(0, Math.round((Date.parse(j.finishedAt || new Date().toISOString()) - Date.parse(j.startedAt)) / 1000)) : 0,
      reason: j.reason, evidence: j.evidence, log: j.log, stages: terminal.has(j.status) ? (j.stages || []) : recentProgress(j),
      workerAlive: !terminal.has(j.status) && j.worker ? sameProcess(j.worker) : undefined,
      childAlive: !terminal.has(j.status) && j.child ? sameProcess(j.child) : undefined,
      deploymentEligible: j.status === 'passed' && j.profile === 'release' ? 'Reverify canonical certificate and production gate; queue status alone never authorizes deployment' : false,
    })) };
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
  async workOnce({ probe = unmanagedRuns } = {}) {
    // Fail closed if process inspection is unavailable. A hold is still needed for legacy multi-command gaps.
    const observed = probe();
    if (observed.length) return { state: 'waiting', reason: 'Existing unmanaged voice/release processes', processes: observed };
    const job = await this.transaction(state => {
      if (state.holds.length) return { waiting: 'Operator hold for existing runs' };
      if (state.jobs.some(j => ['starting', 'running'].includes(j.status))) return { waiting: 'Another coordinated job owns the heavy-test slot' };
      const j = state.jobs.find(j => j.status === 'queued'); if (!j) return { waiting: 'Queue empty' };
      j.status = 'starting'; j.startedAt = new Date().toISOString(); j.worker = processIdentity(process.pid);
      if (!j.worker) throw Error('Cannot identify coordinator worker');
      return structuredClone(j);
    });
    if (job.waiting) return { state: 'waiting', reason: job.waiting };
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
    '| Job | Owners | Profile | Commit | Status | Minutes |', '| --- | --- | --- | --- | --- | --- |',
    ...state.jobs.map(j => `| ${j.id} | ${cell(j.requesters.join(', '))} | ${j.profile} | ${j.commit.slice(0, 12)} | ${j.status} | ${(j.elapsedSeconds / 60).toFixed(1)} |`),
    ...state.jobs.flatMap(j => ['', `## ${cell(j.label)} — ${j.id}`, `Checkout: ${cell(j.root)}`,
      ...(j.reason ? [`Reason: ${cell(j.reason)}`] : []),
      ...j.stages.map(s => `- ${s.id}: ${s.status}`),
      ...(j.log ? [`Private log: ${cell(j.log)}`] : []),
      ...(j.evidence ? [`Canonical evidence: ${cell(j.evidence)}`] : [])]), '',
    'Queue status alone never authorizes deployment. Verify the canonical signed pass for the exact release commit.', ''].join('\n');
}
