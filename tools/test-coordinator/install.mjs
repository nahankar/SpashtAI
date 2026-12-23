#!/usr/bin/env node
// Installs tooling only. Does not start a worker, test, application, container or deployment.
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Coordinator, defaultHome, git } from './core.mjs';

const { values } = parseArgs({ options: { home: { type: 'string' } } });
const source = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(source, '../..');
const home = path.resolve(values.home || defaultHome());
if (git(root, 'status', '--porcelain')) throw Error('Commit the coordinator checkout before installation');
const c = new Coordinator(home);
const status = await c.status();
if (status.jobs.some(j => ['starting', 'running'].includes(j.status))) throw Error('A coordinated test is active; do not replace its tooling');
const commit = git(root, 'rev-parse', 'HEAD');
// Immutable versioned install; existing workers retain their imported version.
const target = path.join(home, 'versions', commit);
fs.mkdirSync(target, { recursive: true, mode: 0o700 });
for (const file of ['core.mjs', 'cli.mjs', 'service.mjs']) {
  const out = path.join(target, file), bytes = fs.readFileSync(path.join(source, file));
  if (fs.existsSync(out) && !fs.readFileSync(out).equals(bytes)) throw Error('Installed revision does not match its source; refusing overwrite');
  fs.writeFileSync(out, bytes, { mode: 0o600 });
}
const launcher = path.join(home, 'spasht-test.mjs');
const firstInstall = !fs.existsSync(launcher);
const temporary = `${launcher}.${process.pid}.tmp`;
fs.writeFileSync(temporary, `#!/usr/bin/env node\nawait import(${JSON.stringify(pathToFileURL(path.join(target, 'cli.mjs')).href)});\n`, { mode: 0o700 });
fs.renameSync(temporary, launcher);
// The startup hold protects pre-adoption runs on first installation. Upgrades keep every existing hold
// untouched; they neither add nor release one, so an already-adopted queue is not paused again.
const startupHold = firstInstall && !status.holds.length ? await c.hold('Startup hold: confirm all existing unmanaged Copilot and Codex tests finished before release') : null;
const servicePlist = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.spashtai.test-worker.plist');
const serviceNote = fs.existsSync(servicePlist) && !fs.readFileSync(servicePlist, 'utf8').includes(`/versions/${commit}/`)
  ? 'The launchd worker still runs its previous pinned version. Run service install when it is idle to move it to this version' : undefined;
console.log(JSON.stringify({ launcher, revision: commit, workerStarted: false, testsStarted: false, startupHold: !!startupHold || status.holds.length > 0, ...(serviceNote ? { serviceNote } : {}) }, null, 2));
