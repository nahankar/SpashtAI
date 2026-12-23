// TEST-ONLY harness: runs the real continuous worker loop against a disposable synthetic home.
// The unmanaged-process probe is disabled here only because synthetic homes never touch real stacks;
// the installed CLI has no such switch. Never point this at ~/.spashtai-testing.
import { runWorker } from '../service.mjs';
const [home, mode = 'service'] = process.argv.slice(2);
if (!home || !home.includes('coordinator-service-test-')) { console.error('Synthetic test homes only'); process.exit(2); }
process.exitCode = await runWorker({ home, mode, probe: () => [], pollMs: 150 });
