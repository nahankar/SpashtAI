#!/usr/bin/env node
// Standard npm entry points submit only. The worker invokes the canonical runner directly, never this shim.
import * as fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { defaultHome } from './core.mjs';

export function submission(kind, argv, { root = process.cwd(), home = defaultHome(), owner = process.env.SPASHT_TEST_OWNER || 'npm' } = {}) {
  root = fs.realpathSync(root); home = path.resolve(home);
  const launcher = path.join(home, 'spasht-test.mjs');
  if (!fs.existsSync(launcher)) throw Error('Install the common coordinator from a clean committed tooling checkout first: node tools/test-coordinator/install.mjs');
  let args;
  if (kind === 'release') {
    const { values } = parseArgs({ args: argv, options: { config: { type: 'string' }, 'public-key': { type: 'string' }, owner: { type: 'string' } } });
    if (!values.config) throw Error('Use --config /absolute/private/config.json; queue submission is not a release pass');
    args = ['submit', '--home', home, '--root', root, '--config', path.resolve(values.config), '--public-key',
      path.resolve(values['public-key'] || path.join(defaultHome(), '../.spashtai-release/public-key.pem')), '--owner', values.owner || owner];
  } else if (kind === 'voice') {
    const plan = JSON.stringify({ steps: [{ argv: ['npm', '--prefix', 'tools/voice-test-candidate', 'run', 'test:voice', '--', ...argv], cwd: '.', timeoutMinutes: 60 }] });
    const plans = path.join(home, 'plans'); fs.mkdirSync(plans, { recursive: true, mode: 0o700 });
    const file = path.join(plans, createHash('sha256').update(root + '\n' + plan).digest('hex') + '.json');
    if (fs.existsSync(file)) {
      if (fs.readFileSync(file, 'utf8') !== plan) throw Error('Existing focused plan does not match; refusing overwrite');
    } else {
      try { fs.writeFileSync(file, plan, { flag: 'wx', mode: 0o600 }); }
      catch (e) { if (e.code !== 'EEXIST' || fs.readFileSync(file, 'utf8') !== plan) throw e; }
    }
    args = ['submit', '--home', home, '--profile', 'focused', '--root', root, '--plan', file, '--owner', owner];
  } else throw Error('Unknown queue entry point');
  return { launcher, args };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { launcher, args } = submission(process.argv[2], process.argv.slice(3));
    const result = spawnSync(process.execPath, [launcher, ...args], { stdio: 'inherit', env: process.env });
    if (result.error) throw Error('Could not submit to the installed common queue');
    process.exitCode = result.status ?? 1;
    if (!process.exitCode) console.log('SUBMITTED ONLY — tests have not passed. Follow the job and use the shared worker; startup/operator holds remain in force.');
  } catch (error) {
    console.error(error.code || ['SyntaxError', 'TypeError'].includes(error.name) ? 'Queue submission failed. Check private paths, permissions and arguments.' : error.message);
    process.exitCode = 1;
  }
}
