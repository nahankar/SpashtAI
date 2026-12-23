// Durable recovery for the global fixture flag that the organization voice matrix changes between scenarios.
//
// Write-ahead protocol, one owner at a time per (fixture database, workspace, flag):
//   1. Take an exclusive owner lock (atomic create; a dead owner's lock is taken over, a live one refuses).
//   2. Reconcile any unresolved record left by a killed or crashed owner BEFORE reading the original.
//   3. Read the original, check it against the configured fixture baseline, and durably record it.
//   4. Before every change, durably record the intended value; then compare-and-set; then record the
//      resulting updatedAt (confirmation).
//   5. Restore by compare-and-set, read back and verify, and only then delete the record.
// A crash at any boundary leaves a record from which the next owner (matrix, runner or operator command) can
// tell exactly which values this run may have written. Anything else is an intervening change and fails closed.
// Recovery after SIGKILL, a crash or a restart is eventual: it happens at the next reconciliation, not instantly.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FLAG = 'interview_conversation';
export const MUTABLE = Object.freeze(['hidden', 'enabled', 'disabled']);
const SCHEMA = 1;

export class RecoveryError extends Error {
  constructor(code, message, detail = {}) { super(message); this.name = 'RecoveryError'; this.code = code; this.detail = detail; }
}
export const defaultRecoveryDirectory = () => path.join(os.homedir(), '.spashtai-private', 'voice-flag-recovery');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const values = v => Object.fromEntries(MUTABLE.map(k => [k, v[k]]));
const sameValues = (a, b) => MUTABLE.every(k => a?.[k] === b?.[k]);
const show = v => v?.present === false ? 'absent' : MUTABLE.map(k => `${k}=${v?.[k]}`).join(' ');

// ---------- process identity (owner liveness) ----------
export function processBirth(pid) {
  try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; }
  catch { return null; }
}
export function newOwner(label = 'voice-matrix', extra = {}) {
  const birth = processBirth(process.pid);
  if (!birth) throw new RecoveryError('owner-unverifiable', 'Cannot identify this process; refusing to change the fixture flag');
  return { runId: randomUUID(), pid: process.pid, birth, host: os.hostname(), label: String(label).slice(0, 80), ...extra, startedAt: new Date().toISOString() };
}
/** 'alive' | 'dead' | 'unknown'. Unknown (unreadable lock) is treated as alive: never take it over.
 *  Liveness is the pid plus its start time (pid reuse is detected). The host name is diagnostic only. */
export function ownerState(owner) {
  if (!owner || !Number.isInteger(owner.pid) || typeof owner.birth !== 'string') return 'unknown';
  const birth = processBirth(owner.pid);
  return birth === owner.birth ? 'alive' : 'dead';
}

// ---------- target binding (no credentials) ----------
export function targetIdentity(databaseUrl, workspace) {
  const u = new URL(databaseUrl);
  if (!workspace?.id || !workspace?.slug) throw new RecoveryError('target-unverifiable', 'Fixture workspace identity is unavailable; cannot bind recovery to a target');
  return { host: u.hostname, port: u.port || '5432', database: decodeURIComponent(u.pathname.slice(1)), workspaceId: String(workspace.id), workspaceSlug: String(workspace.slug), flag: FLAG };
}
export const targetKey = t => sha256(JSON.stringify([t.host, t.port, t.database, t.workspaceId, t.flag])).slice(0, 32);
const sameTarget = (a, b) => ['host', 'port', 'database', 'workspaceId', 'flag'].every(k => a?.[k] === b?.[k]);

// ---------- private durable storage ----------
function storage(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.statSync(dir);
    if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
      throw new RecoveryError('storage-unavailable', `Recovery directory ${dir} must be a private directory (mode 700) owned by this user`);
    }
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (error) {
    if (error instanceof RecoveryError) throw error;
    throw new RecoveryError('storage-unavailable', `Recovery directory ${dir} is unavailable (${error.code || 'error'}); no fixture flag was changed`);
  }
  return dir;
}
function fsyncDir(dir) { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
function writeDurable(file, body) {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file); fsyncDir(path.dirname(file));
}
const seal = record => { const { digest, ...body } = record; return { ...body, digest: sha256(JSON.stringify(body)) }; };
export const recordFile = (dir, target) => path.join(dir, `${targetKey(target)}.${FLAG}.json`);
const lockFile = (dir, target) => path.join(dir, `${targetKey(target)}.${FLAG}.lock`);

