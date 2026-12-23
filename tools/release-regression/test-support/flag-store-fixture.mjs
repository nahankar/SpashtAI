// TEST-ONLY: a file-backed stand-in for the PlatformFeatureFlag row with the same compare-and-set and
// updatedAt semantics as prismaFlagStore. It survives SIGKILL of the process using it, so recovery can be
// tested with real process termination. Its ownership lock lives beside the row (not in any recovery
// directory) and ends with its holder's process, like a Postgres session advisory lock ends with its
// connection. Never point it at a real database.
import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { MUTABLE, processBirth } from '../flag-recovery.mjs';

const load = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const save = (file, value) => { const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, file); };
const bump = previous => new Date(Math.max(Date.now(), Date.parse(previous || 0) + 1)).toISOString();
function locked(file, fn) {
  const lock = `${file}.lock`;
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch (e) { if (e.code !== 'EEXIST' || i > 5000) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1); }
  }
  try { return fn(); } finally { fs.rmdirSync(lock); }
}
export function initFlag(file, values, audience = 'SELECTED_USERS') { save(file, { present: true, ...values, audience, updatedAt: bump() }); }
/** An operator or other process changing the row directly (bumps updatedAt like any Prisma update). */
export function setFlag(file, values) { locked(file, () => { const v = load(file); save(file, { ...v, ...values, updatedAt: bump(v.updatedAt) }); }); }
/** A writer that bypasses @updatedAt (raw SQL without it): undetectable if it restores the same value. */
export function setFlagKeepingUpdatedAt(file, values) { locked(file, () => { const v = load(file); save(file, { ...v, ...values }); }); }
export function getFlag(file) { return load(file); }
const ownerFile = file => `${file}.owner`;
const holderAlive = file => { try { const h = JSON.parse(fs.readFileSync(ownerFile(file), 'utf8')); return processBirth(h.pid) === h.birth; } catch { return false; } };
export function fileFlagStore(file, { failCas = () => false, failRead = () => false } = {}) {
  let reads = 0, writes = 0;
  return {
    async acquireOwnership() {
      return locked(file, () => {
        if (holderAlive(file)) return null;
        const token = randomUUID();
        fs.writeFileSync(ownerFile(file), JSON.stringify({ pid: process.pid, birth: processBirth(process.pid), token }));
        return { release: async () => locked(file, () => { try { if (JSON.parse(fs.readFileSync(ownerFile(file), 'utf8')).token === token) fs.rmSync(ownerFile(file)); } catch {} }) };
      });
    },
    async ownershipFree() { return !holderAlive(file); },
    async read() {
      if (failRead(++reads)) throw Error('simulated database read failure');
      const v = load(file); return v.present ? { present: true, ...Object.fromEntries(MUTABLE.map(k => [k, v[k]])), audience: v.audience, updatedAt: v.updatedAt } : { present: false };
    },
    async cas(expected, next, updatedAt) {
      if (typeof updatedAt !== 'string') throw Error('cas needs the planned updatedAt');
      if (failCas(++writes, next)) throw Error('simulated database write failure');
      return locked(file, () => {
        const v = load(file);
        if (!v.present || v.audience !== expected.audience || v.updatedAt !== expected.updatedAt || MUTABLE.some(k => v[k] !== expected[k])) return false;
        save(file, { ...v, ...Object.fromEntries(MUTABLE.map(k => [k, next[k]])), updatedAt });
        return true;
      });
    },
  };
}
