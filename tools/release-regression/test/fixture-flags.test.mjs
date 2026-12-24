import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FLAG, LEGACY_LOCK_KEY, STACKS, assertUnchanged, fixtureDatabase, fixtureTargets, grantDigest, legacyRecovery, observeStack } from '../fixture-flags.mjs';
import { policy } from '../policy.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const target = stack => fixtureDatabase(`postgresql://reader@127.0.0.1:${stack === 'primary' ? 55601 : 55602}/spashtai_regression_voice`);
const emptyDir = () => mkdtempSync(path.join(os.tmpdir(), 'fixture-flags-'));
function store(stack, overrides = {}) {
  const row = { hidden: false, enabled: true, ...policy.fixtureFlag.expected[stack], updatedAt: '2026-12-23T05:49:02.956Z', xmin: '948', grants: [{ userId: 'user_personal_auto', xmin: '950' }], server: { systemIdentifier: stack === 'primary' ? '7722445705193267241' : '7722445745468141609', databaseOid: '16384' } };
  return {
    row: { ...row, ...overrides },
    lockFree: async () => true,
    async readFlag() { return this.row; },
    async sessions(ids) { return ids.filter(id => (this.present ?? ids).includes(id)).map(id => ({ id, startedAt: this.startedAt?.[id] ?? new Date(NOW).toISOString() })); },
  };
}
const observe = (stack, s = store(stack), extra = {}) => observeStack({ stack, target: target(stack), store: s, legacyDirectory: emptyDir(), ...extra });
const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const caseOf = id => ({ sessionId: id, startedAt: new Date(NOW - 60_000).toISOString(), endedAt: new Date(NOW + 60_000).toISOString() });
const rejects = (promise, code) => assert.rejects(promise, e => e.name === 'FixtureFlagError' && e.code === code);

test('policy fixes the expectation of each static stack; enabled is legacy and not compared', async () => {
  assert.deepEqual(STACKS, ['primary', 'organizationManual']);
  assert.equal(FLAG, 'interview_conversation');
  assert.deepEqual(policy.fixtureFlag.phases, ['before-voice', 'before-signing']);
  for (const stack of STACKS) {
    const o = await observe(stack);
    assert.deepEqual({ hidden: o.hidden, disabled: o.disabled, audience: o.audience }, policy.fixtureFlag.expected[stack]);
    assert.deepEqual(o.database, { host: 'loopback', port: stack === 'primary' ? '55601' : '55602', database: 'spashtai_regression_voice' });
    assert.equal(o.xmin, '948'); assert.equal(o.grantCount, 1); assert.match(o.grants, /^[a-f0-9]{64}$/); assert.equal(o.sessions, undefined);
    assert.equal((await observe(stack, store(stack, { enabled: false }))).enabled, false);
  }
});

for (const [name, stack, change] of [
  ['primary disabled', 'primary', { disabled: true }], ['organization-manual enabled', 'organizationManual', { disabled: false }],
  ['hidden', 'primary', { hidden: true }], ['audience EVERYONE', 'organizationManual', { audience: 'EVERYONE' }],
]) test(`rejects incorrect value: ${name}`, () => rejects(observe(stack, store(stack, change)), 'mismatch'));

test('rejects a missing row, unreadable state and unrecognized rows', async () => {
  const s = store('primary'); s.row = null; await rejects(observe('primary', s), 'missing');
  const broken = store('primary'); broken.readFlag = async () => { throw Error('connection refused'); }; await rejects(observe('primary', broken), 'unreadable');
  const lockless = store('primary'); lockless.lockFree = async () => { throw Error('permission denied'); }; await rejects(observe('primary', lockless), 'unreadable');
  for (const change of [{ hidden: 'false' }, { xmin: 'abc' }, { updatedAt: 'yesterday' }, { grants: null }, { server: null }, { server: { systemIdentifier: 'x', databaseOid: '1' } }]) await rejects(observe('primary', store('primary', change)), 'unreadable');
});

test('rejects unresolved ownership: the legacy advisory lock is held by another client', async () => {
  const s = store('primary'); s.lockFree = async () => false;
  await rejects(observe('primary', s), 'owned');
  assert.equal(LEGACY_LOCK_KEY.length, 2); assert.ok(LEGACY_LOCK_KEY.every(k => Number.isInteger(k) && k >= 0 && k < 2 ** 31));
});

