// The organization conversation switch is global, so its automatic and manual
// cases need separate fixture configurations. The candidate never changes flags.
import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { policy } from './policy.mjs';

export function fixtureDatabase(value) {
  const u = new URL(value);
  if (u.protocol !== 'postgresql:' || !['127.0.0.1', 'localhost'].includes(u.hostname) ||
      !/^\/spashtai_regression(?:_[a-z0-9]+)*$/.test(u.pathname)) throw Error('Organization voice fixtures require a named isolated local regression database');
  return value;
}
export const manualScenario = scenario => scenario === 'manual-interview';

async function main() {
  const { values } = parseArgs({ options: { config: { type: 'string' }, context: { type: 'string' }, output: { type: 'string' } } });
  if (!['personal', 'organization'].includes(values.context) || !values.config || !values.output) throw Error('Missing fixed matrix settings');
  const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'));
  const c = JSON.parse(readFileSync(values.config, 'utf8')), v = c.voice, scope = v[values.context];
  const tool = path.join(root, 'tools/voice-test-candidate');
  let db, original;
  try {
    if (values.context === 'organization') {
      db = new PrismaClient({ datasourceUrl: fixtureDatabase(v.fixtureDatabaseUrl) });
      const workspace = await db.workspace.findUnique({ where: { slug: scope.slug } });
      if (workspace?.name !== 'Release regression lab') throw Error('Dedicated voice workspace marker missing');
      original = await db.platformFeatureFlag.findUniqueOrThrow({ where: { feature: 'interview_conversation' } });
    }
    for (const scenario of policy.scenarios) {
      if (db) await db.platformFeatureFlag.update({ where: { feature: 'interview_conversation' },
        data: { hidden: false, enabled: true, disabled: manualScenario(scenario) } });
      const args = ['run', 'test:voice', '--', '--target', v.target, '--api-url', v.api, '--livekit-url', v.livekit,
        '--app-source', root, '--api-log', v.apiLog, '--agent-log', v.agentLog, '--auth-file', scope.authFile,
        '--manual-auth-file', scope.manualAuthFile, '--output', values.output, '--scenario', scenario,
        ...(values.context === 'organization' ? ['--workspace', scope.slug] : [])];
      const result = spawnSync('npm', args, { cwd: tool, env: process.env, stdio: 'inherit', timeout: 25 * 60_000 });
      if (result.error || result.status !== 0) throw Error(`Required ${values.context} voice scenario did not pass: ${scenario}`);
    }
  } finally {
    if (db) {
      try { if (original) await db.platformFeatureFlag.update({ where: { feature: original.feature }, data: {
        hidden: original.hidden, enabled: original.enabled, disabled: original.disabled,
      } }); } finally { await db.$disconnect(); }
    }
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e.message); process.exitCode = 1; });
}