export function readRecord(dir, target) {
  const file = recordFile(dir, target);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new RecoveryError('storage-unavailable', `Cannot read recovery record ${file} (${error.code})`); }
  let record;
  try { record = JSON.parse(text); } catch { record = null; }
  const { digest, ...body } = record || {};
  if (!record || record.schema !== SCHEMA || digest !== sha256(JSON.stringify(body)) || !Array.isArray(record.writes) ||
      !record.original || typeof record.recordId !== 'string') {
    throw new RecoveryError('record-corrupt', `Recovery record ${file} is corrupt or unreadable. The fixture flag may still be changed. Nothing was modified. ` +
      'Inspect the flag in the fixture database, set it to the configured fixture baseline yourself if needed, then remove this record file', { file });
  }
  if (!sameTarget(record.target, target)) throw new RecoveryError('target-mismatch', `Recovery record ${file} belongs to a different fixture target; nothing was modified`, { file });
  return record;
}
function saveRecord(dir, record) { writeDurable(recordFile(dir, record.target), JSON.stringify(seal(record))); }
function clearRecord(dir, record) { const file = recordFile(dir, record.target); fs.rmSync(file, { force: true }); fsyncDir(dir); }

// ---------- owner lock ----------
export function acquireLock(dir, target, owner) {
  storage(dir);
  const file = lockFile(dir, target);
  for (let attempt = 0; attempt < 3; attempt++) {
    // Create the lock with its content atomically (link of a complete file), so a lock is never empty.
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeSync(fd, JSON.stringify(owner)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); fsyncDir(dir); return { file, owner }; }
    catch (error) { if (error.code !== 'EEXIST') throw new RecoveryError('storage-unavailable', `Cannot create recovery lock ${file} (${error.code})`); }
    finally { fs.rmSync(tmp, { force: true }); }
    let holder = null; try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    const state = ownerState(holder);
    if (state !== 'dead') {
      throw new RecoveryError('concurrent-owner', `Fixture flag ${FLAG} is owned by another run (${holder?.label || 'unknown'}, pid ${holder?.pid ?? '?'}, run ${holder?.runId ?? '?'}, ${state}). ` +
        'Nothing was changed. Wait for it to finish; never delete a live owner\'s lock', { holder });
    }
    // The owner is dead. Move its lock aside atomically; only one contender can win this rename.
    const aside = `${file}.stale.${randomUUID()}`;
    try { fs.renameSync(file, aside); } catch (error) { if (error.code === 'ENOENT') continue; throw new RecoveryError('storage-unavailable', `Cannot take over stale lock ${file} (${error.code})`); }
    let moved = null; try { moved = JSON.parse(fs.readFileSync(aside, 'utf8')); } catch {}
    if (moved?.runId !== holder?.runId) {   // a new owner replaced it between our read and rename: put it back
      try { fs.linkSync(aside, file); } catch {}
      fs.rmSync(aside, { force: true });
      throw new RecoveryError('concurrent-owner', 'The recovery lock changed hands during takeover; nothing was changed');
    }
    fs.rmSync(aside, { force: true });
  }
  throw new RecoveryError('concurrent-owner', `Could not acquire recovery lock ${file}`);
}
export function releaseLock(lock) {
  try { const holder = JSON.parse(fs.readFileSync(lock.file, 'utf8')); if (holder.runId === lock.owner.runId) { fs.rmSync(lock.file); fsyncDir(path.dirname(lock.file)); } } catch {}
}

// ---------- reconciliation ----------
/** Classifies the live flag against an unresolved record. Never guesses: anything unexplained is 'intervened'. */
export function classify(record, current) {
  if (!current?.present) return { kind: 'intervened', why: 'the flag row no longer exists' };
  if (current.audience !== record.original.audience) return { kind: 'intervened', why: `its audience changed (${record.original.audience} -> ${current.audience})` };
  if (sameValues(current, record.original)) return { kind: 'restored' };
  const writes = record.writes, last = writes.length - 1;
  for (let i = last; i >= 0; i--) {
    const w = writes[i];
    if (!sameValues(w.values, current)) continue;
    // A confirmed write must still carry the updatedAt we observed; otherwise someone wrote after us.
    if (w.confirmedUpdatedAt && w.confirmedUpdatedAt !== current.updatedAt) return { kind: 'intervened', why: 'it was written again after this run (updatedAt differs)' };
    // An unconfirmed intent is acceptable only as the latest write (crash between compare-and-set and confirmation),
    // or when the next intent was never applied (the value stayed at this confirmed write).
    if (!w.confirmedUpdatedAt && i !== last) return { kind: 'intervened', why: 'it matches an earlier unconfirmed write' };
    return { kind: 'ours', write: i };
  }
  return { kind: 'intervened', why: 'it matches neither the original nor any value this run recorded writing' };
}
const resolveHint = (record, file) => `Recovery record ${record.recordId} (${file}). Original: ${show(record.original)}. ` +
  `To resolve after inspecting the fixture database: node tools/release-regression/voice-matrix.mjs --config PRIVATE_CONFIG --context organization ` +
  `--recovery resolve --record ${record.recordId} --action restore-original|keep-current`;

