// Durable recovery for the global fixture flag that the organization voice matrix changes between scenarios.
//
// Write-ahead protocol, one owner at a time per (fixture database, flag):
//   1. Take two exclusive locks: the private recovery directory's owner lock (serializes its record file), and
//      the fixture store's own ownership lock (a Postgres session advisory lock in the fixture database), which
//      excludes owners in every other checkout, recovery directory, OS user or host that targets the same
//      database. A dead owner's directory lock is taken over; its advisory lock ended with its connection.
//   2. Reconcile any unresolved record left by a killed or crashed owner BEFORE reading the original.
//   3. Read the original, check it against the configured fixture baseline, and durably record it.
//   4. Before every change, durably record the intended value AND the exact updatedAt this run will write;
//      then compare-and-set (values, audience and updatedAt) writing that updatedAt; then record the confirmation.
//   5. Restore by compare-and-set, read back and verify, and only then delete the record.
// A crash at any boundary leaves a record from which the next owner (matrix, runner or operator command) can
// tell exactly which rows this run may have written: a row carrying a recorded value with a different
// updatedAt was written by someone else, even if the value is identical. Anything unexplained fails closed.
// Recovery after SIGKILL, a crash or a restart is eventual: it happens at the next reconciliation, not instantly.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FLAG = 'interview_conversation';
export const MUTABLE = Object.freeze(['hidden', 'enabled', 'disabled']);
export const AUDIENCES = Object.freeze(['EVERYONE', 'SELECTED_USERS']);
const SCHEMA = 2;   // 2: every write records its planned updatedAt

export class RecoveryError extends Error {
  constructor(code, message, detail = {}) { super(message); this.name = 'RecoveryError'; this.code = code; this.detail = detail; }
}
export const defaultRecoveryDirectory = () => path.join(os.homedir(), '.spashtai-private', 'voice-flag-recovery');
const sha256 = value => createHash('sha256').update(value).digest('hex');
const values = v => Object.fromEntries(MUTABLE.map(k => [k, v[k]]));
const sameValues = (a, b) => MUTABLE.every(k => a?.[k] === b?.[k]);
const show = v => v?.present === false ? 'absent' : [...MUTABLE.map(k => `${k}=${v?.[k]}`), ...(v?.audience ? [`audience=${v.audience}`] : [])].join(' ');
/** The configured fixture baseline: hidden, enabled and disabled booleans and the audience. */
export const validBaseline = b => !!b && MUTABLE.every(k => typeof b[k] === 'boolean') && AUDIENCES.includes(b.audience);
const atBaseline = (v, b) => !!v?.present && sameValues(v, b) && v.audience === b.audience;
/** A unique updatedAt for this run's next write: strictly after the row's current one (millisecond precision,
 *  like the column). Recording it before the write lets recovery tell this run's write from anyone else's. */
export const nextStamp = previous => new Date(Math.max(Date.now(), Date.parse(previous || 0) + 1)).toISOString();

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
/** 'alive' | 'dead' | 'unknown'. Unknown (unreadable lock, or an owner on another host whose process this
 *  host cannot inspect) is treated as alive: never take it over. Liveness is the pid plus its start time. */
export function ownerState(owner) {
  if (!owner || !Number.isInteger(owner.pid) || typeof owner.birth !== 'string') return 'unknown';
  if (owner.host !== os.hostname()) return 'unknown';
  const birth = processBirth(owner.pid);
  return birth === owner.birth ? 'alive' : 'dead';
}

