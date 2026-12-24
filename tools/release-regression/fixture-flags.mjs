// Read-only observation of each static fixture stack's interview_conversation row, for signed release evidence.
// Nothing here writes a flag. The release runner observes every stack before voice testing and before signing.
//
// Write detection. Each observation reads, in ONE read-only REPEATABLE READ snapshot, the flag row's `xmin` (the id
// of the transaction, or subtransaction, that created the visible row version), `updatedAt`, and each grant's
// (userId, xmin). xmin is NOT a write counter or a history: several updates in one transaction leave one xmin, and a
// transaction's intermediate states are never visible. What equal values do show: a committed UPDATE, or DELETE and
// re-INSERT, creates a row version whose xmin is that writer's id, and a transaction that already committed the
// version seen first cannot write again. So if both observations see the same xmin, no transaction that committed
// between them created a new version of the row (raw SQL that leaves updatedAt alone, identical values and
// change-and-revert, in one transaction or several, are all caught). Not covered: uncommitted or rolled-back writes
// (never visible to the app); a grant added and removed again between the observations (the digest shows the set
// only at both points); other tables; 32-bit transaction-id reuse, which needs about 4 billion transactions in
// between. Row locks (FOR SHARE/UPDATE), VACUUM, VACUUM FREEZE, VACUUM FULL and CLUSTER keep xmin, and are not writes.
// A dump/restore re-inserts rows (new xmin) and fails closed. The disposable-database test measures each case.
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

const SESSION_SKEW_MS = 120_000;   // database container clock vs. the runner's clock
const ISO = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const grantDigest = grants => sha256(JSON.stringify(grants.map(g => [String(g.userId), String(g.xmin)])));

/**
 * Observes one stack. Throws FixtureFlagError when the row is unreadable, missing or not at the policy expectation,
 * when ownership is held (legacy advisory lock or live legacy lock), when a legacy record concerns this database,
 * or (with sessions: [{ sessionId, startedAt, endedAt }]) when a case's session is missing or started outside its case.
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
      !/^\d+$/.test(String(row.xmin)) || !Array.isArray(row.grants) || !/^\d+$/.test(String(row.server?.systemIdentifier)) ||
      !/^\d+$/.test(String(row.server?.databaseOid))) throw new FixtureFlagError('unreadable', `Unrecognized ${FLAG} row in the ${stack} fixture database`);
  const wrong = Object.keys(expected).filter(k => row[k] !== expected[k]);
  if (wrong.length) throw new FixtureFlagError('mismatch', `${FLAG} in the ${stack} fixture database has ${wrong.map(k => `${k}=${row[k]}`).join(', ')}; ` +
    `the policy requires ${Object.entries(expected).map(([k, v]) => `${k}=${v}`).join(', ')}. Correct the fixture (README), never during a run`);
  const observation = { stack, database: target.identity,
    server: { systemIdentifier: String(row.server.systemIdentifier), databaseOid: String(row.server.databaseOid) }, hidden: row.hidden, enabled: row.enabled, disabled: row.disabled, audience: row.audience,
    updatedAt: new Date(row.updatedAt).toISOString(), xmin: String(row.xmin), grantCount: row.grants.length, grants: grantDigest(row.grants) };
  if (sessions) {
      // Supporting evidence only (a later copy of the database would also contain them): every session row must exist
    // here and have started inside its case's window. The API's configured database is bound separately (gate.mjs).
    const ids = sessions.map(s => s.sessionId);
    let rows;
    try { rows = await store.sessions(ids); } catch { throw new FixtureFlagError('unreadable', `Cannot read sessions from the ${stack} fixture database`); }
    const found = new Map(rows.map(r => [r.id, Date.parse(r.startedAt)]));
    const outside = sessions.filter(s => { const at = found.get(s.sessionId);
      return !Number.isFinite(at) || at < Date.parse(s.startedAt) - SESSION_SKEW_MS || at > Date.parse(s.endedAt) + SESSION_SKEW_MS; });
    if (new Set(ids).size !== ids.length || outside.length) throw new FixtureFlagError('binding', `The ${stack} fixture database does not contain every session its voice ` +
      `cases created, started during that case (${outside.map(s => s.sessionId).join(', ')}); its fixtureDatabaseUrl is not the database that stack used`);
    observation.sessions = [...ids].sort();
  }
  return observation;
}

/** The second observation must show the same database and row version (and grant set) as the first. */
export function assertUnchanged(before, after) {
  if (!before) throw new FixtureFlagError('missing', `No before-voice observation for ${after.stack}`);
  const fields = ['hidden', 'enabled', 'disabled', 'audience', 'updatedAt', 'xmin', 'grantCount', 'grants'];
  const changed = fields.filter(k => before[k] !== after[k]);
  if (JSON.stringify(before.database) !== JSON.stringify(after.database) || JSON.stringify(before.server) !== JSON.stringify(after.server)) changed.unshift('database');
  if (changed.length) throw new FixtureFlagError('changed', `${FLAG} in the ${after.stack} fixture database changed during the run (${changed.join(', ')}); no release may be signed`);
}

/** Prisma-backed read-only store on ONE connection (so the advisory try-lock and unlock share a session). */
export async function pgFixtureStore(url) {
  const { PrismaClient } = await import('@prisma/client');
  const single = new URL(url); single.searchParams.set('connection_limit', '1');
  const db = new PrismaClient({ datasourceUrl: single.toString() });
  const [k0, k1] = LEGACY_LOCK_KEY;
  return {
    // One read-only REPEATABLE READ transaction: the row, its grants and the server identity come from one snapshot.
    readFlag: () => db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const rows = await tx.$queryRaw`SELECT hidden, enabled, disabled, audience::text AS audience, "updatedAt", xmin::text AS xmin FROM "PlatformFeatureFlag" WHERE feature = ${FLAG}`;
      if (rows.length !== 1) return null;
      const grants = await tx.$queryRaw`SELECT "userId", xmin::text AS xmin FROM "UserFeatureGrant" WHERE feature = ${FLAG} ORDER BY "userId"`;
      const [server] = await tx.$queryRaw`SELECT system_identifier::text AS "systemIdentifier", (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS "databaseOid" FROM pg_control_system()`;
      const r = rows[0];
      return { hidden: r.hidden, enabled: r.enabled, disabled: r.disabled, audience: r.audience, updatedAt: r.updatedAt.toISOString(), xmin: r.xmin, grants, server };
    }, { isolationLevel: 'RepeatableRead' }),
    async lockFree() {
      const [{ ok }] = await db.$queryRaw`SELECT pg_try_advisory_lock(${k0}::int4, ${k1}::int4) AS ok`;
      if (ok) await db.$queryRaw`SELECT pg_advisory_unlock(${k0}::int4, ${k1}::int4)`;
      return ok === true;
    },
    async sessions(ids) {
      const rows = await db.$queryRaw`SELECT id, "startedAt" FROM "Session" WHERE id = ANY(${ids}::text[])`;
      return rows.map(r => ({ id: r.id, startedAt: r.startedAt.toISOString() }));
    },
    close: () => db.$disconnect(),
  };
}
