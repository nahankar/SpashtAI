# SpashtAI shared testing

Read `AGENTS.md` and `tools/test-coordinator/README.md` before starting heavy tests.
Use the installed shared queue at `$HOME/.spashtai-testing/spasht-test.mjs` from every checkout.
Submit with the exact clean checkout, private config, trusted public key and `--owner Copilot`.
If the same request is active, follow its job instead of starting another run. Different commits or
configurations are not interchangeable. Focused checks help development but never authorize deployment.

Reuse the shared unattended worker. Never disable, unload, reinstall, reset, kill or `launchctl` it, or
install another service: that is owner-only maintenance. Diagnose with the read-only `service doctor`.

Do not interrupt existing unmanaged runs; leave the startup/operator hold in place until they finish.
Do not launch a second heavy suite outside the queue, stop shared containers, use broad process kills,
or change another run's branch, database, flags, auth, configuration or evidence.

The queue invokes the target checkout's canonical runner and retains all mandatory checks. Deployment
still requires that exact commit/tree's complete signed pass through `infra/ec2/deploy.sh`.
Do not fabricate passes, waive required scenarios, combine earlier attempts, or sign partial evidence.
Keep credentials, runner config, cookies, recordings, logs and signing keys private and out of Git.