// ---------- target binding (no credentials) ----------
// Loopback spellings name the same server, so they bind to the same record and lock.
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
export const normalHost = host => LOOPBACK.has(String(host).toLowerCase()) ? 'loopback' : String(host).toLowerCase();
export function targetIdentity(databaseUrl, workspace) {
  const u = new URL(databaseUrl);
  if (!workspace?.id || !workspace?.slug) throw new RecoveryError('target-unverifiable', 'Fixture workspace identity is unavailable; cannot bind recovery to a target');
  return { host: normalHost(u.hostname), port: u.port || '5432', database: decodeURIComponent(u.pathname.slice(1)), workspaceId: String(workspace.id), workspaceSlug: String(workspace.slug), flag: FLAG };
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
      !record.original || typeof record.recordId !== 'string' || record.writes.some(w => typeof w?.plannedUpdatedAt !== 'string')) {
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
/** Both locks, directory first. The store lock is what excludes owners that use another recovery directory. */
async function own(dir, target, store, owner) {
  if (typeof store?.acquireOwnership !== 'function' || typeof store?.ownershipFree !== 'function') {
    throw new RecoveryError('target-unverifiable', 'The fixture store cannot provide database-wide ownership; nothing was changed');
  }
  const lock = acquireLock(dir, target, owner);
  let held;
  try { held = await store.acquireOwnership(owner); }
  catch (error) { releaseLock(lock); throw new RecoveryError('target-unverifiable', `Cannot take database-wide ownership of ${FLAG} (${error.message}); nothing was changed`); }
  if (!held) {
    releaseLock(lock);
    throw new RecoveryError('concurrent-owner', `Another run owns ${FLAG} in this fixture database (possibly from another checkout, recovery directory or host). ` +
      'Nothing was changed. Wait for it to finish');
  }
  return { lock, held, release: async () => { try { await held.release(); } finally { releaseLock(lock); } } };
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
    // Our write carries the exact updatedAt recorded before it was made. Any other updatedAt with the same value
    // is someone else's write (including a change away and back), so it is never overwritten.
    if ((w.confirmedUpdatedAt ?? w.plannedUpdatedAt) !== current.updatedAt) return { kind: 'intervened', why: 'it was written by someone else (updatedAt differs from this run\'s write)' };
    // An unconfirmed intent can only be the latest write (crash between compare-and-set and confirmation).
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
    try { swapped = await store.cas(current, record.original, nextStamp(current.updatedAt)); }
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
  const owned = await own(dir, target, store, owner);
  try { const record = readRecord(dir, target); return record ? await restoreLocked({ store, dir, record }) : 'none'; }
  finally { await owned.release(); }
}

// ---------- one owner's run ----------
export async function beginFlagRun({ store, dir, target, baseline, owner = newOwner() }) {
  const owned = await own(dir, target, store, owner);
  try {
    const recovered = await (async () => { const r = readRecord(dir, target); return r ? restoreLocked({ store, dir, record: r }) : 'none'; })();
    let current;
    try { current = await store.read(); } catch { throw new RecoveryError('target-unverifiable', `Cannot read ${FLAG} from the fixture database; nothing was changed`); }
    if (!current.present) throw new RecoveryError('flag-missing', `${FLAG} does not exist in the fixture database. The matrix never creates it; provision the fixture first. Nothing was changed`);
    if (!validBaseline(baseline)) throw new RecoveryError('baseline-missing', 'Configure voice.fixtureFlagBaseline {hidden, enabled, disabled, audience} in the private config (see the README migration)');
    if (!atBaseline(current, baseline)) throw baselineMismatch(current, baseline, dir);
    const record = { schema: SCHEMA, recordId: randomUUID(), target, owner, createdAt: new Date().toISOString(),
      original: { present: true, ...values(current), audience: current.audience, updatedAt: current.updatedAt }, writes: [] };
    saveRecord(dir, record);
    return new FlagRun({ store, dir, owned, record, recovered });
  } catch (error) { await owned.release(); throw error; }
}
const baselineMismatch = (current, baseline, dir) => new RecoveryError('baseline-mismatch',
  `${FLAG} is ${show(current)} but the configured fixture baseline is ${show(baseline)}, and no recovery record in ${dir} explains it ` +
  '(for example a run killed before durable recovery existed, a run that used a different recovery directory, or a manual change). ' +
  'It is never adopted as the original. Nothing was changed. Check every recovery directory configured for this fixture with ' +
  '--recovery status, then inspect the fixture database and set the flag to the baseline (or correct the baseline), and retry', { current });

export class FlagRun {
  constructor({ store, dir, owned, record, recovered, hooks = {} }) { Object.assign(this, { store, dir, owned, record, recovered, hooks, closed: false }); }
  /** Durably records the intent, compare-and-sets, then records the confirmation. */
  async apply(next) {
    if (this.closed) throw Error('Flag run already closed');
    const { record } = this, last = record.writes.at(-1);
    const expected = await this.store.read();
    const allowed = last ? sameValues(expected, last.values) && last.confirmedUpdatedAt && expected.updatedAt === last.confirmedUpdatedAt : sameValues(expected, record.original) && expected.updatedAt === record.original.updatedAt;
    if (!expected.present || !allowed || expected.audience !== record.original.audience) {
      throw new RecoveryError('intervening-change', `${FLAG} changed outside this run before a scenario (${show(expected)}); not overwriting it`, { current: expected });
    }
    const plannedUpdatedAt = nextStamp(expected.updatedAt);
    record.writes.push({ values: values(next), intendedAt: new Date().toISOString(), plannedUpdatedAt, confirmedUpdatedAt: null });
    saveRecord(this.dir, record);
    await this.hooks.afterIntent?.();
    const swapped = await this.store.cas(expected, next, plannedUpdatedAt);
    if (!swapped) throw new RecoveryError('intervening-change', `${FLAG} changed during the update; not overwriting it`);
    await this.hooks.afterSet?.();
    const after = await this.store.read();
    if (!sameValues(after, next) || after.updatedAt !== plannedUpdatedAt) throw new RecoveryError('intervening-change', `${FLAG} did not hold the value just set (${show(after)})`);
    record.writes.at(-1).confirmedUpdatedAt = after.updatedAt;
    saveRecord(this.dir, record);
  }
  /** Restores and verifies, then clears the record and releases ownership. Throws (record kept) when it cannot. */
  async restore() {
    if (this.closed) return 'closed';
    try { await this.hooks.beforeRestore?.(); return await restoreLocked({ store: this.store, dir: this.dir, record: this.record, hooks: this.hooks }); }
    finally { this.closed = true; await this.owned.release(); }
  }
}

// ---------- runner checks and operator resolution ----------
/** Read-only pre-sign check: a readable, private recovery directory with no unresolved or corrupt record, no
 *  owner anywhere (directory lock or database-wide ownership), and the flag at the fixture baseline. Returns the
 *  observed row for signed evidence. Anything it cannot establish throws. */
export async function assertFlagSettled({ store, dir, target, baseline }) {
  if (!validBaseline(baseline)) throw new RecoveryError('baseline-missing', 'Configure voice.fixtureFlagBaseline {hidden, enabled, disabled, audience}');
  storage(dir);
  const record = readRecord(dir, target);   // a corrupt or misplaced record throws
  if (record) throw new RecoveryError('recovery-pending', `Unresolved fixture-flag recovery record ${record.recordId} exists; no release may be signed until it is reconciled`, { record });
  let text = null;
  try { text = fs.readFileSync(lockFile(dir, target), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw new RecoveryError('storage-unavailable', `Cannot read recovery lock (${error.code}); no release may be signed`); }
  if (text !== null) {
    let holder = null; try { holder = JSON.parse(text); } catch {}
    if (ownerState(holder) !== 'dead') throw new RecoveryError('concurrent-owner', `Run ${holder?.runId ?? 'unknown'} (pid ${holder?.pid ?? '?'}) may still own ${FLAG}; no release may be signed while it can change the flag`);
  }
  let free; try { free = await store.ownershipFree(); } catch { throw new RecoveryError('target-unverifiable', `Cannot check database-wide ownership of ${FLAG}; no release may be signed`); }
  if (!free) throw new RecoveryError('concurrent-owner', `Another run owns ${FLAG} in this fixture database; no release may be signed while it can change the flag`);
  let current; try { current = await store.read(); } catch { throw new RecoveryError('target-unverifiable', `Cannot read ${FLAG} to verify restoration`); }
  if (!atBaseline(current, baseline)) throw new RecoveryError('baseline-mismatch', `${FLAG} is ${show(current)}, not the fixture baseline ${show(baseline)}; no release may be signed`);
  return { flag: FLAG, ...values(current), audience: current.audience, updatedAt: current.updatedAt };
}

/** Explicit operator resolution of a record that reconciliation refused. Requires the record id. */
export async function resolveRecovery({ store, dir, target, recordId, action, owner = newOwner('operator-resolve') }) {
  if (!['restore-original', 'keep-current'].includes(action)) throw Error('Use --action restore-original or keep-current');
  const owned = await own(dir, target, store, owner);
  try {
    const record = readRecord(dir, target);
    if (!record) return 'none';
    if (record.recordId !== recordId) throw new RecoveryError('record-mismatch', `The pending record is ${record.recordId}, not ${recordId}; nothing was changed`);
    if (action === 'keep-current') { clearRecord(dir, record); return 'cleared; current value kept by operator decision'; }
    const current = await store.read();
    if (!current.present) throw new RecoveryError('flag-missing', `${FLAG} no longer exists; recreate the fixture, then resolve with keep-current`);
    if (!(await store.cas(current, record.original, nextStamp(current.updatedAt)))) throw new RecoveryError('intervening-change', `${FLAG} changed during resolution; retry`);
    const after = await store.read();
    if (!sameValues(after, record.original)) throw new RecoveryError('restore-unverified', `Restoration could not be verified (now ${show(after)})`);
    clearRecord(dir, record); return 'restored to the recorded original by operator decision';
  } finally { await owned.release(); }
}

/** Read-only status for operators and migration: pending record, current row and the configured baseline. */
export async function recoveryStatus({ store, dir, target, baseline }) {
  storage(dir);
  let record = null, recordError = null;
  try { record = readRecord(dir, target); } catch (error) { recordError = { code: error.code, message: error.message }; }
  let current = null; try { current = await store.read(); } catch {}
  let ownedElsewhere = null; try { ownedElsewhere = !(await store.ownershipFree()); } catch {}
  return {
    recoveryDirectory: dir, pending: !!record, recordError,
    ...(record ? { recordId: record.recordId, owner: { runId: record.owner.runId, pid: record.owner.pid, host: record.owner.host, label: record.owner.label },
      createdAt: record.createdAt, writes: record.writes.length, original: show(record.original) } : {}),
    flag: current ? show(current) : 'unreadable', updatedAt: current?.updatedAt ?? null, ownedElsewhere,
    baseline: validBaseline(baseline) ? show(baseline) : 'missing or invalid', atBaseline: validBaseline(baseline) && atBaseline(current, baseline),
  };
}

// ---------- Prisma-backed store (the real fixture database) ----------
// Advisory-lock key for this flag. Advisory locks are scoped to one database, so every client of the fixture
// database (any checkout, recovery directory, OS user or host) contends for the same lock.
const LOCK_KEY = [0x5350_4149, Number.parseInt(sha256(`spashtai:fixture-flag:${FLAG}`).slice(0, 7), 16)];
/** db: the fixture PrismaClient. openSession(): a NEW single-connection client to the same database, used to
 *  hold the session advisory lock; the server releases it when that connection ends, including after SIGKILL. */
export function prismaFlagStore(db, { openSession } = {}) {
  const select = { hidden: true, enabled: true, disabled: true, audience: true, updatedAt: true };
  const tryLock = async client => (await client.$queryRaw`SELECT pg_try_advisory_lock(${LOCK_KEY[0]}::int4, ${LOCK_KEY[1]}::int4) AS ok`)[0].ok === true;
  const unlock = client => client.$queryRaw`SELECT pg_advisory_unlock(${LOCK_KEY[0]}::int4, ${LOCK_KEY[1]}::int4)`;
  return {
    async acquireOwnership() {
      if (!openSession) throw Error('no session factory');
      const session = openSession();
      try {
        if (!(await tryLock(session))) { await session.$disconnect(); return null; }
      } catch (error) { await session.$disconnect().catch(() => {}); throw error; }
      return { release: async () => { try { await unlock(session); } finally { await session.$disconnect().catch(() => {}); } } };
    },
    async ownershipFree() {
      if (!openSession) throw Error('no session factory');
      const session = openSession();
      try { const ok = await tryLock(session); if (ok) await unlock(session); return ok; }
      finally { await session.$disconnect().catch(() => {}); }
    },
    async read() {
      const r = await db.platformFeatureFlag.findUnique({ where: { feature: FLAG }, select });
      return r ? { present: true, ...values(r), audience: r.audience, updatedAt: r.updatedAt.toISOString() } : { present: false };
    },
    // Compare-and-set on the observed values, audience and updatedAt, so a concurrent operator change is never
    // overwritten. It writes the caller's planned updatedAt (recorded beforehand) instead of the clock's.
    async cas(expected, next, updatedAt) {
      if (typeof updatedAt !== 'string') throw Error('cas needs the planned updatedAt');
      const r = await db.platformFeatureFlag.updateMany({ where: { feature: FLAG, ...values(expected), audience: expected.audience, updatedAt: new Date(expected.updatedAt) },
        data: { ...values(next), updatedAt: new Date(updatedAt) } });
      return r.count === 1;
    },
  };
}