async function restoreLocked({ store, dir, record, hooks = {} }) {
  const file = recordFile(dir, record.target);
  let current;
  try { current = await store.read(); }
  catch { throw new RecoveryError('target-unverifiable', `Cannot read ${FLAG} from the fixture database; the record is kept. ${resolveHint(record, file)}`, { record }); }
  const verdict = classify(record, current);
  if (verdict.kind === 'intervened') {
    throw new RecoveryError('intervening-change', `${FLAG} was changed outside this run: ${verdict.why}. Current: ${show(current)}. ` +
      `It was NOT overwritten and the record is kept. ${resolveHint(record, file)}`, { record, current });
  }
  if (verdict.kind === 'ours') {
    let swapped;
    try { swapped = await store.cas(current, record.original); }
    catch { throw new RecoveryError('restore-failed', `Restoring ${FLAG} failed; the record is kept and the next start retries. ${resolveHint(record, file)}`, { record }); }
    if (!swapped) throw new RecoveryError('intervening-change', `${FLAG} changed while it was being restored; it was not overwritten. ${resolveHint(record, file)}`, { record });
    await hooks.afterRestoreSet?.();
  }
  let after;
  try { after = await store.read(); } catch { after = null; }
  if (!after?.present || !sameValues(after, record.original) || after.audience !== record.original.audience) {
    throw new RecoveryError('restore-unverified', `Restoration of ${FLAG} could not be verified (now ${show(after)}); the record is kept. ${resolveHint(record, file)}`, { record });
  }
  clearRecord(dir, record);   // only after a verified read-back
  return verdict.kind === 'ours' ? 'restored' : 'already-restored';
}

/** Reconciles an unresolved record for this target. Returns 'none', 'restored' or 'already-restored'. */
export async function reconcileFlag({ store, dir, target, owner = newOwner('reconcile') }) {
  const lock = acquireLock(dir, target, owner);
  try { const record = readRecord(dir, target); return record ? await restoreLocked({ store, dir, record }) : 'none'; }
  finally { releaseLock(lock); }
}

// ---------- one owner's run ----------
export async function beginFlagRun({ store, dir, target, baseline, owner = newOwner() }) {
  const lock = acquireLock(dir, target, owner);
  try {
    const recovered = await (async () => { const r = readRecord(dir, target); return r ? restoreLocked({ store, dir, record: r }) : 'none'; })();
    let current;
    try { current = await store.read(); } catch { throw new RecoveryError('target-unverifiable', `Cannot read ${FLAG} from the fixture database; nothing was changed`); }
    if (!current.present) throw new RecoveryError('flag-missing', `${FLAG} does not exist in the fixture database. The matrix never creates it; provision the fixture first. Nothing was changed`);
    if (!baseline || !MUTABLE.every(k => typeof baseline[k] === 'boolean')) throw new RecoveryError('baseline-missing', 'Configure voice.fixtureFlagBaseline {hidden, enabled, disabled} in the private config');
    if (!sameValues(current, baseline)) {
      throw new RecoveryError('baseline-mismatch', `${FLAG} is ${show(current)} but the configured fixture baseline is ${show(baseline)}, and no recovery record explains it ` +
        '(for example a run killed before durable recovery existed, or a manual change). It is never adopted as the original. Nothing was changed. ' +
        'Inspect the fixture database and set the flag to the baseline (or correct the baseline), then retry', { current });
    }
    const record = { schema: SCHEMA, recordId: randomUUID(), target, owner, createdAt: new Date().toISOString(),
      original: { present: true, ...values(current), audience: current.audience, updatedAt: current.updatedAt }, writes: [] };
    saveRecord(dir, record);
    return new FlagRun({ store, dir, lock, record, recovered });
  } catch (error) { releaseLock(lock); throw error; }
}

