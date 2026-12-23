// TEST-ONLY: runs the real voice-matrix loop (runMatrix + durable flag recovery) against a disposable flag
// store, with trivial node children as scenarios, so tests can SIGTERM/SIGKILL a real process at any point.
// Optional crash points SIGKILL this process at a protocol boundary. Synthetic resources only.
import { beginFlagRun, newOwner, prismaFlagStore } from '../flag-recovery.mjs';
import { runMatrix, singleConnection, startChild } from '../voice-matrix.mjs';
import { fileFlagStore } from './flag-store-fixture.mjs';

const cfg = JSON.parse(process.argv[2]);
const emit = event => process.stdout.write(JSON.stringify(event) + '\n');
let db = null, store;
if (cfg.prismaUrl) {
  const { PrismaClient } = await import('@prisma/client');
  db = new PrismaClient({ datasourceUrl: cfg.prismaUrl }); store = prismaFlagStore(db, { openSession: () => new PrismaClient({ datasourceUrl: singleConnection(cfg.prismaUrl) }) });
} else {
  const n = cfg.failCasAt ?? -1;
  store = fileFlagStore(cfg.store, { failCas: (i, next) => i === n || (cfg.failRestore && ['hidden', 'enabled', 'disabled'].every(k => next[k] === cfg.baseline[k])) });
}
const die = point => { if (cfg.crashAt === point) { emit({ event: 'crash', point }); process.kill(process.pid, 'SIGKILL'); } };
try {
  const run = await beginFlagRun({ store, dir: cfg.dir, target: cfg.target, baseline: cfg.baseline, owner: newOwner(cfg.label || 'harness') });
  emit({ event: 'began', recovered: run.recovered, recordId: run.record.recordId });
  die('begin');
  run.hooks = {
    afterIntent: async () => die(`intent:${run.record.writes.length}`),
    afterSet: async () => die(`set:${run.record.writes.length}`),
    afterRestoreSet: async () => die('restore-set'),
  };
  const plan = new Map(cfg.scenarios.map(s => [s.name, s]));
  await runMatrix({ scenarios: cfg.scenarios.map(s => s.name), flagRun: run, log: () => {}, runScenario: name => {
    const s = plan.get(name); emit({ event: 'scenario', name });
    return startChild(process.execPath, ['-e', `setTimeout(() => process.exit(${s.code ?? 0}), ${s.ms ?? 5})`], { timeoutMs: s.timeoutMs ?? 60_000, stdio: 'ignore' });
  } });
  emit({ event: 'done' }); await db?.$disconnect(); process.exit(0);
} catch (error) {
  emit({ event: 'error', code: error.code || null, message: error.message });
  await db?.$disconnect().catch(() => {}); process.exit(error.exitCode ?? 1);
}
