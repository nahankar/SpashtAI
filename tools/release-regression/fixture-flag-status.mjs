#!/usr/bin/env node
// Read-only status of each static fixture stack's interview_conversation flag, for operators and for clearing
// leftovers of the never-merged durable-recovery tooling (branch claude/voice-flag-recovery). It never writes a flag,
// a grant, a record or a lock, and it never guesses an original value: it prints what it observes and what the
// policy requires, and exits 1 when anything would block a release. Repairs are manual (README, "Fixture flags").
//
//   node tools/release-regression/fixture-flag-status.mjs --config /private/path/release.json [--legacy-dir DIR ...] [--json]
//
// Legacy directories checked: the default ~/.spashtai-private/voice-flag-recovery, voice.flagRecoveryDirectory from
// the config if set, and each --legacy-dir. The advisory-lock check briefly try-locks and unlocks the legacy key on
// one connection; a legacy tool trying to start at that instant fails closed (it refuses to change anything).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { policy } from './policy.mjs';
import { FLAG, STACKS, fixtureTargets, grantDigest, legacyRecovery, legacyRecoveryDirectory, pgFixtureStore } from './fixture-flags.mjs';

const { values } = parseArgs({ options: { config: { type: 'string' }, 'legacy-dir': { type: 'string', multiple: true }, json: { type: 'boolean' } } });
if (!values.config) { console.error('Use: node tools/release-regression/fixture-flag-status.mjs --config /private/path/release.json [--legacy-dir DIR ...] [--json]'); process.exit(2); }
let targets, dirs;
try {
  const c = JSON.parse(readFileSync(values.config, 'utf8'));
  targets = fixtureTargets(c.voice);
  dirs = [...new Set([legacyRecoveryDirectory(), c.voice?.flagRecoveryDirectory, ...(values['legacy-dir'] ?? [])].filter(Boolean).map(d => path.resolve(d)))];
} catch (error) { console.error(`Cannot use the configuration: ${error.message}`); process.exit(2); }

const stacks = [];
for (const stack of STACKS) {
  const expected = policy.fixtureFlag.expected[stack], s = { stack, database: targets[stack].identity, expected, problems: [] };
  for (const dir of dirs) {
    try {
      const legacy = legacyRecovery(dir, s.database);
      for (const r of legacy.records) {
        s.problems.push(r.unreadable ? `unreadable legacy record ${r.file}` : `legacy record ${r.file} (created ${r.createdAt ?? '?'}) recorded original ${JSON.stringify(r.original ?? null)}`);
      }
      for (const l of legacy.locks) s.problems.push(`legacy owner lock ${l.file} (pid ${l.pid ?? '?'}, ${l.label ?? 'no label'}) is live or unidentifiable`);
    } catch (error) { s.problems.push(error.message); }
  }
  let store;
  try {
    store = await pgFixtureStore(targets[stack].url);
    s.advisoryLockFree = await store.lockFree();
    if (!s.advisoryLockFree) s.problems.push('another client holds the legacy fixture-flag advisory lock in this database');
    const row = await store.readFlag();
    if (!row) s.problems.push(`${FLAG} row does not exist`);
    else {
      s.observed = { hidden: row.hidden, enabled: row.enabled, disabled: row.disabled, audience: row.audience, updatedAt: row.updatedAt, xmin: row.xmin,
        grantCount: row.grants.length, grants: grantDigest(row.grants), server: row.server };
      for (const k of Object.keys(expected)) if (row[k] !== expected[k]) s.problems.push(`${k} is ${row[k]}; the policy requires ${expected[k]}`);
    }
  } catch (error) { s.problems.push(`cannot read the fixture database (${error.code ?? error.name})`); }
  finally { await store?.close().catch(() => {}); }
  s.ok = s.problems.length === 0;
  stacks.push(s);
}

if (values.json) console.log(JSON.stringify({ flag: FLAG, policyVersion: policy.version, legacyDirectories: dirs, stacks }, null, 2));
else {
  console.log(`${FLAG} fixture status (policy v${policy.version}); legacy directories checked: ${dirs.join(', ')}`);
  for (const s of stacks) {
    console.log(`\n${s.stack}: ${s.ok ? 'OK' : 'BLOCKED'}  database ${s.database.host}:${s.database.port}/${s.database.database}`);
    console.log(`  expected ${JSON.stringify(s.expected)}`);
    if (s.observed) console.log(`  observed ${JSON.stringify(s.observed)}`);
    if (s.advisoryLockFree !== undefined) console.log(`  legacy advisory lock ${s.advisoryLockFree ? 'free' : 'HELD'}`);
    for (const p of s.problems) console.log(`  - ${p}`);
  }
}
process.exit(stacks.every(s => s.ok) ? 0 : 1);