test('rejects legacy recovery records for this database and unreadable records; ignores records for other databases', async () => {
  const dir = emptyDir();
  writeFileSync(path.join(dir, `r1.${FLAG}.json`), JSON.stringify({ recordId: 'r1', target: { host: '127.0.0.1', port: 59999, database: 'other' }, original: {} }));
  assert.equal((await observe('primary', store('primary'), { legacyDirectory: dir })).stack, 'primary');
  writeFileSync(path.join(dir, `r2.${FLAG}.json`), JSON.stringify({ recordId: 'r2', target: { host: '127.0.0.1', port: 55601, database: 'spashtai_regression_voice' }, original: { disabled: false } }));
  await rejects(observe('primary', store('primary'), { legacyDirectory: dir }), 'recovery-pending');
  assert.equal((await observe('organizationManual', store('organizationManual'), { legacyDirectory: dir })).stack, 'organizationManual');
  assert.deepEqual(legacyRecovery(dir, target('primary').identity).records.map(r => r.recordId), ['r2']);
  const garbled = emptyDir(); writeFileSync(path.join(garbled, `x.${FLAG}.json`), '{not json');
  await rejects(observe('organizationManual', store('organizationManual'), { legacyDirectory: garbled }), 'recovery-pending');
});

test('a live or unidentifiable legacy owner blocks; a dead owner does not', async () => {
  const birth = pid => execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], { stdio: 'ignore' });
  try {
    await new Promise(r => setTimeout(r, 100));
    const live = emptyDir(); writeFileSync(path.join(live, `x.${FLAG}.lock`), JSON.stringify({ host: os.hostname(), pid: child.pid, birth: birth(child.pid), label: 'legacy' }));
    await rejects(observe('primary', store('primary'), { legacyDirectory: live }), 'owned');
    const reused = emptyDir(); writeFileSync(path.join(reused, `x.${FLAG}.lock`), JSON.stringify({ host: os.hostname(), pid: child.pid, birth: 'Thu Jan  1 00:00:00 1970' }));
    assert.equal((await observe('primary', store('primary'), { legacyDirectory: reused })).stack, 'primary');
    const foreign = emptyDir(); writeFileSync(path.join(foreign, `x.${FLAG}.lock`), JSON.stringify({ host: 'another-machine', pid: 1, birth: 'x' }));
    await rejects(observe('primary', store('primary'), { legacyDirectory: foreign }), 'owned');
    const garbled = emptyDir(); writeFileSync(path.join(garbled, `x.${FLAG}.lock`), '');
    await rejects(observe('primary', store('primary'), { legacyDirectory: garbled }), 'owned');
  } finally { child.kill(); }
});

test('pre-sign observation requires each case session, started during its case, in this database', async () => {
  const o = await observe('primary', store('primary'), { sessions: [caseOf('s_bbbbbb'), caseOf('s_aaaaaa')] });
  assert.deepEqual(o.sessions, ['s_aaaaaa', 's_bbbbbb']);
  assert.deepEqual(o.server, { systemIdentifier: '7722445705193267241', databaseOid: '16384' });
  const elsewhere = store('primary'); elsewhere.present = ['s_aaaaaa'];
  await rejects(observe('primary', elsewhere, { sessions: [caseOf('s_aaaaaa'), caseOf('s_bbbbbb')] }), 'binding');
  // A copy taken earlier cannot contain the run's sessions; a session row from outside its case window is not this case's.
  const early = store('primary'); early.startedAt = { s_aaaaaa: new Date(NOW - 3_600_000).toISOString() };
  await rejects(observe('primary', early, { sessions: [caseOf('s_aaaaaa')] }), 'binding');
  const late = store('primary'); late.startedAt = { s_aaaaaa: new Date(NOW + 600_000).toISOString() };
  await rejects(observe('primary', late, { sessions: [caseOf('s_aaaaaa')] }), 'binding');
  await rejects(observe('primary', store('primary'), { sessions: [caseOf('s_aaaaaa'), caseOf('s_aaaaaa')] }), 'binding');
  const broken = store('primary'); broken.sessions = async () => { throw Error('gone'); };
  await rejects(observe('primary', broken, { sessions: [caseOf('s_aaaaaa')] }), 'unreadable');
});

