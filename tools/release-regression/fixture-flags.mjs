// Read-only observation of each static fixture stack's interview_conversation row, for signed release evidence.
// Nothing here writes a flag. The release runner observes every stack before voice testing and before signing.
//
// Write detection: each observation records the row's Postgres `xmin` (the id of the transaction that wrote the
// current row version) as well as `updatedAt`. Any committed UPDATE of the row, or a DELETE and re-INSERT,
// produces a new row version with a newer xmin, including raw SQL that leaves updatedAt alone and a write that
// puts back identical values. Row locks (SELECT ... FOR SHARE, used by access checks) do not change xmin. So
// equal xmin values at both observations show that no committed write to that row happened in between.
// Limits: it covers this row only. The grant set is compared as a digest of (userId, xmin) at both points, which
// shows the set is identical then, but a grant added and removed again between the points leaves no trace.
// Maintenance that rewrites tables (VACUUM FULL, CLUSTER, dump/restore) also changes xmin: that fails closed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { policy } from './policy.mjs';

export const FLAG = policy.fixtureFlag.feature;
export const STACKS = Object.freeze(Object.keys(policy.fixtureFlag.expected));
const sha256 = value => createHash('sha256').update(value).digest('hex');
// The advisory lock and record directory of the earlier durable-recovery design (branch claude/voice-flag-recovery,
// never merged). Static stacks never take or write them; their presence means another tool may own the flag.
export const LEGACY_LOCK_KEY = Object.freeze([0x5350_4149, Number.parseInt(sha256(`spashtai:fixture-flag:${FLAG}`).slice(0, 7), 16)]);
export const legacyRecoveryDirectory = () => path.join(os.homedir(), '.spashtai-private', 'voice-flag-recovery');

export class FixtureFlagError extends Error {
  constructor(code, message) { super(message); this.name = 'FixtureFlagError'; this.code = code; }
}
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** A stack's fixture database: postgresql on loopback, one named database. Identity has no credentials. */
export function fixtureDatabase(value) {
  let u;
  try { u = new URL(value); } catch { throw new FixtureFlagError('config', 'Each voice stack needs fixtureDatabaseUrl (postgresql:// on loopback)'); }
  if (u.protocol !== 'postgresql:' || !LOOPBACK.has(u.hostname.toLowerCase()) || !/^\/[A-Za-z0-9_]+$/.test(u.pathname))
    throw new FixtureFlagError('config', 'Each voice stack needs fixtureDatabaseUrl: postgresql:// on loopback naming one database');
  return { url: value, identity: { host: 'loopback', port: u.port || '5432', database: u.pathname.slice(1) } };
}
/** Both stacks' fixture databases, which must be distinct. */
export function fixtureTargets(voice) {
  const targets = Object.fromEntries(STACKS.map(stack => [stack, fixtureDatabase(voice?.[stack]?.fixtureDatabaseUrl)]));
  const ids = STACKS.map(stack => JSON.stringify(targets[stack].identity));
  if (new Set(ids).size !== ids.length) throw new FixtureFlagError('config', 'Each voice stack needs its own fixture database');
  return targets;
}

const processBirth = pid => { try { return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; } };
const sameDatabase = (target, identity) => target && (LOOPBACK.has(String(target.host).toLowerCase()) || target.host === 'loopback') &&
  String(target.port) === identity.port && target.database === identity.database;

