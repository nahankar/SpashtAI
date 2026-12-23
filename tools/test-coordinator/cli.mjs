#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { Coordinator, defaultHome, repairLock, isTerminal, markdownStatus } from './core.mjs';
import { runWorker, serviceCommand } from './service.mjs';

const help = `SpashtAI common test coordinator (local Mac/Linux, one heavy job at a time)
  status [--markdown]
  submit --root CHECKOUT --config PRIVATE_JSON --public-key TRUSTED_PUBLIC_KEY --owner LABEL [--label LABEL]
  submit --profile focused --root CHECKOUT --plan PRIVATE_JSON --owner LABEL
  work                            Attempt at most one queued job, then exit
  work --watch                    Keep working in this terminal (heartbeat, recovers orphaned jobs as blocked)
  work --service                  Supervised worker entry point used by launchd; do not run by hand
  service install [--node PATH] [--dry-run]   Install/start the per-user launchd worker (macOS)
  service status | disable | uninstall | reset | plist   (--service-label only for isolated self-tests)
  follow --job ID [--seconds 60]  Follow only; never launches or modifies tests
  hold --reason LABEL            Reserve resources for existing unmanaged runs
  release-hold --id ID            Release only after existing runs finish
  cancel --job ID                 Queued jobs only; never kills a running test
  recover --job ID                Mark interrupted job blocked, only after worker AND child exit
  repair-lock                    Maintenance only: all workers must first be stopped
Global: --home PRIVATE_DIRECTORY (default ~/.spashtai-testing)
Focused completion is never a release pass. Only the canonical runner can issue a signed certificate.
`;
try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    home: { type: 'string' }, root: { type: 'string' }, config: { type: 'string' }, 'public-key': { type: 'string' },
    profile: { type: 'string' }, plan: { type: 'string' }, owner: { type: 'string' }, label: { type: 'string' },
    job: { type: 'string' }, id: { type: 'string' }, reason: { type: 'string' }, seconds: { type: 'string' },
    watch: { type: 'boolean' }, service: { type: 'boolean' }, node: { type: 'string' }, 'service-label': { type: 'string' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean' }, markdown: { type: 'boolean' },
  } });
  const command = positionals[0];
  if (values.help || !command) { console.log(help); }
  else {
    const home = values.home || defaultHome(), c = new Coordinator(home);
    const print = value => console.log(JSON.stringify(value, null, 2));
    if (command === 'status') { const s = await c.status(); if (values.markdown) console.log(markdownStatus(s)); else print(s); }
    else if (command === 'submit') print(await c.submit({ root: values.root || process.cwd(), config: values.config, publicKey: values['public-key'], profile: values.profile || 'release', plan: values.plan, owner: values.owner, label: values.label }));
    else if (command === 'hold') print(await c.hold(values.reason));
    else if (command === 'release-hold') print(await c.releaseHold(values.id));
    else if (command === 'cancel') print(await c.cancel(values.job));
    else if (command === 'recover') print(await c.recover(values.job));
    else if (command === 'repair-lock') print(await repairLock(home));
    else if (command === 'service') print(await serviceCommand(positionals[1], { home, node: values.node, dryRun: values['dry-run'], ...(values['service-label'] ? { label: values['service-label'] } : {}) }));
    else if (command === 'work' && (values.service || values.watch)) process.exitCode = await runWorker({ home, mode: values.service ? 'service' : 'watch' });
    else if (command === 'work') {
      let previous;
      do {
        const result = await c.workOnce(), current = JSON.stringify(result);
        if (current !== previous) { print(result); previous = current; }
        if (values.watch) await new Promise(r => setTimeout(r, 5000));
      } while (values.watch);
    } else if (command === 'follow') {
      const seconds = Number(values.seconds || 60);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 43200) throw Error('Follow duration must be 0–43200 seconds');
      const until = Date.now() + seconds * 1000; let previous, lastPrint = 0;
      do {
        const job = (await c.status()).jobs.find(j => j.id === values.job);
        if (!job) throw Error('Unknown job');
        const current = JSON.stringify({ ...job, elapsedSeconds: undefined });
        if (current !== previous || Date.now() - lastPrint >= 60_000) { print(job); previous = current; lastPrint = Date.now(); }
        if (isTerminal(job.status)) { if (job.status === 'blocked' || job.status === 'cancelled') process.exitCode = 1; break; }
        if (Date.now() >= until) break;
        await new Promise(r => setTimeout(r, 2000));
      } while (true);
    } else throw Error('Unknown command; use --help');
  }
} catch (error) {
  // JSON parser and filesystem errors can contain private config content/paths. Do not echo them.
  const safe = !['SyntaxError', 'TypeError'].includes(error.name) && !error.code && !/Command failed/.test(error.message);
  console.error(safe ? error.message : 'Coordinator could not complete the request. Check private paths, file permissions and configuration.');
  process.exitCode = 1;
}