test('changed state between observations is rejected, including writes that keep the same values', async () => {
  const before = await observe('primary');
  assertUnchanged(before, await observe('primary'));
  for (const change of [{ xmin: '1201' }, { updatedAt: '2026-12-24T00:00:00.000Z' }, { grants: [] }, { grants: [{ userId: 'user_personal_auto', xmin: '1300' }] }, { enabled: false }])
    assert.throws(() => assertUnchanged(before, { ...before, ...(change.grants ? { grants: grantDigest(change.grants), grantCount: change.grants.length } : change) }), e => e.code === 'changed');
  assert.throws(() => assertUnchanged(before, { ...before, database: { ...before.database, port: '55603' } }), /database/);
  assert.throws(() => assertUnchanged(before, { ...before, server: { ...before.server, systemIdentifier: '1' } }), /database/);
  assert.throws(() => assertUnchanged(undefined, before), e => e.code === 'missing');
});

test('fixture databases must be loopback postgresql, one per stack, and identities carry no credentials', () => {
  const voice = { primary: { fixtureDatabaseUrl: 'postgresql://u:secret@127.0.0.1:55601/a' }, organizationManual: { fixtureDatabaseUrl: 'postgresql://u:secret@localhost:55602/b' } };
  const t = fixtureTargets(voice);
  assert.deepEqual(t.primary.identity, { host: 'loopback', port: '55601', database: 'a' });
  assert.ok(!JSON.stringify([t.primary.identity, t.organizationManual.identity]).includes('secret'));
  for (const bad of [undefined, 'postgresql://u@db.example.com:5432/a', 'mysql://u@127.0.0.1/a', 'postgresql://u@127.0.0.1:55601/', 'postgresql://u@127.0.0.1:55601/a/b'])
    assert.throws(() => fixtureDatabase(bad), e => e.code === 'config');
  assert.throws(() => fixtureTargets({ primary: voice.primary, organizationManual: { fixtureDatabaseUrl: 'postgresql://other@localhost:55601/a' } }), /its own fixture database/);
});

test('runner observes before voice testing and before signing; no release tool mutates a flag', () => {
  const run = readFileSync(path.join(root, 'tools/release-regression/run.mjs'), 'utf8');
  const beforeVoice = run.indexOf("await observeFixtures('before-voice')"), matrix = run.indexOf('await runVoiceMatrix(');
  const beforeSigning = run.indexOf("await observeFixtures('before-signing')"), finalRole = run.indexOf("roleCheck('production-role-permissions-final')"), sign = run.indexOf('signReport(');
  assert.ok(beforeVoice > 0 && beforeVoice < matrix, 'before-voice observation precedes the voice matrix');
  assert.ok(beforeSigning > matrix && beforeSigning < finalRole && finalRole < sign, 'before-signing observation follows the voice matrix and precedes signing');
  const sources = ['tools/release-regression/run.mjs', 'tools/release-regression/voice.mjs', 'tools/release-regression/fixture-flags.mjs', 'tools/release-regression/fixture-flag-status.mjs',
    ...execFileSync('git', ['ls-files', 'tools/voice-test-candidate/src'], { cwd: root, encoding: 'utf8' }).trim().split('\n')];
  assert.match(readFileSync(path.join(root, 'tools/release-regression/fixture-flags.mjs'), 'utf8'), /isolationLevel: 'RepeatableRead'/);
  for (const file of sources) {
    const text = readFileSync(path.join(root, file), 'utf8');
    assert.doesNotMatch(text, /(UPDATE|INSERT\s+INTO|DELETE\s+FROM)\s+"?(PlatformFeatureFlag|UserFeatureGrant)/i, file);
    assert.doesNotMatch(text, /platformFeatureFlag\.(update|upsert|create|delete)|\$executeRaw(?!`SET TRANSACTION READ ONLY`)|admin\/feature-flags[^'"`]*['"`]\s*,\s*\{\s*method:\s*['"](PATCH|PUT|POST|DELETE)/, file);
  }
  for (const file of ['verify.mjs', 'gate.mjs', 'policy.mjs', 'production-role.mjs'])
    for (const [, spec] of readFileSync(path.join(root, 'tools/release-regression', file), 'utf8').matchAll(/(?:^import\b[^'"]*|import\()\s*['"]([^'"]+)['"]/gm))
      assert.ok(spec.startsWith('node:') || ['./policy.mjs', './gate.mjs', './production-role.mjs'].includes(spec), `${file} imports ${spec}: the production verifier set must stay self-contained`);
});