/** Legacy write-ahead records and owner locks that concern this database. Read-only. */
export function legacyRecovery(dir, identity) {
  let names;
  try { names = fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return { records: [], locks: [] }; throw new FixtureFlagError('legacy-unreadable', `Cannot read legacy recovery directory ${dir} (${error.code})`); }
  const records = [], locks = [];
  for (const name of names) {
    const file = path.join(dir, name);
    if (name.endsWith(`.${FLAG}.json`)) {
      let record = null; try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      if (!record?.target) records.push({ file, unreadable: true });
      else if (sameDatabase(record.target, identity)) records.push({ file, recordId: record.recordId, original: record.original, createdAt: record.createdAt });
    } else if (name.endsWith(`.${FLAG}.lock`)) {
      let owner = null; try { owner = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
      const alive = !owner || owner.host !== os.hostname() || processBirth(owner.pid) === owner.birth;   // unknown counts as alive
      if (alive) locks.push({ file, pid: owner?.pid ?? null, label: owner?.label ?? null });
    }
  }
  return { records, locks };
}

const ISO = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const grantDigest = grants => sha256(JSON.stringify(grants.map(g => [String(g.userId), String(g.xmin)])));

/**
 * Observes one stack. Throws FixtureFlagError when the row is unreadable, missing or not at the policy expectation,
 * when ownership is held (legacy advisory lock or live legacy lock), when a legacy record concerns this database,
 * or (with sessions) when any of the run's sessions is not in this database.
 */
export async function observeStack({ stack, target, store, legacyDirectory = legacyRecoveryDirectory(), sessions = null }) {
  const expected = policy.fixtureFlag.expected[stack];
  if (!expected) throw new FixtureFlagError('config', `Unknown fixture stack ${stack}`);
  const legacy = legacyRecovery(legacyDirectory, target.identity);
  if (legacy.records.length) throw new FixtureFlagError('recovery-pending', `Legacy recovery record(s) concern the ${stack} fixture database: ` +
    `${legacy.records.map(r => r.file).join(', ')}. Resolve them first (fixture-flag-status.mjs and the README procedure)`);
  if (legacy.locks.length) throw new FixtureFlagError('owned', `A legacy recovery owner may be running (${legacy.locks.map(l => `pid ${l.pid ?? '?'}`).join(', ')}); nothing may run until it ends`);
  let free;
  try { free = await store.lockFree(); } catch { throw new FixtureFlagError('unreadable', `Cannot check ownership of ${FLAG} in the ${stack} fixture database`); }
  if (!free) throw new FixtureFlagError('owned', `Another client holds ownership of ${FLAG} in the ${stack} fixture database (legacy recovery tooling); nothing may run until it ends`);
  let row;
  try { row = await store.readFlag(); } catch { throw new FixtureFlagError('unreadable', `Cannot read ${FLAG} from the ${stack} fixture database`); }
  if (!row) throw new FixtureFlagError('missing', `${FLAG} does not exist in the ${stack} fixture database`);
  if (!['hidden', 'enabled', 'disabled'].every(k => typeof row[k] === 'boolean') || typeof row.audience !== 'string' || !ISO(row.updatedAt) ||
      !/^\d+$/.test(String(row.xmin)) || !Array.isArray(row.grants)) throw new FixtureFlagError('unreadable', `Unrecognized ${FLAG} row in the ${stack} fixture database`);
  const wrong = Object.keys(expected).filter(k => row[k] !== expected[k]);
  if (wrong.length) throw new FixtureFlagError('mismatch', `${FLAG} in the ${stack} fixture database has ${wrong.map(k => `${k}=${row[k]}`).join(', ')}; ` +
    `the policy requires ${Object.entries(expected).map(([k, v]) => `${k}=${v}`).join(', ')}. Correct the fixture (README), never during a run`);
  const observation = { stack, database: target.identity, hidden: row.hidden, enabled: row.enabled, disabled: row.disabled, audience: row.audience,
    updatedAt: new Date(row.updatedAt).toISOString(), xmin: String(row.xmin), grantCount: row.grants.length, grants: grantDigest(row.grants) };
  if (sessions) {
    let present;
    try { present = await store.sessionsPresent(sessions); } catch { throw new FixtureFlagError('unreadable', `Cannot read sessions from the ${stack} fixture database`); }
    if (present !== new Set(sessions).size) throw new FixtureFlagError('binding', `The ${stack} fixture database does not contain every session its voice cases created; ` +
      'its fixtureDatabaseUrl is not the database that stack used');
    observation.sessions = [...sessions].sort();
  }
  return observation;
}

/** The second observation must show the same database and row version (and grant set) as the first. */
export function assertUnchanged(before, after) {
  if (!before) throw new FixtureFlagError('missing', `No before-voice observation for ${after.stack}`);
  const fields = ['hidden', 'enabled', 'disabled', 'audience', 'updatedAt', 'xmin', 'grantCount', 'grants'];
  const changed = fields.filter(k => before[k] !== after[k]);
  if (JSON.stringify(before.database) !== JSON.stringify(after.database)) changed.unshift('database');
  if (changed.length) throw new FixtureFlagError('changed', `${FLAG} in the ${after.stack} fixture database changed during the run (${changed.join(', ')}); no release may be signed`);
}

/** Prisma-backed read-only store on ONE connection (so the advisory try-lock and unlock share a session). */
export async function pgFixtureStore(url) {
  const { PrismaClient } = await import('@prisma/client');
  const single = new URL(url); single.searchParams.set('connection_limit', '1');
  const db = new PrismaClient({ datasourceUrl: single.toString() });
  const [k0, k1] = LEGACY_LOCK_KEY;
  return {
    async readFlag() {
      const rows = await db.$queryRaw`SELECT hidden, enabled, disabled, audience::text AS audience, "updatedAt", xmin::text AS xmin FROM "PlatformFeatureFlag" WHERE feature = ${FLAG}`;
      if (rows.length !== 1) return null;
      const grants = await db.$queryRaw`SELECT "userId", xmin::text AS xmin FROM "UserFeatureGrant" WHERE feature = ${FLAG} ORDER BY "userId"`;
      const r = rows[0];
      return { hidden: r.hidden, enabled: r.enabled, disabled: r.disabled, audience: r.audience, updatedAt: r.updatedAt.toISOString(), xmin: r.xmin, grants };
    },
    async lockFree() {
      const [{ ok }] = await db.$queryRaw`SELECT pg_try_advisory_lock(${k0}::int4, ${k1}::int4) AS ok`;
      if (ok) await db.$queryRaw`SELECT pg_advisory_unlock(${k0}::int4, ${k1}::int4)`;
      return ok === true;
    },
    async sessionsPresent(ids) {
      const [{ n }] = await db.$queryRaw`SELECT count(*)::int AS n FROM "Session" WHERE id = ANY(${ids}::text[])`;
      return n;
    },
    close: () => db.$disconnect(),
  };
}