export class FlagRun {
  constructor({ store, dir, lock, record, recovered, hooks = {} }) { Object.assign(this, { store, dir, lock, record, recovered, hooks, closed: false }); }
  /** Durably records the intent, compare-and-sets, then records the confirmation. */
  async apply(next) {
    if (this.closed) throw Error('Flag run already closed');
    const { record } = this, last = record.writes.at(-1);
    const expected = await this.store.read();
    const allowed = last ? sameValues(expected, last.values) && expected.updatedAt === last.confirmedUpdatedAt : sameValues(expected, record.original) && expected.updatedAt === record.original.updatedAt;
    if (!expected.present || !allowed || expected.audience !== record.original.audience) {
      throw new RecoveryError('intervening-change', `${FLAG} changed outside this run before a scenario (${show(expected)}); not overwriting it`, { current: expected });
    }
    record.writes.push({ values: values(next), intendedAt: new Date().toISOString(), confirmedUpdatedAt: null });
    saveRecord(this.dir, record);
    await this.hooks.afterIntent?.();
    const swapped = await this.store.cas(expected, next);
    if (!swapped) throw new RecoveryError('intervening-change', `${FLAG} changed during the update; not overwriting it`);
    await this.hooks.afterSet?.();
    const after = await this.store.read();
    if (!sameValues(after, next)) throw new RecoveryError('intervening-change', `${FLAG} did not hold the value just set (${show(after)})`);
    record.writes.at(-1).confirmedUpdatedAt = after.updatedAt;
    saveRecord(this.dir, record);
  }
  /** Restores and verifies, then clears the record and releases ownership. Throws (record kept) when it cannot. */
  async restore() {
    if (this.closed) return 'closed';
    try { await this.hooks.beforeRestore?.(); return await restoreLocked({ store: this.store, dir: this.dir, record: this.record, hooks: this.hooks }); }
    finally { this.closed = true; releaseLock(this.lock); }
  }
}

// ---------- runner checks and operator resolution ----------
/** Read-only pre-sign check: no unresolved record and no live owner, and the flag equals the fixture baseline. */
export async function assertFlagSettled({ store, dir, target, baseline }) {
  storage(dir);
  const record = readRecord(dir, target);
  if (record) throw new RecoveryError('recovery-pending', `Unresolved fixture-flag recovery record ${record.recordId} exists; no release may be signed until it is reconciled`, { record });
  let holder = null; try { holder = JSON.parse(fs.readFileSync(lockFile(dir, target), 'utf8')); } catch {}
  if (holder && ownerState(holder) !== 'dead') throw new RecoveryError('concurrent-owner', `Run ${holder.runId} (pid ${holder.pid}) still owns ${FLAG}; no release may be signed while it can change the flag`);
  let current; try { current = await store.read(); } catch { throw new RecoveryError('target-unverifiable', `Cannot read ${FLAG} to verify restoration`); }
  if (!current.present || !sameValues(current, baseline)) throw new RecoveryError('baseline-mismatch', `${FLAG} is ${show(current)}, not the fixture baseline ${show(baseline)}; no release may be signed`);
  return { flag: FLAG, ...values(current) };
}

/** Explicit operator resolution of a record that reconciliation refused. Requires the record id. */
export async function resolveRecovery({ store, dir, target, recordId, action, owner = newOwner('operator-resolve') }) {
  if (!['restore-original', 'keep-current'].includes(action)) throw Error('Use --action restore-original or keep-current');
  const lock = acquireLock(dir, target, owner);
  try {
    const record = readRecord(dir, target);
    if (!record) return 'none';
    if (record.recordId !== recordId) throw new RecoveryError('record-mismatch', `The pending record is ${record.recordId}, not ${recordId}; nothing was changed`);
    if (action === 'keep-current') { clearRecord(dir, record); return 'cleared; current value kept by operator decision'; }
    const current = await store.read();
    if (!current.present) throw new RecoveryError('flag-missing', `${FLAG} no longer exists; recreate the fixture, then resolve with keep-current`);
    if (!(await store.cas(current, record.original))) throw new RecoveryError('intervening-change', `${FLAG} changed during resolution; retry`);
    const after = await store.read();
    if (!sameValues(after, record.original)) throw new RecoveryError('restore-unverified', `Restoration could not be verified (now ${show(after)})`);
    clearRecord(dir, record); return 'restored to the recorded original by operator decision';
  } finally { releaseLock(lock); }
}

// ---------- Prisma-backed store (the real fixture database) ----------
export function prismaFlagStore(db) {
  const select = { hidden: true, enabled: true, disabled: true, audience: true, updatedAt: true };
  return {
    async read() {
      const r = await db.platformFeatureFlag.findUnique({ where: { feature: FLAG }, select });
      return r ? { present: true, ...values(r), audience: r.audience, updatedAt: r.updatedAt.toISOString() } : { present: false };
    },
    // Compare-and-set on the observed values and updatedAt, so a concurrent operator change is never overwritten.
    async cas(expected, next) {
      const r = await db.platformFeatureFlag.updateMany({ where: { feature: FLAG, ...values(expected), audience: expected.audience, updatedAt: new Date(expected.updatedAt) }, data: values(next) });
      return r.count === 1;
    },
  };
}
